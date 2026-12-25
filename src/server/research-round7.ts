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

interface CoinBundle { symbol: string; d1: Candle[]; }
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
}
interface FoldStat { fold: number; trades: number; expPct: number; pf: number; positive: boolean; }

interface R7Report {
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

async function fetchKlines(symbol: string, interval: '1h' | '1d', maxBars: number, endTimeMs?: number): Promise<Candle[]> {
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

async function loadBundles(symbols: string[], endTimeMs?: number): Promise<CoinBundle[]> {
  const out: CoinBundle[] = [];
  for (const s of symbols) {
    const d1 = await fetchKlines(s, '1d', 730, endTimeMs);
    if (d1.length >= 120) out.push({ symbol: s, d1 });
  }
  return out;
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
  return { poc: minP + (pocIdx + 0.5) * step, val: minP + lo * step, vah: minP + (hi + 1) * step };
}

function relBtcZScore(b: CoinBundle, i: number, cl: number[], btcMap: Map<number, number>, len: number): { z: number; ratio: number; mean: number } | null {
  if (b.symbol === 'BTCUSDT' || i < len) return null;
  const ratios: number[] = [];
  for (let k = i - len; k <= i; k++) {
    const bp = btcMap.get(b.d1[k].time);
    if (bp && bp > 0) ratios.push(cl[k] / bp);
  }
  if (ratios.length < len) return null;
  const m = smaLast(ratios, len);
  const sd = stdDevLast(ratios, len, m);
  if (sd <= 0) return null;
  const last = ratios[ratios.length - 1];
  return { z: (last - m) / sd, ratio: last, mean: m };
}

interface BtcContext {
  priceMap: Map<number, number>;
  aboveEma50: Map<number, boolean>;
}

function buildBtcContext(btc1d: Candle[]): BtcContext {
  const priceMap = new Map<number, number>();
  const aboveEma50 = new Map<number, boolean>();
  const cl = btc1d.map((c) => c.close);
  const e50 = ema(cl, 50);
  btc1d.forEach((c, i) => {
    priceMap.set(c.time, c.close);
    if (i >= 50) aboveEma50.set(c.time, cl[i] > e50[i]);
  });
  return { priceMap, aboveEma50 };
}

interface RuleSpec {
  warmup: number;
  trailAtrMult: number;
  shouldEnter: (b: CoinBundle, i: number, cl: number[], e20: number[], e50: number[], e200: number[], btc: BtcContext) => { enter: boolean; stopDist: number };
  shouldExit: (b: CoinBundle, i: number, cl: number[], e20: number[], btc: BtcContext) => boolean;
}

function runRule(bundles: CoinBundle[], btc: BtcContext, rule: RuleSpec): TradeRec[] {
  const trades: TradeRec[] = [];
  for (const b of bundles) {
    const c = b.d1;
    if (c.length < rule.warmup + 25) continue;
    const cl = c.map((x) => x.close);
    const e20 = ema(cl, 20), e50 = ema(cl, 50), e200 = ema(cl, 200);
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
          if (rule.shouldExit(b, i, cl, e20, btc)) rawExit = bar.close;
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
      const sig = rule.shouldEnter(b, i, cl, e20, e50, e200, btc);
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

function fmtPct(n: number, d = 2): string {
  return `${n >= 0 ? '+' : ''}${n.toFixed(d)}%`;
}

function evalR7(id: string, family: string, label: string, pT: TradeRec[], ohT: TradeRec[], fhT: TradeRec[]): R7Report {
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
  else if (oldHoldoutPass && freshHoldoutPass && !primaryPass) verdict = `NEAR (passed Old+Fresh, failed Prim ${pAgg.trades}t ${fmtPct(pAgg.expectancyPct)} / OOS ${fmtPct(pOOS.expectancyPct)}, WF ${foldsPassed}/3)`;
  else if (primaryPass && !freshHoldoutPass) verdict = `FAIL Fresh (${freshHAgg.trades}t ${fmtPct(freshHAgg.expectancyPct)}, WF ${foldsPassed}/3)`;
  else verdict = `FAIL (P ${pAgg.trades}t ${fmtPct(pAgg.expectancyPct)} / Old ${oldHAgg.trades}t ${fmtPct(oldHAgg.expectancyPct)} / Fresh ${freshHAgg.trades}t ${fmtPct(freshHAgg.expectancyPct)}, WF ${foldsPassed}/3)`;

  return {
    id, family, label, pAgg, pIS, pOOS, niTrades: ni.trades, niExpPct: ni.expectancyPct,
    oldHAgg, oldHIS, oldHOOS, freshHAgg, freshHIS, freshHOOS, folds, foldsPassed,
    primaryPass, oldHoldoutPass, freshHoldoutPass, finalEnabled, verdict
  };
}

async function main(): Promise<void> {
  console.log('[round7] Loading 36 coin bundles + BTC contexts...');
  const [pB, ohB, fhB, recentBtc1d, freshBtc1d] = await Promise.all([
    loadBundles(PRIMARY_COINS),
    loadBundles(OLD_HOLDOUT_COINS),
    loadBundles(FRESH_COINS, FRESH_END_MS),
    fetchKlines('BTCUSDT', '1d', 730),
    fetchKlines('BTCUSDT', '1d', 730, FRESH_END_MS)
  ]);
  const recentBtc = buildBtcContext(recentBtc1d);
  const freshBtc = buildBtcContext(freshBtc1d);

  const reports: R7Report[] = [];
  const rawTradesById = new Map<string, { p: TradeRec[]; oh: TradeRec[]; fh: TradeRec[] }>();
  const runV = (id: string, family: string, label: string, spec: RuleSpec) => {
    const p = runRule(pB, recentBtc, spec);
    const oh = runRule(ohB, recentBtc, spec);
    const fh = runRule(fhB, freshBtc, spec);
    rawTradesById.set(id, { p, oh, fh });
    const rep = evalR7(id, family, label, p, oh, fh);
    reports.push(rep);
    console.log(`[${id}] ${rep.finalEnabled ? 'PASS' : 'FAIL'} | P ${rep.pAgg.trades}t ${fmtPct(rep.pAgg.expectancyPct)} (IS ${fmtPct(rep.pIS.expectancyPct)}/OOS ${fmtPct(rep.pOOS.expectancyPct)}) PF ${rep.pAgg.profitFactor.toFixed(2)} | OH ${rep.oldHAgg.trades}t ${fmtPct(rep.oldHAgg.expectancyPct)} PF ${rep.oldHAgg.profitFactor.toFixed(2)} | FH ${rep.freshHAgg.trades}t ${fmtPct(rep.freshHAgg.expectancyPct)} (IS ${fmtPct(rep.freshHIS.expectancyPct)}/OOS ${fmtPct(rep.freshHOOS.expectancyPct)}) PF ${rep.freshHAgg.profitFactor.toFixed(2)} | WF ${rep.foldsPassed}/3`);
  };

  // ========== FAMILY (a): VWAP / Volume Profile Fixes (8 targeted variants) ==========
  runV('vwap_r7_reclaim_vol150', 'VWAP / Volume Profile', '1d 20d-VWAP reclaim + close>EMA50 + rel vol>=1.50x, 2.5x ATR trail', {
    warmup: 60, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl, _e20, e50) => {
      const vw = rollingVwap(b.d1, i, 20), vwPrev = rollingVwap(b.d1, i - 1, 20);
      if (!(cl[i] > vw && cl[i - 1] <= vwPrev && cl[i] > e50[i])) return { enter: false, stopDist: 0 };
      const av = smaLast(b.d1.slice(i - 20, i).map((x) => x.volume), 20);
      if (av > 0 && b.d1[i].volume < av * 1.50) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i, cl) => cl[i] < rollingVwap(b.d1, i, 20)
  });

  runV('vwap_r7_reclaim_2bar_confirm', 'VWAP / Volume Profile', '1d 20d-VWAP 2-bar hold reclaim + close>EMA50 + rel vol>=1.25x, 2.5x ATR trail', {
    warmup: 60, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl, _e20, e50) => {
      const vw0 = rollingVwap(b.d1, i, 20), vw1 = rollingVwap(b.d1, i - 1, 20), vw2 = rollingVwap(b.d1, i - 2, 20);
      if (!(cl[i] > vw0 && cl[i - 1] > vw1 && cl[i - 2] <= vw2 && cl[i] > e50[i])) return { enter: false, stopDist: 0 };
      const av = smaLast(b.d1.slice(i - 20, i).map((x) => x.volume), 20);
      const maxVol = Math.max(b.d1[i].volume, b.d1[i - 1].volume);
      if (av > 0 && maxVol < av * 1.25) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i, cl) => cl[i] < rollingVwap(b.d1, i, 20)
  });

  runV('vwap_r7_reclaim_ema200_vol125', 'VWAP / Volume Profile', '1d 20d-VWAP reclaim + close>EMA200 + rel vol>=1.25x, 2.5x ATR trail', {
    warmup: 205, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl, _e20, _e50, e200) => {
      const vw = rollingVwap(b.d1, i, 20), vwPrev = rollingVwap(b.d1, i - 1, 20);
      if (!(cl[i] > vw && cl[i - 1] <= vwPrev && cl[i] > e200[i])) return { enter: false, stopDist: 0 };
      const av = smaLast(b.d1.slice(i - 20, i).map((x) => x.volume), 20);
      if (av > 0 && b.d1[i].volume < av * 1.25) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i, cl) => cl[i] < rollingVwap(b.d1, i, 20)
  });

  runV('vwap_r7_reclaim_30d_vol125', 'VWAP / Volume Profile', '1d 30d-VWAP reclaim + close>EMA50 + rel vol>=1.25x, 2.5x ATR trail', {
    warmup: 60, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl, _e20, e50) => {
      const vw = rollingVwap(b.d1, i, 30), vwPrev = rollingVwap(b.d1, i - 1, 30);
      if (!(cl[i] > vw && cl[i - 1] <= vwPrev && cl[i] > e50[i])) return { enter: false, stopDist: 0 };
      const av = smaLast(b.d1.slice(i - 20, i).map((x) => x.volume), 20);
      if (av > 0 && b.d1[i].volume < av * 1.25) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i, cl) => cl[i] < rollingVwap(b.d1, i, 30)
  });

  runV('vwap_r7_reclaim_trail30_e20exit', 'VWAP / Volume Profile', '1d 20d-VWAP reclaim + close>EMA50 + vol>=1.25x, 3.0x ATR trail & EMA20 exit', {
    warmup: 60, trailAtrMult: 3.0,
    shouldEnter: (b, i, cl, _e20, e50) => {
      const vw = rollingVwap(b.d1, i, 20), vwPrev = rollingVwap(b.d1, i - 1, 20);
      if (!(cl[i] > vw && cl[i - 1] <= vwPrev && cl[i] > e50[i])) return { enter: false, stopDist: 0 };
      const av = smaLast(b.d1.slice(i - 20, i).map((x) => x.volume), 20);
      if (av > 0 && b.d1[i].volume < av * 1.25) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (_b, i, cl, e20) => cl[i] < e20[i]
  });

  runV('vwap_r7_vah_30d_vol150_e200', 'VWAP / Volume Profile', '1d 30d Volume-Profile VAH breakout + close>EMA200 + vol>=1.50x, exit < POC', {
    warmup: 205, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl, _e20, _e50, e200) => {
      if (cl[i] <= e200[i]) return { enter: false, stopDist: 0 };
      const vp = computeVolumeProfile(b.d1, i, 30), vpPrev = computeVolumeProfile(b.d1, i - 1, 30);
      if (!vp || !vpPrev || !(cl[i] > vp.vah && cl[i - 1] <= vpPrev.vah)) return { enter: false, stopDist: 0 };
      const av = smaLast(b.d1.slice(i - 20, i).map((x) => x.volume), 20);
      if (av > 0 && b.d1[i].volume < av * 1.50) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i, cl) => {
      const vp = computeVolumeProfile(b.d1, i, 30);
      return vp ? cl[i] < vp.poc : false;
    }
  });

  runV('vwap_r7_vah_2bar_e200', 'VWAP / Volume Profile', '1d 20d VAH 2-bar hold breakout + close>EMA200 + vol>=1.15x, exit < POC', {
    warmup: 205, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl, _e20, _e50, e200) => {
      if (cl[i] <= e200[i]) return { enter: false, stopDist: 0 };
      const vp0 = computeVolumeProfile(b.d1, i, 20), vp1 = computeVolumeProfile(b.d1, i - 1, 20), vp2 = computeVolumeProfile(b.d1, i - 2, 20);
      if (!vp0 || !vp1 || !vp2) return { enter: false, stopDist: 0 };
      if (!(cl[i] > vp0.vah && cl[i - 1] > vp1.vah && cl[i - 2] <= vp2.vah)) return { enter: false, stopDist: 0 };
      const av = smaLast(b.d1.slice(i - 20, i).map((x) => x.volume), 20);
      if (av > 0 && Math.max(b.d1[i].volume, b.d1[i - 1].volume) < av * 1.15) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i, cl) => {
      const vp = computeVolumeProfile(b.d1, i, 20);
      return vp ? cl[i] < vp.poc : false;
    }
  });

  runV('vwap_r7_vah_e200_trail30_low10', 'VWAP / Volume Profile', '1d 20d VAH breakout + close>EMA200 + vol>=1.25x, 3.0x ATR trail & 10d low exit', {
    warmup: 205, trailAtrMult: 3.0,
    shouldEnter: (b, i, cl, _e20, _e50, e200) => {
      if (cl[i] <= e200[i]) return { enter: false, stopDist: 0 };
      const vp = computeVolumeProfile(b.d1, i, 20), vpPrev = computeVolumeProfile(b.d1, i - 1, 20);
      if (!vp || !vpPrev || !(cl[i] > vp.vah && cl[i - 1] <= vpPrev.vah)) return { enter: false, stopDist: 0 };
      const av = smaLast(b.d1.slice(i - 20, i).map((x) => x.volume), 20);
      if (av > 0 && b.d1[i].volume < av * 1.25) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i) => {
      let ll = Infinity;
      for (let j = i - 10; j < i; j++) ll = Math.min(ll, b.d1[j].low);
      return b.d1[i].close < ll;
    }
  });

  runV('vwap_r7_reclaim_trail30_btc_up', 'VWAP / Volume Profile', '1d 20d-VWAP reclaim + close>EMA50 + vol>=1.25x + BTC>EMA50, 3.0x ATR trail & EMA20 exit', {
    warmup: 60, trailAtrMult: 3.0,
    shouldEnter: (b, i, cl, _e20, e50, _e200, btc) => {
      if (!btc.aboveEma50.get(b.d1[i].time)) return { enter: false, stopDist: 0 };
      const vw = rollingVwap(b.d1, i, 20), vwPrev = rollingVwap(b.d1, i - 1, 20);
      if (!(cl[i] > vw && cl[i - 1] <= vwPrev && cl[i] > e50[i])) return { enter: false, stopDist: 0 };
      const av = smaLast(b.d1.slice(i - 20, i).map((x) => x.volume), 20);
      if (av > 0 && b.d1[i].volume < av * 1.25) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (_b, i, cl, e20) => cl[i] < e20[i]
  });

  runV('vwap_r7_vah_2bar_e200_trail30', 'VWAP / Volume Profile', '1d 20d VAH 2-bar hold + close>EMA200 + vol>=1.15x, 3.0x ATR trail & 10d low exit', {
    warmup: 205, trailAtrMult: 3.0,
    shouldEnter: (b, i, cl, _e20, _e50, e200) => {
      if (cl[i] <= e200[i]) return { enter: false, stopDist: 0 };
      const vp0 = computeVolumeProfile(b.d1, i, 20), vp1 = computeVolumeProfile(b.d1, i - 1, 20), vp2 = computeVolumeProfile(b.d1, i - 2, 20);
      if (!vp0 || !vp1 || !vp2) return { enter: false, stopDist: 0 };
      if (!(cl[i] > vp0.vah && cl[i - 1] > vp1.vah && cl[i - 2] <= vp2.vah)) return { enter: false, stopDist: 0 };
      const av = smaLast(b.d1.slice(i - 20, i).map((x) => x.volume), 20);
      if (av > 0 && Math.max(b.d1[i].volume, b.d1[i - 1].volume) < av * 1.15) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i) => {
      let ll = Infinity;
      for (let j = i - 10; j < i; j++) ll = Math.min(ll, b.d1[j].low);
      return b.d1[i].close < ll;
    }
  });

  // ========== FAMILY (b): Mean Reversion rel-BTC Fixes (8 targeted variants) ==========
  runV('mr_r7_relbtc_z25_green', 'Mean reversion (rel-BTC)', '1d rel-BTC 20d z<=-2.5 + green reversal close, exit at 20d ratio mean', {
    warmup: 30, trailAtrMult: 0,
    shouldEnter: (b, i, cl, _e20, _e50, _e200, btc) => {
      if (cl[i] <= b.d1[i].open) return { enter: false, stopDist: 0 };
      const r = relBtcZScore(b, i, cl, btc.priceMap, 20);
      if (!r || r.z > -2.5) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.025) };
    },
    shouldExit: (b, i, cl, _e20, btc) => {
      const r = relBtcZScore(b, i, cl, btc.priceMap, 20);
      return Boolean(r && r.ratio >= r.mean);
    }
  });

  runV('mr_r7_relbtc_z30_20d', 'Mean reversion (rel-BTC)', '1d rel-BTC 20d deeper z<=-3.0, exit at 20d ratio mean', {
    warmup: 30, trailAtrMult: 0,
    shouldEnter: (b, i, cl, _e20, _e50, _e200, btc) => {
      const r = relBtcZScore(b, i, cl, btc.priceMap, 20);
      if (!r || r.z > -3.0) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.025) };
    },
    shouldExit: (b, i, cl, _e20, btc) => {
      const r = relBtcZScore(b, i, cl, btc.priceMap, 20);
      return Boolean(r && r.ratio >= r.mean);
    }
  });

  runV('mr_r7_relbtc_z25_30d', 'Mean reversion (rel-BTC)', '1d rel-BTC 30d z<=-2.5, exit at 30d ratio mean', {
    warmup: 40, trailAtrMult: 0,
    shouldEnter: (b, i, cl, _e20, _e50, _e200, btc) => {
      const r = relBtcZScore(b, i, cl, btc.priceMap, 30);
      if (!r || r.z > -2.5) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.025) };
    },
    shouldExit: (b, i, cl, _e20, btc) => {
      const r = relBtcZScore(b, i, cl, btc.priceMap, 30);
      return Boolean(r && r.ratio >= r.mean);
    }
  });

  runV('mr_r7_relbtc_z22_40d_green', 'Mean reversion (rel-BTC)', '1d rel-BTC 40d z<=-2.2 + green reversal close, exit at 40d ratio mean', {
    warmup: 50, trailAtrMult: 0,
    shouldEnter: (b, i, cl, _e20, _e50, _e200, btc) => {
      if (cl[i] <= b.d1[i].open) return { enter: false, stopDist: 0 };
      const r = relBtcZScore(b, i, cl, btc.priceMap, 40);
      if (!r || r.z > -2.2) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.025) };
    },
    shouldExit: (b, i, cl, _e20, btc) => {
      const r = relBtcZScore(b, i, cl, btc.priceMap, 40);
      return Boolean(r && r.ratio >= r.mean);
    }
  });

  runV('mr_r7_relbtc_z25_btc_up', 'Mean reversion (rel-BTC)', '1d rel-BTC 20d z<=-2.5 ONLY when BTC>EMA50, exit at 20d ratio mean', {
    warmup: 55, trailAtrMult: 0,
    shouldEnter: (b, i, cl, _e20, _e50, _e200, btc) => {
      if (!btc.aboveEma50.get(b.d1[i].time)) return { enter: false, stopDist: 0 };
      const r = relBtcZScore(b, i, cl, btc.priceMap, 20);
      if (!r || r.z > -2.5) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.025) };
    },
    shouldExit: (b, i, cl, _e20, btc) => {
      const r = relBtcZScore(b, i, cl, btc.priceMap, 20);
      return Boolean(r && r.ratio >= r.mean);
    }
  });

  runV('mr_r7_relbtc_z25_exit_pos05', 'Mean reversion (rel-BTC)', '1d rel-BTC 20d z<=-2.5, hold to ratio z>=+0.5 + 2.5x ATR trail', {
    warmup: 30, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl, _e20, _e50, _e200, btc) => {
      const r = relBtcZScore(b, i, cl, btc.priceMap, 20);
      if (!r || r.z > -2.5) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.025) };
    },
    shouldExit: (b, i, cl, _e20, btc) => {
      const r = relBtcZScore(b, i, cl, btc.priceMap, 20);
      return Boolean(r && r.z >= 0.5);
    }
  });

  runV('mr_r7_relbtc_abs_combo', 'Mean reversion (rel-BTC)', '1d rel-BTC z<=-2.2 AND abs 20d z<=-2.0 + green close, exit at 20d mean', {
    warmup: 30, trailAtrMult: 0,
    shouldEnter: (b, i, cl, _e20, _e50, _e200, btc) => {
      if (cl[i] <= b.d1[i].open) return { enter: false, stopDist: 0 };
      const r = relBtcZScore(b, i, cl, btc.priceMap, 20);
      if (!r || r.z > -2.2) return { enter: false, stopDist: 0 };
      const sl = cl.slice(i - 19, i + 1);
      const m = smaLast(sl, 20), sd = stdDevLast(sl, 20, m);
      if (sd <= 0 || (cl[i] - m) / sd > -2.0) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.025) };
    },
    shouldExit: (_b, i, cl) => cl[i] >= smaLast(cl.slice(i - 19, i + 1), 20)
  });

  runV('mr_r7_abs_z28_40d_green', 'Mean reversion (abs control)', '1d absolute 40d z<=-2.8 + green reversal close, exit at 40d mean', {
    warmup: 50, trailAtrMult: 0,
    shouldEnter: (b, i, cl) => {
      if (cl[i] <= b.d1[i].open) return { enter: false, stopDist: 0 };
      const sl = cl.slice(i - 39, i + 1);
      const m = smaLast(sl, 40), sd = stdDevLast(sl, 40, m);
      if (sd <= 0 || (cl[i] - m) / sd > -2.8) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.025) };
    },
    shouldExit: (_b, i, cl) => cl[i] >= smaLast(cl.slice(i - 39, i + 1), 40)
  });

  runV('mr_r7_relbtc_z22_btc_up', 'Mean reversion (rel-BTC)', '1d rel-BTC 20d z<=-2.2 ONLY when BTC>EMA50, exit at 20d ratio mean', {
    warmup: 55, trailAtrMult: 0,
    shouldEnter: (b, i, cl, _e20, _e50, _e200, btc) => {
      if (!btc.aboveEma50.get(b.d1[i].time)) return { enter: false, stopDist: 0 };
      const r = relBtcZScore(b, i, cl, btc.priceMap, 20);
      if (!r || r.z > -2.2) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.025) };
    },
    shouldExit: (b, i, cl, _e20, btc) => {
      const r = relBtcZScore(b, i, cl, btc.priceMap, 20);
      return Boolean(r && r.ratio >= r.mean);
    }
  });

  runV('mr_r7_relbtc_z25_btc_up_pos05', 'Mean reversion (rel-BTC)', '1d rel-BTC 20d z<=-2.5 + BTC>EMA50, exit ratio z>=+0.5 + 2.5x ATR trail', {
    warmup: 55, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl, _e20, _e50, _e200, btc) => {
      if (!btc.aboveEma50.get(b.d1[i].time)) return { enter: false, stopDist: 0 };
      const r = relBtcZScore(b, i, cl, btc.priceMap, 20);
      if (!r || r.z > -2.5) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.025) };
    },
    shouldExit: (b, i, cl, _e20, btc) => {
      const r = relBtcZScore(b, i, cl, btc.priceMap, 20);
      return Boolean(r && r.z >= 0.5);
    }
  });

  // For any passer, also verify at live Krutons >= 50 on exact causal 1h bars!
  const passers = reports.filter((r) => r.finalEnabled);
  const passerK50: Record<string, { passAt50: boolean; reason: string; pAgg: BacktestMetrics; pIS: BacktestMetrics; pOOS: BacktestMetrics; oldHAgg: BacktestMetrics; freshHAgg: BacktestMetrics; freshHIS: BacktestMetrics; freshHOOS: BacktestMetrics; folds: FoldStat[]; foldsPassed: number }> = {};
  if (passers.length > 0) {
    console.log(`\n[round7] Re-verifying ${passers.length} passer(s) at live Krutons >= 50 on exact causal 1h bars...`);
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
          const hint = rep.family.includes('Mean reversion') ? 'mean_reversion' : 'momentum_breakout';
          sm.set(key, scoreKrutons(ind, DEFAULT_KRUTONS_WEIGHTS, hint).total);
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
      const folds = calcFolds([...p50, ...oh50, ...fh50]);
      const foldsPassed = folds.filter((x) => x.positive).length;
      const ok = strictPass(pAgg, pIS, pOOS) && ni.trades >= 5 && ni.expectancyPct > 0 && strictPass(oldHAgg, oldHIS, oldHOOS) && strictPass(freshHAgg, freshHIS, freshHOOS);
      const reason = ok
        ? `PASS ALL GATES AT K>=50 (WF ${foldsPassed}/3)`
        : `FAIL at K>=50 (P ${pAgg.trades}t ${fmtPct(pAgg.expectancyPct)} [IS ${fmtPct(pIS.expectancyPct)}/OOS ${fmtPct(pOOS.expectancyPct)}] / OH ${oldHAgg.trades}t ${fmtPct(oldHAgg.expectancyPct)} / FH ${freshHAgg.trades}t ${fmtPct(freshHAgg.expectancyPct)})`;
      passerK50[rep.id] = { passAt50: ok, reason, pAgg, pIS, pOOS, oldHAgg, freshHAgg, freshHIS, freshHOOS, folds, foldsPassed };
      console.log(`[round7-k50] ${rep.id}: ${reason}`);
    }
  }

  const outPath = path.resolve(process.cwd(), 'data/round7_results.json');
  fs.writeFileSync(outPath, JSON.stringify({ runAt: new Date().toISOString(), reports, passerK50 }, null, 2));
  console.log(`\n[round7] Saved ${outPath}`);
}

main().catch((e) => { console.error('[round7] Fatal:', e); process.exit(1); });
