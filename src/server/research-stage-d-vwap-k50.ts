import fs from 'fs';
import path from 'path';
import readline from 'readline';
import zlib from 'zlib';
import type { BacktestMetrics, Candle } from '../shared/types';
import { DEFAULT_KRUTONS_WEIGHTS } from '../shared/types';
import { computeMetrics } from './backtester';
import {
  classifyStage3Regime,
  makeCellKey,
  REGIME_THRESHOLDS,
  type CellKey,
  type CoinTier,
  type Stage3Regime
} from './classification';
import { atrLast, computeIndicators, ema, round, smaLast } from './indicators';
import { scoreKrutons } from './krutons';
import { rollingVwap, VWAP_RECLAIM_ALLOWED_CELLS, VWAP_RECLAIM_SPEC } from './vwap-reclaim';

// =====================================================================
// STAGE D — K>=50 RE-VALIDATION OF vwap_r7_reclaim_trail30_btc_up
// ON ITS 3 STAGE C PASSING CELLS:
//   major:ranging, mid:ranging, low_cap:trending
// Uses exact causal 260-bar 1h Krutons windows (Spot REST for spot-primary,
// FAPI REST for perp-primary) + actual perp funding + 0.1% fee + 10 bps slip.
// =====================================================================

const FEE_RATE = 0.001;
const SLIP_RATE = 0.001;
const START_EQUITY = 10_000;
const BASE_MAX_RISK_PCT = 0.02;
const BASE_MAX_ALLOC_PCT = 0.25;
const KRUTONS_THRESHOLD = 50;
const FRESH_2426_START_SEC = Math.floor(Date.parse('2024-01-01T00:00:00Z') / 1000);

const STAGE_A_DIR = path.resolve(process.cwd(), 'data/stage_a');
const STAGE_B_DIR = path.resolve(process.cwd(), 'data/stage_b');
const STAGE_C_JSON = path.resolve(process.cwd(), 'data/stage_c/stage_c_611_results.json');
const STAGE_D_DIR = path.resolve(process.cwd(), 'data/stage_d');
const OUT_JSON = path.join(STAGE_D_DIR, 'vwap_k50_611_results.json');

type BarTuple = [number, number, number, number, number, number, number];

interface ManifestPair {
  symbol: string;
  canonicalVenue: 'spot' | 'perp' | null;
  passedFilter: boolean;
  isDelistedOnCanonical: boolean;
}

interface PitMonthEntry {
  ym: string;
  tier: CoinTier;
}

interface CoinBundle {
  symbol: string;
  venue: 'spot' | 'perp';
  isDelisted: boolean;
  d1: Candle[];
  regimeByIdx: Stage3Regime[];
  tierByYm: Map<string, CoinTier>;
  fundingDaily: Map<string, number>;
}

interface TradeRec {
  symbol: string;
  venue: 'spot' | 'perp';
  isDelisted: boolean;
  entryTime: number;
  exitTime: number;
  entryIdx: number;
  pitTier: CoinTier;
  regime: Stage3Regime;
  cell: CellKey;
  notional: number;
  fundingUsd: number;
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

function isoDate(tSec: number): string {
  return new Date(tSec * 1000).toISOString().slice(0, 10);
}

async function readNdjsonGz<T>(filePath: string, onLine: (obj: T) => void): Promise<number> {
  let count = 0;
  const rs = fs.createReadStream(filePath);
  const gz = zlib.createGunzip();
  const rl = readline.createInterface({ input: rs.pipe(gz), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    onLine(JSON.parse(line) as T);
    count++;
  }
  return count;
}

function tupleToCandle(t: BarTuple): Candle {
  return {
    time: t[0],
    open: t[1],
    high: t[2],
    low: t[3],
    close: t[4],
    volume: t[5],
    quoteVolume: t[6],
    closed: true
  };
}

function calcLongFundingCostUsd(b: CoinBundle, entryTime: number, exitTime: number, notional: number): number {
  if (b.venue !== 'perp' || b.fundingDaily.size === 0 || exitTime <= entryTime) return 0;
  let sumRate = 0;
  for (let t = entryTime + 86_400; t <= exitTime; t += 86_400) {
    const r = b.fundingDaily.get(isoDate(t));
    if (r !== undefined) sumRate += r;
  }
  return notional * sumRate;
}

function simulateVwap(bundles: CoinBundle[], btc1d: Candle[]): TradeRec[] {
  const btcAboveEma50 = new Map<number, boolean>();
  const btcCl = btc1d.map((c) => c.close);
  const btcE50 = ema(btcCl, VWAP_RECLAIM_SPEC.btcEmaLen);
  btc1d.forEach((c, i) => {
    if (i >= 50) btcAboveEma50.set(c.time, btcCl[i] > btcE50[i]);
  });

  const warmup = 60;
  const trades: TradeRec[] = [];
  for (const b of bundles) {
    const c = b.d1;
    if (c.length < warmup + 25) continue;
    const cl = c.map((x) => x.close);
    const e20 = ema(cl, VWAP_RECLAIM_SPEC.emaFastExitLen);
    const e50 = ema(cl, VWAP_RECLAIM_SPEC.emaTrendLen);
    const splitIdx = warmup + Math.floor((c.length - warmup) * 0.65);

    let open: {
      entryTime: number;
      entryIdx: number;
      entryPrice: number;
      qty: number;
      notional: number;
      entryFee: number;
      entrySlip: number;
      stopPrice: number;
      high: number;
      isInSample: boolean;
    } | null = null;

    for (let i = warmup; i < c.length; i++) {
      const bar = c[i];
      if (open) {
        let rawExit: number | null = null;
        if (bar.low <= open.stopPrice) rawExit = open.stopPrice;
        else {
          if (bar.high > open.high) open.high = bar.high;
          const a = atrLast(c.slice(Math.max(0, i - 20), i + 1), 14);
          const tr = open.high - a * VWAP_RECLAIM_SPEC.trailAtrMult;
          if (tr > open.stopPrice) open.stopPrice = tr;
          if (cl[i] < e20[i]) rawExit = bar.close;
        }
        if (rawExit !== null) {
          const fx = rawExit * (1 - SLIP_RATE);
          const ef = fx * open.qty * FEE_RATE;
          const pricePnl = (fx - open.entryPrice) * open.qty;
          const fundingUsd = calcLongFundingCostUsd(b, open.entryTime, bar.time, open.notional);
          const net = pricePnl - open.entryFee - ef - fundingUsd;
          const entryYm = isoDate(open.entryTime).slice(0, 7);
          const pitTier = b.tierByYm.get(entryYm) ?? 'low_cap';
          const regime = b.regimeByIdx[open.entryIdx] ?? 'ranging';
          trades.push({
            symbol: b.symbol,
            venue: b.venue,
            isDelisted: b.isDelisted,
            entryTime: open.entryTime,
            exitTime: bar.time,
            entryIdx: open.entryIdx,
            pitTier,
            regime,
            cell: makeCellKey(pitTier, regime),
            notional: open.notional,
            fundingUsd,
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
      if (!btcAboveEma50.get(bar.time)) continue;
      const vw = rollingVwap(c, i, VWAP_RECLAIM_SPEC.vwapLen);
      const vwPrev = rollingVwap(c, i - 1, VWAP_RECLAIM_SPEC.vwapLen);
      if (!(cl[i] > vw && cl[i - 1] <= vwPrev && cl[i] > e50[i])) continue;
      const av = smaLast(c.slice(i - VWAP_RECLAIM_SPEC.volAvgLen, i).map((x) => x.volume), VWAP_RECLAIM_SPEC.volAvgLen);
      if (av > 0 && bar.volume < av * VWAP_RECLAIM_SPEC.minVolRatio) continue;
      const stopDist = Math.max(atrLast(c.slice(Math.max(0, i - 20), i + 1), 14) * VWAP_RECLAIM_SPEC.initAtrMult, cl[i] * VWAP_RECLAIM_SPEC.minStopPct);
      if (!Number.isFinite(stopDist) || stopDist <= 0) continue;
      const notional = Math.min(((START_EQUITY * BASE_MAX_RISK_PCT) / stopDist) * bar.close, START_EQUITY * BASE_MAX_ALLOC_PCT);
      if (notional < 25) continue;
      const fe = bar.close * (1 + SLIP_RATE);
      const qty = notional / fe;
      open = {
        entryTime: bar.time,
        entryIdx: i,
        entryPrice: fe,
        qty,
        notional,
        entryFee: notional * FEE_RATE,
        entrySlip: Math.abs(fe - bar.close) * qty,
        stopPrice: fe - stopDist,
        high: bar.high,
        isInSample: i < splitIdx
      };
    }
  }
  return trades.sort((a, b) => a.exitTime - b.exitTime);
}

async function fetchH1Klines(venue: 'spot' | 'perp', symbol: string, endTimeMs: number): Promise<{ bars: Candle[]; status: number }> {
  const baseUrl = venue === 'spot' ? 'https://api.binance.com/api/v3/klines' : 'https://fapi.binance.com/fapi/v1/klines';
  const url = `${baseUrl}?symbol=${encodeURIComponent(symbol)}&interval=1h&limit=260&endTime=${endTimeMs}`;
  const weightCap = venue === 'spot' ? 4000 : 1600;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(12_000) });
      const w = Number(r.headers.get('x-mbx-used-weight-1m') ?? '0');
      if (r.status === 429 || r.status === 418) {
        await sleep(r.status === 418 ? 30_000 : 12_000 * (attempt + 1));
        continue;
      }
      if (!r.ok) return { bars: [], status: r.status };
      const rows = (await r.json()) as Array<Array<string | number>>;
      if (w >= weightCap) await sleep(3500);
      if (!Array.isArray(rows)) return { bars: [], status: r.status };
      const bars = rows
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
      return { bars, status: 200 };
    } catch {
      await sleep(500 * (attempt + 1));
    }
  }
  return { bars: [], status: 0 };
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
    return { fold: f + 1, trades: m.trades, expPct: round(m.expectancyPct, 3), pf: round(m.profitFactor, 2), positive: m.trades > 0 && m.expectancyPct > 0 };
  });
}

function concentrationOf(trades: TradeRec[]) {
  const byCoin = new Map<string, { trades: number; netPnlUsd: number }>();
  for (const t of trades) {
    const cur = byCoin.get(t.symbol) ?? { trades: 0, netPnlUsd: 0 };
    cur.trades++;
    cur.netPnlUsd += t.netPnlUsd;
    byCoin.set(t.symbol, cur);
  }
  const ranked = Array.from(byCoin.entries())
    .map(([symbol, v]) => ({ symbol, trades: v.trades, netPnlUsd: round(v.netPnlUsd, 2) }))
    .sort((a, b) => b.netPnlUsd - a.netPnlUsd);
  const totalNet = round(trades.reduce((s, t) => s + t.netPnlUsd, 0), 2);
  const top1 = ranked[0] ?? null;
  return {
    top1Symbol: top1?.symbol ?? null,
    top1NetUsd: top1?.netPnlUsd ?? 0,
    top1SharePct: top1 && totalNet > 0 ? round((top1.netPnlUsd / totalNet) * 100, 1) : null,
    exTop1NetUsd: top1 ? round(totalNet - top1.netPnlUsd, 2) : totalNet
  };
}

function evalSet(trades: TradeRec[]) {
  const agg: BacktestMetrics = computeMetrics(toSim(trades), START_EQUITY);
  const is: BacktestMetrics = computeMetrics(toSim(trades.filter((t) => t.isInSample)), START_EQUITY);
  const oos: BacktestMetrics = computeMetrics(toSim(trades.filter((t) => !t.isInSample)), START_EQUITY);
  const f2426: BacktestMetrics = computeMetrics(toSim(trades.filter((t) => t.entryTime >= FRESH_2426_START_SEC)), START_EQUITY);
  const folds = calcFolds(trades);
  const foldsPassed = folds.filter((f) => f.positive).length;
  const conc = concentrationOf(trades);
  const fundingUsd = round(trades.reduce((s, t) => s + t.fundingUsd, 0), 2);
  const passed =
    agg.trades >= 20 &&
    agg.expectancyPct > 0 &&
    agg.profitFactor > 1 &&
    is.trades > 0 &&
    is.expectancyPct > 0 &&
    oos.trades > 0 &&
    oos.expectancyPct > 0 &&
    f2426.trades > 0 &&
    f2426.expectancyPct > 0;
  return {
    trades: agg.trades,
    wins: agg.wins,
    losses: agg.losses,
    winRatePct: round(agg.winRate * 100, 1),
    expPct: round(agg.expectancyPct, 3),
    pf: round(agg.profitFactor, 2),
    maxDdPct: round(agg.maxDrawdownPct, 2),
    totalNetUsd: round(agg.totalReturnUsd, 2),
    fundingUsd,
    isTrades: is.trades,
    isExpPct: round(is.expectancyPct, 3),
    oosTrades: oos.trades,
    oosExpPct: round(oos.expectancyPct, 3),
    fresh2426Trades: f2426.trades,
    fresh2426ExpPct: round(f2426.expectancyPct, 3),
    fresh2426Pf: round(f2426.profitFactor, 2),
    foldsPassed,
    folds,
    conc,
    verdict: agg.trades < 20 ? 'INSUFFICIENT_DATA' : passed ? 'PASS' : 'FAIL'
  };
}

function fmtPct(n: number): string {
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;
}

async function main(): Promise<void> {
  fs.mkdirSync(STAGE_D_DIR, { recursive: true });
  const t0 = Date.now();

  const manifest = JSON.parse(fs.readFileSync(path.join(STAGE_A_DIR, 'manifest.json'), 'utf8')) as { pairs: ManifestPair[] };
  const stageC = JSON.parse(fs.readFileSync(STAGE_C_JSON, 'utf8'));
  const survivors = manifest.pairs.filter((p) => p.passedFilter && p.canonicalVenue);
  const wantSpot = new Set(survivors.filter((p) => p.canonicalVenue === 'spot').map((p) => p.symbol));
  const wantPerp = new Set(survivors.filter((p) => p.canonicalVenue === 'perp').map((p) => p.symbol));

  const candleMap = new Map<string, Candle[]>();
  await readNdjsonGz<{ symbol: string; candles: BarTuple[] }>(path.join(STAGE_A_DIR, 'spot_d1.ndjson.gz'), (r) => {
    if (wantSpot.has(r.symbol)) candleMap.set(r.symbol, r.candles.map(tupleToCandle));
  });
  await readNdjsonGz<{ symbol: string; candles: BarTuple[] }>(path.join(STAGE_A_DIR, 'perp_d1.ndjson.gz'), (r) => {
    if (wantPerp.has(r.symbol)) candleMap.set(r.symbol, r.candles.map(tupleToCandle));
  });

  const pitMap = new Map<string, Map<string, CoinTier>>();
  await readNdjsonGz<{ symbol: string; months: PitMonthEntry[] }>(path.join(STAGE_B_DIR, 'pit_tiers_monthly.ndjson.gz'), (r) => {
    const m = new Map<string, CoinTier>();
    for (const x of r.months) m.set(x.ym, x.tier);
    pitMap.set(r.symbol, m);
  });

  const fundingMap = new Map<string, Map<string, number>>();
  await readNdjsonGz<{ symbol: string; daily: Record<string, { sumRate: number }> }>(
    path.join(STAGE_A_DIR, 'perp_only_funding_daily.ndjson.gz'),
    (r) => {
      const dm = new Map<string, number>();
      for (const [day, agg] of Object.entries(r.daily)) dm.set(day, agg.sumRate);
      fundingMap.set(r.symbol, dm);
    }
  );

  const bundles: CoinBundle[] = [];
  const bundleBySym = new Map<string, CoinBundle>();
  for (const p of survivors) {
    const d1 = candleMap.get(p.symbol) ?? [];
    if (d1.length === 0) continue;
    const regimeByIdx = new Array<Stage3Regime>(d1.length);
    for (let i = 0; i < d1.length; i++) {
      regimeByIdx[i] = i < REGIME_THRESHOLDS.emaPeriod ? 'ranging' : classifyStage3Regime(d1.slice(Math.max(0, i - 260), i + 1)).regime;
    }
    const b: CoinBundle = {
      symbol: p.symbol,
      venue: p.canonicalVenue!,
      isDelisted: p.isDelistedOnCanonical,
      d1,
      regimeByIdx,
      tierByYm: pitMap.get(p.symbol) ?? new Map(),
      fundingDaily: fundingMap.get(p.symbol) ?? new Map()
    };
    bundles.push(b);
    bundleBySym.set(b.symbol, b);
  }
  const btcBundle = bundleBySym.get('BTCUSDT')!;
  const allTrades = simulateVwap(bundles, btcBundle.d1);
  const allowedSet = new Set<CellKey>(VWAP_RECLAIM_ALLOWED_CELLS);
  const targetTrades = allTrades.filter((t) => allowedSet.has(t.cell));

  console.log(`[stage-d] VWAP 3-cell unfiltered trades to score via causal 1h Krutons: ${targetTrades.length} (${VWAP_RECLAIM_ALLOWED_CELLS.join(', ')})`);

  let scored = 0;
  let missing = 0;
  let done = 0;
  const spotCount = targetTrades.filter((t) => t.venue === 'spot').length;
  const perpCount = targetTrades.filter((t) => t.venue === 'perp').length;
  console.log(`[stage-d] Venue split: spot=${spotCount}, perp=${perpCount}`);

  // Run modest pool so shared IP rate limit stays happy for live engine
  const concurrency = 10;
  let cursor = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= targetTrades.length) return;
        const t = targetTrades[idx];
        const b = bundleBySym.get(t.symbol)!;
        const { bars } = await fetchH1Klines(t.venue, t.symbol, (t.entryTime + 86_399) * 1000);
        if (bars.length >= 40) {
          const cur = b.d1[t.entryIdx];
          const prev = t.entryIdx >= 1 ? b.d1[t.entryIdx - 1] : null;
          const qv = cur?.quoteVolume ?? bars.slice(-24).reduce((s, c) => s + (c.quoteVolume ?? c.volume * c.close), 0);
          const chg = cur && prev && prev.close > 0 ? ((cur.close - prev.close) / prev.close) * 100 : 0;
          const ind = computeIndicators(bars, { quoteVolume24h: qv, priceChange24h: chg, spreadBps: 8 });
          if (ind) {
            t.krutons = scoreKrutons(ind, DEFAULT_KRUTONS_WEIGHTS, 'momentum_breakout').total;
            scored++;
          } else missing++;
        } else missing++;
        done++;
        if (done % 400 === 0 || done === targetTrades.length) {
          console.log(`[stage-d]   Krutons 1h progress: ${done}/${targetTrades.length} (scored=${scored}, missing=${missing})`);
        }
        await sleep(35);
      }
    })
  );

  const k50Trades = targetTrades.filter((t) => t.krutons !== null && t.krutons >= KRUTONS_THRESHOLD);
  const droppedLowK = targetTrades.filter((t) => t.krutons !== null && t.krutons < KRUTONS_THRESHOLD);
  const cellsComparison: Record<string, any> = {};

  console.log(`\n=== STAGE D: VWAP K>=50 vs UNFILTERED STAGE C (611 COINS) ===`);
  for (const ck of VWAP_RECLAIM_ALLOWED_CELLS) {
    const unf = targetTrades.filter((t) => t.cell === ck);
    const k50 = k50Trades.filter((t) => t.cell === ck);
    const drop = droppedLowK.filter((t) => t.cell === ck);
    const unfEv = evalSet(unf);
    const k50Ev = evalSet(k50);
    const dropEv = evalSet(drop);
    const stageCRef = stageC.reports.vwap_r7_reclaim_trail30_btc_up.cells[ck];
    const keptPct = unf.length > 0 ? round((k50.length / unf.length) * 100, 1) : 0;
    cellsComparison[ck] = {
      keptPct,
      missingKrutons: unf.filter((t) => t.krutons === null).length,
      unfiltered: unfEv,
      stageCRef: {
        trades: stageCRef.trades,
        expPct: stageCRef.expPct,
        pf: stageCRef.pf,
        totalNetUsd: stageCRef.totalNetUsd,
        verdict: stageCRef.verdict
      },
      k50: k50Ev,
      droppedBelow50: {
        trades: dropEv.trades,
        expPct: dropEv.expPct,
        pf: dropEv.pf,
        totalNetUsd: dropEv.totalNetUsd
      }
    };
    console.log(
      `  ${ck.padEnd(17)} | UNF ${unfEv.trades}t ${fmtPct(unfEv.expPct)} PF ${unfEv.pf} $${unfEv.totalNetUsd} (WF ${unfEv.foldsPassed}/3) || K>=50 ${k50Ev.trades}t (${keptPct}%) ${fmtPct(k50Ev.expPct)} PF ${k50Ev.pf} $${k50Ev.totalNetUsd} (exTop1 $${k50Ev.conc.exTop1NetUsd}) IS ${fmtPct(k50Ev.isExpPct)} / OOS ${fmtPct(k50Ev.oosExpPct)} / F24-26 ${fmtPct(k50Ev.fresh2426ExpPct)} WF ${k50Ev.foldsPassed}/3 -> ${k50Ev.verdict} | dropped<50: ${dropEv.trades}t ${fmtPct(dropEv.expPct)}`
    );
  }

  const combUnf = evalSet(targetTrades);
  const combK50 = evalSet(k50Trades);
  const combDrop = evalSet(droppedLowK);
  const elapsedSec = round((Date.now() - t0) / 1000, 1);
  console.log(
    `  COMBINED 3-CELL   | UNF ${combUnf.trades}t ${fmtPct(combUnf.expPct)} PF ${combUnf.pf} $${combUnf.totalNetUsd} || K>=50 ${combK50.trades}t (${round((combK50.trades / Math.max(1, combUnf.trades)) * 100, 1)}%) ${fmtPct(combK50.expPct)} PF ${combK50.pf} $${combK50.totalNetUsd} (exTop1 $${combK50.conc.exTop1NetUsd}) IS ${fmtPct(combK50.isExpPct)} / OOS ${fmtPct(combK50.oosExpPct)} / F24-26 ${fmtPct(combK50.fresh2426ExpPct)} WF ${combK50.foldsPassed}/3 -> ${combK50.verdict} | dropped<50: ${combDrop.trades}t ${fmtPct(combDrop.expPct)}`
  );

  fs.writeFileSync(
    OUT_JSON,
    JSON.stringify(
      {
        stage: 'Stage D — VWAP K>=50 Backtest on 611-Coin Universe (3 Live Cells)',
        runAt: new Date().toISOString(),
        elapsedSeconds: elapsedSec,
        strategyId: 'vwap_r7_reclaim_trail30_btc_up',
        krutonsThreshold: KRUTONS_THRESHOLD,
        cellsEvaluated: VWAP_RECLAIM_ALLOWED_CELLS,
        scoringCoverage: {
          totalTrades: targetTrades.length,
          spotTrades: spotCount,
          perpTrades: perpCount,
          krutonsScoredOk: scored,
          krutonsMissing: missing,
          keptK50: k50Trades.length,
          droppedBelow50: droppedLowK.length
        },
        combined: {
          keptPct: round((k50Trades.length / Math.max(1, targetTrades.length)) * 100, 1),
          unfiltered: combUnf,
          k50: combK50,
          droppedBelow50: {
            trades: combDrop.trades,
            expPct: combDrop.expPct,
            pf: combDrop.pf,
            totalNetUsd: combDrop.totalNetUsd
          }
        },
        cells: cellsComparison
      },
      null,
      2
    )
  );
  console.log(`\n[stage-d] Saved results in ${elapsedSec}s to ${OUT_JSON}`);
}

main().catch((err) => {
  console.error('[stage-d] Fatal:', err);
  process.exit(1);
});
