import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { round } from './indicators';

// =====================================================================
// STAGE A — EXPANDED UNIVERSE DATASET BUILDER (RESEARCH ONLY)
// - Fetches ALL Binance Spot USDT pairs (TRADING + BREAK)
// - Fetches ALL Binance USD-M Perpetual USDT pairs (TRADING + SETTLING + PENDING_TRADING)
// - Strict NO-2017 floor (2018-01-01T00:00:00Z) consistent with Stage 3.5
// - Fetches daily aggregated 8h funding rates for surviving perp-only pairs
// - NO backtests (Stage C), NO re-classification (Stage B), NO live changes
// =====================================================================

const START_2018_MS = Date.parse('2018-01-01T00:00:00Z');
const START_2018_SEC = Math.floor(START_2018_MS / 1000);
const MIN_BARS_FILTER = 365; // >= 1 year of daily candles
const MIN_MEDIAN_QV_FILTER = 1_000_000; // >= $1M median daily quote volume across active days
const FUNDING_SOFT_REQ_CAP = 450; // Binance fapi /fundingRate IP limit is 500 req / 5 min

const OUT_DIR = path.resolve(process.cwd(), 'data/stage_a');
const SPOT_FILE = path.join(OUT_DIR, 'spot_d1.ndjson.gz');
const PERP_FILE = path.join(OUT_DIR, 'perp_d1.ndjson.gz');
const FUNDING_FILE = path.join(OUT_DIR, 'perp_only_funding_daily.ndjson.gz');
const MANIFEST_FILE = path.join(OUT_DIR, 'manifest.json');

// Matches src/server/feeds.ts exclusion rules + additional fiat/stable/wrapped tokens
const EXCLUDED_BASES = new Set([
  'USDC', 'FDUSD', 'TUSD', 'BUSD', 'USDP', 'DAI', 'EUR', 'GBP', 'AEUR', 'USDS',
  'EURI', 'USD1', 'XUSD', 'RLUSD', 'BFUSD', 'USD0', 'RWUSD', 'USDE', 'U',
  'WBTC', 'WBETH', 'STETH', 'PAXG', 'XAUT', 'SUSD', 'USDD', 'UST', 'USTC',
  'USDSB', 'USDEB', 'PAX', 'GUSD', 'HUSD', 'FRAX', 'LUSD', 'CUSD', 'PYUSD',
  'GYEN', 'AUD', 'RUB', 'UAH', 'BIDR', 'IDRT', 'TRY', 'NGN', 'BRL', 'ZAR',
  'CZK', 'PLN', 'RON', 'MXN', 'COP', 'ARS', 'VAI', 'BKRW', 'BVND', 'BETH'
]);

const EXCLUDED_STOCK_BASES = new Set([
  'SOXLB', 'SOXSB', 'SNXXB', 'NVDAB', 'SNDKB', 'ANTB', 'MSTRB', 'MUB', 'CRCLB',
  'GOOGLB', 'SPCXB', 'BNCB', 'BNCD', 'INTCB', 'TQQQB', 'QQQB', 'KORUB', 'TSLAB',
  'NBISB', 'BMNRB', 'EWYB', 'COINB', 'SKHYB', 'MINIMAXB', 'LITEB', 'TSMB', 'MRVLB',
  'BABAB', 'SKDDB', 'IRENB', 'DRAMB', 'MUUB', 'CRWVB', 'AVGOB', 'MRNAB', 'AXTIB',
  'AAPLB', 'MSFTB', 'AMZNB', 'METAB', 'PLTRB', 'AMDB', 'NFLXB', 'HOODB', 'GLDB',
  'SLVB', 'SPYB', 'QNTB', 'STXB', 'BBB'
]);

const LEVERAGED_SUFFIX_RE = /(UP|DOWN|BULL|BEAR)USDT$/;

type BarTuple = [number, number, number, number, number, number, number]; // [tSec, o, h, l, c, v, qv]

interface SpotSymbolInfo {
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  status: string;
  isSpotTradingAllowed?: boolean;
}

interface FapiSymbolInfo {
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  contractType: string;
  status: string;
  onboardDate?: number;
  deliveryDate?: number;
}

interface PairFetchResult {
  venue: 'spot' | 'perp';
  symbol: string;
  baseAsset: string;
  status: string;
  onboardDate: string | null;
  bars: number;
  firstDate: string | null;
  lastDate: string | null;
  listingYear: number | null;
  medianQuoteVolUsd: number;
  meanQuoteVolUsd: number;
  last90dMedianQuoteVolUsd: number;
  hasPre2018Onboard: boolean;
  error: string | null;
  fetchRequests: number;
}

interface DailyFundingAgg {
  sumRate: number;
  count: number;
  minRate: number;
  maxRate: number;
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

function classifyExclusion(
  symbol: string,
  baseAsset: string,
  status: string,
  tradifiBases: Set<string>
): string | null {
  if (status === 'PENDING_TRADING') return 'pending_trading';
  if (!symbol.endsWith('USDT')) return 'non_usdt';
  if (LEVERAGED_SUFFIX_RE.test(symbol)) return 'leveraged_token';
  if (EXCLUDED_BASES.has(baseAsset)) return 'non_crypto_stable_or_wrapped';
  if (EXCLUDED_STOCK_BASES.has(baseAsset)) return 'tokenized_stock_or_tradifi';
  // Match Binance tokenized equity tickers like NVDAB -> NVDA in TRADIFI_PERPETUAL
  if (baseAsset.endsWith('B') && baseAsset.length >= 3 && tradifiBases.has(baseAsset.slice(0, -1))) {
    return 'tokenized_stock_or_tradifi';
  }
  if (tradifiBases.has(baseAsset)) {
    return 'tokenized_stock_or_tradifi';
  }
  if (baseAsset.length < 2) return 'invalid_symbol';
  return null;
}

async function fetchJsonWithRetry(
  url: string,
  opts: { weightLimit: number; label: string; maxRetries?: number }
): Promise<{ data: any; usedWeight: number | null; status: number }> {
  const maxRetries = opts.maxRetries ?? 4;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      const wHeader = r.headers.get('x-mbx-used-weight-1m');
      const usedWeight = wHeader ? Number(wHeader) : null;
      if (r.status === 429 || r.status === 418) {
        const retryAfter = Number(r.headers.get('retry-after') ?? '0');
        const waitMs = retryAfter > 0 ? retryAfter * 1000 : r.status === 418 ? 30_000 : 12_000 * (attempt + 1);
        console.warn(`[stage-a] ${opts.label} HTTP ${r.status}, backing off ${Math.round(waitMs / 1000)}s (attempt ${attempt + 1})`);
        await sleep(waitMs);
        continue;
      }
      if (!r.ok) {
        if (r.status >= 500 && attempt < maxRetries) {
          await sleep(1500 * (attempt + 1));
          continue;
        }
        return { data: null, usedWeight, status: r.status };
      }
      const data = await r.json();
      if (usedWeight !== null && Number.isFinite(usedWeight) && usedWeight >= opts.weightLimit) {
        // Gentle throttle so we never starve the live engine sharing this IP
        await sleep(4_500);
      }
      return { data, usedWeight, status: r.status };
    } catch {
      if (attempt < maxRetries) {
        await sleep(1000 * (attempt + 1));
        continue;
      }
      return { data: null, usedWeight: null, status: 0 };
    }
  }
  return { data: null, usedWeight: null, status: 0 };
}

async function fetchAllD1(
  venue: 'spot' | 'perp',
  symbol: string,
  startMsFloor: number
): Promise<{ bars: BarTuple[]; error: string | null; requests: number }> {
  const baseUrl =
    venue === 'spot'
      ? 'https://api.binance.com/api/v3/klines'
      : 'https://fapi.binance.com/fapi/v1/klines';
  const weightLimit = venue === 'spot' ? 3800 : 1500;
  const startSecFloor = Math.floor(startMsFloor / 1000);
  const byTime = new Map<number, BarTuple>();
  let startTime = startMsFloor;
  let requests = 0;
  let error: string | null = null;

  for (let page = 0; page < 6; page++) {
    const url = `${baseUrl}?symbol=${encodeURIComponent(symbol)}&interval=1d&startTime=${startTime}&limit=1000`;
    requests++;
    const res = await fetchJsonWithRetry(url, { weightLimit, label: `${venue}:${symbol}` });
    if (!Array.isArray(res.data)) {
      if (res.status !== 200 && res.status !== 400) error = `HTTP_${res.status}`;
      break;
    }
    if (res.data.length === 0) break;
    for (const x of res.data as Array<Array<string | number>>) {
      const tSec = Math.floor(Number(x[0]) / 1000);
      const close = Number(x[4]);
      if (!Number.isFinite(tSec) || tSec < startSecFloor || !Number.isFinite(close) || close <= 0) continue;
      byTime.set(tSec, [
        tSec,
        Number(x[1]),
        Number(x[2]),
        Number(x[3]),
        close,
        Number(x[5]),
        Number(x[7])
      ]);
    }
    if (res.data.length < 1000) break;
    const lastOpenMs = Number(res.data[res.data.length - 1][0]);
    if (!Number.isFinite(lastOpenMs) || lastOpenMs <= startTime) break;
    startTime = lastOpenMs + 86_400_000;
  }

  const bars = Array.from(byTime.values()).sort((a, b) => a[0] - b[0]);
  return { bars, error, requests };
}

async function fetchDailyFundingForPerp(
  symbol: string,
  startMs: number,
  reqBudget: { used: number; cap: number; hitLimit: boolean }
): Promise<{ daily: Record<string, DailyFundingAgg>; rows: number; complete: boolean; error: string | null }> {
  const daily: Record<string, DailyFundingAgg> = {};
  let rows = 0;
  let cursor = startMs;
  let complete = false;
  let error: string | null = null;

  for (let page = 0; page < 12; page++) {
    if (reqBudget.used >= reqBudget.cap) {
      reqBudget.hitLimit = true;
      error = 'funding_request_budget_cap';
      break;
    }
    reqBudget.used++;
    const url = `https://fapi.binance.com/fapi/v1/fundingRate?symbol=${encodeURIComponent(symbol)}&startTime=${cursor}&limit=1000`;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (r.status === 429 || r.status === 418) {
        reqBudget.hitLimit = true;
        error = `HTTP_${r.status}`;
        break;
      }
      if (!r.ok) {
        error = `HTTP_${r.status}`;
        break;
      }
      const arr = (await r.json()) as Array<{ fundingTime: number; fundingRate: string }>;
      if (!Array.isArray(arr) || arr.length === 0) {
        complete = true;
        break;
      }
      for (const item of arr) {
        const ft = Number(item.fundingTime);
        const rate = Number(item.fundingRate);
        if (!Number.isFinite(ft) || !Number.isFinite(rate)) continue;
        const day = new Date(ft).toISOString().slice(0, 10);
        const prev = daily[day];
        if (!prev) {
          daily[day] = { sumRate: rate, count: 1, minRate: rate, maxRate: rate };
        } else {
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
    } catch {
      error = 'network_error';
      break;
    }
  }

  for (const d of Object.keys(daily)) {
    daily[d].sumRate = round(daily[d].sumRate, 8);
    daily[d].minRate = round(daily[d].minRate, 8);
    daily[d].maxRate = round(daily[d].maxRate, 8);
  }
  return { daily, rows, complete, error };
}

function summarizeBars(
  venue: 'spot' | 'perp',
  symbol: string,
  baseAsset: string,
  status: string,
  onboardMs: number | undefined,
  bars: BarTuple[],
  error: string | null,
  fetchRequests: number
): PairFetchResult {
  const onboardDate = onboardMs && onboardMs > 0 ? new Date(onboardMs).toISOString().slice(0, 10) : null;
  const hasPre2018Onboard = Boolean(onboardMs && onboardMs > 0 && onboardMs < START_2018_MS);
  if (bars.length === 0) {
    return {
      venue,
      symbol,
      baseAsset,
      status,
      onboardDate,
      bars: 0,
      firstDate: null,
      lastDate: null,
      listingYear: onboardDate ? Number(onboardDate.slice(0, 4)) : null,
      medianQuoteVolUsd: 0,
      meanQuoteVolUsd: 0,
      last90dMedianQuoteVolUsd: 0,
      hasPre2018Onboard,
      error,
      fetchRequests
    };
  }
  const qvs = bars.map((b) => b[6]).filter((x) => Number.isFinite(x) && x >= 0);
  const last90 = qvs.slice(-90);
  const firstDate = new Date(bars[0][0] * 1000).toISOString().slice(0, 10);
  const lastDate = new Date(bars[bars.length - 1][0] * 1000).toISOString().slice(0, 10);
  const listingYear = Number(firstDate.slice(0, 4));
  return {
    venue,
    symbol,
    baseAsset,
    status,
    onboardDate,
    bars: bars.length,
    firstDate,
    lastDate,
    listingYear,
    medianQuoteVolUsd: round(median(qvs), 2),
    meanQuoteVolUsd: qvs.length ? round(qvs.reduce((s, x) => s + x, 0) / qvs.length, 2) : 0,
    last90dMedianQuoteVolUsd: round(median(last90), 2),
    hasPre2018Onboard,
    error,
    fetchRequests
  };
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

function inc(rec: Record<string, number>, key: string): void {
  rec[key] = (rec[key] ?? 0) + 1;
}

async function runPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, idx: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = next++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

async function main(): Promise<void> {
  const tStart = Date.now();
  fs.mkdirSync(OUT_DIR, { recursive: true });

  console.log('[stage-a] Fetching Binance Spot & USD-M FAPI exchangeInfo...');
  const [spotInfoRes, fapiInfoRes] = await Promise.all([
    fetchJsonWithRetry('https://api.binance.com/api/v3/exchangeInfo', { weightLimit: 4000, label: 'spot:exchangeInfo' }),
    fetchJsonWithRetry('https://fapi.binance.com/fapi/v1/exchangeInfo', { weightLimit: 1800, label: 'fapi:exchangeInfo' })
  ]);
  if (!spotInfoRes.data?.symbols || !fapiInfoRes.data?.symbols) {
    throw new Error('Failed to load Binance exchangeInfo');
  }

  const allSpotUsdt = (spotInfoRes.data.symbols as SpotSymbolInfo[]).filter((s) => s.quoteAsset === 'USDT');
  const allFapiUsdt = (fapiInfoRes.data.symbols as FapiSymbolInfo[]).filter((s) => s.quoteAsset === 'USDT');
  const tradifiPerps = allFapiUsdt.filter((s) => s.contractType === 'TRADIFI_PERPETUAL');
  const deliveryContracts = allFapiUsdt.filter((s) => s.contractType !== 'PERPETUAL' && s.contractType !== 'TRADIFI_PERPETUAL');
  const allPerpUsdt = allFapiUsdt.filter((s) => s.contractType === 'PERPETUAL');
  const tradifiBases = new Set(tradifiPerps.map((s) => s.baseAsset));

  const spotStatusCounts: Record<string, number> = {};
  for (const s of allSpotUsdt) inc(spotStatusCounts, s.status);
  const perpStatusCounts: Record<string, number> = {};
  for (const s of allPerpUsdt) inc(perpStatusCounts, s.status);

  console.log(`[stage-a] Spot USDT: ${allSpotUsdt.length} (${JSON.stringify(spotStatusCounts)})`);
  console.log(`[stage-a] Perp USDT PERPETUAL: ${allPerpUsdt.length} (${JSON.stringify(perpStatusCounts)})`);
  console.log(`[stage-a] Excluded contract types from fapi: TRADIFI_PERPETUAL=${tradifiPerps.length}, delivery=${deliveryContracts.length}`);

  // 1) Fetch ALL Spot USDT daily klines -> spot_d1.ndjson.gz
  const tSpot0 = Date.now();
  const spotOut = fs.createWriteStream(SPOT_FILE);
  const spotGz = zlib.createGzip({ level: 6 });
  spotGz.pipe(spotOut);
  let spotWriteChain = Promise.resolve();
  let spotDone = 0;

  console.log(`[stage-a] Fetching 1d klines (2018-01-01 -> latest) for ${allSpotUsdt.length} Spot USDT pairs (concurrency=6)...`);
  const spotResults = await runPool(allSpotUsdt, 6, async (s) => {
    const res = await fetchAllD1('spot', s.symbol, START_2018_MS);
    const meta = summarizeBars('spot', s.symbol, s.baseAsset, s.status, undefined, res.bars, res.error, res.requests);
    if (res.bars.length > 0) {
      spotWriteChain = spotWriteChain.then(() =>
        writeGzipLine(spotGz, {
          symbol: s.symbol,
          status: s.status,
          firstDate: meta.firstDate,
          lastDate: meta.lastDate,
          bars: meta.bars,
          candles: res.bars
        })
      );
      await spotWriteChain;
    }
    spotDone++;
    if (spotDone % 100 === 0 || spotDone === allSpotUsdt.length) {
      console.log(`[stage-a]   Spot progress: ${spotDone}/${allSpotUsdt.length}`);
    }
    await sleep(30);
    return meta;
  });
  await spotWriteChain;
  await closeGzip(spotGz, spotOut);
  const spotFetchSec = round((Date.now() - tSpot0) / 1000, 1);

  // 2) Fetch ALL USD-M Perpetual USDT daily klines -> perp_d1.ndjson.gz
  const tPerp0 = Date.now();
  const perpOut = fs.createWriteStream(PERP_FILE);
  const perpGz = zlib.createGzip({ level: 6 });
  perpGz.pipe(perpOut);
  let perpWriteChain = Promise.resolve();
  let perpDone = 0;

  console.log(`[stage-a] Fetching 1d klines (2018-01-01 -> latest) for ${allPerpUsdt.length} USD-M Perpetual USDT pairs (concurrency=5)...`);
  const perpResults = await runPool(allPerpUsdt, 5, async (p) => {
    const floorMs = p.onboardDate && p.onboardDate > START_2018_MS ? p.onboardDate : START_2018_MS;
    if (p.status === 'PENDING_TRADING') {
      perpDone++;
      return summarizeBars('perp', p.symbol, p.baseAsset, p.status, p.onboardDate, [], null, 0);
    }
    const res = await fetchAllD1('perp', p.symbol, floorMs);
    const meta = summarizeBars('perp', p.symbol, p.baseAsset, p.status, p.onboardDate, res.bars, res.error, res.requests);
    if (res.bars.length > 0) {
      perpWriteChain = perpWriteChain.then(() =>
        writeGzipLine(perpGz, {
          symbol: p.symbol,
          status: p.status,
          onboardDate: meta.onboardDate,
          firstDate: meta.firstDate,
          lastDate: meta.lastDate,
          bars: meta.bars,
          candles: res.bars
        })
      );
      await perpWriteChain;
    }
    perpDone++;
    if (perpDone % 100 === 0 || perpDone === allPerpUsdt.length) {
      console.log(`[stage-a]   Perp progress: ${perpDone}/${allPerpUsdt.length}`);
    }
    await sleep(35);
    return meta;
  });
  await perpWriteChain;
  await closeGzip(perpGz, perpOut);
  const perpFetchSec = round((Date.now() - tPerp0) / 1000, 1);

  // 3) Evaluate filters on spot, perp, and canonical deduplicated universe
  const spotMap = new Map(spotResults.map((r) => [r.symbol, r]));
  const perpMap = new Map(perpResults.map((r) => [r.symbol, r]));
  const allSymbols = Array.from(new Set([...spotMap.keys(), ...perpMap.keys()])).sort();

  const evalSingleVenue = (r: PairFetchResult) => {
    const excl = classifyExclusion(r.symbol, r.baseAsset, r.status, tradifiBases);
    if (excl) return { passed: false, reason: excl };
    if (r.bars === 0) return { passed: false, reason: 'no_bars' };
    if (r.bars < MIN_BARS_FILTER) return { passed: false, reason: 'insufficient_history_lt_365d' };
    if (r.medianQuoteVolUsd < MIN_MEDIAN_QV_FILTER) return { passed: false, reason: 'low_liquidity_median_qv_lt_1m' };
    return { passed: true, reason: 'passed' };
  };

  const spotRejectReasons: Record<string, number> = {};
  const perpRejectReasons: Record<string, number> = {};
  const spotPassing: PairFetchResult[] = [];
  const perpPassing: PairFetchResult[] = [];
  for (const r of spotResults) {
    const ev = evalSingleVenue(r);
    if (ev.passed) spotPassing.push(r);
    else inc(spotRejectReasons, ev.reason);
  }
  for (const r of perpResults) {
    const ev = evalSingleVenue(r);
    if (ev.passed) perpPassing.push(r);
    else inc(perpRejectReasons, ev.reason);
  }

  // Canonical deduplicated crypto universe:
  // If symbol passes on Spot -> canonical venue = 'spot' (zero funding cost for spot-long).
  // Else if symbol passes on Perp -> canonical venue = 'perp' (perp-only survivor; fetch funding!).
  const canonicalPairs: Array<{
    symbol: string;
    baseAsset: string;
    hasSpot: boolean;
    hasPerp: boolean;
    venueCategory: 'both' | 'spot_only' | 'perp_only';
    canonicalVenue: 'spot' | 'perp' | null;
    spotStatus: string | null;
    perpStatus: string | null;
    listingDate: string | null;
    listingDateSource: 'spot_first_bar' | 'perp_onboard_date' | 'perp_first_bar' | null;
    listingYear: number | null;
    spotBars: number;
    perpBars: number;
    spotFirstDate: string | null;
    spotLastDate: string | null;
    perpFirstDate: string | null;
    perpLastDate: string | null;
    canonicalBars: number;
    canonicalMedianQuoteVolUsd: number;
    canonicalLast90dMedianQuoteVolUsd: number;
    passedFilter: boolean;
    filterReason: string;
    isDelistedOnCanonical: boolean;
    fundingCoverage: 'not_applicable_spot' | 'complete' | 'partial' | 'missing' | 'not_fetched';
    fundingDays: number;
    fundingRows: number;
    fundingError: string | null;
  }> = [];

  const canonicalRejectReasons: Record<string, number> = {};
  const perpOnlySurvivors: PairFetchResult[] = [];

  for (const sym of allSymbols) {
    const sp = spotMap.get(sym) ?? null;
    const pp = perpMap.get(sym) ?? null;
    const spEv = sp ? evalSingleVenue(sp) : null;
    const ppEv = pp ? evalSingleVenue(pp) : null;
    const venueCategory: 'both' | 'spot_only' | 'perp_only' = sp && pp ? 'both' : sp ? 'spot_only' : 'perp_only';

    let canonicalVenue: 'spot' | 'perp' | null = null;
    let passedFilter = false;
    let filterReason = 'no_bars';

    if (spEv?.passed) {
      canonicalVenue = 'spot';
      passedFilter = true;
      filterReason = 'passed';
    } else if (ppEv?.passed) {
      canonicalVenue = 'perp';
      passedFilter = true;
      filterReason = 'passed';
    } else {
      // Deterministic primary rejection reason (prefer spot reason when spot exists)
      filterReason = spEv?.reason ?? ppEv?.reason ?? 'unknown';
      inc(canonicalRejectReasons, filterReason);
    }

    const baseAsset = sp?.baseAsset ?? pp?.baseAsset ?? sym.replace(/USDT$/, '');
    const canonRec = canonicalVenue === 'spot' ? sp : canonicalVenue === 'perp' ? pp : sp ?? pp;
    const listingDate = sp?.firstDate ?? pp?.onboardDate ?? pp?.firstDate ?? null;
    const listingDateSource = sp?.firstDate
      ? 'spot_first_bar'
      : pp?.onboardDate
        ? 'perp_onboard_date'
        : pp?.firstDate
          ? 'perp_first_bar'
          : null;
    const listingYear = listingDate ? Number(listingDate.slice(0, 4)) : null;
    const isDelistedOnCanonical = canonRec ? canonRec.status !== 'TRADING' : false;

    if (passedFilter && canonicalVenue === 'perp' && pp) {
      perpOnlySurvivors.push(pp);
    }

    canonicalPairs.push({
      symbol: sym,
      baseAsset,
      hasSpot: Boolean(sp),
      hasPerp: Boolean(pp),
      venueCategory,
      canonicalVenue,
      spotStatus: sp?.status ?? null,
      perpStatus: pp?.status ?? null,
      listingDate,
      listingDateSource,
      listingYear,
      spotBars: sp?.bars ?? 0,
      perpBars: pp?.bars ?? 0,
      spotFirstDate: sp?.firstDate ?? null,
      spotLastDate: sp?.lastDate ?? null,
      perpFirstDate: pp?.firstDate ?? null,
      perpLastDate: pp?.lastDate ?? null,
      canonicalBars: canonRec?.bars ?? 0,
      canonicalMedianQuoteVolUsd: canonRec?.medianQuoteVolUsd ?? 0,
      canonicalLast90dMedianQuoteVolUsd: canonRec?.last90dMedianQuoteVolUsd ?? 0,
      passedFilter,
      filterReason,
      isDelistedOnCanonical,
      fundingCoverage: passedFilter && canonicalVenue === 'spot' ? 'not_applicable_spot' : 'not_fetched',
      fundingDays: 0,
      fundingRows: 0,
      fundingError: null
    });
  }

  // 4) Fetch daily aggregated 8h funding rates for surviving perp-only pairs (under Binance's 500 req / 5 min limit)
  const tFund0 = Date.now();
  const fundingOut = fs.createWriteStream(FUNDING_FILE);
  const fundingGz = zlib.createGzip({ level: 6 });
  fundingGz.pipe(fundingOut);
  const reqBudget = { used: 0, cap: FUNDING_SOFT_REQ_CAP, hitLimit: false };
  const fundingStats = new Map<string, { coverage: 'complete' | 'partial' | 'missing'; days: number; rows: number; error: string | null }>();
  let fundWriteChain = Promise.resolve();

  console.log(`[stage-a] Surviving perp-only pairs to fetch daily 8h funding sums for: ${perpOnlySurvivors.length} (budget cap=${FUNDING_SOFT_REQ_CAP} reqs)`);
  // Sort largest median volume first so if budget ever caps, the most important pairs are guaranteed complete
  perpOnlySurvivors.sort((a, b) => b.medianQuoteVolUsd - a.medianQuoteVolUsd);
  let fundDone = 0;
  for (const pp of perpOnlySurvivors) {
    const startMs = pp.onboardDate ? Date.parse(`${pp.onboardDate}T00:00:00Z`) : START_2018_MS;
    if (reqBudget.hitLimit) {
      fundingStats.set(pp.symbol, { coverage: 'missing', days: 0, rows: 0, error: 'budget_cap_reached' });
      continue;
    }
    const fRes = await fetchDailyFundingForPerp(pp.symbol, Math.max(START_2018_MS, startMs), reqBudget);
    const days = Object.keys(fRes.daily).length;
    const cov: 'complete' | 'partial' | 'missing' = fRes.complete && days > 0 ? 'complete' : days > 0 ? 'partial' : 'missing';
    fundingStats.set(pp.symbol, { coverage: cov, days, rows: fRes.rows, error: fRes.error });
    if (days > 0) {
      fundWriteChain = fundWriteChain.then(() =>
        writeGzipLine(fundingGz, {
          symbol: pp.symbol,
          status: pp.status,
          coverage: cov,
          days,
          rows: fRes.rows,
          daily: fRes.daily
        })
      );
      await fundWriteChain;
    }
    fundDone++;
    if (fundDone % 25 === 0 || fundDone === perpOnlySurvivors.length) {
      console.log(`[stage-a]   Funding progress: ${fundDone}/${perpOnlySurvivors.length} (reqs used=${reqBudget.used}/${reqBudget.cap})`);
    }
    await sleep(60);
  }
  await fundWriteChain;
  await closeGzip(fundingGz, fundingOut);
  const fundingFetchSec = round((Date.now() - tFund0) / 1000, 1);

  for (const cp of canonicalPairs) {
    const fsRec = fundingStats.get(cp.symbol);
    if (fsRec) {
      cp.fundingCoverage = fsRec.coverage;
      cp.fundingDays = fsRec.days;
      cp.fundingRows = fsRec.rows;
      cp.fundingError = fsRec.error;
    }
  }

  // 5) Aggregate reports (spot vs perp, listing year, status, year coverage, sensitivity)
  const survivors = canonicalPairs.filter((p) => p.passedFilter);
  const survivorsByCategory: Record<string, number> = { both_using_spot: 0, spot_only: 0, perp_only: 0, spot_fallback_to_perp: 0 };
  const survivorsByStatus: Record<string, number> = { trading: 0, delisted_break_or_settling: 0 };
  const survivorsByListingYear: Record<string, { total: number; spot: number; perp: number; trading: number; delisted: number }> = {};
  const yearCoverageCanonical: Record<string, number> = {};
  const fundingCoverageCounts: Record<string, number> = {};

  for (let y = 2018; y <= 2026; y++) yearCoverageCanonical[String(y)] = 0;

  for (const p of survivors) {
    if (p.venueCategory === 'both' && p.canonicalVenue === 'spot') survivorsByCategory.both_using_spot++;
    else if (p.venueCategory === 'both' && p.canonicalVenue === 'perp') survivorsByCategory.spot_fallback_to_perp++;
    else if (p.venueCategory === 'spot_only') survivorsByCategory.spot_only++;
    else survivorsByCategory.perp_only++;

    if (p.isDelistedOnCanonical) survivorsByStatus.delisted_break_or_settling++;
    else survivorsByStatus.trading++;

    const ly = p.listingYear ? String(p.listingYear) : 'unknown';
    if (!survivorsByListingYear[ly]) survivorsByListingYear[ly] = { total: 0, spot: 0, perp: 0, trading: 0, delisted: 0 };
    survivorsByListingYear[ly].total++;
    if (p.canonicalVenue === 'spot') survivorsByListingYear[ly].spot++;
    else survivorsByListingYear[ly].perp++;
    if (p.isDelistedOnCanonical) survivorsByListingYear[ly].delisted++;
    else survivorsByListingYear[ly].trading++;

    const firstY = p.canonicalVenue === 'spot' ? Number((p.spotFirstDate ?? '9999').slice(0, 4)) : Number((p.perpFirstDate ?? '9999').slice(0, 4));
    const lastY = p.canonicalVenue === 'spot' ? Number((p.spotLastDate ?? '0').slice(0, 4)) : Number((p.perpLastDate ?? '0').slice(0, 4));
    for (let y = Math.max(2018, firstY); y <= Math.min(2026, lastY); y++) {
      yearCoverageCanonical[String(y)]++;
    }

    inc(fundingCoverageCounts, p.fundingCoverage);
  }

  // Also listing-year breakdown for single-venue passing sets (spotPassing, perpPassing)
  const spotPassingByYear: Record<string, number> = {};
  const perpPassingByYear: Record<string, number> = {};
  for (const r of spotPassing) inc(spotPassingByYear, String(r.listingYear ?? 'unknown'));
  for (const r of perpPassing) inc(perpPassingByYear, String(r.listingYear ?? 'unknown'));

  // Filter sensitivity table (canonical crypto-eligible pairs with >= 365 bars)
  const sensitivity: Record<string, number> = {};
  for (const thr of [250_000, 500_000, 1_000_000, 2_000_000, 5_000_000, 10_000_000]) {
    let cnt = 0;
    for (const sym of allSymbols) {
      const sp = spotMap.get(sym) ?? null;
      const pp = perpMap.get(sym) ?? null;
      const spOk =
        sp &&
        classifyExclusion(sp.symbol, sp.baseAsset, sp.status, tradifiBases) === null &&
        sp.bars >= MIN_BARS_FILTER &&
        sp.medianQuoteVolUsd >= thr;
      const ppOk =
        pp &&
        classifyExclusion(pp.symbol, pp.baseAsset, pp.status, tradifiBases) === null &&
        pp.bars >= MIN_BARS_FILTER &&
        pp.medianQuoteVolUsd >= thr;
      if (spOk || ppOk) cnt++;
    }
    sensitivity[`median_qv_gte_${thr}`] = cnt;
  }

  // Trading-only vs Delisted breakdown
  const spotDelistedWithBars = spotResults.filter((r) => r.status !== 'TRADING' && r.bars > 0).length;
  const spotDelistedNoBars = spotResults.filter((r) => r.status !== 'TRADING' && r.bars === 0).length;
  const perpDelistedWithBars = perpResults.filter((r) => r.status !== 'TRADING' && r.bars > 0).length;
  const perpDelistedNoBars = perpResults.filter((r) => r.status !== 'TRADING' && r.bars === 0).length;
  const spotTradingWithBars = spotResults.filter((r) => r.status === 'TRADING' && r.bars > 0).length;
  const perpTradingWithBars = perpResults.filter((r) => r.status === 'TRADING' && r.bars > 0).length;

  const spotSizeBytes = fs.statSync(SPOT_FILE).size;
  const perpSizeBytes = fs.statSync(PERP_FILE).size;
  const fundingSizeBytes = fs.statSync(FUNDING_FILE).size;
  const totalFetchSec = round((Date.now() - tStart) / 1000, 1);

  const manifest = {
    stage: 'Stage A — Expanded Universe Dataset',
    generatedAt: new Date().toISOString(),
    researchOnly: true,
    dataFloor: '2018-01-01T00:00:00Z (strict NO 2017, consistent with Stage 3.5)',
    fetchTimeSeconds: {
      total: totalFetchSec,
      spotKlines: spotFetchSec,
      perpKlines: perpFetchSec,
      perpOnlyFunding: fundingFetchSec
    },
    apiEndpoints: {
      spotExchangeInfo: 'https://api.binance.com/api/v3/exchangeInfo',
      spotKlines1d: 'https://api.binance.com/api/v3/klines?interval=1d',
      fapiExchangeInfo: 'https://fapi.binance.com/fapi/v1/exchangeInfo',
      fapiKlines1d: 'https://fapi.binance.com/fapi/v1/klines?interval=1d',
      fapiFundingRate: 'https://fapi.binance.com/fapi/v1/fundingRate'
    },
    files: {
      spotD1: { path: 'data/stage_a/spot_d1.ndjson.gz', bytes: spotSizeBytes, mb: round(spotSizeBytes / 1024 / 1024, 2) },
      perpD1: { path: 'data/stage_a/perp_d1.ndjson.gz', bytes: perpSizeBytes, mb: round(perpSizeBytes / 1024 / 1024, 2) },
      perpOnlyFundingDaily: {
        path: 'data/stage_a/perp_only_funding_daily.ndjson.gz',
        bytes: fundingSizeBytes,
        mb: round(fundingSizeBytes / 1024 / 1024, 2)
      },
      manifest: { path: 'data/stage_a/manifest.json' }
    },
    rawExchangeCounts: {
      spotUsdtTotal: allSpotUsdt.length,
      spotStatusCounts,
      spotTradingWithBars,
      spotDelistedBreakWithBars: spotDelistedWithBars,
      spotDelistedBreakNoBars: spotDelistedNoBars,
      spotTotalBarsFetched: spotResults.reduce((s, r) => s + r.bars, 0),
      spotFetchErrors: spotResults.filter((r) => r.error !== null).length,
      fapiUsdtTotal: allFapiUsdt.length,
      fapiExcludedTradifiPerpetual: tradifiPerps.length,
      fapiExcludedDeliveryContracts: deliveryContracts.length,
      perpUsdtTotal: allPerpUsdt.length,
      perpStatusCounts,
      perpTradingWithBars,
      perpDelistedSettlingWithBars: perpDelistedWithBars,
      perpDelistedSettlingNoBars: perpDelistedNoBars,
      perpTotalBarsFetched: perpResults.reduce((s, r) => s + r.bars, 0),
      perpFetchErrors: perpResults.filter((r) => r.error !== null).length,
      uniqueSymbolsAcrossSpotAndPerp: allSymbols.length
    },
    filterSpec: {
      minDailyBars: MIN_BARS_FILTER,
      minMedianDailyQuoteVolUsd: MIN_MEDIAN_QV_FILTER,
      volumeBasis: 'Median daily quoteVolume across each pair’s active fetched daily bars (fair to delisted BREAK/SETTLING pairs without penalizing post-delist $0 volume).',
      exclusions: [
        'Non-PERPETUAL fapi contracts (TRADIFI_PERPETUAL equities/commodities/FX, CURRENT_QUARTER, NEXT_QUARTER)',
        'PENDING_TRADING contracts',
        'Stablecoins, fiat pairs, wrapped BTC/ETH, gold tokens (EXCLUDED_BASES)',
        'Leveraged tokens (UP/DOWN/BULL/BEAR suffixes)',
        'Tokenized equities/ETFs (EXCLUDED_STOCK_BASES + spot *B matching TRADIFI_PERPETUAL base assets)'
      ],
      sensitivityMedianQuoteVolAt365d: sensitivity
    },
    survivorshipBiasDisclosure:
      'Binance still retains BREAK spot pairs (262) and SETTLING perpetual pairs (141) in exchangeInfo and serves their historical daily klines, so those are included here to reduce survivorship bias materially. However, ANY pair completely purged from Binance exchangeInfo, migrated/renamed without legacy ticker continuity, or whose historical bars were truncated is NOT present. Treat Stage C results on 2018–2021 especially as carrying residual survivorship bias and inspect trading-only vs delisted-included slices separately.',
    fundingTreatmentDecision: {
      policy: 'HYBRID: Spot-primary (zero funding) for dual-listed pairs; actual daily aggregated 8h funding rates fetched for surviving perp-only pairs.',
      rationale:
        'Binance spot pairs carry zero funding cost, so dual-listed symbols use Spot 1d as the canonical series (eliminating funding approximation error for spot-long strategies), while Perp 1d is archived alongside for cross-checks. For surviving perp-only pairs (no qualifying Binance Spot listing), funding is a real holding cost/return; we fetch actual historical 8h funding rates from fapi/v1/fundingRate, aggregate them to UTC daily sums (sumRate, count, minRate, maxRate), and store them in perp_only_funding_daily.ndjson.gz under a 450-request cap (below Binance’s 500/5min IP limit). Pairs with missing/partial funding coverage are flagged explicitly — never silently treated as zero funding.',
      perpOnlySurvivorsCount: perpOnlySurvivors.length,
      fundingRequestsUsed: reqBudget.used,
      fundingBudgetCap: reqBudget.cap,
      fundingHitRateLimitOrCap: reqBudget.hitLimit,
      fundingCoverageCounts
    },
    filteredSummary: {
      spotPassingCount: spotPassing.length,
      spotRejectReasons,
      perpPassingCount: perpPassing.length,
      perpRejectReasons,
      canonicalSurvivorsTotal: survivors.length,
      canonicalRejectReasons,
      survivorsByCategory,
      survivorsByStatus,
      survivorsByListingYear,
      spotPassingByListingYear: spotPassingByYear,
      perpPassingByListingYear: perpPassingByYear,
      yearCoverageCanonical
    },
    pairs: canonicalPairs
  };

  fs.writeFileSync(MANIFEST_FILE, JSON.stringify(manifest, null, 2));
  const manifestSizeBytes = fs.statSync(MANIFEST_FILE).size;
  const totalBytes = spotSizeBytes + perpSizeBytes + fundingSizeBytes + manifestSizeBytes;

  console.log('\n=== STAGE A SUMMARY ===');
  console.log(`Fetch time: ${totalFetchSec}s (spot ${spotFetchSec}s, perp ${perpFetchSec}s, funding ${fundingFetchSec}s)`);
  console.log(`Storage: spot=${round(spotSizeBytes/1024/1024,2)}MB, perp=${round(perpSizeBytes/1024/1024,2)}MB, funding=${round(fundingSizeBytes/1024/1024,2)}MB, manifest=${round(manifestSizeBytes/1024/1024,2)}MB | TOTAL=${round(totalBytes/1024/1024,2)}MB`);
  console.log(`Raw pairs: spot=${allSpotUsdt.length} (${spotTradingWithBars} trading w/ bars, ${spotDelistedWithBars} BREAK w/ bars), perp=${allPerpUsdt.length} (${perpTradingWithBars} trading w/ bars, ${perpDelistedWithBars} SETTLING w/ bars)`);
  console.log(`Passing (>=${MIN_BARS_FILTER}d, median QV >=$${MIN_MEDIAN_QV_FILTER.toLocaleString()}): spot=${spotPassing.length}, perp=${perpPassing.length}, canonical unique=${survivors.length}`);
  console.log('Canonical breakdown:', JSON.stringify(survivorsByCategory));
  console.log('Canonical status:', JSON.stringify(survivorsByStatus));
  console.log('Funding coverage:', JSON.stringify(fundingCoverageCounts), `(reqs ${reqBudget.used}/${reqBudget.cap}, hitCap=${reqBudget.hitLimit})`);
  console.log('Year coverage (canonical):', JSON.stringify(yearCoverageCanonical));
  console.log('Saved manifest to:', MANIFEST_FILE);
}

main().catch((err) => {
  console.error('[stage-a] Fatal:', err);
  process.exit(1);
});
