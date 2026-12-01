// TH-1: low-turnover, regime-filtered trend hold with a hard brake.
// Trades CBBTC vs USDC on 1-minute bars. Long only, at most one open
// position, at most one order per reply. Every decision is a pure function
// of the bars seen so far: no wall clock, no randomness, no network, no
// environment. All money maths in integer micro-USDC (1 USDC = 1_000_000
// units); all prices are bigints at the symbol's price_scale. Time comes
// only from bar timestamps.
//
// Design (Opus gate-1): enter only when a slow trend is confirmed
// (EMA60 above EMA240 by 0.10%, close above EMA60, 60-bar return at least
// +0.25%), hold through noise with no take-profit, exit on a hard stop
// (-1.50% from entry fill), a catastrophe trail (-2.00% from the highest
// close once +0.60% in profit), or a regime flip (EMA60 below EMA240 by
// 0.15% with close under EMA240). A $2 probe on the first bar guarantees
// the >= 1 trade guardrail. A brake (equity <= $975 or two consecutive
// hard stops) stops new entries for the rest of the window.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// ---------------------------------------------------------------- constants
// Micro-USDC per USDC.
const MICRO = 1_000_000n;
// Starting equity, 1,000 USDC.
const START_EQUITY = 1_000_000_000n;
// Brake: stop entering once equity has fallen to $975 (-2.5%).
const BRAKE_EQUITY = 975_000_000n;
// Probe buy size: $2.
const PROBE_NOTIONAL = 2_000_000n;
// Minimum buy notional: $1.
const MIN_NOTIONAL = 1_000_000n;
// Depth cap: size at most 0.1% of the latest close depth, so the order's
// own price impact stays near 10 bps even if the pool thins. Calibrated
// against the kit: c_depth is USDC raw units (micro-USDC), and in the dev
// window it sits near $680k (not the $1.38M frozen vault-side figure), so
// the cap binds at roughly $670-680 of notional on a full-size entry.
const DEPTH_CAP_NUM = 1n;
const DEPTH_CAP_DEN = 1000n;
// Warm-up: no real entries before bar 60 (0-based bar index).
const WARMUP_BARS = 60;
// No new entries after bar 1,320 (last two hours ride to the end sale).
const LAST_ENTRY_BAR = 1320;
// The window is 1,440 bars; never order on the last batch (after_end).
const LAST_BAR_INDEX = 1439;
// At most 4 real entries per window.
const MAX_ENTRIES = 4;
// No entry within 60 bars after an exit.
const COOLDOWN_BARS = 60;
// Entry retry: at most 3 attempts while the signal still holds.
const MAX_ENTRY_ATTEMPTS = 3;
// Entry filters.
const MIN_NONFLAT_BARS = 15; // of the last 60 bars
const SIGMA60_CAP_BPS = 25n; // mean |close change| per bar, in bps
const ENTRY_RETURN_MIN_BPS = 25n; // 60-bar return >= +0.25%
const ENTRY_SPREAD_BPS = 10n; // EMA60 > EMA240 by >= 0.10%
const ENTRY_SLIPPAGE_BPS = 25;
const REGIME_SPREAD_BPS = 15n; // EMA60 < EMA240 by >= 0.15%
const REGIME_SLIPPAGE_BPS = 150;
const STOP_PCT_BPS = 150n; // hard stop: -1.50% from entry fill
const STOP_SLIPPAGE_BPS = 300;
const TRAIL_ARM_BPS = 60n; // trail arms once +0.60% in profit
const TRAIL_DROP_BPS = 200n; // trail: -2.00% from highest close
const TRAIL_SLIPPAGE_BPS = 300;
const EXIT_SLIPPAGE_ESCALATED = 10000;
const PROBE_SLIPPAGE_BPS = 100;
const PROBE_SELL_ESCALATED = 10000;
// Fixed-point scale for the EMAs (EMA values are kept scaled by this).
const EMA_SCALE = 1_000_000n;

type ExitKind = 'stop' | 'trail' | 'regime';

// ------------------------------------------------------------------- state
// Bar index of the bar being answered (0-based, counts only batches that
// carried a CBBTC bar and were not warm-up batches).
let barIndex = -1;
// Last bar close time (ms), for gap detection.
let prevBarT: number | null = null;
// Whether each of the last 5 minutes had a gap (missing bar or a
// timestamp jump other than exactly 60,000 ms).
const recentGaps: boolean[] = [];
// Opens and closes of the bars seen, oldest first (trimmed to 240).
const opens: bigint[] = [];
const closes: bigint[] = [];
// EMA60 / EMA240, seeded from the first close, kept scaled by EMA_SCALE.
let ema60: bigint | null = null;
let ema240: bigint | null = null;

// Real position opened by an entry buy (null while flat or while only the
// probe position is held). entryFill is the fill price of the entry buy.
let entryFill: bigint | null = null;
let highestClose: bigint | null = null;
// Exit currently being worked: set when an exit sell is decided, cleared
// when its fill is confirmed. A rejected sell is re-sent next bar with
// max_slippage_bps 10,000.
let pendingExitKind: ExitKind | null = null;
let pendingExitEscalated = false;
// Pending order ids (at most one buy and one sell outstanding at a time).
let pendingBuyId: string | null = null;
let pendingBuyKind: 'entry' | 'probe' | null = null;
let pendingSellId: string | null = null;
let pendingSellKind: ExitKind | 'probe' | null = null;
// Deterministic order-id counter (ids are unique within a run).
let orderCounter = 0;

// Entries used, consecutive hard stops, bar index of the last real exit.
let entriesUsed = 0;
let consecutiveStops = 0;
let lastExitBar = -1000000;
// Attempts spent on the current entry signal (reset when it stops holding).
let entryAttempts = 0;
// Brake flag (latched once equity <= $975 or 2 consecutive hard stops).
let brake = false;

// Probe state machine: buy $2 on the first bar, sell it on the batch
// after it fills, then never again.
let probeStage: 'not-started' | 'buy-sent' | 'bought' | 'sell-sent' | 'done' = 'not-started';
let probeSellEscalated = false;

function nextId(prefix: string): string {
  orderCounter += 1;
  return `${prefix}${orderCounter}`;
}

// ------------------------------------------------------------ indicators
// Push one bar into the indicator state. Returns false when the bar is a
// gap relative to the previous one (used only for the gap filter).
function pushBar(bar: { o: string; c: string; t: number }): void {
  const o = BigInt(bar.o);
  const c = BigInt(bar.c);
  const gap = prevBarT !== null && bar.t - prevBarT !== 60000;
  recentGaps.push(gap);
  if (recentGaps.length > 5) recentGaps.shift();
  prevBarT = bar.t;
  opens.push(o);
  closes.push(c);
  if (opens.length > 240) opens.shift();
  if (closes.length > 240) closes.shift();
  if (ema60 === null || ema240 === null) {
    ema60 = c * EMA_SCALE;
    ema240 = c * EMA_SCALE;
  } else {
    // EMA <- EMA + (2 / (N + 1)) * (close - EMA), fixed-point, truncated.
    ema60 += ((c * EMA_SCALE - ema60) * 2n) / 61n;
    ema240 += ((c * EMA_SCALE - ema240) * 2n) / 241n;
  }
}

function closeNow(): bigint {
  return closes[closes.length - 1];
}

// Close 60 bars ago (undefined until 61 closes are known).
function close60Ago(): bigint | undefined {
  return closes.length >= 61 ? closes[closes.length - 61] : undefined;
}

// Non-flat bars among the last 60: a bar is non-flat when its close
// differs from its open or from the previous bar's close.
function countNonFlat(): number {
  const n = Math.min(60, closes.length);
  let count = 0;
  for (let i = closes.length - n; i < closes.length; i++) {
    const flat = closes[i] === opens[i] && (i === 0 || closes[i] === closes[i - 1]);
    if (!flat) count += 1;
  }
  return count;
}

// Mean absolute close change over the last 60 steps, in bps of the
// current close. Undefined until 61 closes are known.
function sigma60Bps(): bigint | undefined {
  if (closes.length < 61) return undefined;
  let sum = 0n;
  for (let i = closes.length - 60; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    sum += d >= 0n ? d : -d;
  }
  // mean |d| in bps = sum * 10_000 / (60 * close).
  return (sum * 10000n) / (60n * closeNow());
}

function hasRecentGap(): boolean {
  return recentGaps.some((g) => g);
}

// ------------------------------------------------------------- order sizing
// Full-size entry notional: everything but $1 of cash, capped at 0.1% of
// the latest close depth (caps own impact near 10 bps if the pool thins).
function entryNotional(state: BarsState): bigint {
  const depth = state.depthAt(SYMBOL);
  const depthCap = depth === null || depth.length === 0
    ? START_EQUITY
    : (depth[0] * DEPTH_CAP_NUM) / DEPTH_CAP_DEN;
  let size = state.cash - MICRO;
  if (size > depthCap) size = depthCap;
  if (size < MIN_NOTIONAL) size = MIN_NOTIONAL;
  return size;
}

// ------------------------------------------------------------------ fills
// Fold this batch's fills into the pending-order and position state.
// barIdx is the index of the bar being answered (the fill bar).
function processFills(batch: Batch, barIdx: number): void {
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL) continue;
    if (pendingBuyId !== null && fill.client_id === pendingBuyId) {
      const kind = pendingBuyKind;
      pendingBuyId = null;
      pendingBuyKind = null;
      if (fill.status === 'filled') {
        if (kind === 'entry') {
          entryFill = BigInt(fill.price);
          highestClose = entryFill;
          entriesUsed += 1;
          entryAttempts = 0;
        } else if (kind === 'probe') {
          probeStage = 'bought';
        }
      }
      // A rejected buy simply leaves its stage as it was: the probe is
      // re-sent, an entry is retried while its signal holds (attempts
      // were counted when the order was sent).
    }
    if (pendingSellId !== null && fill.client_id === pendingSellId) {
      const kind = pendingSellKind;
      pendingSellId = null;
      pendingSellKind = null;
      if (fill.status === 'filled') {
        if (kind === 'probe') {
          probeStage = 'done';
          probeSellEscalated = false;
        } else if (kind !== null) {
          if (kind === 'stop') consecutiveStops += 1;
          else consecutiveStops = 0;
          lastExitBar = barIdx;
          entryFill = null;
          highestClose = null;
          pendingExitKind = null;
          pendingExitEscalated = false;
        }
      } else {
        // Rejected sell: keep the exit armed; it is re-sent next bar
        // with max_slippage_bps 10,000.
        if (kind === 'probe') {
          probeSellEscalated = true;
        } else if (kind !== null) {
          pendingExitKind = kind;
          pendingExitEscalated = true;
        }
      }
    }
  }
}

// ------------------------------------------------------------------- exits
// Decide an exit for a real position held into this bar. Returns a sell
// order, or null. All exits sell the whole held quantity.
function decideExit(state: BarsState): OrderInput | null {
  if (entryFill === null || ema60 === null || ema240 === null) return null;
  const qty = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (qty <= 0n) return null;
  if (pendingSellId !== null) return null;
  const close = closeNow();
  const fill = entryFill;
  const high = highestClose ?? fill;

  // A rejected exit sell is re-sent, escalated to 10,000 bps.
  if (pendingExitKind !== null) {
    const kind = pendingExitKind;
    const id = nextId('x');
    pendingSellId = id;
    pendingSellKind = kind;
    return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: EXIT_SLIPPAGE_ESCALATED, client_id: id };
  }

  // Hard stop: close <= entry fill x (1 - 1.50%).
  if (close * 10000n <= fill * (10000n - STOP_PCT_BPS)) {
    pendingExitKind = 'stop';
    const id = nextId('x');
    pendingSellId = id;
    pendingSellKind = 'stop';
    return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: STOP_SLIPPAGE_BPS, client_id: id };
  }
  // Catastrophe trail: armed once close >= entry x (1 + 0.60%), then
  // exit when close <= highest close since entry x (1 - 2.00%).
  if (close * 10000n >= fill * (10000n + TRAIL_ARM_BPS) && close * 10000n <= high * (10000n - TRAIL_DROP_BPS)) {
    pendingExitKind = 'trail';
    const id = nextId('x');
    pendingSellId = id;
    pendingSellKind = 'trail';
    return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: TRAIL_SLIPPAGE_BPS, client_id: id };
  }
  // Regime exit: EMA60 below EMA240 by >= 0.15% and close below EMA240.
  if (ema60 * 10000n < ema240 * (10000n - REGIME_SPREAD_BPS) && close * EMA_SCALE < ema240) {
    pendingExitKind = 'regime';
    const id = nextId('x');
    pendingSellId = id;
    pendingSellKind = 'regime';
    return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: REGIME_SLIPPAGE_BPS, client_id: id };
  }
  return null;
}

// ------------------------------------------------------------------ entries
// Entry conditions for this bar (all filters from the design).
function entryConditionsHold(state: BarsState): boolean {
  if (barIndex < WARMUP_BARS) return false;
  if (barIndex > LAST_ENTRY_BAR) return false;
  if (entriesUsed >= MAX_ENTRIES) return false;
  if (brake) return false;
  if (barIndex - lastExitBar < COOLDOWN_BARS) return false;
  if (hasRecentGap()) return false;
  if (ema60 === null || ema240 === null) return false;
  if (countNonFlat() < MIN_NONFLAT_BARS) return false;
  const sigma = sigma60Bps();
  if (sigma === undefined || sigma > SIGMA60_CAP_BPS) return false;
  const ago = close60Ago();
  if (ago === undefined) return false;
  const close = closeNow();
  // 60-bar return >= +0.25%.
  if (close * 10000n < ago * (10000n + ENTRY_RETURN_MIN_BPS)) return false;
  // EMA60 > EMA240 by >= 0.10%, and close > EMA60.
  if (ema60 * 10000n <= ema240 * (10000n + ENTRY_SPREAD_BPS)) return false;
  if (close * EMA_SCALE <= ema60) return false;
  return true;
}

// ------------------------------------------------------------------- batch
function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // Warm-up batches carry no tradeable decision: answer empty.
  if (state.warmingUp) return [];

  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) {
    // A minute with no CBBTC bar: record it as a gap for the filter.
    recentGaps.push(true);
    if (recentGaps.length > 5) recentGaps.shift();
    return [];
  }
  barIndex += 1;
  pushBar(bar);
  processFills(batch, barIndex);

  // Track the highest close since a real entry.
  if (entryFill !== null) {
    const close = closeNow();
    if (highestClose === null || close > highestClose) highestClose = close;
  }

  // Brake: equity at or below $975, or two consecutive hard stops.
  if (!brake && (state.equity <= BRAKE_EQUITY || consecutiveStops >= 2)) brake = true;

  // Never order on the last batch: the harness flattens everything.
  if (barIndex >= LAST_BAR_INDEX) return [];

  const heldQty = state.positions.get(SYMBOL)?.qty ?? 0n;

  // --- Probe: $2 buy on the first bar, sold the batch after it fills.
  // It runs before any real trading and never overlaps a real entry.
  if (probeStage !== 'done') {
    if (probeStage === 'not-started' && pendingBuyId === null) {
      const id = nextId('p');
      pendingBuyId = id;
      pendingBuyKind = 'probe';
      probeStage = 'buy-sent';
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: PROBE_NOTIONAL, max_slippage_bps: PROBE_SLIPPAGE_BPS, client_id: id }];
    }
    if (probeStage === 'buy-sent') {
      // Buy outstanding (or rejected and about to be re-sent): if the
      // fill was rejected, processFills left the stage at 'buy-sent'
      // with no pending id, so re-send it here.
      if (pendingBuyId === null) {
        const id = nextId('p');
        pendingBuyId = id;
        pendingBuyKind = 'probe';
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: PROBE_NOTIONAL, max_slippage_bps: PROBE_SLIPPAGE_BPS, client_id: id }];
      }
      return [];
    }
    if (probeStage === 'bought') {
      // Defensive: if the probe position is gone without a sell fill
      // (it cannot be flattened mid-window, but never let a stuck probe
      // block real entries for the rest of the run), treat it as done.
      if (heldQty <= 0n) {
        probeStage = 'done';
        return [];
      }
      if (heldQty > 0n && pendingSellId === null) {
        const id = nextId('p');
        pendingSellId = id;
        pendingSellKind = 'probe';
        probeStage = 'sell-sent';
        return [{ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: probeSellEscalated ? PROBE_SELL_ESCALATED : PROBE_SLIPPAGE_BPS, client_id: id }];
      }
      return [];
    }
    if (probeStage === 'sell-sent') {
      // Sell outstanding, or rejected: re-send escalated if it came back.
      // If the position is already gone, the probe is done.
      if (heldQty <= 0n) {
        probeStage = 'done';
        return [];
      }
      if (pendingSellId === null && heldQty > 0n) {
        const id = nextId('p');
        pendingSellId = id;
        pendingSellKind = 'probe';
        return [{ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: PROBE_SELL_ESCALATED, client_id: id }];
      }
      return [];
    }
  }

  // --- Real position: exits only (never a buy in the same reply).
  if (entryFill !== null) {
    const exit = decideExit(state);
    return exit === null ? [] : [exit];
  }

  // --- Flat: a real entry, if every filter passes.
  if (pendingBuyId !== null) return [];
  if (!entryConditionsHold(state)) {
    entryAttempts = 0;
    return [];
  }
  if (entryAttempts >= MAX_ENTRY_ATTEMPTS) return [];
  const notional = entryNotional(state);
  if (notional > state.cash) return [];
  entryAttempts += 1;
  const id = nextId('e');
  pendingBuyId = id;
  pendingBuyKind = 'entry';
  return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: ENTRY_SLIPPAGE_BPS, client_id: id }];
}

await runBars({ onBatch });
