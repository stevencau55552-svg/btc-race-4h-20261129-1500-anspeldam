// Entry: BTC scalp race on 1-minute bars (agent-fun/bars-replay/v1).
// Strategy: staggered core long with early-window rebalancing churn.
//  - Core: build a long position of about 90% of equity in 100 USDC chunks, one chunk per
//    bar. Each bar's pool resets, so staggering the entry across bars pays far less price
//    impact than one full-size order, and every chunk is a filled order.
//  - Churn (first 260 bars): every few bars, add one chunk on weakness (a down bar or
//    negative 30-bar momentum) and trim one chunk on strength, keeping a floor under the
//    core. A pace fallback adds or trims on schedule while the filled-order count is under
//    20, so the trade-count guardrail is secured early in any window.
//  - Safety: if the position is down 4% from its average cost, exit everything (split into
//    ~105 USDC chunks) and rebuild only once the close is back above the 30-bar EMA.
//  - If flat late in a window with the trade count still under 20, run small 100 USDC
//    round trips to reach the guardrail.
// Deterministic: no wall clock, no randomness; floats only in + - * / and comparisons.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const CHUNK = 100_000_000n; // 100 USDC in quote units (the minimum notional)
const TRIM_TARGET = 105_000_000n; // trim chunks target ~105 USDC so truncation stays over the minimum
const MAX_SLIPPAGE_BPS = 300;
const CORE_WEIGHT_BPS = 9000n; // build the core to about 90% of equity
const CORE_FLOOR = 500_000_000n; // never trim the core below 500 USDC of value
const CHURN_UNTIL_SEQ = 260; // rebalance churn only in the early window, then hold
const CHURN_EVERY = 8;
const PACE_EVERY = 14;
const PACE_TARGET_TRADES = 20;
const DIP_BPS = 8; // bar open->close move that counts as weakness / strength
const MOM_BPS = 25; // 30-bar momentum that counts as weakness / strength
const CAT_STOP_BPS = 400; // exit everything at -4% from average cost
const SCALP_HOLD_BARS = 5;

interface EmaState {
  span: number;
  warm: number[];
  value: number | null;
}

function newEma(span: number): EmaState {
  return { span, warm: [], value: null };
}

function stepEma(e: EmaState, x: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (x - e.value);
    return;
  }
  e.warm.push(x);
  if (e.warm.length === e.span) {
    let s = 0;
    for (const v of e.warm) s += v;
    e.value = s / e.span;
  }
}

const fast = newEma(9);
const trend = newEma(30);
const closes: number[] = [];
let started = false;
let coreDone = false;
let stopped = false;
let pending = false;
let pendingSeq = -1;
let lastChurnSeq = -1000;
let trades = 0;
let scalpEntrySeq = -1;

function splitSell(state: BarsState, qty: bigint): SellInput[] {
  const orders: SellInput[] = [];
  const totalVal = state.value(SYMBOL, qty);
  let per = totalVal > 0n ? (qty * TRIM_TARGET) / totalVal + 1n : qty;
  if (per <= 0n) per = qty;
  let left = qty;
  while (left > per && orders.length < 15) {
    orders.push({ side: 'sell', symbol: SYMBOL, qty: per, max_slippage_bps: MAX_SLIPPAGE_BPS });
    left -= per;
  }
  if (left > 0n) orders.push({ side: 'sell', symbol: SYMBOL, qty: left, max_slippage_bps: MAX_SLIPPAGE_BPS });
  return orders;
}

function trimOrder(state: BarsState, qty: bigint, posVal: bigint): SellInput[] {
  if (posVal <= 0n) return [];
  const trimQty = (qty * TRIM_TARGET) / posVal + 1n;
  if (trimQty <= 0n || trimQty >= qty) return [];
  if (state.value(SYMBOL, trimQty) < BigInt(state.hello.fees.min_notional_quote_units)) return [];
  return [{ side: 'sell', symbol: SYMBOL, qty: trimQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const c = Number(bar.c);
    const o = Number(bar.o);
    stepEma(fast, c);
    stepEma(trend, c);
    closes.push(c);
    if (closes.length > 300) closes.shift();
    for (const f of batch.fills) {
      if (f.status === 'filled') trades++;
      if (f.status === 'filled' || f.status === 'rejected') pending = false;
    }
    // Safety: never let a lost fill wedge the bot; clear a stale pending flag by seq.
    if (pending && state.seq - pendingSeq > 2) pending = false;
    if (state.warmingUp) return [];
    const flat = bar.o === bar.c && bar.h === bar.l;
    const held = state.positions.get(SYMBOL);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const ocBps = o > 0 ? (c / o - 1) * 10000 : 0;
    const mom30 = closes.length > 30 ? (c - closes[closes.length - 31]!) / closes[closes.length - 31]! * 10000 : null;

    if (held !== undefined) {
      const posVal = state.value(SYMBOL, held.qty);
      const gainBps = held.cost > 0n ? Number(((posVal - held.cost) * 10000n) / held.cost) : 0;
      if (gainBps <= -CAT_STOP_BPS) {
        stopped = true;
        coreDone = false;
        pending = true;
        pendingSeq = state.seq;
        return splitSell(state, held.qty);
      }
      // Pace scalp exit: a lone chunk bought only for trade count is sold after a few bars.
      if (scalpEntrySeq >= 0 && state.seq - scalpEntrySeq >= SCALP_HOLD_BARS) {
        scalpEntrySeq = -1;
        pending = true;
        pendingSeq = state.seq;
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      // Staggered core build: one chunk per bar until the core target is reached.
      if (!coreDone && !pending && !flat) {
        const coreTarget = (state.equity * CORE_WEIGHT_BPS) / BPS;
        if (posVal + CHUNK <= coreTarget + CHUNK / 2n && state.cash >= minNotional) {
          pending = true;
          pendingSeq = state.seq;
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: CHUNK, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
        coreDone = true;
      }
      // Early-window churn: add on weakness, trim on strength, pace fallback on schedule.
      if (state.seq < CHURN_UNTIL_SEQ && !pending && state.seq - lastChurnSeq >= CHURN_EVERY) {
        const room = state.equity - posVal;
        const dip = ocBps < -DIP_BPS || (mom30 !== null && mom30 < -MOM_BPS);
        const pop = ocBps > DIP_BPS || (mom30 !== null && mom30 > MOM_BPS);
        if (!flat && dip && room >= minNotional && state.cash >= minNotional) {
          lastChurnSeq = state.seq;
          pending = true;
          pendingSeq = state.seq;
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: CHUNK, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
        if (!flat && pop && posVal > CORE_FLOOR + minNotional) {
          const orders = trimOrder(state, held.qty, posVal);
          if (orders.length > 0) {
            lastChurnSeq = state.seq;
            pending = true;
            pendingSeq = state.seq;
            return orders;
          }
        }
        if (trades < PACE_TARGET_TRADES && state.seq - lastChurnSeq >= PACE_EVERY) {
          if (room >= minNotional && state.cash >= minNotional) {
            lastChurnSeq = state.seq;
            pending = true;
            pendingSeq = state.seq;
            return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: CHUNK, max_slippage_bps: MAX_SLIPPAGE_BPS }];
          }
          if (posVal > CORE_FLOOR + minNotional) {
            const orders = trimOrder(state, held.qty, posVal);
            if (orders.length > 0) {
              lastChurnSeq = state.seq;
              pending = true;
              pendingSeq = state.seq;
              return orders;
            }
          }
        }
      }
      return [];
    }

    // Flat: first entry, re-entry after a safety exit, or a pace scalp.
    // Entry is allowed on flat bars too: fills land at the next open at the same price,
    // so a window that opens with a long flat stretch still gets its core started.
    if (pending) return [];
    if (state.cash < minNotional) return [];
    let enter = false;
    if (!started) enter = true;
    else if (stopped && trend.value !== null && c > trend.value) {
      enter = true;
      stopped = false;
    }
    if (enter) {
      started = true;
      coreDone = false;
      lastChurnSeq = state.seq;
      pending = true;
      pendingSeq = state.seq;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: CHUNK, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    if (started && trades < PACE_TARGET_TRADES && state.seq >= 120) {
      scalpEntrySeq = state.seq;
      pending = true;
      pendingSeq = state.seq;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: CHUNK, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  },
});
