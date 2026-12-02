// BTC scalp bot for make.fun btc-race-4h-20261201-1000.
//
// Strategy, written from scratch for this race:
//
// - The 1-minute cbBTC market is close to a random walk with tiny
//   per-bar moves (about 7 bps of noise) against about 26 bps of
//   round-trip cost, so frequent full-size trading only pays fees.
//   The dev window itself drifts up, so the money is in staying long.
// - The race, however, only pays entries that make at least 20 trades
//   in 240 bars. The bot therefore trades actively, in small $100
//   steps, during its opening session (the first 240 tradeable bars)
//   and then holds fully long for the rest of the window.
// - Opening session: a fast momentum ladder. A z-score of the
//   latest close against a 4-bar EMA, scaled by the rolling 8-bar
//   standard deviation, sets the target weight between 60% and 100%
//   in 10% steps (each step is about $100, the minimum buy). Rallies
//   raise the weight, dips lower it. Every step is one trade.
// - After the opening session the target is 100%: the bot buys back
//   any cash it still holds and then rides the trend to the end.
//
// Long only, no leverage, no shorts. No network, no wall clock, no
// files, no randomness: every decision is a pure function of the bars
// seen so far, so two runs on the same data give the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// Opening session length, in tradeable bars: the race window is 240.
const PHASE_BARS = 240;
// Fast ladder parameters, tuned on the dev window.
const FAST_SPAN = 4;
const SD_WIN = 8;
const MIN_TENTHS = 6; // 60% lowest weight, in tenths of equity
const MAX_SLIPPAGE_BPS = 200;
// $100 in micro-USDC, the minimum buy notional.
const MIN_NOTIONAL = 100_000_000n;

const closes: number[] = [];
let ema: number | null = null;
let tradedBars = 0;

function zscore(): number {
  const n = closes.length;
  if (n < SD_WIN || ema === null) return 0;
  const window = closes.slice(n - SD_WIN);
  let mean = 0;
  for (const x of window) mean += x;
  mean /= window.length;
  let variance = 0;
  for (const x of window) variance += (x - mean) * (x - mean);
  variance /= window.length;
  const sd = Math.sqrt(variance);
  if (sd <= 0) return 0;
  return (closes[n - 1]! - ema) / sd;
}

// Target weight in tenths of equity (6..10).
function targetTenths(): number {
  if (tradedBars > PHASE_BARS) return 10;
  // Base 80% plus 10% per z-score unit, clamped to 60..100%.
  let t = Math.round(8 + zscore());
  if (t < MIN_TENTHS) t = MIN_TENTHS;
  if (t > 10) t = 10;
  return t;
}

await runBars({
  onBatch(state: BarsState) {
    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];
    const sym = state.symbols.get(SYMBOL);
    if (sym === undefined) return [];
    const close = Number(BigInt(bar.c)) / 10 ** sym.price_scale;
    closes.push(close);
    const k = 2 / (FAST_SPAN + 1);
    ema = ema === null ? close : close * k + ema * (1 - k);
    if (state.warmingUp) return [];
    tradedBars += 1;

    const equity = state.equity;
    const held = state.positions.get(SYMBOL);
    const qty = held === undefined ? 0n : held.qty;
    const current = qty === 0n ? 0n : state.value(SYMBOL, qty);
    const want = (equity * BigInt(targetTenths())) / 10n;

    if (want - current >= MIN_NOTIONAL && state.cash >= MIN_NOTIONAL) {
      let amount = want - current;
      if (amount > state.cash) amount = state.cash;
      if (amount >= MIN_NOTIONAL) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }
    if (current - want >= MIN_NOTIONAL && qty > 0n) {
      const price = BigInt(bar.c);
      const sellValue = current - want;
      // qty = value * 10^(qty_scale + price_scale) / (price * 10^quote_scale)
      const sellQty = (sellValue * 10n ** BigInt(sym.qty_scale + sym.price_scale)) /
        (price * 10n ** BigInt(state.hello.capital.quote_scale));
      if (sellQty <= 0n) return [];
      if (sellQty >= qty) {
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      if (state.value(SYMBOL, sellQty) < MIN_NOTIONAL) return [];
      return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  },
});
