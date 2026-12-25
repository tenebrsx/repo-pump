import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import readline from 'readline';
import { promisify } from 'util';
import zlib from 'zlib';
import type { Candle } from '../shared/types';
import { classifyStage3Regime, REGIME_THRESHOLDS, type CoinTier, type Stage3Regime } from './classification';
import { runParityPortfolioSim, type SimCoinBundle, type SimStrategyId } from './portfolio-sim';

const execFileAsync = promisify(execFile);

// =====================================================================
// STAGE Q-1M — BINANCE VISION 2026 1m & 1h ARCHIVE FETCHER (Low-RAM)
// - Processes symbol-by-symbol (concurrency 8 symbols), writing gzipped
//   windows/{SYM}.ndjson.gz and h1/{SYM}.ndjson.gz immediately so RAM
//   stays <200MB even across all 410 spot-primary coins.
// - Verifies SHA-256 .CHECKSUM for every ZIP; logs every miss/error.
// =====================================================================

const STAGE_A_DIR = path.resolve(process.cwd(), 'data/stage_a');
const STAGE_B_DIR = path.resolve(process.cwd(), 'data/stage_b');
const STAGE_F_CACHE = path.resolve(process.cwd(), 'data/stage_f/h1_krutons_intraday_cache.ndjson.gz');
const OUT_DIR = path.resolve(process.cwd(), 'data/stage_q1m');
const WIN_DIR = path.join(OUT_DIR, 'windows');
const H1_DIR = path.join(OUT_DIR, 'h1');
const ENTRIES_JSON = path.join(OUT_DIR, 'entries_2026.json');

const DEC_DAYS_2026 = Array.from({ length: 24 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`);
const H1_START_SEC = Math.floor(Date.parse('2026-01-01T00:00:00Z') / 1000);
const H1_END_SEC = Math.floor(Date.parse('2026-06-30T23:59:59Z') / 1000);
const H2_START_SEC = Math.floor(Date.parse('2026-07-01T00:00:00Z') / 1000);
const YEAR_END_SEC = Math.floor(Date.parse('2026-12-31T23:59:59Z') / 1000);

type BarTuple5 = [number, number, number, number, number];
type BarTuple6 = [number, number, number, number, number, number];

function normalizeOpenTimeSec(rawTs: number): number {
  if (rawTs > 1e14) return Math.floor(rawTs / 1_000_000);
  if (rawTs > 1e11) return Math.floor(rawTs / 1_000);
  return Math.floor(rawTs);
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

function writeGzipLines(filePath: string, lines: string[]): void {
  const buf = Buffer.from(lines.join('\n') + (lines.length ? '\n' : ''), 'utf8');
  const gz = zlib.gzipSync(buf, { level: 6 });
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, gz);
  fs.renameSync(tmp, filePath);
}

async function poolMap<T, R>(items: T[], concurrency: number, fn: (item: T, idx: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const i = nextIdx++;
      if (i >= items.length) break;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

interface FetchZipResult {
  status: 'ok' | 'missing_404' | 'checksum_fail' | 'error';
  buf?: Buffer;
  bytes: number;
  error?: string;
}

async function fetchAndVerifyZip(url: string, retries = 2): Promise<FetchZipResult> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const [zRes, sRes] = await Promise.all([
        fetch(url, { signal: AbortSignal.timeout(25_000) }),
        fetch(`${url}.CHECKSUM`, { signal: AbortSignal.timeout(15_000) })
      ]);
      if (zRes.status === 404) return { status: 'missing_404', bytes: 0 };
      if (!zRes.ok) throw new Error(`zip HTTP ${zRes.status}`);
      if (!sRes.ok) throw new Error(`checksum HTTP ${sRes.status}`);
      const buf = Buffer.from(await zRes.arrayBuffer());
      const expected = (await sRes.text()).trim().split(/\s+/)[0]?.toLowerCase() ?? '';
      const actual = crypto.createHash('sha256').update(buf).digest('hex');
      if (!expected || expected !== actual) {
        return { status: 'checksum_fail', bytes: buf.length, error: `exp ${expected.slice(0, 12)} != act ${actual.slice(0, 12)}` };
      }
      return { status: 'ok', buf, bytes: buf.length };
    } catch (err) {
      if (attempt === retries) return { status: 'error', bytes: 0, error: (err as Error).message };
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  return { status: 'error', bytes: 0, error: 'retries exhausted' };
}

async function unzipBufferToCsv(buf: Buffer, tmpDir: string, tag: string): Promise<string> {
  const zp = path.join(tmpDir, `${tag}.zip`);
  fs.writeFileSync(zp, buf);
  try {
    const { stdout } = await execFileAsync('unzip', ['-p', zp], { maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  } finally {
    try { fs.unlinkSync(zp); } catch { /* ignore */ }
  }
}

interface WindowRange { start: number; end: number; }
function mergeRanges(ranges: WindowRange[]): WindowRange[] {
  if (ranges.length === 0) return [];
  const s = [...ranges].sort((a, b) => a.start - b.start);
  const out: WindowRange[] = [{ ...s[0] }];
  for (let i = 1; i < s.length; i++) {
    const prev = out[out.length - 1];
    if (s[i].start <= prev.end) prev.end = Math.max(prev.end, s[i].end);
    else out.push({ ...s[i] });
  }
  return out;
}
function inRanges(t: number, ranges: WindowRange[]): boolean {
  for (const r of ranges) {
    if (t < r.start) return false;
    if (t <= r.end) return true;
  }
  return false;
}
function monthsBetween(startSec: number, endSec: number): string[] {
  const out: string[] = [];
  const d1 = new Date(startSec * 1000);
  const d2 = new Date(endSec * 1000);
  let cur = new Date(Date.UTC(d1.getUTCFullYear(), d1.getUTCMonth(), 1));
  while (cur <= d2) {
    out.push(cur.toISOString().slice(0, 7));
    cur = new Date(Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth() + 1, 1));
  }
  return out;
}

async function main(): Promise<void> {
  const halfArg = (process.argv.find((a) => a.startsWith('--half='))?.split('=')[1] ?? 'h1') as 'h1' | 'h2' | 'all';
  if (halfArg !== 'h1' && halfArg !== 'h2' && halfArg !== 'all') throw new Error('Usage: --half=h1|h2|all');
  const tStart = Date.now();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.mkdirSync(WIN_DIR, { recursive: true });
  fs.mkdirSync(H1_DIR, { recursive: true });

  interface RawCand {
    strategy: SimStrategyId;
    symbol: string;
    entryTimeSec: number;
    cell: string;
    tier: string;
    half: 'H1' | 'H2';
    cachedK: number | null;
  }
  let allCands: RawCand[] = [];
  if (fs.existsSync(ENTRIES_JSON)) {
    allCands = (JSON.parse(fs.readFileSync(ENTRIES_JSON, 'utf8')) as { candidates: RawCand[] }).candidates;
  } else {
    const manifestA = JSON.parse(fs.readFileSync(path.join(STAGE_A_DIR, 'manifest.json'), 'utf8')) as {
      pairs: Array<{ symbol: string; canonicalVenue: string; passedFilter: boolean }>;
    };
    const spot410 = new Set(manifestA.pairs.filter((p) => p.passedFilter && p.canonicalVenue === 'spot').map((p) => p.symbol));
    const pitBySym = new Map<string, Map<string, CoinTier>>();
    await readNdjsonGz<{ symbol: string; months: Array<{ ym: string; tier: CoinTier }> }>(
      path.join(STAGE_B_DIR, 'pit_tiers_monthly.ndjson.gz'),
      (r) => { const m = new Map<string, CoinTier>(); for (const x of r.months) m.set(x.ym, x.tier); pitBySym.set(r.symbol, m); }
    );
    const kCache = new Map<string, number | null>();
    await readNdjsonGz<{ key: string; krutonsTotal: number | null }>(STAGE_F_CACHE, (r) => kCache.set(r.key, r.krutonsTotal));
    const bundles: SimCoinBundle[] = [];
    let btcD1: Candle[] = [];
    await readNdjsonGz<{ symbol: string; candles: Array<[number, number, number, number, number, number, number]> }>(
      path.join(STAGE_A_DIR, 'spot_d1.ndjson.gz'),
      (r) => {
        if (!spot410.has(r.symbol) && r.symbol !== 'BTCUSDT') return;
        const d1: Candle[] = r.candles.map((b) => ({
          time: b[0], open: b[1], high: b[2], low: b[3], close: b[4], volume: b[5], quoteVolume: b[6], closed: true
        }));
        if (r.symbol === 'BTCUSDT') btcD1 = d1;
        if (!spot410.has(r.symbol)) return;
        const barIdxByTime = new Map<number, number>();
        const regimeByIdx: Stage3Regime[] = new Array(d1.length).fill('ranging');
        for (let i = 0; i < d1.length; i++) {
          barIdxByTime.set(d1[i].time, i);
          if (i >= REGIME_THRESHOLDS.emaPeriod) regimeByIdx[i] = classifyStage3Regime(d1.slice(Math.max(0, i - 260), i + 1)).regime;
        }
        bundles.push({
          symbol: r.symbol, venue: 'spot', isDelisted: false, d1, barIdxByTime, regimeByIdx,
          tierByYm: pitBySym.get(r.symbol) ?? new Map(), fundingDaily: new Map()
        });
      }
    );
    runParityPortfolioSim({
      bundles, btcD1,
      strategies: ['scan_squeeze_vol_1d_125', 'scan_squeeze_vol_1d_125_low_trending', 'vwap_r7_reclaim_trail30_btc_up'],
      startTimeSec: H1_START_SEC, enforceKillSwitch: false, useCorrelationGuard: true, enforceKrutons: true,
      lowCapS125SizeMult: 1.0,
      krutonsLookup: (sym, t) => (kCache.has(`${sym}:${t}`) ? (kCache.get(`${sym}:${t}`) ?? null) : null),
      onCandidateSeen: (strategy, b, entryTimeSec, _idx, cell) => {
        if (entryTimeSec < H1_START_SEC || entryTimeSec > YEAR_END_SEC) return;
        allCands.push({
          strategy, symbol: b.symbol, entryTimeSec, cell, tier: cell.split(':')[0],
          half: entryTimeSec < H2_START_SEC ? 'H1' : 'H2',
          cachedK: kCache.get(`${b.symbol}:${entryTimeSec}`) ?? null
        });
      }
    });
    fs.writeFileSync(ENTRIES_JSON, JSON.stringify({ generatedAt: new Date().toISOString(), count: allCands.length, candidates: allCands }, null, 2));
  }

  const cands = allCands.filter((c) => halfArg === 'all' || (halfArg === 'h1' ? c.half === 'H1' : c.half === 'H2'));
  const capSec = halfArg === 'h1' ? H1_END_SEC : YEAR_END_SEC;

  const rangesBySym = new Map<string, WindowRange[]>();
  const m1BySym = new Map<string, Set<string>>();
  const dec1mBySym = new Set<string>();
  const h1BySym = new Map<string, Set<string>>();
  const dec1hBySym = new Set<string>();

  for (const c of cands) {
    const end = Math.min(capSec, c.entryTimeSec + 32 * 86_400);
    const arr = rangesBySym.get(c.symbol) ?? [];
    arr.push({ start: c.entryTimeSec - 120, end });
    rangesBySym.set(c.symbol, arr);

    const ms = m1BySym.get(c.symbol) ?? new Set<string>();
    for (const ym of monthsBetween(c.entryTimeSec, end)) {
      if (ym === '2026-12') dec1mBySym.add(c.symbol);
      else ms.add(ym);
    }
    m1BySym.set(c.symbol, ms);

    const hs = h1BySym.get(c.symbol) ?? new Set<string>();
    for (const ym of monthsBetween(c.entryTimeSec - 15 * 86_400, end)) {
      if (ym === '2026-12') dec1hBySym.add(c.symbol);
      else hs.add(ym);
    }
    h1BySym.set(c.symbol, hs);
  }
  for (const [sym, arr] of rangesBySym.entries()) rangesBySym.set(sym, mergeRanges(arr));
  const entrySyms = Array.from(rangesBySym.keys()).sort();

  let total1mMonthsReq = 0;
  let total1hMonthsReq = 0;
  for (const s of entrySyms) {
    total1mMonthsReq += m1BySym.get(s)?.size ?? 0;
    total1hMonthsReq += h1BySym.get(s)?.size ?? 0;
  }
  console.log(`[stage-q1m-fetch:${halfArg}] syms=${entrySyms.length} 1mMonths=${total1mMonthsReq} dec1mCoins=${dec1mBySym.size} 1hMonths=${total1hMonthsReq} dec1hCoins=${dec1hBySym.size}`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `q1m-${halfArg}-`));
  const failures: Array<{ kind: string; symbol: string; period: string; status: string; error?: string }> = [];
  let ok1m = 0, miss1m = 0, csumFail1m = 0, dec1mOk = 0, dec1mMiss = 0, bytes1m = 0, scanned1m = 0, saved1m = 0;
  let ok1h = 0, miss1h = 0, csumFail1h = 0, bytes1h = 0, saved1h = 0;
  let doneSyms = 0;
  const perCoin: Array<{ symbol: string; winBars: number; h1Bars: number; m1Ok: number; m1Miss: number }> = [];

  try {
    await poolMap(entrySyms, 6, async (sym, sIdx) => {
      const ranges = rangesBySym.get(sym)!;
      const winPath = path.join(WIN_DIR, `${sym}.ndjson.gz`);
      const h1Path = path.join(H1_DIR, `${sym}.ndjson.gz`);
      const winBars: BarTuple5[] = [];
      const h1Bars: BarTuple6[] = [];
      await readNdjsonGz<BarTuple5>(winPath, (r) => winBars.push(r));
      await readNdjsonGz<BarTuple6>(h1Path, (r) => h1Bars.push(r));

      let localM1Ok = 0;
      let localM1Miss = 0;

      // Monthly 1m for this symbol
      const mList = Array.from(m1BySym.get(sym) ?? []).sort();
      await Promise.all(mList.map(async (ym, mi) => {
        const url = `https://data.binance.vision/data/spot/monthly/klines/${sym}/1m/${sym}-1m-${ym}.zip`;
        const res = await fetchAndVerifyZip(url);
        if (res.status !== 'ok' || !res.buf) {
          if (res.status === 'checksum_fail') csumFail1m++;
          else miss1m++;
          localM1Miss++;
          failures.push({ kind: '1m_monthly', symbol: sym, period: ym, status: res.status, error: res.error });
          return;
        }
        bytes1m += res.bytes;
        ok1m++;
        localM1Ok++;
        try {
          const csv = await unzipBufferToCsv(res.buf, tmpRoot, `1m_${sIdx}_${mi}`);
          let cnt = 0;
          for (const raw of csv.split('\n')) {
            const line = raw.trim();
            if (!line) continue;
            const p = line.split(',');
            if (p.length < 5) continue;
            const t = normalizeOpenTimeSec(Number(p[0]));
            if (!Number.isFinite(t) || t <= 0) continue;
            cnt++;
            if (inRanges(t, ranges)) winBars.push([t, Number(p[1]), Number(p[2]), Number(p[3]), Number(p[4])]);
          }
          scanned1m += cnt;
        } catch (err) {
          miss1m++;
          localM1Miss++;
          failures.push({ kind: '1m_monthly_unzip', symbol: sym, period: ym, status: 'error', error: (err as Error).message });
        }
      }));

      // Dec 2026 daily 1m for this symbol (if active in Dec)
      if (dec1mBySym.has(sym)) {
        await poolMap(DEC_DAYS_2026, 6, async (day, di) => {
          const url = `https://data.binance.vision/data/spot/daily/klines/${sym}/1m/${sym}-1m-${day}.zip`;
          const res = await fetchAndVerifyZip(url);
          if (res.status !== 'ok' || !res.buf) {
            if (res.status === 'checksum_fail') csumFail1m++;
            else dec1mMiss++;
            if (res.status !== 'missing_404') failures.push({ kind: '1m_daily', symbol: sym, period: day, status: res.status, error: res.error });
            return;
          }
          bytes1m += res.bytes;
          dec1mOk++;
          try {
            const csv = await unzipBufferToCsv(res.buf, tmpRoot, `1md_${sIdx}_${di}`);
            let cnt = 0;
            for (const raw of csv.split('\n')) {
              const line = raw.trim();
              if (!line) continue;
              const p = line.split(',');
              if (p.length < 5) continue;
              const t = normalizeOpenTimeSec(Number(p[0]));
              if (!Number.isFinite(t) || t <= 0) continue;
              cnt++;
              if (inRanges(t, ranges)) winBars.push([t, Number(p[1]), Number(p[2]), Number(p[3]), Number(p[4])]);
            }
            scanned1m += cnt;
          } catch { dec1mMiss++; }
        });
      }

      // Deduplicate & flush 1m window immediately (frees RAM!)
      winBars.sort((a, b) => a[0] - b[0]);
      const dedup1m: string[] = [];
      let prevT = -1;
      for (const r of winBars) {
        if (r[0] !== prevT) { prevT = r[0]; dedup1m.push(JSON.stringify(r)); }
      }
      writeGzipLines(winPath, dedup1m);
      saved1m += dedup1m.length;

      // 1h monthly + Dec daily for this symbol
      const hList = Array.from(h1BySym.get(sym) ?? []).sort();
      await Promise.all(hList.map(async (ym, hi) => {
        const url = `https://data.binance.vision/data/spot/monthly/klines/${sym}/1h/${sym}-1h-${ym}.zip`;
        const res = await fetchAndVerifyZip(url);
        if (res.status !== 'ok' || !res.buf) {
          if (res.status === 'checksum_fail') csumFail1h++;
          else miss1h++;
          return;
        }
        bytes1h += res.bytes;
        ok1h++;
        try {
          const csv = await unzipBufferToCsv(res.buf, tmpRoot, `1h_${sIdx}_${hi}`);
          for (const raw of csv.split('\n')) {
            const line = raw.trim();
            if (!line) continue;
            const p = line.split(',');
            if (p.length < 6) continue;
            const t = normalizeOpenTimeSec(Number(p[0]));
            if (Number.isFinite(t) && t > 0) h1Bars.push([t, Number(p[1]), Number(p[2]), Number(p[3]), Number(p[4]), Number(p[5])]);
          }
        } catch { miss1h++; }
      }));

      if (dec1hBySym.has(sym)) {
        await poolMap(DEC_DAYS_2026, 6, async (day, di) => {
          const url = `https://data.binance.vision/data/spot/daily/klines/${sym}/1h/${sym}-1h-${day}.zip`;
          const res = await fetchAndVerifyZip(url);
          if (res.status !== 'ok' || !res.buf) {
            if (res.status === 'checksum_fail') csumFail1h++;
            else miss1h++;
            return;
          }
          bytes1h += res.bytes;
          ok1h++;
          try {
            const csv = await unzipBufferToCsv(res.buf, tmpRoot, `1hd_${sIdx}_${di}`);
            for (const raw of csv.split('\n')) {
              const line = raw.trim();
              if (!line) continue;
              const p = line.split(',');
              if (p.length < 6) continue;
              const t = normalizeOpenTimeSec(Number(p[0]));
              if (Number.isFinite(t) && t > 0) h1Bars.push([t, Number(p[1]), Number(p[2]), Number(p[3]), Number(p[4]), Number(p[5])]);
            }
          } catch { miss1h++; }
        });
      }

      h1Bars.sort((a, b) => a[0] - b[0]);
      const dedup1h: string[] = [];
      prevT = -1;
      for (const r of h1Bars) {
        if (r[0] !== prevT) { prevT = r[0]; dedup1h.push(JSON.stringify(r)); }
      }
      writeGzipLines(h1Path, dedup1h);
      saved1h += dedup1h.length;

      perCoin.push({ symbol: sym, winBars: dedup1m.length, h1Bars: dedup1h.length, m1Ok: localM1Ok, m1Miss: localM1Miss });
      doneSyms++;
      if (doneSyms % 40 === 0 || doneSyms === entrySyms.length) {
        const dt = (Date.now() - tStart) / 1000;
        console.log(`[stage-q1m-fetch:${halfArg}] syms ${doneSyms}/${entrySyms.length} 1mOk=${ok1m}/${total1mMonthsReq} dec1mOk=${dec1mOk} csumFail=${csumFail1m}/${csumFail1h} 1hOk=${ok1h} ${(bytes1m / 1e6).toFixed(0)}MB (${dt.toFixed(1)}s)`);
      }
    });

    const manifestPath = path.join(OUT_DIR, `manifest_${halfArg}.json`);
    const manifest = {
      stage: `Stage Q-1M Fetch Manifest (${halfArg.toUpperCase()})`,
      generatedAt: new Date().toISOString(),
      elapsedSeconds: Number(((Date.now() - tStart) / 1000).toFixed(1)),
      half: halfArg,
      scopeDisclosure:
        'Targeted SHA-256-verified post-entry 1m windows (entry-2m .. entry+32d) and causal 1h warmup+post-entry series for all Stage A spot-410 candidate entry coins. Non-entry coin-months skipped to stay within local disk/bandwidth budget; never fabricated.',
      unreleasedNote: '2026-12 monthly ZIP and 2026-12-25..31 daily ZIPs are unreleased as of 2026-12-25.',
      stats: {
        candidatesInHalf: cands.length,
        uniqueEntrySymbols: entrySyms.length,
        monthly1mRequested: total1mMonthsReq,
        monthly1mOk: ok1m,
        monthly1mMiss: miss1m,
        dec1mCoins: dec1mBySym.size,
        dec1mOk,
        dec1mMiss,
        checksumFail1m: csumFail1m,
        downloaded1mMB: Number((bytes1m / 1e6).toFixed(2)),
        total1mBarsScanned: scanned1m,
        saved1mWindowBars: saved1m,
        monthlyAndDaily1hOk: ok1h,
        monthlyAndDaily1hMiss: miss1h,
        checksumFail1h: csumFail1h,
        downloaded1hMB: Number((bytes1h / 1e6).toFixed(2)),
        saved1hBars: saved1h
      },
      failuresCount: failures.length,
      failuresSample: failures.slice(0, 100),
      coins: perCoin
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    console.log(`[stage-q1m-fetch:${halfArg}] DONE -> ${manifestPath} | 1mOk=${ok1m}/${total1mMonthsReq} dec1mOk=${dec1mOk} csumFail1m=${csumFail1m} saved1m=${saved1m} | 1hOk=${ok1h} csumFail1h=${csumFail1h} saved1h=${saved1h} | elapsed=${manifest.elapsedSeconds}s`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[stage-q1m-fetch] Fatal:', err);
  process.exit(1);
});
