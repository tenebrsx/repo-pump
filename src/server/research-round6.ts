import fs from 'fs';
import path from 'path';
import type { BacktestMetrics, Candle } from '../shared/types';
import { DEFAULT_KRUTONS_WEIGHTS } from '../shared/types';
import { computeMetrics } from './backtester';
import { atrLast, computeIndicators, ema, smaLast, stdDevLast } from './indicators';
import { scoreKrutons } from './krutons';

const FEE_RATE = 0.001; // 0.1% per side (LOCKED)
const SLIP_RATE = 0.001; // 10 bps per side (LOCKED)
const START_EQUITY = 10_000;
const MAX_RISK_PCT = 0.02;
const MAX_ALLOC_PCT = 0.25;

const PRIMARY_COINS = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'PNUTUSDT', 'MIRAUSDT', 'BMTUSDT',
  'HOMEUSDT', 'BANKUSDT', 'INITUSDT', 'LAYERUSDT', 'GTCUSDT', 'MEMEUSDT'
];
const OLD_HOLDOUT_COINS = [
  'ZKCUSDT', 'STOUSDT', 'KATUSDT', 'ZECUSDT', 'RESOLVUSDT', 'GALAUSDT',
  'WLDUSDT', 'EULUSDT', 'SUIUSDT', 'NEARUSDT', 'DOGEUSDT', 'AVAXUSDT'
];
const FRESH_COINS = [
  'ADAUSDT', 'LINKUSDT', 'ATOMUSDT', 'DOTUSDT', 'LTCUSDT', 'BCHUSDT',
  'XRPUSDT', 'UNIUSDT', 'AAVEUSDT', 'OPUSDT', 'FETUSDT', 'INJUSDT'
];
const FRESH_END_MS = Date.parse('2024-12-20T00:00:00Z');

interface FundingPoint { timeSec: number; rate: number; }
interface CoinBundle { symbol: string; d1: Candle[]; h4: Candle[]; funding: FundingPoint[]; }

interface TradeRec {
  symbol: string;
  entryTime: number;
  exitTime: number;
  netPnlUsd: number;
  netPnlPct: number;
  feesUsd: number;
  slippageUsd: number;
  holdingHours: number;
  isInSample: boolean;
  krutons1h?: number | null;
}

interface FoldStat { fold: number; trades: number; expPct: number; pf: number; positive: boolean; }

interface R6Report {
  id: string;
  family: string;
  label: string;
  pAgg: BacktestMetrics;
  pIS: BacktestMetrics;
  pOOS: BacktestMetrics;
  niTrades: number;
  niExpPct: number;
  oldHAgg: BacktestMetrics;
  oldHIS: BacktestMetrics;
  oldHOOS: BacktestMetrics;
  freshHAgg: BacktestMetrics;
  freshHIS: BacktestMetrics;
  freshHOOS: BacktestMetrics;
  folds: FoldStat[];
  foldsPassed: number;
  primaryPass: boolean;
  oldHoldoutPass: boolean;
  freshHoldoutPass: boolean;
  finalEnabled: boolean;
  verdict: string;
}

async function fetchKlines(symbol: string, interval: '1h' | '4h' | '1d', maxBars: number, endTimeMs?: number): Promise<Candle[]> {
  const out: Candle[] = [];
  let endTime = endTimeMs, rem = maxBars, g = 0;
  while (rem > 0 && g < 4) {
    g++;
    const lim = Math.min(1000, rem);
    const url = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${lim}${endTime ? `&endTime=${endTime}` : ''}`;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(12_000) });
      if (!r.ok) break;
      const rows = (await r.json()) as Array<Array<string | number>>;
      if (!Array.isArray(rows) || rows.length === 0) break;
      out.unshift(...rows.map((x) => ({
        time: Math.floor(Number(x[0]) / 1000),
        open: Number(x[1]), high: Number(x[2]), low: Number(x[3]), close: Number(x[4]),
        volume: Number(x[5]), quoteVolume: Number(x[7]), closed: true
      })));
      rem -= rows.length;
      endTime = Number(rows[0][0]) - 1;
      if (rows.length < lim) break;
    } catch { break; }
  }
  const m = new Map<number, Candle>();
  for (const c of out) if (Number.isFinite(c.time) && c.close > 0) m.set(c.time, c);
  return Array.from(m.values()).sort((a, b) => a.time - b.time);
}

async function fetchFunding(symbol: string, endTimeMs?: number): Promise<FundingPoint[]> {
  try {
    const out: FundingPoint[] = [];
    let endTime = endTimeMs;
    for (let p = 0; p < 2; p++) {
      const url = `https://fapi.binance.com/fapi/v1/fundingRate?symbol=${symbol}&limit=1000${endTime ? `&endTime=${endTime}` : ''}`;
      const r = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!r.ok) break;
      const rows = (await r.json()) as Array<{ fundingTime: number; fundingRate: string }>;
      if (!Array.isArray(rows) || rows.length === 0) break;
      out.unshift(...rows.map((x) => ({ timeSec: Math.floor(Number(x.fundingTime) / 1000), rate: Number(x.fundingRate) })).filter((x) => Number.isFinite(x.timeSec) && Number.isFinite(x.rate)));
      endTime = Number(rows[0].fundingTime) - 1;
      if (rows.length < 1000) break;
    }
    const m = new Map<number, FundingPoint>();
    for (const pt of out) m.set(pt.timeSec, pt);
    return Array.from(m.values()).sort((a, b) => a.timeSec - b.timeSec);
  } catch { return []; }
}

async function checkOiRetention(): Promise<string> {
  const sample: string[] = [];
  for (const sym of ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']) {
    try {
      const r = await fetch(`https://fapi.binance.com/futures/data/openInterestHist?symbol=${sym}&period=1d&limit=500`, { signal: AbortSignal.timeout(8_000) });
      if (!r.ok) {
        sample.push(`${sym}: HTTP ${r.status}`);
        continue;
      }
      const rows = (await r.json()) as Array<{ timestamp: number }>;
      if (!Array.isArray(rows) || rows.length === 0) {
        sample.push(`${sym}: 0 rows`);
        continue;
      }
      const first = new Date(rows[0].timestamp).toISOString().slice(0, 10);
      const last = new Date(rows[rows.length - 1].timestamp).toISOString().slice(0, 10);
      sample.push(`${sym}: ${rows.length} daily rows (${first} → ${last})`);
    } catch (e) {
      sample.push(`${sym}: err ${(e as Error).message}`);
    }
  }
  return sample.join(' | ');
}

async function loadBundles(symbols: string[], endTimeMs?: number): Promise<CoinBundle[]> {
  const out: CoinBundle[] = [];
  for (const s of symbols) {
    const [d1, h4, funding] = await Promise.all([
      fetchKlines(s, '1d', 730, endTimeMs),
      fetchKlines(s, '4h', 2200, endTimeMs),
      fetchFunding(s, endTimeMs)
    ]);
    if (d1.length >= 120) out.push({ symbol: s, d1, h4, funding });
  }
  return out;
}

function isBbCompressed(closes: number[], i: number, pct: number, lb: number): boolean {
  if (i < 85) return false;
  const ws: number[] = [];
  for (let k = i - 65; k < i; k++) {
    const sl = closes.slice(k - 19, k + 1);
    const m = smaLast(sl, 20), s = stdDevLast(sl, 20, m);
    ws.push(m > 0 ? (4 * s) / m : 0);
  }
  const sorted = [...ws].sort((a, b) => a - b);
  const thr = sorted[Math.floor(sorted.length * pct)] ?? 0;
  return ws.slice(-lb).some((w) => w <= thr);
}

function rollingVwap(candles: Candle[], i: number, len: number): number {
  const start = Math.max(0, i - len + 1);
  let pv = 0, v = 0;
  for (let k = start; k <= i; k++) {
    const tp = (candles[k].high + candles[k].low + candles[k].close) / 3;
    pv += tp * candles[k].volume;
    v += candles[k].volume;
  }
  return v > 0 ? pv / v : candles[i].close;
}

/**
 * Strictly causal rolling volume profile over [i-len .. i-1] (excludes current bar i).
 * Splits range into 24 buckets, finds POC and expands to 70% Value Area (VAL..VAH).
 */
function computeVolumeProfile(candles: Candle[], i: number, len = 20): { poc: number; vah: number; val: number } | null {
  if (i < len) return null;
  let minP = Infinity, maxP = -Infinity;
  for (let k = i - len; k < i; k++) {
    if (candles[k].low < minP) minP = candles[k].low;
    if (candles[k].high > maxP) maxP = candles[k].high;
  }
  if (!Number.isFinite(minP) || !Number.isFinite(maxP) || maxP <= minP) return null;
  const N = 24;
  const step = (maxP - minP) / N;
  const bins = new Array<number>(N).fill(0);
  let totalVol = 0;
  for (let k = i - len; k < i; k++) {
    const tp = (candles[k].high + candles[k].low + candles[k].close) / 3;
    const idx = Math.min(N - 1, Math.max(0, Math.floor((tp - minP) / step)));
    bins[idx] += candles[k].volume;
    totalVol += candles[k].volume;
  }
  if (totalVol <= 0) return null;
  let pocIdx = 0;
  for (let b = 1; b < N; b++) if (bins[b] > bins[pocIdx]) pocIdx = b;
  let lo = pocIdx, hi = pocIdx, acc = bins[pocIdx];
  const target = totalVol * 0.7;
  while (acc < target && (lo > 0 || hi < N - 1)) {
    const nextLo = lo > 0 ? bins[lo - 1] : -1;
    const nextHi = hi < N - 1 ? bins[hi + 1] : -1;
    if (nextHi >= nextLo) { hi++; acc += bins[hi]; }
    else { lo--; acc += bins[lo]; }
  }
  return {
    poc: minP + (pocIdx + 0.5) * step,
    val: minP + lo * step,
    vah: minP + (hi + 1) * step
  };
}

function getTrailingAvgFunding(funding: FundingPoint[], endSec: number, lookbackSec: number): number | null {
  if (funding.length === 0) return null;
  let sum = 0, cnt = 0;
  for (let k = 0; k < funding.length; k++) {
    const t = funding[k].timeSec;
    if (t > endSec) break;
    if (t >= endSec - lookbackSec) { sum += funding[k].rate; cnt++; }
  }
  return cnt > 0 ? sum / cnt : null;
}

function has4hTrend(b: CoinBundle, d1TimeSec: number, requireEma200: boolean): boolean {
  const tEnd = d1TimeSec + 86_399;
  let hi = -1;
  for (let k = 0; k < b.h4.length; k++) if (b.h4[k].time <= tEnd) hi = k; else break;
  if (hi < (requireEma200 ? 205 : 55)) return false;
  const hc = b.h4.slice(0, hi + 1).map((x) => x.close);
  const e50 = ema(hc, 50);
  if (!requireEma200) return hc[hi] > e50[hi];
  const e200 = ema(hc, 200);
  return hc[hi] > e50[hi] && e50[hi] > e200[hi];
}

interface RuleSpec {
  tf: '1d' | '4h';
  warmup: number;
  trailAtrMult: number;
  shouldEnter: (b: CoinBundle, i: number, closes: number[], e50: number[], e200: number[]) => { enter: boolean; stopDist: number };
  shouldExit: (b: CoinBundle, i: number, closes: number[]) => boolean;
}

function runRule(bundles: CoinBundle[], rule: RuleSpec): TradeRec[] {
  const trades: TradeRec[] = [];
  for (const b of bundles) {
    const c = rule.tf === '1d' ? b.d1 : b.h4;
    if (c.length < rule.warmup + 25) continue;
    const cl = c.map((x) => x.close);
    const e50 = ema(cl, 50), e200 = ema(cl, 200);
    const splitIdx = rule.warmup + Math.floor((c.length - rule.warmup) * 0.65);

    let open: { entryTime: number; entryPrice: number; qty: number; notional: number; entryFee: number; entrySlip: number; stopPrice: number; high: number; isInSample: boolean } | null = null;
    for (let i = rule.warmup; i < c.length; i++) {
      const bar = c[i];
      if (open) {
        let rawExit: number | null = null;
        if (bar.low <= open.stopPrice) rawExit = open.stopPrice;
        else {
          if (bar.high > open.high) open.high = bar.high;
          if (rule.trailAtrMult > 0) {
            const a = atrLast(c.slice(Math.max(0, i - 20), i + 1), 14);
            const tr = open.high - a * rule.trailAtrMult;
            if (tr > open.stopPrice) open.stopPrice = tr;
          }
          if (rule.shouldExit(b, i, cl)) rawExit = bar.close;
        }
        if (rawExit !== null) {
          const fx = rawExit * (1 - SLIP_RATE);
          const ef = fx * open.qty * FEE_RATE;
          const net = (fx - open.entryPrice) * open.qty - open.entryFee - ef;
          trades.push({
            symbol: b.symbol, entryTime: open.entryTime, exitTime: bar.time,
            netPnlUsd: net, netPnlPct: (net / open.notional) * 100,
            feesUsd: open.entryFee + ef, slippageUsd: open.entrySlip + Math.abs(rawExit - fx) * open.qty,
            holdingHours: (bar.time - open.entryTime) / 3600, isInSample: open.isInSample
          });
          open = null;
        }
        continue;
      }
      const sig = rule.shouldEnter(b, i, cl, e50, e200);
      if (!sig.enter || !Number.isFinite(sig.stopDist) || sig.stopDist <= 0) continue;
      const notional = Math.min(((START_EQUITY * MAX_RISK_PCT) / sig.stopDist) * bar.close, START_EQUITY * MAX_ALLOC_PCT);
      if (notional < 25) continue;
      const fe = bar.close * (1 + SLIP_RATE);
      const qty = notional / fe;
      open = { entryTime: bar.time, entryPrice: fe, qty, notional, entryFee: notional * FEE_RATE, entrySlip: Math.abs(fe - bar.close) * qty, stopPrice: fe - sig.stopDist, high: bar.high, isInSample: i < splitIdx };
    }
  }
  return trades.sort((a, b) => a.exitTime - b.exitTime);
}

function toSim(arr: TradeRec[]) {
  return arr.map((t) => ({ entryTime: t.entryTime, exitTime: t.exitTime, netPnlUsd: t.netPnlUsd, netPnlPct: t.netPnlPct, feesUsd: t.feesUsd, slippageUsd: t.slippageUsd, holdingHours: t.holdingHours }));
}

function strictPass(agg: BacktestMetrics, is: BacktestMetrics, oos: BacktestMetrics): boolean {
  return agg.trades >= 5 && agg.expectancyPct > 0 && agg.profitFactor > 1 && is.trades > 0 && is.expectancyPct > 0 && oos.trades > 0 && oos.expectancyPct > 0;
}

function calcFolds(trades: TradeRec[]): FoldStat[] {
  if (trades.length < 3) return [];
  const sorted = [...trades].sort((a, b) => a.exitTime - b.exitTime);
  const minT = sorted[0].exitTime, maxT = sorted[sorted.length - 1].exitTime;
  const span = Math.max(1, maxT - minT);
  const out: FoldStat[] = [];
  for (let f = 0; f < 3; f++) {
    const s = minT + (span * f) / 3, e = minT + (span * (f + 1)) / 3;
    const sl = sorted.filter((t) => (f === 2 ? t.exitTime >= s && t.exitTime <= e : t.exitTime >= s && t.exitTime < e));
    const m = computeMetrics(toSim(sl), START_EQUITY);
    out.push({ fold: f + 1, trades: m.trades, expPct: m.expectancyPct, pf: m.profitFactor, positive: m.trades > 0 && m.expectancyPct > 0 });
  }
  return out;
}

function evalR6(id: string, family: string, label: string, pT: TradeRec[], ohT: TradeRec[], fhT: TradeRec[]): R6Report {
  const pAgg = computeMetrics(toSim(pT), START_EQUITY);
  const pIS = computeMetrics(toSim(pT.filter((t) => t.isInSample)), START_EQUITY);
  const pOOS = computeMetrics(toSim(pT.filter((t) => !t.isInSample)), START_EQUITY);
  const ni = computeMetrics(toSim(pT.filter((t) => t.symbol !== 'INITUSDT')), START_EQUITY);
  const oldHAgg = computeMetrics(toSim(ohT), START_EQUITY);
  const oldHIS = computeMetrics(toSim(ohT.filter((t) => t.isInSample)), START_EQUITY);
  const oldHOOS = computeMetrics(toSim(ohT.filter((t) => !t.isInSample)), START_EQUITY);
  const freshHAgg = computeMetrics(toSim(fhT), START_EQUITY);
  const freshHIS = computeMetrics(toSim(fhT.filter((t) => t.isInSample)), START_EQUITY);
  const freshHOOS = computeMetrics(toSim(fhT.filter((t) => !t.isInSample)), START_EQUITY);

  const primaryPass = strictPass(pAgg, pIS, pOOS) && ni.trades >= 5 && ni.expectancyPct > 0;
  const oldHoldoutPass = strictPass(oldHAgg, oldHIS, oldHOOS);
  const freshHoldoutPass = strictPass(freshHAgg, freshHIS, freshHOOS);
  const folds = calcFolds([...pT, ...ohT, ...fhT]);
  const foldsPassed = folds.filter((f) => f.positive).length;
  const finalEnabled = primaryPass && oldHoldoutPass && freshHoldoutPass;

  let verdict: string;
  if (finalEnabled) verdict = `PASS (ALL GATES + FRESH 2022-24, WF ${foldsPassed}/3)`;
  else if (primaryPass && oldHoldoutPass && !freshHoldoutPass) verdict = `FAIL Fresh 2022-24 (${freshHAgg.trades}t ${fmtPct(freshHAgg.expectancyPct)}, IS ${fmtPct(freshHIS.expectancyPct)}, OOS ${fmtPct(freshHOOS.expectancyPct)}, WF ${foldsPassed}/3)`;
  else if (primaryPass) verdict = `REJECTED holdout (Old ${oldHAgg.trades}t ${fmtPct(oldHAgg.expectancyPct)}, Fresh ${freshHAgg.trades}t ${fmtPct(freshHAgg.expectancyPct)}, WF ${foldsPassed}/3)`;
  else if (freshHoldoutPass) verdict = `NEAR (Fresh +${freshHAgg.expectancyPct.toFixed(2)}%, failed Prim ${pAgg.trades}t ${fmtPct(pAgg.expectancyPct)}, WF ${foldsPassed}/3)`;
  else verdict = `FAIL (P ${pAgg.trades}t ${fmtPct(pAgg.expectancyPct)} / Old ${oldHAgg.trades}t ${fmtPct(oldHAgg.expectancyPct)} / Fresh ${freshHAgg.trades}t ${fmtPct(freshHAgg.expectancyPct)})`;

  return {
    id, family, label, pAgg, pIS, pOOS, niTrades: ni.trades, niExpPct: ni.expectancyPct,
    oldHAgg, oldHIS, oldHOOS, freshHAgg, freshHIS, freshHOOS, folds, foldsPassed,
    primaryPass, oldHoldoutPass, freshHoldoutPass, finalEnabled, verdict
  };
}

function fmtPct(n: number, d = 2): string {
  return `${n >= 0 ? '+' : ''}${n.toFixed(d)}%`;
}

async function main(): Promise<void> {
  console.log('[round6] Checking Binance public OI history retention...');
  const oiRetention = await checkOiRetention();
  console.log('[round6] OI retention:', oiRetention);

  console.log('[round6] Loading 36 coin bundles (Primary 12, Old Holdout 12, Fresh 2022-24 Holdout 12)...');
  const [pB, ohB, fhB] = await Promise.all([
    loadBundles(PRIMARY_COINS),
    loadBundles(OLD_HOLDOUT_COINS),
    loadBundles(FRESH_COINS, FRESH_END_MS)
  ]);

  // Summarize funding rate coverage honestly across all 36 coins
  const allRates: number[] = [];
  let coinsWithPerp = 0;
  for (const b of [...pB, ...ohB, ...fhB]) {
    if (b.funding.length > 0) coinsWithPerp++;
    for (const pt of b.funding) allRates.push(pt.rate);
  }
  allRates.sort((a, b) => a - b);
  const pct = (p: number) => (allRates.length ? allRates[Math.min(allRates.length - 1, Math.floor(allRates.length * p))] : 0);
  const neg01 = allRates.filter((r) => r <= -0.0001).length;
  const neg02 = allRates.filter((r) => r <= -0.0002).length;
  const fundingStats = `Perp funding coverage: ${coinsWithPerp}/36 bundles, ${allRates.length} 8h obs | min=${(pct(0) * 100).toFixed(4)}%, p5=${(pct(0.05) * 100).toFixed(4)}%, med=${(pct(0.5) * 100).toFixed(4)}%, p95=${(pct(0.95) * 100).toFixed(4)}%, max=${(pct(1) * 100).toFixed(4)}% | <=-0.01%: ${neg01} (${((neg01 / Math.max(1, allRates.length)) * 100).toFixed(1)}%), <=-0.02%: ${neg02} (${((neg02 / Math.max(1, allRates.length)) * 100).toFixed(1)}%)`;
  console.log('[round6]', fundingStats);

  const reports: R6Report[] = [];
  const rawTradesById = new Map<string, { p: TradeRec[]; oh: TradeRec[]; fh: TradeRec[] }>();
  const runV = (id: string, family: string, label: string, spec: RuleSpec) => {
    const p = runRule(pB, spec), oh = runRule(ohB, spec), fh = runRule(fhB, spec);
    rawTradesById.set(id, { p, oh, fh });
    const rep = evalR6(id, family, label, p, oh, fh);
    reports.push(rep);
    console.log(`[${id}] ${rep.finalEnabled ? 'PASS' : 'FAIL'} | P ${rep.pAgg.trades}t ${fmtPct(rep.pAgg.expectancyPct)} (IS ${fmtPct(rep.pIS.expectancyPct)}/OOS ${fmtPct(rep.pOOS.expectancyPct)}) PF ${rep.pAgg.profitFactor.toFixed(2)} | OH ${rep.oldHAgg.trades}t ${fmtPct(rep.oldHAgg.expectancyPct)} PF ${rep.oldHAgg.profitFactor.toFixed(2)} | FH ${rep.freshHAgg.trades}t ${fmtPct(rep.freshHAgg.expectancyPct)} (IS ${fmtPct(rep.freshHIS.expectancyPct)}/OOS ${fmtPct(rep.freshHOOS.expectancyPct)}) PF ${rep.freshHAgg.profitFactor.toFixed(2)} | WF ${rep.foldsPassed}/3`);
  };

  // ========== FAMILY (a): Squeeze + Donchian Confluence (1d + 4h confirmation, 2.5x ATR trail) ==========
  const donHigh20 = (b: CoinBundle, i: number) => {
    let hh = -Infinity;
    for (let j = i - 20; j < i; j++) hh = Math.max(hh, b.d1[j].high);
    return hh;
  };
  const exitDonOrBbMid = (b: CoinBundle, i: number, cl: number[]) => {
    let ll = Infinity;
    for (let j = i - 10; j < i; j++) ll = Math.min(ll, b.d1[j].low);
    return cl[i] < ll || cl[i] < smaLast(cl.slice(i - 19, i + 1), 20);
  };

  runV('sq_don_r6_1d_20_10_4h_up', 'Squeeze + Donchian', '1d BB<=30th + upper BB & Donchian(20) break + 4h EMA50>EMA200, 2.5x ATR trail', {
    tf: '1d', warmup: 85, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl) => {
      const m = smaLast(cl.slice(i - 19, i + 1), 20), sd = stdDevLast(cl.slice(i - 19, i + 1), 20, m);
      if (!(cl[i] > m + 2 * sd && cl[i - 1] <= m + 2 * sd)) return { enter: false, stopDist: 0 };
      if (!isBbCompressed(cl, i, 0.30, 5)) return { enter: false, stopDist: 0 };
      if (cl[i] <= donHigh20(b, i)) return { enter: false, stopDist: 0 };
      if (!has4hTrend(b, b.d1[i].time, true)) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: exitDonOrBbMid
  });

  runV('sq_don_r6_1d_20_10_ema200_4h', 'Squeeze + Donchian', '1d BB<=30th + Donchian(20) break + 1d>EMA200 + 4h>EMA50, 2.5x ATR trail', {
    tf: '1d', warmup: 205, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl, _e50, e200) => {
      if (cl[i] <= e200[i] || !isBbCompressed(cl, i, 0.30, 5)) return { enter: false, stopDist: 0 };
      if (cl[i] <= donHigh20(b, i)) return { enter: false, stopDist: 0 };
      if (!has4hTrend(b, b.d1[i].time, false)) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i) => {
      let ll = Infinity;
      for (let j = i - 10; j < i; j++) ll = Math.min(ll, b.d1[j].low);
      return b.d1[i].close < ll;
    }
  });

  runV('sq_don_r6_1d_20_10_vol125', 'Squeeze + Donchian', '1d BB<=30th + upper BB & Donchian(20) break + 4h>EMA50 + rel vol>=1.25x, 2.5x ATR trail', {
    tf: '1d', warmup: 85, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl) => {
      const m = smaLast(cl.slice(i - 19, i + 1), 20), sd = stdDevLast(cl.slice(i - 19, i + 1), 20, m);
      if (!(cl[i] > m + 2 * sd && cl[i - 1] <= m + 2 * sd)) return { enter: false, stopDist: 0 };
      if (!isBbCompressed(cl, i, 0.30, 5) || cl[i] <= donHigh20(b, i)) return { enter: false, stopDist: 0 };
      const av = smaLast(b.d1.slice(i - 20, i).map((x) => x.volume), 20);
      if (av > 0 && b.d1[i].volume < av * 1.25) return { enter: false, stopDist: 0 };
      if (!has4hTrend(b, b.d1[i].time, false)) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: exitDonOrBbMid
  });

  runV('sq_don_r6_1d_20_10_bb35_e200', 'Squeeze + Donchian', '1d BB<=35th + Donchian(20) break + 1d>EMA200 + 4h>EMA50, 2.5x ATR trail', {
    tf: '1d', warmup: 205, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl, _e50, e200) => {
      if (cl[i] <= e200[i] || !isBbCompressed(cl, i, 0.35, 5)) return { enter: false, stopDist: 0 };
      if (cl[i] <= donHigh20(b, i)) return { enter: false, stopDist: 0 };
      if (!has4hTrend(b, b.d1[i].time, false)) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i) => {
      let ll = Infinity;
      for (let j = i - 10; j < i; j++) ll = Math.min(ll, b.d1[j].low);
      return b.d1[i].close < ll;
    }
  });

  // ========== FAMILY (b): Contrarian Negative Funding (standalone + squeeze filter) ==========
  runV('negfund_r6_1d_standalone_01', 'Negative Funding', '1d contrarian long when 24h avg funding <= -0.01%/8h + green close', {
    tf: '1d', warmup: 30, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl) => {
      const f = getTrailingAvgFunding(b.funding, b.d1[i].time + 86_399, 86_400);
      if (f === null || f > -0.0001 || cl[i] <= b.d1[i].open) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i, cl) => {
      const f = getTrailingAvgFunding(b.funding, b.d1[i].time + 86_399, 86_400);
      return (f !== null && f >= 0.00005) || cl[i] < smaLast(cl.slice(i - 19, i + 1), 20);
    }
  });

  runV('negfund_r6_1d_standalone_02', 'Negative Funding', '1d contrarian long when 24h avg funding <= -0.02%/8h + green close', {
    tf: '1d', warmup: 30, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl) => {
      const f = getTrailingAvgFunding(b.funding, b.d1[i].time + 86_399, 86_400);
      if (f === null || f > -0.0002 || cl[i] <= b.d1[i].open) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i, cl) => {
      const f = getTrailingAvgFunding(b.funding, b.d1[i].time + 86_399, 86_400);
      return (f !== null && f >= 0.00005) || cl[i] < smaLast(cl.slice(i - 19, i + 1), 20);
    }
  });

  runV('negfund_r6_1d_squeeze_not_crowded', 'Negative Funding', '1d squeeze breakout filtered to 3d avg funding <= +0.005%/8h', {
    tf: '1d', warmup: 85, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl) => {
      const m = smaLast(cl.slice(i - 19, i + 1), 20), sd = stdDevLast(cl.slice(i - 19, i + 1), 20, m);
      if (!(cl[i] > m + 2 * sd && cl[i - 1] <= m + 2 * sd) || !isBbCompressed(cl, i, 0.30, 5)) return { enter: false, stopDist: 0 };
      const f = getTrailingAvgFunding(b.funding, b.d1[i].time + 86_399, 3 * 86_400);
      if (f === null || f > 0.00005) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (_b, i, cl) => cl[i] < smaLast(cl.slice(i - 19, i + 1), 20)
  });

  runV('negfund_r6_1d_squeeze_neg_only', 'Negative Funding', '1d squeeze breakout ONLY when 24h avg funding < 0%/8h', {
    tf: '1d', warmup: 85, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl) => {
      const m = smaLast(cl.slice(i - 19, i + 1), 20), sd = stdDevLast(cl.slice(i - 19, i + 1), 20, m);
      if (!(cl[i] > m + 2 * sd && cl[i - 1] <= m + 2 * sd) || !isBbCompressed(cl, i, 0.30, 5)) return { enter: false, stopDist: 0 };
      const f = getTrailingAvgFunding(b.funding, b.d1[i].time + 86_399, 86_400);
      if (f === null || f >= 0) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (_b, i, cl) => cl[i] < smaLast(cl.slice(i - 19, i + 1), 20)
  });

  // ========== FAMILY (c): VWAP / Volume-Profile Entries ==========
  runV('vwap_r6_1d_reclaim_vol125', 'VWAP / Volume Profile', '1d 20d-VWAP reclaim + close>EMA50 + rel vol>=1.25x, 2.5x ATR trail', {
    tf: '1d', warmup: 60, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl, e50) => {
      const vw = rollingVwap(b.d1, i, 20), vwPrev = rollingVwap(b.d1, i - 1, 20);
      if (!(cl[i] > vw && cl[i - 1] <= vwPrev && cl[i] > e50[i])) return { enter: false, stopDist: 0 };
      const av = smaLast(b.d1.slice(i - 20, i).map((x) => x.volume), 20);
      if (av > 0 && b.d1[i].volume < av * 1.25) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i, cl) => cl[i] < rollingVwap(b.d1, i, 20)
  });

  runV('vwap_r6_1d_vah_break_vol125', 'VWAP / Volume Profile', '1d Volume-Profile VAH breakout (20d 70% VA) + rel vol>=1.25x, exit < POC', {
    tf: '1d', warmup: 30, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl) => {
      const vp = computeVolumeProfile(b.d1, i, 20), vpPrev = computeVolumeProfile(b.d1, i - 1, 20);
      if (!vp || !vpPrev) return { enter: false, stopDist: 0 };
      if (!(cl[i] > vp.vah && cl[i - 1] <= vpPrev.vah)) return { enter: false, stopDist: 0 };
      const av = smaLast(b.d1.slice(i - 20, i).map((x) => x.volume), 20);
      if (av > 0 && b.d1[i].volume < av * 1.25) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i, cl) => {
      const vp = computeVolumeProfile(b.d1, i, 20);
      return vp ? cl[i] < vp.poc : false;
    }
  });

  runV('vwap_r6_1d_vah_break_ema200', 'VWAP / Volume Profile', '1d Volume-Profile VAH breakout + close>EMA200 + rel vol>=1.15x, exit < POC', {
    tf: '1d', warmup: 205, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl, _e50, e200) => {
      if (cl[i] <= e200[i]) return { enter: false, stopDist: 0 };
      const vp = computeVolumeProfile(b.d1, i, 20), vpPrev = computeVolumeProfile(b.d1, i - 1, 20);
      if (!vp || !vpPrev || !(cl[i] > vp.vah && cl[i - 1] <= vpPrev.vah)) return { enter: false, stopDist: 0 };
      const av = smaLast(b.d1.slice(i - 20, i).map((x) => x.volume), 20);
      if (av > 0 && b.d1[i].volume < av * 1.15) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i, cl) => {
      const vp = computeVolumeProfile(b.d1, i, 20);
      return vp ? cl[i] < vp.poc : false;
    }
  });

  runV('vwap_r6_4h_reclaim_vol150', 'VWAP / Volume Profile', '4h 30-bar VWAP reclaim + close>EMA200 + rel vol>=1.50x, 2.5x ATR trail', {
    tf: '4h', warmup: 205, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl, _e50, e200) => {
      if (cl[i] <= e200[i]) return { enter: false, stopDist: 0 };
      const vw = rollingVwap(b.h4, i, 30), vwPrev = rollingVwap(b.h4, i - 1, 30);
      if (!(cl[i] > vw && cl[i - 1] <= vwPrev)) return { enter: false, stopDist: 0 };
      const av = smaLast(b.h4.slice(i - 20, i).map((x) => x.volume), 20);
      if (av > 0 && b.h4[i].volume < av * 1.50) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.h4.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i, cl) => cl[i] < rollingVwap(b.h4, i, 30)
  });

  runV('vwap_r6_1d_val_bounce_ema200', 'VWAP / Volume Profile', '1d Value-Area Low reclaim (>EMA200) + rel vol>=1.25x, exit > VAH or trail', {
    tf: '1d', warmup: 205, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl, _e50, e200) => {
      if (cl[i] <= e200[i]) return { enter: false, stopDist: 0 };
      const vp = computeVolumeProfile(b.d1, i, 20), vpPrev = computeVolumeProfile(b.d1, i - 1, 20);
      if (!vp || !vpPrev) return { enter: false, stopDist: 0 };
      if (!(cl[i] > vp.val && cl[i - 1] <= vpPrev.val)) return { enter: false, stopDist: 0 };
      const av = smaLast(b.d1.slice(i - 20, i).map((x) => x.volume), 20);
      if (av > 0 && b.d1[i].volume < av * 1.25) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i, cl) => {
      const vp = computeVolumeProfile(b.d1, i, 20);
      return vp ? cl[i] >= vp.vah : false;
    }
  });

  // For any passer, also verify at live Krutons >= 50 using exact causal 1h bars!
  const passers = reports.filter((r) => r.finalEnabled);
  const passerK50: Record<string, { passAt50: boolean; reason: string; pAgg: BacktestMetrics; pIS: BacktestMetrics; pOOS: BacktestMetrics; oldHAgg: BacktestMetrics; freshHAgg: BacktestMetrics; freshHIS: BacktestMetrics; freshHOOS: BacktestMetrics }> = {};
  if (passers.length > 0) {
    console.log(`[round6] Re-verifying ${passers.length} passer(s) at live Krutons >= 50 on exact causal 1h bars...`);
    for (const rep of passers) {
      const g = rawTradesById.get(rep.id)!;
      const uniq = new Map<string, { symbol: string; entryTime: number; d1: Candle[] }>();
      for (const [grp, bundles] of [[g.p, pB], [g.oh, ohB], [g.fh, fhB]] as const) {
        for (const t of grp) {
          const key = `${t.symbol}:${t.entryTime}`;
          if (!uniq.has(key)) {
            const b = bundles.find((x) => x.symbol === t.symbol);
            if (b) uniq.set(key, { symbol: t.symbol, entryTime: t.entryTime, d1: b.d1 });
          }
        }
      }
      const sm = new Map<string, number>();
      const arr = Array.from(uniq.entries());
      for (let i = 0; i < arr.length; i += 10) {
        await Promise.all(arr.slice(i, i + 10).map(async ([key, e]) => {
          const h1 = await fetchKlines(e.symbol, '1h', 260, (e.entryTime + 86_399) * 1000);
          if (h1.length < 40) return;
          const dIdx = e.d1.findIndex((x) => x.time === e.entryTime);
          const cur = dIdx >= 0 ? e.d1[dIdx] : null, prev = dIdx >= 1 ? e.d1[dIdx - 1] : null;
          const qv = cur?.quoteVolume ?? h1.slice(-24).reduce((s, c) => s + (c.quoteVolume ?? c.volume * c.close), 0);
          const chg = cur && prev && prev.close > 0 ? ((cur.close - prev.close) / prev.close) * 100 : 0;
          const ind = computeIndicators(h1, { quoteVolume24h: qv, priceChange24h: chg, spreadBps: 8 });
          if (!ind) return;
          sm.set(key, scoreKrutons(ind, DEFAULT_KRUTONS_WEIGHTS, 'momentum_breakout').total);
        }));
      }
      const f50 = (xs: TradeRec[]) => xs.filter((t) => { const s = sm.get(`${t.symbol}:${t.entryTime}`); return typeof s === 'number' && s >= 50; });
      const p50 = f50(g.p), oh50 = f50(g.oh), fh50 = f50(g.fh);
      const pAgg = computeMetrics(toSim(p50), START_EQUITY);
      const pIS = computeMetrics(toSim(p50.filter((t) => t.isInSample)), START_EQUITY);
      const pOOS = computeMetrics(toSim(p50.filter((t) => !t.isInSample)), START_EQUITY);
      const ni = computeMetrics(toSim(p50.filter((t) => t.symbol !== 'INITUSDT')), START_EQUITY);
      const oldHAgg = computeMetrics(toSim(oh50), START_EQUITY);
      const oldHIS = computeMetrics(toSim(oh50.filter((t) => t.isInSample)), START_EQUITY);
      const oldHOOS = computeMetrics(toSim(oh50.filter((t) => !t.isInSample)), START_EQUITY);
      const freshHAgg = computeMetrics(toSim(fh50), START_EQUITY);
      const freshHIS = computeMetrics(toSim(fh50.filter((t) => t.isInSample)), START_EQUITY);
      const freshHOOS = computeMetrics(toSim(fh50.filter((t) => !t.isInSample)), START_EQUITY);
      const ok = strictPass(pAgg, pIS, pOOS) && ni.trades >= 5 && ni.expectancyPct > 0 && strictPass(oldHAgg, oldHIS, oldHOOS) && strictPass(freshHAgg, freshHIS, freshHOOS);
      const reason = ok ? 'PASS ALL GATES AT K>=50' : `FAIL at K>=50 (P ${pAgg.trades}t ${fmtPct(pAgg.expectancyPct)} / OH ${oldHAgg.trades}t ${fmtPct(oldHAgg.expectancyPct)} / FH ${freshHAgg.trades}t ${fmtPct(freshHAgg.expectancyPct)})`;
      passerK50[rep.id] = { passAt50: ok, reason, pAgg, pIS, pOOS, oldHAgg, freshHAgg, freshHIS, freshHOOS };
      console.log(`[round6-k50] ${rep.id}: ${reason}`);
    }
  }

  const outPath = path.resolve(process.cwd(), 'data/round6_results.json');
  fs.writeFileSync(outPath, JSON.stringify({
    runAt: new Date().toISOString(),
    oiRetention,
    fundingStats,
    reports,
    passerK50
  }, null, 2));
  console.log(`[round6] Saved to ${outPath}`);
}

main().catch((e) => { console.error('[round6] Fatal:', e); process.exit(1); });
