// Entry: BTC scalp race on 1-minute bars (agent-fun/bars-replay/v1).
// Strategy: multi-scale trend following with volatility-aware sizing and ATR exits.
//  - Trend: EMA(9) vs EMA(34) on closes; enter long only when fast > slow, slow rising,
//    close above slow, and price breaks the rolling 20-bar high with positive 15-bar momentum.
//  - Volatility gate: ATR(14) must be large enough that a typical move can clear the
//    round-trip cost (fee 4 bps + slippage 2 bps + price impact on each side).
//  - Sizing: a fraction of equity, additionally capped so the estimated price impact
//    against the latest close depth stays small; never below the 100 USDC minimum notional.
//  - Exits: ATR stop, ATR target, ATR trailing stop after profit, EMA cross down,
//    maximum hold time, then a short cooldown before the next entry.
//  - Flat bars (open = high = low = close) never trigger a fresh entry.
// Deterministic: no wall clock, no randomness; floats only in + - * / and comparisons.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const FAST_SPAN = 9;
const SLOW_SPAN = 34;
const ATR_SPAN = 14;
const BREAKOUT_BARS = 20;
const MOM_BARS = 15;
const MAX_SLIPPAGE_BPS = 60;
const COOLDOWN_BARS = 3;
const MAX_HOLD_BARS = 45;
const MIN_ATR_BPS = 8; // need ~8 bps of typical 1-bar range to trade
const STOP_ATR = 1.5;
const TARGET_ATR = 2.5;
const TRAIL_ATR = 1.2;
const SIZE_FRACTION_BPS = 3500; // 35% of equity per entry, before the impact cap
const MAX_IMPACT_BPS = 6;

interface EmaState {
  span: number;
  warm: number[];
  value: number | null;
  prev: number | null;
}

interface BotState {
  fast: EmaState;
  slow: EmaState;
  closes: number[];
  highs: number[];
  prevClose: number | null;
  atrWarm: number[];
  atr: number | null;
  entrySeq: number;
  entryPrice: number;
  entryAtr: number;
  peak: number;
  lastExitSeq: number;
  pendingEntry: boolean;
}

function newEma(span: number): EmaState {
  return { span, warm: [], value: null, prev: null };
}

function stepEma(e: EmaState, x: number): void {
  e.prev = e.value;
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

const bot: BotState = {
  fast: newEma(FAST_SPAN),
  slow: newEma(SLOW_SPAN),
  closes: [],
  highs: [],
  prevClose: null,
  atrWarm: [],
  atr: null,
  entrySeq: -1,
  entryPrice: 0,
  entryAtr: 0,
  peak: 0,
  lastExitSeq: -1000,
  pendingEntry: false,
};

function pushBar(bar: Bar): void {
  const c = Number(bar.c);
  const h = Number(bar.h);
  const l = Number(bar.l);
  stepEma(bot.fast, c);
  stepEma(bot.slow, c);
  bot.closes.push(c);
  bot.highs.push(h);
  if (bot.closes.length > 120) bot.closes.shift();
  if (bot.highs.length > 120) bot.highs.shift();
  if (bot.prevClose !== null) {
    let tr = h - l;
    const a = h - bot.prevClose;
    const b = l - bot.prevClose;
    const aa = a < 0 ? -a : a;
    const bb = b < 0 ? -b : b;
    if (aa > tr) tr = aa;
    if (bb > tr) tr = bb;
    if (bot.atr === null) {
      bot.atrWarm.push(tr);
      if (bot.atrWarm.length === ATR_SPAN) {
        let s = 0;
        for (const v of bot.atrWarm) s += v;
        bot.atr = s / ATR_SPAN;
      }
    } else {
      bot.atr = (bot.atr * (ATR_SPAN - 1) + tr) / ATR_SPAN;
    }
  }
  bot.prevClose = c;
}

function rollingHigh(n: number): number | null {
  if (bot.highs.length <= n) return null;
  let m = bot.highs[bot.highs.length - n - 1]!;
  for (let i = bot.highs.length - n; i < bot.highs.length - 1; i++) {
    if (bot.highs[i]! > m) m = bot.highs[i]!;
  }
  return m;
}

function momentum(n: number): number | null {
  if (bot.closes.length <= n) return null;
  const now = bot.closes[bot.closes.length - 1]!;
  const then = bot.closes[bot.closes.length - 1 - n]!;
  if (then === 0) return null;
  return (now - then) / then;
}

function entrySignal(bar: Bar): boolean {
  if (bot.fast.value === null || bot.slow.value === null || bot.atr === null) return false;
  if (bot.slow.prev === null) return false;
  // Flat bar: no fresh entry.
  if (bar.o === bar.c && bar.h === bar.l) return false;
  const c = Number(bar.c);
  if (!(bot.fast.value > bot.slow.value)) return false;
  if (!(bot.slow.value > bot.slow.prev)) return false;
  if (!(c > bot.slow.value)) return false;
  if (!(c > bot.fast.value)) return false;
  const atrBps = (bot.atr / c) * 10000;
  if (atrBps < MIN_ATR_BPS) return false;
  const hi = rollingHigh(BREAKOUT_BARS);
  if (hi === null || !(c > hi)) return false;
  const mom = momentum(MOM_BARS);
  if (mom === null || !(mom > 0.001)) return false;
  return true;
}

function exitSignal(state: BarsState, bar: Bar): boolean {
  const held = state.positions.get(SYMBOL);
  if (held === undefined) return false;
  const c = Number(bar.c);
  if (c > bot.peak) bot.peak = c;
  const age = state.seq - bot.entrySeq;
  // Hard ATR stop and target around the entry price.
  if (bot.entryAtr > 0) {
    if (c <= bot.entryPrice - STOP_ATR * bot.entryAtr) return true;
    if (c >= bot.entryPrice + TARGET_ATR * bot.entryAtr) return true;
    // Trailing stop once in profit.
    if (bot.peak > bot.entryPrice && c <= bot.peak - TRAIL_ATR * bot.entryAtr) return true;
  }
  // Trend break.
  if (bot.fast.value !== null && bot.slow.value !== null && bot.fast.value < bot.slow.value) return true;
  if (age >= MAX_HOLD_BARS) return true;
  return false;
}

function entrySize(state: BarsState): bigint {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let size = (state.equity * BigInt(SIZE_FRACTION_BPS)) / BPS;
  if (size > state.cash) size = state.cash;
  // Cap by estimated impact against the latest close depth: binary-search the largest
  // size whose impact stays at or below MAX_IMPACT_BPS (impact grows with size).
  const impact = state.impactBps(SYMBOL, size);
  if (impact !== null && impact > BigInt(MAX_IMPACT_BPS)) {
    let lo = 0n;
    let hi = size;
    for (let i = 0; i < 40; i++) {
      const mid = (lo + hi) / 2n;
      const imp = state.impactBps(SYMBOL, mid);
      if (imp === null || imp <= BigInt(MAX_IMPACT_BPS)) lo = mid;
      else hi = mid;
    }
    size = lo;
  }
  if (size < minNotional) return 0n;
  return size;
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    pushBar(bar);
    // Learn the entry fill price/ATR from fills reported on this batch.
    for (const f of batch.fills) {
      if (f.symbol === SYMBOL && f.side === 'buy' && f.status === 'filled') {
        bot.entrySeq = state.seq;
        bot.entryPrice = Number(f.price);
        bot.entryAtr = bot.atr ?? 0;
        bot.peak = bot.entryPrice;
        bot.pendingEntry = false;
      }
      if (f.symbol === SYMBOL && f.side === 'sell' && f.status === 'filled') {
        bot.lastExitSeq = state.seq;
        bot.entrySeq = -1;
      }
      if (f.symbol === SYMBOL && f.status === 'rejected') bot.pendingEntry = false;
    }
    if (state.warmingUp) return [];
    const held = state.positions.get(SYMBOL);
    if (held !== undefined) {
      if (exitSignal(state, bar)) {
        const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [sell];
      }
      return [];
    }
    if (bot.pendingEntry) return [];
    if (state.seq - bot.lastExitSeq <= COOLDOWN_BARS) return [];
    if (!entrySignal(bar)) return [];
    const size = entrySize(state);
    if (size === 0n) return [];
    bot.pendingEntry = true;
    const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS };
    return [buy];
  },
});
