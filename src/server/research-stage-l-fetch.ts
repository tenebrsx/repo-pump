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
import { atrLast, computeIndicators, round } from './indicators';
import { scoreKrutons } from './krutons';
import { evaluatePumpConfirmationE, isQualifyingPump15m, type Candle15m } from './stage-l-strategy';

const execFileAsync = promisify(execFile);

// =====================================================================
// STAGE L — STEP 1: BINANCE VISION 15m PERP ARCHIVE FETCH + AUDIT
// - Shortable universe = ALL canonical survivors with a USDT-margined
//   perp contract (perp-primary 201 + spot-primary-with-perp 336 = 537).
// - Spot-only (74) explicitly excluded — never invent a borrow.
// - Uses lossless 2-day H/L >= 14.5% daily bound ONLY to skip impossible
//   months (zero false negatives — guaranteed to catch every >=15% 15m pump).
// - Uses curl -Z --parallel-max 64 + SHA-256 .CHECKSUM verification.
// - Deletes raw ZIPs after each 12-symbol batch (low disk footprint).
// =====================================================================

const STAGE_A_DIR = path.resolve(process.cwd(), 'data/stage_a');
const OUT_DIR = path.resolve(process.cwd(), 'data/stage_l');
const OUT_CANDS_GZ = path.join(OUT_DIR, 'pump_candidates_15m.ndjson.gz');
const OUT_CANDS_TMP = path.join(OUT_DIR, 'pump_candidates_15m.ndjson');
const OUT_AUDIT = path.join(OUT_DIR, 'archive_audit_15m.json');

type BarTuple = [number, number, number, number, number, number, number];

export interface RawPumpCandidateRecord {
  id: string; // `${symbol}:${pTime}`
  symbol: string;
  canonicalVenue: 'spot' | 'perp';
  isDelisted: boolean;
  pTime: number; // Unix sec (open_time of P)
  eTime: number; // Unix sec (open_time of E)
  pBar: [number, number, number, number, number, number, number, number]; // [t,o,h,l,c,v,qv,tbqv]
  prevBar: [number, number, number, number, number, number, number, number];
  eBar: [number, number, number, number, number, number, number, number];
  forwardBars: Array<[number, number, number, number, number, number, number, number]>; // up to 12 bars starting at E+1 (time,o,h,l,c,v,qv,tbqv)
  pumpReturnPct: number;
  atr14BeforeP: number;
  kBeforeP: number | null; // strictly completed bars ending at P-1 (for Arm A)
  kBeforeE: number | null; // strictly completed bars ending at E (for Arms B & C)
  confirm: ReturnType<typeof evaluatePumpConfirmationE>;
  gapAdjacent: boolean; // true if P-1 -> P or P -> E has >900s gap
}

async function readNdjsonGz<T>(filePath: string, onLine: (obj: T) => void): Promise<void> {
  const rs = fs.createReadStream(filePath);
  const gz = zlib.createGunzip();
  const rl = readline.createInterface({ input: rs.pipe(gz), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    onLine(JSON.parse(line) as T);
  }
}

function normalizeTsSec(rawTs: number): number {
  if (rawTs > 1e14) return Math.floor(rawTs / 1_000_000);
  if (rawTs > 1e11) return Math.floor(rawTs / 1_000);
  return Math.floor(rawTs);
}

function prevYm(ym: string): string {
  const [y, m] = ym.split('-').map(Number);
  return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
}

function packBar(b: Candle15m): [number, number, number, number, number, number, number, number] {
  return [b.time, b.open, b.high, b.low, b.close, b.volume, b.quoteVolume, b.takerBuyQuoteVolume];
}

function parseFuturesCsv(csv: string): Candle15m[] {
  const out: Candle15m[] = [];
  const lines = csv.split(/\r?\n/);
  for (const line of lines) {
    if (!line) continue;
    const p = line.split(',');
    const rawOpen = Number(p[0]);
    if (!Number.isFinite(rawOpen) || rawOpen <= 0) continue; // skips header row
    const close = Number(p[4]);
    if (!Number.isFinite(close) || close <= 0) continue;
    out.push({
      time: normalizeTsSec(rawOpen),
      open: Number(p[1]),
      high: Number(p[2]),
      low: Number(p[3]),
      close,
      volume: Number(p[5]),
      quoteVolume: Number(p[7]),
      takerBuyQuoteVolume: Number(p[10]),
      closed: true
    });
  }
  return out;
}

async function downloadBatchCurl(
  tasks: Array<{ symbol: string; ym: string; zipPath: string; csPath: string }>,
  tmpCfgPath: string
): Promise<void> {
  if (tasks.length === 0) return;
  const lines: string[] = [];
  for (const t of tasks) {
    const url = `https://data.binance.vision/data/futures/um/monthly/klines/${t.symbol}/15m/${t.symbol}-15m-${t.ym}.zip`;
    lines.push(`url = "${url}"`);
    lines.push(`output = "${t.zipPath}"`);
    lines.push(`url = "${url}.CHECKSUM"`);
    lines.push(`output = "${t.csPath}"`);
  }
  fs.writeFileSync(tmpCfgPath, lines.join('\n'));
  try {
    // Allow individual 404s without aborting the batch
    await execFileAsync('curl', ['-sZ', '--parallel-max', '64', '--retry', '2', '--max-time', '25', '-K', tmpCfgPath], {
      maxBuffer: 4 * 1024 * 1024
    });
  } catch {
    // Individual failed/404 files are handled below by checking size & ZIP magic bytes
  }
}

function isZipBuffer(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

function scoreK15m(bars: Candle15m[], endIdxInclusive: number): number | null {
  const start = Math.max(0, endIdxInclusive - 259);
  const win = bars.slice(start, endIdxInclusive + 1);
  if (win.length < 40) return null;
  const last96 = win.slice(-96); // 24h on 15m
  const qv = last96.reduce((s, x) => s + (x.quoteVolume || 0), 0);
  const firstPx = last96[0]?.close ?? 0;
  const lastPx = last96[last96.length - 1]?.close ?? 0;
  const chg = firstPx > 0 ? ((lastPx - firstPx) / firstPx) * 100 : 0;
  // Historical candle fallback spreadBps=8 (explicitly disclosed; same convention as Stages F & K)
  const ind = computeIndicators(win as Candle[], { quoteVolume24h: qv, priceChange24h: chg, spreadBps: 8 });
  if (!ind) return null;
  return scoreKrutons(ind, DEFAULT_KRUTONS_WEIGHTS, 'momentum_breakout').total;
}

async function main(): Promise<void> {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const t0 = Date.now();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krutons-stagel-'));

  const manifest = JSON.parse(fs.readFileSync(path.join(STAGE_A_DIR, 'manifest.json'), 'utf8')) as {
    pairs: Array<{ symbol: string; canonicalVenue: 'spot' | 'perp' | null; passedFilter: boolean; isDelistedOnCanonical: boolean; perpFirstDate?: string | null }>;
  };
  const survivors = manifest.pairs.filter((p) => p.passedFilter && p.canonicalVenue);
  const survMap = new Map(survivors.map((p) => [p.symbol, p]));

  // Build lossless month list per shortable perp from perp_d1.ndjson.gz
  const monthsBySym = new Map<string, string[]>();
  const totalAllMonthsBySym = new Map<string, number>();
  const spotOnlyExcluded: string[] = [];
  const perpFound = new Set<string>();

  await readNdjsonGz<{ symbol: string; candles: BarTuple[] }>(path.join(STAGE_A_DIR, 'perp_d1.ndjson.gz'), (rec) => {
    if (!survMap.has(rec.symbol)) return;
    perpFound.add(rec.symbol);
    const bars = rec.candles;
    const allM = new Set<string>();
    const needM = new Set<string>();
    for (let i = 0; i < bars.length; i++) {
      const [t, , h, l] = bars[i];
      const dStr = new Date(t * 1000).toISOString();
      const ym = dStr.slice(0, 7);
      const dom = Number(dStr.slice(8, 10));
      allM.add(ym);
      const prevH = i > 0 ? bars[i - 1][2] : h;
      const prevL = i > 0 ? bars[i - 1][3] : l;
      const maxH = Math.max(h, prevH);
      const minL = Math.min(l, prevL);
      if (minL > 0 && maxH / minL - 1 >= 0.145) {
        needM.add(ym);
        if (dom <= 3) needM.add(prevYm(ym)); // ensure P-1 / ATR(14) / 260 bars before P across month boundary
      }
    }
    totalAllMonthsBySym.set(rec.symbol, allM.size);
    monthsBySym.set(rec.symbol, Array.from(needM).sort());
  });

  for (const p of survivors) {
    if (!perpFound.has(p.symbol)) spotOnlyExcluded.push(p.symbol);
  }

  const symList = Array.from(monthsBySym.keys()).sort();
  const totalNeededZips = symList.reduce((s, sym) => s + (monthsBySym.get(sym)?.length ?? 0), 0);
  const totalPossibleZips = symList.reduce((s, sym) => s + (totalAllMonthsBySym.get(sym) ?? 0), 0);
  console.log(`[stage-l-fetch] Shortable perp universe: ${symList.length} symbols (${spotOnlyExcluded.length} spot-only excluded, no borrow invented)`);
  console.log(`[stage-l-fetch] Lossless month filter: ${totalNeededZips}/${totalPossibleZips} symbol-months to fetch`);

  // Truncate temp output NDJSON
  const outStream = fs.createWriteStream(OUT_CANDS_TMP, { flags: 'w' });

  let zipsOk = 0;
  let zipsCsVerified = 0;
  let zipsCsFail = 0;
  let zipsMissing = 0;
  let totalGapBars = 0;
  let totalPumps = 0;
  let totalConfirmed = 0;
  let totalBars15m = 0;
  const csFailSample: string[] = [];
  const missingSample: string[] = [];

  const BATCH_SYMS = 12;
  try {
    for (let bi = 0; bi < symList.length; bi += BATCH_SYMS) {
      const batchSyms = symList.slice(bi, bi + BATCH_SYMS);
      const tasks: Array<{ symbol: string; ym: string; zipPath: string; csPath: string }> = [];
      for (const sym of batchSyms) {
        for (const ym of monthsBySym.get(sym) ?? []) {
          // Skip unreleased 2026-12 monthly ZIP cleanly (disclosed in audit)
          if (ym >= '2026-12') {
            zipsMissing++;
            if (missingSample.length < 30) missingSample.push(`${sym}:${ym} (unreleased_month)`);
            continue;
          }
          tasks.push({
            symbol: sym,
            ym,
            zipPath: path.join(tmpDir, `${sym}_${ym}.zip`),
            csPath: path.join(tmpDir, `${sym}_${ym}.CHECKSUM`)
          });
        }
      }

      const cfgPath = path.join(tmpDir, 'curl_batch.txt');
      await downloadBatchCurl(tasks, cfgPath);

      // Group downloaded tasks per symbol
      const bySym = new Map<string, typeof tasks>();
      for (const t of tasks) {
        const l = bySym.get(t.symbol) ?? [];
        l.push(t);
        bySym.set(t.symbol, l);
      }

      for (const sym of batchSyms) {
        const sTasks = bySym.get(sym) ?? [];
        const allBars: Candle15m[] = [];
        for (const t of sTasks) {
          if (!fs.existsSync(t.zipPath)) {
            zipsMissing++;
            if (missingSample.length < 30) missingSample.push(`${t.symbol}:${t.ym}`);
            continue;
          }
          const zipBuf = fs.readFileSync(t.zipPath);
          if (!isZipBuffer(zipBuf)) {
            zipsMissing++;
            if (missingSample.length < 30) missingSample.push(`${t.symbol}:${t.ym} (non_zip)`);
            try { fs.unlinkSync(t.zipPath); } catch { /* ignore */ }
            if (fs.existsSync(t.csPath)) try { fs.unlinkSync(t.csPath); } catch { /* ignore */ }
            continue;
          }

          // SHA-256 verification
          const shaActual = crypto.createHash('sha256').update(zipBuf).digest('hex').toLowerCase();
          if (fs.existsSync(t.csPath)) {
            const csTxt = fs.readFileSync(t.csPath, 'utf8').trim();
            const expected = csTxt.split(/\s+/)[0]?.toLowerCase() ?? '';
            if (/^[a-f0-9]{64}$/.test(expected)) {
              if (expected === shaActual) {
                zipsCsVerified++;
              } else {
                zipsCsFail++;
                if (csFailSample.length < 20) csFailSample.push(`${t.symbol}:${t.ym}`);
                try { fs.unlinkSync(t.zipPath); } catch { /* ignore */ }
                try { fs.unlinkSync(t.csPath); } catch { /* ignore */ }
                continue;
              }
            }
          }

          try {
            const { stdout } = await execFileAsync('unzip', ['-p', t.zipPath], { maxBuffer: 24 * 1024 * 1024 });
            const parsed = parseFuturesCsv(stdout);
            allBars.push(...parsed);
            zipsOk++;
          } catch {
            zipsMissing++;
            if (missingSample.length < 30) missingSample.push(`${t.symbol}:${t.ym} (unzip_err)`);
          } finally {
            try { fs.unlinkSync(t.zipPath); } catch { /* ignore */ }
            if (fs.existsSync(t.csPath)) try { fs.unlinkSync(t.csPath); } catch { /* ignore */ }
          }
        }

        if (allBars.length === 0) continue;
        allBars.sort((a, b) => a.time - b.time);
        // Deduplicate by open_time
        const dedup: Candle15m[] = [];
        for (const b of allBars) {
          if (dedup.length === 0 || dedup[dedup.length - 1].time !== b.time) dedup.push(b);
        }
        totalBars15m += dedup.length;

        // Track 15m gap bars inside contiguous months
        for (let i = 1; i < dedup.length; i++) {
          const dt = dedup[i].time - dedup[i - 1].time;
          if (dt > 900 && dt <= 86_400) totalGapBars += Math.round(dt / 900) - 1;
        }

        const meta = survMap.get(sym)!;
        for (let i = 1; i < dedup.length - 1; i++) {
          const prev = dedup[i - 1];
          const p = dedup[i];
          if (!isQualifyingPump15m(p, prev)) continue;
          const e = dedup[i + 1];
          const gapAdjacent = p.time - prev.time !== 900 || e.time - p.time !== 900;
          if (gapAdjacent) continue; // strict adjacent completed bars P-1, P, E

          // Wilder ATR(14) strictly from 15m bars BEFORE P (ending at P-1)
          const preStart = Math.max(0, i - 45);
          const preSlice = dedup.slice(preStart, i); // strictly < P
          const atr14BeforeP = preSlice.length >= 16 ? atrLast(preSlice, 14) : 0;

          const confirm = evaluatePumpConfirmationE(p, prev, e);
          const fwd: Array<[number, number, number, number, number, number, number, number]> = [];
          for (let k = i + 2; k < Math.min(dedup.length, i + 12); k++) {
            fwd.push(packBar(dedup[k]));
          }
          const kBeforeP = scoreK15m(dedup, i - 1);
          const kBeforeE = scoreK15m(dedup, i + 1);

          const rec: RawPumpCandidateRecord = {
            id: `${sym}:${p.time}`,
            symbol: sym,
            canonicalVenue: meta.canonicalVenue!,
            isDelisted: meta.isDelistedOnCanonical,
            pTime: p.time,
            eTime: e.time,
            pBar: packBar(p),
            prevBar: packBar(prev),
            eBar: packBar(e),
            forwardBars: fwd,
            pumpReturnPct: round((p.close / prev.close - 1) * 100, 3),
            atr14BeforeP: Number.isFinite(atr14BeforeP) ? atr14BeforeP : 0,
            kBeforeP,
            kBeforeE,
            confirm,
            gapAdjacent
          };
          outStream.write(`${JSON.stringify(rec)}\n`);
          totalPumps++;
          if (confirm.confirmed) totalConfirmed++;
        }
      }

      if ((bi + BATCH_SYMS) % 60 === 0 || bi + BATCH_SYMS >= symList.length) {
        const done = Math.min(bi + BATCH_SYMS, symList.length);
        const mins = ((Date.now() - t0) / 60_000).toFixed(1);
        console.log(
          `[stage-l-fetch] ${done}/${symList.length} syms (${mins}m) | zipsOk=${zipsOk} csOk=${zipsCsVerified} csFail=${zipsCsFail} miss=${zipsMissing} | pumps=${totalPumps} confirmed=${totalConfirmed}`
        );
      }
    }
  } finally {
    await new Promise<void>((res) => outStream.end(res));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Compress candidate file cleanly
  const rawBuf = fs.readFileSync(OUT_CANDS_TMP);
  const gzBuf = zlib.gzipSync(rawBuf, { level: 6 });
  fs.writeFileSync(OUT_CANDS_GZ, gzBuf);
  fs.unlinkSync(OUT_CANDS_TMP);

  const audit = {
    stage: 'Stage L — Step 1: 15m Perp Binance Vision Archive Audit',
    generatedAt: new Date().toISOString(),
    elapsedSeconds: round((Date.now() - t0) / 1000, 1),
    canonicalSurvivors: survivors.length,
    shortablePerpSymbols: symList.length,
    spotOnlyExcludedCount: spotOnlyExcluded.length,
    spotOnlyExcludedSymbols: spotOnlyExcluded,
    totalPossibleSymbolMonths: totalPossibleZips,
    losslessBoundSymbolMonths: totalNeededZips,
    zipsOk,
    zipsChecksumVerified: zipsCsVerified,
    zipsChecksumFailed: zipsCsFail,
    zipsMissingOrUnreleased: zipsMissing,
    checksumFailSample: csFailSample,
    missingSample,
    total15mBarsScanned: totalBars15m,
    total15mGapBarsWithinDay: totalGapBars,
    totalQualifyingPumps15Pct: totalPumps,
    totalConfirmed3Signal: totalConfirmed,
    candidateFileBytesGz: gzBuf.length,
    note: 'Spot-only coins (74) cannot be shorted without inventing a borrow and are excluded. Lossless 2-day H/L >= 14.5% daily bound skips only mathematically impossible months. Current unreleased month 2026-12 skipped plainly.'
  };
  fs.writeFileSync(OUT_AUDIT, JSON.stringify(audit, null, 2));
  console.log(`[stage-l-fetch] DONE in ${audit.elapsedSeconds}s | pumps=${totalPumps}, confirmed=${totalConfirmed}, gz=${(gzBuf.length / 1e6).toFixed(2)} MB -> ${OUT_CANDS_GZ}`);
}

main().catch((err) => {
  console.error('[stage-l-fetch] Fatal:', err);
  process.exit(1);
});
