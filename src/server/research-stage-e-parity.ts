import fs from 'fs';
import path from 'path';
import readline from 'readline';
import zlib from 'zlib';
import type { Candle } from '../shared/types';
import { classifyStage3Regime, REGIME_THRESHOLDS, type CoinTier, type Stage3Regime } from './classification';
import { runParityPortfolioSim, type SimCoinBundle } from './portfolio-sim';
import { round } from './indicators';

const STAGE_A_DIR = path.resolve(process.cwd(), 'data/stage_a');
const STAGE_B_DIR = path.resolve(process.cwd(), 'data/stage_b');
const STAGE_C_JSON = path.resolve(process.cwd(), 'data/stage_c/stage_c_611_results.json');
const STAGE_D_JSON = path.resolve(process.cwd(), 'data/stage_d/vwap_k50_611_results.json');
const STAGE_E_DIR = path.resolve(process.cwd(), 'data/stage_e');
const OUT_JSON = path.join(STAGE_E_DIR, 'stage_e_parity_results.json');

type BarTuple = [number, number, number, number, number, number, number];

async function readNdjsonGz<T>(filePath: string, onLine: (obj: T) => void): Promise<void> {
  const rs = fs.createReadStream(filePath);
  const gz = zlib.createGunzip();
  const rl = readline.createInterface({ input: rs.pipe(gz), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    onLine(JSON.parse(line) as T);
  }
}

function summarize(res: ReturnType<typeof runParityPortfolioSim>) {
  const { trades, equityCurveSamples: _eq, ...rest } = res;
  return { trades: trades.length, ...rest };
}

async function main(): Promise<void> {
  fs.mkdirSync(STAGE_E_DIR, { recursive: true });
  const t0 = Date.now();
  const manifest = JSON.parse(fs.readFileSync(path.join(STAGE_A_DIR, 'manifest.json'), 'utf8')) as {
    pairs: Array<{ symbol: string; canonicalVenue: 'spot' | 'perp' | null; passedFilter: boolean; isDelistedOnCanonical: boolean }>;
  };
  const stageC = JSON.parse(fs.readFileSync(STAGE_C_JSON, 'utf8'));
  const stageD = JSON.parse(fs.readFileSync(STAGE_D_JSON, 'utf8'));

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

  const pitMap = new Map<string, Map<string, CoinTier>>();
  await readNdjsonGz<{ symbol: string; months: Array<{ ym: string; tier: CoinTier }> }>(
    path.join(STAGE_B_DIR, 'pit_tiers_monthly.ndjson.gz'),
    (r) => {
      const m = new Map<string, CoinTier>();
      for (const x of r.months) m.set(x.ym, x.tier);
      pitMap.set(r.symbol, m);
    }
  );

  const fundingMap = new Map<string, Map<string, number>>();
  await readNdjsonGz<{ symbol: string; daily: Record<string, { sumRate: number }> }>(
    path.join(STAGE_A_DIR, 'perp_only_funding_daily.ndjson.gz'),
    (r) => {
      const dm = new Map<string, number>();
      for (const [day, agg] of Object.entries(r.daily)) dm.set(day, agg.sumRate);
      fundingMap.set(r.symbol, dm);
    }
  );

  const bundles: SimCoinBundle[] = [];
  for (const p of survivors) {
    const d1 = candleMap.get(p.symbol) ?? [];
    if (d1.length === 0) continue;
    const barIdxByTime = new Map<number, number>();
    const regimeByIdx = new Array<Stage3Regime>(d1.length);
    for (let i = 0; i < d1.length; i++) {
      barIdxByTime.set(d1[i].time, i);
      regimeByIdx[i] = i < REGIME_THRESHOLDS.emaPeriod ? 'ranging' : classifyStage3Regime(d1.slice(Math.max(0, i - 260), i + 1)).regime;
    }
    bundles.push({
      symbol: p.symbol,
      venue: p.canonicalVenue!,
      isDelisted: p.isDelistedOnCanonical,
      d1,
      barIdxByTime,
      regimeByIdx,
      tierByYm: pitMap.get(p.symbol) ?? new Map(),
      fundingDaily: fundingMap.get(p.symbol) ?? new Map()
    });
  }
  const btcD1 = bundles.find((b) => b.symbol === 'BTCUSDT')!.d1;
  const start2020 = Math.floor(Date.parse('2020-01-01T00:00:00Z') / 1000);

  const cases: Array<{ id: string; label: string; strategies: Array<'scan_squeeze_vol_1d_125' | 'rs_r9_fix6_top2' | 'vwap_r7_reclaim_trail30_btc_up'>; startTimeSec?: number }> = [
    { id: 's125_live_cells', label: '_125 live cells (major:ranging, mid:ranging)', strategies: ['scan_squeeze_vol_1d_125'] },
    { id: 'rs_live_tiers', label: 'RS rotation Top-2 (mid/low_cap, major blocked pre-rank)', strategies: ['rs_r9_fix6_top2'] },
    { id: 'vwap_live_cells', label: 'VWAP reclaim live cells (major:r, mid:r, low_cap:t)', strategies: ['vwap_r7_reclaim_trail30_btc_up'] },
    { id: 'combined_3_live', label: 'COMBINED 3 live strategies (shared $10k, 5-slot cap)', strategies: ['scan_squeeze_vol_1d_125', 'rs_r9_fix6_top2', 'vwap_r7_reclaim_trail30_btc_up'] },
    { id: 'combined_3_live_2020plus', label: 'COMBINED 3 live (2020-2026 valid years >=80 coins)', strategies: ['scan_squeeze_vol_1d_125', 'rs_r9_fix6_top2', 'vwap_r7_reclaim_trail30_btc_up'], startTimeSec: start2020 }
  ];

  const results: Record<string, any> = {};
  for (const c of cases) {
    const withKill = summarize(runParityPortfolioSim({ bundles, btcD1, strategies: c.strategies, enforceKillSwitch: true, startTimeSec: c.startTimeSec }));
    const noKill = summarize(runParityPortfolioSim({ bundles, btcD1, strategies: c.strategies, enforceKillSwitch: false, startTimeSec: c.startTimeSec }));
    results[c.id] = { label: c.label, withKillSwitch15Pct: withKill, diagnosticNoKillSwitch: noKill };
    console.log(`\n=== [${c.id}] ${c.label} ===`);
    console.log(
      `  KILL=ON  | ${withKill.trades}t | eq $${withKill.finalEquity} (${withKill.totalReturnPct >= 0 ? '+' : ''}${withKill.totalReturnPct}%) | exp ${withKill.expectancyPct >= 0 ? '+' : ''}${withKill.expectancyPct}% | PF ${withKill.profitFactor} | MTM-DD ${withKill.maxMarkToMarketDdPct}% vs closedDD ${withKill.maxClosedTradeDdPct}% | maxConc=${withKill.maxConcurrentSeen} | minCash=$${withKill.minCashSeen} | kill=${withKill.killSwitchTriggered}${withKill.killSwitchDate ? ` (${withKill.killSwitchDate} @ ${withKill.killSwitchDdPct}%)` : ''} | skipSlot=${withKill.skippedBySlotCap} skipCash=${withKill.skippedByCash} skipDaily=${withKill.skippedByDailyLoss}`
    );
    console.log(
      `  KILL=OFF | ${noKill.trades}t | eq $${noKill.finalEquity} (${noKill.totalReturnPct >= 0 ? '+' : ''}${noKill.totalReturnPct}%) | exp ${noKill.expectancyPct >= 0 ? '+' : ''}${noKill.expectancyPct}% | PF ${noKill.profitFactor} | MTM-DD ${noKill.maxMarkToMarketDdPct}% vs closedDD ${noKill.maxClosedTradeDdPct}% | IS ${noKill.isExpPct}% / OOS ${noKill.oosExpPct}% / F24-26 ${noKill.fresh2426ExpPct}% | maxConc=${noKill.maxConcurrentSeen} | minCash=$${noKill.minCashSeen} | skipSlot=${noKill.skippedBySlotCap} skipCash=${noKill.skippedByCash} skipDaily=${noKill.skippedByDailyLoss} | fund=$${noKill.totalFundingUsd}`
    );
  }

  // Extract old Stage C / Stage D un-capped comparison baselines straight from JSON
  const s125c = stageC.reports.scan_squeeze_vol_1d_125;
  const rsc = stageC.reports.rs_r9_fix6_top2;
  const vwc = stageC.reports.vwap_r7_reclaim_trail30_btc_up;
  const oldBaselines = {
    s125_live_cells_stageC_uncapped: {
      trades: s125c.cells['major:ranging'].trades + s125c.cells['mid:ranging'].trades,
      totalNetUsd: round(s125c.cells['major:ranging'].totalNetUsd + s125c.cells['mid:ranging'].totalNetUsd, 2),
      majorRanging: { trades: s125c.cells['major:ranging'].trades, expPct: s125c.cells['major:ranging'].expPct, pf: s125c.cells['major:ranging'].pf, maxClosedDdPct: s125c.cells['major:ranging'].maxDdPct, netUsd: s125c.cells['major:ranging'].totalNetUsd },
      midRanging: { trades: s125c.cells['mid:ranging'].trades, expPct: s125c.cells['mid:ranging'].expPct, pf: s125c.cells['mid:ranging'].pf, maxClosedDdPct: s125c.cells['mid:ranging'].maxDdPct, netUsd: s125c.cells['mid:ranging'].totalNetUsd }
    },
    rs_stageC_uncapped: {
      trades: rsc.overall.trades,
      expPct: rsc.overall.expPct,
      pf: rsc.overall.pf,
      maxClosedDdPct: rsc.overall.maxDdPct,
      netUsd: rsc.overall.totalNetUsd,
      note: 'Stage C ranked major BEFORE tagging PIT tier (no pre-rank block).'
    },
    vwap_live_cells_stageC_uncapped: {
      trades: stageD.combined.unfiltered.trades,
      expPct: stageD.combined.unfiltered.expPct,
      pf: stageD.combined.unfiltered.pf,
      maxClosedDdPct: stageD.combined.unfiltered.maxDdPct,
      netUsd: stageD.combined.unfiltered.totalNetUsd
    },
    vwap_live_cells_stageD_k50_uncapped: {
      trades: stageD.combined.k50.trades,
      expPct: stageD.combined.k50.expPct,
      pf: stageD.combined.k50.pf,
      maxClosedDdPct: stageD.combined.k50.maxDdPct,
      netUsd: stageD.combined.k50.totalNetUsd
    }
  };

  const elapsedSec = round((Date.now() - t0) / 1000, 1);
  fs.writeFileSync(
    OUT_JSON,
    JSON.stringify(
      {
        stage: 'Stage E — Backtest-vs-Live Parity Portfolio Re-Run (611 Coins)',
        runAt: new Date().toISOString(),
        elapsedSeconds: elapsedSec,
        researchOnly: true,
        krutonsNote: 'K>=0 in Stage E portfolio sim because per-trade historical 1h Krutons scores were not persisted in Stage C/D JSON. Krutons ranks setups and does NOT predict win probability (2022 losers 73.1 vs winners 72.7).',
        oldBaselines,
        parityResults: results
      },
      null,
      2
    )
  );
  console.log(`\n[stage-e] Saved parity results in ${elapsedSec}s to ${OUT_JSON}`);
}

main().catch((err) => {
  console.error('[stage-e] Fatal:', err);
  process.exit(1);
});
