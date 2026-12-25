import fs from 'fs';
import path from 'path';
import readline from 'readline';
import zlib from 'zlib';
import type { Candle } from '../shared/types';
import {
  ALL_CELL_KEYS,
  classifyStage3Regime,
  computeAtrPct1d,
  makeCellKey,
  REGIME_THRESHOLDS,
  TIER_THRESHOLDS,
  type CellKey,
  type CoinTier,
  type Stage3Regime
} from './classification';
import { round } from './indicators';

// =====================================================================
// STAGE B — POINT-IN-TIME MONTHLY TIER CLASSIFICATION (611 COINS)
//           + STAGE A PERP-ONLY FUNDING TOP-UP
// Spec frozen in STAGE_B_SPEC.md BEFORE running this script.
// Research only: NO backtests (Stage C), NO live changes.
// =====================================================================

const STAGE_B_FROZEN_AT = '2026-12-23T14:44:00-04:00';
const START_2018_MS = Date.parse('2018-01-01T00:00:00Z');
const MIN_TRAILING_BARS = 30;
const TRAILING_WINDOW_BARS = 90;
const ROUND_VALIDITY_FLOOR = 80;

// Frozen from STAGE3_SPEC.md §2 (spreadBps omitted historically — not in daily klines)
const MAJOR_MIN_QV = TIER_THRESHOLDS.major.minQuoteVol24h; // 50_000_000
const MAJOR_MAX_ATR_PCT = TIER_THRESHOLDS.major.maxAtrPct1d; // 6.0
const MID_MIN_QV = TIER_THRESHOLDS.mid.minQuoteVol24h; // 5_000_000
const MID_MAX_ATR_PCT = TIER_THRESHOLDS.mid.maxAtrPct1d; // 12.0

// Funding rate limiter: Binance fapi /fundingRate is 500 req / 5 min per IP
const FUNDING_WINDOW_MS = 5 * 60 * 1000;
const FUNDING_WINDOW_CAP = 380; // conservative headroom below 500/5min for zero 429s
const FUNDING_MIN_SPACING_MS = 500;

const STAGE_A_DIR = path.resolve(process.cwd(), 'data/stage_a');
const SPOT_GZ = path.join(STAGE_A_DIR, 'spot_d1.ndjson.gz');
const PERP_GZ = path.join(STAGE_A_DIR, 'perp_d1.ndjson.gz');
const FUNDING_GZ = path.join(STAGE_A_DIR, 'perp_only_funding_daily.ndjson.gz');
const MANIFEST_JSON = path.join(STAGE_A_DIR, 'manifest.json');

const STAGE_B_DIR = path.resolve(process.cwd(), 'data/stage_b');
const PIT_TIERS_GZ = path.join(STAGE_B_DIR, 'pit_tiers_monthly.ndjson.gz');
const REPORT_JSON = path.join(STAGE_B_DIR, 'classification_report.json');
const STAGE3_JSON = path.resolve(process.cwd(), 'data/stage3_cell_results.json');

type BarTuple = [number, number, number, number, number, number, number];

interface DailyFundingAgg {
  sumRate: number;
  count: number;
  minRate: number;
  maxRate: number;
}

interface FundingFileRecord {
  symbol: string;
  status: string;
  coverage: 'complete' | 'partial' | 'missing';
  days: number;
  rows: number;
  daily: Record<string, DailyFundingAgg>;
}

interface ManifestPair {
  symbol: string;
  baseAsset: string;
  hasSpot: boolean;
  hasPerp: boolean;
  venueCategory: 'both' | 'spot_only' | 'perp_only';
  canonicalVenue: 'spot' | 'perp' | null;
  spotStatus: string | null;
  perpStatus: string | null;
  listingDate: string | null;
  listingYear: number | null;
  perpFirstDate: string | null;
  perpBars: number;
  canonicalBars: number;
  canonicalMedianQuoteVolUsd: number;
  passedFilter: boolean;
  isDelistedOnCanonical: boolean;
  fundingCoverage: 'not_applicable_spot' | 'complete' | 'partial' | 'missing' | 'not_fetched';
  fundingDays: number;
  fundingRows: number;
  fundingError: string | null;
}

interface PitMonthEntry {
  ym: string;
  tier: CoinTier;
  warmup: boolean;
  windowBars: number;
  medianQv90d: number;
  atrPct14d: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function classifyPitTier(params: {
  trailingBars: Candle[];
}): { tier: CoinTier; warmup: boolean; windowBars: number; medianQv90d: number; atrPct14d: number } {
  const { trailingBars } = params;
  const window = trailingBars.slice(-TRAILING_WINDOW_BARS);
  const qvs = window.map((c) => c.quoteVolume ?? 0).filter((x) => Number.isFinite(x) && x >= 0);
  const medQv = round(median(qvs), 2);
  const atrPct = round(computeAtrPct1d(window, 14), 2);

  if (trailingBars.length < MIN_TRAILING_BARS) {
    return { tier: 'low_cap', warmup: true, windowBars: trailingBars.length, medianQv90d: medQv, atrPct14d: atrPct };
  }
  if (atrPct > 0 && medQv >= MAJOR_MIN_QV && atrPct <= MAJOR_MAX_ATR_PCT) {
    return { tier: 'major', warmup: false, windowBars: window.length, medianQv90d: medQv, atrPct14d: atrPct };
  }
  if (atrPct > 0 && medQv >= MID_MIN_QV && atrPct <= MID_MAX_ATR_PCT) {
    return { tier: 'mid', warmup: false, windowBars: window.length, medianQv90d: medQv, atrPct14d: atrPct };
  }
  return { tier: 'low_cap', warmup: false, windowBars: window.length, medianQv90d: medQv, atrPct14d: atrPct };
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

// =====================================================================
// PART 1: FUNDING TOP-UP (100 missing + 1 partial RIFUSDT)
// =====================================================================
async function runFundingTopUp(manifest: any): Promise<any> {
  const t0 = Date.now();
  const targets = (manifest.pairs as ManifestPair[]).filter(
    (p) => p.passedFilter && p.canonicalVenue === 'perp' && (p.fundingCoverage === 'missing' || p.fundingCoverage === 'partial')
  );
  targets.sort((a, b) => b.canonicalMedianQuoteVolUsd - a.canonicalMedianQuoteVolUsd);
  console.log(`[stage-b][funding] Top-up targets: ${targets.length} (missing=${targets.filter((t) => t.fundingCoverage === 'missing').length}, partial=${targets.filter((t) => t.fundingCoverage === 'partial').length})`);

  // Load existing records (keep complete ones untouched; replace partial RIFUSDT cleanly from start)
  const existingMap = new Map<string, FundingFileRecord>();
  await readNdjsonGz<FundingFileRecord>(FUNDING_GZ, (rec) => {
    existingMap.set(rec.symbol, rec);
  });
  console.log(`[stage-b][funding] Loaded ${existingMap.size} existing funding records from perp_only_funding_daily.ndjson.gz`);

  const reqTimestamps: number[] = [];
  let lastReqAt = 0;
  let totalReqs = 0;
  let http429Count = 0;
  let http418Count = 0;
  const stillFailed: Array<{ symbol: string; status: string | null; error: string; days: number }> = [];

  async function paceRequest(): Promise<void> {
    while (true) {
      const now = Date.now();
      while (reqTimestamps.length > 0 && now - reqTimestamps[0] >= FUNDING_WINDOW_MS) {
        reqTimestamps.shift();
      }
      if (reqTimestamps.length >= FUNDING_WINDOW_CAP) {
        const waitMs = FUNDING_WINDOW_MS - (now - reqTimestamps[0]) + 1000;
        console.log(`[stage-b][funding] Sliding-window cap (${FUNDING_WINDOW_CAP}/5m) reached; waiting ${Math.ceil(waitMs / 1000)}s for zero 429s...`);
        await sleep(waitMs);
        continue;
      }
      const gap = now - lastReqAt;
      if (gap < FUNDING_MIN_SPACING_MS) {
        await sleep(FUNDING_MIN_SPACING_MS - gap);
        continue;
      }
      reqTimestamps.push(Date.now());
      lastReqAt = Date.now();
      totalReqs++;
      return;
    }
  }

  async function fetchFullFunding(symbol: string, startMs: number): Promise<{
    daily: Record<string, DailyFundingAgg>;
    rows: number;
    complete: boolean;
    error: string | null;
  }> {
    const daily: Record<string, DailyFundingAgg> = {};
    let rows = 0;
    let cursor = startMs;
    let complete = false;
    let error: string | null = null;

    for (let page = 0; page < 15; page++) {
      const url = `https://fapi.binance.com/fapi/v1/fundingRate?symbol=${encodeURIComponent(symbol)}&startTime=${cursor}&limit=1000`;
      let arr: Array<{ fundingTime: number; fundingRate: string }> | null = null;
      let pageFatal: string | null = null;

      for (let attempt = 0; attempt < 4; attempt++) {
        await paceRequest();
        try {
          const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
          if (r.status === 429) {
            http429Count++;
            const retryAfter = Number(r.headers.get('retry-after') ?? '0');
            const waitMs = Math.max(retryAfter * 1000, 65_000);
            console.warn(`[stage-b][funding] HTTP 429 on ${symbol} (count=${http429Count}); backing off ${Math.round(waitMs / 1000)}s`);
            await sleep(waitMs);
            continue;
          }
          if (r.status === 418) {
            http418Count++;
            console.warn(`[stage-b][funding] HTTP 418 on ${symbol}; stopping retries`);
            pageFatal = 'HTTP_418';
            break;
          }
          if (!r.ok) {
            if (r.status >= 500 && attempt < 3) {
              await sleep(2000 * (attempt + 1));
              continue;
            }
            pageFatal = `HTTP_${r.status}`;
            break;
          }
          const json = await r.json();
          if (!Array.isArray(json)) {
            pageFatal = 'non_array_response';
            break;
          }
          arr = json;
          break;
        } catch {
          if (attempt < 3) {
            await sleep(1500 * (attempt + 1));
            continue;
          }
          pageFatal = 'network_error';
        }
      }

      if (pageFatal) {
        error = pageFatal;
        break;
      }
      if (!arr || arr.length === 0) {
        complete = true;
        break;
      }
      for (const item of arr) {
        const ft = Number(item.fundingTime);
        const rate = Number(item.fundingRate);
        if (!Number.isFinite(ft) || !Number.isFinite(rate)) continue;
        const day = new Date(ft).toISOString().slice(0, 10);
        const prev = daily[day];
        if (!prev) daily[day] = { sumRate: rate, count: 1, minRate: rate, maxRate: rate };
        else {
          prev.sumRate += rate;
          prev.count++;
          if (rate < prev.minRate) prev.minRate = rate;
          if (rate > prev.maxRate) prev.maxRate = rate;
        }
        rows++;
      }
      if (arr.length < 1000) {
        complete = true;
        break;
      }
      const lastFt = Number(arr[arr.length - 1].fundingTime);
      if (!Number.isFinite(lastFt) || lastFt <= cursor) {
        complete = true;
        break;
      }
      cursor = lastFt + 1;
    }

    for (const d of Object.keys(daily)) {
      daily[d].sumRate = round(daily[d].sumRate, 8);
      daily[d].minRate = round(daily[d].minRate, 8);
      daily[d].maxRate = round(daily[d].maxRate, 8);
    }
    return { daily, rows, complete, error };
  }

  let done = 0;
  let completedNow = 0;
  let partialNow = 0;
  let missingNow = 0;

  for (const p of targets) {
    const startMs = p.perpFirstDate ? Math.max(START_2018_MS, Date.parse(`${p.perpFirstDate}T00:00:00Z`) - 86_400_000) : START_2018_MS;
    const fRes = await fetchFullFunding(p.symbol, startMs);
    const days = Object.keys(fRes.daily).length;
    const cov: 'complete' | 'partial' | 'missing' = fRes.complete && days > 0 ? 'complete' : days > 0 ? 'partial' : 'missing';

    if (cov === 'complete') completedNow++;
    else if (cov === 'partial') {
      partialNow++;
      stillFailed.push({ symbol: p.symbol, status: p.perpStatus, error: fRes.error ?? 'partial', days });
    } else {
      missingNow++;
      stillFailed.push({ symbol: p.symbol, status: p.perpStatus, error: fRes.error ?? 'no_rows', days: 0 });
    }

    if (days > 0) {
      existingMap.set(p.symbol, {
        symbol: p.symbol,
        status: p.perpStatus ?? 'UNKNOWN',
        coverage: cov,
        days,
        rows: fRes.rows,
        daily: fRes.daily
      });
    }

    p.fundingCoverage = cov;
    p.fundingDays = days;
    p.fundingRows = fRes.rows;
    p.fundingError = cov === 'complete' ? null : (fRes.error ?? 'no_rows');

    done++;
    if (done % 20 === 0 || done === targets.length) {
      console.log(`[stage-b][funding]   Progress ${done}/${targets.length} | reqs=${totalReqs} | 429s=${http429Count} | ok=${completedNow} partial=${partialNow} miss=${missingNow}`);
    }
  }

  // Write updated gzip atomically
  const tmpFunding = `${FUNDING_GZ}.tmp`;
  const out = fs.createWriteStream(tmpFunding);
  const gz = zlib.createGzip({ level: 6 });
  gz.pipe(out);
  const sortedRecs = Array.from(existingMap.values()).sort((a, b) => a.symbol.localeCompare(b.symbol));
  for (const rec of sortedRecs) {
    await writeGzipLine(gz, rec);
  }
  await closeGzip(gz, out);
  fs.renameSync(tmpFunding, FUNDING_GZ);

  const fundingBytes = fs.statSync(FUNDING_GZ).size;
  const covCounts: Record<string, number> = {};
  for (const p of manifest.pairs as ManifestPair[]) {
    if (!p.passedFilter) continue;
    covCounts[p.fundingCoverage] = (covCounts[p.fundingCoverage] ?? 0) + 1;
  }

  const elapsedSec = round((Date.now() - t0) / 1000, 1);
  const topUpSummary = {
    completedAt: new Date().toISOString(),
    targetsAttempted: targets.length,
    completedThisPass: completedNow,
    partialThisPass: partialNow,
    missingThisPass: missingNow,
    requestsUsed: totalReqs,
    http429Count,
    http418Count,
    elapsedSeconds: elapsedSec,
    totalRecordsInFile: sortedRecs.length,
    updatedFileBytes: fundingBytes,
    updatedFileMb: round(fundingBytes / 1024 / 1024, 2),
    finalFundingCoverageCounts: covCounts,
    stillMissingOrPartial: stillFailed
  };

  manifest.files.perpOnlyFundingDaily = {
    path: 'data/stage_a/perp_only_funding_daily.ndjson.gz',
    bytes: fundingBytes,
    mb: round(fundingBytes / 1024 / 1024, 2)
  };
  manifest.fundingTreatmentDecision.fundingCoverageCounts = covCounts;
  manifest.fundingTreatmentDecision.fundingTopUp = topUpSummary;
  manifest.fundingTreatmentDecision.fundingHitRateLimitOrCap = http429Count > 0 || http418Count > 0 || stillFailed.length > 0;
  fs.writeFileSync(MANIFEST_JSON, JSON.stringify(manifest, null, 2));

  console.log(`[stage-b][funding] Updated manifest & gzip (${round(fundingBytes/1024/1024, 2)} MB, ${sortedRecs.length} records, ${totalReqs} reqs, ${http429Count} 429s, ${elapsedSec}s)`);
  console.log(`[stage-b][funding] Final coverage counts: ${JSON.stringify(covCounts)}`);
  if (stillFailed.length > 0) {
    console.log(`[stage-b][funding] Still missing/partial (${stillFailed.length}): ${JSON.stringify(stillFailed)}`);
  }
  return topUpSummary;
}

// =====================================================================
// PART 2: POINT-IN-TIME MONTHLY TIER CLASSIFICATION + REGIME COUNTS
// =====================================================================
async function runPointInTimeClassification(manifest: any, fundingTopUpSummary: any): Promise<void> {
  fs.mkdirSync(STAGE_B_DIR, { recursive: true });
  const survivors = (manifest.pairs as ManifestPair[]).filter((p) => p.passedFilter && p.canonicalVenue);
  const wantSpot = new Set(survivors.filter((p) => p.canonicalVenue === 'spot').map((p) => p.symbol));
  const wantPerp = new Set(survivors.filter((p) => p.canonicalVenue === 'perp').map((p) => p.symbol));
  console.log(`[stage-b][classify] Loading canonical 1d candles for ${survivors.length} survivors (spot=${wantSpot.size}, perp=${wantPerp.size})...`);

  const candleMap = new Map<string, Candle[]>();
  await readNdjsonGz<{ symbol: string; candles: BarTuple[] }>(SPOT_GZ, (rec) => {
    if (wantSpot.has(rec.symbol)) candleMap.set(rec.symbol, rec.candles.map(tupleToCandle));
  });
  await readNdjsonGz<{ symbol: string; candles: BarTuple[] }>(PERP_GZ, (rec) => {
    if (wantPerp.has(rec.symbol)) candleMap.set(rec.symbol, rec.candles.map(tupleToCandle));
  });
  console.log(`[stage-b][classify] Loaded ${candleMap.size}/${survivors.length} candle histories.`);

  // Write point-in-time monthly schedule
  const out = fs.createWriteStream(PIT_TIERS_GZ);
  const gz = zlib.createGzip({ level: 6 });
  gz.pipe(out);

  // Per-year accumulators (2018-2026)
  const years = [2018, 2019, 2020, 2021, 2022, 2023, 2024, 2025, 2026];
  const byYearActiveSets = new Map<number, Set<string>>();
  const byYearTierUniqueSets = new Map<number, Record<CoinTier, Set<string>>>();
  const byYearEndTierCounts = new Map<number, Record<CoinTier, number>>();
  const byYearCoinMonths = new Map<number, Record<CoinTier, number> & { warmupLowCap: number; total: number }>();
  const byYearRegimeDays = new Map<number, Record<Stage3Regime, number> & { total: number }>();
  const byYearCellDays = new Map<number, Record<CellKey, number>>();

  for (const y of years) {
    byYearActiveSets.set(y, new Set());
    byYearTierUniqueSets.set(y, { major: new Set(), mid: new Set(), low_cap: new Set() });
    byYearEndTierCounts.set(y, { major: 0, mid: 0, low_cap: 0 });
    byYearCoinMonths.set(y, { major: 0, mid: 0, low_cap: 0, warmupLowCap: 0, total: 0 });
    byYearRegimeDays.set(y, { trending: 0, ranging: 0, total: 0 });
    const cells = {} as Record<CellKey, number>;
    for (const ck of ALL_CELL_KEYS) cells[ck] = 0;
    byYearCellDays.set(y, cells);
  }

  // Transition & static-94 comparison trackers
  const transitionCounts: Record<string, number> = {};
  const distinctTierHistogramAll: Record<string, number> = { '1': 0, '2': 0, '3': 0 };
  let totalCoinsChangedTier = 0;
  let totalTransitions = 0;

  const coinSummaries = new Map<string, {
    symbol: string;
    venue: 'spot' | 'perp';
    status: string;
    distinctTiers: CoinTier[];
    transitions: Array<{ ym: string; from: CoinTier; to: CoinTier; medianQv90d: number; atrPct14d: number }>;
    firstNonWarmup: PitMonthEntry | null;
    latest: PitMonthEntry | null;
    monthsCount: number;
  }>();

  for (const p of survivors) {
    const bars = candleMap.get(p.symbol) ?? [];
    if (bars.length === 0) continue;

    // Collect sorted active calendar months YYYY-MM
    const activeMonthsSet = new Set<string>();
    const ymByBarIdx: string[] = new Array(bars.length);
    const yearByBarIdx: number[] = new Array(bars.length);
    for (let i = 0; i < bars.length; i++) {
      const iso = new Date(bars[i].time * 1000).toISOString();
      const ym = iso.slice(0, 7);
      const y = Number(iso.slice(0, 4));
      ymByBarIdx[i] = ym;
      yearByBarIdx[i] = y;
      if (y >= 2018 && y <= 2026) activeMonthsSet.add(ym);
    }
    const activeMonths = Array.from(activeMonthsSet).sort();

    // Assign monthly PIT tier using strictly trailing completed bars (bar.time < monthStartSec)
    const months: PitMonthEntry[] = [];
    const tierByYm = new Map<string, CoinTier>();
    let cursor = 0; // exclusive upper index of bars strictly before current month start
    for (const ym of activeMonths) {
      const monthStartSec = Math.floor(Date.parse(`${ym}-01T00:00:00Z`) / 1000);
      while (cursor < bars.length && bars[cursor].time < monthStartSec) cursor++;
      const trailing = cursor > 0 ? bars.slice(Math.max(0, cursor - TRAILING_WINDOW_BARS), cursor) : [];
      const res = classifyPitTier({ trailingBars: trailing });
      const entry: PitMonthEntry = { ym, ...res };
      months.push(entry);
      tierByYm.set(ym, res.tier);

      const y = Number(ym.slice(0, 4));
      if (byYearActiveSets.has(y)) {
        byYearActiveSets.get(y)!.add(p.symbol);
        byYearTierUniqueSets.get(y)![res.tier].add(p.symbol);
        const cm = byYearCoinMonths.get(y)!;
        cm[res.tier]++;
        cm.total++;
        if (res.warmup) cm.warmupLowCap++;
      }
    }

    // Track year-end (last active month within each year) tier for clean summing
    const lastYmInYear = new Map<number, PitMonthEntry>();
    for (const m of months) {
      const y = Number(m.ym.slice(0, 4));
      lastYmInYear.set(y, m);
    }
    for (const [y, m] of lastYmInYear.entries()) {
      if (byYearEndTierCounts.has(y)) byYearEndTierCounts.get(y)![m.tier]++;
    }

    // Track tier transitions (across non-warmup + warmup chronologically, and mark warmup transitions too)
    const distinctSet = new Set<CoinTier>();
    const transitions: Array<{ ym: string; from: CoinTier; to: CoinTier; medianQv90d: number; atrPct14d: number }> = [];
    for (let i = 0; i < months.length; i++) {
      distinctSet.add(months[i].tier);
      if (i > 0 && months[i].tier !== months[i - 1].tier) {
        const key = `${months[i - 1].tier}->${months[i].tier}`;
        transitionCounts[key] = (transitionCounts[key] ?? 0) + 1;
        totalTransitions++;
        transitions.push({
          ym: months[i].ym,
          from: months[i - 1].tier,
          to: months[i].tier,
          medianQv90d: months[i].medianQv90d,
          atrPct14d: months[i].atrPct14d
        });
      }
    }
    const distinctTiers = Array.from(distinctSet);
    distinctTierHistogramAll[String(distinctTiers.length)] = (distinctTierHistogramAll[String(distinctTiers.length)] ?? 0) + 1;
    if (distinctTiers.length >= 2) totalCoinsChangedTier++;

    coinSummaries.set(p.symbol, {
      symbol: p.symbol,
      venue: p.canonicalVenue!,
      status: (p.canonicalVenue === 'spot' ? p.spotStatus : p.perpStatus) ?? 'UNKNOWN',
      distinctTiers,
      transitions,
      firstNonWarmup: months.find((m) => !m.warmup) ?? null,
      latest: months[months.length - 1] ?? null,
      monthsCount: months.length
    });

    // Purely descriptive daily regime counts using frozen Stage 3 regime rule (NO backtests!)
    for (let i = 0; i < bars.length; i++) {
      const y = yearByBarIdx[i];
      if (!byYearRegimeDays.has(y)) continue;
      const tier = tierByYm.get(ymByBarIdx[i]) ?? 'low_cap';
      const regime: Stage3Regime =
        i < REGIME_THRESHOLDS.emaPeriod
          ? 'ranging'
          : classifyStage3Regime(bars.slice(Math.max(0, i - 260), i + 1)).regime;
      const rd = byYearRegimeDays.get(y)!;
      rd[regime]++;
      rd.total++;
      const ck = makeCellKey(tier, regime);
      byYearCellDays.get(y)![ck]++;
    }

    await writeGzipLine(gz, {
      symbol: p.symbol,
      canonicalVenue: p.canonicalVenue,
      isDelisted: p.isDelistedOnCanonical,
      listingYear: p.listingYear,
      months
    });
  }
  await closeGzip(gz, out);
  const pitBytes = fs.statSync(PIT_TIERS_GZ).size;

  // Assemble contemporaneous table & first year clearing 80 coins
  const contemporaneousByYear: Record<string, any> = {};
  let firstYearClearing80Overall: number | null = null;
  const firstYearClearing80ByTierYearEnd: Record<CoinTier, number | null> = { major: null, mid: null, low_cap: null };
  const firstYearClearing80ByTierUnique: Record<CoinTier, number | null> = { major: null, mid: null, low_cap: null };

  for (const y of years) {
    const active = byYearActiveSets.get(y)!.size;
    const valid = active >= ROUND_VALIDITY_FLOOR;
    if (valid && firstYearClearing80Overall === null) firstYearClearing80Overall = y;

    const uTier = {
      major: byYearTierUniqueSets.get(y)!.major.size,
      mid: byYearTierUniqueSets.get(y)!.mid.size,
      low_cap: byYearTierUniqueSets.get(y)!.low_cap.size
    };
    const eTier = byYearEndTierCounts.get(y)!;
    for (const t of ['major', 'mid', 'low_cap'] as CoinTier[]) {
      if (eTier[t] >= ROUND_VALIDITY_FLOOR && firstYearClearing80ByTierYearEnd[t] === null) firstYearClearing80ByTierYearEnd[t] = y;
      if (uTier[t] >= ROUND_VALIDITY_FLOOR && firstYearClearing80ByTierUnique[t] === null) firstYearClearing80ByTierUnique[t] = y;
    }

    contemporaneousByYear[String(y)] = {
      activeCoins: active,
      validityStatus: valid ? 'valid' : 'insufficient_data',
      validityNote: valid ? `>= ${ROUND_VALIDITY_FLOOR} coins` : `< ${ROUND_VALIDITY_FLOOR} coins — Stage C verdict is "insufficient data" by rule`,
      yearEndCoinsByTier: eTier,
      uniqueCoinsTouchingTier: uTier,
      coinMonthsByTier: byYearCoinMonths.get(y)!,
      coinDaysByRegime: byYearRegimeDays.get(y)!,
      coinDaysByCell: byYearCellDays.get(y)!
    };
  }

  // Sanity check vs old 94-coin static tiers
  const s3 = JSON.parse(fs.readFileSync(STAGE3_JSON, 'utf8')) as {
    classifiedCoins: Array<{ symbol: string; tier: CoinTier }>;
  };
  let s3InStageB = 0;
  let s3ChangedOverTime = 0;
  let s3StaticMatchesLatest = 0;
  let s3TotalTransitions = 0;
  const s3Missing: string[] = [];
  const s3StaticVsPitExamples: Array<{
    symbol: string;
    staticTier: CoinTier;
    latestPitTier: CoinTier;
    distinctTiers: CoinTier[];
    transitionCount: number;
    sampleTransitions: Array<{ ym: string; from: CoinTier; to: CoinTier; medianQv90d: number; atrPct14d: number }>;
  }> = [];

  for (const c of s3.classifiedCoins) {
    const sum = coinSummaries.get(c.symbol);
    if (!sum) {
      s3Missing.push(c.symbol);
      continue;
    }
    s3InStageB++;
    if (sum.distinctTiers.length >= 2) s3ChangedOverTime++;
    if (sum.latest?.tier === c.tier) s3StaticMatchesLatest++;
    s3TotalTransitions += sum.transitions.length;
    s3StaticVsPitExamples.push({
      symbol: c.symbol,
      staticTier: c.tier,
      latestPitTier: sum.latest?.tier ?? 'low_cap',
      distinctTiers: sum.distinctTiers,
      transitionCount: sum.transitions.length,
      sampleTransitions: sum.transitions.slice(0, 6)
    });
  }

  // Pick informative examples: all 5 majors + top changing mid/low_cap coins
  const prioritySyms = new Set(['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'BNBUSDT', 'DOGEUSDT', 'ADAUSDT', 'LINKUSDT', 'ZECUSDT', 'AVAXUSDT', 'PEPEUSDT', 'SUIUSDT']);
  const namedExamples = [
    ...s3StaticVsPitExamples.filter((x) => prioritySyms.has(x.symbol)),
    ...s3StaticVsPitExamples
      .filter((x) => !prioritySyms.has(x.symbol))
      .sort((a, b) => b.transitionCount - a.transitionCount)
      .slice(0, 6)
  ];

  // Also grab notable transition examples across the full 611 universe (incl. delisted!)
  const delistedExamples = Array.from(coinSummaries.values())
    .filter((x) => x.status !== 'TRADING' && x.transitions.length >= 2)
    .sort((a, b) => b.transitions.length - a.transitions.length)
    .slice(0, 5)
    .map((x) => ({
      symbol: x.symbol,
      venue: x.venue,
      status: x.status,
      distinctTiers: x.distinctTiers,
      transitionCount: x.transitions.length,
      sampleTransitions: x.transitions.slice(0, 6)
    }));

  const report = {
    stage: 'Stage B — Point-in-Time Classification (611-Coin Universe)',
    generatedAt: new Date().toISOString(),
    specFile: 'STAGE_B_SPEC.md',
    specFrozenAt: STAGE_B_FROZEN_AT,
    researchOnly: true,
    universeCount: survivors.length,
    outputFiles: {
      pitTiersMonthly: {
        path: 'data/stage_b/pit_tiers_monthly.ndjson.gz',
        bytes: pitBytes,
        mb: round(pitBytes / 1024 / 1024, 2)
      },
      classificationReport: { path: 'data/stage_b/classification_report.json' }
    },
    frozenRules: {
      tierSchedule: 'Monthly on YYYY-MM-01 UTC using strictly trailing completed daily bars (bar.time < YYYY-MM-01T00:00:00Z). Zero lookahead.',
      trailingWindowBars: TRAILING_WINDOW_BARS,
      minTrailingBarsBeforePromotion: MIN_TRAILING_BARS,
      warmupRule: 'If < 30 trailing completed daily bars exist prior to YYYY-MM-01, assign low_cap with warmup=true.',
      spreadOmissionNote: 'Historical daily klines do not include bid-ask spreads; spreadBps is omitted historically and retained for live runtime classification.',
      tierThresholds: {
        major: { minTrailing90dMedianQvUsd: MAJOR_MIN_QV, maxAtr14Pct: MAJOR_MAX_ATR_PCT },
        mid: { minTrailing90dMedianQvUsd: MID_MIN_QV, maxAtr14Pct: MID_MAX_ATR_PCT },
        low_cap: 'remainder'
      },
      regimeDefinition: {
        unchangedFromStage3: true,
        trending: `ADX(${REGIME_THRESHOLDS.adxPeriod}) >= ${REGIME_THRESHOLDS.minAdxTrending} AND |close - EMA(${REGIME_THRESHOLDS.emaPeriod})| / EMA(${REGIME_THRESHOLDS.emaPeriod}) >= ${REGIME_THRESHOLDS.minEma200SeparationPct}%`,
        ranging: `ADX(${REGIME_THRESHOLDS.adxPeriod}) < ${REGIME_THRESHOLDS.minAdxTrending} OR |close - EMA(${REGIME_THRESHOLDS.emaPeriod})| / EMA(${REGIME_THRESHOLDS.emaPeriod}) < ${REGIME_THRESHOLDS.minEma200SeparationPct}% (or < 200 bars)`
      },
      roundValidityFloorCoins: ROUND_VALIDITY_FLOOR
    },
    firstYearClearing80: {
      overall: firstYearClearing80Overall,
      byTierYearEnd: firstYearClearing80ByTierYearEnd,
      byTierUniqueTouching: firstYearClearing80ByTierUnique
    },
    contemporaneousByYear,
    all611TransitionStats: {
      totalCoins: coinSummaries.size,
      coinsChangingTierOverTime: totalCoinsChangedTier,
      pctChangingTier: round((totalCoinsChangedTier / Math.max(1, coinSummaries.size)) * 100, 1),
      totalMonthlyTransitions: totalTransitions,
      distinctTierHistogram: distinctTierHistogramAll,
      transitionCounts
    },
    sanityCheckVsStatic94: {
      static94Count: s3.classifiedCoins.length,
      overlappingInStageB: s3InStageB,
      missingFromStageB: s3Missing,
      coinsChangingTierOverTime: s3ChangedOverTime,
      pctChangingTier: round((s3ChangedOverTime / Math.max(1, s3InStageB)) * 100, 1),
      staticMatchesLatestPitTier: s3StaticMatchesLatest,
      pctStaticMatchesLatest: round((s3StaticMatchesLatest / Math.max(1, s3InStageB)) * 100, 1),
      totalMonthlyTransitions: s3TotalTransitions,
      namedExamples,
      delistedTransitionExamples: delistedExamples
    },
    fundingTopUpSummary
  };

  fs.writeFileSync(REPORT_JSON, JSON.stringify(report, null, 2));

  console.log('\n=== STAGE B CONTEMPORANEOUS COUNTS (YEAR-END TIERS) ===');
  for (const y of years) {
    const r = contemporaneousByYear[String(y)];
    console.log(
      `  ${y} | active ${String(r.activeCoins).padStart(3)} [${r.validityStatus.padEnd(17)}] | yrEnd maj=${String(r.yearEndCoinsByTier.major).padStart(2)} mid=${String(r.yearEndCoinsByTier.mid).padStart(3)} low=${String(r.yearEndCoinsByTier.low_cap).padStart(3)} | unique maj=${String(r.uniqueCoinsTouchingTier.major).padStart(2)} mid=${String(r.uniqueCoinsTouchingTier.mid).padStart(3)} low=${String(r.uniqueCoinsTouchingTier.low_cap).padStart(3)} | warmupMo=${r.coinMonthsByTier.warmupLowCap}`
    );
  }
  console.log('First year clearing 80 overall:', firstYearClearing80Overall);
  console.log('First year clearing 80 by tier (year-end):', JSON.stringify(firstYearClearing80ByTierYearEnd));
  console.log('First year clearing 80 by tier (unique touching):', JSON.stringify(firstYearClearing80ByTierUnique));
  console.log(`All 611 tier changes: ${totalCoinsChangedTier}/${coinSummaries.size} (${report.all611TransitionStats.pctChangingTier}%) | total transitions: ${totalTransitions}`);
  console.log(`Static-94 overlap: ${s3InStageB}/94 (missing: ${JSON.stringify(s3Missing)}) | changed over time: ${s3ChangedOverTime}/${s3InStageB} (${report.sanityCheckVsStatic94.pctChangingTier}%) | static==latest PIT: ${s3StaticMatchesLatest}/${s3InStageB} (${report.sanityCheckVsStatic94.pctStaticMatchesLatest}%)`);
  console.log(`Saved PIT schedule: ${PIT_TIERS_GZ} (${round(pitBytes/1024/1024, 2)} MB)`);
  console.log(`Saved report: ${REPORT_JSON}`);
}

async function main(): Promise<void> {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_JSON, 'utf8'));
  const fundingTopUpSummary = await runFundingTopUp(manifest);
  await runPointInTimeClassification(manifest, fundingTopUpSummary);
}

main().catch((err) => {
  console.error('[stage-b] Fatal:', err);
  process.exit(1);
});
