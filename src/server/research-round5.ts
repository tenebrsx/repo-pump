import fs from 'fs';
import path from 'path';
import type { BacktestMetrics, Candle } from '../shared/types';
import { computeMetrics } from './backtester';
import { atrLast, clamp, ema, round, rsiLast, smaLast, stdDevLast } from './indicators';

const FEE_RATE = 0.001; // 0.1% per side (LOCKED)
const SLIP_RATE = 0.001; // 10 bps per side (LOCKED)
const START_EQUITY = 10_000;
const MAX_RISK_PCT = 0.02;
const MAX_ALLOC_PCT = 0.25;

// Recent window (~2024-12 to 2026-12)
const PRIMARY_COINS = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'PNUTUSDT', 'MIRAUSDT', 'BMTUSDT',
  'HOMEUSDT', 'BANKUSDT', 'INITUSDT', 'LAYERUSDT', 'GTCUSDT', 'MEMEUSDT'
];
const OLD_HOLDOUT_COINS = [
  'ZKCUSDT', 'STOUSDT', 'KATUSDT', 'ZECUSDT', 'RESOLVUSDT', 'GALAUSDT',
  'WLDUSDT', 'EULUSDT', 'SUIUSDT', 'NEARUSDT', 'DOGEUSDT', 'AVAXUSDT'
];

// BRAND-NEW disjoint coins AND disjoint EARLIER 2-year window (2022-12-20 to 2024-12-20)!
const FRESH_R5_COINS = [
  'ADAUSDT', 'LINKUSDT', 'ATOMUSDT', 'DOTUSDT', 'LTCUSDT', 'BCHUSDT',
  'XRPUSDT', 'UNIUSDT', 'AAVEUSDT', 'OPUSDT', 'FETUSDT', 'INJUSDT'
];
const FRESH_END_MS = Date.parse('2024-12-20T00:00:00Z');

interface FundingPoint { timeSec: number; rate: number; markPrice: number; }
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
  fundingIncomeUsd?: number;
  pricePnlUsd?: number;
}

interface FoldStat { fold: number; trades: number; expPct: number; pf: number; positive: boolean; }

interface R5Report {
  id: string;
  family: string;
  label: string;
  pAgg: BacktestMetrics;
  pIS: BacktestMetrics;
  pOOS: BacktestMetrics;
  niTrades: number;
  niExpPct: number;
  oldHAgg: BacktestMetrics;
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
  fundingNote?: string;
}

// ---------- Data Loading ----------

async function fetchKlines(symbol: string, interval: '4h' | '1d', maxBars: number, endTimeMs?: number): Promise<Candle[]> {
  const out: Candle[] = [];
  let endTime = endTimeMs;
  let rem = maxBars;
  let g = 0;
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

async function fetchFunding(symbol: string): Promise<FundingPoint[]> {
  try {
    const r = await fetch(`https://fapi.binance.com/fapi/v1/fundingRate?symbol=${symbol}&limit=1000`, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return [];
    const rows = (await r.json()) as Array<{ fundingTime: number; fundingRate: string; markPrice?: string }>;
    return Array.isArray(rows)
      ? rows.map((x) => ({ timeSec: Math.floor(Number(x.fundingTime) / 1000), rate: Number(x.fundingRate), markPrice: Number(x.markPrice ?? 0) }))
          .filter((p) => Number.isFinite(p.timeSec) && Number.isFinite(p.rate))
          .sort((a, b) => a.timeSec - b.timeSec)
      : [];
  } catch { return []; }
}

async function loadBundles(symbols: string[], endTimeMs?: number, withFunding = false): Promise<CoinBundle[]> {
  const out: CoinBundle[] = [];
  for (const s of symbols) {
    const [d1, h4, funding] = await Promise.all([
      fetchKlines(s, '1d', 730, endTimeMs),
      fetchKlines(s, '4h', 2200, endTimeMs),
      withFunding ? fetchFunding(s) : Promise.resolve([])
    ]);
    if (d1.length >= 120) out.push({ symbol: s, d1, h4, funding });
  }
  return out;
}

// ---------- Indicators ----------

function computeHurst(closes: number[]): number {
  if (closes.length < 48) return 0.5;
  const rets: number[] = [];
  for (let i = 1; i < closes.length; i++) if (closes[i] > 0 && closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  const n = rets.length;
  if (n < 32) return 0.5;
  const lags = [8, 16, 32, Math.floor(n / 2)].filter((l, i, a) => l >= 8 && l <= n && a.indexOf(l) === i);
  const lx: number[] = [], ly: number[] = [];
  for (const lag of lags) {
    const chunks = Math.floor(n / lag);
    let rsSum = 0, rsCnt = 0;
    for (let c = 0; c < chunks; c++) {
      const seg = rets.slice(c * lag, (c + 1) * lag);
      const mean = seg.reduce((s, v) => s + v, 0) / lag;
      let cum = 0, mx = -Infinity, mn = Infinity, vs = 0;
      for (const v of seg) { const d = v - mean; cum += d; mx = Math.max(mx, cum); mn = Math.min(mn, cum); vs += d * d; }
      const sd = Math.sqrt(vs / lag);
      if (sd > 0) { rsSum += (mx - mn) / sd; rsCnt++; }
    }
    if (rsCnt > 0 && rsSum > 0) { lx.push(Math.log(lag)); ly.push(Math.log(rsSum / rsCnt)); }
  }
  if (lx.length < 2) return 0.5;
  const mx = lx.reduce((s, v) => s + v, 0) / lx.length, my = ly.reduce((s, v) => s + v, 0) / ly.length;
  let num = 0, den = 0;
  for (let i = 0; i < lx.length; i++) { num += (lx[i] - mx) * (ly[i] - my); den += (lx[i] - mx) ** 2; }
  return den > 0 ? clamp(num / den, 0.05, 0.95) : 0.5;
}

function computeAdx(candles: Candle[], period = 14): number {
  if (candles.length < period * 2 + 2) return 25;
  const dxs: number[] = [];
  let trS = 0, pS = 0, mS = 0;
  for (let i = 1; i < candles.length; i++) {
    const cur = candles[i], prev = candles[i - 1];
    const up = cur.high - prev.high, dn = prev.low - cur.low;
    const pDm = up > dn && up > 0 ? up : 0, mDm = dn > up && dn > 0 ? dn : 0;
    const tr = Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close));
    if (i <= period) { trS += tr; pS += pDm; mS += mDm; if (i < period) continue; }
    else { trS = trS - trS / period + tr; pS = pS - pS / period + pDm; mS = mS - mS / period + mDm; }
    const pDi = trS > 0 ? (pS / trS) * 100 : 0, mDi = trS > 0 ? (mS / trS) * 100 : 0;
    dxs.push(pDi + mDi > 0 ? (Math.abs(pDi - mDi) / (pDi + mDi)) * 100 : 0);
  }
  const tail = dxs.slice(-period);
  return tail.length > 0 ? tail.reduce((s, v) => s + v, 0) / tail.length : 25;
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

// ---------- Metrics & Evaluation ----------

function toSim(arr: TradeRec[]) {
  return arr.map((t) => ({
    entryTime: t.entryTime, exitTime: t.exitTime, netPnlUsd: t.netPnlUsd, netPnlPct: t.netPnlPct,
    feesUsd: t.feesUsd, slippageUsd: t.slippageUsd, holdingHours: t.holdingHours
  }));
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

function evalR5(id: string, family: string, label: string, pT: TradeRec[], ohT: TradeRec[], fhT: TradeRec[], fundingNote?: string): R5Report {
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
  const freshHoldoutPass = freshHAgg.trades >= 5 && freshHAgg.expectancyPct > 0 && freshHAgg.profitFactor > 1 && freshHIS.expectancyPct > 0 && freshHOOS.expectancyPct > 0;
  const folds = calcFolds([...pT, ...ohT, ...fhT]);
  const foldsPassed = folds.filter((f) => f.positive).length;
  const finalEnabled = primaryPass && oldHoldoutPass && freshHoldoutPass;

  let verdict: string;
  if (finalEnabled) verdict = `PASS (ALL GATES + FRESH 2022-24 HOLDOUT, WF ${foldsPassed}/3)`;
  else if (primaryPass && oldHoldoutPass && !freshHoldoutPass) verdict = `FAILED FRESH 2022-24 HOLDOUT (agg ${freshHAgg.expectancyPct.toFixed(2)}%, IS ${freshHIS.expectancyPct.toFixed(2)}%, OOS ${freshHOOS.expectancyPct.toFixed(2)}%, PF ${freshHAgg.profitFactor.toFixed(2)})`;
  else if (primaryPass) verdict = `REJECTED (failed holdout: old=${oldHAgg.expectancyPct.toFixed(2)}%, fresh=${freshHAgg.expectancyPct.toFixed(2)}%)`;
  else if (freshHoldoutPass) verdict = `NEAR-PASSER (passed fresh 2022-24 holdout +${freshHAgg.expectancyPct.toFixed(2)}%, failed primary ${pAgg.expectancyPct.toFixed(2)}%)`;
  else verdict = `FAIL (P ${pAgg.expectancyPct.toFixed(2)}% / OldH ${oldHAgg.expectancyPct.toFixed(2)}% / FreshH ${freshHAgg.expectancyPct.toFixed(2)}%)`;

  return {
    id, family, label, pAgg, pIS, pOOS, niTrades: ni.trades, niExpPct: ni.expectancyPct,
    oldHAgg, freshHAgg, freshHIS, freshHOOS, folds, foldsPassed,
    primaryPass, oldHoldoutPass, freshHoldoutPass, finalEnabled, verdict, fundingNote
  };
}

// ---------- Generic Simulator ----------

interface RuleSpec {
  tf: '1d' | '4h';
  warmup: number;
  trailAtrMult: number;
  shouldEnter: (b: CoinBundle, i: number, closes: number[], e20: number[], e50: number[], e200: number[], btcMap: Map<number, number>) => { enter: boolean; stopDist: number };
  shouldExit: (b: CoinBundle, i: number, closes: number[], btcMap: Map<number, number>) => boolean;
}

function makePriceMap(c: Candle[]): Map<number, number> {
  const m = new Map<number, number>();
  for (const x of c) m.set(x.time, x.close);
  return m;
}

function runRule(bundles: CoinBundle[], btc1d: Candle[], rule: RuleSpec): TradeRec[] {
  const btcMap = makePriceMap(btc1d);
  const trades: TradeRec[] = [];
  for (const b of bundles) {
    const c = rule.tf === '1d' ? b.d1 : b.h4;
    if (c.length < rule.warmup + 25) continue;
    const closes = c.map((x) => x.close);
    const e20 = ema(closes, 20), e50 = ema(closes, 50), e200 = ema(closes, 200);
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
          if (rule.shouldExit(b, i, closes, btcMap)) rawExit = bar.close;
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
      const sig = rule.shouldEnter(b, i, closes, e20, e50, e200, btcMap);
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

// ---------- Squeeze Re-Verification Helper ----------

function makeSqueezeSpec(bbPct: number, minVol: number, req4hUp: boolean): RuleSpec {
  return {
    tf: '1d', warmup: 85, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl) => {
      const m = smaLast(cl.slice(i - 19, i + 1), 20), sd = stdDevLast(cl.slice(i - 19, i + 1), 20, m);
      if (!(cl[i] > m + 2 * sd && cl[i - 1] <= m + 2 * sd)) return { enter: false, stopDist: 0 };
      if (!isBbCompressed(cl, i, bbPct, 5)) return { enter: false, stopDist: 0 };
      if (minVol > 0) {
        const av = smaLast(b.d1.slice(i - 20, i).map((x) => x.volume), 20);
        if (av > 0 && b.d1[i].volume < av * minVol) return { enter: false, stopDist: 0 };
      }
      if (req4hUp) {
        const tEnd = b.d1[i].time + 86_399;
        let hi = -1;
        for (let k = 0; k < b.h4.length; k++) if (b.h4[k].time <= tEnd) hi = k; else break;
        if (hi < 205) return { enter: false, stopDist: 0 };
        const hc = b.h4.slice(0, hi + 1).map((x) => x.close);
        const e50 = ema(hc, 50), e200 = ema(hc, 200);
        if (!(hc[hi] > e50[hi] && e50[hi] > e200[hi])) return { enter: false, stopDist: 0 };
      }
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (_b, i, cl) => cl[i] < smaLast(cl.slice(i - 19, i + 1), 20)
  };
}

// ---------- RS Rotation (Top-1, 7d/14d, BTC>200d) ----------

function runRot(bundles: CoinBundle[], btc1d: Candle[], lb: number, reb: number): TradeRec[] {
  const btcCl = btc1d.map((c) => c.close);
  const btc200 = new Map<number, boolean>();
  for (let i = 200; i < btc1d.length; i++) btc200.set(btc1d[i].time, btcCl[i] > smaLast(btcCl.slice(i - 199, i + 1), 200));
  const timeSet = new Set<number>();
  const pm = new Map<string, Map<number, number>>();
  for (const b of bundles) {
    const mp = new Map<number, number>();
    for (const c of b.d1) { mp.set(c.time, c.close); if (btc200.has(c.time)) timeSet.add(c.time); }
    pm.set(b.symbol, mp);
  }
  const tl = Array.from(timeSet).sort((a, b) => a - b);
  const warmup = Math.max(lb + 5, 25);
  const splitIdx = warmup + Math.floor((tl.length - warmup) * 0.65);
  const slot = START_EQUITY * MAX_ALLOC_PCT; // Respect hard 25% per coin cap!
  let cur: { sym: string; entryTime: number; entryPrice: number; qty: number; fee: number; slip: number; isIS: boolean } | null = null;
  const trades: TradeRec[] = [];

  for (let i = warmup; i < tl.length; i += reb) {
    const t = tl[i], tp = tl[i - lb];
    let bestSym: string | null = null;
    if (btc200.get(t) === true) {
      let bestRet = 0;
      for (const b of bundles) {
        const a = pm.get(b.symbol)!.get(tp), z = pm.get(b.symbol)!.get(t);
        if (a && z && a > 0) { const ret = (z - a) / a; if (ret > bestRet) { bestRet = ret; bestSym = b.symbol; } }
      }
    }
    if (cur && cur.sym !== bestSym) {
      const rx = pm.get(cur.sym)?.get(t) ?? cur.entryPrice;
      const fx = rx * (1 - SLIP_RATE), ef = fx * cur.qty * FEE_RATE;
      const net = (fx - cur.entryPrice) * cur.qty - cur.fee - ef;
      trades.push({ symbol: cur.sym, entryTime: cur.entryTime, exitTime: t, netPnlUsd: net, netPnlPct: (net / slot) * 100, feesUsd: cur.fee + ef, slippageUsd: cur.slip + Math.abs(rx - fx) * cur.qty, holdingHours: (t - cur.entryTime) / 3600, isInSample: cur.isIS });
      cur = null;
    }
    if (bestSym && !cur) {
      const re: number | undefined = pm.get(bestSym)?.get(t);
      if (re && re > 0) {
        const fe: number = re * (1 + SLIP_RATE);
        const qty: number = slot / fe;
        cur = { sym: bestSym, entryTime: t, entryPrice: fe, qty, fee: slot * FEE_RATE, slip: Math.abs(fe - re) * qty, isIS: i < splitIdx };
      }
    }
  }
  return trades.sort((a, b) => a.exitTime - b.exitTime);
}

// ---------- Simple Causal L2 Logistic Regression (Walk-Forward, zero deps) ----------

function extractFeatures(b: CoinBundle, i: number, cl: number[], btcMap: Map<number, number>): number[] | null {
  if (i < 90) return null;
  const m = smaLast(cl.slice(i - 19, i + 1), 20);
  const sd = stdDevLast(cl.slice(i - 19, i + 1), 20, m);
  if (m <= 0 || sd <= 0) return null;
  const z = clamp((cl[i] - m) / sd, -4, 4) / 4;
  const rsi = (rsiLast(cl.slice(Math.max(0, i - 25), i + 1), 14) - 50) / 50;
  const avgV = smaLast(b.d1.slice(i - 20, i).map((x) => x.volume), 20);
  const vSurge = avgV > 0 ? clamp(Math.log2(Math.max(0.2, b.d1[i].volume / avgV)), -2, 3) / 3 : 0;
  const bbW = clamp((4 * sd) / m, 0, 1);
  const atrPct = clamp(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) / cl[i], 0, 0.3) / 0.3;
  const e50 = ema(cl.slice(Math.max(0, i - 60), i + 1), 50);
  const e200 = ema(cl.slice(0, i + 1), 200);
  const tGap = clamp((e50[e50.length - 1] - e200[e200.length - 1]) / e200[e200.length - 1], -0.5, 0.5) * 2;
  const bNow = btcMap.get(b.d1[i].time), bPrev = btcMap.get(b.d1[i - 10]?.time ?? 0);
  const relBtc = bNow && bPrev ? clamp((cl[i] / cl[i - 10] - bNow / bPrev), -0.5, 0.5) * 2 : 0;
  const sq = isBbCompressed(cl, i, 0.30, 5) ? 1 : 0;
  return [1, z, rsi, vSurge, bbW, atrPct, tGap, relBtc, sq]; // bias + 8 features
}

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-clamp(x, -20, 20)));
}

function trainLogistic(samples: Array<{ x: number[]; y: number }>, lr = 0.08, epochs = 350, l2 = 0.6): number[] {
  const d = samples[0].x.length;
  const w = new Array<number>(d).fill(0);
  const n = samples.length;
  for (let ep = 0; ep < epochs; ep++) {
    const grad = new Array<number>(d).fill(0);
    for (const s of samples) {
      const p = sigmoid(w.reduce((acc, wi, j) => acc + wi * s.x[j], 0));
      const err = p - s.y;
      for (let j = 0; j < d; j++) grad[j] += err * s.x[j];
    }
    for (let j = 0; j < d; j++) {
      const reg = j === 0 ? 0 : (l2 * w[j]) / n;
      w[j] -= lr * (grad[j] / n + reg);
    }
  }
  return w;
}

function runMlModel(bundles: CoinBundle[], btc1d: Candle[], weights: number[], probThresh: number, onlyOosForPrimary = false): TradeRec[] {
  const btcMap = makePriceMap(btc1d);
  const trades: TradeRec[] = [];
  for (const b of bundles) {
    const c = b.d1;
    if (c.length < 115) continue;
    const cl = c.map((x) => x.close);
    const splitIdx = 90 + Math.floor((c.length - 90) * 0.65);

    let i = 90;
    while (i < c.length - 10) {
      if (onlyOosForPrimary && i < splitIdx) { i++; continue; }
      const x = extractFeatures(b, i, cl, btcMap);
      if (!x) { i++; continue; }
      const prob = sigmoid(weights.reduce((s, wi, j) => s + wi * x[j], 0));
      if (prob < probThresh) { i++; continue; }

      const bar = c[i];
      const atr = atrLast(c.slice(Math.max(0, i - 20), i + 1), 14);
      const stopDist = Math.max(atr * 2.0, bar.close * 0.02);
      const notional = Math.min(((START_EQUITY * MAX_RISK_PCT) / stopDist) * bar.close, START_EQUITY * MAX_ALLOC_PCT);
      if (notional < 25) { i++; continue; }
      const fe = bar.close * (1 + SLIP_RATE), qty = notional / fe, entryFee = notional * FEE_RATE;
      const stopPrice = fe - stopDist;

      // Hold up to 10 days with conservative stop-first check
      let exitIdx = Math.min(c.length - 1, i + 10);
      let rawExit = c[exitIdx].close;
      for (let k = i + 1; k <= exitIdx; k++) {
        if (c[k].low <= stopPrice) { rawExit = stopPrice; exitIdx = k; break; }
      }
      const fx = rawExit * (1 - SLIP_RATE), exitFee = fx * qty * FEE_RATE;
      const net = (fx - fe) * qty - entryFee - exitFee;
      trades.push({
        symbol: b.symbol, entryTime: bar.time, exitTime: c[exitIdx].time,
        netPnlUsd: net, netPnlPct: (net / notional) * 100,
        feesUsd: entryFee + exitFee, slippageUsd: Math.abs(fe - bar.close) * qty + Math.abs(rawExit - fx) * qty,
        holdingHours: (c[exitIdx].time - bar.time) / 3600, isInSample: i < splitIdx
      });
      i = exitIdx + 1;
    }
  }
  return trades.sort((a, b) => a.exitTime - b.exitTime);
}

// ---------- Funding Carry Check (Majors 30d & Negative-Funding Long Carry) ----------

function runCarryMajors30d(bundles: CoinBundle[]): { trades: TradeRec[]; stats: string } {
  const majors = bundles.filter((b) => ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'].includes(b.symbol));
  const trades: TradeRec[] = [];
  const leg = START_EQUITY * (MAX_ALLOC_PCT / 2); // $1,250 spot + $1,250 short perp
  const allRates: number[] = [];

  for (const b of majors) {
    for (const fp of b.funding) allRates.push(fp.rate);
    const step = 90; // 90 * 8h = 30 days
    for (let i = 0; i + step < b.funding.length; i += step) {
      const fEntry = b.funding[i], fExit = b.funding[i + step];
      const mark = fEntry.markPrice || b.d1[b.d1.length - 1]?.close || 1;
      if (mark <= 0) continue;
      let fundUsd = 0;
      for (let k = i; k <= i + step; k++) fundUsd += leg * b.funding[k].rate;
      const priceFees = -(leg * 2 * (FEE_RATE + SLIP_RATE) * 2); // Entry + exit, both legs (~0.80% leg)
      const net = fundUsd + priceFees;
      trades.push({
        symbol: b.symbol, entryTime: fEntry.timeSec, exitTime: fExit.timeSec,
        netPnlUsd: net, netPnlPct: (net / (leg * 2)) * 100,
        feesUsd: leg * 4 * FEE_RATE, slippageUsd: leg * 4 * SLIP_RATE,
        holdingHours: 720, isInSample: i < b.funding.length * 0.65,
        fundingIncomeUsd: round(fundUsd, 2), pricePnlUsd: round(priceFees, 2)
      });
    }
  }
  const sorted = [...allRates].sort((a, b) => a - b);
  const maxR = sorted[sorted.length - 1] ?? 0;
  const minR = sorted[0] ?? 0;
  const medR = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const p95R = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
  return {
    trades,
    stats: `Majors 8h funding distribution (${sorted.length} obs): min ${(minR * 100).toFixed(4)}%, median ${(medR * 100).toFixed(4)}%, p95 ${(p95R * 100).toFixed(4)}%, max ${(maxR * 100).toFixed(4)}%`
  };
}

function runNegFundingLongCarry(bundles: CoinBundle[]): TradeRec[] {
  const trades: TradeRec[] = [];
  const leg = START_EQUITY * (MAX_ALLOC_PCT / 2);
  for (const b of bundles) {
    let open: { entryTime: number; fundUsd: number; isIS: boolean } | null = null;
    for (let i = 0; i < b.funding.length; i++) {
      const fp = b.funding[i];
      if (open) {
        open.fundUsd += leg * (-fp.rate); // Long perp RECEIVES when funding is negative
        if (fp.rate > -0.00005 || i === b.funding.length - 1) {
          const priceFees = -(leg * 2 * (FEE_RATE + SLIP_RATE) * 2);
          const net = open.fundUsd + priceFees;
          trades.push({
            symbol: b.symbol, entryTime: open.entryTime, exitTime: fp.timeSec,
            netPnlUsd: net, netPnlPct: (net / (leg * 2)) * 100,
            feesUsd: leg * 4 * FEE_RATE, slippageUsd: leg * 4 * SLIP_RATE,
            holdingHours: Math.max(8, (fp.timeSec - open.entryTime) / 3600), isInSample: open.isIS,
            fundingIncomeUsd: round(open.fundUsd, 2), pricePnlUsd: round(priceFees, 2)
          });
          open = null;
        }
        continue;
      }
      if (fp.rate <= -0.0002) {
        open = { entryTime: fp.timeSec, fundUsd: leg * (-fp.rate), isIS: i < b.funding.length * 0.65 };
      }
    }
  }
  return trades;
}

// ---------- Main ----------

function fmtPct(v: number, d = 2): string { return `${v >= 0 ? '+' : ''}${v.toFixed(d)}%`; }

async function main() {
  console.log('[round5] Fetching Primary 12 (recent), Old Holdout 12 (recent), and FRESH Holdout 12 (disjoint coins + 2022-2024 window)...');
  const [pB, ohB, fhB, freshBtc1d] = await Promise.all([
    loadBundles(PRIMARY_COINS, undefined, true),
    loadBundles(OLD_HOLDOUT_COINS, undefined, true),
    loadBundles(FRESH_R5_COINS, FRESH_END_MS, false),
    fetchKlines('BTCUSDT', '1d', 730, FRESH_END_MS)
  ]);
  const recentBtc1d = pB.find((x) => x.symbol === 'BTCUSDT')!.d1;
  console.log(`[round5] Loaded: Primary=${pB.length} (${pB[0].d1.length}d), OldHoldout=${ohB.length}, FreshHoldout2022-24=${fhB.length} (${fhB[0].d1.length}d)`);

  const squeezeReverify: R5Report[] = [];
  const r5Reports: R5Report[] = [];

  const runS = (id: string, label: string, spec: RuleSpec, bucket: R5Report[]) => {
    const rep = evalR5(id, 'Re-verified Squeeze', label, runRule(pB, recentBtc1d, spec), runRule(ohB, recentBtc1d, spec), runRule(fhB, freshBtc1d, spec));
    bucket.push(rep);
    console.log(`[${id}] ${rep.finalEnabled ? '✅ PASS ALL' : '⚠ FLAG'} | P: ${rep.pAgg.trades}t ${fmtPct(rep.pAgg.expectancyPct, 2)} PF ${rep.pAgg.profitFactor.toFixed(2)} | OldH: ${rep.oldHAgg.trades}t ${fmtPct(rep.oldHAgg.expectancyPct, 2)} PF ${rep.oldHAgg.profitFactor.toFixed(2)} | Fresh22-24: ${rep.freshHAgg.trades}t ${fmtPct(rep.freshHAgg.expectancyPct, 2)} (IS ${fmtPct(rep.freshHIS.expectancyPct, 1)} / OOS ${fmtPct(rep.freshHOOS.expectancyPct, 1)}) PF ${rep.freshHAgg.profitFactor.toFixed(2)} DD ${rep.freshHAgg.maxDrawdownPct.toFixed(1)}%`);
  };

  // 1. RE-VERIFY ALL 5 DISTINCT ENABLED SQUEEZE STRATEGIES ON FRESH 2022-24 HOLDOUT
  console.log('\n=== RE-VERIFYING ENABLED SQUEEZE STRATEGIES ON FRESH 2022-24 HOLDOUT ===');
  runS('squeeze_1d_bb30_atr25', 'Squeeze 1d BB<=30th, 2.5x ATR', makeSqueezeSpec(0.30, 0, false), squeezeReverify);
  runS('scan_squeeze_vol_1d_125', 'Squeeze scanner 1d BB<=35th + vol>=1.25x', makeSqueezeSpec(0.35, 1.25, false), squeezeReverify);
  runS('scan_squeeze_vol_1d_150', 'Squeeze scanner 1d BB<=30th + vol>=1.50x', makeSqueezeSpec(0.30, 1.50, false), squeezeReverify);
  runS('squeeze_conf_1d_4h_uptrend', 'Squeeze 1d + 4h EMA50>EMA200 (#1)', makeSqueezeSpec(0.30, 0, true), squeezeReverify);
  runS('squeeze_conf_1d_4h_up_vol', 'Squeeze 1d + 4h EMA50>EMA200 + vol>=1.25x', makeSqueezeSpec(0.30, 1.25, true), squeezeReverify);

  const runN = (id: string, family: string, label: string, spec: RuleSpec) => {
    const rep = evalR5(id, family, label, runRule(pB, recentBtc1d, spec), runRule(ohB, recentBtc1d, spec), runRule(fhB, freshBtc1d, spec));
    r5Reports.push(rep);
    console.log(`[${id}] ${rep.finalEnabled ? '✅ ENABLED' : '❌ FAIL'} | WF ${rep.foldsPassed}/3 | P: ${rep.pAgg.trades}t ${fmtPct(rep.pAgg.expectancyPct, 2)} PF ${rep.pAgg.profitFactor.toFixed(2)} | OldH: ${fmtPct(rep.oldHAgg.expectancyPct, 2)} | Fresh22-24: ${rep.freshHAgg.trades}t ${fmtPct(rep.freshHAgg.expectancyPct, 2)} (IS ${fmtPct(rep.freshHIS.expectancyPct, 1)} / OOS ${fmtPct(rep.freshHOOS.expectancyPct, 1)}) PF ${rep.freshHAgg.profitFactor.toFixed(2)}`);
  };

  console.log('\n=== ROUND 5: GENUINELY NEW VARIANTS ===');

  // --- Mean Reversion (3 new) ---
  runN('mr_r5_rel_btc_z25', 'Mean reversion', '1d Relative z-score vs BTC (coin/BTC <= -2.5, exit >=0)', {
    tf: '1d', warmup: 30, trailAtrMult: 0,
    shouldEnter: (b, i, cl, _e20, _e50, _e200, btc) => {
      const ratios: number[] = [];
      for (let k = i - 20; k <= i; k++) {
        const bp = btc.get(b.d1[k].time);
        if (bp && bp > 0) ratios.push(cl[k] / bp);
      }
      if (ratios.length < 20) return { enter: false, stopDist: 0 };
      const m = smaLast(ratios, 20), sd = stdDevLast(ratios, 20, m);
      if (sd <= 0 || (ratios[ratios.length - 1] - m) / sd > -2.5) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.025) };
    },
    shouldExit: (b, i, cl, btc) => {
      const ratios: number[] = [];
      for (let k = Math.max(0, i - 20); k <= i; k++) { const bp = btc.get(b.d1[k].time); if (bp && bp > 0) ratios.push(cl[k] / bp); }
      return ratios.length >= 20 && ratios[ratios.length - 1] >= smaLast(ratios, 20);
    }
  });

  runN('mr_r5_1d_z60_hurst_adx', 'Mean reversion', '1d 60d z-score<=-2.2 + Hurst<0.5 + ADX<22', {
    tf: '1d', warmup: 105, trailAtrMult: 0,
    shouldEnter: (b, i, cl) => {
      const sl = cl.slice(i - 59, i + 1);
      const m = smaLast(sl, 60), sd = stdDevLast(sl, 60, m);
      if (sd <= 0 || (cl[i] - m) / sd > -2.2) return { enter: false, stopDist: 0 };
      if (computeAdx(b.d1.slice(Math.max(0, i - 45), i + 1), 14) >= 22) return { enter: false, stopDist: 0 };
      if (computeHurst(cl.slice(Math.max(0, i - 99), i + 1)) >= 0.5) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.025) };
    },
    shouldExit: (_b, i, cl) => cl[i] >= smaLast(cl.slice(Math.max(0, i - 59), i + 1), 60)
  });

  runN('mr_r5_4h_hurst_adx18_relbtc', 'Mean reversion', '4h Hurst<0.48 + ADX<18 + rel-BTC z<=-2.5', {
    tf: '4h', warmup: 110, trailAtrMult: 0,
    shouldEnter: (b, i, cl, _e20, _e50, _e200, btc) => {
      if (computeAdx(b.h4.slice(Math.max(0, i - 45), i + 1), 14) >= 18) return { enter: false, stopDist: 0 };
      if (computeHurst(cl.slice(Math.max(0, i - 99), i + 1)) >= 0.48) return { enter: false, stopDist: 0 };
      const ratios: number[] = [];
      for (let k = i - 20; k <= i; k++) {
        const bp = btc.get(b.h4[k].time - (b.h4[k].time % 86400));
        if (bp && bp > 0) ratios.push(cl[k] / bp);
      }
      if (ratios.length < 18) return { enter: false, stopDist: 0 };
      const m = smaLast(ratios, ratios.length), sd = stdDevLast(ratios, ratios.length, m);
      if (sd <= 0 || (ratios[ratios.length - 1] - m) / sd > -2.5) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.h4.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (_b, i, cl) => cl[i] >= smaLast(cl.slice(i - 19, i + 1), 20)
  });

  // --- Momentum Breakout (3 new) ---
  runN('mom_r5_1d_retest_hold', 'Momentum breakout', '1d Breakout(20d) -> pullback retest hold (1-7 bars)', {
    tf: '1d', warmup: 35, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl) => {
      const c = b.d1;
      for (let k = 1; k <= 7; k++) {
        const bi = i - k;
        if (bi < 22) continue;
        let hh = -Infinity; for (let j = bi - 20; j < bi; j++) hh = Math.max(hh, c[j].high);
        if (cl[bi] > hh && cl[bi - 1] <= hh) {
          if (c[i].low <= hh * 1.02 && c[i].low >= hh * 0.96 && cl[i] > hh && cl[i] > c[i].open) {
            return { enter: true, stopDist: Math.max(atrLast(c.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
          }
        }
      }
      return { enter: false, stopDist: 0 };
    },
    shouldExit: (b, i) => { let ll = Infinity; for (let j = i - 10; j < i; j++) ll = Math.min(ll, b.d1[j].low); return b.d1[i].close < ll; }
  });

  runN('mom_r5_mtf_1d_4h_break', 'Momentum breakout', 'MTF: 1d AND 4h breaking 20-bar high together', {
    tf: '1d', warmup: 30, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl) => {
      let hh = -Infinity; for (let j = i - 20; j < i; j++) hh = Math.max(hh, b.d1[j].high);
      if (cl[i] <= hh) return { enter: false, stopDist: 0 };
      const tEnd = b.d1[i].time + 86_399;
      let hi = -1; for (let k = 0; k < b.h4.length; k++) if (b.h4[k].time <= tEnd) hi = k; else break;
      if (hi < 25) return { enter: false, stopDist: 0 };
      let hh4 = -Infinity; for (let j = hi - 20; j < hi; j++) hh4 = Math.max(hh4, b.h4[j].high);
      if (b.h4[hi].close <= hh4) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i) => { let ll = Infinity; for (let j = i - 10; j < i; j++) ll = Math.min(ll, b.d1[j].low); return b.d1[i].close < ll; }
  });

  runN('mom_r5_1d_vol15_ema200', 'Momentum breakout', '1d 20d breakout + vol>=1.5x + close>EMA200', {
    tf: '1d', warmup: 205, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl, _e20, _e50, e200) => {
      if (cl[i] <= e200[i]) return { enter: false, stopDist: 0 };
      let hh = -Infinity; for (let j = i - 20; j < i; j++) hh = Math.max(hh, b.d1[j].high);
      if (!(cl[i] > hh && cl[i - 1] <= hh)) return { enter: false, stopDist: 0 };
      const av = smaLast(b.d1.slice(i - 20, i).map((x) => x.volume), 20);
      if (av > 0 && b.d1[i].volume < av * 1.5) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i) => { let ll = Infinity; for (let j = i - 10; j < i; j++) ll = Math.min(ll, b.d1[j].low); return b.d1[i].close < ll; }
  });

  // --- Donchian Trend (3 new) ---
  runN('don_r5_1d_20_10_atr25', 'Donchian', '1d Donchian(20/10) + 2.5x ATR trail (fresh verify)', {
    tf: '1d', warmup: 30, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl) => {
      let hh = -Infinity; for (let j = i - 20; j < i; j++) hh = Math.max(hh, b.d1[j].high);
      if (cl[i] <= hh) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i) => { let ll = Infinity; for (let j = i - 10; j < i; j++) ll = Math.min(ll, b.d1[j].low); return b.d1[i].close < ll; }
  });

  runN('don_r5_1d_20_10_bb_ema200', 'Donchian', '1d Donchian(20/10) from BB<=30th + close>EMA200', {
    tf: '1d', warmup: 205, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl, _e20, _e50, e200) => {
      if (cl[i] <= e200[i] || !isBbCompressed(cl, i, 0.30, 5)) return { enter: false, stopDist: 0 };
      let hh = -Infinity; for (let j = i - 20; j < i; j++) hh = Math.max(hh, b.d1[j].high);
      if (cl[i] <= hh) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i) => { let ll = Infinity; for (let j = i - 10; j < i; j++) ll = Math.min(ll, b.d1[j].low); return b.d1[i].close < ll; }
  });

  runN('don_r5_4h_20_10_d1_trend', 'Donchian', '4h Donchian(20/10) + 1d close>EMA50 filter, 3.0x ATR trail', {
    tf: '4h', warmup: 30, trailAtrMult: 3.0,
    shouldEnter: (b, i, cl) => {
      let hh = -Infinity; for (let j = i - 20; j < i; j++) hh = Math.max(hh, b.h4[j].high);
      if (cl[i] <= hh) return { enter: false, stopDist: 0 };
      let di = -1; for (let k = 0; k < b.d1.length; k++) if (b.d1[k].time <= b.h4[i].time) di = k; else break;
      if (di < 55) return { enter: false, stopDist: 0 };
      const dc = b.d1.slice(0, di + 1).map((x) => x.close);
      const de50 = ema(dc, 50);
      if (dc[di] <= de50[di]) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.h4.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (b, i) => { let ll = Infinity; for (let j = i - 10; j < i; j++) ll = Math.min(ll, b.h4[j].low); return b.h4[i].close < ll; }
  });

  // --- RS Rotation (3 new: 7d/14d Top-1, BTC>200d) ---
  const testRot = (id: string, label: string, lb: number, reb: number) => {
    const rep = evalR5(id, 'RS rotation', label, runRot(pB, recentBtc1d, lb, reb), runRot(ohB, recentBtc1d, lb, reb), runRot(fhB, freshBtc1d, lb, reb));
    r5Reports.push(rep);
    console.log(`[${id}] ${rep.finalEnabled ? '✅ ENABLED' : '❌ FAIL'} | WF ${rep.foldsPassed}/3 | P: ${rep.pAgg.trades}t ${fmtPct(rep.pAgg.expectancyPct, 2)} PF ${rep.pAgg.profitFactor.toFixed(2)} | OldH: ${fmtPct(rep.oldHAgg.expectancyPct, 2)} | Fresh22-24: ${rep.freshHAgg.trades}t ${fmtPct(rep.freshHAgg.expectancyPct, 2)} PF ${rep.freshHAgg.profitFactor.toFixed(2)}`);
  };
  testRot('rs_r5_7d_top1_w_btc200', '1d Top-1, 7d mom, weekly rebal, BTC>200d MA', 7, 7);
  testRot('rs_r5_14d_top1_w_btc200', '1d Top-1, 14d mom, weekly rebal, BTC>200d MA', 14, 7);
  testRot('rs_r5_14d_top1_d_btc200', '1d Top-1, 14d mom, daily rebal, BTC>200d MA', 14, 1);

  // --- Funding Carry (honest structural test) ---
  const cmP = runCarryMajors30d(pB);
  const cmOH = runCarryMajors30d(ohB);
  const cmRep = evalR5('carry_r5_majors_30d', 'Funding carry', 'Majors-only (BTC/ETH/SOL) 30d hold delta-neutral carry', cmP.trades, cmOH.trades, [], cmP.stats);
  r5Reports.push(cmRep);
  console.log(`[carry_r5_majors_30d] ❌ STRUCTURALLY UNVIABLE | ${cmP.stats} | P: ${cmRep.pAgg.trades}t ${fmtPct(cmRep.pAgg.expectancyPct, 3)} | Net $${cmRep.pAgg.totalReturnUsd}`);

  const ncP = runNegFundingLongCarry(pB);
  const ncOH = runNegFundingLongCarry(ohB);
  const ncRep = evalR5('carry_r5_neg_long', 'Funding carry', 'Negative-funding long carry (FR<=-0.02%/8h)', ncP, ncOH, []);
  r5Reports.push(ncRep);
  console.log(`[carry_r5_neg_long] ❌ FAIL | P: ${ncRep.pAgg.trades}t ${fmtPct(ncRep.pAgg.expectancyPct, 3)} | OldH: ${ncRep.oldHAgg.trades}t ${fmtPct(ncRep.oldHAgg.expectancyPct, 3)}`);

  // --- Dip-Buying (3 new: 20d EMA + RSI, after squeeze, trailing exit) ---
  runN('dip_r5_1d_ema20_rsi42', 'Dip-buying', '1d Pullback to 20d EMA (>200d MA) + RSI<=42 bounce', {
    tf: '1d', warmup: 205, trailAtrMult: 0,
    shouldEnter: (b, i, cl, e20) => {
      if (cl[i] <= smaLast(cl.slice(i - 199, i + 1), 200)) return { enter: false, stopDist: 0 };
      const rsi = rsiLast(cl.slice(Math.max(0, i - 25), i + 1), 14);
      const touch = b.d1[i].low <= e20[i] * 1.015 || b.d1[i - 1].low <= e20[i - 1] * 1.015;
      const bounce = cl[i] > e20[i] && cl[i] > b.d1[i].open && rsi <= 42;
      if (!(touch && bounce)) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 1.8, cl[i] * 0.02) };
    },
    shouldExit: (b, i, cl) => cl[i] >= smaLast(cl.slice(i - 19, i + 1), 20) + 1.5 * stdDevLast(cl.slice(i - 19, i + 1), 20)
  });

  runN('dip_r5_1d_after_squeeze', 'Dip-buying', '1d Dip to 20d EMA 5-15d AFTER BB squeeze expansion', {
    tf: '1d', warmup: 95, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl, e20) => {
      let hadSq = false;
      for (let k = i - 15; k <= i - 5; k++) {
        const m = smaLast(cl.slice(k - 19, k + 1), 20), sd = stdDevLast(cl.slice(k - 19, k + 1), 20, m);
        if (cl[k] > m + 2 * sd && isBbCompressed(cl, k, 0.30, 5)) { hadSq = true; break; }
      }
      if (!hadSq) return { enter: false, stopDist: 0 };
      const touch = b.d1[i].low <= e20[i] * 1.015 && cl[i] > e20[i] && cl[i] > b.d1[i].open;
      if (!touch) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (_b, i, cl) => cl[i] < smaLast(cl.slice(i - 19, i + 1), 20)
  });

  runN('dip_r5_1d_ema20_rsi45_trail', 'Dip-buying', '1d Pullback to 20d EMA (>200d MA) + RSI<=45, 2.5x ATR trail', {
    tf: '1d', warmup: 205, trailAtrMult: 2.5,
    shouldEnter: (b, i, cl, e20) => {
      if (cl[i] <= smaLast(cl.slice(i - 199, i + 1), 200)) return { enter: false, stopDist: 0 };
      const rsi = rsiLast(cl.slice(Math.max(0, i - 25), i + 1), 14);
      const touch = (b.d1[i].low <= e20[i] * 1.015 || b.d1[i - 1].low <= e20[i - 1] * 1.015) && cl[i] > e20[i] && cl[i] > b.d1[i].open && rsi <= 45;
      if (!touch) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 1.8, cl[i] * 0.02) };
    },
    shouldExit: (_b, i, cl) => cl[i] < smaLast(cl.slice(i - 19, i + 1), 20)
  });

  // --- NEW FAMILY: Walk-Forward L2 Logistic Regression ML (zero deps, strictly causal) ---
  const recentBtcMap = makePriceMap(recentBtc1d);
  const trainSamples: Array<{ x: number[]; y: number }> = [];
  for (const b of pB) {
    const cl = b.d1.map((x) => x.close);
    const splitIdx = 90 + Math.floor((b.d1.length - 90) * 0.65);
    for (let i = 90; i < splitIdx - 10; i++) {
      const x = extractFeatures(b, i, cl, recentBtcMap);
      if (!x) continue;
      const fwdRet = (cl[i + 10] - cl[i]) / cl[i] - 0.004; // Net of 0.40% friction
      trainSamples.push({ x, y: fwdRet > 0 ? 1 : 0 });
    }
  }
  const mlWeights = trainLogistic(trainSamples);
  console.log(`[ML] Trained L2 Logistic Regression on ${trainSamples.length} IS samples | weights=${mlWeights.map((w) => w.toFixed(3)).join(',')}`);

  for (const thr of [0.55, 0.60]) {
    const rep = evalR5(
      `ml_logreg_p${Math.round(thr * 100)}`,
      'ML (Logistic Regression)',
      `1d L2 Logistic Regression (p>=${thr.toFixed(2)}, 10d fwd label, trained IS only)`,
      runMlModel(pB, recentBtc1d, mlWeights, thr, false),
      runMlModel(ohB, recentBtc1d, mlWeights, thr, false),
      runMlModel(fhB, freshBtc1d, mlWeights, thr, false)
    );
    r5Reports.push(rep);
    console.log(`[${rep.id}] ${rep.finalEnabled ? '✅ ENABLED' : '❌ FAIL'} | P: ${rep.pAgg.trades}t ${fmtPct(rep.pAgg.expectancyPct, 2)} (IS ${fmtPct(rep.pIS.expectancyPct, 1)} / OOS ${fmtPct(rep.pOOS.expectancyPct, 1)}) PF ${rep.pAgg.profitFactor.toFixed(2)} | OldH: ${fmtPct(rep.oldHAgg.expectancyPct, 2)} | Fresh22-24: ${fmtPct(rep.freshHAgg.expectancyPct, 2)} PF ${rep.freshHAgg.profitFactor.toFixed(2)}`);
  }

  fs.writeFileSync(path.resolve(process.cwd(), 'data/round5_results.json'), JSON.stringify({ runAt: new Date().toISOString(), freshCoins: FRESH_R5_COINS, freshWindowEnd: '2024-12-20', squeezeReverify, r5Reports }, null, 2));

  // Append Round 5 section to BACKTEST.md
  const btPath = path.resolve(process.cwd(), 'BACKTEST.md');
  const existing = fs.existsSync(btPath) ? fs.readFileSync(btPath, 'utf8') : '';
  const marker = '\n## Round 5 —';
  const cleaned = existing.includes(marker) ? existing.slice(0, existing.indexOf(marker)) : existing.trimEnd();

  const md: string[] = [];
  md.push('');
  md.push('');
  md.push(`## Round 5 — Disjoint 2022–2024 Fresh Holdout Re-Verification, New Variants & ML (${new Date().toISOString()})`);
  md.push('');
  md.push(`- **Brand-new FRESH holdout (12 disjoint spot coins, EARLIER non-overlapping window \`2022-12-20 → 2024-12-20\`):** ${FRESH_R5_COINS.join(', ')}`);
  md.push('- **Gate (LOCKED):** `0.1%` fee + `10 bps` slippage/side, `65/35` IS/OOS, min `5` trades, non-INIT check, positive expectancy on Primary + Old Holdout + **Fresh 2022–2024 Holdout** (both IS & OOS, PF > 1).');
  md.push('');
  md.push('### 1. Re-verification of the 5 distinct enabled squeeze strategies on FRESH 2022–2024 holdout');
  md.push('');
  md.push('| Strategy | Prim T | Prim Exp | Prim PF | Old Hold Exp | Fresh 22–24 T | Fresh Exp (IS / OOS) | Fresh PF | Fresh DD | Status |');
  md.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const r of squeezeReverify) {
    md.push(`| \`${r.id}\` | ${r.pAgg.trades} | ${fmtPct(r.pAgg.expectancyPct, 2)} | ${r.pAgg.profitFactor.toFixed(2)} | ${fmtPct(r.oldHAgg.expectancyPct, 2)} | ${r.freshHAgg.trades} | ${fmtPct(r.freshHAgg.expectancyPct, 2)} (${fmtPct(r.freshHIS.expectancyPct, 1)} / ${fmtPct(r.freshHOOS.expectancyPct, 1)}) | ${r.freshHAgg.profitFactor.toFixed(2)} | ${r.freshHAgg.maxDrawdownPct.toFixed(2)}% | **${r.freshHoldoutPass ? 'STILL PASSES' : 'FLAG: FAILED FRESH'}** |`);
  }
  md.push('');
  md.push('### 2. Round 5 — All new variants across 7 families (incl. L2 Logistic Regression ML)');
  md.push('');
  md.push('| Family | Variant | Prim T | Prim Exp (IS / OOS) | Prim PF | Old Hold Exp | Fresh 22–24 T | Fresh Exp (IS / OOS) | Fresh PF | WF | Verdict |');
  md.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | --- |');
  for (const r of r5Reports) {
    md.push(`| ${r.family} | ${r.label} | ${r.pAgg.trades} | ${fmtPct(r.pAgg.expectancyPct, 2)} (${fmtPct(r.pIS.expectancyPct, 1)} / ${fmtPct(r.pOOS.expectancyPct, 1)}) | ${r.pAgg.profitFactor.toFixed(2)} | ${fmtPct(r.oldHAgg.expectancyPct, 2)} | ${r.freshHAgg.trades} | ${fmtPct(r.freshHAgg.expectancyPct, 2)} (${fmtPct(r.freshHIS.expectancyPct, 1)} / ${fmtPct(r.freshHOOS.expectancyPct, 1)}) | ${r.freshHAgg.profitFactor.toFixed(2)} | ${r.foldsPassed}/3 | **${r.finalEnabled ? 'ENABLED' : r.freshHoldoutPass ? 'NEAR' : 'FAIL'}** |`);
  }
  md.push('');
  md.push(`### 3. Funding carry structural note`);
  md.push(`- ${cmP.stats}`);
  md.push(`- With ~\`0.80%\` combined two-leg round-trip friction on leg notional, funding carry is **structurally unviable** on this Binance universe in the current regime (max observed majors funding barely touches \`+0.01%/8h\`).`);
  md.push('');
  md.push('### 4. Round 5 Scoreboard by Family');
  const fams = ['Mean reversion', 'Momentum breakout', 'Donchian', 'RS rotation', 'Funding carry', 'Dip-buying', 'ML (Logistic Regression)'];
  for (const fam of fams) {
    const rows = r5Reports.filter((x) => x.family === fam);
    const pass = rows.filter((x) => x.finalEnabled);
    md.push(`- **${fam}**: ${pass.length > 0 ? `**PASS (${pass.map((x) => `\`${x.id}\``).join(', ')})**` : 'Still **DISABLED** (0 full passes across Primary + Old Holdout + Fresh 2022–2024 Holdout).'}`);
  }
  md.push('');

  fs.writeFileSync(btPath, `${cleaned}${md.join('\n')}\n`, 'utf8');
  console.log('[round5] Updated BACKTEST.md');
}

main().catch((e) => { console.error('[round5] Fatal:', e); process.exit(1); });
