import fs from 'fs';
import path from 'path';
import readline from 'readline';
import zlib from 'zlib';
import type { Candle } from '../shared/types';
import { DEFAULT_KRUTONS_WEIGHTS } from '../shared/types';
import { classifyStage3Regime, REGIME_THRESHOLDS, type CoinTier, type Stage3Regime } from './classification';
import { computeIndicators, round } from './indicators';
import { scoreKrutons } from './krutons';
import { runParityPortfolioSim, type SimCoinBundle, type SimStrategyId } from './portfolio-sim';

// =====================================================================
// STAGE H — STEP 3 (MR low_cap with MR-specific Krutons hint)
//         + STEP 4 (Liquidity: taker flow imbalance Execution Guard)
// Data source: data-api.binance.vision (official public Spot mirror;
//   fapi.binance.com returns HTTP 451 from this host — never bypassed).
// =====================================================================

const START_2018_MS = Date.parse('2018-01-01T00:00:00Z');
const START_2018_SEC = Math.floor(START_2018_MS / 1000);
const STAGE_A_DIR = path.resolve(process.cwd(), 'data/stage_a');
const STAGE_B_DIR = path.resolve(process.cwd(), 'data/stage_b');
const STAGE_F_CACHE = path.resolve(process.cwd(), 'data/stage_f/h1_krutons_intraday_cache.ndjson.gz');
const STAGE_F_RESULTS = path.resolve(process.cwd(), 'data/stage_f/stage_f_results.json');
const STAGE_H_DIR = path.resolve(process.cwd(), 'data/stage_h');
const MR_CACHE = path.join(STAGE_H_DIR, 'mr_h1_k_mr_hint_cache.ndjson.gz');
const FLOW_CANDS_FILE = path.join(STAGE_H_DIR, 'taker_flow_candidates.ndjson.gz');
const OUT_JSON = path.join(STAGE_H_DIR, 'mr_and_taker_flow_results.json');

type BarTuple = [number, number, number, number, number, number, number];

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function isoDate(tSec: number): string {
  return new Date(tSec * 1000).toISOString().slice(0, 10);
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

async function fetchSpotH1(symbol: string, endTimeMs: number): Promise<Candle[]> {
  const url = `https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=1h&limit=260&endTime=${endTimeMs}`;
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
      if (w >= 4800) await sleep(3500);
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
      await sleep(400 * (attempt + 1));
    }
  }
  return [];
}

async function fetchSpotD1TakerFlow(symbol: string): Promise<Map<string, { takerBuyQv: number; totalQv: number; imb: number }>> {
  const out = new Map<string, { takerBuyQv: number; totalQv: number; imb: number }>();
  let startTime = START_2018_MS;
  for (let page = 0; page < 5; page++) {
    const url = `https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=1d&startTime=${startTime}&limit=1000`;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      const w = Number(r.headers.get('x-mbx-used-weight-1m') ?? '0');
      if (r.status === 429 || r.status === 418) {
        await sleep(r.status === 418 ? 25_000 : 10_000);
        page--;
        continue;
      }
      if (!r.ok) break;
      const rows = (await r.json()) as Array<Array<string | number>>;
      if (w >= 4800) await sleep(3500);
      if (!Array.isArray(rows) || rows.length === 0) break;
      for (const x of rows) {
        const tSec = Math.floor(Number(x[0]) / 1000);
        if (tSec < START_2018_SEC) continue;
        const totalQv = Number(x[7]);
        const takerBuyQv = Number(x[10]); // Binance kline index 10 = taker buy quote asset volume
        if (Number.isFinite(totalQv) && totalQv > 0 && Number.isFinite(takerBuyQv)) {
          const imb = (2 * takerBuyQv - totalQv) / totalQv;
          out.set(isoDate(tSec), { takerBuyQv, totalQv, imb: round(imb, 4) });
        }
      }
      if (rows.length < 1000) break;
      const lastMs = Number(rows[rows.length - 1][0]);
      if (!Number.isFinite(lastMs) || lastMs <= startTime) break;
      startTime = lastMs + 86_400_000;
    } catch {
      break;
    }
  }
  return out;
}

function summarizeWithTop1(res: ReturnType<typeof runParityPortfolioSim>) {
  const byCoin = new Map<string, number>();
  for (const t of res.trades) byCoin.set(t.symbol, (byCoin.get(t.symbol) ?? 0) + t.netPnlUsd);
  const top1 = Array.from(byCoin.entries()).sort((a, b) => b[1] - a[1])[0] ?? null;
  const exTop1Usd = top1 ? round(res.totalNetUsd - top1[1], 2) : res.totalNetUsd;
  const { trades, equityCurveSamples: _eq, ...rest } = res;
  // 3-fold WF
  let wfPassed = 0;
  if (trades.length >= 3) {
    const sorted = [...trades].sort((a, b) => a.exitTime - b.exitTime);
    const minT = sorted[0].exitTime;
    const span = Math.max(1, sorted[sorted.length - 1].exitTime - minT);
    for (let f = 0; f < 3; f++) {
      const s = minT + (span * f) / 3;
      const e = minT + (span * (f + 1)) / 3;
      const sl = sorted.filter((x) => (f === 2 ? x.exitTime >= s && x.exitTime <= e : x.exitTime >= s && x.exitTime < e));
      const ep = sl.length ? sl.reduce((sum, x) => sum + x.netPnlPct, 0) / sl.length : 0;
      if (sl.length > 0 && ep > 0) wfPassed++;
    }
  }
  const valid = trades.length >= 20;
  const passed =
    valid &&
    rest.expectancyPct > 0 &&
    rest.profitFactor > 1 &&
    rest.isTrades > 0 &&
    rest.isExpPct > 0 &&
    rest.oosTrades > 0 &&
    rest.oosExpPct > 0 &&
    rest.fresh2426Trades > 0 &&
    rest.fresh2426ExpPct > 0;
  return {
    trades: trades.length,
    ...rest,
    top1Symbol: top1?.[0] ?? null,
    top1NetUsd: top1 ? round(top1[1], 2) : 0,
    exTop1NetUsd: exTop1Usd,
    wfPassed,
    verdict: !valid ? 'INSUFFICIENT_DATA' : passed ? 'PASS' : 'FAIL'
  };
}

async function main(): Promise<void> {
  fs.mkdirSync(STAGE_H_DIR, { recursive: true });
  const t0 = Date.now();

  const manifest = JSON.parse(fs.readFileSync(path.join(STAGE_A_DIR, 'manifest.json'), 'utf8')) as {
    pairs: Array<{ symbol: string; canonicalVenue: 'spot' | 'perp' | null; passedFilter: boolean; isDelistedOnCanonical: boolean }>;
  };
  const stageF = JSON.parse(fs.readFileSync(STAGE_F_RESULTS, 'utf8'));
  const survivors = manifest.pairs.filter((p) => p.passedFilter && p.canonicalVenue);
  const wantSpot = new Set(survivors.filter((p) => p.canonicalVenue === 'spot').map((p) => p.symbol));

  // Load Spot 410 bundles + BTC
  const candleMap = new Map<string, Candle[]>();
  const toCandle = (t: BarTuple): Candle => ({
    time: t[0], open: t[1], high: t[2], low: t[3], close: t[4], volume: t[5], quoteVolume: t[6], closed: true
  });
  await readNdjsonGz<{ symbol: string; candles: BarTuple[] }>(path.join(STAGE_A_DIR, 'spot_d1.ndjson.gz'), (r) => {
    if (wantSpot.has(r.symbol)) candleMap.set(r.symbol, r.candles.map(toCandle));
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
  const spotBundles: SimCoinBundle[] = [];
  const bundleBySym = new Map<string, SimCoinBundle>();
  for (const p of survivors) {
    if (p.canonicalVenue !== 'spot') continue;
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
      venue: 'spot',
      isDelisted: p.isDelistedOnCanonical,
      d1,
      barIdxByTime,
      regimeByIdx,
      tierByYm: pitMap.get(p.symbol) ?? new Map(),
      fundingDaily: new Map()
    };
    spotBundles.push(b);
    bundleBySym.set(b.symbol, b);
  }
  const btcD1 = bundleBySym.get('BTCUSDT')!.d1;

  // ========== STEP 3: MR low_cap WITH 'mean_reversion' KRUTONS HINT ==========
  const mrNeeded = new Map<string, { key: string; symbol: string; entryTimeSec: number; entryIdx: number }>();
  runParityPortfolioSim({
    bundles: spotBundles,
    btcD1,
    strategies: ['mr_r7_relbtc_z25_btc_up_low_cap'],
    useCorrelationGuard: true,
    enforceKrutons: false,
    enforceKillSwitch: false,
    onCandidateSeen: (_s, b, t, idx) => {
      const key = `${b.symbol}:${t}`;
      if (!mrNeeded.has(key)) mrNeeded.set(key, { key, symbol: b.symbol, entryTimeSec: t, entryIdx: idx });
    }
  });

  const mrCache = new Map<string, number>();
  await readNdjsonGz<{ key: string; krutonsMr: number }>(MR_CACHE, (r) => {
    mrCache.set(r.key, r.krutonsMr);
  });
  const mrToFetch = Array.from(mrNeeded.values()).filter((x) => !mrCache.has(x.key));
  console.log(`[stage-h][mr] Spot 410 MR low_cap candidates=${mrNeeded.size} | cacheHits=${mrCache.size} | toFetch=${mrToFetch.length}`);
  if (mrToFetch.length > 0) {
    let done = 0;
    let cursor = 0;
    await Promise.all(
      Array.from({ length: 12 }, async () => {
        while (true) {
          const i = cursor++;
          if (i >= mrToFetch.length) return;
          const m = mrToFetch[i];
          const b = bundleBySym.get(m.symbol)!;
          const h1 = await fetchSpotH1(m.symbol, (m.entryTimeSec + 86_399) * 1000);
          if (h1.length >= 40) {
            const cur = b.d1[m.entryIdx];
            const prev = m.entryIdx >= 1 ? b.d1[m.entryIdx - 1] : null;
            const qv = cur?.quoteVolume ?? h1.slice(-24).reduce((s, x) => s + (x.quoteVolume ?? x.volume * x.close), 0);
            const chg = cur && prev && prev.close > 0 ? ((cur.close - prev.close) / prev.close) * 100 : 0;
            const ind = computeIndicators(h1, { quoteVolume24h: qv, priceChange24h: chg, spreadBps: 8 });
            if (ind) {
              const score = scoreKrutons(ind, DEFAULT_KRUTONS_WEIGHTS, 'mean_reversion').total;
              mrCache.set(m.key, score);
            }
          }
          done++;
          if (done % 400 === 0 || done === mrToFetch.length) {
            console.log(`[stage-h][mr]   Progress ${done}/${mrToFetch.length} (scored=${mrCache.size})`);
          }
          await sleep(25);
        }
      })
    );
    const tmp = `${MR_CACHE}.tmp`;
    const out = fs.createWriteStream(tmp);
    const gz = zlib.createGzip({ level: 6 });
    gz.pipe(out);
    for (const [key, krutonsMr] of mrCache.entries()) await writeGzipLine(gz, { key, krutonsMr });
    await closeGzip(gz, out);
    fs.renameSync(tmp, MR_CACHE);
  }

  const mrLookup = (sym: string, t: number): number | null => mrCache.get(`${sym}:${t}`) ?? null;
  const mrKillOn = summarizeWithTop1(
    runParityPortfolioSim({
      bundles: spotBundles, btcD1, strategies: ['mr_r7_relbtc_z25_btc_up_low_cap'],
      useCorrelationGuard: true, enforceKrutons: true, krutonsLookup: mrLookup, enforceKillSwitch: true
    })
  );
  const mrKillOff = summarizeWithTop1(
    runParityPortfolioSim({
      bundles: spotBundles, btcD1, strategies: ['mr_r7_relbtc_z25_btc_up_low_cap'],
      useCorrelationGuard: true, enforceKrutons: true, krutonsLookup: mrLookup, enforceKillSwitch: false
    })
  );
  console.log(`\n=== STEP 3: MR low_cap WITH 'mean_reversion' K>=50 HINT (SPOT 410) ===`);
  console.log(`  KILL=ON  | ${mrKillOn.trades}t | eq $${mrKillOn.finalEquity} | exp ${mrKillOn.expectancyPct}% | PF ${mrKillOn.profitFactor} | MTM-DD ${mrKillOn.maxMarkToMarketDdPct}% | kill=${mrKillOn.killSwitchTriggered} (${mrKillOn.killSwitchDate}) | ${mrKillOn.verdict}`);
  console.log(`  KILL=OFF | ${mrKillOff.trades}t | eq $${mrKillOff.finalEquity} | exp ${mrKillOff.expectancyPct}% | PF ${mrKillOff.profitFactor} | MTM-DD ${mrKillOff.maxMarkToMarketDdPct}% | IS ${mrKillOff.isExpPct}% / OOS ${mrKillOff.oosExpPct}% / F24-26 ${mrKillOff.fresh2426ExpPct}% | WF ${mrKillOff.wfPassed}/3 | exTop1 $${mrKillOff.exTop1NetUsd} (${mrKillOff.top1Symbol}) | skipK=${mrKillOff.skippedByKrutons} | ${mrKillOff.verdict}`);

  // ========== STEP 4: LIQUIDITY TAKER FLOW IMBALANCE EXECUTION GUARD ==========
  // Load existing Stage F K-cache (momentum_breakout hint) for VWAP & _125
  const stageFKCache = new Map<string, number>();
  await readNdjsonGz<{ key: string; krutonsTotal: number | null }>(STAGE_F_CACHE, (r) => {
    if (r.krutonsTotal !== null) stageFKCache.set(r.key, r.krutonsTotal);
  });
  const sFKLookup = (sym: string, t: number): number | null => stageFKCache.get(`${sym}:${t}`) ?? null;

  // Fetch daily takerBuyQuote for all 410 spot pairs in bulk (~600 REST calls, ~25s!)
  console.log(`\n[stage-h][flow] Fetching daily takerBuyQuote (index 10) for ${spotBundles.length} Spot pairs via data-api.binance.vision...`);
  const takerFlowMap = new Map<string, Map<string, { takerBuyQv: number; totalQv: number; imb: number }>>();
  let tfCursor = 0;
  let tfDone = 0;
  await Promise.all(
    Array.from({ length: 10 }, async () => {
      while (true) {
        const i = tfCursor++;
        if (i >= spotBundles.length) return;
        const b = spotBundles[i];
        const fm = await fetchSpotD1TakerFlow(b.symbol);
        takerFlowMap.set(b.symbol, fm);
        tfDone++;
        if (tfDone % 100 === 0 || tfDone === spotBundles.length) {
          console.log(`[stage-h][flow]   Spot taker-flow progress: ${tfDone}/${spotBundles.length}`);
        }
        await sleep(20);
      }
    })
  );

  // Test taker-flow imbalance > 0 filter vs unfiltered vs random-skip control (EXACT same acceptance rate!)
  const flowOut = fs.createWriteStream(FLOW_CANDS_FILE);
  const flowGz = zlib.createGzip({ level: 6 });
  flowGz.pipe(flowOut);

  const flowTargets: Array<{ id: string; strategy: SimStrategyId; label: string }> = [
    { id: 'vwap_live_cells', strategy: 'vwap_r7_reclaim_trail30_btc_up', label: 'VWAP live cells (maj:r, mid:r, low:t, K>=50)' },
    { id: 's125_live_cells', strategy: 'scan_squeeze_vol_1d_125', label: '_125 live cells (maj:r K>=50, mid:r K>=55)' },
    { id: 's125_low_cap_trending', strategy: 'scan_squeeze_vol_1d_125_low_trending', label: '_125 low_cap:trending (K>=50, 0.5x)' }
  ];

  const flowResults: Record<string, any> = {};
  for (const ft of flowTargets) {
    // Baseline run (no taker-flow filter) — records all actual executed trades & their taker imbalance
    const baseKillOff = runParityPortfolioSim({
      bundles: spotBundles, btcD1, strategies: [ft.strategy],
      useCorrelationGuard: true, enforceKrutons: true, krutonsLookup: sFKLookup, enforceKillSwitch: false
    });
    const baseKillOn = runParityPortfolioSim({
      bundles: spotBundles, btcD1, strategies: [ft.strategy],
      useCorrelationGuard: true, enforceKrutons: true, krutonsLookup: sFKLookup, enforceKillSwitch: true
    });

    const tagged = baseKillOff.trades.map((tr) => {
      const f = takerFlowMap.get(tr.symbol)?.get(isoDate(tr.entryTime)) ?? null;
      return {
        ...tr,
        takerBuyQv: f?.takerBuyQv ?? null,
        totalQv: f?.totalQv ?? null,
        imb: f?.imb ?? null,
        acceptedByFlow: f !== null && f.imb > 0
      };
    });
    const missingFlow = tagged.filter((x) => x.imb === null).length;
    const acceptedFlow = tagged.filter((x) => x.acceptedByFlow);
    const rejectedFlow = tagged.filter((x) => x.imb !== null && !x.acceptedByFlow);
    const acceptRate = tagged.length > 0 ? acceptedFlow.length / tagged.length : 0;

    // Seeded random-skip control at EXACT same acceptance rate
    const rng = mulberry32(42026 + ft.id.length);
    const acceptedRandom: typeof tagged = [];
    for (const row of tagged) {
      const pick = rng() < acceptRate;
      if (pick) acceptedRandom.push(row);
      await writeGzipLine(flowGz, {
        case: ft.id,
        symbol: row.symbol,
        date: isoDate(row.entryTime),
        cell: row.cell,
        takerBuyQv: row.takerBuyQv,
        totalQv: row.totalQv,
        imbalance: row.imb,
        acceptedByFlow: row.acceptedByFlow,
        acceptedByRandom: pick,
        netPnlPct: round(row.netPnlPct, 3),
        netPnlUsd: round(row.netPnlUsd, 2)
      });
    }

    // Re-simulate portfolio directly WITH takerFlow > 0 filter inside K lookup wrapper
    const flowKLookup = (sym: string, t: number): number | null => {
      const k = sFKLookup(sym, t);
      if (k === null) return null;
      const f = takerFlowMap.get(sym)?.get(isoDate(t));
      if (!f || f.imb <= 0) return -1; // rejected by taker-flow guard
      return k;
    };
    const randRng = mulberry32(99001 + ft.id.length);
    const randMemo = new Map<string, boolean>();
    const randKLookup = (sym: string, t: number): number | null => {
      const k = sFKLookup(sym, t);
      if (k === null) return null;
      const rk = `${sym}:${t}`;
      let ok = randMemo.get(rk);
      if (ok === undefined) {
        ok = randRng() < acceptRate;
        randMemo.set(rk, ok);
      }
      return ok ? k : -1;
    };

    const flowPortKillOff = summarizeWithTop1(
      runParityPortfolioSim({
        bundles: spotBundles, btcD1, strategies: [ft.strategy],
        useCorrelationGuard: true, enforceKrutons: true, krutonsLookup: flowKLookup, enforceKillSwitch: false
      })
    );
    const flowPortKillOn = summarizeWithTop1(
      runParityPortfolioSim({
        bundles: spotBundles, btcD1, strategies: [ft.strategy],
        useCorrelationGuard: true, enforceKrutons: true, krutonsLookup: flowKLookup, enforceKillSwitch: true
      })
    );
    const randPortKillOff = summarizeWithTop1(
      runParityPortfolioSim({
        bundles: spotBundles, btcD1, strategies: [ft.strategy],
        useCorrelationGuard: true, enforceKrutons: true, krutonsLookup: randKLookup, enforceKillSwitch: false
      })
    );

    const avgPct = (arr: typeof tagged) => (arr.length ? round(arr.reduce((s, x) => s + x.netPnlPct, 0) / arr.length, 3) : 0);
    flowResults[ft.id] = {
      label: ft.label,
      candidateLogStats: {
        baselineExecutedTrades: tagged.length,
        missingTakerFlow: missingFlow,
        acceptedByFlowCount: acceptedFlow.length,
        rejectedByFlowCount: rejectedFlow.length,
        acceptRatePct: round(acceptRate * 100, 1),
        baselineAvgExpPct: avgPct(tagged),
        acceptedFlowAvgExpPct: avgPct(acceptedFlow),
        rejectedFlowAvgExpPct: avgPct(rejectedFlow),
        acceptedRandomAvgExpPct: avgPct(acceptedRandom)
      },
      baselinePortfolioKillOn: summarizeWithTop1(baseKillOn),
      baselinePortfolioKillOff: summarizeWithTop1(baseKillOff),
      flowFilterPortfolioKillOn: flowPortKillOn,
      flowFilterPortfolioKillOff: flowPortKillOff,
      randomControlPortfolioKillOff: randPortKillOff
    };

    console.log(`\n[FLOW] ${ft.id} (acceptRate=${round(acceptRate * 100, 1)}%, miss=${missingFlow})`);
    console.log(`  Trade-level | base ${tagged.length}t ${avgPct(tagged)}% | flow>0 ${acceptedFlow.length}t ${avgPct(acceptedFlow)}% | rej ${rejectedFlow.length}t ${avgPct(rejectedFlow)}% | rand ${acceptedRandom.length}t ${avgPct(acceptedRandom)}%`);
    console.log(`  Portfolio OFF | base ${baseKillOff.trades.length}t ${baseKillOff.expectancyPct}% PF ${baseKillOff.profitFactor} DD ${baseKillOff.maxMarkToMarketDdPct}% | flow>0 ${flowPortKillOff.trades}t ${flowPortKillOff.expectancyPct}% PF ${flowPortKillOff.profitFactor} DD ${flowPortKillOff.maxMarkToMarketDdPct}% (${flowPortKillOff.verdict}) | rand ${randPortKillOff.trades}t ${randPortKillOff.expectancyPct}% PF ${randPortKillOff.profitFactor} DD ${randPortKillOff.maxMarkToMarketDdPct}%`);
    console.log(`  Portfolio ON  | flow>0 ${flowPortKillOn.trades}t eq $${flowPortKillOn.finalEquity} DD ${flowPortKillOn.maxMarkToMarketDdPct}% kill=${flowPortKillOn.killSwitchTriggered} (${flowPortKillOn.killSwitchDate})`);
  }
  await closeGzip(flowGz, flowOut);

  const elapsedSec = round((Date.now() - t0) / 1000, 1);
  fs.writeFileSync(
    OUT_JSON,
    JSON.stringify(
      {
        stage: 'Stage H — MR Hint Re-Check + Taker-Flow Execution Quality Guard',
        runAt: new Date().toISOString(),
        elapsedSeconds: elapsedSec,
        researchOnly: true,
        universeDisclosure: 'Spot 410 pairs via data-api.binance.vision. Perp-primary 201 pairs could NOT be scored for 1h Krutons or taker flow because fapi.binance.com returns HTTP 451 from this host location — never bypassed or silently zeroed.',
        mrLowCapHintRecheck: {
          stageF_momentumHintRef: stageF.results.mr_low_cap_k50.spot410_full_killOff_close,
          mrHint_killOn: mrKillOn,
          mrHint_killOff: mrKillOff,
          mrCandidatesCached: mrCache.size
        },
        takerFlowExecutionGuard: {
          formula: '(2 * takerBuyQuoteAssetVolume - quoteAssetVolume) / quoteAssetVolume > 0',
          candidateLogPath: 'data/stage_h/taker_flow_candidates.ndjson.gz',
          results: flowResults
        }
      },
      null,
      2
    )
  );
  console.log(`\n[stage-h] Saved MR + taker-flow results in ${elapsedSec}s to ${OUT_JSON}`);
}

main().catch((err) => {
  console.error('[stage-h] Fatal:', err);
  process.exit(1);
});
