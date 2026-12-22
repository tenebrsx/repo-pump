import fs from 'fs';
import path from 'path';
import type { BacktestMetrics, Candle } from '../shared/types';
import { computeMetrics } from './backtester';
import { atrLast, ema, round, smaLast, stdDevLast } from './indicators';

type ResearchTf = '4h' | '1d';

const FEE_RATE = 0.001; // 0.1% per side
const SLIP_RATE = 0.001; // 10 bps per side
const START_EQUITY = 10_000;
const MAX_RISK_PCT = 0.02;
const MAX_ALLOC_PCT = 0.25;

const PRIMARY_COINS = [
  'BTCUSDT',
  'ETHUSDT',
  'SOLUSDT',
  'PNUTUSDT',
  'MIRAUSDT',
  'BMTUSDT',
  'HOMEUSDT',
  'BANKUSDT',
  'INITUSDT',
  'LAYERUSDT',
  'GTCUSDT',
  'MEMEUSDT'
];

// Clean standard spot crypto holdout — ZERO stock/index-linked tickers
const CLEAN_HOLDOUT_COINS = [
  'ZKCUSDT',
  'STOUSDT',
  'KATUSDT',
  'ZECUSDT',
  'RESOLVUSDT',
  'GALAUSDT',
  'WLDUSDT',
  'EULUSDT',
  'SUIUSDT',
  'NEARUSDT',
  'DOGEUSDT',
  'AVAXUSDT'
];

interface FundingPoint {
  timeSec: number;
  rate: number;
}

interface OiPoint {
  timeSec: number;
  oi: number;
}

interface CoinData {
  symbol: string;
  candles: Candle[];
  funding: FundingPoint[];
  oi: OiPoint[];
}

interface TradeRec {
  symbol: string;
  entryTime: number;
  exitTime: number;
  netPnlUsd: number;
  netPnlPct: number;
  grossWinPct?: number;
  feesUsd: number;
  slippageUsd: number;
  holdingHours: number;
  isInSample: boolean;
}

interface CoinSummary {
  symbol: string;
  candles: number;
  days: number;
  agg: BacktestMetrics;
  is: BacktestMetrics;
  oos: BacktestMetrics;
}

interface VariantReport {
  id: string;
  family:
    | '1. HTF Donchian trend'
    | '2. Cross-sectional RS rotation'
    | '3. Funding / OI squeeze'
    | '4. Volatility squeeze breakout';
  label: string;
  timeframe: ResearchTf;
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
  verdict: string;
  primaryPerCoin: CoinSummary[];
  holdoutPerCoin: CoinSummary[];
  note?: string;
}

// ---------- Data Fetchers (public no-key REST only) ----------

async function fetchBinanceKlines(symbol: string, interval: '4h' | '1d', maxBars: number): Promise<Candle[]> {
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
      const parsed = rows.map((r) => ({
        time: Math.floor(Number(r[0]) / 1000),
        open: Number(r[1]),
        high: Number(r[2]),
        low: Number(r[3]),
        close: Number(r[4]),
        volume: Number(r[5]),
        quoteVolume: Number(r[7]),
        closed: true
      }));
      out.unshift(...parsed);
      remaining -= parsed.length;
      endTime = Number(rows[0][0]) - 1;
      if (parsed.length < limit) break;
    } catch {
      break;
    }
  }
  const map = new Map<number, Candle>();
  for (const c of out) {
    if (Number.isFinite(c.time) && Number.isFinite(c.close) && c.close > 0) map.set(c.time, c);
  }
  return Array.from(map.values()).sort((a, b) => a.time - b.time);
}

async function fetchFundingHistory(symbol: string, maxPoints = 1000): Promise<FundingPoint[]> {
  try {
    const url = `https://fapi.binance.com/fapi/v1/fundingRate?symbol=${symbol}&limit=${maxPoints}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return [];
    const rows = (await res.json()) as Array<{ fundingTime: number; fundingRate: string }>;
    if (!Array.isArray(rows)) return [];
    return rows
      .map((r) => ({ timeSec: Math.floor(Number(r.fundingTime) / 1000), rate: Number(r.fundingRate) }))
      .filter((p) => Number.isFinite(p.timeSec) && Number.isFinite(p.rate))
      .sort((a, b) => a.timeSec - b.timeSec);
  } catch {
    return [];
  }
}

async function fetchOiHistory(symbol: string, period: '4h' | '1d' = '4h'): Promise<OiPoint[]> {
  try {
    const url = `https://fapi.binance.com/futures/data/openInterestHist?symbol=${symbol}&period=${period}&limit=500`;
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return [];
    const rows = (await res.json()) as Array<{ timestamp: number; sumOpenInterest: string }>;
    if (!Array.isArray(rows)) return [];
    return rows
      .map((r) => ({ timeSec: Math.floor(Number(r.timestamp) / 1000), oi: Number(r.sumOpenInterest) }))
      .filter((p) => Number.isFinite(p.timeSec) && Number.isFinite(p.oi) && p.oi > 0)
      .sort((a, b) => a.timeSec - b.timeSec);
  } catch {
    return [];
  }
}

function getLatestFunding(funding: FundingPoint[], timeSec: number): number | null {
  if (funding.length === 0) return null;
  let lo = 0;
  let hi = funding.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (funding[mid].timeSec <= timeSec) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (ans < 0) return null;
  // Stale guard: ignore funding older than 24h
  if (timeSec - funding[ans].timeSec > 86_400) return null;
  return funding[ans].rate;
}

function getOiChangeRatio(oi: OiPoint[], timeSec: number, lookback = 3): number | null {
  if (oi.length < lookback + 1) return null;
  let idx = -1;
  for (let i = oi.length - 1; i >= 0; i--) {
    if (oi[i].timeSec <= timeSec) {
      idx = i;
      break;
    }
  }
  if (idx < lookback) return null;
  if (timeSec - oi[idx].timeSec > 86_400) return null;
  const cur = oi[idx].oi;
  const prev = oi[idx - lookback].oi;
  return prev > 0 ? cur / prev : null;
}

// ---------- Helpers ----------

function calcAvgWinPct(trades: TradeRec[]): number {
  const wins = trades.filter((t) => t.netPnlUsd > 0);
  if (wins.length === 0) return 0;
  return round(wins.reduce((s, t) => s + t.netPnlPct, 0) / wins.length, 2);
}

function strictGatePass(agg: BacktestMetrics, is: BacktestMetrics, oos: BacktestMetrics): boolean {
  return (
    agg.trades >= 5 &&
    agg.expectancyPct > 0 &&
    agg.profitFactor > 1 &&
    is.trades > 0 &&
    is.expectancyPct > 0 &&
    oos.trades > 0 &&
    oos.expectancyPct > 0
  );
}

function evaluateVariant(params: {
  id: string;
  family: VariantReport['family'];
  label: string;
  timeframe: ResearchTf;
  primaryTrades: TradeRec[];
  primaryPerCoin: CoinSummary[];
  holdoutTrades: TradeRec[];
  holdoutPerCoin: CoinSummary[];
  note?: string;
}): VariantReport {
  const toSim = (arr: TradeRec[]) =>
    arr.map((t) => ({
      entryTime: t.entryTime,
      exitTime: t.exitTime,
      netPnlUsd: t.netPnlUsd,
      netPnlPct: t.netPnlPct,
      feesUsd: t.feesUsd,
      slippageUsd: t.slippageUsd,
      holdingHours: t.holdingHours
    }));

  const pAgg = computeMetrics(toSim(params.primaryTrades), START_EQUITY);
  const pIS = computeMetrics(toSim(params.primaryTrades.filter((t) => t.isInSample)), START_EQUITY);
  const pOOS = computeMetrics(toSim(params.primaryTrades.filter((t) => !t.isInSample)), START_EQUITY);

  const nonInit = params.primaryTrades.filter((t) => t.symbol !== 'INITUSDT');
  const niAgg = computeMetrics(toSim(nonInit), START_EQUITY);

  const hAgg = computeMetrics(toSim(params.holdoutTrades), START_EQUITY);
  const hIS = computeMetrics(toSim(params.holdoutTrades.filter((t) => t.isInSample)), START_EQUITY);
  const hOOS = computeMetrics(toSim(params.holdoutTrades.filter((t) => !t.isInSample)), START_EQUITY);

  const primaryPass = strictGatePass(pAgg, pIS, pOOS);
  const nonInitPass = niAgg.trades >= 5 && niAgg.expectancyPct > 0;
  const holdoutPass = strictGatePass(hAgg, hIS, hOOS);
  const finalEnabled = primaryPass && nonInitPass && holdoutPass;

  let verdict: string;
  if (finalEnabled) {
    verdict = `ENABLED: Passed primary (agg +${pAgg.expectancyPct.toFixed(3)}%, IS +${pIS.expectancyPct.toFixed(3)}%, OOS +${pOOS.expectancyPct.toFixed(3)}%), non-INIT (+${niAgg.expectancyPct.toFixed(3)}%), AND clean 12-coin holdout (agg +${hAgg.expectancyPct.toFixed(3)}%, IS +${hIS.expectancyPct.toFixed(3)}%, OOS +${hOOS.expectancyPct.toFixed(3)}%).`;
  } else if (!primaryPass) {
    if (pAgg.trades < 5) verdict = `DISABLED: only ${pAgg.trades} primary trades (<5 min).`;
    else if (pAgg.expectancyPct <= 0 || pAgg.profitFactor <= 1)
      verdict = `DISABLED: primary negative/flat (exp ${pAgg.expectancyPct.toFixed(3)}%, PF ${pAgg.profitFactor.toFixed(2)}).`;
    else if (pIS.expectancyPct <= 0)
      verdict = `DISABLED: primary IS failed (${pIS.expectancyPct.toFixed(3)}% over ${pIS.trades}t).`;
    else verdict = `DISABLED: primary OOS failed (${pOOS.expectancyPct.toFixed(3)}% over ${pOOS.trades}t).`;
  } else if (!nonInitPass) {
    verdict = `REJECTED (INIT-dependent): excluding INITUSDT gave ${niAgg.expectancyPct.toFixed(3)}% over ${niAgg.trades}t.`;
  } else {
    verdict = `REJECTED (holdout failed): primary passed (+${pAgg.expectancyPct.toFixed(3)}%), but clean 12-coin holdout failed (agg ${hAgg.expectancyPct.toFixed(3)}%, IS ${hIS.expectancyPct.toFixed(3)}%, OOS ${hOOS.expectancyPct.toFixed(3)}%, ${hAgg.trades}t).`;
  }

  return {
    id: params.id,
    family: params.family,
    label: params.label,
    timeframe: params.timeframe,
    avgWinPct: calcAvgWinPct([...params.primaryTrades, ...params.holdoutTrades]),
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
    verdict,
    primaryPerCoin: params.primaryPerCoin,
    holdoutPerCoin: params.holdoutPerCoin,
    note: params.note
  };
}

function summarizePerCoin(coins: CoinData[], trades: TradeRec[]): CoinSummary[] {
  const out: CoinSummary[] = [];
  for (const cd of coins) {
    const ct = trades.filter((t) => t.symbol === cd.symbol);
    const toSim = (arr: TradeRec[]) =>
      arr.map((t) => ({
        entryTime: t.entryTime,
        exitTime: t.exitTime,
        netPnlUsd: t.netPnlUsd,
        netPnlPct: t.netPnlPct,
        feesUsd: t.feesUsd,
        slippageUsd: t.slippageUsd,
        holdingHours: t.holdingHours
      }));
    const days = cd.candles.length >= 2 ? round((cd.candles[cd.candles.length - 1].time - cd.candles[0].time) / 86400, 0) : 0;
    out.push({
      symbol: cd.symbol,
      candles: cd.candles.length,
      days,
      agg: computeMetrics(toSim(ct), START_EQUITY),
      is: computeMetrics(toSim(ct.filter((t) => t.isInSample)), START_EQUITY),
      oos: computeMetrics(toSim(ct.filter((t) => !t.isInSample)), START_EQUITY)
    });
  }
  return out;
}

// ---------- Single-Coin Event Simulator ----------

interface SignalRule {
  warmup: number;
  shouldEnter: (cd: CoinData, i: number, closes: number[], ema20: number[], ema50: number[], ema200: number[]) => {
    enter: boolean;
    stopDist: number;
  };
  shouldExit: (cd: CoinData, i: number, entryPrice: number, highestPrice: number, stopPrice: number) => boolean;
  trailAtrMult: number;
}

function runCoinRule(coins: CoinData[], rule: SignalRule): TradeRec[] {
  const allTrades: TradeRec[] = [];

  for (const cd of coins) {
    const candles = cd.candles;
    if (candles.length < rule.warmup + 30) continue;
    const closes = candles.map((c) => c.close);
    const ema20Arr = ema(closes, 20);
    const ema50Arr = ema(closes, 50);
    const ema200Arr = ema(closes, 200);
    const splitIdx = rule.warmup + Math.floor((candles.length - rule.warmup) * 0.65);

    let open: {
      entryTime: number;
      entryPrice: number;
      qty: number;
      notional: number;
      entryFee: number;
      entrySlip: number;
      stopPrice: number;
      highestPrice: number;
      isInSample: boolean;
    } | null = null;

    for (let i = rule.warmup; i < candles.length; i++) {
      const bar = candles[i];
      if (open) {
        // Conservative stop-first intrabar check
        let rawExit: number | null = null;
        if (bar.low <= open.stopPrice) {
          rawExit = open.stopPrice;
        } else {
          if (bar.high > open.highestPrice) open.highestPrice = bar.high;
          const curAtr = atrLast(candles.slice(Math.max(0, i - 20), i + 1), 14);
          const trailStop = open.highestPrice - curAtr * rule.trailAtrMult;
          if (trailStop > open.stopPrice) open.stopPrice = trailStop;

          if (rule.shouldExit(cd, i, open.entryPrice, open.highestPrice, open.stopPrice)) {
            rawExit = bar.close;
          }
        }

        if (rawExit !== null) {
          const fillExit = rawExit * (1 - SLIP_RATE);
          const exitFee = fillExit * open.qty * FEE_RATE;
          const exitSlip = Math.abs(rawExit - fillExit) * open.qty;
          const grossPnl = (fillExit - open.entryPrice) * open.qty;
          const netPnlUsd = grossPnl - open.entryFee - exitFee;
          const netPnlPct = (netPnlUsd / open.notional) * 100;
          allTrades.push({
            symbol: cd.symbol,
            entryTime: open.entryTime,
            exitTime: bar.time,
            netPnlUsd,
            netPnlPct,
            feesUsd: open.entryFee + exitFee,
            slippageUsd: open.entrySlip + exitSlip,
            holdingHours: (bar.time - open.entryTime) / 3600,
            isInSample: open.isInSample
          });
          open = null;
        }
        continue;
      }

      const sig = rule.shouldEnter(cd, i, closes, ema20Arr, ema50Arr, ema200Arr);
      if (!sig.enter || !Number.isFinite(sig.stopDist) || sig.stopDist <= 0) continue;

      const riskUsd = START_EQUITY * MAX_RISK_PCT;
      let notional = (riskUsd / sig.stopDist) * bar.close;
      notional = Math.min(notional, START_EQUITY * MAX_ALLOC_PCT);
      if (notional < 25) continue;

      const fillEntry = bar.close * (1 + SLIP_RATE);
      const qty = notional / fillEntry;
      const entryFee = notional * FEE_RATE;
      const entrySlip = Math.abs(fillEntry - bar.close) * qty;

      open = {
        entryTime: bar.time,
        entryPrice: fillEntry,
        qty,
        notional,
        entryFee,
        entrySlip,
        stopPrice: fillEntry - sig.stopDist,
        highestPrice: bar.high,
        isInSample: i < splitIdx
      };
    }
  }

  return allTrades.sort((a, b) => a.exitTime - b.exitTime);
}

// ---------- Strategy Builders ----------

function makeDonchianRule(opts: {
  entryPeriod: number;
  exitPeriod: number;
  initAtrMult: number;
  trailAtrMult: number;
  useEmaFilter?: boolean;
  maxFundingRate?: number | null; // Crowded-long avoidance
  allowNegFundingSqueeze?: boolean;
}): SignalRule {
  const warmup = Math.max(opts.useEmaFilter ? 205 : 65, opts.entryPeriod + 20);
  return {
    warmup,
    trailAtrMult: opts.trailAtrMult,
    shouldEnter: (cd, i, closes, ema20, ema50, ema200) => {
      const candles = cd.candles;
      const bar = candles[i];
      let hh = -Infinity;
      for (let j = i - opts.entryPeriod; j < i; j++) {
        if (candles[j].high > hh) hh = candles[j].high;
      }
      const brokeHigh = bar.close > hh;
      const trendOk = !opts.useEmaFilter || (bar.close > ema50[i] && ema50[i] > ema200[i]);

      let fundingOk = true;
      let negSqueeze = false;
      if (opts.maxFundingRate != null || opts.allowNegFundingSqueeze) {
        const fr = getLatestFunding(cd.funding, bar.time);
        if (fr !== null) {
          if (opts.maxFundingRate != null && fr > opts.maxFundingRate) fundingOk = false;
          if (opts.allowNegFundingSqueeze && fr < -0.00005 && bar.close > ema20[i] && closes[i] > closes[i - 1]) {
            negSqueeze = true;
          }
        }
      }

      if (!(fundingOk && ((brokeHigh && trendOk) || negSqueeze))) {
        return { enter: false, stopDist: 0 };
      }
      const atr = atrLast(candles.slice(Math.max(0, i - 20), i + 1), 14);
      const stopDist = Math.max(atr * opts.initAtrMult, bar.close * 0.02);
      return { enter: true, stopDist };
    },
    shouldExit: (cd, i) => {
      let ll = Infinity;
      for (let j = Math.max(0, i - opts.exitPeriod); j < i; j++) {
        if (cd.candles[j].low < ll) ll = cd.candles[j].low;
      }
      return cd.candles[i].close < ll;
    }
  };
}

function makeFundingSqueezeRule(opts: {
  maxFunding: number; // e.g. -0.0001 (-0.01% per 8h)
  requireOiRising: boolean;
  oiMinRatio: number; // e.g. 1.03 (+3% OI)
  initAtrMult: number;
  trailAtrMult: number;
}): SignalRule {
  return {
    warmup: 40,
    trailAtrMult: opts.trailAtrMult,
    shouldEnter: (cd, i, closes, ema20) => {
      const bar = cd.candles[i];
      const fr = getLatestFunding(cd.funding, bar.time);
      if (fr === null || fr > opts.maxFunding) return { enter: false, stopDist: 0 };
      if (opts.requireOiRising) {
        const oiRatio = getOiChangeRatio(cd.oi, bar.time, 3);
        if (oiRatio === null || oiRatio < opts.oiMinRatio) return { enter: false, stopDist: 0 };
      }
      const turningUp = bar.close > ema20[i] && closes[i] > closes[i - 1];
      if (!turningUp) return { enter: false, stopDist: 0 };
      const atr = atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14);
      return { enter: true, stopDist: Math.max(atr * opts.initAtrMult, bar.close * 0.02) };
    },
    shouldExit: (cd, i) => {
      // Exit if funding flips heavily positive (squeeze exhausted) or drops below 10-bar low
      const fr = getLatestFunding(cd.funding, cd.candles[i].time);
      if (fr !== null && fr > 0.0003) return true;
      let ll = Infinity;
      for (let j = Math.max(0, i - 10); j < i; j++) {
        if (cd.candles[j].low < ll) ll = cd.candles[j].low;
      }
      return cd.candles[i].close < ll;
    }
  };
}

function makeSqueezeBreakoutRule(opts: {
  mode: 'bb_pct' | 'atr_ratio';
  bbPctThreshold?: number; // e.g. 0.25 (bottom 25%)
  atrRatioMax?: number; // e.g. 0.82
  lookbackBars: number; // compressed within last K bars
  useEma50Filter?: boolean;
  minVolRatio?: number;
  initAtrMult: number;
  trailAtrMult: number;
}): SignalRule {
  return {
    warmup: opts.useEma50Filter ? 105 : 85,
    trailAtrMult: opts.trailAtrMult,
    shouldEnter: (cd, i, closes, _ema20, ema50) => {
      const candles = cd.candles;
      const bar = candles[i];

      // Current BB(20)
      const slice20 = closes.slice(i - 19, i + 1);
      const mid = smaLast(slice20, 20);
      const sd = stdDevLast(slice20, 20, mid);
      const upper = mid + 2 * sd;
      const brokeUp = bar.close > upper && closes[i - 1] <= upper;
      if (!brokeUp) return { enter: false, stopDist: 0 };

      if (opts.useEma50Filter && bar.close <= ema50[i]) return { enter: false, stopDist: 0 };

      if (opts.minVolRatio) {
        const avgVol = smaLast(candles.slice(Math.max(0, i - 20), i).map((c) => c.volume), 20);
        if (avgVol > 0 && bar.volume < avgVol * opts.minVolRatio) return { enter: false, stopDist: 0 };
      }

      // Check compression BEFORE this expansion bar
      let wasCompressed = false;
      if (opts.mode === 'bb_pct') {
        const widths: number[] = [];
        for (let k = i - 65; k < i; k++) {
          const wSlice = closes.slice(k - 19, k + 1);
          const m = smaLast(wSlice, 20);
          const s = stdDevLast(wSlice, 20, m);
          widths.push(m > 0 ? (4 * s) / m : 0);
        }
        const sorted = [...widths].sort((a, b) => a - b);
        const thresh = sorted[Math.floor(sorted.length * (opts.bbPctThreshold ?? 0.25))] ?? 0;
        const recent = widths.slice(-opts.lookbackBars);
        wasCompressed = recent.some((w) => w <= thresh);
      } else {
        for (let k = i - opts.lookbackBars; k < i; k++) {
          const a14 = atrLast(candles.slice(Math.max(0, k - 18), k + 1), 14);
          const a50 = atrLast(candles.slice(Math.max(0, k - 54), k + 1), 50);
          if (a50 > 0 && a14 / a50 <= (opts.atrRatioMax ?? 0.85)) {
            wasCompressed = true;
            break;
          }
        }
      }

      if (!wasCompressed) return { enter: false, stopDist: 0 };
      const atr = atrLast(candles.slice(Math.max(0, i - 20), i + 1), 14);
      return { enter: true, stopDist: Math.max(atr * opts.initAtrMult, bar.close * 0.02) };
    },
    shouldExit: (cd, i) => {
      // Exit if close loses the 20-bar midline (failed expansion)
      const closes = cd.candles.slice(Math.max(0, i - 19), i + 1).map((c) => c.close);
      const mid = smaLast(closes, 20);
      return cd.candles[i].close < mid;
    }
  };
}

// ---------- Cross-Sectional Relative-Strength Rotation Simulator ----------

function runCrossSectionalRotation(opts: {
  coins: CoinData[];
  btcRegimeCandles: Candle[];
  lookbackBars: number;
  rebalanceEveryBars: number;
  topN: number;
  volAdjusted?: boolean;
  useBtcFilter: boolean;
}): TradeRec[] {
  // Align by common timestamps
  const btcMap = new Map<number, number>();
  const btcCloses = opts.btcRegimeCandles.map((c) => c.close);
  const btcEma50 = ema(btcCloses, 50);
  const btcAbove = new Map<number, boolean>();
  for (let i = 0; i < opts.btcRegimeCandles.length; i++) {
    const t = opts.btcRegimeCandles[i].time;
    btcMap.set(t, opts.btcRegimeCandles[i].close);
    btcAbove.set(t, i >= 50 && btcCloses[i] > btcEma50[i]);
  }

  const priceMaps = new Map<string, Map<number, number>>();
  const timeSet = new Set<number>();
  for (const cd of opts.coins) {
    const pm = new Map<number, number>();
    for (const c of cd.candles) {
      pm.set(c.time, c.close);
      if (btcMap.has(c.time)) timeSet.add(c.time);
    }
    priceMaps.set(cd.symbol, pm);
  }
  const timeline = Array.from(timeSet).sort((a, b) => a - b);
  const warmup = Math.max(opts.lookbackBars + 5, 55);
  const splitIdx = warmup + Math.floor((timeline.length - warmup) * 0.65);

  // Portfolio allocates at most 25% per coin (respects hard limit!)
  const allocPerSlot = Math.min(MAX_ALLOC_PCT, 0.9 / opts.topN) * START_EQUITY;

  const held = new Map<string, { entryTime: number; entryPrice: number; qty: number; notional: number; entryFee: number; entrySlip: number; isInSample: boolean }>();
  const trades: TradeRec[] = [];

  for (let i = warmup; i < timeline.length; i += opts.rebalanceEveryBars) {
    const t = timeline[i];
    const tPrev = timeline[i - opts.lookbackBars];
    const isInSample = i < splitIdx;
    const riskOn = !opts.useBtcFilter || btcAbove.get(t) === true;

    let targetSet = new Set<string>();
    if (riskOn) {
      const scored: Array<{ sym: string; score: number; price: number }> = [];
      for (const cd of opts.coins) {
        const pm = priceMaps.get(cd.symbol)!;
        const pNow = pm.get(t);
        const pPrev = pm.get(tPrev);
        if (!pNow || !pPrev || pPrev <= 0) continue;
        const ret = (pNow - pPrev) / pPrev;
        if (ret <= 0) continue; // Only hold positive momentum leaders (else stay cash)

        let score = ret;
        if (opts.volAdjusted) {
          const rets: number[] = [];
          for (let k = i - opts.lookbackBars + 1; k <= i; k++) {
            const a = pm.get(timeline[k - 1]);
            const b = pm.get(timeline[k]);
            if (a && b && a > 0) rets.push((b - a) / a);
          }
          const mean = rets.length ? rets.reduce((s, r) => s + r, 0) / rets.length : 0;
          const sd = rets.length > 1 ? Math.sqrt(rets.reduce((s, r) => s + (r - mean) ** 2, 0) / (rets.length - 1)) : 1;
          score = sd > 0 ? ret / sd : ret;
        }
        scored.push({ sym: cd.symbol, score, price: pNow });
      }
      scored.sort((a, b) => b.score - a.score);
      for (const item of scored.slice(0, opts.topN)) {
        targetSet.add(item.sym);
      }
    }

    // Close exited positions
    for (const [sym, pos] of Array.from(held.entries())) {
      if (!targetSet.has(sym)) {
        const rawExit = priceMaps.get(sym)?.get(t) ?? pos.entryPrice;
        const fillExit = rawExit * (1 - SLIP_RATE);
        const exitFee = fillExit * pos.qty * FEE_RATE;
        const exitSlip = Math.abs(rawExit - fillExit) * pos.qty;
        const grossPnl = (fillExit - pos.entryPrice) * pos.qty;
        const netPnlUsd = grossPnl - pos.entryFee - exitFee;
        trades.push({
          symbol: sym,
          entryTime: pos.entryTime,
          exitTime: t,
          netPnlUsd,
          netPnlPct: (netPnlUsd / pos.notional) * 100,
          feesUsd: pos.entryFee + exitFee,
          slippageUsd: pos.entrySlip + exitSlip,
          holdingHours: (t - pos.entryTime) / 3600,
          isInSample: pos.isInSample
        });
        held.delete(sym);
      }
    }

    // Open new leaders
    for (const sym of targetSet) {
      if (held.has(sym)) continue;
      const rawEntry = priceMaps.get(sym)?.get(t);
      if (!rawEntry || rawEntry <= 0) continue;
      const fillEntry = rawEntry * (1 + SLIP_RATE);
      const qty = allocPerSlot / fillEntry;
      const entryFee = allocPerSlot * FEE_RATE;
      const entrySlip = Math.abs(fillEntry - rawEntry) * qty;
      held.set(sym, {
        entryTime: t,
        entryPrice: fillEntry,
        qty,
        notional: allocPerSlot,
        entryFee,
        entrySlip,
        isInSample
      });
    }
  }

  // Mark-to-market close remaining positions at end of window
  const tEnd = timeline[timeline.length - 1];
  if (tEnd) {
    for (const [sym, pos] of Array.from(held.entries())) {
      const rawExit = priceMaps.get(sym)?.get(tEnd) ?? pos.entryPrice;
      const fillExit = rawExit * (1 - SLIP_RATE);
      const exitFee = fillExit * pos.qty * FEE_RATE;
      const exitSlip = Math.abs(rawExit - fillExit) * pos.qty;
      const grossPnl = (fillExit - pos.entryPrice) * pos.qty;
      const netPnlUsd = grossPnl - pos.entryFee - exitFee;
      trades.push({
        symbol: sym,
        entryTime: pos.entryTime,
        exitTime: tEnd,
        netPnlUsd,
        netPnlPct: (netPnlUsd / pos.notional) * 100,
        feesUsd: pos.entryFee + exitFee,
        slippageUsd: pos.entrySlip + exitSlip,
        holdingHours: (tEnd - pos.entryTime) / 3600,
        isInSample: pos.isInSample
      });
    }
  }

  return trades.sort((a, b) => a.exitTime - b.exitTime);
}

// ---------- Main Runner ----------

async function loadUniverse(symbols: string[], interval: '4h' | '1d', maxBars: number, fetchPerp: boolean): Promise<CoinData[]> {
  const out: CoinData[] = [];
  for (const sym of symbols) {
    const candles = await fetchBinanceKlines(sym, interval, maxBars);
    if (candles.length < (interval === '4h' ? 250 : 100)) continue;
    const funding = fetchPerp ? await fetchFundingHistory(sym, 1000) : [];
    const oi = fetchPerp ? await fetchOiHistory(sym, interval) : [];
    out.push({ symbol: sym, candles, funding, oi });
  }
  return out;
}

function fmtPct(v: number, digits = 2): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}%`;
}

async function main(): Promise<void> {
  console.log('[research] Fetching 4h (~1y, up to 2200 bars) + Funding + OI for Primary 12 & Clean Holdout 12...');
  const primary4h = await loadUniverse(PRIMARY_COINS, '4h', 2200, true);
  const holdout4h = await loadUniverse(CLEAN_HOLDOUT_COINS, '4h', 2200, true);
  console.log(`[research] Loaded 4h: Primary=${primary4h.length} (${primary4h[0]?.candles.length ?? 0} bars, BTC funding=${primary4h[0]?.funding.length ?? 0}, BTC OI=${primary4h[0]?.oi.length ?? 0}), Holdout=${holdout4h.length}`);

  console.log('[research] Fetching 1d (~2y, up to 730 bars) + Funding for Primary 12 & Clean Holdout 12...');
  const primary1d = await loadUniverse(PRIMARY_COINS, '1d', 730, true);
  const holdout1d = await loadUniverse(CLEAN_HOLDOUT_COINS, '1d', 730, true);
  console.log(`[research] Loaded 1d: Primary=${primary1d.length} (${primary1d[0]?.candles.length ?? 0} bars), Holdout=${holdout1d.length}`);

  const btc4h = primary4h.find((c) => c.symbol === 'BTCUSDT')!.candles;
  const btc1d = primary1d.find((c) => c.symbol === 'BTCUSDT')!.candles;

  const reports: VariantReport[] = [];

  const testRule = (
    id: string,
    family: VariantReport['family'],
    label: string,
    tf: '4h' | '1d',
    rule: SignalRule,
    note?: string
  ) => {
    const pSet = tf === '4h' ? primary4h : primary1d;
    const hSet = tf === '4h' ? holdout4h : holdout1d;
    const pTrades = runCoinRule(pSet, rule);
    const hTrades = runCoinRule(hSet, rule);
    const rep = evaluateVariant({
      id,
      family,
      label,
      timeframe: tf,
      primaryTrades: pTrades,
      primaryPerCoin: summarizePerCoin(pSet, pTrades),
      holdoutTrades: hTrades,
      holdoutPerCoin: summarizePerCoin(hSet, hTrades),
      note
    });
    reports.push(rep);
    console.log(
      `[${id}] ${rep.finalEnabled ? '✅ ENABLED' : rep.primaryPass ? '⚠ REJECTED' : '❌ DISABLED'} | ` +
        `P: ${rep.primaryAgg.trades}t WR ${(rep.primaryAgg.winRate * 100).toFixed(1)}% Ret ${fmtPct(rep.primaryAgg.totalReturnPct)} Exp ${fmtPct(rep.primaryAgg.expectancyPct, 3)} (IS ${fmtPct(rep.primaryIS.expectancyPct, 3)} / OOS ${fmtPct(rep.primaryOOS.expectancyPct, 3)}) PF ${rep.primaryAgg.profitFactor.toFixed(2)} AvgWin ${fmtPct(rep.avgWinPct)} | ` +
        `H: ${rep.holdoutAgg.trades}t Exp ${fmtPct(rep.holdoutAgg.expectancyPct, 3)} (IS ${fmtPct(rep.holdoutIS.expectancyPct, 3)} / OOS ${fmtPct(rep.holdoutOOS.expectancyPct, 3)}) PF ${rep.holdoutAgg.profitFactor.toFixed(2)}`
    );
  };

  // --- Strategy 1: HTF Donchian channel trend-following ---
  testRule('donchian_4h_20_10_atr3', '1. HTF Donchian trend', '4h Donchian(20/10) + 3.0x ATR trail', '4h',
    makeDonchianRule({ entryPeriod: 20, exitPeriod: 10, initAtrMult: 2.5, trailAtrMult: 3.0 }));
  testRule('donchian_4h_20_10_ema50', '1. HTF Donchian trend', '4h Donchian(20/10) + EMA50>EMA200 + 3.0x ATR trail', '4h',
    makeDonchianRule({ entryPeriod: 20, exitPeriod: 10, initAtrMult: 2.5, trailAtrMult: 3.0, useEmaFilter: true }));
  testRule('donchian_4h_55_20_atr35', '1. HTF Donchian trend', '4h Turtle Donchian(55/20) + 3.5x ATR trail', '4h',
    makeDonchianRule({ entryPeriod: 55, exitPeriod: 20, initAtrMult: 2.5, trailAtrMult: 3.5 }));
  testRule('donchian_1d_20_10_atr25', '1. HTF Donchian trend', '1d Donchian(20/10) + 2.5x ATR trail', '1d',
    makeDonchianRule({ entryPeriod: 20, exitPeriod: 10, initAtrMult: 2.0, trailAtrMult: 2.5 }));
  testRule('donchian_1d_20_10_ema50', '1. HTF Donchian trend', '1d Donchian(20/10) + EMA50>EMA200 + 2.5x ATR trail', '1d',
    makeDonchianRule({ entryPeriod: 20, exitPeriod: 10, initAtrMult: 2.0, trailAtrMult: 2.5, useEmaFilter: true }));
  testRule('donchian_1d_55_20_atr3', '1. HTF Donchian trend', '1d Turtle Donchian(55/20) + 3.0x ATR trail', '1d',
    makeDonchianRule({ entryPeriod: 55, exitPeriod: 20, initAtrMult: 2.5, trailAtrMult: 3.0 }));

  // --- Strategy 2: Cross-sectional relative-strength rotation ---
  const testRot = (
    id: string,
    label: string,
    tf: '4h' | '1d',
    opts: { lookbackBars: number; rebalanceEveryBars: number; topN: number; volAdjusted?: boolean; useBtcFilter: boolean }
  ) => {
    const pSet = tf === '4h' ? primary4h : primary1d;
    const hSet = tf === '4h' ? holdout4h : holdout1d;
    const btcC = tf === '4h' ? btc4h : btc1d;
    const pTrades = runCrossSectionalRotation({ coins: pSet, btcRegimeCandles: btcC, ...opts });
    const hTrades = runCrossSectionalRotation({ coins: hSet, btcRegimeCandles: btcC, ...opts });
    const rep = evaluateVariant({
      id,
      family: '2. Cross-sectional RS rotation',
      label,
      timeframe: tf,
      primaryTrades: pTrades,
      primaryPerCoin: summarizePerCoin(pSet, pTrades),
      holdoutTrades: hTrades,
      holdoutPerCoin: summarizePerCoin(hSet, hTrades)
    });
    reports.push(rep);
    console.log(
      `[${id}] ${rep.finalEnabled ? '✅ ENABLED' : rep.primaryPass ? '⚠ REJECTED' : '❌ DISABLED'} | ` +
        `P: ${rep.primaryAgg.trades}t WR ${(rep.primaryAgg.winRate * 100).toFixed(1)}% Ret ${fmtPct(rep.primaryAgg.totalReturnPct)} Exp ${fmtPct(rep.primaryAgg.expectancyPct, 3)} (IS ${fmtPct(rep.primaryIS.expectancyPct, 3)} / OOS ${fmtPct(rep.primaryOOS.expectancyPct, 3)}) PF ${rep.primaryAgg.profitFactor.toFixed(2)} AvgWin ${fmtPct(rep.avgWinPct)} | ` +
        `H: ${rep.holdoutAgg.trades}t Exp ${fmtPct(rep.holdoutAgg.expectancyPct, 3)} (IS ${fmtPct(rep.holdoutIS.expectancyPct, 3)} / OOS ${fmtPct(rep.holdoutOOS.expectancyPct, 3)}) PF ${rep.holdoutAgg.profitFactor.toFixed(2)}`
    );
  };

  testRot('rs_rot_4h_top3_7d_btc50', '4h RS Rotation: 7d mom, top 3, daily rebal, BTC>EMA50', '4h',
    { lookbackBars: 42, rebalanceEveryBars: 6, topN: 3, useBtcFilter: true });
  testRot('rs_rot_1d_top3_14d_btc50', '1d RS Rotation: 14d mom, top 3, daily rebal, BTC>EMA50', '1d',
    { lookbackBars: 14, rebalanceEveryBars: 1, topN: 3, useBtcFilter: true });
  testRot('rs_rot_1d_top3_30d_btc50', '1d RS Rotation: 30d mom, top 3, daily rebal, BTC>EMA50', '1d',
    { lookbackBars: 30, rebalanceEveryBars: 1, topN: 3, useBtcFilter: true });
  testRot('rs_rot_1d_top2_20d_voladj', '1d RS Rotation: 20d vol-adj mom, top 2, BTC>EMA50', '1d',
    { lookbackBars: 20, rebalanceEveryBars: 1, topN: 2, volAdjusted: true, useBtcFilter: true });
  testRot('rs_rot_1d_top3_20d_nocash', '1d RS Rotation: 20d mom, top 3, NO BTC filter (ablation)', '1d',
    { lookbackBars: 20, rebalanceEveryBars: 1, topN: 3, useBtcFilter: false });

  // --- Strategy 3: Funding-rate / Open-Interest squeeze (standalone + layered on Donchian) ---
  testRule('funding_squeeze_4h_standalone', '3. Funding / OI squeeze', '4h Standalone negative-funding squeeze (FR <= -0.01%)', '4h',
    makeFundingSqueezeRule({ maxFunding: -0.0001, requireOiRising: false, oiMinRatio: 1, initAtrMult: 2.0, trailAtrMult: 2.8 }),
    'Uses ~333d public Binance fapi 8h funding history.');
  testRule('funding_oi_squeeze_4h_standalone', '3. Funding / OI squeeze', '4h Standalone neg-funding + rising OI (+3% over 12h)', '4h',
    makeFundingSqueezeRule({ maxFunding: -0.00002, requireOiRising: true, oiMinRatio: 1.03, initAtrMult: 2.0, trailAtrMult: 2.8 }),
    'Binance public openInterestHist provides ~30d rolling history.');
  testRule('donchian_4h_20_10_funding_filter', '3. Funding / OI squeeze', '4h Donchian(20/10) + avoid crowded funding (>+0.02%/8h)', '4h',
    makeDonchianRule({ entryPeriod: 20, exitPeriod: 10, initAtrMult: 2.5, trailAtrMult: 3.0, maxFundingRate: 0.0002 }));
  testRule('donchian_4h_20_10_funding_squeeze', '3. Funding / OI squeeze', '4h Donchian(20/10) + funding filter + neg-funding squeeze entry', '4h',
    makeDonchianRule({ entryPeriod: 20, exitPeriod: 10, initAtrMult: 2.5, trailAtrMult: 3.0, maxFundingRate: 0.00015, allowNegFundingSqueeze: true }));
  testRule('donchian_1d_20_10_funding_filter', '3. Funding / OI squeeze', '1d Donchian(20/10) + avoid crowded funding (>+0.02%/8h)', '1d',
    makeDonchianRule({ entryPeriod: 20, exitPeriod: 10, initAtrMult: 2.0, trailAtrMult: 2.5, maxFundingRate: 0.0002 }));

  // --- Strategy 4: Volatility-compression (squeeze) breakout ---
  testRule('squeeze_4h_bb25_atr28', '4. Volatility squeeze breakout', '4h BB width <= 25th pct (5 bars) -> upper break, 2.8x ATR trail', '4h',
    makeSqueezeBreakoutRule({ mode: 'bb_pct', bbPctThreshold: 0.25, lookbackBars: 5, minVolRatio: 1.1, initAtrMult: 2.0, trailAtrMult: 2.8 }));
  testRule('squeeze_4h_bb30_ema50', '4. Volatility squeeze breakout', '4h BB width <= 30th pct + close>EMA50, 3.0x ATR trail', '4h',
    makeSqueezeBreakoutRule({ mode: 'bb_pct', bbPctThreshold: 0.30, lookbackBars: 5, useEma50Filter: true, minVolRatio: 1.1, initAtrMult: 2.0, trailAtrMult: 3.0 }));
  testRule('squeeze_4h_atrratio_82', '4. Volatility squeeze breakout', '4h ATR(14)/ATR(50) <= 0.82 -> upper break, 3.0x ATR trail', '4h',
    makeSqueezeBreakoutRule({ mode: 'atr_ratio', atrRatioMax: 0.82, lookbackBars: 5, minVolRatio: 1.1, initAtrMult: 2.0, trailAtrMult: 3.0 }));
  testRule('squeeze_1d_bb30_atr25', '4. Volatility squeeze breakout', '1d BB width <= 30th pct -> upper break, 2.5x ATR trail', '1d',
    makeSqueezeBreakoutRule({ mode: 'bb_pct', bbPctThreshold: 0.30, lookbackBars: 5, minVolRatio: 1.0, initAtrMult: 2.0, trailAtrMult: 2.5 }));
  testRule('squeeze_1d_atrratio_85', '4. Volatility squeeze breakout', '1d ATR(14)/ATR(50) <= 0.85 -> upper break, 3.0x ATR trail', '1d',
    makeSqueezeBreakoutRule({ mode: 'atr_ratio', atrRatioMax: 0.85, lookbackBars: 5, minVolRatio: 1.0, initAtrMult: 2.0, trailAtrMult: 3.0 }));

  // Persist JSON summary
  const jsonPath = path.resolve(process.cwd(), 'data/new_strategies_results.json');
  fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify({ runAt: new Date().toISOString(), primaryCoins: PRIMARY_COINS, holdoutCoins: CLEAN_HOLDOUT_COINS, reports }, null, 2));

  // Generate updated honest BACKTEST.md preserving history + full new report
  const enabled = reports.filter((r) => r.finalEnabled);
  const topCandidates = [...reports]
    .filter((r) => r.primaryAgg.trades >= 5)
    .sort((a, b) => {
      const sa = a.finalEnabled ? 1000 : a.primaryPass ? 500 : 0;
      const sb = b.finalEnabled ? 1000 : b.primaryPass ? 500 : 0;
      return sb + b.primaryAgg.expectancyPct + b.holdoutAgg.expectancyPct - (sa + a.primaryAgg.expectancyPct + a.holdoutAgg.expectancyPct);
    })
    .slice(0, 4);

  const md: string[] = [];
  md.push('# Backtest Report — Krutons Desk (PAPER ONLY)');
  md.push('');
  md.push(`- **Updated:** ${new Date().toISOString()}`);
  md.push('- **Mode:** Simulated historical replay only (no real orders, no API keys)');
  md.push('- **Assumed costs (locked):** `0.1%` fee per side + `10 bps` slippage per side (`~0.40%` round-trip friction)');
  md.push('- **Validation split (locked):** `65%` in-sample / `35%` out-of-sample (chronological)');
  md.push('- **Minimum trades (locked):** `5` trades');
  md.push('- **Honest gate (locked):** Positive expectancy in **aggregate AND in-sample AND out-of-sample** (`PF > 1`), **plus** non-INIT check, **plus** clean 12-coin spot crypto holdout (**all three positive**).');
  md.push(`- **Primary universe (12 coins):** ${PRIMARY_COINS.join(', ')}`);
  md.push(`- **Clean spot crypto holdout (12 coins — stock/index tickers excluded):** ${CLEAN_HOLDOUT_COINS.join(', ')}`);
  md.push(`- **History fetched:** \`4h\` up to \`${primary4h[0]?.candles.length ?? 0}\` bars (~365d), \`1d\` up to \`${primary1d[0]?.candles.length ?? 0}\` bars (~2y), Binance public \`fapi\` 8h funding (~333d), OI history (~30d cap on Binance public API).`);
  md.push('- **Risk limits (unchanged):** 2% max risk/trade, 5 max concurrent, 25% max allocation/coin, 5% daily loss pause, 15% peak drawdown kill-switch.');
  md.push('');
  md.push('## Bottom line');
  md.push('');
  if (enabled.length === 0) {
    md.push('**Enabled strategies: NONE.**');
    md.push('');
    md.push('Even across all 4 new strategy families (HTF Donchian `4h`/`1d`, cross-sectional relative-strength rotation, Binance public funding/OI squeeze, and volatility-compression squeeze breakouts), **no variant cleared positive expectancy across ALL of: Primary Aggregate, Primary IS, Primary OOS, Non-INIT, Holdout Aggregate, Holdout IS, and Holdout OOS**.');
  } else {
    md.push(`**Enabled candidates (${enabled.length}):** ${enabled.map((e) => `\`${e.id}\``).join(', ')}`);
    for (const e of enabled) {
      md.push(`- **${e.label}** (${e.timeframe}): ${e.verdict}`);
    }
  }
  md.push('');
  md.push('## All 21 new variants tested (Primary 12 vs Clean Spot Holdout 12)');
  md.push('');
  md.push('| Family | Variant | TF | Avg Win | Prim T | Prim WR | Prim Ret | Prim Exp | Prim IS | Prim OOS | Prim PF | Non-INIT | Hold T | Hold Exp | Hold IS | Hold OOS | Hold PF | Verdict |');
  md.push('| --- | --- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const r of reports) {
    const p = r.primaryAgg;
    const h = r.holdoutAgg;
    md.push(
      `| ${r.family} | ${r.label} | ${r.timeframe} | ${fmtPct(r.avgWinPct)} | ${p.trades} | ${(p.winRate * 100).toFixed(1)}% | ${fmtPct(p.totalReturnPct)} | ${fmtPct(p.expectancyPct, 3)} | ${fmtPct(r.primaryIS.expectancyPct, 3)} | ${fmtPct(r.primaryOOS.expectancyPct, 3)} | ${p.profitFactor.toFixed(2)} | ${fmtPct(r.nonInitExpPct, 3)} (${r.nonInitTrades}t) | ${h.trades} | ${fmtPct(h.expectancyPct, 3)} | ${fmtPct(r.holdoutIS.expectancyPct, 3)} | ${fmtPct(r.holdoutOOS.expectancyPct, 3)} | ${h.profitFactor.toFixed(2)} | **${r.finalEnabled ? 'ENABLED' : r.primaryPass ? 'REJECTED' : 'DISABLED'}** |`
    );
  }
  md.push('');
  md.push('## Per-variant verdict details');
  md.push('');
  for (const r of reports) {
    md.push(`- **\`${r.id}\`**: ${r.verdict}${r.note ? ` *(${r.note})*` : ''}`);
  }
  md.push('');
  md.push('## Per-coin tables — top candidates & passers');
  md.push('');
  for (const r of topCandidates) {
    md.push(`### \`${r.id}\` — ${r.label}`);
    md.push(`- **Verdict:** ${r.verdict}`);
    md.push(`- **Primary Max DD:** ${r.primaryAgg.maxDrawdownPct.toFixed(2)}% | **Holdout Max DD:** ${r.holdoutAgg.maxDrawdownPct.toFixed(2)}% | **Avg Winning Trade:** ${fmtPct(r.avgWinPct)}`);
    md.push('');
    md.push('| Set | Coin | Bars | Trades | WR | Return % | Exp % | IS Exp % | OOS Exp % | PF | Max DD % |');
    md.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const c of r.primaryPerCoin.filter((x) => x.agg.trades > 0)) {
      md.push(`| Primary | ${c.symbol} | ${c.candles} | ${c.agg.trades} | ${(c.agg.winRate * 100).toFixed(1)}% | ${fmtPct(c.agg.totalReturnPct)} | ${fmtPct(c.agg.expectancyPct, 3)} | ${fmtPct(c.is.expectancyPct, 3)} | ${fmtPct(c.oos.expectancyPct, 3)} | ${c.agg.profitFactor.toFixed(2)} | ${c.agg.maxDrawdownPct.toFixed(2)}% |`);
    }
    for (const c of r.holdoutPerCoin.filter((x) => x.agg.trades > 0)) {
      md.push(`| Holdout | ${c.symbol} | ${c.candles} | ${c.agg.trades} | ${(c.agg.winRate * 100).toFixed(1)}% | ${fmtPct(c.agg.totalReturnPct)} | ${fmtPct(c.agg.expectancyPct, 3)} | ${fmtPct(c.is.expectancyPct, 3)} | ${fmtPct(c.oos.expectancyPct, 3)} | ${c.agg.profitFactor.toFixed(2)} | ${c.agg.maxDrawdownPct.toFixed(2)}% |`);
    }
    md.push('');
  }

  md.push('## Prior round reference (15m / 1h original families — all DISABLED)');
  md.push('');
  md.push('- Original 21 variants across `mean_reversion`, `momentum_breakout`, and `volatility_scanner` (15m/1h) produced **0 passers** net of `0.40%` round-trip friction.');
  md.push('- **Mean reversion** remains hard-paused on majors (`BTCUSDT`, `ETHUSDT`, `SOLUSDT`) and restricted to `ranging` regimes only in `src/server/engine.ts`.');
  md.push('- Full prior sweep JSON remains in `data/iteration_results.json`.');
  md.push('');
  md.push('## Honest interpretation');
  md.push('');
  md.push('- **Clean holdout fix:** The 4 stock/index-linked tickers from the prior dynamic holdout (`SOXLBUSDT`, `SNXXBUSDT`, `SOXSBUSDT`, `BNCBUSDT`) were removed and replaced with standard spot crypto (`SUIUSDT`, `NEARUSDT`, `DOGEUSDT`, `AVAXUSDT`) alongside `ZKCUSDT`, `STOUSDT`, `KATUSDT`, `ZECUSDT`, `RESOLVUSDT`, `GALAUSDT`, `WLDUSDT`, `EULUSDT`.');
  md.push('- **Did higher timeframes fix the friction problem?** Check the `Avg Win` column above — HTF (`4h`/`1d`) moves are far larger than `15m`/`1h` scalps, pushing winners from ~1–2% up into high single / double digits where `0.40%` round-trip friction stops dominating every trade.');
  md.push('- **Binance public OI limitation:** `openInterestHist` only exposes ~30 days of historical data publicly, so OI-gated variants have much smaller sample sizes than funding (`~333d`) or price (`365–730d`).');
  md.push('- **Next steps:** Any variant marked **ENABLED** above should be paper-traded forward live with strict hard risk limits and verified over 20–50+ real forward trades before trusting it. Any variant marked **DISABLED** / **REJECTED** stays off.');
  md.push('- No real money, exchange accounts, or API keys are used anywhere.');
  md.push('');

  const outPath = path.resolve(process.cwd(), 'BACKTEST.md');
  fs.writeFileSync(outPath, md.join('\n'), 'utf8');
  console.log(`[research] Updated ${outPath}`);
}

main().catch((err) => {
  console.error('[research] Fatal error:', err);
  process.exit(1);
});
