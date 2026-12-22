import type { Candle, IndicatorSnapshot, MarketRegime } from '../shared/types';

export function ema(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out = new Array<number>(values.length);
  out[0] = values[0];
  for (let i = 1; i < values.length; i++) {
    out[i] = values[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

export function smaLast(values: number[], period: number): number {
  if (values.length === 0) return 0;
  const start = Math.max(0, values.length - period);
  let sum = 0;
  let count = 0;
  for (let i = start; i < values.length; i++) {
    sum += values[i];
    count++;
  }
  return count > 0 ? sum / count : 0;
}

export function stdDevLast(values: number[], period: number, mean?: number): number {
  if (values.length === 0) return 0;
  const start = Math.max(0, values.length - period);
  const m = mean ?? smaLast(values, period);
  let sumSq = 0;
  let count = 0;
  for (let i = start; i < values.length; i++) {
    const d = values[i] - m;
    sumSq += d * d;
    count++;
  }
  return count > 1 ? Math.sqrt(sumSq / count) : 0;
}

export function rsiLast(closes: number[], period = 14): number {
  if (closes.length < period + 1) return 50;
  let avgGain = 0;
  let avgLoss = 0;
  const start = closes.length - period - 1;
  for (let i = start + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) avgGain += diff;
    else avgLoss -= diff;
  }
  avgGain /= period;
  avgLoss /= period;
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

export function atrLast(candles: Candle[], period = 14): number {
  if (candles.length < 2) {
    return candles.length === 1 ? Math.max(candles[0].high - candles[0].low, candles[0].close * 0.005) : 0;
  }
  const start = Math.max(1, candles.length - period);
  let sum = 0;
  let count = 0;
  for (let i = start; i < candles.length; i++) {
    const cur = candles[i];
    const prev = candles[i - 1];
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close)
    );
    sum += tr;
    count++;
  }
  return count > 0 ? sum / count : 0;
}

export function vwapLast(candles: Candle[], period = 24): number {
  if (candles.length === 0) return 0;
  const start = Math.max(0, candles.length - period);
  let pv = 0;
  let vol = 0;
  for (let i = start; i < candles.length; i++) {
    const c = candles[i];
    const typical = (c.high + c.low + c.close) / 3;
    pv += typical * c.volume;
    vol += c.volume;
  }
  return vol > 0 ? pv / vol : candles[candles.length - 1].close;
}

export function computeIndicators(
  candles: Candle[],
  opts?: { quoteVolume24h?: number; priceChange24h?: number; spreadBps?: number }
): IndicatorSnapshot | null {
  if (candles.length < 25) return null;
  const closes = candles.map((c) => c.close);
  const volumes = candles.map((c) => c.volume);
  const price = closes[closes.length - 1];
  if (!Number.isFinite(price) || price <= 0) return null;

  const bbPeriod = 20;
  const bbMiddle = smaLast(closes, bbPeriod);
  const sd = stdDevLast(closes, bbPeriod, bbMiddle);
  const bbUpper = bbMiddle + 2 * sd;
  const bbLower = bbMiddle - 2 * sd;
  const bbWidthPct = bbMiddle > 0 ? ((bbUpper - bbLower) / bbMiddle) * 100 : 0;
  const zScore = sd > 0 ? (price - bbMiddle) / sd : 0;

  const rsi = rsiLast(closes, 14);
  const atr = atrLast(candles, 14);
  const atrPct = price > 0 ? (atr / price) * 100 : 0;
  const vwap = vwapLast(candles, 24);

  const ema20Arr = ema(closes, 20);
  const ema50Arr = ema(closes, 50);
  const ema200Arr = ema(closes, 200);
  const ema20 = ema20Arr[ema20Arr.length - 1];
  const ema50 = ema50Arr[ema50Arr.length - 1];
  const ema200 = ema200Arr[ema200Arr.length - 1];

  const lookbackStart = Math.max(0, candles.length - 21);
  let high20 = -Infinity;
  let low20 = Infinity;
  // Prior 20 bars excluding the latest candle for clean breakout detection
  for (let i = lookbackStart; i < candles.length - 1; i++) {
    if (candles[i].high > high20) high20 = candles[i].high;
    if (candles[i].low < low20) low20 = candles[i].low;
  }
  if (!Number.isFinite(high20)) high20 = price;
  if (!Number.isFinite(low20)) low20 = price;

  // Volume surge compares latest completed/active volume against trailing 20-bar mean (excl. latest)
  const prevVolumes = volumes.slice(Math.max(0, volumes.length - 21), volumes.length - 1);
  const avgVol20 = prevVolumes.length > 0 ? prevVolumes.reduce((a, b) => a + b, 0) / prevVolumes.length : 1;
  const recentVol = volumes[volumes.length - 1];
  // If latest candle just started and is super tiny, also look at prior closed candle
  const prevClosedVol = volumes.length >= 2 ? volumes[volumes.length - 2] : recentVol;
  const effectiveVol = Math.max(recentVol, prevClosedVol * 0.9);
  const volumeSurge = avgVol20 > 0 ? effectiveVol / avgVol20 : 1;

  // Approximate 24h change if not supplied (24 bars on 1h)
  const refIdx = Math.max(0, candles.length - 25);
  const derived24hChg = closes[refIdx] > 0 ? ((price - closes[refIdx]) / closes[refIdx]) * 100 : 0;

  // Trend slope over last 10 bars of EMA20
  const slopeIdx = Math.max(0, ema20Arr.length - 11);
  const trendSlopePct =
    ema20Arr[slopeIdx] > 0 ? ((ema20 - ema20Arr[slopeIdx]) / ema20Arr[slopeIdx]) * 100 : 0;

  const quoteVolume24h =
    opts?.quoteVolume24h ??
    candles
      .slice(Math.max(0, candles.length - 24))
      .reduce((sum, c) => sum + (c.quoteVolume ?? c.volume * c.close), 0);

  return {
    price,
    zScore: round(zScore, 3),
    rsi: round(rsi, 2),
    volumeSurge: round(volumeSurge, 2),
    ema20,
    ema50,
    ema200,
    atr,
    atrPct: round(atrPct, 3),
    bbUpper,
    bbMiddle,
    bbLower,
    bbWidthPct: round(bbWidthPct, 3),
    vwap,
    high20,
    low20,
    spreadBps: round(opts?.spreadBps ?? 6, 2),
    quoteVolume24h,
    priceChange24h: round(opts?.priceChange24h ?? derived24hChg, 2),
    trendSlopePct: round(trendSlopePct, 3)
  };
}

export function detectRegime(ind: IndicatorSnapshot): MarketRegime {
  // Priority: extreme volatility / dead volume first, then directional trend, else ranging
  if (ind.volumeSurge < 0.45 && ind.quoteVolume24h < 2_500_000) {
    return 'low_volume';
  }
  if (ind.atrPct >= 3.2 || ind.bbWidthPct >= 14) {
    return 'high_volatility';
  }
  const emaGapPct = ind.ema200 > 0 ? ((ind.ema50 - ind.ema200) / ind.ema200) * 100 : 0;
  if (ind.ema50 > ind.ema200 && ind.price >= ind.ema50 * 0.99 && (emaGapPct > 0.6 || ind.trendSlopePct > 1.2)) {
    return 'trending_up';
  }
  if (ind.ema50 < ind.ema200 && ind.price <= ind.ema50 * 1.01 && (emaGapPct < -0.6 || ind.trendSlopePct < -1.2)) {
    return 'trending_down';
  }
  return 'ranging';
}

export function round(n: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

export function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}
