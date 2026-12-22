import fs from 'fs';
import path from 'path';
import type { BacktestMetrics, Candle } from '../shared/types';
import { computeMetrics } from './backtester';
import { atrLast, ema, round, smaLast, stdDevLast } from './indicators';

type Tf = '1h' | '4h' | '1d';

const FEE_RATE = 0.001; // 0.1% per side (LOCKED)
const SLIP_RATE = 0.001; // 10 bps per side (LOCKED)
const START_EQUITY = 10_000;
const MAX_RISK_PCT = 0.02;
const MAX_ALLOC_PCT = 0.25;

const PRIMARY_COINS = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'PNUTUSDT', 'MIRAUSDT', 'BMTUSDT',
  'HOMEUSDT', 'BANKUSDT', 'INITUSDT', 'LAYERUSDT', 'GTCUSDT', 'MEMEUSDT'
];
// Clean standard spot crypto holdout — ZERO stock/index-linked tickers (LOCKED)
const CLEAN_HOLDOUT_COINS = [
  'ZKCUSDT', 'STOUSDT', 'KATUSDT', 'ZECUSDT', 'RESOLVUSDT', 'GALAUSDT',
  'WLDUSDT', 'EULUSDT', 'SUIUSDT', 'NEARUSDT', 'DOGEUSDT', 'AVAXUSDT'
];

interface FundingPoint { timeSec: number; rate: number; }
interface OiPoint { timeSec: number; oi: number; }
interface CoinData { symbol: string; candles: Candle[]; funding: FundingPoint[]; oi: OiPoint[]; h4?: Candle[]; }

interface TradeRec {
  symbol: string;
  side: 'long' | 'short';
  entryTime: number;
  exitTime: number;
  netPnlUsd: number;
  netPnlPct: number;
  feesUsd: number;
  slippageUsd: number;
  holdingHours: number;
  isInSample: boolean;
}

interface CoinSummary {
  symbol: string;
  bars: number;
  agg: BacktestMetrics;
  is: BacktestMetrics;
  oos: BacktestMetrics;
}

interface WalkForwardFold {
  fold: number;
  trades: number;
  expectancyPct: number;
  returnPct: number;
  pf: number;
}

interface VariantReport {
  id: string;
  family: string;
  label: string;
  timeframe: Tf;
  avgWinPct: number;
  primaryAgg: BacktestMetrics;
  primaryIS: BacktestMetrics;
  primaryOOS: BacktestMetrics;
  primaryPass: boolean;
  nonInitTrades: number;
  nonInitExpPct: number;
  nonInitPass: boolean;
  holdoutAgg: BacktestMetrics;
  holdoutIS: BacktestMetrics;
  holdoutOOS: BacktestMetrics;
  holdoutPass: boolean;
  finalEnabled: boolean;
  isNearPasser: boolean;
  walkForward?: WalkForwardFold[];
  verdict: string;
  primaryPerCoin: CoinSummary[];
  holdoutPerCoin: CoinSummary[];
  note?: string;
}

// ---------- Technical Helpers: Hurst Exponent & ADX ----------

/**
 * Rescaled-range (R/S) Hurst exponent estimator over log returns.
 * H < 0.5 => mean-reverting character; H ~ 0.5 => random walk; H > 0.5 => trending.
 */
function computeHurst(closes: number[]): number {
  if (closes.length < 48) return 0.5;
  const rets: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const n = rets.length;
  if (n < 32) return 0.5;
  const lags = [8, 16, 32, Math.floor(n / 2)].filter((l, i, arr) => l >= 8 && l <= n && arr.indexOf(l) === i);
  const logLags: number[] = [];
  const logRS: number[] = [];

  for (const lag of lags) {
    const chunks = Math.floor(n / lag);
    if (chunks < 1) continue;
    let rsSum = 0;
    let rsCount = 0;
    for (let c = 0; c < chunks; c++) {
      const seg = rets.slice(c * lag, (c + 1) * lag);
      const mean = seg.reduce((s, v) => s + v, 0) / lag;
      let cum = 0;
      let maxCum = -Infinity;
      let minCum = Infinity;
      let varSum = 0;
      for (const v of seg) {
        const d = v - mean;
        cum += d;
        if (cum > maxCum) maxCum = cum;
        if (cum < minCum) minCum = cum;
        varSum += d * d;
      }
      const std = Math.sqrt(varSum / lag);
      if (std > 0) {
        rsSum += (maxCum - minCum) / std;
        rsCount++;
      }
    }
    if (rsCount > 0 && rsSum > 0) {
      logLags.push(Math.log(lag));
      logRS.push(Math.log(rsSum / rsCount));
    }
  }
  if (logLags.length < 2) return 0.5;
  const mx = logLags.reduce((s, v) => s + v, 0) / logLags.length;
  const my = logRS.reduce((s, v) => s + v, 0) / logRS.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < logLags.length; i++) {
    num += (logLags[i] - mx) * (logRS[i] - my);
    den += (logLags[i] - mx) ** 2;
  }
  return den > 0 ? Math.max(0.05, Math.min(0.95, num / den)) : 0.5;
}

/**
 * Wilder-smoothed ADX(14) trend strength indicator.
 * Low ADX (< 20-22) => weak/no trend (ranging); High ADX (> 25) => strong trend.
 */
function computeAdx(candles: Candle[], period = 14): number {
  if (candles.length < period * 2 + 2) return 25;
  const dxValues: number[] = [];
  let trSmooth = 0;
  let plusDmSmooth = 0;
  let minusDmSmooth = 0;

  for (let i = 1; i < candles.length; i++) {
    const cur = candles[i];
    const prev = candles[i - 1];
    const upMove = cur.high - prev.high;
    const downMove = prev.low - cur.low;
    const plusDm = upMove > downMove && upMove > 0 ? upMove : 0;
    const minusDm = downMove > upMove && downMove > 0 ? downMove : 0;
    const tr = Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close));

    if (i <= period) {
      trSmooth += tr;
      plusDmSmooth += plusDm;
      minusDmSmooth += minusDm;
      if (i < period) continue;
    } else {
      trSmooth = trSmooth - trSmooth / period + tr;
      plusDmSmooth = plusDmSmooth - plusDmSmooth / period + plusDm;
      minusDmSmooth = minusDmSmooth - minusDmSmooth / period + minusDm;
    }
    const plusDi = trSmooth > 0 ? (plusDmSmooth / trSmooth) * 100 : 0;
    const minusDi = trSmooth > 0 ? (minusDmSmooth / trSmooth) * 100 : 0;
    const diSum = plusDi + minusDi;
    dxValues.push(diSum > 0 ? (Math.abs(plusDi - minusDi) / diSum) * 100 : 0);
  }
  if (dxValues.length === 0) return 25;
  const tail = dxValues.slice(-period);
  return tail.reduce((s, v) => s + v, 0) / tail.length;
}

function isBbCompressed(closes: number[], i: number, pctThreshold: number, lookbackBars: number): boolean {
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

// ---------- Data Fetchers ----------

async function fetchBinanceKlines(symbol: string, interval: Tf, maxBars: number): Promise<Candle[]> {
  const out: Candle[] = [];
  let endTime: number | undefined;
  let remaining = maxBars;
  let guard = 0;
  while (remaining > 0 && guard < 4) {
    guard++;
    const limit = Math.min(1000, remaining);
    const url =
      `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}` +
      (endTime ? `&endTime=${endTime}` : '');
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(12_000) });
      if (!res.ok) break;
      const rows = (await res.json()) as Array<Array<string | number>>;
      if (!Array.isArray(rows) || rows.length === 0) break;
      out.unshift(
        ...rows.map((r) => ({
          time: Math.floor(Number(r[0]) / 1000),
          open: Number(r[1]),
          high: Number(r[2]),
          low: Number(r[3]),
          close: Number(r[4]),
          volume: Number(r[5]),
          quoteVolume: Number(r[7]),
          closed: true
        }))
      );
      remaining -= rows.length;
      endTime = Number(rows[0][0]) - 1;
      if (rows.length < limit) break;
    } catch {
      break;
    }
  }
  const map = new Map<number, Candle>();
  for (const c of out) if (Number.isFinite(c.time) && c.close > 0) map.set(c.time, c);
  return Array.from(map.values()).sort((a, b) => a.time - b.time);
}

async function fetchFundingHistory(symbol: string): Promise<FundingPoint[]> {
  try {
    const res = await fetch(`https://fapi.binance.com/fapi/v1/fundingRate?symbol=${symbol}&limit=1000`, {
      signal: AbortSignal.timeout(10_000)
    });
    if (!res.ok) return [];
    const rows = (await res.json()) as Array<{ fundingTime: number; fundingRate: string }>;
    return Array.isArray(rows)
      ? rows.map((r) => ({ timeSec: Math.floor(Number(r.fundingTime) / 1000), rate: Number(r.fundingRate) })).sort((a, b) => a.timeSec - b.timeSec)
      : [];
  } catch {
    return [];
  }
}

async function fetchOiHistory(symbol: string, period: '4h' | '1d' = '4h'): Promise<OiPoint[]> {
  try {
    const res = await fetch(`https://fapi.binance.com/futures/data/openInterestHist?symbol=${symbol}&period=${period}&limit=500`, {
      signal: AbortSignal.timeout(10_000)
    });
    if (!res.ok) return [];
    const rows = (await res.json()) as Array<{ timestamp: number; sumOpenInterest: string }>;
    return Array.isArray(rows)
      ? rows.map((r) => ({ timeSec: Math.floor(Number(r.timestamp) / 1000), oi: Number(r.sumOpenInterest) })).filter((p) => p.oi > 0).sort((a, b) => a.timeSec - b.timeSec)
      : [];
  } catch {
    return [];
  }
}

function getLatestFunding(funding: FundingPoint[], timeSec: number): number | null {
  if (funding.length === 0) return null;
  let lo = 0, hi = funding.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (funding[mid].timeSec <= timeSec) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (ans < 0 || timeSec - funding[ans].timeSec > 86_400) return null;
  return funding[ans].rate;
}

function getOiRatio(oi: OiPoint[], timeSec: number, lookbackBars = 3): number | null {
  if (oi.length < lookbackBars + 1) return null;
  let idx = -1;
  for (let i = oi.length - 1; i >= 0; i--) {
    if (oi[i].timeSec <= timeSec) { idx = i; break; }
  }
  if (idx < lookbackBars || timeSec - oi[idx].timeSec > 86_400) return null;
  return oi[idx - lookbackBars].oi > 0 ? oi[idx].oi / oi[idx - lookbackBars].oi : null;
}

// ---------- Simulation Engine ----------

function toSim(arr: TradeRec[]) {
  return arr.map((t) => ({
    entryTime: t.entryTime,
    exitTime: t.exitTime,
    netPnlUsd: t.netPnlUsd,
    netPnlPct: t.netPnlPct,
    feesUsd: t.feesUsd,
    slippageUsd: t.slippageUsd,
    holdingHours: t.holdingHours
  }));
}

function strictPass(agg: BacktestMetrics, is: BacktestMetrics, oos: BacktestMetrics): boolean {
  return (
    agg.trades >= 5 && agg.expectancyPct > 0 && agg.profitFactor > 1 &&
    is.trades > 0 && is.expectancyPct > 0 &&
    oos.trades > 0 && oos.expectancyPct > 0
  );
}

function runWalkForward(trades: TradeRec[], folds = 3): WalkForwardFold[] {
  if (trades.length < 6) return [];
  const sorted = [...trades].sort((a, b) => a.exitTime - b.exitTime);
  const minT = sorted[0].exitTime;
  const maxT = sorted[sorted.length - 1].exitTime;
  const span = Math.max(1, maxT - minT);
  const out: WalkForwardFold[] = [];
  for (let f = 0; f < folds; f++) {
    const start = minT + (span * f) / folds;
    const end = minT + (span * (f + 1)) / folds;
    const slice = sorted.filter((t) => (f === folds - 1 ? t.exitTime >= start && t.exitTime <= end : t.exitTime >= start && t.exitTime < end));
    const m = computeMetrics(toSim(slice), START_EQUITY);
    out.push({ fold: f + 1, trades: m.trades, expectancyPct: m.expectancyPct, returnPct: m.totalReturnPct, pf: m.profitFactor });
  }
  return out;
}

function summarize(coins: CoinData[], trades: TradeRec[]): CoinSummary[] {
  return coins.map((cd) => {
    const ct = trades.filter((t) => t.symbol === cd.symbol);
    return {
      symbol: cd.symbol,
      bars: cd.candles.length,
      agg: computeMetrics(toSim(ct), START_EQUITY),
      is: computeMetrics(toSim(ct.filter((t) => t.isInSample)), START_EQUITY),
      oos: computeMetrics(toSim(ct.filter((t) => !t.isInSample)), START_EQUITY)
    };
  });
}

function evalVariant(params: {
  id: string;
  family: string;
  label: string;
  timeframe: Tf;
  pCoins: CoinData[];
  hCoins: CoinData[];
  pTrades: TradeRec[];
  hTrades: TradeRec[];
  note?: string;
}): VariantReport {
  const pAgg = computeMetrics(toSim(params.pTrades), START_EQUITY);
  const pIS = computeMetrics(toSim(params.pTrades.filter((t) => t.isInSample)), START_EQUITY);
  const pOOS = computeMetrics(toSim(params.pTrades.filter((t) => !t.isInSample)), START_EQUITY);
  const nonInit = params.pTrades.filter((t) => t.symbol !== 'INITUSDT');
  const niAgg = computeMetrics(toSim(nonInit), START_EQUITY);
  const hAgg = computeMetrics(toSim(params.hTrades), START_EQUITY);
  const hIS = computeMetrics(toSim(params.hTrades.filter((t) => t.isInSample)), START_EQUITY);
  const hOOS = computeMetrics(toSim(params.hTrades.filter((t) => !t.isInSample)), START_EQUITY);

  const primaryPass = strictPass(pAgg, pIS, pOOS);
  const nonInitPass = niAgg.trades >= 5 && niAgg.expectancyPct > 0;
  const holdoutPass = strictPass(hAgg, hIS, hOOS);
  const finalEnabled = primaryPass && nonInitPass && holdoutPass;
  const isNearPasser = (primaryPass || holdoutPass) && !finalEnabled;

  const wins = [...params.pTrades, ...params.hTrades].filter((t) => t.netPnlUsd > 0);
  const avgWinPct = wins.length > 0 ? round(wins.reduce((s, t) => s + t.netPnlPct, 0) / wins.length, 2) : 0;

  let verdict: string;
  if (finalEnabled) {
    verdict = `ENABLED: Passed Primary (agg +${pAgg.expectancyPct.toFixed(3)}%, IS +${pIS.expectancyPct.toFixed(3)}%, OOS +${pOOS.expectancyPct.toFixed(3)}%), non-INIT (+${niAgg.expectancyPct.toFixed(3)}%), AND clean 12-coin holdout (agg +${hAgg.expectancyPct.toFixed(3)}%, IS +${hIS.expectancyPct.toFixed(3)}%, OOS +${hOOS.expectancyPct.toFixed(3)}%).`;
  } else if (primaryPass && !nonInitPass) {
    verdict = `REJECTED (INIT-dependent): Primary passed, but excluding INITUSDT gave ${niAgg.expectancyPct.toFixed(3)}% over ${niAgg.trades}t.`;
  } else if (primaryPass && !holdoutPass) {
    verdict = `REJECTED (holdout failed): Primary passed (+${pAgg.expectancyPct.toFixed(3)}%), but clean holdout failed (agg ${hAgg.expectancyPct.toFixed(3)}%, IS ${hIS.expectancyPct.toFixed(3)}%, OOS ${hOOS.expectancyPct.toFixed(3)}%, ${hAgg.trades}t).`;
  } else if (!primaryPass && holdoutPass) {
    verdict = `NEAR-PASSER (holdout passed, primary failed): Holdout +${hAgg.expectancyPct.toFixed(3)}% (PF ${hAgg.profitFactor.toFixed(2)}), Primary agg ${pAgg.expectancyPct.toFixed(3)}% (IS ${pIS.expectancyPct.toFixed(3)}%, OOS ${pOOS.expectancyPct.toFixed(3)}%).`;
  } else if (pAgg.trades < 5) {
    verdict = `DISABLED: only ${pAgg.trades} primary trades (<5 min).`;
  } else if (pAgg.expectancyPct <= 0 || pAgg.profitFactor <= 1) {
    verdict = `DISABLED: primary negative/flat (exp ${pAgg.expectancyPct.toFixed(3)}%, PF ${pAgg.profitFactor.toFixed(2)}).`;
  } else if (pIS.expectancyPct <= 0) {
    verdict = `DISABLED: primary IS failed (${pIS.expectancyPct.toFixed(3)}% over ${pIS.trades}t).`;
  } else {
    verdict = `DISABLED: primary OOS failed (${pOOS.expectancyPct.toFixed(3)}% over ${pOOS.trades}t).`;
  }

  return {
    id: params.id,
    family: params.family,
    label: params.label,
    timeframe: params.timeframe,
    avgWinPct,
    primaryAgg: pAgg,
    primaryIS: pIS,
    primaryOOS: pOOS,
    primaryPass,
    nonInitTrades: niAgg.trades,
    nonInitExpPct: niAgg.expectancyPct,
    nonInitPass,
    holdoutAgg: hAgg,
    holdoutIS: hIS,
    holdoutOOS: hOOS,
    holdoutPass,
    finalEnabled,
    isNearPasser,
    walkForward: isNearPasser || finalEnabled ? runWalkForward([...params.pTrades, ...params.hTrades], 3) : undefined,
    verdict,
    primaryPerCoin: summarize(params.pCoins, params.pTrades),
    holdoutPerCoin: summarize(params.hCoins, params.hTrades),
    note: params.note
  };
}

interface RuleDef {
  warmup: number;
  trailAtrMult: number; // 0 disables ATR trail
  shouldEnter: (cd: CoinData, i: number, closes: number[], ema20: number[], ema50: number[], ema200: number[]) => {
    enter: boolean;
    side?: 'long' | 'short';
    stopDist: number;
  };
  shouldExit: (cd: CoinData, i: number, side: 'long' | 'short', closes: number[]) => boolean;
}

function runRule(coins: CoinData[], rule: RuleDef): TradeRec[] {
  const trades: TradeRec[] = [];
  for (const cd of coins) {
    const candles = cd.candles;
    if (candles.length < rule.warmup + 25) continue;
    const closes = candles.map((c) => c.close);
    const e20 = ema(closes, 20);
    const e50 = ema(closes, 50);
    const e200 = ema(closes, 200);
    const splitIdx = rule.warmup + Math.floor((candles.length - rule.warmup) * 0.65);

    let open: {
      side: 'long' | 'short';
      entryTime: number;
      entryPrice: number;
      qty: number;
      notional: number;
      entryFee: number;
      entrySlip: number;
      stopPrice: number;
      extremePrice: number;
      isInSample: boolean;
    } | null = null;

    for (let i = rule.warmup; i < candles.length; i++) {
      const bar = candles[i];
      if (open) {
        let rawExit: number | null = null;
        const hitStop = open.side === 'long' ? bar.low <= open.stopPrice : bar.high >= open.stopPrice;
        if (hitStop) {
          rawExit = open.stopPrice;
        } else {
          if (open.side === 'long') {
            if (bar.high > open.extremePrice) open.extremePrice = bar.high;
            if (rule.trailAtrMult > 0) {
              const a = atrLast(candles.slice(Math.max(0, i - 20), i + 1), 14);
              const t = open.extremePrice - a * rule.trailAtrMult;
              if (t > open.stopPrice) open.stopPrice = t;
            }
          } else {
            if (bar.low < open.extremePrice) open.extremePrice = bar.low;
            if (rule.trailAtrMult > 0) {
              const a = atrLast(candles.slice(Math.max(0, i - 20), i + 1), 14);
              const t = open.extremePrice + a * rule.trailAtrMult;
              if (t < open.stopPrice) open.stopPrice = t;
            }
          }
          if (rule.shouldExit(cd, i, open.side, closes)) rawExit = bar.close;
        }

        if (rawExit !== null) {
          const fillExit = open.side === 'long' ? rawExit * (1 - SLIP_RATE) : rawExit * (1 + SLIP_RATE);
          const exitFee = fillExit * open.qty * FEE_RATE;
          const exitSlip = Math.abs(rawExit - fillExit) * open.qty;
          const gross = open.side === 'long'
            ? (fillExit - open.entryPrice) * open.qty
            : (open.entryPrice - fillExit) * open.qty;
          const netPnlUsd = gross - open.entryFee - exitFee;
          trades.push({
            symbol: cd.symbol,
            side: open.side,
            entryTime: open.entryTime,
            exitTime: bar.time,
            netPnlUsd,
            netPnlPct: (netPnlUsd / open.notional) * 100,
            feesUsd: open.entryFee + exitFee,
            slippageUsd: open.entrySlip + exitSlip,
            holdingHours: (bar.time - open.entryTime) / 3600,
            isInSample: open.isInSample
          });
          open = null;
        }
        continue;
      }

      const sig = rule.shouldEnter(cd, i, closes, e20, e50, e200);
      if (!sig.enter || !Number.isFinite(sig.stopDist) || sig.stopDist <= 0) continue;
      const side = sig.side ?? 'long';
      const notional = Math.min((START_EQUITY * MAX_RISK_PCT / sig.stopDist) * bar.close, START_EQUITY * MAX_ALLOC_PCT);
      if (notional < 25) continue;
      const fillEntry = side === 'long' ? bar.close * (1 + SLIP_RATE) : bar.close * (1 - SLIP_RATE);
      const qty = notional / fillEntry;
      open = {
        side,
        entryTime: bar.time,
        entryPrice: fillEntry,
        qty,
        notional,
        entryFee: notional * FEE_RATE,
        entrySlip: Math.abs(fillEntry - bar.close) * qty,
        stopPrice: side === 'long' ? fillEntry - sig.stopDist : fillEntry + sig.stopDist,
        extremePrice: side === 'long' ? bar.high : bar.low,
        isInSample: i < splitIdx
      };
    }
  }
  return trades.sort((a, b) => a.exitTime - b.exitTime);
}

// ---------- Cross-Sectional RS Rotation (Weekly / Vol-Adj / Liquidity) ----------

function runRotation(opts: {
  coins: CoinData[];
  btcCandles: Candle[];
  lookbackDays: number;
  rebalanceDays: number;
  topN: number;
  minQuoteVolUsd: number;
  btcMaPeriod: number; // 50 or 200
}): TradeRec[] {
  const btcCloses = opts.btcCandles.map((c) => c.close);
  const btcMa = opts.btcMaPeriod === 200 ? smaLast : smaLast;
  const btcOn = new Map<number, boolean>();
  for (let i = opts.btcMaPeriod; i < opts.btcCandles.length; i++) {
    const m = btcMa(btcCloses.slice(i - opts.btcMaPeriod + 1, i + 1), opts.btcMaPeriod);
    btcOn.set(opts.btcCandles[i].time, btcCloses[i] > m);
  }

  const timeSet = new Set<number>();
  const barMaps = new Map<string, Map<number, { idx: number; c: Candle; atr: number }>>();
  for (const cd of opts.coins) {
    const m = new Map<number, { idx: number; c: Candle; atr: number }>();
    for (let i = 0; i < cd.candles.length; i++) {
      const a = i >= 15 ? atrLast(cd.candles.slice(Math.max(0, i - 16), i + 1), 14) : cd.candles[i].close * 0.04;
      m.set(cd.candles[i].time, { idx: i, c: cd.candles[i], atr: a });
      if (btcOn.has(cd.candles[i].time)) timeSet.add(cd.candles[i].time);
    }
    barMaps.set(cd.symbol, m);
  }

  const timeline = Array.from(timeSet).sort((a, b) => a - b);
  const warmup = Math.max(opts.lookbackDays + 5, 65);
  const splitIdx = warmup + Math.floor((timeline.length - warmup) * 0.65);
  const slotUsd = Math.min(MAX_ALLOC_PCT, 0.9 / opts.topN) * START_EQUITY;

  const held = new Map<string, { entryTime: number; entryPrice: number; qty: number; notional: number; entryFee: number; entrySlip: number; isInSample: boolean }>();
  const trades: TradeRec[] = [];

  for (let i = warmup; i < timeline.length; i += opts.rebalanceDays) {
    const t = timeline[i];
    const tPrev = timeline[i - opts.lookbackDays];
    const riskOn = btcOn.get(t) === true;
    const isInSample = i < splitIdx;

    const target = new Set<string>();
    if (riskOn) {
      const scored: Array<{ sym: string; score: number }> = [];
      for (const cd of opts.coins) {
        const bm = barMaps.get(cd.symbol)!;
        const cur = bm.get(t);
        const prev = bm.get(tPrev);
        if (!cur || !prev || prev.c.close <= 0 || cur.atr <= 0) continue;
        // Liquidity filter: minimum 24h quote volume
        const qv = cur.c.quoteVolume ?? cur.c.volume * cur.c.close;
        if (qv < opts.minQuoteVolUsd) continue;
        // Volatility-adjusted momentum = (price - price_prev) / ATR(14)
        const momAtr = (cur.c.close - prev.c.close) / cur.atr;
        if (momAtr <= 0) continue;
        scored.push({ sym: cd.symbol, score: momAtr });
      }
      scored.sort((a, b) => b.score - a.score);
      for (const x of scored.slice(0, opts.topN)) target.add(x.sym);
    }

    for (const [sym, pos] of Array.from(held.entries())) {
      if (!target.has(sym)) {
        const rawExit = barMaps.get(sym)?.get(t)?.c.close ?? pos.entryPrice;
        const fillExit = rawExit * (1 - SLIP_RATE);
        const exitFee = fillExit * pos.qty * FEE_RATE;
        const exitSlip = Math.abs(rawExit - fillExit) * pos.qty;
        const netPnlUsd = (fillExit - pos.entryPrice) * pos.qty - pos.entryFee - exitFee;
        trades.push({
          symbol: sym, side: 'long', entryTime: pos.entryTime, exitTime: t,
          netPnlUsd, netPnlPct: (netPnlUsd / pos.notional) * 100,
          feesUsd: pos.entryFee + exitFee, slippageUsd: pos.entrySlip + exitSlip,
          holdingHours: (t - pos.entryTime) / 3600, isInSample: pos.isInSample
        });
        held.delete(sym);
      }
    }

    for (const sym of target) {
      if (held.has(sym)) continue;
      const rawEntry = barMaps.get(sym)?.get(t)?.c.close;
      if (!rawEntry || rawEntry <= 0) continue;
      const fillEntry = rawEntry * (1 + SLIP_RATE);
      const qty = slotUsd / fillEntry;
      held.set(sym, {
        entryTime: t, entryPrice: fillEntry, qty, notional: slotUsd,
        entryFee: slotUsd * FEE_RATE, entrySlip: Math.abs(fillEntry - rawEntry) * qty, isInSample
      });
    }
  }

  const tEnd = timeline[timeline.length - 1];
  if (tEnd) {
    for (const [sym, pos] of Array.from(held.entries())) {
      const rawExit = barMaps.get(sym)?.get(tEnd)?.c.close ?? pos.entryPrice;
      const fillExit = rawExit * (1 - SLIP_RATE);
      const exitFee = fillExit * pos.qty * FEE_RATE;
      const netPnlUsd = (fillExit - pos.entryPrice) * pos.qty - pos.entryFee - exitFee;
      trades.push({
        symbol: sym, side: 'long', entryTime: pos.entryTime, exitTime: tEnd,
        netPnlUsd, netPnlPct: (netPnlUsd / pos.notional) * 100,
        feesUsd: pos.entryFee + exitFee, slippageUsd: pos.entrySlip + Math.abs(rawExit - fillExit) * pos.qty,
        holdingHours: (tEnd - pos.entryTime) / 3600, isInSample: pos.isInSample
      });
    }
  }
  return trades.sort((a, b) => a.exitTime - b.exitTime);
}

// ---------- Main Execution ----------

function makeBtc200Map(btcDaily: Candle[]): Map<number, boolean> {
  const closes = btcDaily.map((c) => c.close);
  const out = new Map<number, boolean>();
  for (let i = 200; i < btcDaily.length; i++) {
    const ma = smaLast(closes.slice(i - 199, i + 1), 200);
    out.set(btcDaily[i].time, closes[i] > ma);
  }
  return out;
}

function isRiskOn(map: Map<number, boolean>, timeSec: number): boolean {
  // Snap to latest daily close <= timeSec
  let bestT = -1;
  let val = false;
  for (const [t, ok] of map.entries()) {
    if (t <= timeSec && t > bestT) { bestT = t; val = ok; }
  }
  return bestT > 0 && val;
}

function fmtPct(v: number, digits = 2): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}%`;
}

async function loadSet(syms: string[], tf: Tf, maxBars: number, withPerp: boolean): Promise<CoinData[]> {
  const out: CoinData[] = [];
  for (const sym of syms) {
    const candles = await fetchBinanceKlines(sym, tf, maxBars);
    if (candles.length < (tf === '1d' ? 120 : tf === '4h' ? 260 : 400)) continue;
    const funding = withPerp ? await fetchFundingHistory(sym) : [];
    const oi = withPerp && tf === '4h' ? await fetchOiHistory(sym, '4h') : [];
    out.push({ symbol: sym, candles, funding, oi });
  }
  return out;
}

async function main() {
  console.log('[round2] Loading 1d (~2y), 4h (~1y), and 1h (~60d) + funding/OI for Primary 12 & Clean Holdout 12...');
  const [p1d, h1d, p4h, h4h, p1h, h1h] = await Promise.all([
    loadSet(PRIMARY_COINS, '1d', 730, true),
    loadSet(CLEAN_HOLDOUT_COINS, '1d', 730, true),
    loadSet(PRIMARY_COINS, '4h', 2200, true),
    loadSet(CLEAN_HOLDOUT_COINS, '4h', 2200, true),
    loadSet(PRIMARY_COINS, '1h', 1440, false),
    loadSet(CLEAN_HOLDOUT_COINS, '1h', 1440, false)
  ]);

  // Attach 4h candles to 1h datasets for MTF alignment
  for (const d of p1h) d.h4 = p4h.find((x) => x.symbol === d.symbol)?.candles ?? [];
  for (const d of h1h) d.h4 = h4h.find((x) => x.symbol === d.symbol)?.candles ?? [];

  const btc1d = p1d.find((c) => c.symbol === 'BTCUSDT')!.candles;
  const btc200Map = makeBtc200Map(btc1d);
  console.log(`[round2] Loaded: p1d=${p1d.length}, h1d=${h1d.length}, p4h=${p4h.length}, h4h=${h4h.length}, p1h=${p1h.length}, h1h=${h1h.length}`);

  const reports: VariantReport[] = [];

  const runTest = (id: string, family: string, label: string, tf: Tf, rule: RuleDef, note?: string) => {
    const pC = tf === '1d' ? p1d : tf === '4h' ? p4h : p1h;
    const hC = tf === '1d' ? h1d : tf === '4h' ? h4h : h1h;
    const rep = evalVariant({
      id, family, label, timeframe: tf,
      pCoins: pC, hCoins: hC,
      pTrades: runRule(pC, rule),
      hTrades: runRule(hC, rule),
      note
    });
    reports.push(rep);
    console.log(
      `[${id}] ${rep.finalEnabled ? '✅ ENABLED' : rep.isNearPasser ? '⚠ NEAR/REJ' : '❌ OFF'} | ` +
      `P: ${rep.primaryAgg.trades}t WR ${(rep.primaryAgg.winRate*100).toFixed(1)}% Ret ${fmtPct(rep.primaryAgg.totalReturnPct)} Exp ${fmtPct(rep.primaryAgg.expectancyPct,3)} (IS ${fmtPct(rep.primaryIS.expectancyPct,3)} / OOS ${fmtPct(rep.primaryOOS.expectancyPct,3)}) PF ${rep.primaryAgg.profitFactor.toFixed(2)} | ` +
      `NI ${fmtPct(rep.nonInitExpPct,3)}(${rep.nonInitTrades}t) | ` +
      `H: ${rep.holdoutAgg.trades}t Exp ${fmtPct(rep.holdoutAgg.expectancyPct,3)} (IS ${fmtPct(rep.holdoutIS.expectancyPct,3)} / OOS ${fmtPct(rep.holdoutOOS.expectancyPct,3)}) PF ${rep.holdoutAgg.profitFactor.toFixed(2)}`
    );
  };

  // ========== FAMILY 1: MEAN REVERSION ==========
  runTest('mr_4h_hurst_adx_z25', '1. Mean reversion', '4h Hurst<0.5 + ADX<22 + z<=-2.5 (exit BB mid)', '4h', {
    warmup: 110, trailAtrMult: 0,
    shouldEnter: (cd, i, closes) => {
      const m = smaLast(closes.slice(i - 19, i + 1), 20);
      const sd = stdDevLast(closes.slice(i - 19, i + 1), 20, m);
      if (sd <= 0 || (closes[i] - m) / sd > -2.5) return { enter: false, stopDist: 0 };
      const adx = computeAdx(cd.candles.slice(Math.max(0, i - 45), i + 1), 14);
      if (adx >= 22) return { enter: false, stopDist: 0 };
      const h = computeHurst(closes.slice(Math.max(0, i - 99), i + 1));
      if (h >= 0.5) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, closes[i] * 0.02) };
    },
    shouldExit: (_cd, i, _s, closes) => closes[i] >= smaLast(closes.slice(i - 19, i + 1), 20)
  });

  runTest('mr_4h_z30_low_adx', '1. Mean reversion', '4h deep z<=-3.0 + ADX<22 (exit BB mid)', '4h', {
    warmup: 60, trailAtrMult: 0,
    shouldEnter: (cd, i, closes) => {
      const m = smaLast(closes.slice(i - 19, i + 1), 20);
      const sd = stdDevLast(closes.slice(i - 19, i + 1), 20, m);
      if (sd <= 0 || (closes[i] - m) / sd > -3.0) return { enter: false, stopDist: 0 };
      if (computeAdx(cd.candles.slice(Math.max(0, i - 45), i + 1), 14) >= 22) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, closes[i] * 0.02) };
    },
    shouldExit: (_cd, i, _s, closes) => closes[i] >= smaLast(closes.slice(i - 19, i + 1), 20)
  });

  runTest('mr_1d_hurst_z22_bb', '1. Mean reversion', '1d Hurst<0.5 + z<=-2.2 below BB lower (exit BB mid)', '1d', {
    warmup: 105, trailAtrMult: 0,
    shouldEnter: (cd, i, closes) => {
      const m = smaLast(closes.slice(i - 19, i + 1), 20);
      const sd = stdDevLast(closes.slice(i - 19, i + 1), 20, m);
      if (sd <= 0 || (closes[i] - m) / sd > -2.2) return { enter: false, stopDist: 0 };
      if (computeHurst(closes.slice(Math.max(0, i - 99), i + 1)) >= 0.5) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, closes[i] * 0.025) };
    },
    shouldExit: (_cd, i, _s, closes) => closes[i] >= smaLast(closes.slice(i - 19, i + 1), 20)
  });

  runTest('mr_1d_z25_adx22', '1. Mean reversion', '1d deep z<=-2.5 + ADX<22 (exit BB mid)', '1d', {
    warmup: 60, trailAtrMult: 0,
    shouldEnter: (cd, i, closes) => {
      const m = smaLast(closes.slice(i - 19, i + 1), 20);
      const sd = stdDevLast(closes.slice(i - 19, i + 1), 20, m);
      if (sd <= 0 || (closes[i] - m) / sd > -2.5) return { enter: false, stopDist: 0 };
      if (computeAdx(cd.candles.slice(Math.max(0, i - 45), i + 1), 14) >= 22) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, closes[i] * 0.025) };
    },
    shouldExit: (_cd, i, _s, closes) => closes[i] >= smaLast(closes.slice(i - 19, i + 1), 20)
  });

  // ========== FAMILY 2: MOMENTUM BREAKOUT (Retest / MTF / Long Consol) ==========
  runTest('mom_retest_4h_20', '2. Momentum breakout', '4h Breakout -> pullback retest hold (within 6 bars)', '4h', {
    warmup: 45, trailAtrMult: 3.0,
    shouldEnter: (cd, i, closes) => {
      const c = cd.candles;
      // Look back 1..6 bars for a breakout above prior 20-bar high
      for (let k = 1; k <= 6; k++) {
        const bi = i - k;
        if (bi < 22) continue;
        let hh = -Infinity;
        for (let j = bi - 20; j < bi; j++) if (c[j].high > hh) hh = c[j].high;
        if (closes[bi] > hh && closes[bi - 1] <= hh) {
          // Retest condition: current bar dipped near broken level hh and closed holding above it
          const pulledBack = c[i].low <= hh * 1.012 && c[i].low >= hh * 0.975;
          const held = closes[i] > hh && closes[i] > c[i].open;
          if (pulledBack && held) {
            return { enter: true, stopDist: Math.max(atrLast(c.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, closes[i] * 0.02) };
          }
        }
      }
      return { enter: false, stopDist: 0 };
    },
    shouldExit: (cd, i) => {
      let ll = Infinity;
      for (let j = Math.max(0, i - 10); j < i; j++) if (cd.candles[j].low < ll) ll = cd.candles[j].low;
      return cd.candles[i].close < ll;
    }
  });

  runTest('mom_mtf_4h_1h_align', '2. Momentum breakout', 'MTF: 4h uptrend (close>EMA50>EMA200) + 1h 20-bar breakout', '1h', {
    warmup: 40, trailAtrMult: 2.5,
    shouldEnter: (cd, i, closes) => {
      const c = cd.candles;
      let hh = -Infinity;
      for (let j = i - 20; j < i; j++) if (c[j].high > hh) hh = c[j].high;
      if (!(closes[i] > hh && closes[i - 1] <= hh)) return { enter: false, stopDist: 0 };
      const h4 = cd.h4 ?? [];
      if (h4.length < 210) return { enter: false, stopDist: 0 };
      const h4Slice = h4.filter((x) => x.time <= c[i].time);
      if (h4Slice.length < 205) return { enter: false, stopDist: 0 };
      const hc = h4Slice.map((x) => x.close);
      const he50 = ema(hc, 50);
      const he200 = ema(hc, 200);
      const li = hc.length - 1;
      if (!(hc[li] > he50[li] && he50[li] > he200[li])) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(c.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, closes[i] * 0.015) };
    },
    shouldExit: (cd, i) => {
      let ll = Infinity;
      for (let j = Math.max(0, i - 12); j < i; j++) if (cd.candles[j].low < ll) ll = cd.candles[j].low;
      return cd.candles[i].close < ll;
    }
  }, '1h history covers 60d aligned with 1y 4h trend.');

  runTest('mom_long_consol_1d_30', '2. Momentum breakout', '1d Long consolidation (30d range<=40%) breakout', '1d', {
    warmup: 40, trailAtrMult: 2.5,
    shouldEnter: (cd, i, closes) => {
      const c = cd.candles;
      let hh = -Infinity, ll = Infinity;
      for (let j = i - 30; j < i; j++) { if (c[j].high > hh) hh = c[j].high; if (c[j].low < ll) ll = c[j].low; }
      if (ll <= 0 || (hh - ll) / ll > 0.40) return { enter: false, stopDist: 0 };
      if (!(closes[i] > hh && closes[i - 1] <= hh)) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(c.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, closes[i] * 0.02) };
    },
    shouldExit: (cd, i) => {
      let ll = Infinity;
      for (let j = Math.max(0, i - 15); j < i; j++) if (cd.candles[j].low < ll) ll = cd.candles[j].low;
      return cd.candles[i].close < ll;
    }
  });

  runTest('mom_long_consol_4h_120', '2. Momentum breakout', '4h Long consolidation (20d/120-bar range<=35%) breakout', '4h', {
    warmup: 125, trailAtrMult: 3.0,
    shouldEnter: (cd, i, closes) => {
      const c = cd.candles;
      let hh = -Infinity, ll = Infinity;
      for (let j = i - 120; j < i; j++) { if (c[j].high > hh) hh = c[j].high; if (c[j].low < ll) ll = c[j].low; }
      if (ll <= 0 || (hh - ll) / ll > 0.35) return { enter: false, stopDist: 0 };
      if (!(closes[i] > hh && closes[i - 1] <= hh)) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(c.slice(Math.max(0, i - 20), i + 1), 14) * 2.2, closes[i] * 0.02) };
    },
    shouldExit: (cd, i) => {
      let ll = Infinity;
      for (let j = Math.max(0, i - 40); j < i; j++) if (cd.candles[j].low < ll) ll = cd.candles[j].low;
      return cd.candles[i].close < ll;
    }
  });

  // ========== FAMILY 3: VOLUME SCANNER (pre-breakout squeeze + rel vol) ==========
  runTest('scan_squeeze_vol_1d_125', '3. Volume scanner', '1d Pre-breakout squeeze (BB<=35th) + rel vol>=1.25x', '1d', {
    warmup: 85, trailAtrMult: 2.5,
    shouldEnter: (cd, i, closes) => {
      const m = smaLast(closes.slice(i - 19, i + 1), 20);
      const sd = stdDevLast(closes.slice(i - 19, i + 1), 20, m);
      if (!(closes[i] > m + 2 * sd && closes[i - 1] <= m + 2 * sd)) return { enter: false, stopDist: 0 };
      if (!isBbCompressed(closes, i, 0.35, 5)) return { enter: false, stopDist: 0 };
      const avgV = smaLast(cd.candles.slice(i - 20, i).map((x) => x.volume), 20);
      if (avgV > 0 && cd.candles[i].volume < avgV * 1.25) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, closes[i] * 0.02) };
    },
    shouldExit: (_cd, i, _s, closes) => closes[i] < smaLast(closes.slice(i - 19, i + 1), 20)
  });

  runTest('scan_squeeze_vol_1d_150', '3. Volume scanner', '1d Squeeze_1d (BB<=30th) + rel vol>=1.5x combo', '1d', {
    warmup: 85, trailAtrMult: 2.5,
    shouldEnter: (cd, i, closes) => {
      const m = smaLast(closes.slice(i - 19, i + 1), 20);
      const sd = stdDevLast(closes.slice(i - 19, i + 1), 20, m);
      if (!(closes[i] > m + 2 * sd && closes[i - 1] <= m + 2 * sd)) return { enter: false, stopDist: 0 };
      if (!isBbCompressed(closes, i, 0.30, 5)) return { enter: false, stopDist: 0 };
      const avgV = smaLast(cd.candles.slice(i - 20, i).map((x) => x.volume), 20);
      if (avgV > 0 && cd.candles[i].volume < avgV * 1.5) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, closes[i] * 0.02) };
    },
    shouldExit: (_cd, i, _s, closes) => closes[i] < smaLast(closes.slice(i - 19, i + 1), 20)
  });

  runTest('scan_squeeze_vol_4h_135', '3. Volume scanner', '4h Pre-breakout squeeze (BB<=30th) + rel vol>=1.35x', '4h', {
    warmup: 85, trailAtrMult: 2.8,
    shouldEnter: (cd, i, closes) => {
      const m = smaLast(closes.slice(i - 19, i + 1), 20);
      const sd = stdDevLast(closes.slice(i - 19, i + 1), 20, m);
      if (!(closes[i] > m + 2 * sd && closes[i - 1] <= m + 2 * sd)) return { enter: false, stopDist: 0 };
      if (!isBbCompressed(closes, i, 0.30, 5)) return { enter: false, stopDist: 0 };
      const avgV = smaLast(cd.candles.slice(i - 20, i).map((x) => x.volume), 20);
      if (avgV > 0 && cd.candles[i].volume < avgV * 1.35) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, closes[i] * 0.02) };
    },
    shouldExit: (_cd, i, _s, closes) => closes[i] < smaLast(closes.slice(i - 19, i + 1), 20)
  });

  // ========== FAMILY 4: DONCHIAN (100d, BTC>200d, ATR vs channel, squeeze-only) ==========
  runTest('don_1d_100_20_btc200', '4. Donchian trend', '1d 100d Donchian / 20d exit + 3.0x ATR, BTC>200d MA', '1d', {
    warmup: 105, trailAtrMult: 3.0,
    shouldEnter: (cd, i, closes) => {
      if (!isRiskOn(btc200Map, cd.candles[i].time)) return { enter: false, stopDist: 0 };
      let hh = -Infinity;
      for (let j = i - 100; j < i; j++) if (cd.candles[j].high > hh) hh = cd.candles[j].high;
      if (closes[i] <= hh) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.5, closes[i] * 0.02) };
    },
    shouldExit: (cd, i) => {
      let ll = Infinity;
      for (let j = Math.max(0, i - 20); j < i; j++) if (cd.candles[j].low < ll) ll = cd.candles[j].low;
      return cd.candles[i].close < ll;
    }
  });

  runTest('don_1d_55_btc200_atr_only', '4. Donchian trend', '1d 55d Donchian BTC>200d — ATR-trail (3.0x) exit ONLY', '1d', {
    warmup: 65, trailAtrMult: 3.0,
    shouldEnter: (cd, i, closes) => {
      if (!isRiskOn(btc200Map, cd.candles[i].time)) return { enter: false, stopDist: 0 };
      let hh = -Infinity;
      for (let j = i - 55; j < i; j++) if (cd.candles[j].high > hh) hh = cd.candles[j].high;
      if (closes[i] <= hh) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.5, closes[i] * 0.02) };
    },
    shouldExit: () => false
  });

  runTest('don_1d_55_btc200_chan_only', '4. Donchian trend', '1d 55d Donchian BTC>200d — 20d channel exit ONLY', '1d', {
    warmup: 65, trailAtrMult: 0,
    shouldEnter: (cd, i, closes) => {
      if (!isRiskOn(btc200Map, cd.candles[i].time)) return { enter: false, stopDist: 0 };
      let hh = -Infinity;
      for (let j = i - 55; j < i; j++) if (cd.candles[j].high > hh) hh = cd.candles[j].high;
      if (closes[i] <= hh) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.5, closes[i] * 0.02) };
    },
    shouldExit: (cd, i) => {
      let ll = Infinity;
      for (let j = Math.max(0, i - 20); j < i; j++) if (cd.candles[j].low < ll) ll = cd.candles[j].low;
      return cd.candles[i].close < ll;
    }
  });

  runTest('don_1d_20_10_squeeze_only', '4. Donchian trend', '1d Donchian(20/10) ONLY from BB-compression (<=30th pct)', '1d', {
    warmup: 85, trailAtrMult: 2.5,
    shouldEnter: (cd, i, closes) => {
      if (!isBbCompressed(closes, i, 0.30, 5)) return { enter: false, stopDist: 0 };
      let hh = -Infinity;
      for (let j = i - 20; j < i; j++) if (cd.candles[j].high > hh) hh = cd.candles[j].high;
      if (closes[i] <= hh) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, closes[i] * 0.02) };
    },
    shouldExit: (cd, i) => {
      let ll = Infinity;
      for (let j = Math.max(0, i - 10); j < i; j++) if (cd.candles[j].low < ll) ll = cd.candles[j].low;
      return cd.candles[i].close < ll;
    }
  });

  runTest('don_4h_120_40_btc200', '4. Donchian trend', '4h 120-bar (20d) Donchian / 40-bar exit, BTC>200d MA', '4h', {
    warmup: 125, trailAtrMult: 3.0,
    shouldEnter: (cd, i, closes) => {
      if (!isRiskOn(btc200Map, cd.candles[i].time)) return { enter: false, stopDist: 0 };
      let hh = -Infinity;
      for (let j = i - 120; j < i; j++) if (cd.candles[j].high > hh) hh = cd.candles[j].high;
      if (closes[i] <= hh) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.5, closes[i] * 0.02) };
    },
    shouldExit: (cd, i) => {
      let ll = Infinity;
      for (let j = Math.max(0, i - 40); j < i; j++) if (cd.candles[j].low < ll) ll = cd.candles[j].low;
      return cd.candles[i].close < ll;
    }
  });

  // ========== FAMILY 5: RS ROTATION (weekly, mom/ATR, liq filter, top 2, 30-60d) ==========
  const runRotTest = (id: string, label: string, lookbackDays: number, rebalanceDays: number, topN: number, btcMaPeriod: number) => {
    const rep = evalVariant({
      id, family: '5. RS rotation', label, timeframe: '1d',
      pCoins: p1d, hCoins: h1d,
      pTrades: runRotation({ coins: p1d, btcCandles: btc1d, lookbackDays, rebalanceDays, topN, minQuoteVolUsd: 2_000_000, btcMaPeriod }),
      hTrades: runRotation({ coins: h1d, btcCandles: btc1d, lookbackDays, rebalanceDays, topN, minQuoteVolUsd: 2_000_000, btcMaPeriod })
    });
    reports.push(rep);
    console.log(
      `[${id}] ${rep.finalEnabled ? '✅ ENABLED' : rep.isNearPasser ? '⚠ NEAR/REJ' : '❌ OFF'} | ` +
      `P: ${rep.primaryAgg.trades}t WR ${(rep.primaryAgg.winRate*100).toFixed(1)}% Ret ${fmtPct(rep.primaryAgg.totalReturnPct)} Exp ${fmtPct(rep.primaryAgg.expectancyPct,3)} (IS ${fmtPct(rep.primaryIS.expectancyPct,3)} / OOS ${fmtPct(rep.primaryOOS.expectancyPct,3)}) PF ${rep.primaryAgg.profitFactor.toFixed(2)} | ` +
      `NI ${fmtPct(rep.nonInitExpPct,3)}(${rep.nonInitTrades}t) | ` +
      `H: ${rep.holdoutAgg.trades}t Exp ${fmtPct(rep.holdoutAgg.expectancyPct,3)} (IS ${fmtPct(rep.holdoutIS.expectancyPct,3)} / OOS ${fmtPct(rep.holdoutOOS.expectancyPct,3)}) PF ${rep.holdoutAgg.profitFactor.toFixed(2)}`
    );
  };

  runRotTest('rs_w_top2_30d_atr_btc50', '1d Weekly rebal, Top 2, 30d mom/ATR, $2M liq, BTC>EMA50', 30, 7, 2, 50);
  runRotTest('rs_w_top2_45d_atr_btc50', '1d Weekly rebal, Top 2, 45d mom/ATR, $2M liq, BTC>EMA50', 45, 7, 2, 50);
  runRotTest('rs_w_top2_60d_atr_btc50', '1d Weekly rebal, Top 2, 60d mom/ATR, $2M liq, BTC>EMA50', 60, 7, 2, 50);
  runRotTest('rs_w_top2_30d_atr_btc200', '1d Weekly rebal, Top 2, 30d mom/ATR, $2M liq, BTC>200d', 30, 7, 2, 200);
  runRotTest('rs_2w_top2_45d_atr_btc50', '1d Biweekly rebal, Top 2, 45d mom/ATR, $2M liq, BTC>EMA50', 45, 14, 2, 50);

  // ========== FAMILY 6: FUNDING / OI (contrarian, OI divergence, squeeze filter) ==========
  runTest('fund_1d_contrarian_short', '6. Funding / OI', '1d Contrarian SHORT fading extreme +funding (>=0.03%) below EMA20', '1d', {
    warmup: 35, trailAtrMult: 2.5,
    shouldEnter: (cd, i, closes, e20) => {
      const fr = getLatestFunding(cd.funding, cd.candles[i].time);
      if (fr === null || fr < 0.0003) return { enter: false, stopDist: 0 };
      if (closes[i] >= e20[i]) return { enter: false, stopDist: 0 };
      return { enter: true, side: 'short', stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, closes[i] * 0.025) };
    },
    shouldExit: (cd, i, _s, closes) => {
      const fr = getLatestFunding(cd.funding, cd.candles[i].time);
      return (fr !== null && fr <= 0) || closes[i] > smaLast(closes.slice(i - 19, i + 1), 20);
    }
  });

  runTest('oi_div_4h_short_cover', '6. Funding / OI', '4h OI divergence LONG: price up + OI down >=3% (short covering)', '4h', {
    warmup: 30, trailAtrMult: 2.5,
    shouldEnter: (cd, i, closes) => {
      const ratio = getOiRatio(cd.oi, cd.candles[i].time, 3);
      if (ratio === null || ratio > 0.97) return { enter: false, stopDist: 0 };
      if (closes[i] <= closes[i - 3]) return { enter: false, stopDist: 0 };
      return { enter: true, side: 'long', stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, closes[i] * 0.02) };
    },
    shouldExit: (_cd, i, _s, closes) => closes[i] < smaLast(closes.slice(i - 19, i + 1), 20)
  }, 'Binance public openInterestHist covers ~30d rolling window.');

  runTest('oi_div_4h_new_shorts', '6. Funding / OI', '4h OI divergence SHORT: price down + OI up >=3% (new shorts)', '4h', {
    warmup: 30, trailAtrMult: 2.5,
    shouldEnter: (cd, i, closes) => {
      const ratio = getOiRatio(cd.oi, cd.candles[i].time, 3);
      if (ratio === null || ratio < 1.03) return { enter: false, stopDist: 0 };
      if (closes[i] >= closes[i - 3]) return { enter: false, stopDist: 0 };
      return { enter: true, side: 'short', stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, closes[i] * 0.02) };
    },
    shouldExit: (_cd, i, _s, closes) => closes[i] > smaLast(closes.slice(i - 19, i + 1), 20)
  }, 'Binance public openInterestHist covers ~30d rolling window.');

  runTest('squeeze_1d_funding_filter_02', '6. Funding / OI', 'squeeze_1d + funding filter (skip FR > +0.02%/8h)', '1d', {
    warmup: 85, trailAtrMult: 2.5,
    shouldEnter: (cd, i, closes) => {
      const m = smaLast(closes.slice(i - 19, i + 1), 20);
      const sd = stdDevLast(closes.slice(i - 19, i + 1), 20, m);
      if (!(closes[i] > m + 2 * sd && closes[i - 1] <= m + 2 * sd)) return { enter: false, stopDist: 0 };
      if (!isBbCompressed(closes, i, 0.30, 5)) return { enter: false, stopDist: 0 };
      const fr = getLatestFunding(cd.funding, cd.candles[i].time);
      if (fr !== null && fr > 0.0002) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, closes[i] * 0.02) };
    },
    shouldExit: (_cd, i, _s, closes) => closes[i] < smaLast(closes.slice(i - 19, i + 1), 20)
  });

  runTest('squeeze_1d_funding_filter_01', '6. Funding / OI', 'squeeze_1d + tight funding filter (skip FR > +0.01%/8h)', '1d', {
    warmup: 85, trailAtrMult: 2.5,
    shouldEnter: (cd, i, closes) => {
      const m = smaLast(closes.slice(i - 19, i + 1), 20);
      const sd = stdDevLast(closes.slice(i - 19, i + 1), 20, m);
      if (!(closes[i] > m + 2 * sd && closes[i - 1] <= m + 2 * sd)) return { enter: false, stopDist: 0 };
      if (!isBbCompressed(closes, i, 0.30, 5)) return { enter: false, stopDist: 0 };
      const fr = getLatestFunding(cd.funding, cd.candles[i].time);
      if (fr !== null && fr > 0.0001) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, closes[i] * 0.02) };
    },
    shouldExit: (_cd, i, _s, closes) => closes[i] < smaLast(closes.slice(i - 19, i + 1), 20)
  });

  fs.writeFileSync(
    path.resolve(process.cwd(), 'data/round2_results.json'),
    JSON.stringify({ runAt: new Date().toISOString(), primaryCoins: PRIMARY_COINS, holdoutCoins: CLEAN_HOLDOUT_COINS, reports }, null, 2)
  );

  // Append full Round 2 report cleanly to BACKTEST.md while preserving squeeze_1d_bb30_atr25 & whale A/B summary
  const enabled = reports.filter((r) => r.finalEnabled);
  const nearPassers = reports.filter((r) => r.isNearPasser);
  const families = Array.from(new Set(reports.map((r) => r.family)));

  const md: string[] = [];
  md.push('# Backtest Report — Krutons Desk (PAPER ONLY)');
  md.push('');
  md.push(`- **Updated:** ${new Date().toISOString()}`);
  md.push('- **Honest gate (LOCKED, unchanged):** `0.1%` fee/side + `10 bps` slippage/side (`~0.40%` round-trip), `65/35` chronological IS/OOS, minimum `5` trades, non-INIT check, clean 12-coin spot crypto holdout (**all 7 checks positive + PF > 1**).');
  md.push(`- **Primary universe (12 coins):** ${PRIMARY_COINS.join(', ')}`);
  md.push(`- **Clean spot crypto holdout (12 coins, zero stock/index tickers):** ${CLEAN_HOLDOUT_COINS.join(', ')}`);
  md.push('- **Risk limits (unchanged):** 2% max risk/trade, 5 max concurrent, 25% max allocation/coin, 5% daily loss pause, 15% peak drawdown kill-switch.');
  md.push('');
  md.push('## Current enabled scoreboard');
  md.push('');
  md.push('1. **`squeeze_1d_bb30_atr25`** *(baseline — untouched)*: Primary `88t | +52.76% | Exp +3.157% (IS +0.807% / OOS +9.796%) | PF 1.79` | Non-INIT `+3.289%` | Holdout `91t | Exp +5.014% (IS +3.699% / OOS +10.735%) | PF 2.21`.');
  for (const e of enabled) {
    md.push(`2. **\`${e.id}\`** *(${e.family})*: ${e.verdict}`);
  }
  if (enabled.length === 0) {
    md.push('');
    md.push('*No additional round-2 variants cleared all 7 gates.*');
  }
  md.push('');
  md.push('## Round 2 — Per-family verdicts (26 genuinely new variants)');
  md.push('');
  for (const fam of families) {
    const fRows = reports.filter((r) => r.family === fam);
    const fPass = fRows.filter((r) => r.finalEnabled);
    const fNear = fRows.filter((r) => r.isNearPasser);
    md.push(`- **${fam}**: ${fPass.length > 0 ? `**PASSED (${fPass.map((x) => `\`${x.id}\``).join(', ')})**` : fNear.length > 0 ? `No full pass (${fNear.length} near-passer / rejected)` : 'Still **DISABLED** — no variant passed.'}`);
  }
  md.push('');
  md.push('## Round 2 — Complete results table (Primary 12 vs Clean Holdout 12)');
  md.push('');
  md.push('| Family | Variant | TF | Avg Win | Prim T | Prim WR | Prim Ret | Prim Exp | Prim IS | Prim OOS | Prim PF | Non-INIT | Hold T | Hold Exp | Hold IS | Hold OOS | Hold PF | Verdict |');
  md.push('| --- | --- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const r of reports) {
    const p = r.primaryAgg;
    const h = r.holdoutAgg;
    md.push(`| ${r.family} | ${r.label} | ${r.timeframe} | ${fmtPct(r.avgWinPct)} | ${p.trades} | ${(p.winRate*100).toFixed(1)}% | ${fmtPct(p.totalReturnPct)} | ${fmtPct(p.expectancyPct,3)} | ${fmtPct(r.primaryIS.expectancyPct,3)} | ${fmtPct(r.primaryOOS.expectancyPct,3)} | ${p.profitFactor.toFixed(2)} | ${fmtPct(r.nonInitExpPct,3)} (${r.nonInitTrades}t) | ${h.trades} | ${fmtPct(h.expectancyPct,3)} | ${fmtPct(r.holdoutIS.expectancyPct,3)} | ${fmtPct(r.holdoutOOS.expectancyPct,3)} | ${h.profitFactor.toFixed(2)} | **${r.finalEnabled ? 'ENABLED' : r.isNearPasser ? 'NEAR/REJ' : 'DISABLED'}** |`);
  }
  md.push('');
  md.push('## Walk-forward validation (3 chronological folds — all passers & near-passers)');
  md.push('');
  if (enabled.length + nearPassers.length === 0) {
    md.push('*No round-2 passers or near-passers reached walk-forward validation.*');
  } else {
    md.push('| Variant | Status | Fold 1 (early) | Fold 2 (mid) | Fold 3 (recent) | Verdict |');
    md.push('| --- | --- | --- | --- | --- | --- |');
    for (const r of [...enabled, ...nearPassers]) {
      const wf = r.walkForward ?? [];
      const fmtF = (idx: number) => wf[idx] ? `${wf[idx].trades}t ${fmtPct(wf[idx].expectancyPct,2)} (PF ${wf[idx].pf.toFixed(2)})` : '—';
      md.push(`| \`${r.id}\` | ${r.finalEnabled ? 'ENABLED' : 'NEAR/REJ'} | ${fmtF(0)} | ${fmtF(1)} | ${fmtF(2)} | ${r.verdict} |`);
    }
  }
  md.push('');
  md.push('## Per-coin tables — Round 2 passers & near-passers');
  md.push('');
  const detailed = [...enabled, ...nearPassers].slice(0, 6);
  if (detailed.length === 0) {
    md.push('*Showing top 2 by combined expectancy:*');
    detailed.push(...[...reports].filter((r) => r.primaryAgg.trades >= 5).sort((a, b) => (b.primaryAgg.expectancyPct + b.holdoutAgg.expectancyPct) - (a.primaryAgg.expectancyPct + a.holdoutAgg.expectancyPct)).slice(0, 2));
  }
  for (const r of detailed) {
    md.push(`### \`${r.id}\` — ${r.label}`);
    md.push(`- **Verdict:** ${r.verdict}`);
    md.push('');
    md.push('| Set | Coin | Bars | Trades | WR | Return % | Exp % | IS Exp % | OOS Exp % | PF | Max DD % |');
    md.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const c of r.primaryPerCoin.filter((x) => x.agg.trades > 0)) {
      md.push(`| Primary | ${c.symbol} | ${c.bars} | ${c.agg.trades} | ${(c.agg.winRate*100).toFixed(1)}% | ${fmtPct(c.agg.totalReturnPct)} | ${fmtPct(c.agg.expectancyPct,3)} | ${fmtPct(c.is.expectancyPct,3)} | ${fmtPct(c.oos.expectancyPct,3)} | ${c.agg.profitFactor.toFixed(2)} | ${c.agg.maxDrawdownPct.toFixed(2)}% |`);
    }
    for (const c of r.holdoutPerCoin.filter((x) => x.agg.trades > 0)) {
      md.push(`| Holdout | ${c.symbol} | ${c.bars} | ${c.agg.trades} | ${(c.agg.winRate*100).toFixed(1)}% | ${fmtPct(c.agg.totalReturnPct)} | ${fmtPct(c.agg.expectancyPct,3)} | ${fmtPct(c.is.expectancyPct,3)} | ${fmtPct(c.oos.expectancyPct,3)} | ${c.agg.profitFactor.toFixed(2)} | ${c.agg.maxDrawdownPct.toFixed(2)}% |`);
    }
    md.push('');
  }
  md.push('## Whale metric A/B test (retained record)');
  md.push('');
  md.push('- Tested on `squeeze_1d_bb30_atr25` using real Binance `1d` `takerBuyBaseAssetVolume`: baseline `+3.135%` primary / `+4.399%` holdout vs soft whale nudge `+3.135%` / `+4.399%` (lower dollar return) vs veto `+3.092%` / `+4.375%`. **Whale score component dropped from Krutons; live scanner display and Manual Trading hint kept.**');
  md.push('');
  md.push('## Honest notes');
  md.push('- **Mean reversion** remains hard-paused on majors (`BTCUSDT`, `ETHUSDT`, `SOLUSDT`) and restricted to `ranging` regimes in the live engine.');
  md.push('- **Binance public OI cap:** `openInterestHist` returns ~30d rolling history, so OI-divergence samples are inherently small.');
  md.push('- **No real money, exchange accounts, or API keys are used anywhere.**');
  md.push('');

  fs.writeFileSync(path.resolve(process.cwd(), 'BACKTEST.md'), md.join('\n'), 'utf8');
  console.log('[round2] Updated BACKTEST.md');
}

main().catch((e) => {
  console.error('[round2] Error:', e);
  process.exit(1);
});
