import type {
  BotDirectionReadout,
  Candle,
  IndicatorSnapshot,
  KrutonsScore,
  KrutonsWeights,
  MarketRegime,
  StrategyId
} from '../shared/types';
import { atrLast, detectRegime, ema, round, smaLast, stdDevLast } from './indicators';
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

// ---------- Daily Volatility-Compression (Squeeze) Live Strategies ----------

function isBbCompressedAt(closes: number[], i: number, pctThreshold: number, lookbackBars: number): boolean {
  if (i < 85) return false;
  const widths: number[] = [];
  for (let k = i - 65; k < i; k++) {
    const ws = closes.slice(k - 19, k + 1);
    const m = smaLast(ws, 20);
    const s = stdDevLast(ws, 20, m);
    widths.push(m > 0 ? (4 * s) / m : 0);
  }
  const sorted = [...widths].sort((a, b) => a - b);
  const thresh = sorted[Math.floor(sorted.length * pctThreshold)] ?? 0;
  return widths.slice(-lookbackBars).some((w) => w <= thresh);
}

interface DailySqueezeSpec {
  bbPct: number;
  lookbackBars: number;
  require4hUptrend: boolean;
  minVolRatio: number; // 0 = no volume filter
  initAtrMult: number;
  trailAtrMult: number;
}

export const DAILY_SQUEEZE_SPECS: Record<
  | 'squeeze_1d_bb30_atr25'
  | 'scan_squeeze_vol_1d_125'
  | 'scan_squeeze_vol_1d_150'
  | 'squeeze_conf_1d_4h_uptrend'
  | 'squeeze_conf_1d_4h_up_vol',
  DailySqueezeSpec
> = {
  squeeze_1d_bb30_atr25: {
    bbPct: 0.30,
    lookbackBars: 5,
    require4hUptrend: false,
    minVolRatio: 0,
    initAtrMult: 2.0,
    trailAtrMult: 2.5
  },
  scan_squeeze_vol_1d_125: {
    bbPct: 0.35,
    lookbackBars: 5,
    require4hUptrend: false,
    minVolRatio: 1.25,
    initAtrMult: 2.0,
    trailAtrMult: 2.5
  },
  scan_squeeze_vol_1d_150: {
    bbPct: 0.30,
    lookbackBars: 5,
    require4hUptrend: false,
    minVolRatio: 1.5,
    initAtrMult: 2.0,
    trailAtrMult: 2.5
  },
  squeeze_conf_1d_4h_uptrend: {
    bbPct: 0.30,
    lookbackBars: 5,
    require4hUptrend: true,
    minVolRatio: 0,
    initAtrMult: 2.0,
    trailAtrMult: 2.5
  },
  squeeze_conf_1d_4h_up_vol: {
    bbPct: 0.30,
    lookbackBars: 5,
    require4hUptrend: true,
    minVolRatio: 1.25,
    initAtrMult: 2.0,
    trailAtrMult: 2.5
  }
};

export function isDailySqueezeStrategy(id: StrategyId): id is keyof typeof DAILY_SQUEEZE_SPECS {
  return id in DAILY_SQUEEZE_SPECS;
}

/**
 * Exact live evaluation of the 5 validated BACKTEST.md daily-squeeze strategies.
 * Uses daily (1d) candles + 4h candles (for 4h EMA50 > EMA200 alignment where required).
 */
export function evaluateDailySqueezeEntry(params: {
  strategy: keyof typeof DAILY_SQUEEZE_SPECS;
  d1Candles: Candle[];
  h4Candles: Candle[];
  livePrice: number;
  indFallback: IndicatorSnapshot;
  weights: KrutonsWeights;
}): StrategyCandidate | null {
  const { strategy, d1Candles, h4Candles, livePrice, indFallback, weights } = params;
  const spec = DAILY_SQUEEZE_SPECS[strategy];
  if (d1Candles.length < 90 || livePrice <= 0) return null;

  // Build closes using live price on the active daily bar
  const closes = d1Candles.map((c) => c.close);
  const i = closes.length - 1;
  closes[i] = livePrice;

  const m = smaLast(closes.slice(i - 19, i + 1), 20);
  const sd = stdDevLast(closes.slice(i - 19, i + 1), 20, m);
  const upper = m + 2 * sd;
  const brokeUp = livePrice > upper && closes[i - 1] <= upper;
  if (!brokeUp) return null;

  if (!isBbCompressedAt(closes, i, spec.bbPct, spec.lookbackBars)) return null;

  let volRatio = 1;
  const avgVol20 = smaLast(d1Candles.slice(Math.max(0, i - 20), i).map((c) => c.volume), 20);
  if (avgVol20 > 0) {
    // Use active daily bar volume (or prior completed bar if daily candle just opened)
    const activeVol = Math.max(d1Candles[i].volume, d1Candles[i - 1].volume * 0.9);
    volRatio = activeVol / avgVol20;
  }
  if (spec.minVolRatio > 0 && volRatio < spec.minVolRatio) return null;

  if (spec.require4hUptrend) {
    if (h4Candles.length < 205) return null;
    const h4Closes = h4Candles.map((c) => c.close);
    h4Closes[h4Closes.length - 1] = livePrice;
    const e50 = ema(h4Closes, 50);
    const e200 = ema(h4Closes, 200);
    const li = h4Closes.length - 1;
    if (!(h4Closes[li] > e50[li] && e50[li] > e200[li])) return null;
  }

  const atr1d = atrLast(d1Candles.slice(Math.max(0, i - 20), i + 1), 14);
  if (atr1d <= 0) return null;
  const stopDist = Math.max(atr1d * spec.initAtrMult, livePrice * 0.02);
  const stopPrice = round(livePrice - stopDist, priceDecimals(livePrice));
  // Display target = 4.0x ATR (trailing stop 2.5x ATR actually manages winners!)
  const targetPrice = round(livePrice + atr1d * 4.0, priceDecimals(livePrice));

  const krutons = scoreKrutons(indFallback, weights, 'momentum_breakout');
  const regime = detectRegime(indFallback);

  return {
    strategy,
    side: 'long',
    price: livePrice,
    stopPrice,
    targetPrice,
    regime,
    krutons,
    indicators: { ...indFallback, price: livePrice, atr: atr1d, atrPct: round((atr1d / livePrice) * 100, 3) },
    reasoning: `${strategy}: 1d BB squeeze (<=${Math.round(spec.bbPct * 100)}th pct) broke upper BB ${fmt(upper)}${spec.require4hUptrend ? ' + 4h EMA50>EMA200 uptrend' : ''}${spec.minVolRatio > 0 ? ` + rel vol ${volRatio.toFixed(2)}x` : ''}. Init stop 2.0x ATR (${fmt(stopPrice)}), trail 2.5x ATR, exit below BB mid ${fmt(m)}.`
  };
}

export function checkDailySqueezeExit(params: {
  livePrice: number;
  stopPrice: number;
  highestPrice: number;
  d1Candles: Candle[];
  trailAtrMult: number;
}): { shouldExit: boolean; reason?: 'stop_loss' | 'mean_revert'; nextStopPrice: number } {
  const { livePrice, stopPrice, highestPrice, d1Candles, trailAtrMult } = params;
  let nextStop = stopPrice;

  if (livePrice <= nextStop) {
    return { shouldExit: true, reason: 'stop_loss', nextStopPrice: nextStop };
  }

  if (d1Candles.length >= 22) {
    const i = d1Candles.length - 1;
    const atr1d = atrLast(d1Candles.slice(Math.max(0, i - 20), i + 1), 14);
    if (atr1d > 0 && trailAtrMult > 0) {
      const candidateTrail = highestPrice - atr1d * trailAtrMult;
      if (candidateTrail > nextStop) nextStop = candidateTrail;
    }
    const closes = d1Candles.slice(i - 19, i + 1).map((c) => c.close);
    closes[closes.length - 1] = livePrice;
    const bbMid = smaLast(closes, 20);
    if (livePrice < bbMid) {
      return { shouldExit: true, reason: 'mean_revert', nextStopPrice: nextStop };
    }
  }

  return { shouldExit: false, nextStopPrice: nextStop };
}

// ---------- Round 5 Daily Donchian (20/10) from BB Compression + EMA200 ----------

export const DONCHIAN_R5_SPEC = {
  id: 'don_r5_1d_20_10_bb_ema200' as const,
  entryLen: 20,
  exitLen: 10,
  bbPct: 0.30,
  lookbackBars: 5,
  initAtrMult: 2.0,
  trailAtrMult: 2.5,
  warmup: 205
};

export function isDonchianStrategy(id: StrategyId): id is 'don_r5_1d_20_10_bb_ema200' {
  return id === DONCHIAN_R5_SPEC.id;
}

export function evaluateDonchianEntry(params: {
  d1Candles: Candle[];
  livePrice: number;
  indFallback: IndicatorSnapshot;
  weights: KrutonsWeights;
}): StrategyCandidate | null {
  const { d1Candles, livePrice, indFallback, weights } = params;
  if (d1Candles.length < DONCHIAN_R5_SPEC.warmup || livePrice <= 0) return null;

  const closes = d1Candles.map((c) => c.close);
  const i = closes.length - 1;
  closes[i] = livePrice;

  const e200 = ema(closes, 200);
  if (livePrice <= e200[i]) return null;
  if (!isBbCompressedAt(closes, i, DONCHIAN_R5_SPEC.bbPct, DONCHIAN_R5_SPEC.lookbackBars)) return null;

  let hh = -Infinity;
  for (let j = i - DONCHIAN_R5_SPEC.entryLen; j < i; j++) {
    hh = Math.max(hh, d1Candles[j].high);
  }
  if (livePrice <= hh) return null;

  const atr1d = atrLast(d1Candles.slice(Math.max(0, i - 20), i + 1), 14);
  if (atr1d <= 0) return null;
  const stopDist = Math.max(atr1d * DONCHIAN_R5_SPEC.initAtrMult, livePrice * 0.02);
  const stopPrice = round(livePrice - stopDist, priceDecimals(livePrice));
  const targetPrice = round(livePrice + atr1d * 4.0, priceDecimals(livePrice));

  const krutons = scoreKrutons(indFallback, weights, 'momentum_breakout');
  const regime = detectRegime(indFallback);

  return {
    strategy: DONCHIAN_R5_SPEC.id,
    side: 'long',
    price: livePrice,
    stopPrice,
    targetPrice,
    regime,
    krutons,
    indicators: { ...indFallback, price: livePrice, atr: atr1d, atrPct: round((atr1d / livePrice) * 100, 3) },
    reasoning: `${DONCHIAN_R5_SPEC.id}: 1d Donchian(20) high break > ${fmt(hh)} from BB(20) compression (<=30th pct) with close > EMA200 (${fmt(e200[i])}). Init stop 2.0x ATR (${fmt(stopPrice)}), trail 2.5x ATR, exit below 10d low.`
  };
}

export function checkDonchianExit(params: {
  livePrice: number;
  stopPrice: number;
  highestPrice: number;
  d1Candles: Candle[];
  trailAtrMult?: number;
}): { shouldExit: boolean; reason?: 'stop_loss' | 'trailing_stop' | 'mean_revert'; nextStopPrice: number } {
  const { livePrice, stopPrice, highestPrice, d1Candles, trailAtrMult = DONCHIAN_R5_SPEC.trailAtrMult } = params;
  let nextStop = stopPrice;

  if (livePrice <= nextStop) {
    return { shouldExit: true, reason: 'stop_loss', nextStopPrice: nextStop };
  }

  if (d1Candles.length >= 22) {
    const i = d1Candles.length - 1;
    const atr1d = atrLast(d1Candles.slice(Math.max(0, i - 20), i + 1), 14);
    if (atr1d > 0 && trailAtrMult > 0) {
      const trail = highestPrice - atr1d * trailAtrMult;
      if (trail > nextStop) nextStop = trail;
      if (livePrice <= nextStop) {
        return { shouldExit: true, reason: 'trailing_stop', nextStopPrice: nextStop };
      }
    }
    let ll = Infinity;
    for (let j = i - DONCHIAN_R5_SPEC.exitLen; j < i; j++) {
      ll = Math.min(ll, d1Candles[j].low);
    }
    if (livePrice < ll) {
      return { shouldExit: true, reason: 'mean_revert', nextStopPrice: nextStop };
    }
  }

  return { shouldExit: false, nextStopPrice: nextStop };
}

/**
 * Read-only, display-only 'Bot direction' beta readout.
 * LONG mirrors the existing daily BB(20) squeeze breakout above upper band.
 * SHORT is the strict unvalidated mirror (daily BB squeeze breakdown below lower band).
 * NEVER influences Krutons scoring, live strategy evaluation, or auto-entry.
 */
export function evaluateBotDirection(params: {
  d1Candles: Candle[];
  livePrice: number;
  krutons: KrutonsScore;
}): BotDirectionReadout {
  const { d1Candles, livePrice, krutons } = params;
  const c = krutons.components;
  const biasTag =
    c.momentumTrend >= 65 && c.volumeSurge >= 55
      ? 'Bullish momentum & volume'
      : c.momentumTrend <= 40 && c.volumeSurge >= 50
        ? 'Weak trend with active volume'
        : c.momentumTrend <= 40
          ? 'Weak/bearish trend'
          : 'Neutral / mixed components';
  const krutonsBias = `${biasTag} (mom ${Math.round(c.momentumTrend)} · vol ${Math.round(c.volumeSurge)} · mr ${Math.round(c.meanReversion)})`;

  if (d1Candles.length < 90 || livePrice <= 0) {
    return {
      direction: 'NONE',
      label: 'No direction',
      beta: true,
      validated: false,
      basis: 'Insufficient daily history (<90 bars)',
      entryPrice: null,
      stopPrice: null,
      targetPrice: null,
      stopDistPct: null,
      expectedR: null,
      krutonsBias,
      upperBand: null,
      lowerBand: null,
      midBand: null,
      compressed: false,
      reasoning: `Need at least 90 daily candles for the BB(20) squeeze check (${d1Candles.length} available).`
    };
  }

  const closes = d1Candles.map((bar) => bar.close);
  const i = closes.length - 1;
  closes[i] = livePrice;

  const mid = smaLast(closes.slice(i - 19, i + 1), 20);
  const sd = stdDevLast(closes.slice(i - 19, i + 1), 20, mid);
  const upper = mid + 2 * sd;
  const lower = mid - 2 * sd;
  const compressed = isBbCompressedAt(closes, i, 0.30, 5);
  const brokeUp = livePrice > upper && closes[i - 1] <= upper;
  const brokeDown = livePrice < lower && closes[i - 1] >= lower;
  const atr1d = atrLast(d1Candles.slice(Math.max(0, i - 20), i + 1), 14);
  const dec = priceDecimals(livePrice);

  if (compressed && brokeUp && atr1d > 0) {
    const stopDist = Math.max(atr1d * 2.0, livePrice * 0.02);
    const stopPrice = round(livePrice - stopDist, dec);
    const targetPrice = round(livePrice + atr1d * 4.0, dec);
    const expectedR = stopDist > 0 ? round((targetPrice - livePrice) / stopDist, 2) : null;
    return {
      direction: 'LONG',
      label: 'LONG',
      beta: true,
      validated: false,
      basis: 'Daily BB(20) squeeze (≤30th pct) breakout above upper band',
      entryPrice: livePrice,
      stopPrice,
      targetPrice,
      stopDistPct: round((stopDist / livePrice) * 100, 2),
      expectedR,
      krutonsBias,
      upperBand: round(upper, dec),
      lowerBand: round(lower, dec),
      midBand: round(mid, dec),
      compressed: true,
      reasoning: `Daily squeeze breakout above upper BB ${fmt(upper)}. Would-be 2.0x ATR stop ${fmt(stopPrice)}, 4.0x ATR target ${fmt(targetPrice)}. Display only — live auto-entry is gated separately.`
    };
  }

  if (compressed && brokeDown && atr1d > 0) {
    const stopDist = Math.max(atr1d * 2.0, livePrice * 0.02);
    const stopPrice = round(livePrice + stopDist, dec);
    const targetPrice = round(Math.max(0, livePrice - atr1d * 4.0), dec);
    const rewardDist = Math.max(0, livePrice - targetPrice);
    const expectedR = stopDist > 0 ? round(rewardDist / stopDist, 2) : null;
    return {
      direction: 'SHORT',
      label: 'SHORT',
      beta: true,
      validated: false,
      basis: 'Mirror daily BB(20) squeeze breakdown below lower band — BETA / UNVALIDATED',
      entryPrice: livePrice,
      stopPrice,
      targetPrice,
      stopDistPct: round((stopDist / livePrice) * 100, 2),
      expectedR,
      krutonsBias,
      upperBand: round(upper, dec),
      lowerBand: round(lower, dec),
      midBand: round(mid, dec),
      compressed: true,
      reasoning: `Mirror squeeze breakdown below lower BB ${fmt(lower)}. SHORT side has NOT been backtested — BETA / UNVALIDATED display only. Would-be 2.0x ATR stop ${fmt(stopPrice)}, 4.0x ATR target ${fmt(targetPrice)}.`
    };
  }

  const squeezeStatus = compressed
    ? `Daily BB(20) is compressed (≤30th pct), waiting for a break above ${fmt(upper)} (LONG) or below ${fmt(lower)} (SHORT, beta).`
    : `Daily BB(20) is not compressed (>30th pct). Upper ${fmt(upper)} · Mid ${fmt(mid)} · Lower ${fmt(lower)}.`;

  return {
    direction: 'NONE',
    label: 'No direction',
    beta: true,
    validated: false,
    basis: compressed ? 'Compressed — no band break' : 'No daily BB squeeze setup',
    entryPrice: null,
    stopPrice: null,
    targetPrice: null,
    stopDistPct: null,
    expectedR: null,
    krutonsBias,
    upperBand: round(upper, dec),
    lowerBand: round(lower, dec),
    midBand: round(mid, dec),
    compressed,
    reasoning: squeezeStatus
  };
}
