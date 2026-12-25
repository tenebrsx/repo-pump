import type { Candle, StrategyId } from '../shared/types';
import { atrLast, ema, round } from './indicators';

// =====================================================================
// FROZEN STAGE 3 DEFINITIONS (see STAGE3_SPEC.md)
// Do NOT tune these thresholds to make any strategy pass.
// =====================================================================

export type CoinTier = 'major' | 'mid' | 'low_cap';
export type Stage3Regime = 'trending' | 'ranging';
export type CellKey = `${CoinTier}:${Stage3Regime}`;

export const ALL_COIN_TIERS: CoinTier[] = ['major', 'mid', 'low_cap'];
export const ALL_STAGE3_REGIMES: Stage3Regime[] = ['trending', 'ranging'];
export const ALL_CELL_KEYS: CellKey[] = [
  'major:trending',
  'major:ranging',
  'mid:trending',
  'mid:ranging',
  'low_cap:trending',
  'low_cap:ranging'
];

export const STAGE3_FROZEN_AT = '2026-12-23T00:51:00-04:00';

export const TIER_THRESHOLDS = {
  major: { minQuoteVol24h: 50_000_000, maxSpreadBps: 10, maxAtrPct1d: 6.0 },
  mid: { minQuoteVol24h: 5_000_000, maxSpreadBps: 20, maxAtrPct1d: 12.0 }
} as const;

export const REGIME_THRESHOLDS = {
  adxPeriod: 14,
  emaPeriod: 200,
  minAdxTrending: 25,
  minEma200SeparationPct: 2.0
} as const;

export interface TierRiskRule {
  tier: CoinTier;
  sizeMultiplier: number;
  maxRiskPerTradePct: number;
  maxAllocationPerCoinPct: number;
  krutonsThreshold: number;
}

export const TIER_RISK_RULES: Record<CoinTier, TierRiskRule> = {
  major: {
    tier: 'major',
    sizeMultiplier: 1.0,
    maxRiskPerTradePct: 2.0,
    maxAllocationPerCoinPct: 25.0,
    krutonsThreshold: 50
  },
  mid: {
    tier: 'mid',
    sizeMultiplier: 0.75,
    maxRiskPerTradePct: 1.5,
    maxAllocationPerCoinPct: 18.75,
    krutonsThreshold: 55
  },
  low_cap: {
    tier: 'low_cap',
    sizeMultiplier: 0.5,
    maxRiskPerTradePct: 1.0,
    maxAllocationPerCoinPct: 12.5,
    krutonsThreshold: 65
  }
};

export function makeCellKey(tier: CoinTier, regime: Stage3Regime): CellKey {
  return `${tier}:${regime}`;
}

/**
 * Daily Wilder ATR(14) as % of latest close price.
 */
export function computeAtrPct1d(d1Candles: Candle[], period = 14): number {
  if (d1Candles.length < period + 1) return 0;
  const last = d1Candles[d1Candles.length - 1];
  if (!last || last.close <= 0) return 0;
  const atr = atrLast(d1Candles.slice(-Math.max(period * 3, period + 2)), period);
  if (!Number.isFinite(atr) || atr <= 0) return 0;
  return (atr / last.close) * 100;
}

/**
 * Wilder ADX(period) — standard directional movement index (0–100).
 * Returns null if insufficient bars (< period * 2 + 1).
 */
export function adxLast(candles: Candle[], period = 14): number | null {
  if (candles.length < period * 2 + 1) return null;

  const tr: number[] = [];
  const plusDm: number[] = [];
  const minusDm: number[] = [];

  for (let i = 1; i < candles.length; i++) {
    const cur = candles[i];
    const prev = candles[i - 1];
    const upMove = cur.high - prev.high;
    const downMove = prev.low - cur.low;
    plusDm.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDm.push(downMove > upMove && downMove > 0 ? downMove : 0);
    tr.push(
      Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close))
    );
  }

  if (tr.length < period * 2) return null;

  let smoothTr = 0;
  let smoothPlus = 0;
  let smoothMinus = 0;
  for (let i = 0; i < period; i++) {
    smoothTr += tr[i];
    smoothPlus += plusDm[i];
    smoothMinus += minusDm[i];
  }

  const dxValues: number[] = [];
  const calcDx = (sTr: number, sP: number, sM: number): number => {
    if (sTr <= 0) return 0;
    const pdi = (sP / sTr) * 100;
    const mdi = (sM / sTr) * 100;
    const denom = pdi + mdi;
    return denom > 0 ? (Math.abs(pdi - mdi) / denom) * 100 : 0;
  };

  dxValues.push(calcDx(smoothTr, smoothPlus, smoothMinus));

  for (let i = period; i < tr.length; i++) {
    smoothTr = smoothTr - smoothTr / period + tr[i];
    smoothPlus = smoothPlus - smoothPlus / period + plusDm[i];
    smoothMinus = smoothMinus - smoothMinus / period + minusDm[i];
    dxValues.push(calcDx(smoothTr, smoothPlus, smoothMinus));
  }

  if (dxValues.length < period) return null;

  let adx = 0;
  for (let i = 0; i < period; i++) adx += dxValues[i];
  adx /= period;
  for (let i = period; i < dxValues.length; i++) {
    adx = (adx * (period - 1) + dxValues[i]) / period;
  }
  return Number.isFinite(adx) ? adx : null;
}

/**
 * Frozen top-down coin tier classification (see STAGE3_SPEC.md §2).
 */
export function classifyCoinTier(params: {
  quoteVolume24h: number;
  spreadBps: number;
  atrPct1d: number;
}): CoinTier {
  const { quoteVolume24h, spreadBps, atrPct1d } = params;
  if (
    Number.isFinite(quoteVolume24h) &&
    Number.isFinite(spreadBps) &&
    Number.isFinite(atrPct1d) &&
    atrPct1d > 0 &&
    quoteVolume24h >= TIER_THRESHOLDS.major.minQuoteVol24h &&
    spreadBps <= TIER_THRESHOLDS.major.maxSpreadBps &&
    atrPct1d <= TIER_THRESHOLDS.major.maxAtrPct1d
  ) {
    return 'major';
  }
  if (
    Number.isFinite(quoteVolume24h) &&
    Number.isFinite(spreadBps) &&
    Number.isFinite(atrPct1d) &&
    atrPct1d > 0 &&
    quoteVolume24h >= TIER_THRESHOLDS.mid.minQuoteVol24h &&
    spreadBps <= TIER_THRESHOLDS.mid.maxSpreadBps &&
    atrPct1d <= TIER_THRESHOLDS.mid.maxAtrPct1d
  ) {
    return 'mid';
  }
  return 'low_cap';
}

export interface Stage3RegimeReading {
  regime: Stage3Regime;
  adx14: number | null;
  ema200: number | null;
  close: number;
  ema200SepPct: number | null;
  aboveEma200: boolean | null;
}

/**
 * Frozen daily regime classifier: ADX(14) + price vs EMA(200) (see STAGE3_SPEC.md §3).
 */
export function classifyStage3Regime(d1Candles: Candle[]): Stage3RegimeReading {
  const last = d1Candles[d1Candles.length - 1];
  if (!last || d1Candles.length < REGIME_THRESHOLDS.emaPeriod) {
    return {
      regime: 'ranging',
      adx14: null,
      ema200: null,
      close: last?.close ?? 0,
      ema200SepPct: null,
      aboveEma200: null
    };
  }
  const closes = d1Candles.map((c) => c.close);
  const emaArr = ema(closes, REGIME_THRESHOLDS.emaPeriod);
  const ema200 = emaArr[emaArr.length - 1];
  const adx14 = adxLast(d1Candles.slice(-90), REGIME_THRESHOLDS.adxPeriod);
  const sepPct = ema200 > 0 ? (Math.abs(last.close - ema200) / ema200) * 100 : null;
  const aboveEma200 = ema200 > 0 ? last.close > ema200 : null;

  const isTrending =
    adx14 !== null &&
    sepPct !== null &&
    adx14 >= REGIME_THRESHOLDS.minAdxTrending &&
    sepPct >= REGIME_THRESHOLDS.minEma200SeparationPct;

  return {
    regime: isTrending ? 'trending' : 'ranging',
    adx14: adx14 !== null ? round(adx14, 2) : null,
    ema200: Number.isFinite(ema200) ? ema200 : null,
    close: last.close,
    ema200SepPct: sepPct !== null ? round(sepPct, 2) : null,
    aboveEma200
  };
}

export interface CellGateEntry {
  cell: CellKey;
  tier: CoinTier;
  regime: Stage3Regime;
  passed: boolean;
  trades: number;
  expectancyPct: number;
  profitFactor: number;
  /** Optional explicit per-cell override (used only when delegated cell spec differs from frozen tier default). */
  krutonsThreshold?: number;
  sizeMultiplier?: number;
}

export type CellGateTable = Partial<Record<StrategyId, Partial<Record<CellKey, CellGateEntry>>>>;

export interface CellGateDecision {
  allowed: boolean;
  cell: CellKey;
  tier: CoinTier;
  regime: Stage3Regime;
  riskRule: TierRiskRule;
  reason: 'cell_passed' | 'cell_missing' | 'cell_not_passed' | 'below_tier_krutons';
  detail: string;
}

/**
 * Pure per-cell gating decision (NOT wired into live engine.ts in Stage 3).
 * A strategy fires on a coin ONLY when that coin's tier + regime cell passed
 * the locked honest gate AND Krutons score clears the tier's minimum bar.
 */
export function evaluateCellGate(params: {
  strategy: StrategyId;
  tier: CoinTier;
  regime: Stage3Regime;
  krutonsScore: number;
  globalKrutonsThreshold: number;
  cellTable: CellGateTable;
}): CellGateDecision {
  const { strategy, tier, regime, krutonsScore, globalKrutonsThreshold, cellTable } = params;
  const cell = makeCellKey(tier, regime);
  const entry = cellTable[strategy]?.[cell];
  const baseRule = TIER_RISK_RULES[tier];
  const ruleKrutons = entry?.krutonsThreshold ?? baseRule.krutonsThreshold;
  const ruleSizeMult = entry?.sizeMultiplier ?? baseRule.sizeMultiplier;
  const effectiveThreshold = Math.max(globalKrutonsThreshold, ruleKrutons);
  const riskRule: TierRiskRule = {
    ...baseRule,
    sizeMultiplier: ruleSizeMult,
    krutonsThreshold: effectiveThreshold
  };

  if (!entry) {
    return {
      allowed: false,
      cell,
      tier,
      regime,
      riskRule,
      reason: 'cell_missing',
      detail: `${strategy} has no validated cell record for ${cell}; skipped.`
    };
  }
  if (!entry.passed) {
    return {
      allowed: false,
      cell,
      tier,
      regime,
      riskRule,
      reason: 'cell_not_passed',
      detail: `${strategy} failed honest gate in cell ${cell} (${entry.trades}t, exp ${entry.expectancyPct.toFixed(3)}%, PF ${entry.profitFactor.toFixed(2)}); skipped.`
    };
  }
  if (krutonsScore < effectiveThreshold) {
    return {
      allowed: false,
      cell,
      tier,
      regime,
      riskRule,
      reason: 'below_tier_krutons',
      detail: `${tier} Krutons bar requires ≥${effectiveThreshold} (got ${krutonsScore.toFixed(1)}); skipped.`
    };
  }
  return {
    allowed: true,
    cell,
    tier,
    regime,
    riskRule,
    reason: 'cell_passed',
    detail: `${strategy} passed cell ${cell} (${entry.trades}t, exp +${entry.expectancyPct.toFixed(3)}%, PF ${entry.profitFactor.toFixed(2)}) with ${riskRule.sizeMultiplier}x size cap and K≥${effectiveThreshold}.`
  };
}
