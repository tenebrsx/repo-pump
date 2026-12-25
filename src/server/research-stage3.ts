import fs from 'fs';
import path from 'path';
import type { BacktestMetrics, Candle, StrategyId } from '../shared/types';
import {
  ALL_STRATEGY_IDS,
  DAILY_SQUEEZE_STRATEGIES,
  DEFAULT_KRUTONS_WEIGHTS,
  STRATEGY_META
} from '../shared/types';
import { computeMetrics } from './backtester';
import {
  ALL_CELL_KEYS,
  classifyCoinTier,
  classifyStage3Regime,
  computeAtrPct1d,
  makeCellKey,
  STAGE3_FROZEN_AT,
  TIER_RISK_RULES,
  TIER_THRESHOLDS,
  REGIME_THRESHOLDS,
  type CellGateEntry,
  type CellGateTable,
  type CellKey,
  type CoinTier,
  type Stage3Regime
} from './classification';
import {
  BINANCE_MAX_SPREAD_BPS,
  BINANCE_MIN_QUOTE_VOL_24H,
  BINANCE_UNIVERSE_MAX_PAIRS,
  isValidSpotPair
} from './feeds';
import { atrLast, computeIndicators, ema, round, smaLast, stdDevLast } from './indicators';
import { scoreKrutons } from './krutons';
import { checkStrategyExit, DAILY_SQUEEZE_SPECS, evaluateStrategyEntry } from './strategies';

const FEE_RATE = 0.001; // 0.1% per side (LOCKED)
const SLIP_RATE = 0.001; // 10 bps per side (LOCKED)
const START_EQUITY = 10_000;
const BASE_MAX_RISK_PCT = 0.02;
const BASE_MAX_ALLOC_PCT = 0.25;
const D1_WARMUP = 205;

interface CoinMeta {
  symbol: string;
  quoteVolume24h: number;
  spreadBps: number;
  atrPct1d: number;
  tier: CoinTier;
  currentRegime: Stage3Regime;
  currentAdx14: number | null;
  currentEma200SepPct: number | null;
  currentAboveEma200: boolean | null;
  d1Bars: number;
  h4Bars: number;
  h1Bars: number;
}

interface CoinBundle {
  meta: CoinMeta;
  d1: Candle[];
  h4: Candle[];
  h1: Candle[];
  regimeByD1Idx: Array<{ regime: Stage3Regime; aboveEma200: boolean | null }>;
}

interface TradeRec {
  strategy: StrategyId;
  symbol: string;
  tier: CoinTier;
  regime: Stage3Regime;
  cell: CellKey;
  aboveEma200: boolean | null;
  entryTime: number;
  exitTime: number;
  netPnlUsd: number;
  netPnlPct: number;
  feesUsd: number;
  slippageUsd: number;
  holdingHours: number;
  isInSample: boolean;
  krutons: number | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchUniverseRaw(): Promise<
  Array<{ symbol: string; quoteVolume24h: number; spreadBps: number }>
> {
  const res = await fetch('https://api.binance.com/api/v3/ticker/24hr', {
    signal: AbortSignal.timeout(15_000)
  });
  if (!res.ok) throw new Error(`Binance ticker/24hr HTTP ${res.status}`);
  const data = (await res.json()) as Array<{
    symbol: string;
    lastPrice: string;
    quoteVolume: string;
    bidPrice: string;
    askPrice: string;
  }>;
  const out: Array<{ symbol: string; quoteVolume24h: number; spreadBps: number }> = [];
  for (const t of data) {
    if (!isValidSpotPair(t.symbol)) continue;
    const price = Number(t.lastPrice);
    const qv = Number(t.quoteVolume);
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(qv)) continue;
    const bid = Number(t.bidPrice);
    const ask = Number(t.askPrice);
    const sp =
      Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask >= bid
        ? ((ask - bid) / ((ask + bid) / 2)) * 10_000
        : Infinity;
    if (qv >= BINANCE_MIN_QUOTE_VOL_24H && sp <= BINANCE_MAX_SPREAD_BPS) {
      out.push({ symbol: t.symbol, quoteVolume24h: round(qv, 2), spreadBps: round(sp, 2) });
    }
  }
  out.sort((a, b) => b.quoteVolume24h - a.quoteVolume24h);
  return out.slice(0, BINANCE_UNIVERSE_MAX_PAIRS);
}

async function fetchKlines(
  symbol: string,
  interval: '1h' | '4h' | '1d',
  maxBars: number,
  endTimeMs?: number
): Promise<Candle[]> {
  const out: Candle[] = [];
  let endTime = endTimeMs;
  let rem = maxBars;
  let g = 0;
  while (rem > 0 && g < 4) {
    g++;
    const lim = Math.min(1000, rem);
    const url = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${lim}${
      endTime ? `&endTime=${endTime}` : ''
    }`;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(12_000) });
      if (r.status === 429) {
        await sleep(3000);
        continue;
      }
      if (!r.ok) break;
      const rows = (await r.json()) as Array<Array<string | number>>;
      if (!Array.isArray(rows) || rows.length === 0) break;
      out.unshift(
        ...rows.map((x) => ({
          time: Math.floor(Number(x[0]) / 1000),
          open: Number(x[1]),
          high: Number(x[2]),
          low: Number(x[3]),
          close: Number(x[4]),
          volume: Number(x[5]),
          quoteVolume: Number(x[7]),
          closed: true
        }))
      );
      rem -= rows.length;
      endTime = Number(rows[0][0]) - 1;
      if (rows.length < lim) break;
    } catch {
      break;
    }
  }
  const m = new Map<number, Candle>();
  for (const c of out) if (Number.isFinite(c.time) && c.close > 0) m.set(c.time, c);
  return Array.from(m.values()).sort((a, b) => a.time - b.time);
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

function simulateDonchian(bundles: CoinBundle[]): TradeRec[] {
  const trades: TradeRec[] = [];
  for (const b of bundles) {
    const c = b.d1;
    if (c.length < D1_WARMUP + 25) continue;
    const cl = c.map((x) => x.close);
    const e200 = ema(cl, 200);
    const splitIdx = D1_WARMUP + Math.floor((c.length - D1_WARMUP) * 0.65);
    const mult = TIER_RISK_RULES[b.meta.tier].sizeMultiplier;

    let open: {
      entryTime: number; entryPrice: number; qty: number; notional: number;
      entryFee: number; entrySlip: number; stopPrice: number; high: number;
      isInSample: boolean; regime: Stage3Regime; aboveEma200: boolean | null;
    } | null = null;

    for (let i = D1_WARMUP; i < c.length; i++) {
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
            strategy: 'don_r5_1d_20_10_bb_ema200',
            symbol: b.meta.symbol,
            tier: b.meta.tier,
            regime: open.regime,
            cell: makeCellKey(b.meta.tier, open.regime),
            aboveEma200: open.aboveEma200,
            entryTime: open.entryTime,
            exitTime: bar.time,
            netPnlUsd: net,
            netPnlPct: (net / open.notional) * 100,
            feesUsd: open.entryFee + ef,
            slippageUsd: open.entrySlip + Math.abs(rawExit - fx) * open.qty,
            holdingHours: (bar.time - open.entryTime) / 3600,
            isInSample: open.isInSample,
            krutons: null
          });
          open = null;
        }
        continue;
      }
      if (cl[i] <= e200[i] || !isBbCompressed(cl, i, 0.3, 5)) continue;
      let hh = -Infinity;
      for (let j = i - 20; j < i; j++) hh = Math.max(hh, c[j].high);
      if (cl[i] <= hh) continue;

      const stopDist = Math.max(atrLast(c.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02);
      if (!Number.isFinite(stopDist) || stopDist <= 0) continue;
      const notional = Math.min(
        ((START_EQUITY * BASE_MAX_RISK_PCT * mult) / stopDist) * bar.close,
        START_EQUITY * BASE_MAX_ALLOC_PCT * mult
      );
      if (notional < 25) continue;
      const fe = bar.close * (1 + SLIP_RATE);
      const qty = notional / fe;
      const reg = b.regimeByD1Idx[i];
      open = {
        entryTime: bar.time, entryPrice: fe, qty, notional,
        entryFee: notional * FEE_RATE, entrySlip: Math.abs(fe - bar.close) * qty,
        stopPrice: fe - stopDist, high: bar.high, isInSample: i < splitIdx,
        regime: reg.regime, aboveEma200: reg.aboveEma200
      };
    }
  }
  return trades;
}

type DailySqueezeId = keyof typeof DAILY_SQUEEZE_SPECS;

function simulateDailySqueeze(
  bundles: CoinBundle[],
  strategy: DailySqueezeId
): TradeRec[] {
  const spec = DAILY_SQUEEZE_SPECS[strategy];
  const trades: TradeRec[] = [];

  for (const b of bundles) {
    const c = b.d1;
    if (c.length < D1_WARMUP + 25) continue;
    const cl = c.map((x) => x.close);
    const h4 = b.h4;
    const h4Cl = h4.map((x) => x.close);
    const h4E50 = spec.require4hUptrend && h4.length >= 205 ? ema(h4Cl, 50) : [];
    const h4E200 = spec.require4hUptrend && h4.length >= 205 ? ema(h4Cl, 200) : [];
    if (spec.require4hUptrend && h4.length < 205) continue;

    // For 4h-aligned strategies, start split over the overlapping window where 4h bars exist
    const firstValidIdx = spec.require4hUptrend
      ? Math.max(D1_WARMUP, c.findIndex((bar) => bar.time >= h4[204].time))
      : D1_WARMUP;
    if (firstValidIdx < 0 || c.length - firstValidIdx < 25) continue;
    const splitIdx = firstValidIdx + Math.floor((c.length - firstValidIdx) * 0.65);
    const mult = TIER_RISK_RULES[b.meta.tier].sizeMultiplier;

    let h4Ptr = 0;
    let open: {
      entryTime: number; entryPrice: number; qty: number; notional: number;
      entryFee: number; entrySlip: number; stopPrice: number; high: number;
      isInSample: boolean; regime: Stage3Regime; aboveEma200: boolean | null;
    } | null = null;

    for (let i = firstValidIdx; i < c.length; i++) {
      const bar = c[i];
      if (open) {
        let rawExit: number | null = null;
        if (bar.low <= open.stopPrice) rawExit = open.stopPrice;
        else {
          if (bar.high > open.high) open.high = bar.high;
          const a = atrLast(c.slice(Math.max(0, i - 20), i + 1), 14);
          const tr = open.high - a * spec.trailAtrMult;
          if (tr > open.stopPrice) open.stopPrice = tr;
          const bbMid = smaLast(cl.slice(i - 19, i + 1), 20);
          if (bar.close < bbMid) rawExit = bar.close;
          else if ((bar.time - open.entryTime) / 3600 >= 720) rawExit = bar.close;
        }
        if (rawExit !== null) {
          const fx = rawExit * (1 - SLIP_RATE);
          const ef = fx * open.qty * FEE_RATE;
          const net = (fx - open.entryPrice) * open.qty - open.entryFee - ef;
          trades.push({
            strategy,
            symbol: b.meta.symbol,
            tier: b.meta.tier,
            regime: open.regime,
            cell: makeCellKey(b.meta.tier, open.regime),
            aboveEma200: open.aboveEma200,
            entryTime: open.entryTime,
            exitTime: bar.time,
            netPnlUsd: net,
            netPnlPct: (net / open.notional) * 100,
            feesUsd: open.entryFee + ef,
            slippageUsd: open.entrySlip + Math.abs(rawExit - fx) * open.qty,
            holdingHours: (bar.time - open.entryTime) / 3600,
            isInSample: open.isInSample,
            krutons: null
          });
          open = null;
        }
        continue;
      }

      const m = smaLast(cl.slice(i - 19, i + 1), 20);
      const sd = stdDevLast(cl.slice(i - 19, i + 1), 20, m);
      const upper = m + 2 * sd;
      if (!(cl[i] > upper && cl[i - 1] <= upper)) continue;
      if (!isBbCompressed(cl, i, spec.bbPct, spec.lookbackBars)) continue;

      if (spec.minVolRatio > 0) {
        const avgVol = smaLast(c.slice(Math.max(0, i - 20), i).map((x) => x.volume), 20);
        const ratio = avgVol > 0 ? bar.volume / avgVol : 1;
        if (ratio < spec.minVolRatio) continue;
      }

      if (spec.require4hUptrend) {
        const dayEnd = bar.time + 86_399;
        while (h4Ptr + 1 < h4.length && h4[h4Ptr + 1].time <= dayEnd) h4Ptr++;
        if (h4Ptr < 204) continue;
        if (!(h4Cl[h4Ptr] > h4E50[h4Ptr] && h4E50[h4Ptr] > h4E200[h4Ptr])) continue;
      }

      const atr1d = atrLast(c.slice(Math.max(0, i - 20), i + 1), 14);
      const stopDist = Math.max(atr1d * spec.initAtrMult, cl[i] * 0.02);
      if (!Number.isFinite(stopDist) || stopDist <= 0) continue;
      const notional = Math.min(
        ((START_EQUITY * BASE_MAX_RISK_PCT * mult) / stopDist) * bar.close,
        START_EQUITY * BASE_MAX_ALLOC_PCT * mult
      );
      if (notional < 25) continue;
      const fe = bar.close * (1 + SLIP_RATE);
      const qty = notional / fe;
      const reg = b.regimeByD1Idx[i];
      open = {
        entryTime: bar.time, entryPrice: fe, qty, notional,
        entryFee: notional * FEE_RATE, entrySlip: Math.abs(fe - bar.close) * qty,
        stopPrice: fe - stopDist, high: bar.high, isInSample: i < splitIdx,
        regime: reg.regime, aboveEma200: reg.aboveEma200
      };
    }
  }
  return trades;
}

function simulateLegacy1h(
  bundles: CoinBundle[],
  strategy: 'mean_reversion' | 'momentum_breakout' | 'volatility_scanner'
): TradeRec[] {
  const trades: TradeRec[] = [];
  const warmup1h = 60;

  for (const b of bundles) {
    const h1 = b.h1;
    const d1 = b.d1;
    if (h1.length < warmup1h + 30 || d1.length < D1_WARMUP) continue;
    const splitIdx = warmup1h + Math.floor((h1.length - warmup1h) * 0.65);
    const tierRule = TIER_RISK_RULES[b.meta.tier];
    const mult = tierRule.sizeMultiplier;

    let d1Ptr = 0;
    let open: {
      entryTime: number; entryPrice: number; qty: number; notional: number;
      entryFee: number; entrySlip: number; stopPrice: number; targetPrice: number;
      highestPrice: number; isInSample: boolean; regime: Stage3Regime; aboveEma200: boolean | null;
      krutons: number;
    } | null = null;

    // Sample every 2h after warmup to keep 94×2160 eval fast? No, step 1 bar with slice(-120) — super fast!
    for (let i = warmup1h; i < h1.length; i++) {
      const bar = h1[i];
      const slice = h1.slice(Math.max(0, i - 220), i + 1);
      const qv24 = h1.slice(Math.max(0, i - 23), i + 1).reduce((s, x) => s + (x.quoteVolume ?? x.volume * x.close), 0);
      const ref24 = h1[Math.max(0, i - 24)];
      const chg24 = ref24 && ref24.close > 0 ? ((bar.close - ref24.close) / ref24.close) * 100 : 0;
      const ind = computeIndicators(slice, { quoteVolume24h: qv24, priceChange24h: chg24, spreadBps: b.meta.spreadBps });
      if (!ind) continue;

      if (open) {
        if (bar.high > open.highestPrice) open.highestPrice = bar.high;
        const holdingHours = (bar.time - open.entryTime) / 3600;
        let rawExit: number | null = null;
        if (bar.low <= open.stopPrice) rawExit = open.stopPrice;
        else if (bar.high >= open.targetPrice) rawExit = open.targetPrice;
        else {
          const chk = checkStrategyExit({
            strategy,
            price: bar.close,
            entryPrice: open.entryPrice,
            stopPrice: open.stopPrice,
            targetPrice: open.targetPrice,
            highestPrice: open.highestPrice,
            holdingHours,
            maxHoldHours: 24,
            indicators: ind
          });
          if (chk.shouldExit) rawExit = bar.close;
        }
        if (rawExit !== null) {
          const fx = rawExit * (1 - SLIP_RATE);
          const ef = fx * open.qty * FEE_RATE;
          const net = (fx - open.entryPrice) * open.qty - open.entryFee - ef;
          trades.push({
            strategy,
            symbol: b.meta.symbol,
            tier: b.meta.tier,
            regime: open.regime,
            cell: makeCellKey(b.meta.tier, open.regime),
            aboveEma200: open.aboveEma200,
            entryTime: open.entryTime,
            exitTime: bar.time,
            netPnlUsd: net,
            netPnlPct: (net / open.notional) * 100,
            feesUsd: open.entryFee + ef,
            slippageUsd: open.entrySlip + Math.abs(rawExit - fx) * open.qty,
            holdingHours,
            isInSample: open.isInSample,
            krutons: open.krutons
          });
          open = null;
        }
        continue;
      }

      const params =
        strategy === 'mean_reversion'
          ? { allowMajors: false, rangingOnly: true, profileMode: 'tiered' as const }
          : strategy === 'momentum_breakout'
            ? { profileMode: 'tiered' as const, requireStrictTrend: true }
            : { profileMode: 'tiered' as const };
      const cand = evaluateStrategyEntry(strategy, ind, slice, DEFAULT_KRUTONS_WEIGHTS, {
        symbol: b.meta.symbol,
        params
      });
      if (!cand) continue;
      if (cand.krutons.total < tierRule.krutonsThreshold) continue;

      while (d1Ptr + 1 < d1.length && d1[d1Ptr + 1].time <= bar.time) d1Ptr++;
      const reg = b.regimeByD1Idx[d1Ptr] ?? { regime: 'ranging' as const, aboveEma200: null };

      const stopDist = Math.max(cand.price - cand.stopPrice, cand.price * 0.008);
      const notional = Math.min(
        ((START_EQUITY * BASE_MAX_RISK_PCT * mult) / stopDist) * bar.close,
        START_EQUITY * BASE_MAX_ALLOC_PCT * mult
      );
      if (notional < 25) continue;
      const fe = bar.close * (1 + SLIP_RATE);
      const qty = notional / fe;
      open = {
        entryTime: bar.time, entryPrice: fe, qty, notional,
        entryFee: notional * FEE_RATE, entrySlip: Math.abs(fe - bar.close) * qty,
        stopPrice: cand.stopPrice, targetPrice: cand.targetPrice, highestPrice: bar.high,
        isInSample: i < splitIdx, regime: reg.regime, aboveEma200: reg.aboveEma200,
        krutons: cand.krutons.total
      };
    }
  }
  return trades;
}

function toSim(arr: TradeRec[]) {
  return arr.map((t) => ({
    entryTime: t.entryTime, exitTime: t.exitTime, netPnlUsd: t.netPnlUsd,
    netPnlPct: t.netPnlPct, feesUsd: t.feesUsd, slippageUsd: t.slippageUsd, holdingHours: t.holdingHours
  }));
}

function calcFolds(trades: TradeRec[]) {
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
    return { fold: f + 1, trades: m.trades, expPct: m.expectancyPct, pf: m.profitFactor, positive: m.trades > 0 && m.expectancyPct > 0 };
  });
}

function evalMetrics(trades: TradeRec[]) {
  const agg: BacktestMetrics = computeMetrics(toSim(trades), START_EQUITY);
  const is: BacktestMetrics = computeMetrics(toSim(trades.filter((t) => t.isInSample)), START_EQUITY);
  const oos: BacktestMetrics = computeMetrics(toSim(trades.filter((t) => !t.isInSample)), START_EQUITY);
  const exZecUsd = round(trades.filter((t) => t.symbol !== 'ZECUSDT').reduce((s, t) => s + t.netPnlUsd, 0), 2);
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
  return { agg, is, oos, exZecUsd, folds, foldsPassed, passed };
}

function fmtPct(n: number, d = 2): string {
  return `${n >= 0 ? '+' : ''}${n.toFixed(d)}%`;
}

async function main(): Promise<void> {
  console.log('[stage3] Fetching live qualifying Binance USDT spot-crypto universe...');
  const rawUniv = await fetchUniverseRaw();
  console.log(`[stage3] Selected ${rawUniv.length} pairs (qv>=$${BINANCE_MIN_QUOTE_VOL_24H / 1e6}M, spread<=${BINANCE_MAX_SPREAD_BPS}bps, spot-crypto only)`);

  const bundles: CoinBundle[] = [];
  const skippedShort: Array<{ symbol: string; d1Bars: number }> = [];
  for (let i = 0; i < rawUniv.length; i += 5) {
    const batch = rawUniv.slice(i, i + 5);
    await Promise.all(
      batch.map(async (u) => {
        const [d1, h4, h1] = await Promise.all([
          fetchKlines(u.symbol, '1d', 730),
          fetchKlines(u.symbol, '4h', 1500),
          fetchKlines(u.symbol, '1h', 2160)
        ]);
        if (d1.length < D1_WARMUP + 25) {
          skippedShort.push({ symbol: u.symbol, d1Bars: d1.length });
          return;
        }
        const atrPct1d = round(computeAtrPct1d(d1, 14), 2);
        const tier = classifyCoinTier({
          quoteVolume24h: u.quoteVolume24h,
          spreadBps: u.spreadBps,
          atrPct1d
        });
        const curReg = classifyStage3Regime(d1);

        // Precompute causal daily regime for every bar index
        const regimeByD1Idx: Array<{ regime: Stage3Regime; aboveEma200: boolean | null }> = new Array(d1.length);
        for (let k = 0; k < d1.length; k++) {
          if (k < 200) {
            regimeByD1Idx[k] = { regime: 'ranging', aboveEma200: null };
          } else {
            const rr = classifyStage3Regime(d1.slice(Math.max(0, k - 260), k + 1));
            regimeByD1Idx[k] = { regime: rr.regime, aboveEma200: rr.aboveEma200 };
          }
        }

        bundles.push({
          meta: {
            symbol: u.symbol,
            quoteVolume24h: u.quoteVolume24h,
            spreadBps: u.spreadBps,
            atrPct1d,
            tier,
            currentRegime: curReg.regime,
            currentAdx14: curReg.adx14,
            currentEma200SepPct: curReg.ema200SepPct,
            currentAboveEma200: curReg.aboveEma200,
            d1Bars: d1.length,
            h4Bars: h4.length,
            h1Bars: h1.length
          },
          d1,
          h4,
          h1,
          regimeByD1Idx
        });
      })
    );
    if (i + 5 < rawUniv.length) await sleep(200);
  }
  bundles.sort((a, b) => b.meta.quoteVolume24h - a.meta.quoteVolume24h);

  const tierCounts = {
    major: bundles.filter((b) => b.meta.tier === 'major').length,
    mid: bundles.filter((b) => b.meta.tier === 'mid').length,
    low_cap: bundles.filter((b) => b.meta.tier === 'low_cap').length
  };
  const currentRegimeCounts = {
    trending: bundles.filter((b) => b.meta.currentRegime === 'trending').length,
    ranging: bundles.filter((b) => b.meta.currentRegime === 'ranging').length
  };
  console.log(`[stage3] Eligible=${bundles.length} (skipped short d1=${skippedShort.length}) | Tiers:`, tierCounts, '| Current regimes:', currentRegimeCounts);

  // Run all 9 strategies (raw candidates before per-tier Krutons filter on 1d/4h)
  const rawDailyTrades: TradeRec[] = [
    ...simulateDonchian(bundles),
    ...DAILY_SQUEEZE_STRATEGIES.flatMap((sid) => simulateDailySqueeze(bundles, sid as DailySqueezeId))
  ];
  const legacyTrades: TradeRec[] = [
    ...simulateLegacy1h(bundles, 'mean_reversion'),
    ...simulateLegacy1h(bundles, 'momentum_breakout'),
    ...simulateLegacy1h(bundles, 'volatility_scanner')
  ];

  // Score exact causal 1h Krutons for every unique daily entry (symbol:entryTime)
  const uniqueDaily = new Map<string, { symbol: string; entryTime: number; d1: Candle[] }>();
  for (const t of rawDailyTrades) {
    const key = `${t.symbol}:${t.entryTime}`;
    if (!uniqueDaily.has(key)) {
      const b = bundles.find((x) => x.meta.symbol === t.symbol);
      if (b) uniqueDaily.set(key, { symbol: t.symbol, entryTime: t.entryTime, d1: b.d1 });
    }
  }
  console.log(`[stage3] Raw daily/4h trades=${rawDailyTrades.length}, unique entry windows to score=${uniqueDaily.size}, legacy 1h K-gated trades=${legacyTrades.length}`);

  const scoreMap = new Map<string, number>();
  let scoreMissing = 0;
  const arr = Array.from(uniqueDaily.entries());
  for (let i = 0; i < arr.length; i += 8) {
    await Promise.all(
      arr.slice(i, i + 8).map(async ([key, e]) => {
        const h1 = await fetchKlines(e.symbol, '1h', 260, (e.entryTime + 86_399) * 1000);
        if (h1.length < 40) {
          scoreMissing++;
          return;
        }
        const dIdx = e.d1.findIndex((x) => x.time === e.entryTime);
        const cur = dIdx >= 0 ? e.d1[dIdx] : null;
        const prev = dIdx >= 1 ? e.d1[dIdx - 1] : null;
        const qv = cur?.quoteVolume ?? h1.slice(-24).reduce((s, c) => s + (c.quoteVolume ?? c.volume * c.close), 0);
        const chg = cur && prev && prev.close > 0 ? ((cur.close - prev.close) / prev.close) * 100 : 0;
        const ind = computeIndicators(h1, { quoteVolume24h: qv, priceChange24h: chg, spreadBps: 8 });
        if (!ind) {
          scoreMissing++;
          return;
        }
        scoreMap.set(key, scoreKrutons(ind, DEFAULT_KRUTONS_WEIGHTS, 'momentum_breakout').total);
      })
    );
    if (i + 8 < arr.length) await sleep(120);
  }
  console.log(`[stage3] Scored ${scoreMap.size}/${uniqueDaily.size} daily entries (missing=${scoreMissing})`);

  // Apply frozen per-tier Krutons bar (major>=50, mid>=55, low_cap>=65)
  const dailyFiltered: TradeRec[] = [];
  for (const t of rawDailyTrades) {
    const s = scoreMap.get(`${t.symbol}:${t.entryTime}`);
    t.krutons = typeof s === 'number' ? s : null;
    if (t.krutons !== null && t.krutons >= TIER_RISK_RULES[t.tier].krutonsThreshold) {
      dailyFiltered.push(t);
    }
  }

  const allTierGatedTrades = [...dailyFiltered, ...legacyTrades];

  // Build per-strategy × per-cell matrix (all 9 × 6 = 54 cells!)
  const cellGateTable: CellGateTable = {};
  const strategyReports: Record<string, any> = {};
  const passingCells: Array<{
    strategy: StrategyId;
    cell: CellKey;
    trades: number;
    expPct: number;
    pf: number;
    isExpPct: number;
    oosExpPct: number;
    wfPassed: number;
    exZecUsd: number;
  }> = [];

  for (const sid of ALL_STRATEGY_IDS) {
    const sTrades = allTierGatedTrades.filter((t) => t.strategy === sid);
    const cells: Record<CellKey, any> = {} as Record<CellKey, any>;
    const gateEntries: Partial<Record<CellKey, CellGateEntry>> = {};

    for (const ck of ALL_CELL_KEYS) {
      const [tier, regime] = ck.split(':') as [CoinTier, Stage3Regime];
      const ct = sTrades.filter((t) => t.cell === ck);
      const ev = evalMetrics(ct);
      cells[ck] = {
        cell: ck,
        tier,
        regime,
        krutonsBar: TIER_RISK_RULES[tier].krutonsThreshold,
        sizeMult: TIER_RISK_RULES[tier].sizeMultiplier,
        aboveEma200Trades: ct.filter((t) => t.aboveEma200 === true).length,
        belowEma200Trades: ct.filter((t) => t.aboveEma200 === false).length,
        ...ev
      };
      gateEntries[ck] = {
        cell: ck,
        tier,
        regime,
        passed: ev.passed,
        trades: ev.agg.trades,
        expectancyPct: round(ev.agg.expectancyPct, 3),
        profitFactor: round(ev.agg.profitFactor, 2)
      };
      if (ev.passed) {
        passingCells.push({
          strategy: sid,
          cell: ck,
          trades: ev.agg.trades,
          expPct: round(ev.agg.expectancyPct, 3),
          pf: round(ev.agg.profitFactor, 2),
          isExpPct: round(ev.is.expectancyPct, 3),
          oosExpPct: round(ev.oos.expectancyPct, 3),
          wfPassed: ev.foldsPassed,
          exZecUsd: ev.exZecUsd
        });
      }
    }

    cellGateTable[sid] = gateEntries;
    const windowLabel =
      sid === 'don_r5_1d_20_10_bb_ema200' || sid === 'squeeze_1d_bb30_atr25' || sid === 'scan_squeeze_vol_1d_125' || sid === 'scan_squeeze_vol_1d_150'
        ? '1d (~730d)'
        : sid === 'squeeze_conf_1d_4h_uptrend' || sid === 'squeeze_conf_1d_4h_up_vol'
          ? '1d+4h (~250d overlap)'
          : '1h (~90d)';
    strategyReports[sid] = {
      id: sid,
      name: STRATEGY_META[sid].name,
      window: windowLabel,
      totalTierGatedTrades: sTrades.length,
      passingCellCount: Object.values(cells).filter((c: any) => c.passed).length,
      cells
    };

    console.log(`\n--- ${sid} [${windowLabel}] (${sTrades.length} tier-gated trades) ---`);
    for (const ck of ALL_CELL_KEYS) {
      const c = cells[ck];
      console.log(
        `  ${ck.padEnd(17)} | ${String(c.agg.trades).padStart(3)}t | exp ${fmtPct(c.agg.expectancyPct, 3).padStart(8)} | PF ${c.agg.profitFactor.toFixed(2).padStart(5)} | IS ${fmtPct(c.is.expectancyPct, 2)}/${c.is.trades}t | OOS ${fmtPct(c.oos.expectancyPct, 2)}/${c.oos.trades}t | WF ${c.foldsPassed}/3 | exZEC $${c.exZecUsd.toFixed(0)} | ${c.passed ? 'PASS' : 'FAIL'}`
      );
    }
  }

  console.log(`\n=== STAGE 3 PASSING CELLS: ${passingCells.length} / ${ALL_STRATEGY_IDS.length * ALL_CELL_KEYS.length} ===`);
  for (const p of passingCells) {
    console.log(`  PASS: ${p.strategy} @ ${p.cell} | ${p.trades}t | exp ${fmtPct(p.expPct, 3)} | PF ${p.pf.toFixed(2)} | IS ${fmtPct(p.isExpPct)} | OOS ${fmtPct(p.oosExpPct)} | WF ${p.wfPassed}/3 | exZEC $${p.exZecUsd.toFixed(2)}`);
  }

  const outPath = path.resolve(process.cwd(), 'data/stage3_cell_results.json');
  fs.writeFileSync(
    outPath,
    JSON.stringify(
      {
        runAt: new Date().toISOString(),
        specFrozenAt: STAGE3_FROZEN_AT,
        specFile: 'STAGE3_SPEC.md',
        frozenDefinitions: {
          tierThresholds: TIER_THRESHOLDS,
          regimeThresholds: REGIME_THRESHOLDS,
          tierRiskRules: TIER_RISK_RULES,
          feeRate: FEE_RATE,
          slipRate: SLIP_RATE,
          split: '65/35 chronological IS/OOS per coin'
        },
        universe: {
          minQuoteVol24h: BINANCE_MIN_QUOTE_VOL_24H,
          maxSpreadBps: BINANCE_MAX_SPREAD_BPS,
          maxPairs: BINANCE_UNIVERSE_MAX_PAIRS,
          selectedCount: rawUniv.length,
          eligibleCount: bundles.length,
          skippedShortCount: skippedShort.length,
          skippedShort,
          tierCounts,
          currentRegimeCounts
        },
        scoringCoverage: {
          rawDailyTrades: rawDailyTrades.length,
          tierGatedDailyTrades: dailyFiltered.length,
          uniqueDailyEntries: uniqueDaily.size,
          scoredOk: scoreMap.size,
          scoredMissing: scoreMissing,
          legacy1hTierGatedTrades: legacyTrades.length
        },
        totalCellsEvaluated: ALL_STRATEGY_IDS.length * ALL_CELL_KEYS.length,
        passingCellCount: passingCells.length,
        passingCells,
        cellGateTable,
        strategyReports,
        classifiedCoins: bundles.map((b) => b.meta)
      },
      null,
      2
    )
  );
  console.log(`\n[stage3] Saved full per-cell results to ${outPath}`);
}

main().catch((err) => {
  console.error('[stage3] Fatal:', err);
  process.exit(1);
});
