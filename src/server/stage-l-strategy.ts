import type { Candle } from '../shared/types';
import { round } from './indicators';

// =====================================================================
// STAGE L — PUMP EXHAUSTION SHORT (15m) — LOCKED DOT SPEC
// Zero threshold tuning. Every constant frozen below.
// =====================================================================

export const STAGE_L_SPEC = {
  minPumpReturn: 0.15, // Close(P)/Close(P-1) - 1 >= 15%
  minRetraceFraction: 0.35, // Close(E) retraces >= 35% of Close(P)-Close(P-1), staying > Close(P-1)
  maxTakerBuyQuoteRatio: 0.45, // takerBuyQuoteVol(E) / totalQuoteVol(E) <= 45%
  stopAtrPeriod: 14, // ATR(14) from 15m candles strictly BEFORE P
  stopAtrMult: 0.25, // Stop = High(P) + 0.25 * ATR(14)
  targetRMult: 1.5, // Target = Entry - 1.5 * (Stop - Entry)
  timeStopBars15m: 8, // 8 x 15m = 2 hours
  feeRatePerSide: 0.001, // 0.10%
  slipRatePerSide: 0.001, // 10 bps
  stressedRiskPerPosPct: 0.5, // Arm C sizing: 0.5% stressed risk/trade
  stressedPortfolioBudgetPct: 2.0, // Arm C sizing: shared 2.0% portfolio stressed risk budget
  stressedAtrMult: 0.5
} as const;

export interface Candle15m extends Candle {
  quoteVolume: number;
  takerBuyQuoteVolume: number;
}

export interface ConfirmationResult {
  confirmed: boolean;
  failedHigh: boolean;
  retraceFraction: number;
  retraceOk: boolean;
  abovePrevClose: boolean;
  takerBuyRatio: number | null;
  takerSellOk: boolean;
  signal2Passed: boolean;
  signal3Passed: boolean;
}

export function isQualifyingPump15m(pBar: Candle15m, prevBar: Candle15m): boolean {
  if (!(prevBar.close > 0) || !(pBar.close > 0)) return false;
  return pBar.close / prevBar.close - 1 >= STAGE_L_SPEC.minPumpReturn;
}

export function evaluatePumpConfirmationE(
  pBar: Candle15m,
  prevBar: Candle15m,
  eBar: Candle15m
): ConfirmationResult {
  const gain = pBar.close - prevBar.close;
  const failedHigh = eBar.high <= pBar.high;
  const retraceFraction = gain > 0 ? (pBar.close - eBar.close) / gain : 0;
  const retraceOk = retraceFraction >= STAGE_L_SPEC.minRetraceFraction;
  const abovePrevClose = eBar.close > prevBar.close;
  const signal2Passed = failedHigh && retraceOk && abovePrevClose;

  const takerBuyRatio =
    eBar.quoteVolume > 0 && Number.isFinite(eBar.takerBuyQuoteVolume)
      ? eBar.takerBuyQuoteVolume / eBar.quoteVolume
      : null;
  const takerSellOk =
    takerBuyRatio !== null && takerBuyRatio <= STAGE_L_SPEC.maxTakerBuyQuoteRatio;
  const signal3Passed = takerSellOk;

  return {
    confirmed: signal2Passed && signal3Passed,
    failedHigh,
    retraceFraction: round(retraceFraction, 4),
    retraceOk,
    abovePrevClose,
    takerBuyRatio: takerBuyRatio !== null ? round(takerBuyRatio, 4) : null,
    takerSellOk,
    signal2Passed,
    signal3Passed
  };
}

export function computePumpShortLevels(
  rawEntryPrice: number,
  pumpHigh: number,
  atr14BeforePump: number
): { valid: boolean; stopPrice: number; targetPrice: number; stopDist: number } {
  if (!(rawEntryPrice > 0) || !(pumpHigh > 0) || !Number.isFinite(atr14BeforePump) || atr14BeforePump < 0) {
    return { valid: false, stopPrice: 0, targetPrice: 0, stopDist: 0 };
  }
  const stopPrice = pumpHigh + STAGE_L_SPEC.stopAtrMult * atr14BeforePump;
  const stopDist = stopPrice - rawEntryPrice;
  if (!(stopDist > 0)) {
    return { valid: false, stopPrice, targetPrice: 0, stopDist };
  }
  const targetPrice = rawEntryPrice - STAGE_L_SPEC.targetRMult * stopDist;
  if (!(targetPrice > 0) || !(targetPrice < rawEntryPrice)) {
    return { valid: false, stopPrice, targetPrice, stopDist };
  }
  return { valid: true, stopPrice, targetPrice, stopDist };
}

export interface ShortResolution {
  exitTime: number;
  rawExitPrice: number;
  exitReason: 'stop_loss' | 'take_profit' | 'time_stop';
  barsHeld: number;
  gapThroughStop: boolean;
  sameBarBothHit: boolean;
  grossReturnPct: number;
  netReturnPct: number; // net of entry & exit 0.1% fee + 10 bps slippage per side (excluding funding)
}

/**
 * Resolves a short position across forward bars (either 15m or 1m!).
 * Rules:
 *   - Same-bar stop + target => STOP FIRST.
 *   - Gap-through stop (bar.open > stopPrice) => fills at bar.open (worse!).
 *   - Target fills at targetPrice (never grants unearned bonus improvement).
 *   - Time stop closes at close of the last bar in the 2h window.
 *   - Short entry fill = rawEntry * (1 - slip), exit fill = rawExit * (1 + slip).
 */
export function resolvePumpShortOnBars(params: {
  rawEntryPrice: number;
  stopPrice: number;
  targetPrice: number;
  forwardBars: Array<{ time: number; open: number; high: number; low: number; close: number }>;
  maxBars: number;
  feeRate?: number;
  slipRate?: number;
}): ShortResolution | null {
  const { rawEntryPrice, stopPrice, targetPrice, forwardBars, maxBars } = params;
  const feeRate = params.feeRate ?? STAGE_L_SPEC.feeRatePerSide;
  const slipRate = params.slipRate ?? STAGE_L_SPEC.slipRatePerSide;
  if (!(rawEntryPrice > 0) || forwardBars.length === 0) return null;

  const limit = Math.min(forwardBars.length, maxBars);
  const fillEntry = rawEntryPrice * (1 - slipRate);
  let exitTime = forwardBars[limit - 1].time;
  let rawExitPrice = forwardBars[limit - 1].close;
  let exitReason: ShortResolution['exitReason'] = 'time_stop';
  let barsHeld = limit;
  let gapThroughStop = false;
  let sameBarBothHit = false;

  for (let i = 0; i < limit; i++) {
    const b = forwardBars[i];
    // 1) Gap-through stop at bar open (worse fill than stopPrice)
    if (b.open >= stopPrice) {
      exitTime = b.time;
      rawExitPrice = b.open;
      exitReason = 'stop_loss';
      barsHeld = i + 1;
      gapThroughStop = b.open > stopPrice;
      break;
    }
    const hitStop = b.high >= stopPrice;
    const hitTarget = b.low <= targetPrice;
    if (hitStop && hitTarget) {
      // Locked rule: same-bar stop + target => STOP FIRST
      exitTime = b.time;
      rawExitPrice = stopPrice;
      exitReason = 'stop_loss';
      barsHeld = i + 1;
      sameBarBothHit = true;
      break;
    }
    if (hitStop) {
      exitTime = b.time;
      rawExitPrice = stopPrice;
      exitReason = 'stop_loss';
      barsHeld = i + 1;
      break;
    }
    if (hitTarget) {
      exitTime = b.time;
      rawExitPrice = targetPrice;
      exitReason = 'take_profit';
      barsHeld = i + 1;
      break;
    }
  }

  const fillExit = rawExitPrice * (1 + slipRate);
  const grossReturnPct = ((rawEntryPrice - rawExitPrice) / rawEntryPrice) * 100;
  // Short P&L net of entry/exit slippage + entry/exit fees as % of entry notional
  const pricePnlFrac = (fillEntry - fillExit) / fillEntry;
  const feeFrac = feeRate + feeRate * (fillExit / fillEntry);
  const netReturnPct = (pricePnlFrac - feeFrac) * 100;

  return {
    exitTime,
    rawExitPrice,
    exitReason,
    barsHeld,
    gapThroughStop,
    sameBarBothHit,
    grossReturnPct: round(grossReturnPct, 4),
    netReturnPct: round(netReturnPct, 4)
  };
}
