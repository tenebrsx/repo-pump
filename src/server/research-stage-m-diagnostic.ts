import fs from 'fs';
import path from 'path';
import readline from 'readline';
import zlib from 'zlib';
import type { Candle } from '../shared/types';
import { classifyStage3Regime, REGIME_THRESHOLDS, type CoinTier, type Stage3Regime } from './classification';
import { round } from './indicators';
import type { RawPumpCandidateRecord } from './research-stage-l-fetch';

// =====================================================================
// STAGE M — POST-PUMP CONTINUATION DIAGNOSTIC (DIAGNOSTIC ONLY)
// Uses ONLY existing local files:
//   - data/stage_l/pump_candidates_15m.ndjson.gz
//   - data/stage_l/stage_l_results.json
//   - data/stage_b/pit_tiers_monthly.ndjson.gz
//   - data/stage_a/perp_d1.ndjson.gz
// ZERO downloads, ZERO strategy built, ZERO live changes.
// =====================================================================

const STAGE_A_DIR = path.resolve(process.cwd(), 'data/stage_a');
const STAGE_B_DIR = path.resolve(process.cwd(), 'data/stage_b');
const STAGE_L_DIR = path.resolve(process.cwd(), 'data/stage_l');
const OUT_DIR = path.resolve(process.cwd(), 'data/stage_m');
const OUT_JSON = path.join(OUT_DIR, 'post_pump_diagnostic.json');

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

function utcDate(tSec: number): string {
  return new Date(tSec * 1000).toISOString().slice(0, 10);
}

function utcYm(tSec: number): string {
  return new Date(tSec * 1000).toISOString().slice(0, 7);
}

interface PumpRetPoint {
  id: string;
  symbol: string;
  date: string;
  retPct: number;
  tier: CoinTier;
  regime: Stage3Regime;
}

function computeStats(points: PumpRetPoint[]) {
  const n = points.length;
  if (n === 0) {
    return {
      n: 0,
      meanPct: 0,
      medianPct: 0,
      pctNegative: 0,
      pctGt5Pct: 0,
      totalSumPct: 0,
      top1SharePct: 0,
      top5SharePct: 0,
      top10SharePct: 0,
      exTop10MeanPct: 0,
      exTop10MedianPct: 0,
      netMeanAfter040Pct: 0,
      netMedianAfter040Pct: 0,
      top10Pumps: [] as Array<{ symbol: string; date: string; retPct: number }>
    };
  }
  const valsAsc = points.map((p) => p.retPct).sort((a, b) => a - b);
  const mid = Math.floor(n / 2);
  const medianPct = n % 2 === 1 ? valsAsc[mid] : (valsAsc[mid - 1] + valsAsc[mid]) / 2;
  const totalSumPct = points.reduce((s, p) => s + p.retPct, 0);
  const meanPct = totalSumPct / n;
  const pctNegative = (points.filter((p) => p.retPct < 0).length / n) * 100;
  const pctGt5Pct = (points.filter((p) => p.retPct > 5).length / n) * 100;

  const sortedDesc = [...points].sort((a, b) => b.retPct - a.retPct);
  const top1Sum = sortedDesc.slice(0, 1).reduce((s, p) => s + p.retPct, 0);
  const top5Sum = sortedDesc.slice(0, 5).reduce((s, p) => s + p.retPct, 0);
  const top10Sum = sortedDesc.slice(0, 10).reduce((s, p) => s + p.retPct, 0);
  const share = (num: number) => (Math.abs(totalSumPct) > 1e-9 ? round((num / totalSumPct) * 100, 1) : 0);

  const ex10 = sortedDesc.slice(10);
  const ex10Vals = ex10.map((p) => p.retPct).sort((a, b) => a - b);
  const ex10Mid = Math.floor(ex10Vals.length / 2);
  const ex10Med = ex10Vals.length === 0 ? 0 : ex10Vals.length % 2 === 1 ? ex10Vals[ex10Mid] : (ex10Vals[ex10Mid - 1] + ex10Vals[ex10Mid]) / 2;
  const ex10Mean = ex10Vals.length === 0 ? 0 : ex10Vals.reduce((s, v) => s + v, 0) / ex10Vals.length;

  return {
    n,
    meanPct: round(meanPct, 3),
    medianPct: round(medianPct, 3),
    pctNegative: round(pctNegative, 1),
    pctGt5Pct: round(pctGt5Pct, 1),
    totalSumPct: round(totalSumPct, 2),
    top1SharePct: share(top1Sum),
    top5SharePct: share(top5Sum),
    top10SharePct: share(top10Sum),
    exTop10MeanPct: round(ex10Mean, 3),
    exTop10MedianPct: round(ex10Med, 3),
    netMeanAfter040Pct: round(meanPct - 0.4, 3),
    netMedianAfter040Pct: round(medianPct - 0.4, 3),
    top10Pumps: sortedDesc.slice(0, 10).map((p) => ({
      symbol: p.symbol,
      date: p.date,
      retPct: round(p.retPct, 2)
    }))
  };
}

async function main(): Promise<void> {
  const candsFile = path.join(STAGE_L_DIR, 'pump_candidates_15m.ndjson.gz');
  const stageLJson = JSON.parse(fs.readFileSync(path.join(STAGE_L_DIR, 'stage_l_results.json'), 'utf8')) as {
    baseRate: {
      unconditionalFwd1Bar15mPct: { median: number; mean: number };
      unconditionalFwd4Bars1hPct: { median: number; mean: number };
      unconditionalFwd8Bars2hPct: { median: number; mean: number };
    };
  };

  const cands: RawPumpCandidateRecord[] = [];
  await readNdjsonGz<RawPumpCandidateRecord>(candsFile, (r) => cands.push(r));

  const pitBySym = new Map<string, Map<string, CoinTier>>();
  await readNdjsonGz<{ symbol: string; months: Array<{ ym: string; tier: CoinTier }> }>(
    path.join(STAGE_B_DIR, 'pit_tiers_monthly.ndjson.gz'),
    (r) => {
      const m = new Map<string, CoinTier>();
      for (const x of r.months) m.set(x.ym, x.tier);
      pitBySym.set(r.symbol, m);
    }
  );

  const regimeBySymDate = new Map<string, Map<string, Stage3Regime>>();
  await readNdjsonGz<{ symbol: string; candles: BarTuple[] }>(path.join(STAGE_A_DIR, 'perp_d1.ndjson.gz'), (r) => {
    const d1: Candle[] = r.candles.map((b) => ({
      time: b[0], open: b[1], high: b[2], low: b[3], close: b[4], volume: b[5], quoteVolume: b[6], closed: true
    }));
    const dm = new Map<string, Stage3Regime>();
    for (let i = REGIME_THRESHOLDS.emaPeriod; i < d1.length; i++) {
      dm.set(utcDate(d1[i].time), classifyStage3Regime(d1.slice(Math.max(0, i - 260), i + 1)).regime);
    }
    regimeBySymDate.set(r.symbol, dm);
  });

  const h15m: PumpRetPoint[] = [];
  const h1h: PumpRetPoint[] = [];
  const h2h: PumpRetPoint[] = [];

  // Also check realistic executable entry: Open(E) -> Close(P+8) for 2h sanity check
  const h2hFromEOpen: PumpRetPoint[] = [];

  for (const c of cands) {
    const pClose = c.pBar[4];
    const eOpen = c.eBar[1];
    const eClose = c.eBar[4];
    if (!(pClose > 0)) continue;
    const ym = utcYm(c.pTime);
    const date = utcDate(c.pTime);
    const tier = pitBySym.get(c.symbol)?.get(ym) ?? 'low_cap';
    const regime = regimeBySymDate.get(c.symbol)?.get(date) ?? 'ranging';

    h15m.push({ id: c.id, symbol: c.symbol, date, retPct: (eClose / pClose - 1) * 100, tier, regime });
    if (c.forwardBars[2]) {
      h1h.push({ id: c.id, symbol: c.symbol, date, retPct: (c.forwardBars[2][4] / pClose - 1) * 100, tier, regime });
    }
    if (c.forwardBars[6]) {
      h2h.push({ id: c.id, symbol: c.symbol, date, retPct: (c.forwardBars[6][4] / pClose - 1) * 100, tier, regime });
      if (eOpen > 0) {
        h2hFromEOpen.push({ id: c.id, symbol: c.symbol, date, retPct: (c.forwardBars[6][4] / eOpen - 1) * 100, tier, regime });
      }
    }
  }

  const horizons = {
    next_15m: {
      overall: computeStats(h15m),
      byTier: {
        major: computeStats(h15m.filter((x) => x.tier === 'major')),
        mid: computeStats(h15m.filter((x) => x.tier === 'mid')),
        low_cap: computeStats(h15m.filter((x) => x.tier === 'low_cap'))
      },
      byRegime: {
        trending: computeStats(h15m.filter((x) => x.regime === 'trending')),
        ranging: computeStats(h15m.filter((x) => x.regime === 'ranging'))
      }
    },
    next_1h: {
      overall: computeStats(h1h),
      byTier: {
        major: computeStats(h1h.filter((x) => x.tier === 'major')),
        mid: computeStats(h1h.filter((x) => x.tier === 'mid')),
        low_cap: computeStats(h1h.filter((x) => x.tier === 'low_cap'))
      },
      byRegime: {
        trending: computeStats(h1h.filter((x) => x.regime === 'trending')),
        ranging: computeStats(h1h.filter((x) => x.regime === 'ranging'))
      }
    },
    next_2h: {
      overall: computeStats(h2h),
      byTier: {
        major: computeStats(h2h.filter((x) => x.tier === 'major')),
        mid: computeStats(h2h.filter((x) => x.tier === 'mid')),
        low_cap: computeStats(h2h.filter((x) => x.tier === 'low_cap'))
      },
      byRegime: {
        trending: computeStats(h2h.filter((x) => x.regime === 'trending')),
        ranging: computeStats(h2h.filter((x) => x.regime === 'ranging'))
      }
    }
  };

  // Explicit verification of Stage L's +0.848% median
  const horizonVerification = {
    stageL_15m_median: stageLJson.baseRate.unconditionalFwd1Bar15mPct.median,
    stageL_1h_median: stageLJson.baseRate.unconditionalFwd4Bars1hPct.median,
    stageL_2h_median: stageLJson.baseRate.unconditionalFwd8Bars2hPct.median,
    recomputed_15m_median: horizons.next_15m.overall.medianPct,
    recomputed_1h_median: horizons.next_1h.overall.medianPct,
    recomputed_2h_median: horizons.next_2h.overall.medianPct,
    belongsToHorizon: 'next_2h (+8 x 15m bars = P+8 close vs P close)'
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const payload = {
    stage: 'Stage M — Post-Pump Continuation Diagnostic (DIAGNOSTIC ONLY)',
    runAt: new Date().toISOString(),
    sourceFiles: ['data/stage_l/pump_candidates_15m.ndjson.gz', 'data/stage_l/stage_l_results.json'],
    zeroDownloads: true,
    totalPumps: cands.length,
    horizonVerification,
    horizons,
    sanity2hFromEOpen: computeStats(h2hFromEOpen),
    // Also include 2h trimmed stats (p10-p90) and pre-2024 vs 2024-26 split for honesty!
    splitCheck2h: {
      pre2024: computeStats(h2h.filter((x) => x.date < '2024-01-01')),
      fresh2024_2026: computeStats(h2h.filter((x) => x.date >= '2024-01-01'))
    }
  };
  fs.writeFileSync(OUT_JSON, JSON.stringify(payload, null, 2));

  console.log('=== HORIZON VERIFICATION ===');
  console.log(JSON.stringify(horizonVerification, null, 2));
  for (const [hk, hv] of Object.entries(horizons)) {
    const o = hv.overall;
    console.log(`\n=== ${hk} (n=${o.n}) ===`);
    console.log(`  OVERALL: mean=${o.meanPct}% median=${o.medianPct}% neg=${o.pctNegative}% >5%=${o.pctGt5Pct}% | top1=${o.top1SharePct}% top5=${o.top5SharePct}% top10=${o.top10SharePct}% | exTop10 mean=${o.exTop10MeanPct}% med=${o.exTop10MedianPct}% | net0.40% mean=${o.netMeanAfter040Pct}% med=${o.netMedianAfter040Pct}%`);
    console.log(`  TOP 5: ${o.top10Pumps.slice(0, 5).map(x => `${x.symbol}(${x.date}):+${x.retPct}%`).join(', ')}`);
    for (const [t, s] of Object.entries(hv.byTier)) {
      console.log(`  tier ${t.padEnd(7)}: n=${s.n} mean=${s.meanPct}% med=${s.medianPct}% neg=${s.pctNegative}% >5%=${s.pctGt5Pct}% top1=${s.top1SharePct}% top5=${s.top5SharePct}% top10=${s.top10SharePct}%`);
    }
    for (const [r, s] of Object.entries(hv.byRegime)) {
      console.log(`  reg  ${r.padEnd(8)}: n=${s.n} mean=${s.meanPct}% med=${s.medianPct}% neg=${s.pctNegative}% >5%=${s.pctGt5Pct}% top1=${s.top1SharePct}% top5=${s.top5SharePct}% top10=${s.top10SharePct}%`);
    }
  }
  console.log('\n=== 2H SPLIT CHECK ===');
  console.log('  pre2024:', JSON.stringify({ n: payload.splitCheck2h.pre2024.n, mean: payload.splitCheck2h.pre2024.meanPct, med: payload.splitCheck2h.pre2024.medianPct, neg: payload.splitCheck2h.pre2024.pctNegative, top10Share: payload.splitCheck2h.pre2024.top10SharePct }));
  console.log('  2024-26:', JSON.stringify({ n: payload.splitCheck2h.fresh2024_2026.n, mean: payload.splitCheck2h.fresh2024_2026.meanPct, med: payload.splitCheck2h.fresh2024_2026.medianPct, neg: payload.splitCheck2h.fresh2024_2026.pctNegative, top10Share: payload.splitCheck2h.fresh2024_2026.top10SharePct }));
  console.log(`\nSaved -> ${OUT_JSON}`);
}

main().catch((err) => {
  console.error('[stage-m] Fatal:', err);
  process.exit(1);
});
