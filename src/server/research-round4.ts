import fs from 'fs';
import path from 'path';
import type { BacktestMetrics, Candle } from '../shared/types';
import { computeMetrics } from './backtester';
import { atrLast, ema, round, smaLast, stdDevLast } from './indicators';

type Tf = '4h' | '1d';

const FEE_RATE = 0.001; // 0.1% per side (LOCKED)
const SLIP_RATE = 0.001; // 10 bps per side (LOCKED)
const START_EQUITY = 10_000;
const MAX_RISK_PCT = 0.02;
const MAX_ALLOC_PCT = 0.25;

const PRIMARY_COINS = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'PNUTUSDT', 'MIRAUSDT', 'BMTUSDT',
  'HOMEUSDT', 'BANKUSDT', 'INITUSDT', 'LAYERUSDT', 'GTCUSDT', 'MEMEUSDT'
];
const CLEAN_HOLDOUT_COINS = [
  'ZKCUSDT', 'STOUSDT', 'KATUSDT', 'ZECUSDT', 'RESOLVUSDT', 'GALAUSDT',
  'WLDUSDT', 'EULUSDT', 'SUIUSDT', 'NEARUSDT', 'DOGEUSDT', 'AVAXUSDT'
];

interface CoinData { symbol: string; candles: Candle[]; }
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
interface CoinSummary {
  symbol: string;
  bars: number;
  agg: BacktestMetrics;
  is: BacktestMetrics;
  oos: BacktestMetrics;
}
interface FoldStat {
  fold: number;
  trades: number;
  expectancyPct: number;
  pf: number;
  positive: boolean;
}
interface R4Report {
  id: string;
  kind: 'near_passer' | 'rescue_fix';
  family: string;
  label: string;
  timeframe: Tf;
  pAgg: BacktestMetrics;
  pIS: BacktestMetrics;
  pOOS: BacktestMetrics;
  niTrades: number;
  niExpPct: number;
  hAgg: BacktestMetrics;
  hIS: BacktestMetrics;
  hOOS: BacktestMetrics;
  gatePass: boolean;
  folds: FoldStat[];
  foldsPassed: number; // out of 3
  finalEnabled: boolean;
  verdict: string;
  primaryPerCoin: CoinSummary[];
  holdoutPerCoin: CoinSummary[];
}

// ---------- Helpers ----------

function computeHurst(closes: number[]): number {
  if (closes.length < 48) return 0.5;
  const rets: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const n = rets.length;
  if (n < 32) return 0.5;
  const lags = [8, 16, 32, Math.floor(n / 2)].filter((l, i, arr) => l >= 8 && l <= n && arr.indexOf(l) === i);
  const lx: number[] = [];
  const ly: number[] = [];
  for (const lag of lags) {
    const chunks = Math.floor(n / lag);
    let rsSum = 0, rsCnt = 0;
    for (let c = 0; c < chunks; c++) {
      const seg = rets.slice(c * lag, (c + 1) * lag);
      const mean = seg.reduce((s, v) => s + v, 0) / lag;
      let cum = 0, mx = -Infinity, mn = Infinity, vs = 0;
      for (const v of seg) {
        const d = v - mean;
        cum += d;
        if (cum > mx) mx = cum;
        if (cum < mn) mn = cum;
        vs += d * d;
      }
      const sd = Math.sqrt(vs / lag);
      if (sd > 0) { rsSum += (mx - mn) / sd; rsCnt++; }
    }
    if (rsCnt > 0 && rsSum > 0) { lx.push(Math.log(lag)); ly.push(Math.log(rsSum / rsCnt)); }
  }
  if (lx.length < 2) return 0.5;
  const mx = lx.reduce((s, v) => s + v, 0) / lx.length;
  const my = ly.reduce((s, v) => s + v, 0) / ly.length;
  let num = 0, den = 0;
  for (let i = 0; i < lx.length; i++) { num += (lx[i] - mx) * (ly[i] - my); den += (lx[i] - mx) ** 2; }
  return den > 0 ? Math.max(0.05, Math.min(0.95, num / den)) : 0.5;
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

async function fetchKlines(symbol: string, interval: Tf, maxBars: number): Promise<Candle[]> {
  const out: Candle[] = [];
  let endTime: number | undefined;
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
  const minT = sorted[0].exitTime;
  const maxT = sorted[sorted.length - 1].exitTime;
  const span = Math.max(1, maxT - minT);
  const out: FoldStat[] = [];
  for (let f = 0; f < 3; f++) {
    const s = minT + (span * f) / 3;
    const e = minT + (span * (f + 1)) / 3;
    const slice = sorted.filter((t) => (f === 2 ? t.exitTime >= s && t.exitTime <= e : t.exitTime >= s && t.exitTime < e));
    const m = computeMetrics(toSim(slice), START_EQUITY);
    out.push({
      fold: f + 1,
      trades: m.trades,
      expectancyPct: m.expectancyPct,
      pf: m.profitFactor,
      positive: m.trades > 0 && m.expectancyPct > 0
    });
  }
  return out;
}

function summarize(coins: CoinData[], trades: TradeRec[]): CoinSummary[] {
  return coins.map((cd) => {
    const ct = trades.filter((t) => t.symbol === cd.symbol);
    return {
      symbol: cd.symbol, bars: cd.candles.length,
      agg: computeMetrics(toSim(ct), START_EQUITY),
      is: computeMetrics(toSim(ct.filter((t) => t.isInSample)), START_EQUITY),
      oos: computeMetrics(toSim(ct.filter((t) => !t.isInSample)), START_EQUITY)
    };
  });
}

function evalR4(params: {
  id: string;
  kind: R4Report['kind'];
  family: string;
  label: string;
  timeframe: Tf;
  pCoins: CoinData[];
  hCoins: CoinData[];
  pTrades: TradeRec[];
  hTrades: TradeRec[];
}): R4Report {
  const pAgg = computeMetrics(toSim(params.pTrades), START_EQUITY);
  const pIS = computeMetrics(toSim(params.pTrades.filter((t) => t.isInSample)), START_EQUITY);
  const pOOS = computeMetrics(toSim(params.pTrades.filter((t) => !t.isInSample)), START_EQUITY);
  const ni = params.pTrades.filter((t) => t.symbol !== 'INITUSDT');
  const niAgg = computeMetrics(toSim(ni), START_EQUITY);
  const hAgg = computeMetrics(toSim(params.hTrades), START_EQUITY);
  const hIS = computeMetrics(toSim(params.hTrades.filter((t) => t.isInSample)), START_EQUITY);
  const hOOS = computeMetrics(toSim(params.hTrades.filter((t) => !t.isInSample)), START_EQUITY);

  const pPass = strictPass(pAgg, pIS, pOOS);
  const niPass = niAgg.trades >= 5 && niAgg.expectancyPct > 0;
  const hPass = strictPass(hAgg, hIS, hOOS);
  const gatePass = pPass && niPass && hPass;

  const folds = calcFolds([...params.pTrades, ...params.hTrades]);
  const foldsPassed = folds.filter((f) => f.positive).length;
  const all3Folds = folds.length === 3 && foldsPassed === 3;
  const finalEnabled = gatePass && all3Folds;

  let verdict: string;
  if (finalEnabled) {
    verdict = `ENABLED: Passed ALL 7 locked gates AND 3/3 walk-forward folds!`;
  } else if (gatePass && !all3Folds) {
    verdict = `REJECTED (regime luck): Passed locked gate, but only ${foldsPassed}/3 walk-forward folds positive.`;
  } else {
    const reasons: string[] = [];
    if (!pPass) reasons.push(`primary failed (agg ${pAgg.expectancyPct.toFixed(2)}%, IS ${pIS.expectancyPct.toFixed(2)}%, OOS ${pOOS.expectancyPct.toFixed(2)}%, PF ${pAgg.profitFactor.toFixed(2)})`);
    if (!niPass) reasons.push(`non-INIT failed (${niAgg.expectancyPct.toFixed(2)}%, ${niAgg.trades}t)`);
    if (!hPass) reasons.push(`holdout failed (agg ${hAgg.expectancyPct.toFixed(2)}%, IS ${hIS.expectancyPct.toFixed(2)}%, OOS ${hOOS.expectancyPct.toFixed(2)}%)`);
    if (!all3Folds) reasons.push(`WF ${foldsPassed}/3 folds positive`);
    verdict = `REJECTED (regime luck / gate fail): ${reasons.join('; ')}.`;
  }

  return {
    id: params.id, kind: params.kind, family: params.family, label: params.label, timeframe: params.timeframe,
    pAgg, pIS, pOOS, niTrades: niAgg.trades, niExpPct: niAgg.expectancyPct,
    hAgg, hIS, hOOS, gatePass, folds, foldsPassed, finalEnabled, verdict,
    primaryPerCoin: summarize(params.pCoins, params.pTrades),
    holdoutPerCoin: summarize(params.hCoins, params.hTrades)
  };
}

// ---------- Rule Simulator ----------

interface RuleDef {
  warmup: number;
  trailAtrMult: number;
  shouldEnter: (cd: CoinData, i: number, closes: number[], e200: number[]) => { enter: boolean; stopDist: number };
  shouldExit: (cd: CoinData, i: number, closes: number[]) => boolean;
}

function runRule(coins: CoinData[], rule: RuleDef): TradeRec[] {
  const trades: TradeRec[] = [];
  for (const cd of coins) {
    const c = cd.candles;
    if (c.length < rule.warmup + 25) continue;
    const closes = c.map((x) => x.close);
    const e200 = ema(closes, 200);
    const splitIdx = rule.warmup + Math.floor((c.length - rule.warmup) * 0.65);

    let open: {
      entryTime: number; entryPrice: number; qty: number; notional: number;
      entryFee: number; entrySlip: number; stopPrice: number; high: number; isInSample: boolean;
    } | null = null;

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
          if (rule.shouldExit(cd, i, closes)) rawExit = bar.close;
        }
        if (rawExit !== null) {
          const fillExit = rawExit * (1 - SLIP_RATE);
          const exitFee = fillExit * open.qty * FEE_RATE;
          const netPnlUsd = (fillExit - open.entryPrice) * open.qty - open.entryFee - exitFee;
          trades.push({
            symbol: cd.symbol, entryTime: open.entryTime, exitTime: bar.time,
            netPnlUsd, netPnlPct: (netPnlUsd / open.notional) * 100,
            feesUsd: open.entryFee + exitFee, slippageUsd: open.entrySlip + Math.abs(rawExit - fillExit) * open.qty,
            holdingHours: (bar.time - open.entryTime) / 3600, isInSample: open.isInSample
          });
          open = null;
        }
        continue;
      }
      const sig = rule.shouldEnter(cd, i, closes, e200);
      if (!sig.enter || !Number.isFinite(sig.stopDist) || sig.stopDist <= 0) continue;
      const notional = Math.min(((START_EQUITY * MAX_RISK_PCT) / sig.stopDist) * bar.close, START_EQUITY * MAX_ALLOC_PCT);
      if (notional < 25) continue;
      const fillEntry = bar.close * (1 + SLIP_RATE);
      const qty = notional / fillEntry;
      open = {
        entryTime: bar.time, entryPrice: fillEntry, qty, notional,
        entryFee: notional * FEE_RATE, entrySlip: Math.abs(fillEntry - bar.close) * qty,
        stopPrice: fillEntry - sig.stopDist, high: bar.high, isInSample: i < splitIdx
      };
    }
  }
  return trades.sort((a, b) => a.exitTime - b.exitTime);
}

// ---------- Rotation Simulator ----------

function runRotation(opts: {
  coins: CoinData[];
  btcCandles: Candle[];
  lookbackDays: number;
  rebalanceDays: number;
  topN: number;
  btcMaPeriod: number;
}): TradeRec[] {
  const btcCloses = opts.btcCandles.map((c) => c.close);
  const btcOn = new Map<number, boolean>();
  for (let i = opts.btcMaPeriod; i < opts.btcCandles.length; i++) {
    const m = smaLast(btcCloses.slice(i - opts.btcMaPeriod + 1, i + 1), opts.btcMaPeriod);
    btcOn.set(opts.btcCandles[i].time, btcCloses[i] > m);
  }
  const timeSet = new Set<number>();
  const maps = new Map<string, Map<number, { c: Candle; atr: number }>>();
  for (const cd of opts.coins) {
    const mp = new Map<number, { c: Candle; atr: number }>();
    for (let i = 0; i < cd.candles.length; i++) {
      const a = i >= 15 ? atrLast(cd.candles.slice(Math.max(0, i - 16), i + 1), 14) : cd.candles[i].close * 0.04;
      mp.set(cd.candles[i].time, { c: cd.candles[i], atr: a });
      if (btcOn.has(cd.candles[i].time)) timeSet.add(cd.candles[i].time);
    }
    maps.set(cd.symbol, mp);
  }
  const timeline = Array.from(timeSet).sort((a, b) => a - b);
  const warmup = Math.max(opts.lookbackDays + 5, 95);
  const splitIdx = warmup + Math.floor((timeline.length - warmup) * 0.65);
  const slotUsd = Math.min(MAX_ALLOC_PCT, 0.9 / opts.topN) * START_EQUITY;

  const held = new Map<string, { entryTime: number; entryPrice: number; qty: number; notional: number; entryFee: number; entrySlip: number; isInSample: boolean }>();
  const trades: TradeRec[] = [];

  for (let i = warmup; i < timeline.length; i += opts.rebalanceDays) {
    const t = timeline[i];
    const tp = timeline[i - opts.lookbackDays];
    const target = new Set<string>();
    if (btcOn.get(t) === true) {
      const scored: Array<{ sym: string; s: number }> = [];
      for (const cd of opts.coins) {
        const cur = maps.get(cd.symbol)!.get(t);
        const prv = maps.get(cd.symbol)!.get(tp);
        if (!cur || !prv || prv.c.close <= 0 || cur.atr <= 0) continue;
        const qv = cur.c.quoteVolume ?? cur.c.volume * cur.c.close;
        if (qv < 2_000_000) continue;
        const score = (cur.c.close - prv.c.close) / cur.atr;
        if (score > 0) scored.push({ sym: cd.symbol, s: score });
      }
      scored.sort((a, b) => b.s - a.s);
      for (const x of scored.slice(0, opts.topN)) target.add(x.sym);
    }

    for (const [sym, pos] of Array.from(held.entries())) {
      if (!target.has(sym)) {
        const rx = maps.get(sym)?.get(t)?.c.close ?? pos.entryPrice;
        const fx = rx * (1 - SLIP_RATE);
        const ef = fx * pos.qty * FEE_RATE;
        const net = (fx - pos.entryPrice) * pos.qty - pos.entryFee - ef;
        trades.push({
          symbol: sym, entryTime: pos.entryTime, exitTime: t, netPnlUsd: net, netPnlPct: (net / pos.notional) * 100,
          feesUsd: pos.entryFee + ef, slippageUsd: pos.entrySlip + Math.abs(rx - fx) * pos.qty,
          holdingHours: (t - pos.entryTime) / 3600, isInSample: pos.isInSample
        });
        held.delete(sym);
      }
    }
    for (const sym of target) {
      if (held.has(sym)) continue;
      const re = maps.get(sym)?.get(t)?.c.close;
      if (!re || re <= 0) continue;
      const fe = re * (1 + SLIP_RATE);
      const qty = slotUsd / fe;
      held.set(sym, {
        entryTime: t, entryPrice: fe, qty, notional: slotUsd, entryFee: slotUsd * FEE_RATE,
        entrySlip: Math.abs(fe - re) * qty, isInSample: i < splitIdx
      });
    }
  }
  const tEnd = timeline[timeline.length - 1];
  if (tEnd) {
    for (const [sym, pos] of Array.from(held.entries())) {
      const rx = maps.get(sym)?.get(tEnd)?.c.close ?? pos.entryPrice;
      const fx = rx * (1 - SLIP_RATE);
      const ef = fx * pos.qty * FEE_RATE;
      const net = (fx - pos.entryPrice) * pos.qty - pos.entryFee - ef;
      trades.push({
        symbol: sym, entryTime: pos.entryTime, exitTime: tEnd, netPnlUsd: net, netPnlPct: (net / pos.notional) * 100,
        feesUsd: pos.entryFee + ef, slippageUsd: pos.entrySlip + Math.abs(rx - fx) * pos.qty,
        holdingHours: (tEnd - pos.entryTime) / 3600, isInSample: pos.isInSample
      });
    }
  }
  return trades.sort((a, b) => a.exitTime - b.exitTime);
}

function makeBtc200Map(btc1d: Candle[]): Map<number, boolean> {
  const closes = btc1d.map((c) => c.close);
  const out = new Map<number, boolean>();
  for (let i = 200; i < btc1d.length; i++) {
    out.set(btc1d[i].time, closes[i] > smaLast(closes.slice(i - 199, i + 1), 200));
  }
  return out;
}

function isRiskOn(map: Map<number, boolean>, tSec: number): boolean {
  let bestT = -1, ok = false;
  for (const [t, v] of map.entries()) if (t <= tSec && t > bestT) { bestT = t; ok = v; }
  return bestT > 0 && ok;
}

function fmtPct(v: number, d = 2): string { return `${v >= 0 ? '+' : ''}${v.toFixed(d)}%`; }

async function load(syms: string[], tf: Tf, bars: number): Promise<CoinData[]> {
  return (await Promise.all(syms.map(async (s) => ({ symbol: s, candles: await fetchKlines(s, tf, bars) }))))
    .filter((x) => x.candles.length >= (tf === '1d' ? 120 : 260));
}

async function main() {
  console.log('[round4] Loading 1d (~2y) and 4h (~1y) for Primary 12 & Clean Holdout 12...');
  const [p1d, h1d, p4h, h4h] = await Promise.all([
    load(PRIMARY_COINS, '1d', 730),
    load(CLEAN_HOLDOUT_COINS, '1d', 730),
    load(PRIMARY_COINS, '4h', 2200),
    load(CLEAN_HOLDOUT_COINS, '4h', 2200)
  ]);
  const btc1d = p1d.find((c) => c.symbol === 'BTCUSDT')!.candles;
  const btc200 = makeBtc200Map(btc1d);

  const reports: R4Report[] = [];
  const log = (r: R4Report) => {
    reports.push(r);
    const fsStr = r.folds.map((f) => `F${f.fold}:${f.trades}t ${fmtPct(f.expectancyPct, 1)}${f.positive ? '✓' : '✗'}`).join(' ');
    console.log(
      `[${r.id}] ${r.finalEnabled ? '✅ ENABLED' : '❌ REJECTED'} | ${fsStr} | ` +
      `P: ${r.pAgg.trades}t ${fmtPct(r.pAgg.expectancyPct, 2)} (IS ${fmtPct(r.pIS.expectancyPct, 2)} / OOS ${fmtPct(r.pOOS.expectancyPct, 2)}) PF ${r.pAgg.profitFactor.toFixed(2)} | ` +
      `NI ${fmtPct(r.niExpPct, 2)}(${r.niTrades}t) | H: ${r.hAgg.trades}t ${fmtPct(r.hAgg.expectancyPct, 2)} (IS ${fmtPct(r.hIS.expectancyPct, 2)} / OOS ${fmtPct(r.hOOS.expectancyPct, 2)})`
    );
  };

  const test = (id: string, kind: R4Report['kind'], family: string, label: string, tf: Tf, rule: RuleDef) => {
    const pC = tf === '1d' ? p1d : p4h;
    const hC = tf === '1d' ? h1d : h4h;
    log(evalR4({ id, kind, family, label, timeframe: tf, pCoins: pC, hCoins: hC, pTrades: runRule(pC, rule), hTrades: runRule(hC, rule) }));
  };

  const testRot = (id: string, kind: R4Report['kind'], label: string, lb: number, reb: number, topN: number, ma: number) => {
    log(evalR4({
      id, kind, family: 'RS rotation', label, timeframe: '1d', pCoins: p1d, hCoins: h1d,
      pTrades: runRotation({ coins: p1d, btcCandles: btc1d, lookbackDays: lb, rebalanceDays: reb, topN, btcMaPeriod: ma }),
      hTrades: runRotation({ coins: h1d, btcCandles: btc1d, lookbackDays: lb, rebalanceDays: reb, topN, btcMaPeriod: ma })
    }));
  };

  // ========== PART 1: ALL 12 NEAR-PASSERS (Strict 3-fold WF Check) ==========
  test('mr_1d_hurst_z22_bb', 'near_passer', 'Mean reversion', '1d Hurst<0.5 + z<=-2.2 (exit BB mid)', '1d', {
    warmup: 105, trailAtrMult: 0,
    shouldEnter: (cd, i, cl) => {
      const m = smaLast(cl.slice(i - 19, i + 1), 20), sd = stdDevLast(cl.slice(i - 19, i + 1), 20, m);
      if (sd <= 0 || (cl[i] - m) / sd > -2.2) return { enter: false, stopDist: 0 };
      if (computeHurst(cl.slice(Math.max(0, i - 99), i + 1)) >= 0.5) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.025) };
    },
    shouldExit: (_cd, i, cl) => cl[i] >= smaLast(cl.slice(i - 19, i + 1), 20)
  });

  test('mom_long_consol_1d_30', 'near_passer', 'Momentum breakout', '1d 30d consolidation (<=40%) breakout', '1d', {
    warmup: 40, trailAtrMult: 2.5,
    shouldEnter: (cd, i, cl) => {
      let hh = -Infinity, ll = Infinity;
      for (let j = i - 30; j < i; j++) { hh = Math.max(hh, cd.candles[j].high); ll = Math.min(ll, cd.candles[j].low); }
      if (ll <= 0 || (hh - ll) / ll > 0.40 || !(cl[i] > hh && cl[i - 1] <= hh)) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (cd, i) => { let ll = Infinity; for (let j = i - 15; j < i; j++) ll = Math.min(ll, cd.candles[j].low); return cd.candles[i].close < ll; }
  });

  test('mom_long_consol_4h_120', 'near_passer', 'Momentum breakout', '4h 120-bar consolidation (<=35%) breakout', '4h', {
    warmup: 125, trailAtrMult: 3.0,
    shouldEnter: (cd, i, cl) => {
      let hh = -Infinity, ll = Infinity;
      for (let j = i - 120; j < i; j++) { hh = Math.max(hh, cd.candles[j].high); ll = Math.min(ll, cd.candles[j].low); }
      if (ll <= 0 || (hh - ll) / ll > 0.35 || !(cl[i] > hh && cl[i - 1] <= hh)) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.2, cl[i] * 0.02) };
    },
    shouldExit: (cd, i) => { let ll = Infinity; for (let j = i - 40; j < i; j++) ll = Math.min(ll, cd.candles[j].low); return cd.candles[i].close < ll; }
  });

  test('don_1d_100_20_btc200', 'near_passer', 'Donchian', '1d 100d Donchian / 20d exit + 3.0x ATR, BTC>200d', '1d', {
    warmup: 105, trailAtrMult: 3.0,
    shouldEnter: (cd, i, cl) => {
      if (!isRiskOn(btc200, cd.candles[i].time)) return { enter: false, stopDist: 0 };
      let hh = -Infinity; for (let j = i - 100; j < i; j++) hh = Math.max(hh, cd.candles[j].high);
      if (cl[i] <= hh) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.5, cl[i] * 0.02) };
    },
    shouldExit: (cd, i) => { let ll = Infinity; for (let j = i - 20; j < i; j++) ll = Math.min(ll, cd.candles[j].low); return cd.candles[i].close < ll; }
  });

  test('don_1d_55_btc200_atr_only', 'near_passer', 'Donchian', '1d 55d Donchian BTC>200d — ATR-trail only', '1d', {
    warmup: 65, trailAtrMult: 3.0,
    shouldEnter: (cd, i, cl) => {
      if (!isRiskOn(btc200, cd.candles[i].time)) return { enter: false, stopDist: 0 };
      let hh = -Infinity; for (let j = i - 55; j < i; j++) hh = Math.max(hh, cd.candles[j].high);
      if (cl[i] <= hh) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.5, cl[i] * 0.02) };
    },
    shouldExit: () => false
  });

  test('don_1d_55_btc200_chan_only', 'near_passer', 'Donchian', '1d 55d Donchian BTC>200d — 20d channel exit only', '1d', {
    warmup: 65, trailAtrMult: 0,
    shouldEnter: (cd, i, cl) => {
      if (!isRiskOn(btc200, cd.candles[i].time)) return { enter: false, stopDist: 0 };
      let hh = -Infinity; for (let j = i - 55; j < i; j++) hh = Math.max(hh, cd.candles[j].high);
      if (cl[i] <= hh) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.5, cl[i] * 0.02) };
    },
    shouldExit: (cd, i) => { let ll = Infinity; for (let j = i - 20; j < i; j++) ll = Math.min(ll, cd.candles[j].low); return cd.candles[i].close < ll; }
  });

  test('don_1d_20_10_squeeze_only', 'near_passer', 'Donchian', '1d Donchian(20/10) from BB<=30th pct (closest)', '1d', {
    warmup: 85, trailAtrMult: 2.5,
    shouldEnter: (cd, i, cl) => {
      if (!isBbCompressed(cl, i, 0.30, 5)) return { enter: false, stopDist: 0 };
      let hh = -Infinity; for (let j = i - 20; j < i; j++) hh = Math.max(hh, cd.candles[j].high);
      if (cl[i] <= hh) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (cd, i) => { let ll = Infinity; for (let j = i - 10; j < i; j++) ll = Math.min(ll, cd.candles[j].low); return cd.candles[i].close < ll; }
  });

  test('don_4h_120_40_btc200', 'near_passer', 'Donchian', '4h 120/40 Donchian, BTC>200d MA', '4h', {
    warmup: 125, trailAtrMult: 3.0,
    shouldEnter: (cd, i, cl) => {
      if (!isRiskOn(btc200, cd.candles[i].time)) return { enter: false, stopDist: 0 };
      let hh = -Infinity; for (let j = i - 120; j < i; j++) hh = Math.max(hh, cd.candles[j].high);
      if (cl[i] <= hh) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.5, cl[i] * 0.02) };
    },
    shouldExit: (cd, i) => { let ll = Infinity; for (let j = i - 40; j < i; j++) ll = Math.min(ll, cd.candles[j].low); return cd.candles[i].close < ll; }
  });

  testRot('rs_w_top2_30d_atr_btc50', 'near_passer', '1d Weekly Top-2 30d mom/ATR, BTC>EMA50', 30, 7, 2, 50);
  testRot('rs_w_top2_60d_atr_btc50', 'near_passer', '1d Weekly Top-2 60d mom/ATR, BTC>EMA50', 60, 7, 2, 50);
  testRot('rs_2w_top2_45d_atr_btc50', 'near_passer', '1d Biweekly Top-2 45d mom/ATR, BTC>EMA50', 45, 14, 2, 50);
  testRot('rs_w_top2_30d_atr_btc200', 'near_passer', '1d Weekly Top-2 30d mom/ATR, BTC>200d', 30, 7, 2, 200);

  // ========== PART 2: TARGETED RESCUE FIXES (max 2 per family) ==========
  // Donchian-from-compression fixes
  test('don_fix_bb35_atr20', 'rescue_fix', 'Donchian', 'FIX: 1d Donchian(20/10) BB<=35th pct + 2.0x ATR trail', '1d', {
    warmup: 85, trailAtrMult: 2.0,
    shouldEnter: (cd, i, cl) => {
      if (!isBbCompressed(cl, i, 0.35, 5)) return { enter: false, stopDist: 0 };
      let hh = -Infinity; for (let j = i - 20; j < i; j++) hh = Math.max(hh, cd.candles[j].high);
      if (cl[i] <= hh) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (cd, i) => { let ll = Infinity; for (let j = i - 10; j < i; j++) ll = Math.min(ll, cd.candles[j].low); return cd.candles[i].close < ll; }
  });

  test('don_fix_bb35_atr20_vol125', 'rescue_fix', 'Donchian', 'FIX: 1d Donchian(20/10) BB<=35th + 2.0x ATR + vol>=1.25x', '1d', {
    warmup: 85, trailAtrMult: 2.0,
    shouldEnter: (cd, i, cl) => {
      if (!isBbCompressed(cl, i, 0.35, 5)) return { enter: false, stopDist: 0 };
      let hh = -Infinity; for (let j = i - 20; j < i; j++) hh = Math.max(hh, cd.candles[j].high);
      if (cl[i] <= hh) return { enter: false, stopDist: 0 };
      const avgV = smaLast(cd.candles.slice(i - 20, i).map((x) => x.volume), 20);
      if (avgV > 0 && cd.candles[i].volume < avgV * 1.25) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (cd, i) => { let ll = Infinity; for (let j = i - 10; j < i; j++) ll = Math.min(ll, cd.candles[j].low); return cd.candles[i].close < ll; }
  });

  // RS rotation fixes: Top-1 and 90d lookback
  testRot('rs_fix_w_top1_30d_atr', 'rescue_fix', 'FIX: 1d Weekly Top-1 (vs Top-2) 30d mom/ATR, BTC>EMA50', 30, 7, 1, 50);
  testRot('rs_fix_w_top2_90d_atr', 'rescue_fix', 'FIX: 1d Weekly Top-2 90d mom/ATR, BTC>EMA50', 90, 7, 2, 50);

  // Momentum long-consolidation fixes: add close > EMA200 trend filter
  test('mom_fix_1d_30_ema200', 'rescue_fix', 'Momentum breakout', 'FIX: 1d 30d consol (<=40%) + close>EMA200', '1d', {
    warmup: 205, trailAtrMult: 2.5,
    shouldEnter: (cd, i, cl, e200) => {
      if (cl[i] <= e200[i]) return { enter: false, stopDist: 0 };
      let hh = -Infinity, ll = Infinity;
      for (let j = i - 30; j < i; j++) { hh = Math.max(hh, cd.candles[j].high); ll = Math.min(ll, cd.candles[j].low); }
      if (ll <= 0 || (hh - ll) / ll > 0.40 || !(cl[i] > hh && cl[i - 1] <= hh)) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    shouldExit: (cd, i) => { let ll = Infinity; for (let j = i - 15; j < i; j++) ll = Math.min(ll, cd.candles[j].low); return cd.candles[i].close < ll; }
  });

  test('mom_fix_4h_120_ema200', 'rescue_fix', 'Momentum breakout', 'FIX: 4h 120-bar consol (<=35%) + close>EMA200', '4h', {
    warmup: 205, trailAtrMult: 3.0,
    shouldEnter: (cd, i, cl, e200) => {
      if (cl[i] <= e200[i]) return { enter: false, stopDist: 0 };
      let hh = -Infinity, ll = Infinity;
      for (let j = i - 120; j < i; j++) { hh = Math.max(hh, cd.candles[j].high); ll = Math.min(ll, cd.candles[j].low); }
      if (ll <= 0 || (hh - ll) / ll > 0.35 || !(cl[i] > hh && cl[i - 1] <= hh)) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.2, cl[i] * 0.02) };
    },
    shouldExit: (cd, i) => { let ll = Infinity; for (let j = i - 40; j < i; j++) ll = Math.min(ll, cd.candles[j].low); return cd.candles[i].close < ll; }
  });

  // Mean reversion Hurst fixes: exit at opposite BB band + ATR trail
  test('mr_fix_1d_hurst_opp_bb', 'rescue_fix', 'Mean reversion', 'FIX: 1d Hurst<0.5 z<=-2.2 -> exit upper BB', '1d', {
    warmup: 105, trailAtrMult: 0,
    shouldEnter: (cd, i, cl) => {
      const m = smaLast(cl.slice(i - 19, i + 1), 20), sd = stdDevLast(cl.slice(i - 19, i + 1), 20, m);
      if (sd <= 0 || (cl[i] - m) / sd > -2.2) return { enter: false, stopDist: 0 };
      if (computeHurst(cl.slice(Math.max(0, i - 99), i + 1)) >= 0.5) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.025) };
    },
    shouldExit: (_cd, i, cl) => {
      const m = smaLast(cl.slice(i - 19, i + 1), 20), sd = stdDevLast(cl.slice(i - 19, i + 1), 20, m);
      return cl[i] >= m + 2 * sd;
    }
  });

  test('mr_fix_1d_hurst_opp_bb_atr', 'rescue_fix', 'Mean reversion', 'FIX: 1d Hurst<0.5 z<=-2.2 -> upper BB + 2.5x ATR trail', '1d', {
    warmup: 105, trailAtrMult: 2.5,
    shouldEnter: (cd, i, cl) => {
      const m = smaLast(cl.slice(i - 19, i + 1), 20), sd = stdDevLast(cl.slice(i - 19, i + 1), 20, m);
      if (sd <= 0 || (cl[i] - m) / sd > -2.2) return { enter: false, stopDist: 0 };
      if (computeHurst(cl.slice(Math.max(0, i - 99), i + 1)) >= 0.5) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(cd.candles.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.025) };
    },
    shouldExit: (_cd, i, cl) => {
      const m = smaLast(cl.slice(i - 19, i + 1), 20), sd = stdDevLast(cl.slice(i - 19, i + 1), 20, m);
      return cl[i] >= m + 2 * sd;
    }
  });

  fs.writeFileSync(path.resolve(process.cwd(), 'data/round4_results.json'), JSON.stringify({ runAt: new Date().toISOString(), reports }, null, 2));

  // Append Round 4 to BACKTEST.md cleanly
  const btPath = path.resolve(process.cwd(), 'BACKTEST.md');
  const existing = fs.existsSync(btPath) ? fs.readFileSync(btPath, 'utf8') : '';
  const marker = '\n## Round 4 —';
  const cleaned = existing.includes(marker) ? existing.slice(0, existing.indexOf(marker)) : existing.trimEnd();

  const md: string[] = [];
  md.push('');
  md.push('');
  md.push(`## Round 4 — Near-Passer Rescue & Strict 3-Fold Walk-Forward (${new Date().toISOString()})`);
  md.push('');
  md.push('Rule: A variant is **ENABLED** only if it passes **all 7 locked gates AND all 3/3 individual walk-forward folds** (no fold averaging).');
  md.push('');
  md.push('### Per-family verdict');
  for (const fam of ['Mean reversion', 'Momentum breakout', 'Donchian', 'RS rotation']) {
    const fRows = reports.filter((r) => r.family === fam);
    const passed = fRows.filter((r) => r.finalEnabled);
    md.push(`- **${fam}**: ${passed.length > 0 ? `**RESCUED & ENABLED (${passed.map((p) => `\`${p.id}\``).join(', ')})**` : 'Still **DISABLED** — no variant passed all 7 gates + 3/3 walk-forward folds (regime luck).'}`);
  }
  md.push('');
  md.push('### Complete Round 4 Table (12 near-passers + 8 targeted rescue fixes)');
  md.push('');
  md.push('| Kind | Family | Variant | Prim T | Prim Exp (IS / OOS) | Prim PF | Non-INIT | Hold T | Hold Exp (IS / OOS) | Fold 1 | Fold 2 | Fold 3 | WF | Verdict |');
  md.push('| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | --- | :---: | --- |');
  for (const r of reports) {
    const ff = (k: number) => r.folds[k] ? `${r.folds[k].trades}t ${fmtPct(r.folds[k].expectancyPct, 1)} ${r.folds[k].positive ? 'PASS' : 'FAIL'}` : '0t —';
    md.push(`| ${r.kind === 'near_passer' ? 'Near' : 'Fix'} | ${r.family} | ${r.label} | ${r.pAgg.trades} | ${fmtPct(r.pAgg.expectancyPct, 2)} (${fmtPct(r.pIS.expectancyPct, 1)} / ${fmtPct(r.pOOS.expectancyPct, 1)}) | ${r.pAgg.profitFactor.toFixed(2)} | ${fmtPct(r.niExpPct, 2)} (${r.niTrades}t) | ${r.hAgg.trades} | ${fmtPct(r.hAgg.expectancyPct, 2)} (${fmtPct(r.hIS.expectancyPct, 1)} / ${fmtPct(r.hOOS.expectancyPct, 1)}) | ${ff(0)} | ${ff(1)} | ${ff(2)} | ${r.foldsPassed}/3 | **${r.finalEnabled ? 'ENABLED' : 'REJECTED'}** |`);
  }
  md.push('');
  md.push('### Detailed verdicts');
  for (const r of reports) {
    md.push(`- **\`${r.id}\`**: ${r.verdict}`);
  }
  md.push('');

  const winners = reports.filter((r) => r.finalEnabled);
  if (winners.length > 0) {
    md.push('### Per-coin breakdown — Round 4 Rescued Winners');
    for (const r of winners) {
      md.push(`#### \`${r.id}\` — ${r.label}`);
      md.push('| Set | Coin | Bars | Trades | WR | Return % | Exp % | IS Exp % | OOS Exp % | PF | Max DD % |');
      md.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
      for (const c of r.primaryPerCoin.filter((x) => x.agg.trades > 0)) {
        md.push(`| Primary | ${c.symbol} | ${c.bars} | ${c.agg.trades} | ${(c.agg.winRate * 100).toFixed(1)}% | ${fmtPct(c.agg.totalReturnPct)} | ${fmtPct(c.agg.expectancyPct, 2)} | ${fmtPct(c.is.expectancyPct, 2)} | ${fmtPct(c.oos.expectancyPct, 2)} | ${c.agg.profitFactor.toFixed(2)} | ${c.agg.maxDrawdownPct.toFixed(2)}% |`);
      }
      for (const c of r.holdoutPerCoin.filter((x) => x.agg.trades > 0)) {
        md.push(`| Holdout | ${c.symbol} | ${c.bars} | ${c.agg.trades} | ${(c.agg.winRate * 100).toFixed(1)}% | ${fmtPct(c.agg.totalReturnPct)} | ${fmtPct(c.agg.expectancyPct, 2)} | ${fmtPct(c.is.expectancyPct, 2)} | ${fmtPct(c.oos.expectancyPct, 2)} | ${c.agg.profitFactor.toFixed(2)} | ${c.agg.maxDrawdownPct.toFixed(2)}% |`);
      }
      md.push('');
    }
  }

  fs.writeFileSync(btPath, `${cleaned}${md.join('\n')}\n`, 'utf8');
  console.log('[round4] Updated BACKTEST.md');
}

main().catch((e) => { console.error('[round4] Fatal:', e); process.exit(1); });
