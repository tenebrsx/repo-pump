import fs from 'fs';
import path from 'path';
import readline from 'readline';
import zlib from 'zlib';
import type { Candle } from '../shared/types';
import { classifyStage3Regime, REGIME_THRESHOLDS, type CoinTier, type Stage3Regime } from './classification';
import { round } from './indicators';
import {
  runParityPortfolioSim,
  type PortfolioSimResult,
  type SimCoinBundle,
  type SimStrategyId
} from './portfolio-sim';

// =====================================================================
// STAGE J — DOT'S FROZEN STRESSED-RISK PORTFOLIO BUDGET EXPERIMENT
// Measurement only — NO live engine changes.
// Arms (frozen, zero optimization):
//   A: existing sizing (2% risk/trade, 25% max alloc/coin)
//   B: fixed 0.5% stressed risk per trade
//   C: 0.5% stressed risk per trade + shared 2.0% portfolio stressed risk budget
// Stressed risk / unit = max(0, mark - stop) + 0.5 * daily ATR(14) + round-trip exec costs (0.40%)
// Strategies:
//   1) VWAP alone (major:ranging, mid:ranging, low_cap:trending, K>=50)
//   2) _125 alone (major:ranging K>=50 1.0x, mid:ranging K>=55 0.75x, low_cap:trending K>=50 1.0x)
//   3) VWAP + _125 combined
// =====================================================================

const STAGE_A_DIR = path.resolve(process.cwd(), 'data/stage_a');
const STAGE_B_DIR = path.resolve(process.cwd(), 'data/stage_b');
const STAGE_F_CACHE = path.resolve(process.cwd(), 'data/stage_f/h1_krutons_intraday_cache.ndjson.gz');
const OUT_DIR = path.resolve(process.cwd(), 'data/stage_j');
const OUT_JSON = path.join(OUT_DIR, 'stage_j_results.json');

type BarTuple = [number, number, number, number, number, number, number];

async function readNdjsonGz<T>(filePath: string, onLine: (obj: T) => void): Promise<void> {
  if (!fs.existsSync(filePath)) return;
  const rs = fs.createReadStream(filePath);
  const gz = zlib.createGunzip();
  const rl = readline.createInterface({ input: rs.pipe(gz), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    onLine(JSON.parse(line) as T);
  }
}

function walkForward3Folds(res: PortfolioSimResult): { wfPassed: number; folds: Array<{ fold: number; trades: number; expPct: number; positive: boolean }> } {
  const n = res.trades.length;
  if (n < 3) return { wfPassed: 0, folds: [] };
  const sorted = [...res.trades].sort((a, b) => a.entryTime - b.entryTime);
  const size = Math.floor(n / 3);
  const folds: Array<{ fold: number; trades: number; expPct: number; positive: boolean }> = [];
  let wfPassed = 0;
  for (let f = 0; f < 3; f++) {
    const start = f * size;
    const end = f === 2 ? n : (f + 1) * size;
    const slice = sorted.slice(start, end);
    const expPct = slice.length > 0 ? round(slice.reduce((s, t) => s + t.netPnlPct, 0) / slice.length, 3) : 0;
    const pos = slice.length > 0 && expPct > 0;
    if (pos) wfPassed++;
    folds.push({ fold: f + 1, trades: slice.length, expPct, positive: pos });
  }
  return { wfPassed, folds };
}

function top1Concentration(res: PortfolioSimResult): { top1Symbol: string | null; top1NetUsd: number; exTop1NetUsd: number } {
  const bySym = new Map<string, number>();
  for (const t of res.trades) bySym.set(t.symbol, (bySym.get(t.symbol) ?? 0) + t.netPnlUsd);
  let topSym: string | null = null;
  let topUsd = -Infinity;
  for (const [s, u] of bySym.entries()) {
    if (u > topUsd) {
      topUsd = u;
      topSym = s;
    }
  }
  if (topSym === null) return { top1Symbol: null, top1NetUsd: 0, exTop1NetUsd: 0 };
  return {
    top1Symbol: topSym,
    top1NetUsd: round(topUsd, 2),
    exTop1NetUsd: round(res.totalNetUsd - topUsd, 2)
  };
}

function judgeHonestGate(res: PortfolioSimResult, wfPassed: number, universeCount: number): 'PASS' | 'FAIL' | 'INSUFFICIENT_DATA' {
  if (universeCount < 80 || res.trades.length < 20) return 'INSUFFICIENT_DATA';
  const ok =
    res.expectancyPct > 0 &&
    res.isTrades >= 5 &&
    res.isExpPct > 0 &&
    res.oosTrades >= 5 &&
    res.oosExpPct > 0 &&
    res.fresh2426Trades >= 5 &&
    res.fresh2426ExpPct > 0 &&
    wfPassed === 3;
  return ok ? 'PASS' : 'FAIL';
}

function summarize(arm: string, label: string, res: PortfolioSimResult, universeCount: number) {
  const wf = walkForward3Folds(res);
  const conc = top1Concentration(res);
  const verdict = judgeHonestGate(res, wf.wfPassed, universeCount);
  return {
    arm,
    label,
    universeCount,
    trades: res.trades.length,
    winRatePct: res.winRatePct,
    finalEquity: res.finalEquity,
    totalNetUsd: res.totalNetUsd,
    totalReturnPct: res.totalReturnPct,
    maxMtmDdPct: res.maxMarkToMarketDdPct,
    maxClosedDdPct: res.maxClosedTradeDdPct,
    killSwitchTriggered: res.killSwitchTriggered,
    killSwitchDate: res.killSwitchDate,
    killSwitchDdPct: res.killSwitchDdPct,
    expectancyPct: res.expectancyPct,
    profitFactor: res.profitFactor,
    avgCapitalUtilizationPct: res.avgCapitalUtilizationPct,
    maxCapitalUtilizationPct: res.maxCapitalUtilizationPct,
    avgOpenStressedRiskPct: res.avgOpenStressedRiskPct,
    maxOpenStressedRiskPct: res.maxOpenStressedRiskPct,
    skippedByRiskBudget: res.skippedByRiskBudget,
    skippedBySlotCap: res.skippedBySlotCap,
    skippedByCash: res.skippedByCash,
    skippedByCorrelation: res.skippedByCorrelation,
    skippedByClusterCap: res.skippedByClusterCap,
    skippedByKrutons: res.skippedByKrutons,
    missingKrutons: res.missingKrutons,
    isTrades: res.isTrades,
    isExpPct: res.isExpPct,
    oosTrades: res.oosTrades,
    oosExpPct: res.oosExpPct,
    fresh2426Trades: res.fresh2426Trades,
    fresh2426ExpPct: res.fresh2426ExpPct,
    wfPassed: wf.wfPassed,
    folds: wf.folds,
    ...conc,
    fundingUsd: res.totalFundingUsd,
    byStrategy: res.byStrategy,
    verdict
  };
}

async function main(): Promise<void> {
  const t0 = Date.now();
  const manifest = JSON.parse(fs.readFileSync(path.join(STAGE_A_DIR, 'manifest.json'), 'utf8')) as {
    pairs: Array<{ symbol: string; canonicalVenue: 'spot' | 'perp' | null; passedFilter: boolean; isDelistedOnCanonical: boolean }>;
  };
  const survivors = manifest.pairs.filter((p) => p.passedFilter && p.canonicalVenue);
  const wantSpot = new Set(survivors.filter((p) => p.canonicalVenue === 'spot').map((p) => p.symbol));
  const wantPerp = new Set(survivors.filter((p) => p.canonicalVenue === 'perp').map((p) => p.symbol));

  const candleMap = new Map<string, Candle[]>();
  const toCandle = (t: BarTuple): Candle => ({
    time: t[0], open: t[1], high: t[2], low: t[3], close: t[4], volume: t[5], quoteVolume: t[6], closed: true
  });
  await readNdjsonGz<{ symbol: string; candles: BarTuple[] }>(path.join(STAGE_A_DIR, 'spot_d1.ndjson.gz'), (r) => {
    if (wantSpot.has(r.symbol)) candleMap.set(r.symbol, r.candles.map(toCandle));
  });
  await readNdjsonGz<{ symbol: string; candles: BarTuple[] }>(path.join(STAGE_A_DIR, 'perp_d1.ndjson.gz'), (r) => {
    if (wantPerp.has(r.symbol)) candleMap.set(r.symbol, r.candles.map(toCandle));
  });

  // Load PIT monthly tiers (exact Stage B schema)
  const pitBySym = new Map<string, Map<string, CoinTier>>();
  await readNdjsonGz<{ symbol: string; months: Array<{ ym: string; tier: CoinTier }> }>(
    path.join(STAGE_B_DIR, 'pit_tiers_monthly.ndjson.gz'),
    (r) => {
      const m = new Map<string, CoinTier>();
      for (const x of r.months) m.set(x.ym, x.tier);
      pitBySym.set(r.symbol, m);
    }
  );

  // Load daily funding (exact Stage A schema)
  const fundingBySym = new Map<string, Map<string, number>>();
  await readNdjsonGz<{ symbol: string; daily: Record<string, { sumRate: number }> }>(
    path.join(STAGE_A_DIR, 'perp_only_funding_daily.ndjson.gz'),
    (r) => {
      const dm = new Map<string, number>();
      for (const [day, agg] of Object.entries(r.daily)) dm.set(day, agg.sumRate);
      fundingBySym.set(r.symbol, dm);
    }
  );

  // Load cached real 1h Krutons (spot410; perp201 unavailable due to fapi HTTP 451)
  const kCache = new Map<string, number>();
  await readNdjsonGz<{ key: string; krutonsTotal: number | null }>(STAGE_F_CACHE, (r) => {
    if (typeof r.krutonsTotal === 'number' && Number.isFinite(r.krutonsTotal)) {
      kCache.set(r.key, r.krutonsTotal);
    }
  });

  const bundles611: SimCoinBundle[] = [];
  const bundlesSpot410: SimCoinBundle[] = [];
  const bundleBySym = new Map<string, SimCoinBundle>();

  for (const p of survivors) {
    const d1 = candleMap.get(p.symbol) ?? [];
    if (d1.length === 0) continue;
    const barIdxByTime = new Map<number, number>();
    const regimeByIdx = new Array<Stage3Regime>(d1.length);
    for (let i = 0; i < d1.length; i++) {
      barIdxByTime.set(d1[i].time, i);
      regimeByIdx[i] =
        i < REGIME_THRESHOLDS.emaPeriod
          ? 'ranging'
          : classifyStage3Regime(d1.slice(Math.max(0, i - 260), i + 1)).regime;
    }
    const bundle: SimCoinBundle = {
      symbol: p.symbol,
      venue: p.canonicalVenue!,
      isDelisted: p.isDelistedOnCanonical,
      d1,
      barIdxByTime,
      regimeByIdx,
      tierByYm: pitBySym.get(p.symbol) ?? new Map(),
      fundingDaily: fundingBySym.get(p.symbol) ?? new Map()
    };
    bundles611.push(bundle);
    bundleBySym.set(p.symbol, bundle);
    if (bundle.venue === 'spot') bundlesSpot410.push(bundle);
  }
  const btcD1 = bundleBySym.get('BTCUSDT')!.d1;

  console.log(`[stage-j] Loaded ${bundles611.length} canonical bundles (${bundlesSpot410.length} spot), ${kCache.size} real 1h K entries`);

  const arms: Array<{ id: 'A' | 'B' | 'C'; mode: 'existing' | 'stressed_0_5' | 'stressed_0_5_budget_2'; label: string }> = [
    { id: 'A', mode: 'existing', label: 'Existing sizing (2% risk, 25% alloc cap)' },
    { id: 'B', mode: 'stressed_0_5', label: 'Fixed 0.5% stressed risk per trade' },
    { id: 'C', mode: 'stressed_0_5_budget_2', label: '0.5% stressed risk + shared 2.0% portfolio budget' }
  ];

  const pools: Array<{ id: string; label: string; strategies: SimStrategyId[] }> = [
    { id: 'vwap', label: 'VWAP alone (maj:r, mid:r, low:t)', strategies: ['vwap_r7_reclaim_trail30_btc_up'] },
    {
      id: 's125',
      label: '_125 alone (maj:r K50 1.0x, mid:r K55 0.75x, low:t K50 1.0x)',
      strategies: ['scan_squeeze_vol_1d_125', 'scan_squeeze_vol_1d_125_low_trending']
    },
    {
      id: 'combined',
      label: 'VWAP + _125 combined',
      strategies: ['vwap_r7_reclaim_trail30_btc_up', 'scan_squeeze_vol_1d_125', 'scan_squeeze_vol_1d_125_low_trending']
    }
  ];

  const kLookup = (sym: string, tSec: number): number | null => kCache.get(`${sym}:${tSec}`) ?? null;

  const primary611KillOn: Record<string, Record<string, ReturnType<typeof summarize>>> = {};
  const primary611KillOffContext: Record<string, Record<string, ReturnType<typeof summarize>>> = {};
  const spot410K50KillOn: Record<string, Record<string, ReturnType<typeof summarize>>> = {};
  const spot410K50KillOffContext: Record<string, Record<string, ReturnType<typeof summarize>>> = {};

  for (const pool of pools) {
    primary611KillOn[pool.id] = {};
    primary611KillOffContext[pool.id] = {};
    spot410K50KillOn[pool.id] = {};
    spot410K50KillOffContext[pool.id] = {};

    for (const arm of arms) {
      // 1) Full 611 universe (delisted + perp funding included; K>=50 NOT applied to 201 perp pairs due to fapi HTTP 451 -> K>=0 disclosed plainly)
      const r611On = runParityPortfolioSim({
        bundles: bundles611,
        btcD1,
        strategies: pool.strategies,
        useCorrelationGuard: true,
        enforceKillSwitch: true,
        enforceKrutons: false,
        lowCapS125MinK: 50,
        lowCapS125SizeMult: 1.0,
        sizingMode: arm.mode,
        stressedRiskPerPosPct: 0.5,
        stressedPortfolioBudgetPct: 2.0,
        stressedAtrMult: 0.5
      });
      primary611KillOn[pool.id][arm.id] = summarize(arm.id, `${pool.label} | ${arm.label} [611, KILL=ON]`, r611On, bundles611.length);

      const r611Off = runParityPortfolioSim({
        bundles: bundles611,
        btcD1,
        strategies: pool.strategies,
        useCorrelationGuard: true,
        enforceKillSwitch: false,
        enforceKrutons: false,
        lowCapS125MinK: 50,
        lowCapS125SizeMult: 1.0,
        sizingMode: arm.mode,
        stressedRiskPerPosPct: 0.5,
        stressedPortfolioBudgetPct: 2.0,
        stressedAtrMult: 0.5
      });
      primary611KillOffContext[pool.id][arm.id] = summarize(arm.id, `${pool.label} | ${arm.label} [611, KILL=OFF ctx]`, r611Off, bundles611.length);

      // 2) Spot-410 strictly K>=50 gated (real cached 1h Krutons via data-api.binance.vision)
      const r410On = runParityPortfolioSim({
        bundles: bundlesSpot410,
        btcD1,
        strategies: pool.strategies,
        useCorrelationGuard: true,
        enforceKillSwitch: true,
        enforceKrutons: true,
        krutonsLookup: kLookup,
        lowCapS125MinK: 50,
        lowCapS125SizeMult: 1.0,
        sizingMode: arm.mode,
        stressedRiskPerPosPct: 0.5,
        stressedPortfolioBudgetPct: 2.0,
        stressedAtrMult: 0.5
      });
      spot410K50KillOn[pool.id][arm.id] = summarize(arm.id, `${pool.label} | ${arm.label} [Spot410 K>=50, KILL=ON]`, r410On, bundlesSpot410.length);

      const r410Off = runParityPortfolioSim({
        bundles: bundlesSpot410,
        btcD1,
        strategies: pool.strategies,
        useCorrelationGuard: true,
        enforceKillSwitch: false,
        enforceKrutons: true,
        krutonsLookup: kLookup,
        lowCapS125MinK: 50,
        lowCapS125SizeMult: 1.0,
        sizingMode: arm.mode,
        stressedRiskPerPosPct: 0.5,
        stressedPortfolioBudgetPct: 2.0,
        stressedAtrMult: 0.5
      });
      spot410K50KillOffContext[pool.id][arm.id] = summarize(arm.id, `${pool.label} | ${arm.label} [Spot410 K>=50, KILL=OFF ctx]`, r410Off, bundlesSpot410.length);

      const a = primary611KillOn[pool.id][arm.id];
      const b = spot410K50KillOn[pool.id][arm.id];
      console.log(
        `[611 KILL=ON] ${pool.id.padEnd(8)} Arm ${arm.id}: ${a.trades}t ret=${a.totalReturnPct}% DD=${a.maxMtmDdPct}% kill=${a.killSwitchTriggered}${a.killSwitchDate ? `(${a.killSwitchDate})` : ''} exp=${a.expectancyPct}% PF=${a.profitFactor} util=${a.avgCapitalUtilizationPct}% risk=${a.avgOpenStressedRiskPct}% skipBud=${a.skippedByRiskBudget} ${a.verdict}`
      );
      console.log(
        `[410 K>=50 ON] ${pool.id.padEnd(8)} Arm ${arm.id}: ${b.trades}t ret=${b.totalReturnPct}% DD=${b.maxMtmDdPct}% kill=${b.killSwitchTriggered}${b.killSwitchDate ? `(${b.killSwitchDate})` : ''} exp=${b.expectancyPct}% PF=${b.profitFactor} util=${b.avgCapitalUtilizationPct}% risk=${b.avgOpenStressedRiskPct}% skipBud=${b.skippedByRiskBudget} ${b.verdict}`
      );
    }
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const payload = {
    stage: "Stage J — Dot's Stressed-Risk Portfolio Budget Experiment",
    runAt: new Date().toISOString(),
    elapsedSeconds: round((Date.now() - t0) / 1000, 1),
    researchOnly: true,
    frozenSpec: {
      stressedRiskPerPosPct: 0.5,
      stressedPortfolioBudgetPct: 2.0,
      stressedAtrMult: 0.5,
      execCostRoundTripPct: 0.4,
      killSwitchDdPct: 15.0,
      maxConcurrent: 5,
      maxAllocPct: 25.0,
      feeRatePerSidePct: 0.1,
      slippagePerSideBps: 10,
      lowCapS125SizeMult: 1.0,
      lowCapS125MinK: 50
    },
    universeDisclosure:
      '611 canonical coins (410 spot + 201 perp-primary, delisted included, actual perp funding accrued). Because fapi.binance.com returns HTTP 451 from this host, real 1h Krutons K>=50 gating is available ONLY for Spot 410 (cached via data-api.binance.vision); therefore BOTH 611 (K>=0, full delisted+perp universe) AND Spot 410 (strict real K>=50) are reported separately side by side — never conflated.',
    primary611KillOn,
    primary611KillOffContext,
    spot410K50KillOn,
    spot410K50KillOffContext
  };
  fs.writeFileSync(OUT_JSON, JSON.stringify(payload, null, 2));
  console.log(`[stage-j] Saved -> ${OUT_JSON} (${payload.elapsedSeconds}s)`);
}

main().catch((err) => {
  console.error('[stage-j] Fatal:', err);
  process.exit(1);
});
