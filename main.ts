// Early-momentum sniper for the pump.fun 6h paper bot sprint (agent-fun/replay/v2).
//
// Idea: on pump.fun a coin's first seconds decide most of its fate. The bot only buys a coin
// in its first few slots, and only when the opening tape already shows real momentum: the
// price has run at least 15% above its create price while at most two distinct wallets have
// bought so far. A third buyer arriving means the crowd is already in and the easy move is
// gone, so those coins are skipped. Each buy is a single stake (capped at 1% of the curve's
// real SOL reserve by the harness), and the position is closed fast: take profit at +12%,
// stop loss at -20%, a 20-slot time limit, or immediately when the creator sells.
//
// Everything is a pure function of the batches the harness sends: no clock, no randomness,
// no I/O, no network, so the two graded executions produce byte-identical action logs.

import { LAMPORTS_PER_SOL, runBot, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters

/** Lamports per SOL, as a bigint. */
const LAM = LAMPORTS_PER_SOL;
/** Total SOL aimed at one coin (the per-reply 1%-of-reserve cap usually binds first). */
const STAKE_LAMPORTS = (LAM * 3n) / 10n; // 0.30 SOL
/** Smallest buy worth paying the transaction fee for. */
const MIN_BUY_LAMPORTS = LAM / 200n; // 0.005 SOL
/** Entry window: slots since the CreateEvent. */
const MIN_AGE = 0;
const MAX_AGE = 3;
/** Real SOL reserve window at decision time. */
const MIN_REAL_SOL = (LAM * 3n) / 10n; // 0.30 SOL
const MAX_REAL_SOL = LAM * 30n; // 30 SOL
/** Most distinct wallets that may have bought before entry (creator included). */
const MAX_BUYERS = 2;
/** Minimum price run-up over the create price at decision time (15%). */
const MIN_RUNUP_NUM = 23n; // price >= create price * 23/20
const MIN_RUNUP_DEN = 20n;
/** Exits: take profit +12%, stop loss -20%, time limit 20 slots. */
const TP_NUM = 28n; // value >= cost * 28/25
const TP_DEN = 25n;
const SL_NUM = 4n; // value <= cost * 4/5
const SL_DEN = 5n;
const MAX_HOLD_SLOTS = 20;
/** Slippage tolerance: wide open, the bot decides on the latest reserves and exits fast. */
const SLIPPAGE_BPS = 10_000;

// ---------------------------------------------------------------- per-coin tape

interface Tape {
  createdSlot: number;
  creator: Pubkey;
  /** Create-time virtual reserves: the price the run-up is measured against. */
  vq0: bigint;
  vt0: bigint;
  /** Distinct wallets that bought the coin (creator included). */
  buyers: Set<Pubkey>;
  /** The creator sold at least once. */
  devSold: boolean;
  /** Slots since create at which this coin was last considered (not needed, kept minimal). */
}

interface Held {
  openedSlot: number;
  peakValue: bigint;
  exiting: boolean;
}

/** Ceiling division for non-negative bigints. */
function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

/**
 * What selling `tokens` against (vq, vt) would pay after curve fees (protocol + creator).
 * Mirrors the harness's sell math: q = t*vq/(vt+t), fees ceil on q.
 */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  const fee = ceilDiv(q * 95n, 10_000n) + ceilDiv(q * 30n, 10_000n);
  const out = q - fee;
  return out > 0n ? out : 0n;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { createdSlot: -1, creator: '', vq0: 0n, vt0: 0n, buyers: new Set(), devSold: false };
    tapes.set(mint, t);
  }
  return t;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const txFee = state.txFeeLamports();

    // Fold this batch's events into the tapes.
    const traded = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapeOf(e.mint);
        t.createdSlot = e.slot;
        t.creator = e.creator;
        t.vq0 = BigInt(e.virtual_quote_reserves);
        t.vt0 = BigInt(e.virtual_token_reserves);
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        if (e.is_buy) t.buyers.add(e.user);
        else if (e.user === t.creator) t.devSold = true;
        traded.add(e.mint);
      } else {
        // CompleteEvent: nothing to record; state.curves marks it complete.
      }
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const pendingByMint = new Map<Pubkey, boolean>();
    for (const po of state.pending.values()) pendingByMint.set(po.order.mint, true);

    // Exits first: take profit, stop loss, time limit, creator sold.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) held.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete) continue;
      const value = sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves) - txFee;
      if (value > h.peakValue) h.peakValue = value;
      const cost = pos.cost_lamports;
      let exit = h.exiting;
      if (!exit && value * TP_DEN >= cost * TP_NUM) exit = true;
      if (!exit && value * SL_DEN <= cost * SL_NUM) exit = true;
      if (!exit && now - h.openedSlot >= MAX_HOLD_SLOTS) exit = true;
      if (!exit && tapeOf(mint).devSold) exit = true;
      if (!exit) continue;
      h.exiting = true;
      let sellPending = false;
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIPPAGE_BPS });
    }

    // Entries: one stake per coin, only in its first slots, only with early momentum
    // from at most two buyers.
    let free = state.freeCashLamports();
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= cap || slotsLeft <= 0) break;
      if (held.has(mint) || pendingByMint.has(mint)) continue;
      const t = tapes.get(mint);
      const curve = state.curves.get(mint);
      if (t === undefined || curve === undefined || curve.complete) continue;
      if (t.createdSlot < 0) continue;
      const age = now - t.createdSlot;
      if (age < MIN_AGE || age > MAX_AGE) continue;
      const rq = curve.real_quote_reserves;
      if (rq < MIN_REAL_SOL || rq > MAX_REAL_SOL) continue;
      if (t.devSold) continue;
      if (t.buyers.size > MAX_BUYERS) continue;
      // Run-up check in exact integer math: vq/vt >= (6/5) * vq0/vt0.
      if (t.vq0 <= 0n || t.vt0 <= 0n) continue;
      if (curve.virtual_quote_reserves * t.vt0 * MIN_RUNUP_DEN < MIN_RUNUP_NUM * t.vq0 * curve.virtual_token_reserves) continue;
      const sizeCap = state.maxBuyLamports(mint);
      let amount = STAKE_LAMPORTS < sizeCap ? STAKE_LAMPORTS : sizeCap;
      if (amount > free - txFee) amount = free - txFee;
      if (amount < MIN_BUY_LAMPORTS) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS });
      free -= amount + txFee;
      slotsLeft -= 1;
      held.set(mint, { openedSlot: now, peakValue: 0n, exiting: false });
    }
    return orders;
  },
});
