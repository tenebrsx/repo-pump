import type {
  IndicatorSnapshot,
  KrutonsComponents,
  KrutonsScore,
  KrutonsTier,
  KrutonsWeights,
  StrategyId
} from '../shared/types';
import { DEFAULT_KRUTONS_WEIGHTS } from '../shared/types';
import { clamp, round } from './indicators';

export function getKrutonsTier(total: number): KrutonsTier {
  if (total >= 90) return 'Extreme';
  if (total >= 70) return 'High';
  if (total >= 40) return 'Medium';
  return 'Low';
}

export function normalizeWeights(raw: KrutonsWeights): KrutonsWeights {
  const keys: Array<keyof KrutonsWeights> = [
    'meanReversion',
    'momentumTrend',
    'volumeSurge',
    'volatilityRegime',
    'liquidity'
  ];
  const bounded: KrutonsWeights = { ...raw };
  for (const k of keys) {
    bounded[k] = clamp(Number.isFinite(raw[k]) ? raw[k] : DEFAULT_KRUTONS_WEIGHTS[k], 0.04, 0.45);
  }
  const sum = keys.reduce((s, k) => s + bounded[k], 0);
  if (sum <= 0) return { ...DEFAULT_KRUTONS_WEIGHTS };
  for (const k of keys) {
    bounded[k] = round(bounded[k] / sum, 4);
  }
  // Fix tiny rounding drift on liquidity
  const drift = round(1 - keys.reduce((s, k) => s + bounded[k], 0), 4);
  bounded.liquidity = round(clamp(bounded.liquidity + drift, 0.04, 0.45), 4);
  return bounded;
}

export function computeKrutonsComponents(
  ind: IndicatorSnapshot,
  strategyHint?: StrategyId
): KrutonsComponents {
  // 1. Mean-reversion stretch (z-score + RSI oversold alignment)
  // Rewards deep downside stretch for mean_reversion, and healthy pullback/non-overextended for momentum
  let meanReversion: number;
  if (strategyHint === 'mean_reversion') {
    const zPart = clamp((-ind.zScore - 0.5) * 34, 0, 68);
    const rsiPart = clamp((48 - ind.rsi) * 1.6, 0, 32);
    meanReversion = zPart + rsiPart;
  } else if (strategyHint === 'momentum_breakout' || strategyHint === 'volatility_scanner') {
    // Avoid chasing extreme upper exhaustion (> 3.0 z)
    if (ind.zScore >= 0.4 && ind.zScore <= 2.3) meanReversion = 78 - Math.abs(ind.zScore - 1.3) * 12;
    else if (ind.zScore > 2.3) meanReversion = clamp(70 - (ind.zScore - 2.3) * 35, 10, 65);
    else meanReversion = clamp(45 + ind.zScore * 20, 15, 65);
  } else {
    // General scanner view: reward either stretched downside OR clean momentum zone
    const downStretch = clamp((-ind.zScore - 0.4) * 35, 0, 95);
    const upLaunch = ind.zScore >= 0.5 && ind.zScore <= 2.2 ? 60 + (2.2 - Math.abs(ind.zScore - 1.3)) * 12 : 25;
    meanReversion = Math.max(downStretch, upLaunch);
  }

  // 2. Momentum / Trend alignment
  let momentumTrend = 30;
  if (ind.ema50 > ind.ema200) momentumTrend += 30;
  if (ind.price > ind.ema50) momentumTrend += 15;
  if (ind.price > ind.vwap) momentumTrend += 10;
  if (ind.trendSlopePct > 0.5) momentumTrend += clamp(ind.trendSlopePct * 6, 0, 15);
  else if (ind.trendSlopePct < -2 && strategyHint === 'mean_reversion') {
    // Knife-catching penalty for mean reversion in steep waterfall
    momentumTrend = Math.max(10, momentumTrend - Math.abs(ind.trendSlopePct) * 5);
  } else if (strategyHint === 'mean_reversion' && ind.price < ind.ema50 && ind.ema50 >= ind.ema200 * 0.96) {
    // Pullback inside broader neutral/uptrend is ideal
    momentumTrend = Math.max(momentumTrend, 72);
  }

  // 3. Volume surge vs 20-bar average
  // 1.0x = 38, 1.5x = 60, 2.0x = 76, 3.0x+ = 94+
  let volumeSurge = 20;
  if (ind.volumeSurge >= 1) {
    volumeSurge = clamp(38 + Math.log2(ind.volumeSurge) * 38, 35, 100);
  } else {
    volumeSurge = clamp(ind.volumeSurge * 38, 5, 38);
  }

  // 4. Volatility regime (sweet spot for tradable crypto moves without pure chaos)
  // Best between 0.8% and 3.5% hourly ATR
  let volatilityRegime = 40;
  if (ind.atrPct >= 0.7 && ind.atrPct <= 3.5) {
    const dist = Math.abs(ind.atrPct - 1.9);
    volatilityRegime = clamp(96 - dist * 16, 68, 96);
  } else if (ind.atrPct < 0.7) {
    volatilityRegime = clamp((ind.atrPct / 0.7) * 65, 10, 65);
  } else {
    // Extreme chaos penalizes slightly so bot doesn't blindly get whipsawed
    volatilityRegime = clamp(78 - (ind.atrPct - 3.5) * 10, 20, 78);
  }

  // 5. Liquidity (24h quote volume + spread tightness + optional spoof-aware ±1% order-book depth)
  const volUsd = Math.max(1, ind.quoteVolume24h);
  let liquidity: number;
  if (typeof ind.depth1PctUsd === 'number' && Number.isFinite(ind.depth1PctUsd) && ind.depth1PctUsd >= 0) {
    // Rebalanced 3-input liquidity score (0-100): 45% 24h volume, 25% spread tightness, 30% spoof-aware ±1% depth
    const volScore = clamp((Math.log10(volUsd) - 4.5) * 24, 5, 100);
    const spreadScore = clamp(100 - Math.max(0, ind.spreadBps - 2) * 2.5, 0, 100);
    const depthScore =
      ind.depth1PctUsd > 0 ? clamp((Math.log10(Math.max(1, ind.depth1PctUsd)) - 3.5) * 32, 0, 100) : 0;
    liquidity = clamp(volScore * 0.45 + spreadScore * 0.25 + depthScore * 0.30, 0, 100);
  } else {
    // Legacy 2-input fallback (used by auto-entry gating & historical backtests without depth)
    const volScore = clamp((Math.log10(volUsd) - 4.5) * 24, 5, 95);
    const spreadPenalty = clamp((ind.spreadBps - 5) * 1.4, 0, 35);
    liquidity = clamp(volScore - spreadPenalty + 5, 5, 100);
  }

  return {
    meanReversion: round(clamp(meanReversion, 0, 100), 1),
    momentumTrend: round(clamp(momentumTrend, 0, 100), 1),
    volumeSurge: round(clamp(volumeSurge, 0, 100), 1),
    volatilityRegime: round(clamp(volatilityRegime, 0, 100), 1),
    liquidity: round(clamp(liquidity, 0, 100), 1)
  };
}

export function scoreKrutons(
  ind: IndicatorSnapshot,
  weights: KrutonsWeights = DEFAULT_KRUTONS_WEIGHTS,
  strategyHint?: StrategyId
): KrutonsScore {
  const w = normalizeWeights(weights);
  const components = computeKrutonsComponents(ind, strategyHint);
  const rawTotal =
    components.meanReversion * w.meanReversion +
    components.momentumTrend * w.momentumTrend +
    components.volumeSurge * w.volumeSurge +
    components.volatilityRegime * w.volatilityRegime +
    components.liquidity * w.liquidity;
  const total = round(clamp(rawTotal, 0, 100), 1);
  return {
    total,
    tier: getKrutonsTier(total),
    components,
    weightsUsed: w
  };
}
