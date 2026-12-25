import fs from 'fs';
import path from 'path';
import type { BacktestMetrics, Candle } from '../shared/types';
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

const START_2018_MS = Date.parse('2018-01-01T00:00:00Z'); // Hard floor: NO 2017 data!
const START_2018_SEC = Math.floor(START_2018_MS / 1000);
const FEE_RATE = 0.001; // 0.1% per side (LOCKED)
const SLIP_RATE = 0.001; // 10 bps per side (LOCKED)
const START_EQUITY = 10_000;
const BASE_MAX_RISK_PCT = 0.02;
const BASE_MAX_ALLOC_PCT = 0.25;
const D1_WARMUP = 205;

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
  symbol: string;
  tier: CoinTier;
  regime: Stage3Regime;
  cell: CellKey;
  entryTime: number;
  exitTime: number;
  entryYear: number;
  entryPrice: number;
  exitPrice: number;
  exitReason: 'stop_loss' | 'channel_10d_high';
  notional: number;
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

async function fetchWindow1h(symbol: string, endTimeMs: number): Promise<Candle[]> {
  const url = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=1h&limit=260&endTime=${endTimeMs}`;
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

/**
 * Exact short mirror of don_r5_1d_20_10_bb_ema200:
 *  - Entry: close < EMA(200), BB(20) compression <=30th pct in last 5 bars, close < 20d low
 *  - Adverse fill: entry = close * (1 - 10bps), exit = rawExit * (1 + 10bps), 0.1% fee/side
 *  - Stop: initial entry + max(2.0*ATR14, 2%), 2.5*ATR14 trailing stop ratcheting DOWN from lowest low
 *  - Exit: bar.high >= stopPrice OR close > 10d high
 */
function simulateDonchianShort(bundles: CoinBundle[]): TradeRec[] {
  const trades: TradeRec[] = [];
  for (const b of bundles) {
    const c = b.d1;
    if (c.length < D1_WARMUP + 25) continue;
    const cl = c.map((x) => x.close);
    const e200 = ema(cl, 200);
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
      low: number;
      isInSample: boolean;
      regime: Stage3Regime;
    } | null = null;

    for (let i = D1_WARMUP; i < c.length; i++) {
      const bar = c[i];
      if (open) {
        let rawExit: number | null = null;
        let reason: 'stop_loss' | 'channel_10d_high' = 'stop_loss';
        if (bar.high >= open.stopPrice) {
          rawExit = open.stopPrice;
          reason = 'stop_loss';
        } else {
          if (bar.low < open.low) open.low = bar.low;
          const a = atrLast(c.slice(Math.max(0, i - 20), i + 1), 14);
          const tr = open.low + a * 2.5;
          if (tr < open.stopPrice) open.stopPrice = tr;
          let hh = -Infinity;
          for (let j = i - 10; j < i; j++) hh = Math.max(hh, c[j].high);
          if (bar.close > hh) {
            rawExit = bar.close;
            reason = 'channel_10d_high';
          }
        }
        if (rawExit !== null) {
          const fx = rawExit * (1 + SLIP_RATE); // adverse buy-to-cover
          const exitFee = fx * open.qty * FEE_RATE;
          const grossPnl = (open.entryPrice - fx) * open.qty; // SHORT P&L
          const net = grossPnl - open.entryFee - exitFee;
          trades.push({
            symbol: b.meta.symbol,
            tier: b.meta.tier,
            regime: open.regime,
            cell: makeCellKey(b.meta.tier, open.regime),
            entryTime: open.entryTime,
            exitTime: bar.time,
            entryYear: new Date(open.entryTime * 1000).getUTCFullYear(),
            entryPrice: open.entryPrice,
            exitPrice: fx,
            exitReason: reason,
            notional: open.notional,
            netPnlUsd: net,
            netPnlPct: (net / open.notional) * 100,
            feesUsd: open.entryFee + exitFee,
            slippageUsd: open.entrySlip + Math.abs(fx - rawExit) * open.qty,
            holdingHours: (bar.time - open.entryTime) / 3600,
            isInSample: open.isInSample,
            krutons: null
          });
          open = null;
        }
        continue;
      }

      if (cl[i] >= e200[i] || !isBbCompressed(cl, i, 0.3, 5)) continue;
      let ll = Infinity;
      for (let j = i - 20; j < i; j++) ll = Math.min(ll, c[j].low);
      if (cl[i] >= ll) continue;

      const stopDist = Math.max(atrLast(c.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02);
      if (!Number.isFinite(stopDist) || stopDist <= 0) continue;
      const notional = Math.min(
        ((START_EQUITY * BASE_MAX_RISK_PCT * mult) / stopDist) * bar.close,
        START_EQUITY * BASE_MAX_ALLOC_PCT * mult
      );
      if (notional < 25) continue;
      const fe = bar.close * (1 - SLIP_RATE); // adverse short fill
      const qty = notional / fe;
      const reg = b.regimeByD1Idx[i];
      open = {
        entryTime: bar.time,
        entryPrice: fe,
        qty,
        notional,
        entryFee: notional * FEE_RATE,
        entrySlip: Math.abs(bar.close - fe) * qty,
        stopPrice: fe + stopDist, // stop ABOVE short entry
        low: bar.low,
        isInSample: i < splitIdx,
        regime: reg.regime
      };
    }
  }
  return trades.sort((a, b) => a.exitTime - b.exitTime);
}

function toSim(arr: TradeRec[]) {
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
    return {
      fold: f + 1,
      trades: m.trades,
      expPct: m.expectancyPct,
      pf: m.profitFactor,
      positive: m.trades > 0 && m.expectancyPct > 0
    };
  });
}

function computeConcentration(trades: TradeRec[]) {
  const byCoin = new Map<string, { trades: number; wins: number; netPnlUsd: number; sumPct: number }>();
  for (const t of trades) {
    const cur = byCoin.get(t.symbol) ?? { trades: 0, wins: 0, netPnlUsd: 0, sumPct: 0 };
    cur.trades++;
    if (t.netPnlUsd > 0) cur.wins++;
    cur.netPnlUsd += t.netPnlUsd;
    cur.sumPct += t.netPnlPct;
    byCoin.set(t.symbol, cur);
  }
  const ranked = Array.from(byCoin.entries())
    .map(([symbol, v]) => ({
      symbol,
      trades: v.trades,
      wins: v.wins,
      netPnlUsd: round(v.netPnlUsd, 2),
      expPct: round(v.sumPct / v.trades, 3)
    }))
    .sort((a, b) => b.netPnlUsd - a.netPnlUsd);

  const totalNet = round(trades.reduce((s, t) => s + t.netPnlUsd, 0), 2);
  const top1 = ranked[0] ?? null;
  const exTop1Trades = top1 ? trades.filter((t) => t.symbol !== top1.symbol) : trades;
  const exTop1NetUsd = round(exTop1Trades.reduce((s, t) => s + t.netPnlUsd, 0), 2);
  const exTop1ExpPct =
    exTop1Trades.length > 0
      ? round(exTop1Trades.reduce((s, t) => s + t.netPnlPct, 0) / exTop1Trades.length, 3)
      : 0;
  const top1FlipsSign = Boolean(top1 && totalNet > 0 && exTop1NetUsd <= 0);
  const top1ShareOfNetPct =
    top1 && totalNet > 0 ? round((top1.netPnlUsd / totalNet) * 100, 1) : null;
  const singleCoinDriven = Boolean(top1FlipsSign || (top1ShareOfNetPct !== null && top1ShareOfNetPct >= 50));

  return {
    uniqueCoins: ranked.length,
    profitableCoins: ranked.filter((c) => c.netPnlUsd > 0).length,
    losingCoins: ranked.filter((c) => c.netPnlUsd < 0).length,
    top3: ranked.slice(0, 3),
    bottom3: ranked.slice(-3).reverse(),
    top1Symbol: top1?.symbol ?? null,
    top1NetUsd: top1?.netPnlUsd ?? 0,
    top1ShareOfNetPct,
    exTop1NetUsd,
    exTop1ExpPct,
    top1FlipsSign,
    singleCoinDriven
  };
}

function evalCell(trades: TradeRec[]) {
  const agg: BacktestMetrics = computeMetrics(toSim(trades), START_EQUITY);
  const is: BacktestMetrics = computeMetrics(toSim(trades.filter((t) => t.isInSample)), START_EQUITY);
  const oos: BacktestMetrics = computeMetrics(toSim(trades.filter((t) => !t.isInSample)), START_EQUITY);
  const folds = calcFolds(trades);
  const foldsPassed = folds.filter((f) => f.positive).length;
  const concentration = computeConcentration(trades);

  const byYear: Record<string, { trades: number; expPct: number; netPnlUsd: number }> = {};
  for (const t of trades) {
    const yk = String(t.entryYear);
    if (!byYear[yk]) byYear[yk] = { trades: 0, expPct: 0, netPnlUsd: 0 };
    byYear[yk].trades++;
    byYear[yk].netPnlUsd = round(byYear[yk].netPnlUsd + t.netPnlUsd, 2);
  }
  for (const yk of Object.keys(byYear)) {
    const yt = trades.filter((t) => String(t.entryYear) === yk);
    byYear[yk].expPct = round(yt.reduce((s, x) => s + x.netPnlPct, 0) / yt.length, 2);
  }

  const passed =
    agg.trades >= 5 &&
    agg.expectancyPct > 0 &&
    agg.profitFactor > 1 &&
    is.trades > 0 &&
    is.expectancyPct > 0 &&
    oos.trades > 0 &&
    oos.expectancyPct > 0;

  return { agg, is, oos, folds, foldsPassed, concentration, byYear, passed };
}

function fmtPct(n: number, d = 2): string {
  return `${n >= 0 ? '+' : ''}${n.toFixed(d)}%`;
}

async function main(): Promise<void> {
  const s3Path = path.resolve(process.cwd(), 'data/stage3_cell_results.json');
  const s3 = JSON.parse(fs.readFileSync(s3Path, 'utf8')) as {
    classifiedCoins: Stage3CoinInput[];
  };
  const coins = s3.classifiedCoins;
  console.log(`[round8] Loading 2018-01-01 → 2026 daily candles for exact 94 Stage 3 coins (NO 2017)...`);

  const bundles: CoinBundle[] = [];
  let any2017 = false;
  let coinsWith2018 = 0;
  for (let i = 0; i < coins.length; i += 6) {
    const batch = coins.slice(i, i + 6);
    await Promise.all(
      batch.map(async (meta) => {
        const d1 = await fetchD1From2018(meta.symbol);
        if (d1.length === 0) return;
        if (d1.some((b) => new Date(b.time * 1000).getUTCFullYear() <= 2017)) any2017 = true;
        if (d1.some((b) => new Date(b.time * 1000).getUTCFullYear() === 2018)) coinsWith2018++;

        const regimeByD1Idx: Array<{ regime: Stage3Regime; aboveEma200: boolean | null }> = new Array(d1.length);
        for (let k = 0; k < d1.length; k++) {
          if (k < 200) regimeByD1Idx[k] = { regime: 'ranging', aboveEma200: null };
          else {
            const rr = classifyStage3Regime(d1.slice(Math.max(0, k - 260), k + 1));
            regimeByD1Idx[k] = { regime: rr.regime, aboveEma200: rr.aboveEma200 };
          }
        }
        bundles.push({ meta, d1, regimeByD1Idx });
      })
    );
    if (i + 6 < coins.length) await sleep(150);
  }
  console.log(`[round8] Loaded ${bundles.length}/${coins.length} coins | has2017=${any2017} | coinsWith2018=${coinsWith2018}`);

  const rawTrades = simulateDonchianShort(bundles);
  console.log(`[round8] Unfiltered raw Donchian SHORT trades: ${rawTrades.length}`);

  // Score causal 1h Krutons for every unique entry
  const unique = new Map<string, { symbol: string; entryTime: number; d1: Candle[] }>();
  for (const t of rawTrades) {
    const key = `${t.symbol}:${t.entryTime}`;
    if (!unique.has(key)) {
      const b = bundles.find((x) => x.meta.symbol === t.symbol);
      if (b) unique.set(key, { symbol: t.symbol, entryTime: t.entryTime, d1: b.d1 });
    }
  }
  console.log(`[round8] Scoring causal 1h Krutons for ${unique.size} unique short entries...`);
  const scoreMap = new Map<string, number>();
  let scoreMissing = 0;
  const arr = Array.from(unique.entries());
  for (let i = 0; i < arr.length; i += 10) {
    await Promise.all(
      arr.slice(i, i + 10).map(async ([key, e]) => {
        const h1 = await fetchWindow1h(e.symbol, (e.entryTime + 86_399) * 1000);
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
    if (i + 10 < arr.length) await sleep(120);
  }
  console.log(`[round8] Causal 1h Krutons scored=${scoreMap.size}/${unique.size} (missing=${scoreMissing})`);

  const tierGatedTrades: TradeRec[] = [];
  for (const t of rawTrades) {
    const k = scoreMap.get(`${t.symbol}:${t.entryTime}`);
    t.krutons = typeof k === 'number' ? k : null;
    if (t.krutons !== null && t.krutons >= TIER_RISK_RULES[t.tier].krutonsThreshold) {
      tierGatedTrades.push(t);
    }
  }

  const buildMatrix = (label: string, trades: TradeRec[]) => {
    const overall = evalCell(trades);
    const cells: Record<CellKey, any> = {} as Record<CellKey, any>;
    const passing: CellKey[] = [];
    console.log(`\n=== ${label} (${trades.length} trades) ===`);
    console.log(
      `  OVERALL           | ${String(overall.agg.trades).padStart(3)}t | exp ${fmtPct(overall.agg.expectancyPct, 3).padStart(8)} | PF ${overall.agg.profitFactor.toFixed(2).padStart(5)} | DD ${overall.agg.maxDrawdownPct.toFixed(1)}% | IS ${fmtPct(overall.is.expectancyPct)}/${overall.is.trades}t | OOS ${fmtPct(overall.oos.expectancyPct)}/${overall.oos.trades}t | WF ${overall.foldsPassed}/3 | ${overall.passed ? 'PASS' : 'FAIL'}${overall.concentration.singleCoinDriven ? ` [1-COIN: ${overall.concentration.top1Symbol}]` : ''}`
    );
    for (const ck of ALL_CELL_KEYS) {
      const [tier, regime] = ck.split(':') as [CoinTier, Stage3Regime];
      const ev = evalCell(trades.filter((t) => t.cell === ck));
      cells[ck] = {
        cell: ck,
        tier,
        regime,
        krutonsBar: TIER_RISK_RULES[tier].krutonsThreshold,
        sizeMult: TIER_RISK_RULES[tier].sizeMultiplier,
        ...ev
      };
      if (ev.passed) passing.push(ck);
      console.log(
        `  ${ck.padEnd(17)} | ${String(ev.agg.trades).padStart(3)}t | exp ${fmtPct(ev.agg.expectancyPct, 3).padStart(8)} | PF ${ev.agg.profitFactor.toFixed(2).padStart(5)} | DD ${ev.agg.maxDrawdownPct.toFixed(1)}% | IS ${fmtPct(ev.is.expectancyPct)}/${ev.is.trades}t | OOS ${fmtPct(ev.oos.expectancyPct)}/${ev.oos.trades}t | WF ${ev.foldsPassed}/3 | exTop1 $${ev.concentration.exTop1NetUsd.toFixed(0)} | ${ev.passed ? 'PASS' : 'FAIL'}${ev.concentration.singleCoinDriven ? ` [1-COIN: ${ev.concentration.top1Symbol}]` : ''}`
      );
    }
    return { label, overall, passingCount: passing.length, passingCells: passing, cells };
  };

  const tierGated = buildMatrix('Donchian SHORT — Tier-Gated (K>=50/55/65, 1.0/0.75/0.5x)', tierGatedTrades);
  const unfiltered = buildMatrix('Donchian SHORT — Unfiltered K>=0 (reference, per-tier sizing)', rawTrades);

  // Per-coin breakdown (tier-gated)
  const perCoinMap = new Map<string, { meta: Stage3CoinInput; trades: TradeRec[] }>();
  for (const b of bundles) perCoinMap.set(b.meta.symbol, { meta: b.meta, trades: [] });
  for (const t of tierGatedTrades) perCoinMap.get(t.symbol)?.trades.push(t);
  const perCoinTierGated = Array.from(perCoinMap.values())
    .map(({ meta, trades }) => {
      const m = computeMetrics(toSim(trades), START_EQUITY);
      return {
        symbol: meta.symbol,
        tier: meta.tier,
        trades: m.trades,
        wins: m.wins,
        winRatePct: m.trades > 0 ? round((m.wins / m.trades) * 100, 1) : 0,
        expectancyPct: round(m.expectancyPct, 3),
        netPnlUsd: round(m.totalReturnUsd, 2),
        pf: round(m.profitFactor, 2)
      };
    })
    .sort((a, b) => b.netPnlUsd - a.netPnlUsd);

  const outPath = path.resolve(process.cwd(), 'data/round8_donchian_short_results.json');
  fs.writeFileSync(
    outPath,
    JSON.stringify(
      {
        runAt: new Date().toISOString(),
        round: 'Round 8',
        strategyId: 'don_r8_short_1d_20_10_bb_ema200',
        spec: 'SHORT mirror of don_r5_1d_20_10_bb_ema200: 1d close < EMA200, BB(20) compression <=30th pct (5-bar lookback), close < 20d low; initial stop entry + max(2.0x ATR14, 2%), 2.5x ATR14 trailing stop ratcheting down, exit on high>=stop or close>10d high',
        specFrozenAt: STAGE3_FROZEN_AT,
        dataFloor: '2018-01-01T00:00:00Z (strict NO 2017)',
        any2017BarIncluded: any2017,
        universeCount: bundles.length,
        coinsWith2018Count: coinsWith2018,
        feeRate: FEE_RATE,
        slipRate: SLIP_RATE,
        startEquity: START_EQUITY,
        scoringCoverage: {
          rawShortTrades: rawTrades.length,
          tierGatedShortTrades: tierGatedTrades.length,
          uniqueEntries: unique.size,
          krutonsScoredOk: scoreMap.size,
          krutonsMissing: scoreMissing
        },
        survivorshipNote:
          'Ranked by CURRENT 24h Binance quote volume (survivors only; coins that crashed/delisted 2018–2025 are excluded, which specifically understates SHORT returns on dying coins).',
        tierGated,
        unfiltered,
        perCoinTierGated
      },
      null,
      2
    )
  );
  console.log(`\n[round8] Saved results to ${outPath}`);
}

main().catch((err) => {
  console.error('[round8] Fatal:', err);
  process.exit(1);
});
