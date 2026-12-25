import fs from 'fs';
import path from 'path';
import readline from 'readline';
import zlib from 'zlib';
import type { Candle } from '../shared/types';
import { classifyStage3Regime, REGIME_THRESHOLDS, TIER_RISK_RULES, type CoinTier, type Stage3Regime } from './classification';
import { atrLast, round, smaLast, stdDevLast } from './indicators';
import { coordinateCandidates, PLANNER_DEFAULTS, type PlannerCandidate } from './planner';
import { DAILY_SQUEEZE_SPECS } from './strategies';
import {
  blockBootstrapDiffCI,
  buildCausalHourlyStates,
  buildDailyExitRefs,
  computeArmRiskPct,
  replayEntryOn1m,
  STAGE_Q_ARMS,
  STAGE_Q_COSTS,
  type DailyExitRef,
  type EntryReplayResult,
  type EntrySpec,
  type HourlyState,
  type MinuteBar,
  type StageQArm
} from './stage-q1m-exit-engine';
import { rollingVwap, VWAP_RECLAIM_SPEC } from './vwap-reclaim';

// =====================================================================
// STAGE Q-1M — LOCKED H1 / H2 EVALUATOR (per STAGE_Q_SPEC.md)
// Usage:
//   node dist/server/research-stage-q1m-eval.js --phase=h1
//   node dist/server/research-stage-q1m-eval.js --phase=h2
// H1 (2026-01-01..2026-06-30) NEVER reads H2.
// H2 (2026-07-01..2026-12-31) runs frozen unchanged arms + pass bar.
// =====================================================================

const STAGE_A_DIR = path.resolve(process.cwd(), 'data/stage_a');
const STAGE_B_DIR = path.resolve(process.cwd(), 'data/stage_b');
const STAGE_F_CACHE = path.resolve(process.cwd(), 'data/stage_f/h1_krutons_intraday_cache.ndjson.gz');
const Q_DIR = path.resolve(process.cwd(), 'data/stage_q1m');
const WIN_DIR = path.join(Q_DIR, 'windows');
const H1_DIR = path.join(Q_DIR, 'h1');

const H1_START_SEC = Math.floor(Date.parse('2026-01-01T00:00:00Z') / 1000);
const H1_END_SEC = Math.floor(Date.parse('2026-06-30T23:59:59Z') / 1000);
const H2_START_SEC = Math.floor(Date.parse('2026-07-01T00:00:00Z') / 1000);
const H2_END_SEC = Math.floor(Date.parse('2026-12-31T23:59:59Z') / 1000);

const S125_ALLOWED = new Set(['major:ranging', 'mid:ranging', 'low_cap:trending']);
const VWAP_ALLOWED = new Set(['major:ranging', 'mid:ranging', 'low_cap:trending']);
const STRAT_EXP_REF = {
  scan_squeeze_vol_1d_125: 3.834,
  vwap_r7_reclaim_trail30_btc_up: 4.426
} as const;

type BarTuple7 = [number, number, number, number, number, number, number];
type BarTuple6 = [number, number, number, number, number, number];
type BarTuple5 = [number, number, number, number, number];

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

function isBbCompressed(closes: number[], i: number, pct: number, lb: number): boolean {
  if (i < 85) return false;
  const ws: number[] = [];
  for (let k = i - 65; k < i; k++) {
    const sl = closes.slice(k - 19, k + 1);
    const m = smaLast(sl, 20);
    const sd = stdDevLast(sl, 20, m);
    ws.push(m > 0 ? ((4 * sd) / m) * 100 : 0);
  }
  const sorted = [...ws].sort((a, b) => a - b);
  const thr = sorted[Math.floor((sorted.length - 1) * (pct / 100))];
  for (let j = i - lb + 1; j <= i; j++) {
    const sl = closes.slice(j - 19, j + 1);
    const m = smaLast(sl, 20);
    const sd = stdDevLast(sl, 20, m);
    const w = m > 0 ? ((4 * sd) / m) * 100 : 0;
    if (w <= thr) return true;
  }
  return false;
}

function emaSeries(closes: number[], period: number): number[] {
  const out = new Array<number>(closes.length).fill(0);
  if (closes.length === 0) return out;
  const k = 2 / (period + 1);
  let e = closes[0];
  out[0] = e;
  for (let i = 1; i < closes.length; i++) {
    e = closes[i] * k + e * (1 - k);
    out[i] = e;
  }
  return out;
}

interface ArmPortfolioSummary {
  arm: StageQArm;
  entriesAttempted: number;
  tradesExecuted: number;
  skippedBySlotCap: number;
  skippedByCorrelation: number;
  skippedByClusterCap: number;
  skippedByCash: number;
  skippedByKillSwitch: number;
  skippedByDailyLoss: number;
  missing1mData: number;
  winRatePct: number;
  netExpectancyPerEntryPct: number;
  medianNetReturnPct: number;
  avgRMultiple: number;
  totalNetUsd: number;
  totalReturnPct: number;
  finalEquity: number;
  profitFactor: number;
  maxDrawdownPct: number;
  killSwitchTrips: number;
  killSwitchDate: string | null;
  avgHoldingHours: number;
  partialTakenCount: number;
  gapThroughStops: number;
  exitReasons: Record<string, number>;
  perEntryNetReturns: Array<{ entryId: string; entryTimeSec: number; netReturnPct: number; rMultiple: number }>;
  diffVsFrozen?: { meanDiffPct: number | null; ci95: [number, number] | null; blockCount: number };
  diffVsRandom?: { meanDiffPct: number | null; ci95: [number, number] | null; blockCount: number };
  h2PassBar?: {
    beatsFrozenExpectancy: boolean;
    ddNotWorse: boolean;
    killNotWorse: boolean;
    ciExcludesZero: boolean;
    beatsRandomControl: boolean;
    passed: boolean;
  };
}

function medianOf(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return round(s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2, 4);
}

async function runPhase(phase: 'h1' | 'h2'): Promise<void> {
  const halfStart = phase === 'h1' ? H1_START_SEC : H2_START_SEC;
  const halfEnd = phase === 'h1' ? H1_END_SEC : H2_END_SEC;
  const halfLabel = phase === 'h1' ? 'H1' : 'H2';

  const manifestA = JSON.parse(fs.readFileSync(path.join(STAGE_A_DIR, 'manifest.json'), 'utf8')) as {
    pairs: Array<{ symbol: string; canonicalVenue: string; passedFilter: boolean }>;
  };
  const spotSet = new Set(manifestA.pairs.filter((p) => p.passedFilter && p.canonicalVenue === 'spot').map((p) => p.symbol));

  const pitBySym = new Map<string, Map<string, CoinTier>>();
  await readNdjsonGz<{ symbol: string; months: Array<{ ym: string; tier: CoinTier }> }>(
    path.join(STAGE_B_DIR, 'pit_tiers_monthly.ndjson.gz'),
    (r) => {
      const m = new Map<string, CoinTier>();
      for (const x of r.months) m.set(x.ym, x.tier);
      pitBySym.set(r.symbol, m);
    }
  );
  const kCache = new Map<string, number | null>();
  await readNdjsonGz<{ key: string; krutonsTotal: number | null }>(STAGE_F_CACHE, (r) => {
    kCache.set(r.key, r.krutonsTotal);
  });

  const d1BySym = new Map<string, Candle[]>();
  const closesBySym = new Map<string, number[]>();
  const e50BySym = new Map<string, number[]>();
  const regimeBySymIdx = new Map<string, Stage3Regime[]>();
  const dailyRefsBySym = new Map<string, DailyExitRef[]>();
  const timelineSet = new Set<number>();

  await readNdjsonGz<{ symbol: string; candles: BarTuple7[] }>(path.join(STAGE_A_DIR, 'spot_d1.ndjson.gz'), (r) => {
    if (!spotSet.has(r.symbol) && r.symbol !== 'BTCUSDT') return;
    const d1: Candle[] = r.candles.map((b) => ({
      time: b[0], open: b[1], high: b[2], low: b[3], close: b[4], volume: b[5], quoteVolume: b[6], closed: true
    }));
    const closes = d1.map((c) => c.close);
    d1BySym.set(r.symbol, d1);
    closesBySym.set(r.symbol, closes);
    e50BySym.set(r.symbol, emaSeries(closes, 50));
    if (!spotSet.has(r.symbol)) return;
    const regs: Stage3Regime[] = new Array(d1.length).fill('ranging');
    for (let i = REGIME_THRESHOLDS.emaPeriod; i < d1.length; i++) {
      regs[i] = classifyStage3Regime(d1.slice(Math.max(0, i - 260), i + 1)).regime;
    }
    regimeBySymIdx.set(r.symbol, regs);
    dailyRefsBySym.set(r.symbol, buildDailyExitRefs(d1));
    for (const c of d1) {
      if (c.time >= halfStart && c.time <= halfEnd) timelineSet.add(c.time);
    }
  });

  const btcD1 = d1BySym.get('BTCUSDT') ?? [];
  const btcCloses = closesBySym.get('BTCUSDT') ?? [];
  const btcE50 = e50BySym.get('BTCUSDT') ?? [];
  const btcUpByTime = new Map<number, boolean>();
  for (let i = 0; i < btcD1.length; i++) {
    btcUpByTime.set(btcD1[i].time, btcCloses[i] > btcE50[i]);
  }

  // Generate frozen candidate entries strictly within this half ONLY (H1 never reads H2!)
  const idxBySymTime = new Map<string, Map<number, number>>();
  for (const [sym, d1] of d1BySym.entries()) {
    const mp = new Map<number, number>();
    for (let i = 0; i < d1.length; i++) mp.set(d1[i].time, i);
    idxBySymTime.set(sym, mp);
  }

  const timeline = Array.from(timelineSet).sort((a, b) => a - b);
  const entries: EntrySpec[] = [];
  let missingKSkipped = 0;
  let kGateSkipped = 0;

  for (const t of timeline) {
    const ym = new Date(t * 1000).toISOString().slice(0, 7);
    const btcUp = btcUpByTime.get(t) === true;

    for (const sym of spotSet) {
      const d1 = d1BySym.get(sym);
      const idx = idxBySymTime.get(sym)?.get(t);
      if (!d1 || idx === undefined || idx < 205) continue;
      const cl = closesBySym.get(sym)!;
      const bar = d1[idx];
      const tier = pitBySym.get(sym)?.get(ym) ?? 'low_cap';
      const regime = regimeBySymIdx.get(sym)![idx] ?? 'ranging';
      const cell = `${tier}:${regime}`;

      const tryEmit = (
        strategy: EntrySpec['strategy'],
        stopDist: number,
        atr1d: number,
        sizeMult: number
      ) => {
        const kScore = kCache.has(`${sym}:${t}`) ? (kCache.get(`${sym}:${t}`) ?? null) : null;
        if (kScore === null) { missingKSkipped++; return; }
        const minK = strategy === 'scan_squeeze_vol_1d_125' && cell === 'mid:ranging' ? 55 : 50;
        if (kScore < minK) { kGateSkipped++; return; }
        entries.push({
          id: `${strategy}:${sym}:${t}`,
          symbol: sym,
          strategy,
          cell,
          tier,
          entryTimeSec: t,
          rawEntryPrice: bar.close,
          frozenStopDist: stopDist,
          dailyAtr14: atr1d,
          entryKrutons: kScore,
          sizeMult,
          half: halfLabel
        });
      };

      // 1) VWAP reclaim live cells
      if (btcUp && VWAP_ALLOWED.has(cell)) {
        const vw = rollingVwap(d1, idx, VWAP_RECLAIM_SPEC.vwapLen);
        const vwPrev = rollingVwap(d1, idx - 1, VWAP_RECLAIM_SPEC.vwapLen);
        const e50 = e50BySym.get(sym)![idx];
        if (cl[idx] > vw && cl[idx - 1] <= vwPrev && cl[idx] > e50) {
          const av = smaLast(d1.slice(idx - 20, idx).map((x) => x.volume), 20);
          const vr = av > 0 ? bar.volume / av : 0;
          if (vr >= VWAP_RECLAIM_SPEC.minVolRatio) {
            const atr1d = atrLast(d1.slice(Math.max(0, idx - 20), idx + 1), 14);
            const stopDist = Math.max(atr1d * VWAP_RECLAIM_SPEC.initAtrMult, cl[idx] * VWAP_RECLAIM_SPEC.minStopPct);
            if (stopDist > 0) tryEmit('vwap_r7_reclaim_trail30_btc_up', stopDist, atr1d, 1.0);
          }
        }
      }

      // 2) _125 live cells (incl. low_cap:trending at 1.0x Stage F override)
      if (S125_ALLOWED.has(cell)) {
        const spec = DAILY_SQUEEZE_SPECS.scan_squeeze_vol_1d_125;
        const m = smaLast(cl.slice(idx - 19, idx + 1), 20);
        const sd = stdDevLast(cl.slice(idx - 19, idx + 1), 20, m);
        const upper = m + 2 * sd;
        if (cl[idx] > upper && cl[idx - 1] <= upper && isBbCompressed(cl, idx, spec.bbPct, spec.lookbackBars)) {
          const av = smaLast(d1.slice(idx - 20, idx).map((x) => x.volume), 20);
          const vr = av > 0 ? bar.volume / av : 1;
          if (vr >= spec.minVolRatio) {
            const atr1d = atrLast(d1.slice(Math.max(0, idx - 20), idx + 1), 14);
            const stopDist = Math.max(atr1d * spec.initAtrMult, cl[idx] * 0.02);
            if (stopDist > 0) {
              const sMult = cell === 'low_cap:trending' ? 1.0 : TIER_RISK_RULES[tier].sizeMultiplier;
              tryEmit('scan_squeeze_vol_1d_125', stopDist, atr1d, sMult);
            }
          }
        }
      }
    }
  }

  console.log(`[stage-q1m-eval:${phase}] ${halfLabel} entries passing K gate: ${entries.length} (kGateSkipped=${kGateSkipped}, missingKSkipped=${missingKSkipped})`);

  // Precompute replayEntryOn1m symbol-by-symbol (peak RAM <80MB instead of 21.5M MinuteBar objects at once!)
  const symsNeeded = Array.from(new Set(entries.map((e) => e.symbol)));
  const entriesBySym = new Map<string, EntrySpec[]>();
  for (const e of entries) {
    const arr = entriesBySym.get(e.symbol) ?? [];
    arr.push(e);
    entriesBySym.set(e.symbol, arr);
  }
  const precomputed = new Map<string, EntryReplayResult>(); // `${arm}|${entry.id}`

  for (const sym of symsNeeded) {
    const symEntries = entriesBySym.get(sym) ?? [];
    if (symEntries.length === 0) continue;
    const wp = path.join(WIN_DIR, `${sym}.ndjson.gz`);
    const bars: MinuteBar[] = [];
    await readNdjsonGz<BarTuple5>(wp, (row) => {
      if (row[0] >= halfStart - 120 && row[0] <= halfEnd) {
        bars.push({ t: row[0], o: row[1], h: row[2], l: row[3], c: row[4] });
      }
    });

    const hp = path.join(H1_DIR, `${sym}.ndjson.gz`);
    const h1c: Candle[] = [];
    await readNdjsonGz<BarTuple6>(hp, (row) => {
      if (row[0] <= halfEnd) {
        h1c.push({ time: row[0], open: row[1], high: row[2], low: row[3], close: row[4], volume: row[5], closed: true });
      }
    });
    const hStates = buildCausalHourlyStates(h1c);
    const dRefs = dailyRefsBySym.get(sym) ?? [];

    for (const e of symEntries) {
      let hSeed = 20261225;
      for (let k = 0; k < e.id.length; k++) hSeed = (Math.imul(31, hSeed) + e.id.charCodeAt(k)) >>> 0;
      for (const arm of STAGE_Q_ARMS) {
        const rep = replayEntryOn1m({
          entry: e,
          arm,
          minuteBars: bars,
          hourlyStates: hStates,
          dailyRefs: dRefs,
          randomSeed: hSeed,
          maxEndSec: halfEnd
        });
        if (rep) precomputed.set(`${arm}|${e.id}`, rep);
      }
    }
  }
  console.log(`[stage-q1m-eval:${phase}] Precomputed ${precomputed.size} arm-entry replays across ${symsNeeded.length} symbols (low RAM)`);

  // Group entries by entry day for planner / portfolio replay
  const entriesByDay = new Map<number, EntrySpec[]>();
  for (const e of entries) {
    const arr = entriesByDay.get(e.entryTimeSec) ?? [];
    arr.push(e);
    entriesByDay.set(e.entryTimeSec, arr);
  }
  const entryDays = Array.from(entriesByDay.keys()).sort((a, b) => a - b);

  const runArmPortfolio = (arm: StageQArm): ArmPortfolioSummary => {
    const startEq = 10_000;
    let cash = startEq;
    let peakEq = startEq;
    let maxDdPct = 0;
    let killTriggered = false;
    let killDate: string | null = null;
    let skippedBySlot = 0;
    let skippedByCorr = 0;
    let skippedByCluster = 0;
    let skippedByCash = 0;
    let skippedByKill = 0;
    let skippedByDailyLoss = 0;
    let missing1mData = 0;

    interface OpenSlot {
      entry: EntrySpec;
      replay: EntryReplayResult;
      notional: number;
      qty: number;
      entryFee: number;
      lastMark: number;
      pathPtr: number;
    }
    const open: OpenSlot[] = [];
    const closed: Array<{ replay: EntryReplayResult; notional: number; netPnlUsd: number }> = [];

    const markAt = (tSec: number): number => {
      let openVal = 0;
      for (const o of open) {
        while (o.pathPtr < o.replay.pricePath.length && o.replay.pricePath[o.pathPtr].t <= tSec) {
          o.lastMark = o.replay.pricePath[o.pathPtr].c;
          o.pathPtr++;
        }
        const fe = o.entry.rawEntryPrice * (1 + STAGE_Q_COSTS.slipRate);
        openVal += (o.notional / fe) * o.lastMark;
      }
      return cash + openVal;
    };

    const closeSlot = (o: OpenSlot, netFracOverride?: number) => {
      const netFrac = netFracOverride ?? o.replay.netReturnPct / 100;
      const netPnlUsd = o.notional * netFrac;
      cash += o.notional + netPnlUsd;
      closed.push({ replay: o.replay, notional: o.notional, netPnlUsd });
    };

    for (const dayT of entryDays) {
      // Close completed positions strictly before or at dayT
      open.sort((a, b) => a.replay.exitTimeSec - b.replay.exitTimeSec);
      while (open.length > 0 && open[0].replay.exitTimeSec <= dayT) {
        const o = open.shift()!;
        closeSlot(o);
        const eq = markAt(o.replay.exitTimeSec);
        if (eq > peakEq) peakEq = eq;
        const dd = peakEq > 0 ? ((peakEq - eq) / peakEq) * 100 : 0;
        if (dd > maxDdPct) maxDdPct = dd;
        if (!killTriggered && dd >= STAGE_Q_COSTS.maxDdKillPct) {
          killTriggered = true;
          killDate = new Date(o.replay.exitTimeSec * 1000).toISOString().slice(0, 10);
          while (open.length > 0) {
            const rest = open.shift()!;
            const fe = rest.entry.rawEntryPrice * (1 + STAGE_Q_COSTS.slipRate);
            const fx = rest.lastMark * (1 - STAGE_Q_COSTS.slipRate);
            const nf = (fx - fe) / fe - (STAGE_Q_COSTS.feeRate + STAGE_Q_COSTS.feeRate * (fx / fe));
            closeSlot(rest, nf);
          }
        }
      }

      const eqNow = markAt(dayT);
      if (eqNow > peakEq) peakEq = eqNow;
      const ddNow = peakEq > 0 ? ((peakEq - eqNow) / peakEq) * 100 : 0;
      if (ddNow > maxDdPct) maxDdPct = ddNow;
      if (!killTriggered && ddNow >= STAGE_Q_COSTS.maxDdKillPct) {
        killTriggered = true;
        killDate = new Date(dayT * 1000).toISOString().slice(0, 10);
        while (open.length > 0) {
          const rest = open.shift()!;
          const fe = rest.entry.rawEntryPrice * (1 + STAGE_Q_COSTS.slipRate);
          const fx = rest.lastMark * (1 - STAGE_Q_COSTS.slipRate);
          const nf = (fx - fe) / fe - (STAGE_Q_COSTS.feeRate + STAGE_Q_COSTS.feeRate * (fx / fe));
          closeSlot(rest, nf);
        }
      }

      const dayEntries = entriesByDay.get(dayT)!;
      if (killTriggered) { skippedByKill += dayEntries.length; continue; }

      const riskPct = computeArmRiskPct(arm);
      const pcands: Array<PlannerCandidate & { entry: EntrySpec }> = [];
      for (const e of dayEntries) {
        if (open.some((o) => o.entry.symbol === e.symbol)) continue;
        const stopDistEff =
          arm === 'Q2' || arm === 'Q-ALL'
            ? Math.max(e.frozenStopDist * 2, e.dailyAtr14 * 1.5)
            : e.frozenStopDist;
        const riskUsd = eqNow * (riskPct / 100) * e.sizeMult;
        const maxAlloc = eqNow * (STAGE_Q_COSTS.maxAllocPct / 100) * e.sizeMult;
        const estNotional = Math.min((riskUsd / stopDistEff) * e.rawEntryPrice, maxAlloc, cash * 0.96);
        pcands.push({
          symbol: e.symbol,
          strategy: e.strategy,
          side: 'long',
          backtestExpectancyPct: STRAT_EXP_REF[e.strategy],
          krutonsTotal: e.entryKrutons,
          estimatedNotionalUsd: estNotional,
          evScore: STRAT_EXP_REF[e.strategy] * e.entryKrutons,
          entry: e
        });
      }
      if (pcands.length === 0) continue;

      const coord = coordinateCandidates({
        candidates: pcands,
        openPositions: open.map((o) => ({ symbol: o.entry.symbol, side: 'long' as const, notionalUsd: o.notional })),
        maxConcurrentPositions: STAGE_Q_COSTS.maxConcurrent,
        equityUsd: eqNow,
        getD1Candles: (sym) => {
          const d1 = d1BySym.get(sym) ?? [];
          const i = idxBySymTime.get(sym)?.get(dayT);
          return i !== undefined ? d1.slice(Math.max(0, i - 35), i + 1) : [];
        },
        correlationLimit: PLANNER_DEFAULTS.correlationLimit,
        clusterCorrelationThreshold: PLANNER_DEFAULTS.clusterCorrelationThreshold,
        maxClusterExposurePct: PLANNER_DEFAULTS.maxClusterExposurePct
      });
      for (const dec of coord.decisions) {
        if (dec.action === 'blocked_correlation') skippedByCorr++;
        else if (dec.action === 'blocked_cluster_cap') skippedByCluster++;
        else if (dec.action === 'slot_capped') skippedBySlot++;
      }

      for (const sel of coord.selected) {
        const e = sel.entry;
        const rep = precomputed.get(`${arm}|${e.id}`) ?? null;
        if (!rep) { missing1mData++; continue; }

        const riskUsd = eqNow * (riskPct / 100) * e.sizeMult;
        const maxAlloc = eqNow * (STAGE_Q_COSTS.maxAllocPct / 100) * e.sizeMult;
        const notional = Math.min((riskUsd / rep.initialStopDist) * e.rawEntryPrice, maxAlloc, cash * 0.96);
        const entryFee = notional * STAGE_Q_COSTS.feeRate;
        if (notional < 25 || cash < notional + entryFee) { skippedByCash++; continue; }
        cash -= notional;
        open.push({
          entry: e,
          replay: rep,
          notional,
          qty: notional / (e.rawEntryPrice * (1 + STAGE_Q_COSTS.slipRate)),
          entryFee,
          lastMark: e.rawEntryPrice,
          pathPtr: 0
        });
      }
    }

    // Close remaining open positions at end of window
    open.sort((a, b) => a.replay.exitTimeSec - b.replay.exitTimeSec);
    while (open.length > 0) {
      const o = open.shift()!;
      closeSlot(o);
      const eq = markAt(o.replay.exitTimeSec);
      if (eq > peakEq) peakEq = eq;
      const dd = peakEq > 0 ? ((peakEq - eq) / peakEq) * 100 : 0;
      if (dd > maxDdPct) maxDdPct = dd;
    }

    const rets = closed.map((x) => x.replay.netReturnPct);
    const rs = closed.map((x) => x.replay.rMultiple);
    const wins = closed.filter((x) => x.netPnlUsd > 0);
    const losses = closed.filter((x) => x.netPnlUsd < 0);
    const gw = wins.reduce((s, x) => s + x.netPnlUsd, 0);
    const gl = Math.abs(losses.reduce((s, x) => s + x.netPnlUsd, 0));
    const totalNetUsd = round(closed.reduce((s, x) => s + x.netPnlUsd, 0), 2);
    const exitReasons: Record<string, number> = {};
    for (const c of closed) exitReasons[c.replay.exitReason] = (exitReasons[c.replay.exitReason] ?? 0) + 1;

    return {
      arm,
      entriesAttempted: entries.length,
      tradesExecuted: closed.length,
      skippedBySlotCap: skippedBySlot,
      skippedByCorrelation: skippedByCorr,
      skippedByClusterCap: skippedByCluster,
      skippedByCash,
      skippedByKillSwitch: skippedByKill,
      skippedByDailyLoss,
      missing1mData,
      winRatePct: closed.length > 0 ? round((wins.length / closed.length) * 100, 2) : 0,
      netExpectancyPerEntryPct: closed.length > 0 ? round(rets.reduce((a, b) => a + b, 0) / closed.length, 4) : 0,
      medianNetReturnPct: medianOf(rets),
      avgRMultiple: closed.length > 0 ? round(rs.reduce((a, b) => a + b, 0) / closed.length, 4) : 0,
      totalNetUsd,
      totalReturnPct: round(((cash - startEq) / startEq) * 100, 2),
      finalEquity: round(cash, 2),
      profitFactor: gl > 0 ? round(gw / gl, 2) : gw > 0 ? 99 : 0,
      maxDrawdownPct: round(maxDdPct, 2),
      killSwitchTrips: killTriggered ? 1 : 0,
      killSwitchDate: killDate,
      avgHoldingHours: closed.length > 0 ? round(closed.reduce((s, x) => s + x.replay.holdingHours, 0) / closed.length, 2) : 0,
      partialTakenCount: closed.filter((x) => x.replay.partialTaken).length,
      gapThroughStops: closed.filter((x) => x.replay.gapThroughStop).length,
      exitReasons,
      perEntryNetReturns: closed.map((x) => ({
        entryId: x.replay.entryId,
        entryTimeSec: x.replay.entryTimeSec,
        netReturnPct: x.replay.netReturnPct,
        rMultiple: x.replay.rMultiple
      }))
    };
  };

  // Run all 6 arms over IDENTICAL half entries
  const armResults: Record<StageQArm, ArmPortfolioSummary> = {} as Record<StageQArm, ArmPortfolioSummary>;
  for (const arm of STAGE_Q_ARMS) {
    armResults[arm] = runArmPortfolio(arm);
  }

  // Paired block-bootstrap CI vs FROZEN and vs RANDOM on shared entries
  const frozenMap = new Map(armResults.FROZEN.perEntryNetReturns.map((x) => [x.entryId, x]));
  const randMap = new Map(armResults.RANDOM.perEntryNetReturns.map((x) => [x.entryId, x]));

  for (const arm of STAGE_Q_ARMS) {
    const r = armResults[arm];
    if (arm !== 'FROZEN') {
      const obsF = r.perEntryNetReturns
        .filter((x) => frozenMap.has(x.entryId))
        .map((x) => ({ entryTimeSec: x.entryTimeSec, diffPct: x.netReturnPct - frozenMap.get(x.entryId)!.netReturnPct }));
      r.diffVsFrozen = blockBootstrapDiffCI(obsF, 2000, 20261225);
    }
    if (arm !== 'RANDOM') {
      const obsR = r.perEntryNetReturns
        .filter((x) => randMap.has(x.entryId))
        .map((x) => ({ entryTimeSec: x.entryTimeSec, diffPct: x.netReturnPct - randMap.get(x.entryId)!.netReturnPct }));
      r.diffVsRandom = blockBootstrapDiffCI(obsR, 2000, 20261226);
    }
    if (phase === 'h2' && arm !== 'FROZEN' && arm !== 'RANDOM') {
      const f = armResults.FROZEN;
      const beatsFrozenExpectancy = r.netExpectancyPerEntryPct > f.netExpectancyPerEntryPct;
      const ddNotWorse = r.maxDrawdownPct <= f.maxDrawdownPct;
      const killNotWorse = r.killSwitchTrips <= f.killSwitchTrips;
      const ciExcludesZero = Boolean(r.diffVsFrozen?.ci95 && r.diffVsFrozen.ci95[0] > 0);
      const beatsRandomControl = r.netExpectancyPerEntryPct > armResults.RANDOM.netExpectancyPerEntryPct;
      r.h2PassBar = {
        beatsFrozenExpectancy,
        ddNotWorse,
        killNotWorse,
        ciExcludesZero,
        beatsRandomControl,
        passed: beatsFrozenExpectancy && ddNotWorse && killNotWorse && ciExcludesZero
      };
    }
  }

  // Strip bulky per-entry arrays before saving summary JSON
  const compactArms: Record<string, Omit<ArmPortfolioSummary, 'perEntryNetReturns'>> = {};
  for (const arm of STAGE_Q_ARMS) {
    const { perEntryNetReturns: _drop, ...rest } = armResults[arm];
    compactArms[arm] = rest;
  }

  const outPath = path.join(Q_DIR, `${phase}_results.json`);
  const payload = {
    stage: `Stage Q-1M — ${halfLabel} 2026 Results`,
    phase,
    window: phase === 'h1' ? '2026-01-01..2026-06-30' : '2026-07-01..2026-12-31',
    runAt: new Date().toISOString(),
    specFile: 'STAGE_Q_SPEC.md',
    costs: { feeRatePctPerSide: 0.1, slippageBpsPerSide: 10 },
    entriesCount: entries.length,
    uniqueSymbols: symsNeeded.length,
    kGateSkipped,
    missingKSkipped,
    arms: compactArms
  };
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2));

  console.log(`\n=== STAGE Q-1M ${halfLabel} 2026 (${payload.window}) ===`);
  for (const arm of STAGE_Q_ARMS) {
    const r = compactArms[arm];
    const diffF = r.diffVsFrozen ? `diffFROZEN=${r.diffVsFrozen.meanDiffPct}% CI=${JSON.stringify(r.diffVsFrozen.ci95)}` : '';
    const passStr = r.h2PassBar ? ` PASS=${r.h2PassBar.passed}` : '';
    console.log(
      `${arm.padEnd(7)} trades=${r.tradesExecuted} miss1m=${r.missing1mData} WR=${r.winRatePct}% exp=${r.netExpectancyPerEntryPct}% med=${r.medianNetReturnPct}% avgR=${r.avgRMultiple} ret=${r.totalReturnPct}% ($${r.totalNetUsd}) PF=${r.profitFactor} DD=${r.maxDrawdownPct}% kill=${r.killSwitchTrips}${r.killSwitchDate ? `(${r.killSwitchDate})` : ''} hold=${r.avgHoldingHours}h partial=${r.partialTakenCount} ${diffF}${passStr}`
    );
    console.log(`        exits=${JSON.stringify(r.exitReasons)} gap=${r.gapThroughStops}`);
  }
  console.log(`Saved -> ${outPath}`);
}

const phaseArg = process.argv.find((a) => a.startsWith('--phase='))?.split('=')[1];
if (phaseArg !== 'h1' && phaseArg !== 'h2') {
  console.error('Usage: node dist/server/research-stage-q1m-eval.js --phase=h1|h2');
  process.exit(1);
}
runPhase(phaseArg).catch((err) => {
  console.error(`[stage-q1m-eval:${phaseArg}] Fatal:`, err);
  process.exit(1);
});
