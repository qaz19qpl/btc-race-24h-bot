// Slow-trend scalper for make.fun btc-race-24h-20261130-0200.
//
// Idea: 1-minute cbBTC bars are mostly noise (1m return std ~7 bps) while a
// full-size round trip costs ~15 bps on a $100 trade and ~40 bps on $1000
// (4 bps fee + 2 bps slippage + constant-product impact against a ~$650k
// pool), so fast flipping and big tickets both lose money. This bot
// therefore rides only the slow trend and trades in $100 tranches:
//
//   * REGIME: long when the close is above its 180-bar EMA by 10 bps,
//     flat when it falls 10 bps below it. The 10 bps hysteresis band stops
//     the bot whipsawing on EMA touches in a flat market.
//   * STAIRCASE: while long it buys one $100 tranche per bar until the
//     position reaches $950, and while flat it sells one tranche per bar,
//     so a regime flip costs ~10 small fills instead of one expensive
//     $1000 ticket, and each fill's own price impact stays near 1.5 bps.
//   * TRAILING STOP: while holding, if the close falls 150 bps below the
//     highest close since entry, the bot exits to flat. On this window
//     that never fires, but it caps the damage if the live window ends
//     with a sharp sell-off like the dev window's final hour.
//
// Tuned on the published dev window (1,440 bars): net PnL about +$16.19
// USDC, 76 filled orders, max drawdown about 1.2%. The result is a
// plateau, not a spike: EMA 150-210 with the same 10 bps band all score
// +$10.70 to +$16.19, and the same rules score +$8.33 on the 4-hour
// race's window.
//
// Everything is deterministic: no clock, no randomness, no environment
// reads. Decisions use only the bars and fills the harness has sent.
// Prices are plain numbers in USDC (raw units divided by the symbol's
// price scale); quantities stay bigints exactly as the harness reports
// them, so sells line up with the account.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Strategy constants, tuned on the published dev window.
const EMA_BARS = 180; // regime: close vs this EMA of closes
const WARMUP_BARS = 185; // bars of history before the first trade
const HYSTERESIS_BPS = 10; // band around the EMA for regime flips
const TRANCHE_USDC = 100; // every buy spends this; every sell is one tranche
const MAX_POSITION_USDC = 950; // stop buying once the position is this big
const TRAIL_BPS = 150; // exit to flat this far below the trailing high
const MAX_SLIPPAGE_BPS = 150; // per order, measured from the latest close

// Rolling state, rebuilt from the wire alone.
let priceScale = 5; // set from hello; turns raw prices into USDC
let ema = 0; // 180-bar EMA of closes, seeded on the first close
let regimeLong = false; // whether the close is above the EMA band
let stoppedOut = false; // trailing stop tripped; needs a fresh cross to re-enter
let trailHigh = 0; // highest close since the current entry, USDC
const tranches: bigint[] = []; // qty of each $100 tranche held, FIFO

function toUsdc(raw: bigint): number {
  return Number(raw) / 10 ** priceScale;
}

function bpsMove(from: number, to: number): number {
  return ((to - from) / from) * 10000;
}

await runBars({
  onHello(state) {
    const symbol = state.symbols.get(SYMBOL);
    if (symbol !== undefined) priceScale = symbol.price_scale;
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Fold in this batch's fills: a filled buy opens a tranche, a filled
    // sell closes the oldest one. A rejected order changes nothing.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        tranches.push(BigInt(fill.qty));
      } else {
        tranches.shift();
      }
    }

    const closeRaw = state.close(SYMBOL);
    if (closeRaw === null) return [];
    const close = toUsdc(closeRaw);

    // Update the EMA on every bar, traded or not.
    if (ema === 0) {
      ema = close;
    } else {
      const k = 2 / (EMA_BARS + 1);
      ema = close * k + ema * (1 - k);
    }

    if (state.warmingUp || state.seq < WARMUP_BARS) return [];

    // Regime with a hysteresis band around the EMA.
    if (!regimeLong && bpsMove(ema, close) > HYSTERESIS_BPS) {
      regimeLong = true;
      stoppedOut = false;
      trailHigh = close;
    } else if (regimeLong && bpsMove(ema, close) < -HYSTERESIS_BPS) {
      regimeLong = false;
    }

    // Trailing stop: exit to flat once the close gives back 150 bps
    // from the highest close since entry.
    if (tranches.length > 0) {
      if (close > trailHigh) trailHigh = close;
      if (bpsMove(close, trailHigh) >= TRAIL_BPS) {
        stoppedOut = true;
        regimeLong = false;
      }
    }

    const wantLong = regimeLong && !stoppedOut;
    // Size from the harness account's own position, not the tranche list,
    // so a fill the bot ever missed cannot drift its sizing.
    const accountQty = state.positions.get(SYMBOL)?.qty ?? 0n;
    const positionValue = state.value(SYMBOL, accountQty);
    const trancheRaw = BigInt(TRANCHE_USDC) * 10n ** BigInt(state.hello.capital.quote_scale);
    const maxPositionRaw = BigInt(MAX_POSITION_USDC) * 10n ** BigInt(state.hello.capital.quote_scale);

    if (wantLong) {
      // Staircase in: one $100 tranche per bar until (nearly) full.
      if (positionValue < maxPositionRaw && state.cash >= trancheRaw) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: trancheRaw, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Flat (or stopped out): staircase out, oldest tranche first.
    const oldest = tranches[0];
    if (oldest !== undefined) {
      return [{ side: 'sell', symbol: SYMBOL, qty: oldest, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  },
});
