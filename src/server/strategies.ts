import type {
  Candle,
  IndicatorSnapshot,
  KrutonsScore,
  KrutonsWeights,
  MarketRegime,
  StrategyId
} from '../shared/types';
import { detectRegime, round } from './indicators';
import { scoreKrutons } from './krutons';

export interface StrategyParams {
  // Common filters
  allowMajors?: boolean; // default true unless explicitly false
  lowCapsOnly?: boolean;
  rangingOnly?: boolean; // mean_reversion: only allow when regime === 'ranging'
  profileMode?: 'unified' | 'tiered'; // tiered uses different stop/target/vol params for majors vs low-caps
  // Volume / trend filters
  minVolSurge20Bar?: number;
  minVolSurge20d?: number; // real 20-day rolling volume surge multiplier
  requireStrictTrend?: boolean; // EMA50 > EMA200 && price > EMA50 && trendSlopePct > 0
  // Entry tuning
  zScoreMax?: number;
  rsiMax?: number;
  minChange24h?: number;
  maxChange24h?: number;
  // Exit tuning
  stopAtrMult?: number;
  targetAtrMult?: number;
  minStopPct?: number;
  maxHoldHours?: number;
  trailTriggerRiskMult?: number;
  trailGapRiskMult?: number;
  earlyMeanRevertExit?: boolean;
}

export interface StrategyCandidate {
  strategy: StrategyId;
  side: 'long';
  price: number;
  stopPrice: number;
  targetPrice: number;
  regime: MarketRegime;
  krutons: KrutonsScore;
  indicators: IndicatorSnapshot;
  reasoning: string;
}

export interface StrategyExitCheck {
  shouldExit: boolean;
  reason?: 'stop_loss' | 'take_profit' | 'mean_revert' | 'trailing_stop' | 'time_stop';
}

export function isMajorSymbol(symbol: string): boolean {
  return symbol === 'BTCUSDT' || symbol === 'ETHUSDT' || symbol === 'SOLUSDT';
}

export function computeVolSurgeVs20d(candles: Candle[], timeframeBarsPerDay: number): number {
  if (candles.length < 40) return 1;
  const latest = candles[candles.length - 1];
  const prev = candles.length >= 2 ? candles[candles.length - 2] : latest;
  const effectiveVol = Math.max(latest.volume, prev.volume * 0.9);
  const lookbackBars = Math.min(candles.length - 1, Math.round(timeframeBarsPerDay * 20));
  const start = Math.max(0, candles.length - 1 - lookbackBars);
  let sum = 0;
  let count = 0;
  for (let i = start; i < candles.length - 1; i++) {
    sum += candles[i].volume;
    count++;
  }
  const avg = count > 0 ? sum / count : 0;
  return avg > 0 ? effectiveVol / avg : 1;
}

export function evaluateStrategyEntry(
  strategy: StrategyId,
  ind: IndicatorSnapshot,
  candles: Candle[],
  weights: KrutonsWeights,
  opts?: {
    symbol?: string;
    params?: StrategyParams;
    volSurge20d?: number;
  }
): StrategyCandidate | null {
  if (candles.length < 30 || ind.atr <= 0) return null;
  const regime = detectRegime(ind);
  const prevCandle = candles[candles.length - 2];
  const p = opts?.params ?? {};
  const major = opts?.symbol ? isMajorSymbol(opts.symbol) : false;

  if (p.lowCapsOnly && major) return null;
  if (p.allowMajors === false && major) return null;

  if (strategy === 'mean_reversion') {
    // Pause mean reversion in strong trends if rangingOnly is set
    if (p.rangingOnly && regime !== 'ranging') return null;

    const zCap = p.zScoreMax ?? -1.65;
    const rsiCap = p.rsiMax ?? 37;
    const stretched = ind.zScore <= zCap && ind.price <= ind.bbLower * 1.012;
    const oversold = ind.rsi <= rsiCap;
    const notCrash = ind.trendSlopePct > -5.5 && ind.volumeSurge >= 0.8;
    const liquidEnough = ind.quoteVolume24h >= 1_000_000;

    if (!stretched || !oversold || !notCrash || !liquidEnough) return null;

    const krutons = scoreKrutons(ind, weights, strategy);
    const stopMult = p.stopAtrMult ?? (p.profileMode === 'tiered' ? (major ? 1.4 : 2.0) : 1.6);
    const targetMult = p.targetAtrMult ?? (p.profileMode === 'tiered' ? (major ? 1.8 : 2.6) : 2.1);
    const minStopPct = p.minStopPct ?? (major ? 0.01 : 0.015);
    const stopDist = Math.max(ind.atr * stopMult, ind.price * minStopPct);
    const targetDist = Math.max(ind.bbMiddle - ind.price, ind.atr * targetMult);
    const stopPrice = round(ind.price - stopDist, priceDecimals(ind.price));
    const targetPrice = round(ind.price + targetDist, priceDecimals(ind.price));

    return {
      strategy,
      side: 'long',
      price: ind.price,
      stopPrice,
      targetPrice,
      regime,
      krutons,
      indicators: ind,
      reasoning: `Mean reversion: z-score ${ind.zScore.toFixed(2)}, RSI ${ind.rsi.toFixed(1)}, below BB lower (${fmt(ind.bbLower)}), vol ${ind.volumeSurge.toFixed(2)}x, regime ${regime}. Target mean ${fmt(targetPrice)}, ATR stop ${fmt(stopPrice)}.`
    };
  }

  if (strategy === 'momentum_breakout') {
    const vol20d = opts?.volSurge20d ?? ind.volumeSurge;
    const strictTrend = p.requireStrictTrend ?? false;
    const trendOk = strictTrend
      ? ind.ema50 > ind.ema200 && ind.price > ind.ema50 && ind.trendSlopePct > 0.2
      : ind.ema50 >= ind.ema200 * 0.998 && ind.price > ind.ema50;
    const brokeRange = ind.price >= ind.high20 * 0.9985 && ind.price > ind.vwap;
    const minBarVol = p.minVolSurge20Bar ?? (p.profileMode === 'tiered' ? (major ? 1.3 : 1.8) : 1.35);
    const minDVol = p.minVolSurge20d ?? 0;
    const volConfirm = ind.volumeSurge >= minBarVol && vol20d >= minDVol;
    const notExhausted = ind.rsi >= 52 && ind.rsi <= 78 && ind.zScore <= 2.6;
    const liquidEnough = ind.quoteVolume24h >= (major ? 10_000_000 : 1_200_000);
    const greenImpulse = !prevCandle || ind.price >= prevCandle.open * 0.998;

    if (!trendOk || !brokeRange || !volConfirm || !notExhausted || !liquidEnough || !greenImpulse) {
      return null;
    }

    const krutons = scoreKrutons(ind, weights, strategy);
    const stopMult = p.stopAtrMult ?? (p.profileMode === 'tiered' ? (major ? 1.3 : 1.8) : 1.5);
    const targetMult = p.targetAtrMult ?? (p.profileMode === 'tiered' ? (major ? 2.4 : 3.4) : 3.0);
    const minStopPct = p.minStopPct ?? (major ? 0.01 : 0.018);
    const stopDist = Math.max(ind.atr * stopMult, ind.price * minStopPct);
    const targetDist = Math.max(ind.atr * targetMult, stopDist * 1.85);
    const stopPrice = round(ind.price - stopDist, priceDecimals(ind.price));
    const targetPrice = round(ind.price + targetDist, priceDecimals(ind.price));

    return {
      strategy,
      side: 'long',
      price: ind.price,
      stopPrice,
      targetPrice,
      regime,
      krutons,
      indicators: ind,
      reasoning: `Momentum breakout: cleared 20-bar high ${fmt(ind.high20)} & VWAP ${fmt(ind.vwap)}, EMA50>EMA200, vol ${ind.volumeSurge.toFixed(2)}x (20d ${vol20d.toFixed(2)}x), RSI ${ind.rsi.toFixed(1)}, regime ${regime}.`
    };
  }

  if (strategy === 'volatility_scanner') {
    const vol20d = opts?.volSurge20d ?? ind.volumeSurge;
    const minBarVol = p.minVolSurge20Bar ?? (p.profileMode === 'tiered' ? (major ? 1.5 : 2.0) : 1.7);
    const minDVol = p.minVolSurge20d ?? 0;
    const surgingVol = ind.volumeSurge >= minBarVol && vol20d >= minDVol;
    const activeVol = major
      ? ind.atrPct >= 0.6 && ind.atrPct <= 3.5
      : ind.atrPct >= 1.0 && ind.atrPct <= 6.5;
    const minChg = p.minChange24h ?? 2.0;
    const maxChg = p.maxChange24h ?? 38.0;
    const positiveMomentum = ind.priceChange24h >= minChg && ind.priceChange24h <= maxChg;
    const trendOk = p.requireStrictTrend
      ? ind.ema50 > ind.ema200 && ind.price > ind.ema20 && ind.ema20 >= ind.ema50
      : ind.price > ind.ema20 && ind.ema20 >= ind.ema50 * 0.995;
    const notParabolicTop = ind.rsi >= 50 && ind.rsi <= 79 && ind.zScore <= 2.4;
    const liquidEnough = ind.quoteVolume24h >= (major ? 10_000_000 : 1_000_000);

    if (!surgingVol || !activeVol || !positiveMomentum || !trendOk || !notParabolicTop || !liquidEnough) {
      return null;
    }

    const krutons = scoreKrutons(ind, weights, strategy);
    const stopMult = p.stopAtrMult ?? (p.profileMode === 'tiered' ? (major ? 1.3 : 1.75) : 1.45);
    const targetMult = p.targetAtrMult ?? (p.profileMode === 'tiered' ? (major ? 2.3 : 3.2) : 2.8);
    const minStopPct = p.minStopPct ?? (major ? 0.01 : 0.016);
    const stopDist = Math.max(ind.atr * stopMult, ind.price * minStopPct);
    const targetDist = Math.max(ind.atr * targetMult, stopDist * 1.8);
    const stopPrice = round(ind.price - stopDist, priceDecimals(ind.price));
    const targetPrice = round(ind.price + targetDist, priceDecimals(ind.price));

    return {
      strategy,
      side: 'long',
      price: ind.price,
      stopPrice,
      targetPrice,
      regime,
      krutons,
      indicators: ind,
      reasoning: `Volatility scanner: 24h ${ind.priceChange24h.toFixed(1)}%, vol ${ind.volumeSurge.toFixed(2)}x (20d ${vol20d.toFixed(2)}x), ATR ${ind.atrPct.toFixed(2)}%, price > EMA20 (${fmt(ind.ema20)}), RSI ${ind.rsi.toFixed(1)}, regime ${regime}.`
    };
  }

  return null;
}

export function checkStrategyExit(params: {
  strategy: StrategyId;
  price: number;
  entryPrice: number;
  stopPrice: number;
  targetPrice: number;
  highestPrice: number;
  holdingHours: number;
  maxHoldHours: number;
  indicators: IndicatorSnapshot | null;
  trailTriggerRiskMult?: number;
  trailGapRiskMult?: number;
}): StrategyExitCheck {
  const {
    strategy,
    price,
    entryPrice,
    stopPrice,
    targetPrice,
    highestPrice,
    holdingHours,
    maxHoldHours,
    indicators,
    trailTriggerRiskMult = 1.5,
    trailGapRiskMult = 0.9
  } = params;

  if (price <= stopPrice) return { shouldExit: true, reason: 'stop_loss' };
  if (price >= targetPrice) return { shouldExit: true, reason: 'take_profit' };

  // Mean reversion early exit once price reverts above rolling mean (with modest profit)
  if (strategy === 'mean_reversion' && indicators) {
    if (price >= indicators.bbMiddle && price >= entryPrice * 1.004) {
      return { shouldExit: true, reason: 'mean_revert' };
    }
  }

  // Trailing stop once price moves +trailTriggerRiskMult * risk above entry
  const initialRisk = Math.max(entryPrice - stopPrice, entryPrice * 0.008);
  const gainFromEntry = highestPrice - entryPrice;
  if (gainFromEntry >= initialRisk * trailTriggerRiskMult) {
    const trailLevel = highestPrice - initialRisk * trailGapRiskMult;
    if (price <= trailLevel && price > entryPrice * 1.002) {
      return { shouldExit: true, reason: 'trailing_stop' };
    }
  }

  if (holdingHours >= maxHoldHours) {
    return { shouldExit: true, reason: 'time_stop' };
  }

  return { shouldExit: false };
}

export function priceDecimals(price: number): number {
  if (price >= 1000) return 2;
  if (price >= 10) return 3;
  if (price >= 1) return 4;
  if (price >= 0.01) return 5;
  if (price >= 0.0001) return 6;
  return 8;
}

function fmt(n: number): string {
  return n.toFixed(priceDecimals(n));
}
