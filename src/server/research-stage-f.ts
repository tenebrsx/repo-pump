import fs from 'fs';
import path from 'path';
import readline from 'readline';
import zlib from 'zlib';
import type { Candle } from '../shared/types';
import { DEFAULT_KRUTONS_WEIGHTS } from '../shared/types';
import { classifyStage3Regime, REGIME_THRESHOLDS, type CellKey, type CoinTier, type Stage3Regime } from './classification';
import { computeIndicators, ema, round, smaLast, stdDevLast } from './indicators';
import { scoreKrutons } from './krutons';
import {
  runParityPortfolioSim,
  type IntradayTriggerInfo,
  type SimCoinBundle,
  type SimStrategyId
} from './portfolio-sim';

// =====================================================================
// STAGE F — FULL PARITY MEASUREMENT (NO LIVE CHANGES)
// Closes:
//   (2) 30d correlation guard + 35% cluster cap (planner.ts verbatim)
//   (3) Real causal 1h Krutons gating (K>=50, mid:ranging _125 K>=55)
//   (1) Entry-day 1h intraday trigger timing measurement (from exact same
//       260-bar 1h REST window — ZERO extra requests). Explicitly states
//       sub-hour 1m/2.5s tick replay back to 2018 is NOT feasible on free REST.
// =====================================================================

const STAGE_A_DIR = path.resolve(process.cwd(), 'data/stage_a');
const STAGE_B_DIR = path.resolve(process.cwd(), 'data/stage_b');
const STAGE_F_DIR = path.resolve(process.cwd(), 'data/stage_f');
const CACHE_FILE = path.join(STAGE_F_DIR, 'h1_krutons_intraday_cache.ndjson.gz');
const OUT_JSON = path.join(STAGE_F_DIR, 'stage_f_results.json');

type BarTuple = [number, number, number, number, number, number, number];

interface CachedH1Entry {
  key: string; // `${symbol}:${entryTimeSec}`
  krutonsTotal: number | null;
  entryDayH1: Array<[number, number, number, number, number, number]>; // [t,o,h,l,c,v]
}

interface CandidateMeta {
  key: string;
  symbol: string;
  venue: 'spot' | 'perp';
  entryTimeSec: number;
  entryIdx: number;
  strategy: SimStrategyId;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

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

function writeGzipLine(stream: zlib.Gzip, obj: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const ok = stream.write(`${JSON.stringify(obj)}\n`, (err) => {
      if (err) reject(err);
    });
    if (ok) resolve();
    else stream.once('drain', resolve);
  });
}

function closeGzip(gz: zlib.Gzip, out: fs.WriteStream): Promise<void> {
  return new Promise((resolve, reject) => {
    out.once('finish', resolve);
    out.once('error', reject);
    gz.once('error', reject);
    gz.end();
  });
}

async function fetchH1Window(venue: 'spot' | 'perp', symbol: string, endTimeMs: number): Promise<Candle[]> {
  if (venue === 'perp') return []; // fapi.binance.com returns HTTP 451 from this host location; never bypass
  const url = `https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=1h&limit=260&endTime=${endTimeMs}`;
  const weightCap = 4800;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(12_000) });
      const w = Number(r.headers.get('x-mbx-used-weight-1m') ?? '0');
      if (r.status === 429 || r.status === 418) {
        await sleep(r.status === 418 ? 25_000 : 10_000 * (attempt + 1));
        continue;
      }
      if (!r.ok) return [];
      const rows = (await r.json()) as Array<Array<string | number>>;
      if (w >= weightCap) await sleep(3500);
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
      await sleep(500 * (attempt + 1));
    }
  }
  return [];
}

function computeIntradayTrigger(
  strategy: SimStrategyId,
  b: SimCoinBundle,
  btcPriceMap: Map<number, number>,
  entryIdx: number,
  entryTimeSec: number,
  entryDayH1: Array<[number, number, number, number, number, number]>
): IntradayTriggerInfo {
  const dailyClose = b.d1[entryIdx]?.close ?? 0;
  if (!entryDayH1.length || dailyClose <= 0 || entryIdx < 30) {
    return { triggeredIntraday: false, firstTriggerHourIdx: null, intradayPrice: null, driftPct: null };
  }

  const prevCloses = b.d1.slice(Math.max(0, entryIdx - 60), entryIdx).map((c) => c.close);
  const avgVol20 = smaLast(b.d1.slice(Math.max(0, entryIdx - 20), entryIdx).map((c) => c.volume), 20);
  const prevDayVol = entryIdx >= 1 ? b.d1[entryIdx - 1].volume : 0;
  let cumVol = 0;

  for (let hi = 0; hi < entryDayH1.length; hi++) {
    const [, , hHigh, hLow, hClose, hVol] = entryDayH1[hi];
    cumVol += hVol;
    const formingCloses = [...prevCloses, hClose];
    const lastIdx = formingCloses.length - 1;
    let fired = false;

    if (strategy === 'scan_squeeze_vol_1d_125' || strategy === 'scan_squeeze_vol_1d_125_low_trending') {
      const m = smaLast(formingCloses.slice(lastIdx - 19, lastIdx + 1), 20);
      const sd = stdDevLast(formingCloses.slice(lastIdx - 19, lastIdx + 1), 20, m);
      const upper = m + 2 * sd;
      const activeVol = Math.max(cumVol, prevDayVol * 0.9); // exact strategies.ts:396 proxy!
      const volOk = avgVol20 <= 0 || activeVol / avgVol20 >= 1.25;
      fired = hClose > upper && formingCloses[lastIdx - 1] <= upper && volOk;
    } else if (strategy === 'vwap_r7_reclaim_trail30_btc_up') {
      const prev19 = b.d1.slice(Math.max(0, entryIdx - 19), entryIdx);
      let pv = 0;
      let v = 0;
      for (const x of prev19) {
        pv += ((x.high + x.low + x.close) / 3) * x.volume;
        v += x.volume;
      }
      pv += ((hHigh + hLow + hClose) / 3) * cumVol;
      v += cumVol;
      const vw = v > 0 ? pv / v : hClose;
      const e50 = ema(formingCloses, 50);
      const volOk = avgVol20 <= 0 || cumVol / avgVol20 >= 1.25; // exact vwap-reclaim.ts (NO 0.9x fallback!)
      fired = hClose > vw && hClose > e50[lastIdx] && volOk;
    } else if (strategy === 'mr_r7_relbtc_z25_btc_up_low_cap') {
      const bp = btcPriceMap.get(entryTimeSec);
      if (bp && bp > 0) {
        const ratios: number[] = [];
        for (let k = entryIdx - 20; k < entryIdx; k++) {
          const bpk = btcPriceMap.get(b.d1[k].time);
          if (bpk && bpk > 0) ratios.push(b.d1[k].close / bpk);
        }
        ratios.push(hClose / bp);
        if (ratios.length >= 20) {
          const m = smaLast(ratios, 20);
          const sd = stdDevLast(ratios, 20, m);
          if (sd > 0 && (ratios[ratios.length - 1] - m) / sd <= -2.5) fired = true;
        }
      }
    }

    if (fired) {
      return {
        triggeredIntraday: true,
        firstTriggerHourIdx: hi,
        intradayPrice: hClose,
        driftPct: round(((hClose - dailyClose) / dailyClose) * 100, 3)
      };
    }
  }
  return { triggeredIntraday: false, firstTriggerHourIdx: null, intradayPrice: null, driftPct: null };
}

function summarize(res: ReturnType<typeof runParityPortfolioSim>) {
  const { trades, equityCurveSamples: _eq, ...rest } = res;
  const drifts = trades.map((t) => t.intradayDriftPct).filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  const sorted = [...drifts].sort((a, b) => a - b);
  return {
    trades: trades.length,
    ...rest,
    intradayDriftSummary: drifts.length
      ? {
          n: drifts.length,
          meanPct: round(drifts.reduce((s, x) => s + x, 0) / drifts.length, 3),
          medianPct: round(sorted[Math.floor(sorted.length / 2)], 3),
          pctBoughtHigherIntraday: round((drifts.filter((x) => x > 0).length / drifts.length) * 100, 1)
        }
      : null
  };
}

function gateVerdict(s: ReturnType<typeof summarize>): 'PASS' | 'FAIL' | 'INSUFFICIENT_DATA' {
  if (s.trades < 20) return 'INSUFFICIENT_DATA';
  const ok =
    s.expectancyPct > 0 &&
    s.profitFactor > 1 &&
    s.isTrades > 0 &&
    s.isExpPct > 0 &&
    s.oosTrades > 0 &&
    s.oosExpPct > 0 &&
    s.fresh2426Trades > 0 &&
    s.fresh2426ExpPct > 0;
  return ok ? 'PASS' : 'FAIL';
}

async function main(): Promise<void> {
  fs.mkdirSync(STAGE_F_DIR, { recursive: true });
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
  const bundleBySym = new Map<string, SimCoinBundle>();
  for (const p of survivors) {
    const d1 = candleMap.get(p.symbol) ?? [];
    if (d1.length === 0) continue;
    const barIdxByTime = new Map<number, number>();
    const regimeByIdx = new Array<Stage3Regime>(d1.length);
    for (let i = 0; i < d1.length; i++) {
      barIdxByTime.set(d1[i].time, i);
      regimeByIdx[i] = i < REGIME_THRESHOLDS.emaPeriod ? 'ranging' : classifyStage3Regime(d1.slice(Math.max(0, i - 260), i + 1)).regime;
    }
    const b: SimCoinBundle = {
      symbol: p.symbol,
      venue: p.canonicalVenue!,
      isDelisted: p.isDelistedOnCanonical,
      d1,
      barIdxByTime,
      regimeByIdx,
      tierByYm: pitMap.get(p.symbol) ?? new Map(),
      fundingDaily: fundingMap.get(p.symbol) ?? new Map()
    };
    bundles.push(b);
    bundleBySym.set(b.symbol, b);
  }
  const btcD1 = bundleBySym.get('BTCUSDT')!.d1;
  const btcPriceMap = new Map<number, number>();
  for (const c of btcD1) btcPriceMap.set(c.time, c.close);

  const cases: Array<{ id: string; label: string; strategies: SimStrategyId[]; lowCapS125MinK?: number }> = [
    { id: 's125_live_cells', label: '_125 live cells (maj:r K>=50, mid:r K>=55)', strategies: ['scan_squeeze_vol_1d_125'] },
    { id: 's125_low_cap_trending_k50', label: '_125 low_cap:trending (K>=50, 0.5x)', strategies: ['scan_squeeze_vol_1d_125_low_trending'], lowCapS125MinK: 50 },
    { id: 's125_low_cap_trending_k65', label: '_125 low_cap:trending (K>=65 Stage 3 tier bar, 0.5x)', strategies: ['scan_squeeze_vol_1d_125_low_trending'], lowCapS125MinK: 65 },
    { id: 'rs_live_tiers', label: 'RS rotation Top-2 (mid/low, major blocked pre-rank, no K gate)', strategies: ['rs_r9_fix6_top2'] },
    { id: 'vwap_live_cells', label: 'VWAP reclaim live cells (maj:r, mid:r, low:t, K>=50)', strategies: ['vwap_r7_reclaim_trail30_btc_up'] },
    { id: 'mr_low_cap_k50', label: 'Mean reversion rel-BTC z<=-2.5 low_cap only (BTC>EMA50, K>=50)', strategies: ['mr_r7_relbtc_z25_btc_up_low_cap'] },
    { id: 'combined_3_live', label: 'COMBINED 3 live (_125 + RS + VWAP, corr guard + K>=50/55)', strategies: ['scan_squeeze_vol_1d_125', 'rs_r9_fix6_top2', 'vwap_r7_reclaim_trail30_btc_up'] }
  ];

  // Pass 1: discover ALL unique candidate (symbol, entryTimeSec) across all cases
  const needed = new Map<string, CandidateMeta>();
  for (const c of cases) {
    if (c.strategies.every((s) => s === 'rs_r9_fix6_top2')) continue;
    runParityPortfolioSim({
      bundles,
      btcD1,
      strategies: c.strategies,
      enforceKillSwitch: false,
      useCorrelationGuard: true,
      enforceKrutons: false,
      onCandidateSeen: (strategy, bundle, entryTimeSec, entryIdx) => {
        const key = `${bundle.symbol}:${entryTimeSec}`;
        if (!needed.has(key)) {
          needed.set(key, { key, symbol: bundle.symbol, venue: bundle.venue, entryTimeSec, entryIdx, strategy });
        }
      }
    });
  }
  console.log(`[stage-f] Pass 1 unique candidate (symbol, entryDay) to score via 1h REST: ${needed.size}`);

  // Load persistent disk cache (only keep valid non-null entries)
  const cache = new Map<string, CachedH1Entry>();
  await readNdjsonGz<CachedH1Entry>(CACHE_FILE, (rec) => {
    if (rec.krutonsTotal !== null) cache.set(rec.key, rec);
  });
  const spotNeeded = Array.from(needed.values()).filter((m) => m.venue === 'spot');
  const perpSkipped451 = Array.from(needed.values()).filter((m) => m.venue === 'perp').length;
  const toFetch = spotNeeded.filter((m) => !cache.has(m.key));
  console.log(`[stage-f] Needed total=${needed.size} | spot=${spotNeeded.length} | perpSkipped(fapi451)=${perpSkipped451} | cacheHits=${cache.size} | toFetch=${toFetch.length}`);

  if (toFetch.length > 0) {
    let done = 0;
    let ok = 0;
    let miss = 0;
    const concurrency = 12;
    let cursor = 0;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (true) {
          const i = cursor++;
          if (i >= toFetch.length) return;
          const m = toFetch[i];
          const b = bundleBySym.get(m.symbol)!;
          const h1 = await fetchH1Window(m.venue, m.symbol, (m.entryTimeSec + 86_399) * 1000);
          let kTotal: number | null = null;
          if (h1.length >= 40) {
            const cur = b.d1[m.entryIdx];
            const prev = m.entryIdx >= 1 ? b.d1[m.entryIdx - 1] : null;
            const qv = cur?.quoteVolume ?? h1.slice(-24).reduce((s, x) => s + (x.quoteVolume ?? x.volume * x.close), 0);
            const chg = cur && prev && prev.close > 0 ? ((cur.close - prev.close) / prev.close) * 100 : 0;
            const ind = computeIndicators(h1, { quoteVolume24h: qv, priceChange24h: chg, spreadBps: 8 });
            if (ind) {
              kTotal = scoreKrutons(ind, DEFAULT_KRUTONS_WEIGHTS, 'momentum_breakout').total;
              ok++;
            } else miss++;
          } else miss++;

          const dayEnd = m.entryTimeSec + 86_400;
          const entryDayH1: Array<[number, number, number, number, number, number]> = h1
            .filter((x) => x.time >= m.entryTimeSec && x.time < dayEnd)
            .map((x) => [x.time, x.open, x.high, x.low, x.close, x.volume]);
          if (kTotal !== null) {
            cache.set(m.key, { key: m.key, krutonsTotal: kTotal, entryDayH1 });
          }

          done++;
          if (done % 500 === 0 || done === toFetch.length) {
            console.log(`[stage-f]   Spot 1h progress: ${done}/${toFetch.length} (ok=${ok}, miss=${miss})`);
          }
          await sleep(25);
        }
      })
    );

    // Save full cache atomically
    const tmp = `${CACHE_FILE}.tmp`;
    const out = fs.createWriteStream(tmp);
    const gz = zlib.createGzip({ level: 6 });
    gz.pipe(out);
    for (const rec of cache.values()) {
      await writeGzipLine(gz, rec);
    }
    await closeGzip(gz, out);
    fs.renameSync(tmp, CACHE_FILE);
    console.log(`[stage-f] Saved ${cache.size} valid spot 1h entries to ${CACHE_FILE}`);
  }

  // Build fast lookup closures
  const krutonsLookup = (symbol: string, entryTimeSec: number): number | null => {
    return cache.get(`${symbol}:${entryTimeSec}`)?.krutonsTotal ?? null;
  };
  const triggerCache = new Map<string, IntradayTriggerInfo>();
  const intradayPriceLookup = (strategy: SimStrategyId, symbol: string, entryTimeSec: number): IntradayTriggerInfo | null => {
    const tk = `${strategy}:${symbol}:${entryTimeSec}`;
    const hit = triggerCache.get(tk);
    if (hit) return hit;
    const rec = cache.get(`${symbol}:${entryTimeSec}`);
    const b = bundleBySym.get(symbol);
    const idx = b?.barIdxByTime.get(entryTimeSec);
    if (!rec || !b || idx === undefined) return null;
    const info = computeIntradayTrigger(strategy, b, btcPriceMap, idx, entryTimeSec, rec.entryDayH1);
    triggerCache.set(tk, info);
    return info;
  };

  // Pass 3: full Stage F runs:
  //   (A) ALL 611 coins: correlation guard ON, K>=0 (cleanly isolates 30d corr guard effect across all 611 coins!)
  //   (B) SPOT 410 coins: correlation guard ON + 100% real 1h Krutons K>=50/55 + 1h intraday trigger timing!
  const spotBundles = bundles.filter((b) => b.venue === 'spot');
  const results: Record<string, any> = {};
  for (const c of cases) {
    const all611CorrK0KillOff = summarize(
      runParityPortfolioSim({
        bundles, btcD1, strategies: c.strategies,
        useCorrelationGuard: true, enforceKrutons: false, enforceKillSwitch: false,
        lowCapS125MinK: c.lowCapS125MinK
      })
    );
    const all611CorrK0KillOn = summarize(
      runParityPortfolioSim({
        bundles, btcD1, strategies: c.strategies,
        useCorrelationGuard: true, enforceKrutons: false, enforceKillSwitch: true,
        lowCapS125MinK: c.lowCapS125MinK
      })
    );

    const spotCommon = {
      bundles: spotBundles,
      btcD1,
      strategies: c.strategies,
      useCorrelationGuard: true,
      enforceKrutons: true,
      lowCapS125MinK: c.lowCapS125MinK,
      krutonsLookup,
      intradayPriceLookup
    };
    const killOnClose = summarize(runParityPortfolioSim({ ...spotCommon, enforceKillSwitch: true, useIntradayFillPrice: false }));
    const killOffClose = summarize(runParityPortfolioSim({ ...spotCommon, enforceKillSwitch: false, useIntradayFillPrice: false }));
    const killOffIntraday1h = summarize(runParityPortfolioSim({ ...spotCommon, enforceKillSwitch: false, useIntradayFillPrice: true }));
    const killOffNoCorr = summarize(
      runParityPortfolioSim({ ...spotCommon, useCorrelationGuard: false, enforceKillSwitch: false, useIntradayFillPrice: false })
    );

    results[c.id] = {
      label: c.label,
      verdictAll611CorrK0: gateVerdict(all611CorrK0KillOff),
      verdictSpot410FullClose: gateVerdict(killOffClose),
      verdictSpot410FullIntra1h: gateVerdict(killOffIntraday1h),
      all611_corr_k0_killOn: all611CorrK0KillOn,
      all611_corr_k0_killOff: all611CorrK0KillOff,
      spot410_full_killOn_close: killOnClose,
      spot410_full_killOff_close: killOffClose,
      spot410_full_killOff_intra1h: killOffIntraday1h,
      spot410_noCorr_k_killOff: killOffNoCorr
    };

    console.log(`\n=== [${c.id}] ${c.label} ===`);
    console.log(
      `  611 CORR K>=0 ON  | ${all611CorrK0KillOn.trades}t | eq $${all611CorrK0KillOn.finalEquity} | exp ${all611CorrK0KillOn.expectancyPct}% | PF ${all611CorrK0KillOn.profitFactor} | MTM-DD ${all611CorrK0KillOn.maxMarkToMarketDdPct}% | kill=${all611CorrK0KillOn.killSwitchTriggered}${all611CorrK0KillOn.killSwitchDate ? ` (${all611CorrK0KillOn.killSwitchDate})` : ''} | skipCorr=${all611CorrK0KillOn.skippedByCorrelation} skipClus=${all611CorrK0KillOn.skippedByClusterCap}`
    );
    console.log(
      `  611 CORR K>=0 OFF | ${all611CorrK0KillOff.trades}t | eq $${all611CorrK0KillOff.finalEquity} (${all611CorrK0KillOff.totalReturnPct >= 0 ? '+' : ''}${all611CorrK0KillOff.totalReturnPct}%) | exp ${all611CorrK0KillOff.expectancyPct}% | PF ${all611CorrK0KillOff.profitFactor} | MTM-DD ${all611CorrK0KillOff.maxMarkToMarketDdPct}% | IS ${all611CorrK0KillOff.isExpPct}% / OOS ${all611CorrK0KillOff.oosExpPct}% / F24-26 ${all611CorrK0KillOff.fresh2426ExpPct}% | skipCorr=${all611CorrK0KillOff.skippedByCorrelation} skipClus=${all611CorrK0KillOff.skippedByClusterCap} | ${gateVerdict(all611CorrK0KillOff)}`
    );
    console.log(
      `  410 FULL KILL=ON  | ${killOnClose.trades}t | eq $${killOnClose.finalEquity} | exp ${killOnClose.expectancyPct}% | PF ${killOnClose.profitFactor} | MTM-DD ${killOnClose.maxMarkToMarketDdPct}% | kill=${killOnClose.killSwitchTriggered}${killOnClose.killSwitchDate ? ` (${killOnClose.killSwitchDate})` : ''} | skipK=${killOnClose.skippedByKrutons} missK=${killOnClose.missingKrutons} skipCorr=${killOnClose.skippedByCorrelation} skipClus=${killOnClose.skippedByClusterCap}`
    );
    console.log(
      `  410 FULL CLOSE    | ${killOffClose.trades}t | eq $${killOffClose.finalEquity} (${killOffClose.totalReturnPct >= 0 ? '+' : ''}${killOffClose.totalReturnPct}%) | exp ${killOffClose.expectancyPct}% | PF ${killOffClose.profitFactor} | MTM-DD ${killOffClose.maxMarkToMarketDdPct}% | IS ${killOffClose.isExpPct}% / OOS ${killOffClose.oosExpPct}% / F24-26 ${killOffClose.fresh2426ExpPct}% | skipK=${killOffClose.skippedByKrutons} missK=${killOffClose.missingKrutons} skipCorr=${killOffClose.skippedByCorrelation} skipClus=${killOffClose.skippedByClusterCap} | ${gateVerdict(killOffClose)}`
    );
    console.log(
      `  410 FULL INTRA1H  | ${killOffIntraday1h.trades}t | eq $${killOffIntraday1h.finalEquity} (${killOffIntraday1h.totalReturnPct >= 0 ? '+' : ''}${killOffIntraday1h.totalReturnPct}%) | exp ${killOffIntraday1h.expectancyPct}% | PF ${killOffIntraday1h.profitFactor} | MTM-DD ${killOffIntraday1h.maxMarkToMarketDdPct}% | IS ${killOffIntraday1h.isExpPct}% / OOS ${killOffIntraday1h.oosExpPct}% / F24-26 ${killOffIntraday1h.fresh2426ExpPct}% | drift=${JSON.stringify(killOffIntraday1h.intradayDriftSummary)} | ${gateVerdict(killOffIntraday1h)}`
    );
    console.log(
      `  410 NO-CORR DIAG  | ${killOffNoCorr.trades}t | eq $${killOffNoCorr.finalEquity} | exp ${killOffNoCorr.expectancyPct}% | PF ${killOffNoCorr.profitFactor} | MTM-DD ${killOffNoCorr.maxMarkToMarketDdPct}%`
    );
  }

  const elapsedSec = round((Date.now() - t0) / 1000, 1);
  fs.writeFileSync(
    OUT_JSON,
    JSON.stringify(
      {
        stage: 'Stage F — Full Parity Measurement (Corr Guard + 1h Krutons + 1h Intraday Trigger)',
        runAt: new Date().toISOString(),
        elapsedSeconds: elapsedSec,
        researchOnly: true,
        gapStatus: {
          gap1_intradayTiming: 'PARTIALLY_CLOSED: Simulated down to real entry-day 1h hourly bars for Spot 410 pairs via data-api.binance.vision (exact same 260-bar REST response). Perp 1h (fapi.binance.com) returned HTTP 451 (restricted location) and sub-hour 1m/2.5s tick replay back to 2018 (~960M 1m bars) is NOT feasible on free public REST.',
          gap2_correlationGuard30d: 'CLOSED (all 611 coins): Uses coordinateCandidates() from src/server/planner.ts verbatim (corr > 0.80 block, > 0.70 cluster cap 35%, same-coin dedup, EV ranking).',
          gap3_krutonsGating: `CLOSED for Spot 410 (${cache.size}/${spotNeeded.length} scored via data-api.binance.vision). Perp-primary 201 pairs (${perpSkipped451} candidate entries) could NOT be fetched because fapi.binance.com returned HTTP 451 from this host location — NEVER silently faked or zeroed.`
        },
        spotNeededCount: spotNeeded.length,
        perpSkippedFapi451Count: perpSkipped451,
        uniqueCandidatesCached: cache.size,
        results
      },
      null,
      2
    )
  );
  console.log(`\n[stage-f] Saved full results in ${elapsedSec}s to ${OUT_JSON}`);
}

main().catch((err) => {
  console.error('[stage-f] Fatal:', err);
  process.exit(1);
});
