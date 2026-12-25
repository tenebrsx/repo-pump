import fs from 'fs';
import path from 'path';
import type { BacktestMetrics, Candle, KrutonsComponents } from '../shared/types';
import { DEFAULT_KRUTONS_WEIGHTS } from '../shared/types';
import { computeMetrics } from './backtester';
import {
  ALL_CELL_KEYS,
  classifyStage3Regime,
  makeCellKey,
  STAGE3_FROZEN_AT,
  TIER_RISK_RULES,
  type CellKey,
  type CoinTier,
  type Stage3Regime
} from './classification';
import { atrLast, computeIndicators, ema, round, smaLast, stdDevLast } from './indicators';
import { scoreKrutons } from './krutons';
import { DAILY_SQUEEZE_SPECS } from './strategies';

const START_2018_MS = Date.parse('2018-01-01T00:00:00Z'); // Hard floor: NO 2017 data!
const START_2018_SEC = Math.floor(START_2018_MS / 1000);
const FEE_RATE = 0.001; // 0.1% per side (LOCKED)
const SLIP_RATE = 0.001; // 10 bps per side (LOCKED)
const START_EQUITY = 10_000;
const BASE_MAX_RISK_PCT = 0.02;
const BASE_MAX_ALLOC_PCT = 0.25;
const D1_WARMUP = 205;
const SPEC = DAILY_SQUEEZE_SPECS.scan_squeeze_vol_1d_125;

interface Stage3CoinInput {
  symbol: string;
  quoteVolume24h: number;
  spreadBps: number;
  atrPct1d: number;
  tier: CoinTier;
}

interface RegimeInfo {
  regime: Stage3Regime;
  aboveEma200: boolean | null;
  adx14: number | null;
  ema200SepAbsPct: number | null;
  ema200SepSignedPct: number | null;
}

interface CoinBundle {
  meta: Stage3CoinInput;
  d1: Candle[];
  regimeByD1Idx: RegimeInfo[];
}

interface BtcContext {
  close: number;
  aboveSma200: boolean | null;
  sma200SepPct: number | null;
  aboveEma50: boolean | null;
  ema50SepPct: number | null;
  ret20d: number | null;
  ret30d: number | null;
  regime: Stage3Regime;
}

type ExitReason = 'stop_or_trail' | 'bb_mid' | 'time_720h';

interface TradeRecord {
  symbol: string;
  tier: CoinTier;
  regime: Stage3Regime;
  cell: CellKey;
  entryTime: number;
  entryDate: string;
  exitTime: number;
  exitDate: string;
  entryYear: number;
  exitReason: ExitReason;
  entryPrice: number;
  exitPrice: number;
  notional: number;
  netPnlUsd: number;
  netPnlPct: number;
  feesUsd: number;
  slippageUsd: number;
  holdingHours: number;
  mfePct: number;
  maePct: number;
  isInSample: boolean;
  win: boolean;
  // Entry features
  krutonsTotal: number | null;
  krutonsComponents: KrutonsComponents | null;
  volRatio: number;
  atrPct1d: number;
  bbWidthPct: number;
  adx14: number | null;
  aboveEma200: boolean | null;
  ema200SepSignedPct: number | null;
  ema200SepAbsPct: number | null;
  ret14d: number | null;
  ret20d: number | null;
  ret30d: number | null;
  // BTC market context
  btcAboveSma200: boolean | null;
  btcSma200SepPct: number | null;
  btcAboveEma50: boolean | null;
  btcEma50SepPct: number | null;
  btcRet20d: number | null;
  btcRet30d: number | null;
  btcRegime: Stage3Regime | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchD1From2018(symbol: string): Promise<Candle[]> {
  const out: Candle[] = [];
  let startTime = START_2018_MS;
  let guard = 0;
  while (guard < 6) {
    guard++;
    const url = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=1d&startTime=${startTime}&limit=1000`;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (r.status === 429) {
        await sleep(3000);
        continue;
      }
      if (!r.ok) break;
      const rows = (await r.json()) as Array<Array<string | number>>;
      if (!Array.isArray(rows) || rows.length === 0) break;
      for (const x of rows) {
        const t = Math.floor(Number(x[0]) / 1000);
        if (t < START_2018_SEC) continue;
        out.push({
          time: t,
          open: Number(x[1]),
          high: Number(x[2]),
          low: Number(x[3]),
          close: Number(x[4]),
          volume: Number(x[5]),
          quoteVolume: Number(x[7]),
          closed: true
        });
      }
      if (rows.length < 1000) break;
      const lastOpenMs = Number(rows[rows.length - 1][0]);
      if (!Number.isFinite(lastOpenMs) || lastOpenMs <= startTime) break;
      startTime = lastOpenMs + 86_400_000;
    } catch {
      break;
    }
  }
  const m = new Map<number, Candle>();
  for (const c of out) {
    if (Number.isFinite(c.time) && c.time >= START_2018_SEC && c.close > 0) m.set(c.time, c);
  }
  return Array.from(m.values()).sort((a, b) => a.time - b.time);
}

async function fetchH1Window(symbol: string, limit: number, endTimeMs: number): Promise<Candle[]> {
  const url = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=1h&limit=${limit}&endTime=${endTimeMs}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(12_000) });
      if (r.status === 429) {
        await sleep(3000);
        continue;
      }
      if (!r.ok) return [];
      const rows = (await r.json()) as Array<Array<string | number>>;
      if (!Array.isArray(rows)) return [];
      return rows
        .map((x) => ({
          time: Math.floor(Number(x[0]) / 1000),
          open: Number(x[1]),
          high: Number(x[2]),
          low: Number(x[3]),
          close: Number(x[4]),
          volume: Number(x[5]),
          quoteVolume: Number(x[7]),
          closed: true
        }))
        .filter((c) => Number.isFinite(c.time) && c.close > 0)
        .sort((a, b) => a.time - b.time);
    } catch {
      await sleep(300);
    }
  }
  return [];
}

function isBbCompressed(closes: number[], i: number, pct: number, lb: number): boolean {
  if (i < 85) return false;
  const ws: number[] = [];
  for (let k = i - 65; k < i; k++) {
    const sl = closes.slice(k - 19, k + 1);
    const m = smaLast(sl, 20);
    const s = stdDevLast(sl, 20, m);
    ws.push(m > 0 ? (4 * s) / m : 0);
  }
  const sorted = [...ws].sort((a, b) => a - b);
  const thr = sorted[Math.floor(sorted.length * pct)] ?? 0;
  return ws.slice(-lb).some((w) => w <= thr);
}

function buildBtcContextMap(btcD1: Candle[]): Map<number, BtcContext> {
  const map = new Map<number, BtcContext>();
  const cl = btcD1.map((c) => c.close);
  const e50 = ema(cl, 50);
  for (let i = 0; i < btcD1.length; i++) {
    const close = cl[i];
    let aboveSma200: boolean | null = null;
    let sma200SepPct: number | null = null;
    if (i >= 199) {
      const s200 = smaLast(cl.slice(i - 199, i + 1), 200);
      if (s200 > 0) {
        aboveSma200 = close > s200;
        sma200SepPct = round(((close - s200) / s200) * 100, 2);
      }
    }
    const aboveEma50 = i >= 49 && e50[i] > 0 ? close > e50[i] : null;
    const ema50SepPct = i >= 49 && e50[i] > 0 ? round(((close - e50[i]) / e50[i]) * 100, 2) : null;
    const ret20d = i >= 20 && cl[i - 20] > 0 ? round(((close - cl[i - 20]) / cl[i - 20]) * 100, 2) : null;
    const ret30d = i >= 30 && cl[i - 30] > 0 ? round(((close - cl[i - 30]) / cl[i - 30]) * 100, 2) : null;
    const regime = i >= 200 ? classifyStage3Regime(btcD1.slice(Math.max(0, i - 260), i + 1)).regime : 'ranging';
    map.set(btcD1[i].time, {
      close,
      aboveSma200,
      sma200SepPct,
      aboveEma50,
      ema50SepPct,
      ret20d,
      ret30d,
      regime
    });
  }
  return map;
}

function simulateS125(bundles: CoinBundle[], btcMap: Map<number, BtcContext>): TradeRecord[] {
  const trades: TradeRecord[] = [];
  for (const b of bundles) {
    const c = b.d1;
    if (c.length < D1_WARMUP + 25) continue;
    const cl = c.map((x) => x.close);
    const splitIdx = D1_WARMUP + Math.floor((c.length - D1_WARMUP) * 0.65);
    const mult = TIER_RISK_RULES[b.meta.tier].sizeMultiplier;

    let open: {
      entryTime: number;
      entryPrice: number;
      qty: number;
      notional: number;
      entryFee: number;
      entrySlip: number;
      stopPrice: number;
      high: number;
      low: number;
      isInSample: boolean;
      reg: RegimeInfo;
      volRatio: number;
      atrPct1d: number;
      bbWidthPct: number;
      ret14d: number | null;
      ret20d: number | null;
      ret30d: number | null;
      btc: BtcContext | null;
    } | null = null;

    for (let i = D1_WARMUP; i < c.length; i++) {
      const bar = c[i];
      if (open) {
        if (bar.high > open.high) open.high = bar.high;
        if (bar.low < open.low) open.low = bar.low;
        let rawExit: number | null = null;
        let exitReason: ExitReason = 'stop_or_trail';
        if (bar.low <= open.stopPrice) {
          rawExit = open.stopPrice;
          exitReason = 'stop_or_trail';
        } else {
          const a = atrLast(c.slice(Math.max(0, i - 20), i + 1), 14);
          const tr = open.high - a * SPEC.trailAtrMult;
          if (tr > open.stopPrice) open.stopPrice = tr;
          const bbMid = smaLast(cl.slice(i - 19, i + 1), 20);
          if (bar.close < bbMid) {
            rawExit = bar.close;
            exitReason = 'bb_mid';
          } else if ((bar.time - open.entryTime) / 3600 >= 720) {
            rawExit = bar.close;
            exitReason = 'time_720h';
          }
        }
        if (rawExit !== null) {
          const fx = rawExit * (1 - SLIP_RATE);
          const ef = fx * open.qty * FEE_RATE;
          const net = (fx - open.entryPrice) * open.qty - open.entryFee - ef;
          const netPct = (net / open.notional) * 100;
          const mfePct = open.entryPrice > 0 ? ((open.high - open.entryPrice) / open.entryPrice) * 100 : 0;
          const maePct = open.entryPrice > 0 ? ((open.low - open.entryPrice) / open.entryPrice) * 100 : 0;
          trades.push({
            symbol: b.meta.symbol,
            tier: b.meta.tier,
            regime: open.reg.regime,
            cell: makeCellKey(b.meta.tier, open.reg.regime),
            entryTime: open.entryTime,
            entryDate: new Date(open.entryTime * 1000).toISOString().slice(0, 10),
            exitTime: bar.time,
            exitDate: new Date(bar.time * 1000).toISOString().slice(0, 10),
            entryYear: new Date(open.entryTime * 1000).getUTCFullYear(),
            exitReason,
            entryPrice: open.entryPrice,
            exitPrice: fx,
            notional: round(open.notional, 2),
            netPnlUsd: round(net, 2),
            netPnlPct: round(netPct, 3),
            feesUsd: round(open.entryFee + ef, 2),
            slippageUsd: round(open.entrySlip + Math.abs(rawExit - fx) * open.qty, 2),
            holdingHours: round((bar.time - open.entryTime) / 3600, 1),
            mfePct: round(mfePct, 2),
            maePct: round(maePct, 2),
            isInSample: open.isInSample,
            win: net > 0,
            krutonsTotal: null,
            krutonsComponents: null,
            volRatio: round(open.volRatio, 2),
            atrPct1d: round(open.atrPct1d, 2),
            bbWidthPct: round(open.bbWidthPct, 2),
            adx14: open.reg.adx14,
            aboveEma200: open.reg.aboveEma200,
            ema200SepSignedPct: open.reg.ema200SepSignedPct,
            ema200SepAbsPct: open.reg.ema200SepAbsPct,
            ret14d: open.ret14d,
            ret20d: open.ret20d,
            ret30d: open.ret30d,
            btcAboveSma200: open.btc?.aboveSma200 ?? null,
            btcSma200SepPct: open.btc?.sma200SepPct ?? null,
            btcAboveEma50: open.btc?.aboveEma50 ?? null,
            btcEma50SepPct: open.btc?.ema50SepPct ?? null,
            btcRet20d: open.btc?.ret20d ?? null,
            btcRet30d: open.btc?.ret30d ?? null,
            btcRegime: open.btc?.regime ?? null
          });
          open = null;
        }
        continue;
      }

      const m = smaLast(cl.slice(i - 19, i + 1), 20);
      const sd = stdDevLast(cl.slice(i - 19, i + 1), 20, m);
      const upper = m + 2 * sd;
      if (!(cl[i] > upper && cl[i - 1] <= upper)) continue;
      if (!isBbCompressed(cl, i, SPEC.bbPct, SPEC.lookbackBars)) continue;

      const avgVol = smaLast(c.slice(Math.max(0, i - 20), i).map((x) => x.volume), 20);
      const volRatio = avgVol > 0 ? bar.volume / avgVol : 1;
      if (volRatio < SPEC.minVolRatio) continue;

      const atr1d = atrLast(c.slice(Math.max(0, i - 20), i + 1), 14);
      const stopDist = Math.max(atr1d * SPEC.initAtrMult, cl[i] * 0.02);
      if (!Number.isFinite(stopDist) || stopDist <= 0) continue;
      const notional = Math.min(
        ((START_EQUITY * BASE_MAX_RISK_PCT * mult) / stopDist) * bar.close,
        START_EQUITY * BASE_MAX_ALLOC_PCT * mult
      );
      if (notional < 25) continue;
      const fe = bar.close * (1 + SLIP_RATE);
      const qty = notional / fe;
      const bbWidthPct = m > 0 ? ((4 * sd) / m) * 100 : 0;
      const atrPct1d = cl[i] > 0 ? (atr1d / cl[i]) * 100 : 0;
      const ret14d = i >= 14 && cl[i - 14] > 0 ? round(((cl[i] - cl[i - 14]) / cl[i - 14]) * 100, 2) : null;
      const ret20d = i >= 20 && cl[i - 20] > 0 ? round(((cl[i] - cl[i - 20]) / cl[i - 20]) * 100, 2) : null;
      const ret30d = i >= 30 && cl[i - 30] > 0 ? round(((cl[i] - cl[i - 30]) / cl[i - 30]) * 100, 2) : null;
      open = {
        entryTime: bar.time,
        entryPrice: fe,
        qty,
        notional,
        entryFee: notional * FEE_RATE,
        entrySlip: Math.abs(fe - bar.close) * qty,
        stopPrice: fe - stopDist,
        high: bar.high,
        low: bar.low,
        isInSample: i < splitIdx,
        reg: b.regimeByD1Idx[i],
        volRatio,
        atrPct1d,
        bbWidthPct,
        ret14d,
        ret20d,
        ret30d,
        btc: btcMap.get(bar.time) ?? null
      };
    }
  }
  return trades;
}

function toSim(arr: TradeRecord[]) {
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

function calcFolds(trades: TradeRecord[]) {
  if (trades.length < 3) return [];
  const sorted = [...trades].sort((a, b) => a.exitTime - b.exitTime);
  const minT = sorted[0].exitTime;
  const maxT = sorted[sorted.length - 1].exitTime;
  const span = Math.max(1, maxT - minT);
  return [0, 1, 2].map((f) => {
    const s = minT + (span * f) / 3;
    const e = minT + (span * (f + 1)) / 3;
    const sl = sorted.filter((t) => (f === 2 ? t.exitTime >= s && t.exitTime <= e : t.exitTime >= s && t.exitTime < e));
    const m = computeMetrics(toSim(sl), START_EQUITY);
    return {
      fold: f + 1,
      trades: m.trades,
      expPct: round(m.expectancyPct, 3),
      pf: round(m.profitFactor, 2),
      positive: m.trades > 0 && m.expectancyPct > 0
    };
  });
}

function evalSet(trades: TradeRecord[]) {
  const agg: BacktestMetrics = computeMetrics(toSim(trades), START_EQUITY);
  const is: BacktestMetrics = computeMetrics(toSim(trades.filter((t) => t.isInSample)), START_EQUITY);
  const oos: BacktestMetrics = computeMetrics(toSim(trades.filter((t) => !t.isInSample)), START_EQUITY);
  const folds = calcFolds(trades);
  const foldsPassed = folds.filter((f) => f.positive).length;
  const passed =
    agg.trades >= 5 &&
    agg.expectancyPct > 0 &&
    agg.profitFactor > 1 &&
    is.trades > 0 &&
    is.expectancyPct > 0 &&
    oos.trades > 0 &&
    oos.expectancyPct > 0;
  return {
    trades: agg.trades,
    wins: agg.wins,
    losses: agg.losses,
    winRatePct: round(agg.winRate * 100, 1),
    expPct: round(agg.expectancyPct, 3),
    expUsd: round(agg.expectancyUsd, 2),
    pf: round(agg.profitFactor, 2),
    maxDdPct: round(agg.maxDrawdownPct, 2),
    netPnlUsd: round(agg.totalReturnUsd, 2),
    sharpe: round(agg.sharpe, 2),
    isTrades: is.trades,
    isExpPct: round(is.expectancyPct, 3),
    isPf: round(is.profitFactor, 2),
    oosTrades: oos.trades,
    oosExpPct: round(oos.expectancyPct, 3),
    oosPf: round(oos.profitFactor, 2),
    foldsPassed,
    folds,
    passed
  };
}

function summarizeByYear(trades: TradeRecord[]) {
  const years = Array.from({ length: 9 }, (_, i) => 2018 + i);
  const out: Record<string, {
    trades: number;
    wins: number;
    losses: number;
    winRatePct: number;
    expPct: number;
    netPnlUsd: number;
    pf: number;
  }> = {};
  for (const y of years) {
    const yt = trades.filter((t) => t.entryYear === y);
    if (yt.length === 0) {
      out[String(y)] = { trades: 0, wins: 0, losses: 0, winRatePct: 0, expPct: 0, netPnlUsd: 0, pf: 0 };
      continue;
    }
    const m = computeMetrics(toSim(yt), START_EQUITY);
    out[String(y)] = {
      trades: yt.length,
      wins: m.wins,
      losses: m.losses,
      winRatePct: round(m.winRate * 100, 1),
      expPct: round(m.expectancyPct, 3),
      netPnlUsd: round(m.totalReturnUsd, 2),
      pf: round(m.profitFactor, 2)
    };
  }
  return out;
}

function numStats(vals: Array<number | null | undefined>) {
  const clean = vals.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (clean.length === 0) return { n: 0, mean: null, median: null, min: null, max: null };
  const sorted = [...clean].sort((a, b) => a - b);
  const mean = clean.reduce((s, x) => s + x, 0) / clean.length;
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return {
    n: clean.length,
    mean: round(mean, 2),
    median: round(median, 2),
    min: round(sorted[0], 2),
    max: round(sorted[sorted.length - 1], 2)
  };
}

function pctTrue(vals: Array<boolean | null | undefined>): number | null {
  const clean = vals.filter((v): v is boolean => typeof v === 'boolean');
  if (clean.length === 0) return null;
  return round((clean.filter(Boolean).length / clean.length) * 100, 1);
}

function featureSummary(trades: TradeRecord[]) {
  const exitReasons: Record<ExitReason, number> = { stop_or_trail: 0, bb_mid: 0, time_720h: 0 };
  const tiers: Record<CoinTier, number> = { major: 0, mid: 0, low_cap: 0 };
  const regimes: Record<Stage3Regime, number> = { trending: 0, ranging: 0 };
  for (const t of trades) {
    exitReasons[t.exitReason]++;
    tiers[t.tier]++;
    regimes[t.regime]++;
  }
  return {
    count: trades.length,
    avgNetPnlPct: trades.length ? round(trades.reduce((s, t) => s + t.netPnlPct, 0) / trades.length, 3) : 0,
    totalNetPnlUsd: round(trades.reduce((s, t) => s + t.netPnlUsd, 0), 2),
    avgHoldingHours: trades.length ? round(trades.reduce((s, t) => s + t.holdingHours, 1) / trades.length, 1) : 0,
    mfePct: numStats(trades.map((t) => t.mfePct)),
    maePct: numStats(trades.map((t) => t.maePct)),
    krutonsTotal: numStats(trades.map((t) => t.krutonsTotal)),
    kMeanReversion: numStats(trades.map((t) => t.krutonsComponents?.meanReversion)),
    kMomentumTrend: numStats(trades.map((t) => t.krutonsComponents?.momentumTrend)),
    kVolumeSurge: numStats(trades.map((t) => t.krutonsComponents?.volumeSurge)),
    kVolatilityRegime: numStats(trades.map((t) => t.krutonsComponents?.volatilityRegime)),
    kLiquidity: numStats(trades.map((t) => t.krutonsComponents?.liquidity)),
    volRatio: numStats(trades.map((t) => t.volRatio)),
    atrPct1d: numStats(trades.map((t) => t.atrPct1d)),
    bbWidthPct: numStats(trades.map((t) => t.bbWidthPct)),
    adx14: numStats(trades.map((t) => t.adx14)),
    ema200SepSignedPct: numStats(trades.map((t) => t.ema200SepSignedPct)),
    ema200SepAbsPct: numStats(trades.map((t) => t.ema200SepAbsPct)),
    ret14d: numStats(trades.map((t) => t.ret14d)),
    ret20d: numStats(trades.map((t) => t.ret20d)),
    ret30d: numStats(trades.map((t) => t.ret30d)),
    pctAboveEma200: pctTrue(trades.map((t) => t.aboveEma200)),
    pctBtcAboveSma200: pctTrue(trades.map((t) => t.btcAboveSma200)),
    btcSma200SepPct: numStats(trades.map((t) => t.btcSma200SepPct)),
    pctBtcAboveEma50: pctTrue(trades.map((t) => t.btcAboveEma50)),
    btcRet20d: numStats(trades.map((t) => t.btcRet20d)),
    btcRet30d: numStats(trades.map((t) => t.btcRet30d)),
    pctBtcRegimeTrending: trades.length
      ? round((trades.filter((t) => t.btcRegime === 'trending').length / trades.length) * 100, 1)
      : null,
    tiers,
    regimes,
    exitReasons
  };
}

function bucketTable(trades: TradeRecord[], keyFn: (t: TradeRecord) => string) {
  const groups = new Map<string, TradeRecord[]>();
  for (const t of trades) {
    const k = keyFn(t);
    const arr = groups.get(k) ?? [];
    arr.push(t);
    groups.set(k, arr);
  }
  const out: Record<string, { trades: number; wins: number; losses: number; winRatePct: number; expPct: number; netPnlUsd: number; pf: number }> = {};
  for (const [k, arr] of Array.from(groups.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
    const m = computeMetrics(toSim(arr), START_EQUITY);
    out[k] = {
      trades: arr.length,
      wins: m.wins,
      losses: m.losses,
      winRatePct: round(m.winRate * 100, 1),
      expPct: round(m.expectancyPct, 3),
      netPnlUsd: round(m.totalReturnUsd, 2),
      pf: round(m.profitFactor, 2)
    };
  }
  return out;
}

function fmtPct(n: number | null | undefined, d = 2): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return 'n/a';
  return `${n >= 0 ? '+' : ''}${n.toFixed(d)}%`;
}

async function main(): Promise<void> {
  const s3Path = path.resolve(process.cwd(), 'data/stage3_cell_results.json');
  const s35Path = path.resolve(process.cwd(), 'data/stage35_2018_2026_results.json');
  const s3 = JSON.parse(fs.readFileSync(s3Path, 'utf8')) as { classifiedCoins: Stage3CoinInput[] };
  const s35 = JSON.parse(fs.readFileSync(s35Path, 'utf8')) as {
    runAt: string;
    strategyReports: {
      scan_squeeze_vol_1d_125: {
        totalTierGatedTrades: number;
        cells: Record<CellKey, { agg: BacktestMetrics; byYear: Record<string, { trades: number; expPct: number }> }>;
      };
    };
  };
  const s35Rep = s35.strategyReports.scan_squeeze_vol_1d_125;
  const coins = s3.classifiedCoins;
  console.log(`[s125-fa] Fetching 2018-01-01 -> latest 1d candles for ${coins.length} coins (NO 2017)...`);

  const bundles: CoinBundle[] = [];
  for (let i = 0; i < coins.length; i += 6) {
    const batch = coins.slice(i, i + 6);
    await Promise.all(
      batch.map(async (meta) => {
        const d1 = await fetchD1From2018(meta.symbol);
        if (d1.length === 0) return;
        const regimeByD1Idx: RegimeInfo[] = new Array(d1.length);
        for (let k = 0; k < d1.length; k++) {
          if (k < 200) {
            regimeByD1Idx[k] = {
              regime: 'ranging',
              aboveEma200: null,
              adx14: null,
              ema200SepAbsPct: null,
              ema200SepSignedPct: null
            };
          } else {
            const rr = classifyStage3Regime(d1.slice(Math.max(0, k - 260), k + 1));
            const signedSep =
              rr.ema200 !== null && rr.ema200 > 0 ? round(((rr.close - rr.ema200) / rr.ema200) * 100, 2) : null;
            regimeByD1Idx[k] = {
              regime: rr.regime,
              aboveEma200: rr.aboveEma200,
              adx14: rr.adx14,
              ema200SepAbsPct: rr.ema200SepPct,
              ema200SepSignedPct: signedSep
            };
          }
        }
        bundles.push({ meta, d1, regimeByD1Idx });
      })
    );
    if (i + 6 < coins.length) await sleep(150);
  }
  const btcBundle = bundles.find((b) => b.meta.symbol === 'BTCUSDT');
  if (!btcBundle) throw new Error('BTCUSDT daily candles missing');
  const btcMap = buildBtcContextMap(btcBundle.d1);
  console.log(`[s125-fa] Loaded ${bundles.length}/${coins.length} coins | BTC bars: ${btcBundle.d1.length} (${new Date(btcBundle.d1[0].time * 1000).toISOString().slice(0, 10)} -> ${new Date(btcBundle.d1[btcBundle.d1.length - 1].time * 1000).toISOString().slice(0, 10)})`);

  // Reproduce raw scan_squeeze_vol_1d_125 trades
  const rawTrades = simulateS125(bundles, btcMap);
  const uniqueEntries = new Map<string, { symbol: string; entryTime: number; d1: Candle[] }>();
  for (const t of rawTrades) {
    const key = `${t.symbol}:${t.entryTime}`;
    if (!uniqueEntries.has(key)) {
      const b = bundles.find((x) => x.meta.symbol === t.symbol);
      if (b) uniqueEntries.set(key, { symbol: t.symbol, entryTime: t.entryTime, d1: b.d1 });
    }
  }
  console.log(`[s125-fa] Raw trades=${rawTrades.length} | unique entries to score via causal 1h Krutons=${uniqueEntries.size}`);

  const scoreMap = new Map<string, { total: number; components: KrutonsComponents }>();
  let kMissing = 0;
  const arr = Array.from(uniqueEntries.entries());
  for (let i = 0; i < arr.length; i += 10) {
    await Promise.all(
      arr.slice(i, i + 10).map(async ([key, e]) => {
        const h1 = await fetchH1Window(e.symbol, 260, (e.entryTime + 86_399) * 1000);
        if (h1.length < 40) {
          kMissing++;
          return;
        }
        const dIdx = e.d1.findIndex((x) => x.time === e.entryTime);
        const cur = dIdx >= 0 ? e.d1[dIdx] : null;
        const prev = dIdx >= 1 ? e.d1[dIdx - 1] : null;
        const qv = cur?.quoteVolume ?? h1.slice(-24).reduce((s, c) => s + (c.quoteVolume ?? c.volume * c.close), 0);
        const chg = cur && prev && prev.close > 0 ? ((cur.close - prev.close) / prev.close) * 100 : 0;
        const ind = computeIndicators(h1, { quoteVolume24h: qv, priceChange24h: chg, spreadBps: 8 });
        if (!ind) {
          kMissing++;
          return;
        }
        const ks = scoreKrutons(ind, DEFAULT_KRUTONS_WEIGHTS, 'momentum_breakout');
        scoreMap.set(key, { total: ks.total, components: ks.components });
      })
    );
    if (i + 10 < arr.length) await sleep(120);
  }
  console.log(`[s125-fa] Causal 1h Krutons scored=${scoreMap.size}/${uniqueEntries.size} (missing=${kMissing})`);

  const gatedTrades: TradeRecord[] = [];
  for (const t of rawTrades) {
    const ks = scoreMap.get(`${t.symbol}:${t.entryTime}`);
    if (ks) {
      t.krutonsTotal = ks.total;
      t.krutonsComponents = ks.components;
      if (ks.total >= TIER_RISK_RULES[t.tier].krutonsThreshold) {
        gatedTrades.push(t);
      }
    }
  }

  // Reconciliation against stage35_2018_2026_results.json
  const reconciliation: Record<string, {
    s35Trades: number;
    reproTrades: number;
    diffTrades: number;
    s35ExpPct: number;
    reproExpPct: number;
    s35_2022_trades: number;
    repro_2022_trades: number;
    s35_2022_expPct: number;
    repro_2022_expPct: number;
  }> = {};
  console.log('\n=== RECONCILIATION vs data/stage35_2018_2026_results.json ===');
  for (const ck of ALL_CELL_KEYS) {
    const ct = gatedTrades.filter((t) => t.cell === ck);
    const s35c = s35Rep.cells[ck];
    const m = computeMetrics(toSim(ct), START_EQUITY);
    const ct22 = ct.filter((t) => t.entryYear === 2022);
    const m22 = ct22.length ? round(ct22.reduce((s, x) => s + x.netPnlPct, 0) / ct22.length, 2) : 0;
    const s22 = s35c.byYear['2022'] ?? { trades: 0, expPct: 0 };
    reconciliation[ck] = {
      s35Trades: s35c.agg.trades,
      reproTrades: ct.length,
      diffTrades: ct.length - s35c.agg.trades,
      s35ExpPct: s35c.agg.expectancyPct,
      reproExpPct: round(m.expectancyPct, 3),
      s35_2022_trades: s22.trades,
      repro_2022_trades: ct22.length,
      s35_2022_expPct: s22.expPct,
      repro_2022_expPct: m22
    };
    console.log(
      `  ${ck.padEnd(17)} | trades ${ct.length} vs s35 ${s35c.agg.trades} (diff ${ct.length - s35c.agg.trades}) | exp ${fmtPct(m.expectancyPct, 3)} vs ${fmtPct(s35c.agg.expectancyPct, 3)} | 2022: ${ct22.length}t ${fmtPct(m22)} vs s35 ${s22.trades}t ${fmtPct(s22.expPct)}`
    );
  }

  // Cohorts
  const liveTrades = gatedTrades.filter((t) => t.cell === 'major:ranging' || t.cell === 'mid:ranging');
  const majorRanging = gatedTrades.filter((t) => t.cell === 'major:ranging');
  const midRanging = gatedTrades.filter((t) => t.cell === 'mid:ranging');

  // Check BTC SMA200 null count on gatedTrades
  const btcSma200Nulls = gatedTrades.filter((t) => t.btcAboveSma200 === null).length;
  console.log(`\n[s125-fa] Total tier-gated trades=${gatedTrades.length} (liveCells=${liveTrades.length}, btcSma200Nulls=${btcSma200Nulls})`);

  // By-year summaries
  const byYear = {
    mid_ranging: summarizeByYear(midRanging),
    major_ranging: summarizeByYear(majorRanging),
    live_combined: summarizeByYear(liveTrades),
    all_6_cells: summarizeByYear(gatedTrades)
  };

  console.log('\n=== BY YEAR: LIVE CELLS (major:ranging + mid:ranging) ===');
  for (const y of Object.keys(byYear.live_combined)) {
    const r = byYear.live_combined[y];
    const mr = byYear.mid_ranging[y];
    const mj = byYear.major_ranging[y];
    console.log(
      `  ${y} | combined ${String(r.trades).padStart(3)}t WR ${r.winRatePct.toFixed(1).padStart(4)}% exp ${fmtPct(r.expPct, 2).padStart(7)} PF ${r.pf.toFixed(2).padStart(4)} $${r.netPnlUsd.toFixed(0).padStart(7)} | mid:r ${mr.trades}t ${fmtPct(mr.expPct)} | maj:r ${mj.trades}t ${fmtPct(mj.expPct)}`
    );
  }

  // Feature comparisons:
  // Primary (live cells: major:ranging + mid:ranging), mid:ranging alone, and all 6 cells
  const buildComparisons = (arrTrades: TradeRecord[]) => {
    const y2022 = arrTrades.filter((t) => t.entryYear === 2022);
    const y2022Losers = y2022.filter((t) => !t.win);
    const y2022Winners = y2022.filter((t) => t.win);
    const y2326 = arrTrades.filter((t) => t.entryYear >= 2023 && t.entryYear <= 2026);
    const y2326Winners = y2326.filter((t) => t.win);
    const y2326Losers = y2326.filter((t) => !t.win);
    return {
      y2022_all: featureSummary(y2022),
      y2022_losers: featureSummary(y2022Losers),
      y2022_winners: featureSummary(y2022Winners),
      y2023_2026_winners: featureSummary(y2326Winners),
      y2023_2026_losers: featureSummary(y2326Losers),
      all_losers: featureSummary(arrTrades.filter((t) => !t.win)),
      all_winners: featureSummary(arrTrades.filter((t) => t.win)),
      y2022_buckets: {
        byBtcAboveSma200: bucketTable(y2022, (t) => (t.btcAboveSma200 === true ? 'btc_gt_sma200' : t.btcAboveSma200 === false ? 'btc_le_sma200' : 'null')),
        byAboveEma200: bucketTable(y2022, (t) => (t.aboveEma200 === true ? 'coin_gt_ema200' : t.aboveEma200 === false ? 'coin_le_ema200' : 'null')),
        byBtcAndCoin: bucketTable(y2022, (t) => `${t.btcAboveSma200 ? 'BTC>' : 'BTC<='}_${t.aboveEma200 ? 'COIN>' : 'COIN<='}`),
        byTier: bucketTable(y2022, (t) => t.tier),
        byRegime: bucketTable(y2022, (t) => t.regime),
        byExitReason: bucketTable(y2022, (t) => t.exitReason),
        byVolRatio: bucketTable(y2022, (t) =>
          t.volRatio < 1.5 ? '1.25-1.49x' : t.volRatio < 2.0 ? '1.50-1.99x' : t.volRatio < 3.0 ? '2.00-2.99x' : '3.00x+'
        ),
        byAtrPct1d: bucketTable(y2022, (t) =>
          t.atrPct1d < 4 ? '<4%' : t.atrPct1d < 6 ? '4-5.99%' : t.atrPct1d < 9 ? '6-8.99%' : '9%+'
        ),
        byKrutons: bucketTable(y2022, (t) => {
          const k = t.krutonsTotal ?? 0;
          return k < 60 ? '50-59' : k < 70 ? '60-69' : k < 80 ? '70-79' : '80+';
        }),
        byEma200Sep: bucketTable(y2022, (t) => {
          const s = t.ema200SepSignedPct ?? 0;
          return s < -20 ? '<-20%' : s < -10 ? '-20..-10%' : s < 0 ? '-10..0%' : s < 10 ? '0..+10%' : '+10%+';
        })
      },
      all_years_buckets: {
        byBtcAboveSma200: bucketTable(arrTrades, (t) => (t.btcAboveSma200 === true ? 'btc_gt_sma200' : t.btcAboveSma200 === false ? 'btc_le_sma200' : 'null')),
        byAboveEma200: bucketTable(arrTrades, (t) => (t.aboveEma200 === true ? 'coin_gt_ema200' : t.aboveEma200 === false ? 'coin_le_ema200' : 'null')),
        byBtcAndCoin: bucketTable(arrTrades, (t) => `${t.btcAboveSma200 ? 'BTC>' : 'BTC<='}_${t.aboveEma200 ? 'COIN>' : 'COIN<='}`),
        byTier: bucketTable(arrTrades, (t) => t.tier),
        byRegime: bucketTable(arrTrades, (t) => t.regime),
        byExitReason: bucketTable(arrTrades, (t) => t.exitReason)
      }
    };
  };

  const comparisons = {
    live_combined: buildComparisons(liveTrades),
    mid_ranging: buildComparisons(midRanging),
    major_ranging: buildComparisons(majorRanging),
    all_6_cells: buildComparisons(gatedTrades)
  };

  // Market filter tests across ALL years + IS/OOS + WF + ex-2022 + 2023-2026
  const filters: Array<{ id: string; label: string; keep: (t: TradeRecord) => boolean }> = [
    { id: 'baseline', label: 'No market filter (baseline)', keep: () => true },
    { id: 'btc_gt_sma200', label: 'BTC close > daily SMA200', keep: (t) => t.btcAboveSma200 === true },
    { id: 'coin_gt_ema200', label: 'Coin close > daily EMA200', keep: (t) => t.aboveEma200 === true },
    { id: 'btc_gt_ema50', label: 'BTC close > daily EMA50', keep: (t) => t.btcAboveEma50 === true },
    {
      id: 'btc_sma200_and_coin_ema200',
      label: 'BTC > SMA200 AND coin > EMA200',
      keep: (t) => t.btcAboveSma200 === true && t.aboveEma200 === true
    },
    {
      id: 'btc_sma200_or_coin_ema200',
      label: 'BTC > SMA200 OR coin > EMA200',
      keep: (t) => t.btcAboveSma200 === true || t.aboveEma200 === true
    }
  ];

  const scopes: Array<{ id: string; label: string; trades: TradeRecord[] }> = [
    { id: 'live_combined', label: 'Live cells (major:ranging + mid:ranging)', trades: liveTrades },
    { id: 'mid_ranging', label: 'mid:ranging', trades: midRanging },
    { id: 'major_ranging', label: 'major:ranging', trades: majorRanging },
    { id: 'all_6_cells', label: 'All 6 cells (all tiers x regimes)', trades: gatedTrades },
    { id: 'major_mid_all_regimes', label: 'Major + Mid (trending + ranging)', trades: gatedTrades.filter((t) => t.tier !== 'low_cap') },
    { id: 'low_cap_all_regimes', label: 'Low-cap (trending + ranging)', trades: gatedTrades.filter((t) => t.tier === 'low_cap') }
  ];

  const filterTests: Record<string, Record<string, any>> = {};
  for (const sc of scopes) {
    const baseEval = evalSet(sc.trades);
    filterTests[sc.id] = {};
    console.log(`\n=== MARKET FILTERS: ${sc.label} ===`);
    for (const f of filters) {
      const kept = sc.trades.filter(f.keep);
      const ev = evalSet(kept);
      const y2022 = evalSet(kept.filter((t) => t.entryYear === 2022));
      const ex2022 = evalSet(kept.filter((t) => t.entryYear !== 2022));
      const y2326 = evalSet(kept.filter((t) => t.entryYear >= 2023 && t.entryYear <= 2026));
      filterTests[sc.id][f.id] = {
        label: f.label,
        keptPct: sc.trades.length ? round((kept.length / sc.trades.length) * 100, 1) : 0,
        deltaExpPct: round(ev.expPct - baseEval.expPct, 3),
        deltaOosExpPct: round(ev.oosExpPct - baseEval.oosExpPct, 3),
        deltaDdPct: round(ev.maxDdPct - baseEval.maxDdPct, 2),
        deltaNetPnlUsd: round(ev.netPnlUsd - baseEval.netPnlUsd, 2),
        allYears: ev,
        y2022,
        ex2022,
        y2023_2026: y2326,
        byYear: summarizeByYear(kept)
      };
      console.log(
        `  ${f.id.padEnd(27)} | ${String(ev.trades).padStart(4)}t (${String(filterTests[sc.id][f.id].keptPct).padStart(5)}%) | exp ${fmtPct(ev.expPct, 3).padStart(8)} | PF ${ev.pf.toFixed(2).padStart(4)} | DD ${ev.maxDdPct.toFixed(1).padStart(5)}% | $${ev.netPnlUsd.toFixed(0).padStart(7)} | IS ${fmtPct(ev.isExpPct)}/${ev.isTrades}t | OOS ${fmtPct(ev.oosExpPct)}/${ev.oosTrades}t | WF ${ev.foldsPassed}/3 | 2022: ${y2022.trades}t ${fmtPct(y2022.expPct)} | ex22: ${fmtPct(ex2022.expPct)} | 23-26: ${fmtPct(y2326.expPct)} | ${ev.passed ? 'PASS' : 'FAIL'}`
      );
    }
  }

  // Note on 2018 & sample of 2018 trades
  const trades2018 = gatedTrades.filter((t) => t.entryYear === 2018);
  const live2018 = liveTrades.filter((t) => t.entryYear === 2018);
  const worst2022Live = [...liveTrades]
    .filter((t) => t.entryYear === 2022 && !t.win)
    .sort((a, b) => a.netPnlPct - b.netPnlPct)
    .slice(0, 15);
  const best2022Live = [...liveTrades]
    .filter((t) => t.entryYear === 2022 && t.win)
    .sort((a, b) => b.netPnlPct - a.netPnlPct)
    .slice(0, 10);

  // Concentration of 2022 live losers
  const lossBySymbol2022 = new Map<string, { trades: number; netPnlUsd: number }>();
  for (const t of liveTrades.filter((x) => x.entryYear === 2022 && !x.win)) {
    const prev = lossBySymbol2022.get(t.symbol) ?? { trades: 0, netPnlUsd: 0 };
    lossBySymbol2022.set(t.symbol, { trades: prev.trades + 1, netPnlUsd: round(prev.netPnlUsd + t.netPnlUsd, 2) });
  }
  const top2022LossSymbols = Array.from(lossBySymbol2022.entries())
    .map(([symbol, v]) => ({ symbol, ...v }))
    .sort((a, b) => a.netPnlUsd - b.netPnlUsd)
    .slice(0, 15);

  // Print quick summary of 2022 losers vs 2023-2026 winners (live cells)
  const lc = comparisons.live_combined;
  console.log('\n=== KEY FEATURE COMPARISON (LIVE CELLS: major:ranging + mid:ranging) ===');
  const rows: Array<[string, any, any, any, any]> = [
    ['count', lc.y2022_losers.count, lc.y2022_winners.count, lc.y2023_2026_winners.count, lc.y2023_2026_losers.count],
    ['avgNetPnlPct', lc.y2022_losers.avgNetPnlPct, lc.y2022_winners.avgNetPnlPct, lc.y2023_2026_winners.avgNetPnlPct, lc.y2023_2026_losers.avgNetPnlPct],
    ['mfePct (mean)', lc.y2022_losers.mfePct.mean, lc.y2022_winners.mfePct.mean, lc.y2023_2026_winners.mfePct.mean, lc.y2023_2026_losers.mfePct.mean],
    ['maePct (mean)', lc.y2022_losers.maePct.mean, lc.y2022_winners.maePct.mean, lc.y2023_2026_winners.maePct.mean, lc.y2023_2026_losers.maePct.mean],
    ['krutonsTotal (mean)', lc.y2022_losers.krutonsTotal.mean, lc.y2022_winners.krutonsTotal.mean, lc.y2023_2026_winners.krutonsTotal.mean, lc.y2023_2026_losers.krutonsTotal.mean],
    ['kMeanReversion (mean)', lc.y2022_losers.kMeanReversion.mean, lc.y2022_winners.kMeanReversion.mean, lc.y2023_2026_winners.kMeanReversion.mean, lc.y2023_2026_losers.kMeanReversion.mean],
    ['kMomentumTrend (mean)', lc.y2022_losers.kMomentumTrend.mean, lc.y2022_winners.kMomentumTrend.mean, lc.y2023_2026_winners.kMomentumTrend.mean, lc.y2023_2026_losers.kMomentumTrend.mean],
    ['kVolumeSurge (mean)', lc.y2022_losers.kVolumeSurge.mean, lc.y2022_winners.kVolumeSurge.mean, lc.y2023_2026_winners.kVolumeSurge.mean, lc.y2023_2026_losers.kVolumeSurge.mean],
    ['kVolatilityRegime (mean)', lc.y2022_losers.kVolatilityRegime.mean, lc.y2022_winners.kVolatilityRegime.mean, lc.y2023_2026_winners.kVolatilityRegime.mean, lc.y2023_2026_losers.kVolatilityRegime.mean],
    ['kLiquidity (mean)', lc.y2022_losers.kLiquidity.mean, lc.y2022_winners.kLiquidity.mean, lc.y2023_2026_winners.kLiquidity.mean, lc.y2023_2026_losers.kLiquidity.mean],
    ['volRatio (mean)', lc.y2022_losers.volRatio.mean, lc.y2022_winners.volRatio.mean, lc.y2023_2026_winners.volRatio.mean, lc.y2023_2026_losers.volRatio.mean],
    ['atrPct1d (mean)', lc.y2022_losers.atrPct1d.mean, lc.y2022_winners.atrPct1d.mean, lc.y2023_2026_winners.atrPct1d.mean, lc.y2023_2026_losers.atrPct1d.mean],
    ['bbWidthPct (mean)', lc.y2022_losers.bbWidthPct.mean, lc.y2022_winners.bbWidthPct.mean, lc.y2023_2026_winners.bbWidthPct.mean, lc.y2023_2026_losers.bbWidthPct.mean],
    ['adx14 (mean)', lc.y2022_losers.adx14.mean, lc.y2022_winners.adx14.mean, lc.y2023_2026_winners.adx14.mean, lc.y2023_2026_losers.adx14.mean],
    ['ema200SepSignedPct (mean)', lc.y2022_losers.ema200SepSignedPct.mean, lc.y2022_winners.ema200SepSignedPct.mean, lc.y2023_2026_winners.ema200SepSignedPct.mean, lc.y2023_2026_losers.ema200SepSignedPct.mean],
    ['ret14d (mean)', lc.y2022_losers.ret14d.mean, lc.y2022_winners.ret14d.mean, lc.y2023_2026_winners.ret14d.mean, lc.y2023_2026_losers.ret14d.mean],
    ['pctAboveEma200', lc.y2022_losers.pctAboveEma200, lc.y2022_winners.pctAboveEma200, lc.y2023_2026_winners.pctAboveEma200, lc.y2023_2026_losers.pctAboveEma200],
    ['pctBtcAboveSma200', lc.y2022_losers.pctBtcAboveSma200, lc.y2022_winners.pctBtcAboveSma200, lc.y2023_2026_winners.pctBtcAboveSma200, lc.y2023_2026_losers.pctBtcAboveSma200],
    ['btcSma200SepPct (mean)', lc.y2022_losers.btcSma200SepPct.mean, lc.y2022_winners.btcSma200SepPct.mean, lc.y2023_2026_winners.btcSma200SepPct.mean, lc.y2023_2026_losers.btcSma200SepPct.mean],
    ['pctBtcAboveEma50', lc.y2022_losers.pctBtcAboveEma50, lc.y2022_winners.pctBtcAboveEma50, lc.y2023_2026_winners.pctBtcAboveEma50, lc.y2023_2026_losers.pctBtcAboveEma50],
    ['btcRet20d (mean)', lc.y2022_losers.btcRet20d.mean, lc.y2022_winners.btcRet20d.mean, lc.y2023_2026_winners.btcRet20d.mean, lc.y2023_2026_losers.btcRet20d.mean]
  ];
  console.log(`  ${'feature'.padEnd(26)} | 22 Loss  | 22 Win   | 23-26 Win | 23-26 Loss`);
  for (const [name, a, b, c, d] of rows) {
    console.log(`  ${name.padEnd(26)} | ${String(a).padStart(8)} | ${String(b).padStart(8)} | ${String(c).padStart(9)} | ${String(d).padStart(10)}`);
  }

  const outPath = path.resolve(process.cwd(), 'data/s125_failure_analysis_results.json');
  fs.writeFileSync(
    outPath,
    JSON.stringify(
      {
        runAt: new Date().toISOString(),
        specFrozenAt: STAGE3_FROZEN_AT,
        stage35SourceRunAt: s35.runAt,
        dataFloor: '2018-01-01T00:00:00Z (strict NO 2017)',
        universeCount: bundles.length,
        btcDateRange: {
          firstDate: new Date(btcBundle.d1[0].time * 1000).toISOString().slice(0, 10),
          lastDate: new Date(btcBundle.d1[btcBundle.d1.length - 1].time * 1000).toISOString().slice(0, 10),
          bars: btcBundle.d1.length
        },
        survivorshipNote:
          'Universe consists of 94 currently liquid Binance USDT spot survivors (delisted 2018–2025 coins are absent).',
        scoringCoverage: {
          rawTrades: rawTrades.length,
          uniqueEntries: uniqueEntries.size,
          krutonsScoredOk: scoreMap.size,
          krutonsMissing: kMissing,
          tierGatedTrades: gatedTrades.length,
          liveCellTrades: liveTrades.length,
          btcSma200NullsOnGatedTrades: btcSma200Nulls
        },
        reconciliation,
        stage35ReferenceByYear: {
          mid_ranging: s35Rep.cells['mid:ranging'].byYear,
          major_ranging: s35Rep.cells['major:ranging'].byYear,
          mid_trending: s35Rep.cells['mid:trending'].byYear,
          major_trending: s35Rep.cells['major:trending'].byYear,
          low_cap_ranging: s35Rep.cells['low_cap:ranging'].byYear,
          low_cap_trending: s35Rep.cells['low_cap:trending'].byYear
        },
        byYear,
        trades2018Count: trades2018.length,
        live2018Trades: live2018,
        comparisons,
        filterTests,
        worst2022Live,
        best2022Live,
        top2022LossSymbols,
        liveTrades
      },
      null,
      2
    )
  );
  console.log(`\n[s125-fa] Saved full results to ${outPath}`);
}

main().catch((err) => {
  console.error('[s125-fa] Fatal:', err);
  process.exit(1);
});
