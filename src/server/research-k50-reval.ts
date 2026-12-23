import fs from 'fs';
import path from 'path';
import type { BacktestMetrics, Candle, StrategyId } from '../shared/types';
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
const FRESH_R5_COINS = [
  'ADAUSDT', 'LINKUSDT', 'ATOMUSDT', 'DOTUSDT', 'LTCUSDT', 'BCHUSDT',
  'XRPUSDT', 'UNIUSDT', 'AAVEUSDT', 'OPUSDT', 'FETUSDT', 'INJUSDT'
];
const FRESH_END_MS = Date.parse('2024-12-20T00:00:00Z');

interface CoinBundle { symbol: string; d1: Candle[]; h4: Candle[]; }
interface SqueezeSpecDef { id: StrategyId; label: string; bbPct: number; minVol: number; req4hUp: boolean; }

const SPECS: SqueezeSpecDef[] = [
  { id: 'squeeze_conf_1d_4h_uptrend', label: 'Squeeze 1d + 4h uptrend', bbPct: 0.30, minVol: 0, req4hUp: true },
  { id: 'squeeze_1d_bb30_atr25', label: 'Squeeze 1d (BB<=30, 2.5x ATR)', bbPct: 0.30, minVol: 0, req4hUp: false },
  { id: 'squeeze_conf_1d_4h_up_vol', label: 'Squeeze 1d + 4h uptrend + vol>=1.25x', bbPct: 0.30, minVol: 1.25, req4hUp: true },
  { id: 'scan_squeeze_vol_1d_125', label: 'Squeeze scanner 1d (BB<=35, vol>=1.25x)', bbPct: 0.35, minVol: 1.25, req4hUp: false },
  { id: 'scan_squeeze_vol_1d_150', label: 'Squeeze scanner 1d (BB<=30, vol>=1.50x)', bbPct: 0.30, minVol: 1.50, req4hUp: false }
];

interface TradeRec {
  symbol: string; entryTime: number; exitTime: number; netPnlUsd: number; netPnlPct: number;
  feesUsd: number; slippageUsd: number; holdingHours: number; isInSample: boolean; krutons1h: number | null;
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

async function loadBundles(symbols: string[], endTimeMs?: number): Promise<CoinBundle[]> {
  const out: CoinBundle[] = [];
  for (const s of symbols) {
    const [d1, h4] = await Promise.all([fetchKlines(s, '1d', 730, endTimeMs), fetchKlines(s, '4h', 2200, endTimeMs)]);
    if (d1.length >= 120) out.push({ symbol: s, d1, h4 });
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

function simulateRaw(bundles: CoinBundle[], spec: SqueezeSpecDef): TradeRec[] {
  const warmup = 85;
  const trades: TradeRec[] = [];
  for (const b of bundles) {
    const c = b.d1;
    if (c.length < warmup + 25) continue;
    const cl = c.map((x) => x.close);
    const splitIdx = warmup + Math.floor((c.length - warmup) * 0.65);
    let open: { entryTime: number; entryPrice: number; qty: number; notional: number; entryFee: number; entrySlip: number; stopPrice: number; high: number; isInSample: boolean } | null = null;
    for (let i = warmup; i < c.length; i++) {
      const bar = c[i];
      if (open) {
        let rawExit: number | null = null;
        if (bar.low <= open.stopPrice) rawExit = open.stopPrice;
        else {
          if (bar.high > open.high) open.high = bar.high;
          const a = atrLast(c.slice(Math.max(0, i - 20), i + 1), 14);
          const tr = open.high - a * 2.5;
          if (tr > open.stopPrice) open.stopPrice = tr;
          if (cl[i] < smaLast(cl.slice(i - 19, i + 1), 20)) rawExit = bar.close;
        }
        if (rawExit !== null) {
          const fx = rawExit * (1 - SLIP_RATE);
          const ef = fx * open.qty * FEE_RATE;
          const net = (fx - open.entryPrice) * open.qty - open.entryFee - ef;
          trades.push({
            symbol: b.symbol, entryTime: open.entryTime, exitTime: bar.time,
            netPnlUsd: net, netPnlPct: (net / open.notional) * 100,
            feesUsd: open.entryFee + ef, slippageUsd: open.entrySlip + Math.abs(rawExit - fx) * open.qty,
            holdingHours: (bar.time - open.entryTime) / 3600, isInSample: open.isInSample, krutons1h: null
          });
          open = null;
        }
        continue;
      }
      const m = smaLast(cl.slice(i - 19, i + 1), 20), sd = stdDevLast(cl.slice(i - 19, i + 1), 20, m);
      if (!(cl[i] > m + 2 * sd && cl[i - 1] <= m + 2 * sd)) continue;
      if (!isBbCompressed(cl, i, spec.bbPct, 5)) continue;
      if (spec.minVol > 0) {
        const av = smaLast(b.d1.slice(i - 20, i).map((x) => x.volume), 20);
        if (av > 0 && b.d1[i].volume < av * spec.minVol) continue;
      }
      if (spec.req4hUp) {
        const tEnd = b.d1[i].time + 86_399;
        let hi = -1;
        for (let k = 0; k < b.h4.length; k++) if (b.h4[k].time <= tEnd) hi = k; else break;
        if (hi < 205) continue;
        const hc = b.h4.slice(0, hi + 1).map((x) => x.close);
        const e50 = ema(hc, 50), e200 = ema(hc, 200);
        if (!(hc[hi] > e50[hi] && e50[hi] > e200[hi])) continue;
      }
      const stopDist = Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02);
      if (!Number.isFinite(stopDist) || stopDist <= 0) continue;
      const notional = Math.min(((START_EQUITY * MAX_RISK_PCT) / stopDist) * bar.close, START_EQUITY * MAX_ALLOC_PCT);
      if (notional < 25) continue;
      const fe = bar.close * (1 + SLIP_RATE);
      const qty = notional / fe;
      open = { entryTime: bar.time, entryPrice: fe, qty, notional, entryFee: notional * FEE_RATE, entrySlip: Math.abs(fe - bar.close) * qty, stopPrice: fe - stopDist, high: bar.high, isInSample: i < splitIdx };
    }
  }
  return trades.sort((a, b) => a.exitTime - b.exitTime);
}

function toSim(arr: TradeRec[]) {
  return arr.map((t) => ({ entryTime: t.entryTime, exitTime: t.exitTime, netPnlUsd: t.netPnlUsd, netPnlPct: t.netPnlPct, feesUsd: t.feesUsd, slippageUsd: t.slippageUsd, holdingHours: t.holdingHours }));
}

function gateCheck(agg: BacktestMetrics, is: BacktestMetrics, oos: BacktestMetrics): boolean {
  return agg.trades >= 5 && agg.expectancyPct > 0 && agg.profitFactor > 1 && is.trades > 0 && is.expectancyPct > 0 && oos.trades > 0 && oos.expectancyPct > 0;
}

function fmtPct(n: number): string {
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;
}

async function main(): Promise<void> {
  console.log('[k50-reval] Loading 36 coin bundles...');
  const [pB, ohB, fhB] = await Promise.all([
    loadBundles(PRIMARY_COINS),
    loadBundles(OLD_HOLDOUT_COINS),
    loadBundles(FRESH_R5_COINS, FRESH_END_MS)
  ]);

  const rawByStrat: Record<string, { p: TradeRec[]; oh: TradeRec[]; fh: TradeRec[] }> = {};
  const unique = new Map<string, { symbol: string; entryTime: number; d1: Candle[] }>();
  for (const spec of SPECS) {
    const p = simulateRaw(pB, spec), oh = simulateRaw(ohB, spec), fh = simulateRaw(fhB, spec);
    rawByStrat[spec.id] = { p, oh, fh };
    for (const [grp, bundles] of [[p, pB], [oh, ohB], [fh, fhB]] as const) {
      for (const t of grp) {
        const key = `${t.symbol}:${t.entryTime}`;
        if (!unique.has(key)) {
          const b = bundles.find((x) => x.symbol === t.symbol);
          if (b) unique.set(key, { symbol: t.symbol, entryTime: t.entryTime, d1: b.d1 });
        }
      }
    }
  }

  console.log(`[k50-reval] Scoring ${unique.size} unique entries on exact causal 1h bars...`);
  const scoreMap = new Map<string, number>();
  const arr = Array.from(unique.entries());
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
      scoreMap.set(key, scoreKrutons(ind, DEFAULT_KRUTONS_WEIGHTS, 'momentum_breakout').total);
    }));
  }

  for (const spec of SPECS) {
    const g = rawByStrat[spec.id];
    for (const grp of [g.p, g.oh, g.fh]) {
      for (const t of grp) {
        const s = scoreMap.get(`${t.symbol}:${t.entryTime}`);
        t.krutons1h = typeof s === 'number' ? s : null;
      }
    }
  }

  const reports = SPECS.map((spec) => {
    const g = rawByStrat[spec.id];
    const filt = (xs: TradeRec[]) => xs.filter((t) => t.krutons1h !== null && t.krutons1h >= 50);
    const pF = filt(g.p), ohF = filt(g.oh), fhF = filt(g.fh);
    const pAgg = computeMetrics(toSim(pF), START_EQUITY);
    const pIS = computeMetrics(toSim(pF.filter((t) => t.isInSample)), START_EQUITY);
    const pOOS = computeMetrics(toSim(pF.filter((t) => !t.isInSample)), START_EQUITY);
    const ni = computeMetrics(toSim(pF.filter((t) => t.symbol !== 'INITUSDT')), START_EQUITY);
    const oldHAgg = computeMetrics(toSim(ohF), START_EQUITY);
    const oldHIS = computeMetrics(toSim(ohF.filter((t) => t.isInSample)), START_EQUITY);
    const oldHOOS = computeMetrics(toSim(ohF.filter((t) => !t.isInSample)), START_EQUITY);
    const freshHAgg = computeMetrics(toSim(fhF), START_EQUITY);
    const freshHIS = computeMetrics(toSim(fhF.filter((t) => t.isInSample)), START_EQUITY);
    const freshHOOS = computeMetrics(toSim(fhF.filter((t) => !t.isInSample)), START_EQUITY);

    const primaryPass = gateCheck(pAgg, pIS, pOOS) && ni.trades >= 5 && ni.expectancyPct > 0;
    const oldHoldoutPass = gateCheck(oldHAgg, oldHIS, oldHOOS);
    const freshHoldoutPass = gateCheck(freshHAgg, freshHIS, freshHOOS);
    const passAll = primaryPass && oldHoldoutPass && freshHoldoutPass;
    const fails: string[] = [];
    if (!primaryPass) fails.push(`Primary ${pAgg.trades}t ${fmtPct(pAgg.expectancyPct)} (IS ${fmtPct(pIS.expectancyPct)}/OOS ${fmtPct(pOOS.expectancyPct)})`);
    if (!oldHoldoutPass) fails.push(`OldHold ${oldHAgg.trades}t ${fmtPct(oldHAgg.expectancyPct)} (IS ${fmtPct(oldHIS.expectancyPct)}/OOS ${fmtPct(oldHOOS.expectancyPct)})`);
    if (!freshHoldoutPass) fails.push(`Fresh22-24 ${freshHAgg.trades}t ${fmtPct(freshHAgg.expectancyPct)} (IS ${fmtPct(freshHIS.expectancyPct)}/${freshHIS.trades}t, OOS ${fmtPct(freshHOOS.expectancyPct)}/${freshHOOS.trades}t)`);
    const passReason = passAll ? 'PASS ALL GATES at K>=50' : `FAIL: ${fails.join('; ')}`;

    console.log(`[${spec.id}] K>=50: P ${pAgg.trades}t ${fmtPct(pAgg.expectancyPct)} (IS ${fmtPct(pIS.expectancyPct)}/OOS ${fmtPct(pOOS.expectancyPct)}) PF ${pAgg.profitFactor.toFixed(2)} | OH ${oldHAgg.trades}t ${fmtPct(oldHAgg.expectancyPct)} PF ${oldHAgg.profitFactor.toFixed(2)} | FH ${freshHAgg.trades}t ${fmtPct(freshHAgg.expectancyPct)} (IS ${fmtPct(freshHIS.expectancyPct)}/OOS ${fmtPct(freshHOOS.expectancyPct)}) PF ${freshHAgg.profitFactor.toFixed(2)} -> ${passAll ? 'PASS' : 'FAIL'}`);
    return { id: spec.id, label: spec.label, threshold: 50, pAgg, pIS, pOOS, niTrades: ni.trades, niExpPct: ni.expectancyPct, oldHAgg, oldHIS, oldHOOS, freshHAgg, freshHIS, freshHOOS, primaryPass, oldHoldoutPass, freshHoldoutPass, passAll, passReason };
  });

  const outPath = path.resolve(process.cwd(), 'data/k50_reval_results.json');
  fs.writeFileSync(outPath, JSON.stringify({ runAt: new Date().toISOString(), thresholdTested: 50, feeRate: FEE_RATE, slipRate: SLIP_RATE, reports }, null, 2));
  console.log(`[k50-reval] Saved results to ${outPath}`);
}

main().catch((e) => { console.error('[k50-reval] Fatal:', e); process.exit(1); });
