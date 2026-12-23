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
const FRESH_R5_COINS = [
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
  krutons1h: number | null;
}
interface FoldStat { fold: number; trades: number; expPct: number; pf: number; positive: boolean; }

async function fetchKlines(symbol: string, interval: '1h' | '1d', maxBars: number, endTimeMs?: number): Promise<Candle[]> {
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

async function loadBundles(symbols: string[], endTimeMs?: number): Promise<CoinBundle[]> {
  const out: CoinBundle[] = [];
  for (const s of symbols) {
    const d1 = await fetchKlines(s, '1d', 730, endTimeMs);
    if (d1.length >= 220) out.push({ symbol: s, d1 });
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

function simulateDonchian(bundles: CoinBundle[]): TradeRec[] {
  const warmup = 205;
  const trades: TradeRec[] = [];
  for (const b of bundles) {
    const c = b.d1;
    if (c.length < warmup + 25) continue;
    const cl = c.map((x) => x.close);
    const e200 = ema(cl, 200);
    const splitIdx = warmup + Math.floor((c.length - warmup) * 0.65);

    let open: {
      entryTime: number; entryPrice: number; qty: number; notional: number;
      entryFee: number; entrySlip: number; stopPrice: number; high: number; isInSample: boolean;
    } | null = null;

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
          let ll = Infinity;
          for (let j = i - 10; j < i; j++) ll = Math.min(ll, c[j].low);
          if (bar.close < ll) rawExit = bar.close;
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

      if (cl[i] <= e200[i] || !isBbCompressed(cl, i, 0.30, 5)) continue;
      let hh = -Infinity;
      for (let j = i - 20; j < i; j++) hh = Math.max(hh, c[j].high);
      if (cl[i] <= hh) continue;

      const stopDist = Math.max(atrLast(c.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02);
      if (!Number.isFinite(stopDist) || stopDist <= 0) continue;
      const notional = Math.min(((START_EQUITY * MAX_RISK_PCT) / stopDist) * bar.close, START_EQUITY * MAX_ALLOC_PCT);
      if (notional < 25) continue;
      const fe = bar.close * (1 + SLIP_RATE);
      const qty = notional / fe;
      open = {
        entryTime: bar.time, entryPrice: fe, qty, notional,
        entryFee: notional * FEE_RATE, entrySlip: Math.abs(fe - bar.close) * qty,
        stopPrice: fe - stopDist, high: bar.high, isInSample: i < splitIdx
      };
    }
  }
  return trades.sort((a, b) => a.exitTime - b.exitTime);
}

function toSim(arr: TradeRec[]) {
  return arr.map((t) => ({
    entryTime: t.entryTime, exitTime: t.exitTime, netPnlUsd: t.netPnlUsd,
    netPnlPct: t.netPnlPct, feesUsd: t.feesUsd, slippageUsd: t.slippageUsd, holdingHours: t.holdingHours
  }));
}

function gateCheck(agg: BacktestMetrics, is: BacktestMetrics, oos: BacktestMetrics): boolean {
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

async function main(): Promise<void> {
  console.log('[don-k80] Loading 36 coin bundles (Primary 12, Old Holdout 12, Fresh 2022-24 Holdout 12)...');
  const [pB, ohB, fhB] = await Promise.all([
    loadBundles(PRIMARY_COINS),
    loadBundles(OLD_HOLDOUT_COINS),
    loadBundles(FRESH_R5_COINS, FRESH_END_MS)
  ]);
  console.log(`[don-k80] Loaded (>=220 d1 bars): Primary=${pB.length}, OldHold=${ohB.length}, Fresh22-24=${fhB.length}`);

  const pT = simulateDonchian(pB);
  const ohT = simulateDonchian(ohB);
  const fhT = simulateDonchian(fhB);
  console.log(`[don-k80] Raw trades: Primary=${pT.length}, OldHold=${ohT.length}, Fresh22-24=${fhT.length}`);

  // Fetch exact causal 1h Krutons windows for every unique trade entry
  const unique = new Map<string, { symbol: string; entryTime: number; d1: Candle[] }>();
  for (const [grp, bundles] of [[pT, pB], [ohT, ohB], [fhT, fhB]] as const) {
    for (const t of grp) {
      const key = `${t.symbol}:${t.entryTime}`;
      if (!unique.has(key)) {
        const b = bundles.find((x) => x.symbol === t.symbol);
        if (b) unique.set(key, { symbol: t.symbol, entryTime: t.entryTime, d1: b.d1 });
      }
    }
  }
  console.log(`[don-k80] Fetching exact causal 1h Krutons windows for ${unique.size} unique Donchian entries...`);
  const scoreMap = new Map<string, number>();
  const arr = Array.from(unique.entries());
  for (let i = 0; i < arr.length; i += 10) {
    await Promise.all(arr.slice(i, i + 10).map(async ([key, e]) => {
      const h1 = await fetchKlines(e.symbol, '1h', 260, (e.entryTime + 86_399) * 1000);
      if (h1.length < 40) return;
      const dIdx = e.d1.findIndex((x) => x.time === e.entryTime);
      const cur = dIdx >= 0 ? e.d1[dIdx] : null;
      const prev = dIdx >= 1 ? e.d1[dIdx - 1] : null;
      const qv = cur?.quoteVolume ?? h1.slice(-24).reduce((s, c) => s + (c.quoteVolume ?? c.volume * c.close), 0);
      const chg = cur && prev && prev.close > 0 ? ((cur.close - prev.close) / prev.close) * 100 : 0;
      const ind = computeIndicators(h1, { quoteVolume24h: qv, priceChange24h: chg, spreadBps: 8 });
      if (!ind) return;
      scoreMap.set(key, scoreKrutons(ind, DEFAULT_KRUTONS_WEIGHTS, 'momentum_breakout').total);
    }));
  }
  for (const grp of [pT, ohT, fhT]) {
    for (const t of grp) {
      const s = scoreMap.get(`${t.symbol}:${t.entryTime}`);
      t.krutons1h = typeof s === 'number' ? s : null;
    }
  }

  const scores = Array.from(scoreMap.values()).sort((a, b) => a - b);
  const kBands = {
    total: scores.length,
    lt40: scores.filter((s) => s < 40).length,
    b40_59: scores.filter((s) => s >= 40 && s < 60).length,
    b60_69: scores.filter((s) => s >= 60 && s < 70).length,
    b70_79: scores.filter((s) => s >= 70 && s < 80).length,
    ge80: scores.filter((s) => s >= 80).length,
    median: scores.length ? scores[Math.floor(scores.length / 2)] : 0,
    max: scores.length ? scores[scores.length - 1] : 0
  };
  console.log('[don-k80] Exact 1h Krutons distribution:', kBands);

  const thresholds = [0, 40, 50, 60, 70, 80];
  const results = thresholds.map((thr) => {
    const f = (xs: TradeRec[]) => (thr === 0 ? xs : xs.filter((t) => t.krutons1h !== null && t.krutons1h >= thr));
    const pF = f(pT), ohF = f(ohT), fhF = f(fhT);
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
    const folds = calcFolds([...pF, ...ohF, ...fhF]);
    const foldsPassed = folds.filter((x) => x.positive).length;

    const primaryPass = gateCheck(pAgg, pIS, pOOS) && ni.trades >= 5 && ni.expectancyPct > 0;
    const oldHoldoutPass = gateCheck(oldHAgg, oldHIS, oldHOOS);
    const freshHoldoutPass = gateCheck(freshHAgg, freshHIS, freshHOOS);
    const passAll = primaryPass && oldHoldoutPass && freshHoldoutPass;
    const fails: string[] = [];
    if (!primaryPass) fails.push(`Primary ${pAgg.trades}t ${fmtPct(pAgg.expectancyPct)} (IS ${fmtPct(pIS.expectancyPct)}/${pIS.trades}t, OOS ${fmtPct(pOOS.expectancyPct)}/${pOOS.trades}t, PF ${pAgg.profitFactor.toFixed(2)}, nonINIT ${fmtPct(ni.expectancyPct)}/${ni.trades}t)`);
    if (!oldHoldoutPass) fails.push(`OldHold ${oldHAgg.trades}t ${fmtPct(oldHAgg.expectancyPct)} (IS ${fmtPct(oldHIS.expectancyPct)}/${oldHIS.trades}t, OOS ${fmtPct(oldHOOS.expectancyPct)}/${oldHOOS.trades}t, PF ${oldHAgg.profitFactor.toFixed(2)})`);
    if (!freshHoldoutPass) fails.push(`Fresh22-24 ${freshHAgg.trades}t ${fmtPct(freshHAgg.expectancyPct)} (IS ${fmtPct(freshHIS.expectancyPct)}/${freshHIS.trades}t, OOS ${fmtPct(freshHOOS.expectancyPct)}/${freshHOOS.trades}t, PF ${freshHAgg.profitFactor.toFixed(2)})`);

    const passReason = passAll ? `PASS ALL GATES (WF ${foldsPassed}/3)` : `FAIL: ${fails.join('; ')}`;
    console.log(
      `  K>=${String(thr).padEnd(2)}: P ${pAgg.trades}t ${fmtPct(pAgg.expectancyPct)} (IS ${fmtPct(pIS.expectancyPct)}/OOS ${fmtPct(pOOS.expectancyPct)}) PF ${pAgg.profitFactor.toFixed(2)} | OH ${oldHAgg.trades}t ${fmtPct(oldHAgg.expectancyPct)} PF ${oldHAgg.profitFactor.toFixed(2)} | FH ${freshHAgg.trades}t ${fmtPct(freshHAgg.expectancyPct)} (IS ${fmtPct(freshHIS.expectancyPct)}/OOS ${fmtPct(freshHOOS.expectancyPct)}) PF ${freshHAgg.profitFactor.toFixed(2)} | WF ${foldsPassed}/3 -> ${passAll ? 'PASS' : 'FAIL'}`
    );
    return {
      threshold: thr, pAgg, pIS, pOOS, niTrades: ni.trades, niExpPct: ni.expectancyPct,
      oldHAgg, oldHIS, oldHOOS, freshHAgg, freshHIS, freshHOOS,
      folds, foldsPassed, primaryPass, oldHoldoutPass, freshHoldoutPass, passAll, passReason
    };
  });

  const outPath = path.resolve(process.cwd(), 'data/don_k80_reval_results.json');
  fs.writeFileSync(outPath, JSON.stringify({
    runAt: new Date().toISOString(),
    id: 'don_r5_1d_20_10_bb_ema200',
    label: '1d Donchian(20/10) from BB<=30th + close>EMA200, 2.5x ATR trail',
    feeRate: FEE_RATE,
    slipRate: SLIP_RATE,
    scoringMethod: 'Exact causal 260-bar 1h Binance klines ending at entry day close, scoreKrutons(..., DEFAULT_KRUTONS_WEIGHTS, "momentum_breakout")',
    kBands,
    results
  }, null, 2));
  console.log(`[don-k80] Saved results to ${outPath}`);
}

main().catch((e) => { console.error('[don-k80] Fatal:', e); process.exit(1); });
