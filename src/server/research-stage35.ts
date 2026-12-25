import fs from 'fs';
import path from 'path';
import type { BacktestMetrics, Candle, StrategyId } from '../shared/types';
import {
  DAILY_SQUEEZE_STRATEGIES,
  DEFAULT_KRUTONS_WEIGHTS,
  STRATEGY_META
} from '../shared/types';
import { computeMetrics } from './backtester';
import {
  ALL_CELL_KEYS,
  classifyStage3Regime,
  makeCellKey,
  STAGE3_FROZEN_AT,
  TIER_RISK_RULES,
  type CellGateEntry,
  type CellGateTable,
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

type DailySqueezeId = keyof typeof DAILY_SQUEEZE_SPECS;

const STAGE35_STRATEGIES: StrategyId[] = [
  'don_r5_1d_20_10_bb_ema200',
  ...DAILY_SQUEEZE_STRATEGIES
];

interface Stage3CoinInput {
  symbol: string;
  quoteVolume24h: number;
  spreadBps: number;
  atrPct1d: number;
  tier: CoinTier;
}

interface CoinBundle {
  meta: Stage3CoinInput;
  d1: Candle[];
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
  entryYear: number;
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
        if (t < START_2018_SEC) continue; // strict NO-2017 guard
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

async function fetchWindowKlines(
  symbol: string,
  interval: '1h' | '4h',
  limit: number,
  endTimeMs: number
): Promise<Candle[]> {
  const url = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}&endTime=${endTimeMs}`;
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
            entryYear: new Date(open.entryTime * 1000).getUTCFullYear(),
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

function collectRawSqueezeSignals(bundles: CoinBundle[]): Set<string> {
  const keys = new Set<string>();
  for (const b of bundles) {
    const c = b.d1;
    if (c.length < D1_WARMUP + 25) continue;
    const cl = c.map((x) => x.close);
    for (let i = D1_WARMUP; i < c.length; i++) {
      const m = smaLast(cl.slice(i - 19, i + 1), 20);
      const sd = stdDevLast(cl.slice(i - 19, i + 1), 20, m);
      const upper = m + 2 * sd;
      if (!(cl[i] > upper && cl[i - 1] <= upper)) continue;
      if (!isBbCompressed(cl, i, 0.3, 5)) continue;
      keys.add(`${b.meta.symbol}:${c[i].time}`);
    }
  }
  return keys;
}

function simulateDailySqueeze(
  bundles: CoinBundle[],
  strategy: DailySqueezeId,
  h4UptrendMap: Map<string, boolean>
): TradeRec[] {
  const spec = DAILY_SQUEEZE_SPECS[strategy];
  const trades: TradeRec[] = [];

  for (const b of bundles) {
    const c = b.d1;
    if (c.length < D1_WARMUP + 25) continue;
    const cl = c.map((x) => x.close);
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
            entryYear: new Date(open.entryTime * 1000).getUTCFullYear(),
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
        if (!h4UptrendMap.get(`${b.meta.symbol}:${bar.time}`)) continue;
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
  const s3Path = path.resolve(process.cwd(), 'data/stage3_cell_results.json');
  const s3 = JSON.parse(fs.readFileSync(s3Path, 'utf8')) as {
    classifiedCoins: Stage3CoinInput[];
    strategyReports: Record<string, { cells: Record<CellKey, { passed: boolean; agg: BacktestMetrics }> }>;
  };
  const coins = s3.classifiedCoins;
  console.log(`[stage3.5] Pulling 2018-01-01 → 2026 daily candles for exact Stage 3 universe (${coins.length} coins, NO 2017)...`);

  const bundles: CoinBundle[] = [];
  const coverage: Array<{
    symbol: string;
    tier: CoinTier;
    bars: number;
    firstDate: string;
    lastDate: string;
    years: number[];
    has2018: boolean;
    has2017: boolean;
  }> = [];
  const bear2018Proof: Array<{
    symbol: string;
    bars2018: number;
    open2018: number;
    high2018: number;
    low2018: number;
    close2018: number;
    drawdownPct: number;
  }> = [];

  for (let i = 0; i < coins.length; i += 6) {
    const batch = coins.slice(i, i + 6);
    await Promise.all(
      batch.map(async (meta) => {
        const d1 = await fetchD1From2018(meta.symbol);
        if (d1.length === 0) return;

        const yearSet = new Set<number>();
        let has2017 = false;
        const bars2018: Candle[] = [];
        for (const bar of d1) {
          const y = new Date(bar.time * 1000).getUTCFullYear();
          if (y <= 2017) has2017 = true;
          yearSet.add(y);
          if (y === 2018) bars2018.push(bar);
        }
        const years = Array.from(yearSet).sort((a, b) => a - b);
        coverage.push({
          symbol: meta.symbol,
          tier: meta.tier,
          bars: d1.length,
          firstDate: new Date(d1[0].time * 1000).toISOString().slice(0, 10),
          lastDate: new Date(d1[d1.length - 1].time * 1000).toISOString().slice(0, 10),
          years,
          has2018: bars2018.length > 0,
          has2017
        });

        if (bars2018.length >= 100) {
          let hi = -Infinity;
          let lo = Infinity;
          for (const b of bars2018) {
            if (b.high > hi) hi = b.high;
            if (b.low < lo) lo = b.low;
          }
          bear2018Proof.push({
            symbol: meta.symbol,
            bars2018: bars2018.length,
            open2018: bars2018[0].open,
            high2018: hi,
            low2018: lo,
            close2018: bars2018[bars2018.length - 1].close,
            drawdownPct: round(((lo - hi) / hi) * 100, 1)
          });
        }

        const regimeByD1Idx: Array<{ regime: Stage3Regime; aboveEma200: boolean | null }> = new Array(d1.length);
        for (let k = 0; k < d1.length; k++) {
          if (k < 200) {
            regimeByD1Idx[k] = { regime: 'ranging', aboveEma200: null };
          } else {
            const rr = classifyStage3Regime(d1.slice(Math.max(0, k - 260), k + 1));
            regimeByD1Idx[k] = { regime: rr.regime, aboveEma200: rr.aboveEma200 };
          }
        }
        bundles.push({ meta, d1, regimeByD1Idx });
      })
    );
    if (i + 6 < coins.length) await sleep(150);
  }
  bundles.sort((a, b) => b.meta.quoteVolume24h - a.meta.quoteVolume24h);
  coverage.sort((a, b) => a.firstDate.localeCompare(b.firstDate) || a.symbol.localeCompare(b.symbol));
  bear2018Proof.sort((a, b) => a.drawdownPct - b.drawdownPct);

  const coinsWith2018 = coverage.filter((c) => c.has2018);
  const any2017 = coverage.some((c) => c.has2017);
  const yearCoverageCounts: Record<string, number> = {};
  for (let y = 2018; y <= 2026; y++) {
    yearCoverageCounts[String(y)] = coverage.filter((c) => c.years.includes(y)).length;
  }
  console.log(`[stage3.5] Loaded ${bundles.length}/${coins.length} coins | has2017=${any2017} | coinsWith2018=${coinsWith2018.length}`);
  console.log('[stage3.5] Coins present per year:', yearCoverageCounts);
  console.log('[stage3.5] 2018 bear market proof (selected):');
  for (const b of bear2018Proof.filter((x) => ['BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'XRPUSDT', 'LTCUSDT', 'ADAUSDT', 'TRXUSDT'].includes(x.symbol))) {
    console.log(`  ${b.symbol.padEnd(10)} ${b.bars2018}d | high ${b.high2018} → low ${b.low2018} (${b.drawdownPct}%) | close ${b.close2018}`);
  }

  // Fetch causal 4h EMA50>EMA200 alignment ONLY for unique squeeze breakout signal days (full 2018-2026 coverage!)
  const rawSqueezeKeys = Array.from(collectRawSqueezeSignals(bundles));
  console.log(`[stage3.5] Fetching causal 4h EMA50>EMA200 windows for ${rawSqueezeKeys.length} unique 2018–2026 squeeze signals...`);
  const h4UptrendMap = new Map<string, boolean>();
  let h4Ok = 0;
  let h4Missing = 0;
  for (let i = 0; i < rawSqueezeKeys.length; i += 10) {
    await Promise.all(
      rawSqueezeKeys.slice(i, i + 10).map(async (key) => {
        const [sym, tStr] = key.split(':');
        const tSec = Number(tStr);
        const h4 = await fetchWindowKlines(sym, '4h', 300, (tSec + 86_399) * 1000);
        if (h4.length < 205) {
          h4Missing++;
          h4UptrendMap.set(key, false);
          return;
        }
        const cl = h4.map((x) => x.close);
        const e50 = ema(cl, 50);
        const e200 = ema(cl, 200);
        const li = cl.length - 1;
        h4UptrendMap.set(key, cl[li] > e50[li] && e50[li] > e200[li]);
        h4Ok++;
      })
    );
    if (i + 10 < rawSqueezeKeys.length) await sleep(120);
  }
  console.log(`[stage3.5] 4h confluence windows: ok=${h4Ok}, missing/short=${h4Missing}`);

  // Simulate all 6 daily/4h strategies on full 2018–2026
  const rawTrades: TradeRec[] = [
    ...simulateDonchian(bundles),
    ...DAILY_SQUEEZE_STRATEGIES.flatMap((sid) => simulateDailySqueeze(bundles, sid as DailySqueezeId, h4UptrendMap))
  ];

  // Fetch exact causal 1h Krutons windows for every unique entry day
  const uniqueEntries = new Map<string, { symbol: string; entryTime: number; d1: Candle[] }>();
  for (const t of rawTrades) {
    const key = `${t.symbol}:${t.entryTime}`;
    if (!uniqueEntries.has(key)) {
      const b = bundles.find((x) => x.meta.symbol === t.symbol);
      if (b) uniqueEntries.set(key, { symbol: t.symbol, entryTime: t.entryTime, d1: b.d1 });
    }
  }
  console.log(`[stage3.5] Raw 2018–2026 daily/4h trades=${rawTrades.length} | unique entries to score via causal 1h Krutons=${uniqueEntries.size}`);
  const scoreMap = new Map<string, number>();
  let kMissing = 0;
  const arr = Array.from(uniqueEntries.entries());
  for (let i = 0; i < arr.length; i += 10) {
    await Promise.all(
      arr.slice(i, i + 10).map(async ([key, e]) => {
        const h1 = await fetchWindowKlines(e.symbol, '1h', 260, (e.entryTime + 86_399) * 1000);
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
        scoreMap.set(key, scoreKrutons(ind, DEFAULT_KRUTONS_WEIGHTS, 'momentum_breakout').total);
      })
    );
    if (i + 10 < arr.length) await sleep(120);
  }
  console.log(`[stage3.5] Causal 1h Krutons scored=${scoreMap.size}/${uniqueEntries.size} (missing=${kMissing})`);

  const gatedTrades: TradeRec[] = [];
  for (const t of rawTrades) {
    const k = scoreMap.get(`${t.symbol}:${t.entryTime}`);
    t.krutons = typeof k === 'number' ? k : null;
    if (t.krutons !== null && t.krutons >= TIER_RISK_RULES[t.tier].krutonsThreshold) {
      gatedTrades.push(t);
    }
  }

  // Evaluate 6 × 6 = 36 cells and diff verdicts against Stage 3
  const cellGateTable: CellGateTable = {};
  const strategyReports: Record<string, any> = {};
  const passingCells: Array<any> = [];
  const verdictChanges: Array<any> = [];

  for (const sid of STAGE35_STRATEGIES) {
    const sTrades = gatedTrades.filter((t) => t.strategy === sid);
    const cells: Record<CellKey, any> = {} as Record<CellKey, any>;
    const gateEntries: Partial<Record<CellKey, CellGateEntry>> = {};

    console.log(`\n--- ${sid} [2018–2026] (${sTrades.length} tier-gated trades) ---`);
    for (const ck of ALL_CELL_KEYS) {
      const [tier, regime] = ck.split(':') as [CoinTier, Stage3Regime];
      const ct = sTrades.filter((t) => t.cell === ck);
      const ev = evalMetrics(ct);
      const s3Cell = s3.strategyReports[sid]?.cells?.[ck];
      const prevPassed = Boolean(s3Cell?.passed);
      const changed = prevPassed !== ev.passed;

      const byYear: Record<string, { trades: number; expPct: number }> = {};
      for (const t of ct) {
        const yk = String(t.entryYear);
        if (!byYear[yk]) byYear[yk] = { trades: 0, expPct: 0 };
        byYear[yk].trades++;
      }
      for (const yk of Object.keys(byYear)) {
        const yt = ct.filter((t) => String(t.entryYear) === yk);
        byYear[yk].expPct = round(yt.reduce((s, x) => s + x.netPnlPct, 0) / yt.length, 2);
      }

      cells[ck] = {
        cell: ck,
        tier,
        regime,
        krutonsBar: TIER_RISK_RULES[tier].krutonsThreshold,
        sizeMult: TIER_RISK_RULES[tier].sizeMultiplier,
        prevStage3Passed: prevPassed,
        prevStage3Trades: s3Cell?.agg?.trades ?? 0,
        prevStage3ExpPct: s3Cell?.agg?.expectancyPct ?? 0,
        verdictChanged: changed,
        byYear,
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
          strategy: sid, cell: ck, trades: ev.agg.trades,
          expPct: round(ev.agg.expectancyPct, 3), pf: round(ev.agg.profitFactor, 2),
          isExpPct: round(ev.is.expectancyPct, 3), isTrades: ev.is.trades,
          oosExpPct: round(ev.oos.expectancyPct, 3), oosTrades: ev.oos.trades,
          wfPassed: ev.foldsPassed, exZecUsd: ev.exZecUsd, prevStage3Passed: prevPassed
        });
      }
      if (changed) {
        verdictChanges.push({
          strategy: sid, cell: ck, from: prevPassed ? 'PASS' : 'FAIL', to: ev.passed ? 'PASS' : 'FAIL',
          trades: ev.agg.trades, expPct: round(ev.agg.expectancyPct, 3), pf: round(ev.agg.profitFactor, 2),
          isExpPct: round(ev.is.expectancyPct, 3), oosExpPct: round(ev.oos.expectancyPct, 3),
          wfPassed: ev.foldsPassed, exZecUsd: ev.exZecUsd
        });
      }

      console.log(
        `  ${ck.padEnd(17)} | ${String(ev.agg.trades).padStart(3)}t (prev ${String(s3Cell?.agg?.trades ?? 0).padStart(3)}) | exp ${fmtPct(ev.agg.expectancyPct, 3).padStart(8)} | PF ${ev.agg.profitFactor.toFixed(2).padStart(5)} | IS ${fmtPct(ev.is.expectancyPct)}/${ev.is.trades}t | OOS ${fmtPct(ev.oos.expectancyPct)}/${ev.oos.trades}t | WF ${ev.foldsPassed}/3 | exZEC $${ev.exZecUsd.toFixed(0)} | ${ev.passed ? 'PASS' : 'FAIL'}${changed ? ' [CHANGED!]' : ''}`
      );
    }
    cellGateTable[sid] = gateEntries;
    strategyReports[sid] = {
      id: sid,
      name: STRATEGY_META[sid].name,
      window: '2018-01-01 → 2026 (coin lifetime, NO 2017)',
      totalTierGatedTrades: sTrades.length,
      passingCellCount: Object.values(cells).filter((c: any) => c.passed).length,
      cells
    };
  }

  console.log(`\n=== STAGE 3.5 PASSING CELLS: ${passingCells.length} / 36 daily/4h cells (VERDICT CHANGES vs Stage 3: ${verdictChanges.length}) ===`);
  for (const v of verdictChanges) {
    console.log(`  CHANGE: ${v.strategy} @ ${v.cell}: ${v.from} → ${v.to} | ${v.trades}t | exp ${fmtPct(v.expPct, 3)} | PF ${v.pf} | IS ${fmtPct(v.isExpPct)} | OOS ${fmtPct(v.oosExpPct)} | WF ${v.wfPassed}/3 | exZEC $${v.exZecUsd}`);
  }

  const outPath = path.resolve(process.cwd(), 'data/stage35_2018_2026_results.json');
  fs.writeFileSync(
    outPath,
    JSON.stringify(
      {
        runAt: new Date().toISOString(),
        specFrozenAt: STAGE3_FROZEN_AT,
        dataFloor: '2018-01-01T00:00:00Z (strict NO 2017)',
        any2017BarIncluded: any2017,
        legacy1hNote:
          'Legacy 1h strategies (mean_reversion, momentum_breakout, volatility_scanner) were NOT re-run back to 2018 (full 2018–26 1h history would require ~7.4M bars). Stage 3.5 covers the 6 daily/4h strategies on full 2018–2026 history.',
        universeCount: bundles.length,
        coinsWith2018Count: coinsWith2018.length,
        yearCoverageCounts,
        bear2018Proof,
        coverage,
        scoringCoverage: {
          rawSqueezeSignals: rawSqueezeKeys.length,
          h4ConfluenceOk: h4Ok,
          h4ConfluenceMissing: h4Missing,
          rawDaily4hTrades: rawTrades.length,
          tierGatedDaily4hTrades: gatedTrades.length,
          uniqueEntries: uniqueEntries.size,
          krutonsScoredOk: scoreMap.size,
          krutonsMissing: kMissing
        },
        totalCellsEvaluated: STAGE35_STRATEGIES.length * ALL_CELL_KEYS.length,
        passingCellCount: passingCells.length,
        passingCells,
        verdictChangeCount: verdictChanges.length,
        verdictChanges,
        cellGateTable,
        strategyReports
      },
      null,
      2
    )
  );
  console.log(`\n[stage3.5] Saved full results to ${outPath}`);
}

main().catch((err) => {
  console.error('[stage3.5] Fatal:', err);
  process.exit(1);
});
