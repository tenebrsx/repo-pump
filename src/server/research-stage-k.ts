import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import readline from 'readline';
import { promisify } from 'util';
import zlib from 'zlib';
import type { Candle } from '../shared/types';
import { DEFAULT_KRUTONS_WEIGHTS } from '../shared/types';
import { classifyStage3Regime, REGIME_THRESHOLDS, type CoinTier, type Stage3Regime } from './classification';
import { computeIndicators, round } from './indicators';
import { scoreKrutons } from './krutons';
import {
  runParityPortfolioSim,
  type PortfolioSimResult,
  type SimCoinBundle,
  type SimStrategyId
} from './portfolio-sim';

const execFileAsync = promisify(execFile);

// =====================================================================
// STAGE K — DOT'S BINANCE VISION ARCHIVE PERP K>=50 ISOLATION
// Measurement only — NO live changes, NO live perp trading enabled.
// Protocol:
//   1. Fetch archived 1h monthly ZIPs + .CHECKSUM from data.binance.vision
//      Verify SHA-256 checksums, timestamps (ms vs us), listing dates, gaps.
//   2. FIRST reproduce existing spot 1h K scores from archived spot ZIPs
//      against data/stage_f/h1_krutons_intraday_cache.ndjson.gz.
//   3. Apply consistent K>=50 (mid:ranging _125 K>=55, low_cap:t K>=50 1.0x)
//      across ALL 611 instruments; missing/insufficient = NO entry.
//   4. Keep Arm C (0.5% stressed risk + shared 2% budget), costs, limits,
//      and 15% kill switch ON (never reset).
//   5. Predeclared robustness check: re-run excluding IRYSUSDT entirely.
// =====================================================================

const STAGE_A_DIR = path.resolve(process.cwd(), 'data/stage_a');
const STAGE_B_DIR = path.resolve(process.cwd(), 'data/stage_b');
const STAGE_F_CACHE = path.resolve(process.cwd(), 'data/stage_f/h1_krutons_intraday_cache.ndjson.gz');
const OUT_DIR = path.resolve(process.cwd(), 'data/stage_k');
const PERP_CACHE_FILE = path.join(OUT_DIR, 'perp_h1_krutons_cache.ndjson.gz');
const OUT_JSON = path.join(OUT_DIR, 'stage_k_results.json');
const AUDIT_JSON = path.join(OUT_DIR, 'archive_audit.json');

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

function writeGzipLines(filePath: string, lines: unknown[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const tmp = `${filePath}.${process.pid}.tmp`;
    const out = fs.createWriteStream(tmp);
    const gz = zlib.createGzip({ level: 6 });
    out.once('finish', () => {
      fs.renameSync(tmp, filePath);
      resolve();
    });
    out.once('error', reject);
    gz.once('error', reject);
    gz.pipe(out);
    for (const obj of lines) gz.write(`${JSON.stringify(obj)}\n`);
    gz.end();
  });
}

function ymFromSec(tSec: number): string {
  return new Date(tSec * 1000).toISOString().slice(0, 7);
}

function prevYm(ym: string): string {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return d.toISOString().slice(0, 7);
}

function normalizeOpenTimeSec(rawTs: number): number {
  // Spot Vision archive switched from ms (13 digits) to microseconds (16 digits) in Jan 2025!
  if (rawTs > 1e14) return Math.floor(rawTs / 1_000_000);
  if (rawTs > 1e11) return Math.floor(rawTs / 1_000);
  return Math.floor(rawTs);
}

interface ArchiveMonthResult {
  key: string; // `${venue}:${symbol}:${ym}`
  venue: 'spot' | 'perp';
  symbol: string;
  ym: string;
  status: 'ok' | 'missing_404' | 'checksum_fail' | 'error';
  sha256Expected: string | null;
  sha256Actual: string | null;
  checksumVerified: boolean;
  candles: Candle[];
  gapHours: number;
  error?: string;
}

async function fetchVisionMonth(
  venue: 'spot' | 'perp',
  symbol: string,
  ym: string,
  tmpDir: string
): Promise<ArchiveMonthResult> {
  const key = `${venue}:${symbol}:${ym}`;
  const basePath =
    venue === 'spot'
      ? `https://data.binance.vision/data/spot/monthly/klines/${symbol}/1h/${symbol}-1h-${ym}.zip`
      : `https://data.binance.vision/data/futures/um/monthly/klines/${symbol}/1h/${symbol}-1h-${ym}.zip`;

  try {
    const zipRes = await fetch(basePath, { signal: AbortSignal.timeout(15_000) });
    if (zipRes.status === 404) {
      return {
        key, venue, symbol, ym, status: 'missing_404',
        sha256Expected: null, sha256Actual: null, checksumVerified: false, candles: [], gapHours: 0
      };
    }
    if (!zipRes.ok) {
      return {
        key, venue, symbol, ym, status: 'error',
        sha256Expected: null, sha256Actual: null, checksumVerified: false, candles: [], gapHours: 0,
        error: `HTTP ${zipRes.status}`
      };
    }
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    const shaActual = crypto.createHash('sha256').update(zipBuf).digest('hex');

    let shaExpected: string | null = null;
    let checksumVerified = false;
    try {
      const csRes = await fetch(`${basePath}.CHECKSUM`, { signal: AbortSignal.timeout(10_000) });
      if (csRes.ok) {
        const text = (await csRes.text()).trim();
        const firstToken = text.split(/\s+/)[0]?.toLowerCase() ?? '';
        if (/^[a-f0-9]{64}$/.test(firstToken)) {
          shaExpected = firstToken;
          checksumVerified = shaExpected === shaActual.toLowerCase();
          if (!checksumVerified) {
            return {
              key, venue, symbol, ym, status: 'checksum_fail',
              sha256Expected: shaExpected, sha256Actual: shaActual, checksumVerified: false, candles: [], gapHours: 0,
              error: 'SHA-256 mismatch'
            };
          }
        }
      }
    } catch {
      // Leave checksumVerified = false if .CHECKSUM temporarily failed
    }

    const zipPath = path.join(tmpDir, `${venue}_${symbol}_${ym}_${process.pid}_${Math.random().toString(36).slice(2, 7)}.zip`);
    fs.writeFileSync(zipPath, zipBuf);
    let csv = '';
    try {
      const { stdout } = await execFileAsync('unzip', ['-p', zipPath], { maxBuffer: 16 * 1024 * 1024 });
      csv = stdout;
    } finally {
      try { fs.unlinkSync(zipPath); } catch { /* ignore */ }
    }

    const candles: Candle[] = [];
    const lines = csv.split(/\r?\n/);
    for (const line of lines) {
      if (!line) continue;
      const parts = line.split(',');
      const rawOpen = Number(parts[0]);
      if (!Number.isFinite(rawOpen) || rawOpen <= 0) continue; // skips header row on futures CSV
      const time = normalizeOpenTimeSec(rawOpen);
      const open = Number(parts[1]);
      const high = Number(parts[2]);
      const low = Number(parts[3]);
      const close = Number(parts[4]);
      const volume = Number(parts[5]);
      const quoteVolume = Number(parts[7]);
      if (!Number.isFinite(close) || close <= 0) continue;
      candles.push({ time, open, high, low, close, volume, quoteVolume, closed: true });
    }
    candles.sort((a, b) => a.time - b.time);

    let gapHours = 0;
    for (let i = 1; i < candles.length; i++) {
      const dt = candles[i].time - candles[i - 1].time;
      if (dt > 3600) gapHours += Math.round(dt / 3600) - 1;
    }

    return {
      key, venue, symbol, ym, status: 'ok',
      sha256Expected: shaExpected, sha256Actual: shaActual, checksumVerified, candles, gapHours
    };
  } catch (err) {
    return {
      key, venue, symbol, ym, status: 'error',
      sha256Expected: null, sha256Actual: null, checksumVerified: false, candles: [], gapHours: 0,
      error: (err as Error).message
    };
  }
}

function scoreKFromArchiveH1(
  allH1: Candle[],
  b: SimCoinBundle,
  entryIdx: number,
  entryTimeSec: number
): { kTotal: number | null; barCount: number; lastBarDiffSec: number | null } {
  const endSec = entryTimeSec + 86_399;
  // Strictly causal: only completed 1h bars with openTime <= entryTimeSec + 86_399
  const slice: Candle[] = [];
  for (let i = 0; i < allH1.length; i++) {
    const c = allH1[i];
    if (c.time > endSec) break;
    slice.push(c);
  }
  const win = slice.slice(-260);
  if (win.length < 40) return { kTotal: null, barCount: win.length, lastBarDiffSec: null };
  const lastBarDiffSec = entryTimeSec + 23 * 3600 - win[win.length - 1].time;
  const cur = b.d1[entryIdx];
  const prev = entryIdx >= 1 ? b.d1[entryIdx - 1] : null;
  const qv = cur?.quoteVolume ?? win.slice(-24).reduce((s, x) => s + (x.quoteVolume ?? x.volume * x.close), 0);
  const chg = cur && prev && prev.close > 0 ? ((cur.close - prev.close) / prev.close) * 100 : 0;
  // IDENTICAL historical spread fallback (8 bps) and hint ('momentum_breakout') as Stage F spot cache!
  const ind = computeIndicators(win, { quoteVolume24h: qv, priceChange24h: chg, spreadBps: 8 });
  if (!ind) return { kTotal: null, barCount: win.length, lastBarDiffSec };
  const kTotal = scoreKrutons(ind, DEFAULT_KRUTONS_WEIGHTS, 'momentum_breakout').total;
  return { kTotal, barCount: win.length, lastBarDiffSec };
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

function top1Concentration(res: PortfolioSimResult) {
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
    res.profitFactor > 1 &&
    res.isTrades >= 5 &&
    res.isExpPct > 0 &&
    res.oosTrades >= 5 &&
    res.oosExpPct > 0 &&
    res.fresh2426Trades >= 5 &&
    res.fresh2426ExpPct > 0 &&
    wfPassed === 3;
  return ok ? 'PASS' : 'FAIL';
}

function summarize(label: string, res: PortfolioSimResult, universeCount: number) {
  const wf = walkForward3Folds(res);
  const conc = top1Concentration(res);
  const verdict = judgeHonestGate(res, wf.wfPassed, universeCount);
  const perpTrades = res.trades.filter((t) => t.venue === 'perp').length;
  const spotTrades = res.trades.filter((t) => t.venue === 'spot').length;
  return {
    label,
    universeCount,
    trades: res.trades.length,
    spotTrades,
    perpTrades,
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
    skippedByKrutons: res.skippedByKrutons,
    missingKrutons: res.missingKrutons,
    skippedByCorrelation: res.skippedByCorrelation,
    skippedBySlotCap: res.skippedBySlotCap,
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

async function runPool<T, R>(items: T[], concurrency: number, fn: (item: T, idx: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (true) {
        const i = cursor++;
        if (i >= items.length) return;
        out[i] = await fn(items[i], i);
      }
    })
  );
  return out;
}

async function main(): Promise<void> {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krutons-stagek-'));
  const t0 = Date.now();

  try {
    // --- Load canonical 611 dataset (exact Stage F schema) ---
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

    const pitBySym = new Map<string, Map<string, CoinTier>>();
    await readNdjsonGz<{ symbol: string; months: Array<{ ym: string; tier: CoinTier }> }>(
      path.join(STAGE_B_DIR, 'pit_tiers_monthly.ndjson.gz'),
      (r) => {
        const m = new Map<string, CoinTier>();
        for (const x of r.months) m.set(x.ym, x.tier);
        pitBySym.set(r.symbol, m);
      }
    );

    const fundingBySym = new Map<string, Map<string, number>>();
    await readNdjsonGz<{ symbol: string; daily: Record<string, { sumRate: number }> }>(
      path.join(STAGE_A_DIR, 'perp_only_funding_daily.ndjson.gz'),
      (r) => {
        const dm = new Map<string, number>();
        for (const [day, agg] of Object.entries(r.daily)) dm.set(day, agg.sumRate);
        fundingBySym.set(r.symbol, dm);
      }
    );

    const bundles611: SimCoinBundle[] = [];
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
      const b: SimCoinBundle = {
        symbol: p.symbol,
        venue: p.canonicalVenue!,
        isDelisted: p.isDelistedOnCanonical,
        d1,
        barIdxByTime,
        regimeByIdx,
        tierByYm: pitBySym.get(p.symbol) ?? new Map(),
        fundingDaily: fundingBySym.get(p.symbol) ?? new Map()
      };
      bundles611.push(b);
      bundleBySym.set(b.symbol, b);
    }
    const btcD1 = bundleBySym.get('BTCUSDT')!.d1;

    // Load frozen spot 1h K cache (Stage F)
    const spotKCache = new Map<string, number>();
    await readNdjsonGz<{ key: string; krutonsTotal: number | null }>(STAGE_F_CACHE, (r) => {
      if (typeof r.krutonsTotal === 'number' && Number.isFinite(r.krutonsTotal)) {
        spotKCache.set(r.key, r.krutonsTotal);
      }
    });

    // --- Pass 1: Discover ALL candidate (symbol, entryTimeSec) across all 3 pools ---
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

    const spotCands = new Map<string, { symbol: string; entryTimeSec: number; entryIdx: number }>();
    const perpCands = new Map<string, { symbol: string; entryTimeSec: number; entryIdx: number }>();

    for (const pool of pools) {
      runParityPortfolioSim({
        bundles: bundles611,
        btcD1,
        strategies: pool.strategies,
        useCorrelationGuard: true,
        enforceKillSwitch: false,
        enforceKrutons: false,
        lowCapS125MinK: 50,
        lowCapS125SizeMult: 1.0,
        sizingMode: 'stressed_0_5_budget_2',
        onCandidateSeen: (_s, b, entryTimeSec, entryIdx) => {
          const k = `${b.symbol}:${entryTimeSec}`;
          if (b.venue === 'spot') {
            if (!spotCands.has(k) && spotKCache.has(k)) spotCands.set(k, { symbol: b.symbol, entryTimeSec, entryIdx });
          } else {
            if (!perpCands.has(k)) perpCands.set(k, { symbol: b.symbol, entryTimeSec, entryIdx });
          }
        }
      });
    }
    console.log(`[stage-k] Candidates discovered: spot(cached)=${spotCands.size} | perp(to archive-score)=${perpCands.size}`);

    // --- Step 2: FIRST reproduce Spot K scores from archived Spot ZIPs (pre-2025 ms AND post-2025 us!) ---
    const spotAll = Array.from(spotCands.values());
    const pre2025Spot = spotAll.filter((c) => ymFromSec(c.entryTimeSec) < '2025-01').slice(0, 20);
    const post2025Spot = spotAll.filter((c) => ymFromSec(c.entryTimeSec) >= '2025-01').slice(0, 20);
    const reproSample = [...pre2025Spot, ...post2025Spot];
    const spotMonthsNeeded = new Map<string, { symbol: string; ym: string }>();
    for (const c of reproSample) {
      const ym = ymFromSec(c.entryTimeSec);
      const pym = prevYm(ym);
      spotMonthsNeeded.set(`${c.symbol}:${ym}`, { symbol: c.symbol, ym });
      spotMonthsNeeded.set(`${c.symbol}:${pym}`, { symbol: c.symbol, ym: pym });
    }
    const spotMonthTasks = Array.from(spotMonthsNeeded.values());
    console.log(`[stage-k] Step 2 Spot Reproduction: fetching ${spotMonthTasks.length} archived spot ZIPs for ${reproSample.length} candidates (${pre2025Spot.length} pre-2025 ms, ${post2025Spot.length} post-2025 us)...`);
    const spotMonthRes = await runPool(spotMonthTasks, 10, (item) => fetchVisionMonth('spot', item.symbol, item.ym, tmpDir));
    const spotH1BySym = new Map<string, Candle[]>();
    let spotCsOk = 0;
    let spotOk = 0;
    for (const r of spotMonthRes) {
      if (r.status === 'ok') {
        spotOk++;
        if (r.checksumVerified) spotCsOk++;
        const list = spotH1BySym.get(r.symbol) ?? [];
        list.push(...r.candles);
        spotH1BySym.set(r.symbol, list);
      }
    }
    for (const list of spotH1BySym.values()) list.sort((a, b) => a.time - b.time);

    let reproCompared = 0;
    let reproExact = 0;
    let reproMaxAbsDiff = 0;
    const reproMismatches: Array<{ key: string; frozenK: number; archiveK: number | null; diff: number | null; bars: number }> = [];
    for (const c of reproSample) {
      const key = `${c.symbol}:${c.entryTimeSec}`;
      const frozenK = spotKCache.get(key)!;
      const b = bundleBySym.get(c.symbol)!;
      const h1 = spotH1BySym.get(c.symbol) ?? [];
      const got = scoreKFromArchiveH1(h1, b, c.entryIdx, c.entryTimeSec);
      reproCompared++;
      if (got.kTotal !== null && Math.abs(got.kTotal - frozenK) <= 0.1) {
        reproExact++;
      } else {
        const diff = got.kTotal !== null ? round(got.kTotal - frozenK, 3) : null;
        reproMismatches.push({ key, frozenK, archiveK: got.kTotal, diff, bars: got.barCount });
      }
      if (got.kTotal !== null) {
        const ad = Math.abs(got.kTotal - frozenK);
        if (ad > reproMaxAbsDiff) reproMaxAbsDiff = round(ad, 3);
      }
    }
    const spotRepro = {
      sampleSize: reproCompared,
      pre2025MsCount: pre2025Spot.length,
      post2025UsCount: post2025Spot.length,
      zipsFetchedOk: spotOk,
      zipsChecksumVerified: spotCsOk,
      exactMatchesWithin01: reproExact,
      matchRatePct: reproCompared > 0 ? round((reproExact / reproCompared) * 100, 1) : 0,
      maxAbsDiff: reproMaxAbsDiff,
      mismatches: reproMismatches.slice(0, 10)
    };
    console.log(`[stage-k] Spot Reproduction result: ${reproExact}/${reproCompared} matched within ±0.1 (${spotRepro.matchRatePct}%), maxAbsDiff=${reproMaxAbsDiff}, csVerified=${spotCsOk}/${spotOk}`);
    if (reproMismatches.length > 0) {
      console.log(`[stage-k] Spot reproduction mismatches:`, JSON.stringify(reproMismatches.slice(0, 5)));
    }
    if (reproCompared > 0 && spotRepro.matchRatePct < 90) {
      throw new Error(`Spot reproduction FAILED (${spotRepro.matchRatePct}% match) — aborting perp step until discrepancy resolved!`);
    }

    // --- Step 3: Fetch ALL needed Perp 1h monthly ZIPs + .CHECKSUM from data.binance.vision ---
    const perpMonthsNeeded = new Map<string, { symbol: string; ym: string }>();
    for (const c of perpCands.values()) {
      const ym = ymFromSec(c.entryTimeSec);
      perpMonthsNeeded.set(`${c.symbol}:${ym}`, { symbol: c.symbol, ym });
      // Include prior month when day-of-month <= 12 so we always have >= 260 causal 1h bars
      const dom = new Date(c.entryTimeSec * 1000).getUTCDate();
      if (dom <= 12) {
        const pym = prevYm(ym);
        perpMonthsNeeded.set(`${c.symbol}:${pym}`, { symbol: c.symbol, ym: pym });
      }
    }
    const perpMonthTasks = Array.from(perpMonthsNeeded.values());
    console.log(`[stage-k] Step 3 Perp Archive: fetching ${perpMonthTasks.length} futures/um 1h monthly ZIPs + SHA-256 checksums...`);
    let fetchedDone = 0;
    const perpMonthResults = await runPool(perpMonthTasks, 12, async (item) => {
      const r = await fetchVisionMonth('perp', item.symbol, item.ym, tmpDir);
      fetchedDone++;
      if (fetchedDone % 150 === 0 || fetchedDone === perpMonthTasks.length) {
        console.log(`[stage-k]   Perp archive progress: ${fetchedDone}/${perpMonthTasks.length}`);
      }
      return r;
    });

    const perpH1BySym = new Map<string, Candle[]>();
    let perpOk = 0;
    let perpCsOk = 0;
    let perp404 = 0;
    let perpCsFail = 0;
    let perpErr = 0;
    let totalGapHours = 0;
    const missingZips: string[] = [];
    const checksumFails: string[] = [];

    for (const r of perpMonthResults) {
      if (r.status === 'ok') {
        perpOk++;
        if (r.checksumVerified) perpCsOk++;
        totalGapHours += r.gapHours;
        const list = perpH1BySym.get(r.symbol) ?? [];
        list.push(...r.candles);
        perpH1BySym.set(r.symbol, list);
      } else if (r.status === 'missing_404') {
        perp404++;
        missingZips.push(`${r.symbol}:${r.ym}`);
      } else if (r.status === 'checksum_fail') {
        perpCsFail++;
        checksumFails.push(`${r.symbol}:${r.ym}`);
      } else {
        perpErr++;
        missingZips.push(`${r.symbol}:${r.ym} (${r.error})`);
      }
    }
    for (const list of perpH1BySym.values()) {
      list.sort((a, b) => a.time - b.time);
    }

    // Score every perp candidate strictly causally (missing/insufficient = null -> NO ENTRY!)
    const perpKCache = new Map<string, number>();
    const perpCacheRows: Array<{ key: string; krutonsTotal: number | null; barCount: number; lastBarDiffSec: number | null }> = [];
    let perpScored = 0;
    let perpUnscored = 0;
    for (const c of perpCands.values()) {
      const key = `${c.symbol}:${c.entryTimeSec}`;
      const b = bundleBySym.get(c.symbol)!;
      const h1 = perpH1BySym.get(c.symbol) ?? [];
      const got = scoreKFromArchiveH1(h1, b, c.entryIdx, c.entryTimeSec);
      perpCacheRows.push({ key, krutonsTotal: got.kTotal, barCount: got.barCount, lastBarDiffSec: got.lastBarDiffSec });
      if (got.kTotal !== null) {
        perpKCache.set(key, got.kTotal);
        perpScored++;
      } else {
        perpUnscored++;
      }
    }
    await writeGzipLines(PERP_CACHE_FILE, perpCacheRows);

    const audit = {
      generatedAt: new Date().toISOString(),
      spotReproduction: spotRepro,
      perpArchive: {
        uniqueSymbols: new Set(Array.from(perpCands.values()).map((x) => x.symbol)).size,
        totalCandidates: perpCands.size,
        scoredCandidates: perpScored,
        unscoredCandidates: perpUnscored,
        zipsRequested: perpMonthTasks.length,
        zipsOk: perpOk,
        zipsChecksumVerified: perpCsOk,
        zipsMissing404: perp404,
        zipsChecksumFailed: perpCsFail,
        zipsError: perpErr,
        totalGapHoursInsideZips: totalGapHours,
        missingZipsSample: missingZips.slice(0, 30),
        checksumFails
      }
    };
    fs.writeFileSync(AUDIT_JSON, JSON.stringify(audit, null, 2));
    console.log(`[stage-k] Perp archive audit: zipsOk=${perpOk}/${perpMonthTasks.length}, sha256Verified=${perpCsOk}, 404=${perp404}, csFail=${perpCsFail}, scored=${perpScored}/${perpCands.size}`);

    // Combined K lookup (frozen Spot 410 cache + Vision archive Perp 201 cache; missing = null -> NO ENTRY!)
    const combinedKLookup = (sym: string, tSec: number): number | null => {
      const k = `${sym}:${tSec}`;
      if (spotKCache.has(k)) return spotKCache.get(k)!;
      if (perpKCache.has(k)) return perpKCache.get(k)!;
      return null;
    };

    // --- Step 4 & 5: Run 611 Consistent K>=50 Arm C + Predeclared Ex-IRYSUSDT Robustness ---
    const bundlesExIrys = bundles611.filter((b) => b.symbol !== 'IRYSUSDT');
    const results611K50KillOn: Record<string, ReturnType<typeof summarize>> = {};
    const results611K50KillOffContext: Record<string, ReturnType<typeof summarize>> = {};
    const resultsExIrysK50KillOn: Record<string, ReturnType<typeof summarize>> = {};
    const resultsExIrysK50KillOffContext: Record<string, ReturnType<typeof summarize>> = {};

    for (const pool of pools) {
      const rOn = runParityPortfolioSim({
        bundles: bundles611,
        btcD1,
        strategies: pool.strategies,
        useCorrelationGuard: true,
        enforceKillSwitch: true,
        enforceKrutons: true,
        krutonsLookup: combinedKLookup,
        lowCapS125MinK: 50,
        lowCapS125SizeMult: 1.0,
        sizingMode: 'stressed_0_5_budget_2',
        stressedRiskPerPosPct: 0.5,
        stressedPortfolioBudgetPct: 2.0,
        stressedAtrMult: 0.5
      });
      results611K50KillOn[pool.id] = summarize(`${pool.label} | Arm C [611 consistent K>=50, KILL=ON]`, rOn, bundles611.length);

      const rOff = runParityPortfolioSim({
        bundles: bundles611,
        btcD1,
        strategies: pool.strategies,
        useCorrelationGuard: true,
        enforceKillSwitch: false,
        enforceKrutons: true,
        krutonsLookup: combinedKLookup,
        lowCapS125MinK: 50,
        lowCapS125SizeMult: 1.0,
        sizingMode: 'stressed_0_5_budget_2',
        stressedRiskPerPosPct: 0.5,
        stressedPortfolioBudgetPct: 2.0,
        stressedAtrMult: 0.5
      });
      results611K50KillOffContext[pool.id] = summarize(`${pool.label} | Arm C [611 consistent K>=50, KILL=OFF ctx]`, rOff, bundles611.length);

      // Predeclared robustness check: exclude IRYSUSDT entirely!
      const rxOn = runParityPortfolioSim({
        bundles: bundlesExIrys,
        btcD1,
        strategies: pool.strategies,
        useCorrelationGuard: true,
        enforceKillSwitch: true,
        enforceKrutons: true,
        krutonsLookup: combinedKLookup,
        lowCapS125MinK: 50,
        lowCapS125SizeMult: 1.0,
        sizingMode: 'stressed_0_5_budget_2',
        stressedRiskPerPosPct: 0.5,
        stressedPortfolioBudgetPct: 2.0,
        stressedAtrMult: 0.5
      });
      resultsExIrysK50KillOn[pool.id] = summarize(`${pool.label} | Arm C [610 ex-IRYSUSDT, consistent K>=50, KILL=ON]`, rxOn, bundlesExIrys.length);

      const rxOff = runParityPortfolioSim({
        bundles: bundlesExIrys,
        btcD1,
        strategies: pool.strategies,
        useCorrelationGuard: true,
        enforceKillSwitch: false,
        enforceKrutons: true,
        krutonsLookup: combinedKLookup,
        lowCapS125MinK: 50,
        lowCapS125SizeMult: 1.0,
        sizingMode: 'stressed_0_5_budget_2',
        stressedRiskPerPosPct: 0.5,
        stressedPortfolioBudgetPct: 2.0,
        stressedAtrMult: 0.5
      });
      resultsExIrysK50KillOffContext[pool.id] = summarize(`${pool.label} | Arm C [610 ex-IRYSUSDT, consistent K>=50, KILL=OFF ctx]`, rxOff, bundlesExIrys.length);

      const a = results611K50KillOn[pool.id];
      const b = resultsExIrysK50KillOn[pool.id];
      console.log(
        `[611 K>=50 ON]  ${pool.id.padEnd(8)}: ${a.trades}t (spot ${a.spotTrades}/perp ${a.perpTrades}) ret=${a.totalReturnPct}% DD=${a.maxMtmDdPct}% kill=${a.killSwitchTriggered}${a.killSwitchDate ? `(${a.killSwitchDate})` : ''} exp=${a.expectancyPct}% PF=${a.profitFactor} OOS=${a.oosExpPct}% F24-26=${a.fresh2426ExpPct}% WF=${a.wfPassed}/3 exTop1=$${a.exTop1NetUsd}(${a.top1Symbol}) ${a.verdict}`
      );
      console.log(
        `[ex-IRYS K50 ON] ${pool.id.padEnd(8)}: ${b.trades}t (spot ${b.spotTrades}/perp ${b.perpTrades}) ret=${b.totalReturnPct}% DD=${b.maxMtmDdPct}% kill=${b.killSwitchTriggered}${b.killSwitchDate ? `(${b.killSwitchDate})` : ''} exp=${b.expectancyPct}% PF=${b.profitFactor} OOS=${b.oosExpPct}% F24-26=${b.fresh2426ExpPct}% WF=${b.wfPassed}/3 exTop1=$${b.exTop1NetUsd}(${b.top1Symbol}) ${b.verdict}`
      );
    }

    // Check specifically what happened to IRYSUSDT entries in 611 K>=50
    const irysEntries = Array.from(perpCands.values())
      .filter((c) => c.symbol === 'IRYSUSDT')
      .map((c) => ({
        date: new Date(c.entryTimeSec * 1000).toISOString().slice(0, 10),
        krutons: perpKCache.get(`${c.symbol}:${c.entryTimeSec}`) ?? null
      }));

    const payload = {
      stage: "Stage K — Dot's Binance Vision Archive Perp K>=50 Isolation",
      runAt: new Date().toISOString(),
      elapsedSeconds: round((Date.now() - t0) / 1000, 1),
      researchOnly: true,
      limitations:
        'Historical candles cannot reproduce live order-book spread/depth; Krutons liquidity input uses the identical historical fallback (spreadBps=8) as the validated Stage F spot run. Not full live parity. Missing or insufficient 1h archive data results in NO entry (never auto-pass). Live fapi HTTP 451 restriction remains unchanged — do NOT enable perp trading live.',
      irysCandidateKScores: irysEntries,
      audit,
      results611K50KillOn,
      results611K50KillOffContext,
      resultsExIrysK50KillOn,
      resultsExIrysK50KillOffContext
    };
    fs.writeFileSync(OUT_JSON, JSON.stringify(payload, null, 2));
    console.log(`[stage-k] Saved -> ${OUT_JSON} (${payload.elapsedSeconds}s)`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[stage-k] Fatal:', err);
  process.exit(1);
});
