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
import { round } from './indicators';
import type { RawPumpCandidateRecord } from './research-stage-l-fetch';
import { computePumpShortLevels, resolvePumpShortOnBars, STAGE_L_SPEC } from './stage-l-strategy';

const execFileAsync = promisify(execFile);

// =====================================================================
// STAGE L — STEP 2: BASE RATE + 1m EXECUTION + CONTROLLED ARMS A/B/C
// Controlled experiment, Arm C stressed-risk sizing (0.5% / 2.0% shared)
// applied identically across ALL 3 arms. PAPER ONLY, measurement only.
// =====================================================================

const STAGE_A_DIR = path.resolve(process.cwd(), 'data/stage_a');
const STAGE_B_DIR = path.resolve(process.cwd(), 'data/stage_b');
const STAGE_L_DIR = path.resolve(process.cwd(), 'data/stage_l');
const IN_CANDS_GZ = path.join(STAGE_L_DIR, 'pump_candidates_15m.ndjson.gz');
const OUT_JSON = path.join(STAGE_L_DIR, 'stage_l_results.json');

type BarTuple = [number, number, number, number, number, number, number];
type SimpleBar = { time: number; open: number; high: number; low: number; close: number };

const FRESH_2426_SEC = Math.floor(Date.parse('2024-01-01T00:00:00Z') / 1000);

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

function normalizeTsSec(rawTs: number): number {
  if (rawTs > 1e14) return Math.floor(rawTs / 1_000_000);
  if (rawTs > 1e11) return Math.floor(rawTs / 1_000);
  return Math.floor(rawTs);
}

function isZipBuffer(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = (sorted.length - 1) * q;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return round(sorted[lo], 3);
  return round(sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo), 3);
}

function distStats(values: number[]) {
  if (values.length === 0) return { n: 0, mean: 0, median: 0, p10: 0, p25: 0, p75: 0, p90: 0, pctNegative: 0 };
  const s = [...values].sort((a, b) => a - b);
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  const neg = s.filter((x) => x < 0).length;
  return {
    n: s.length,
    mean: round(mean, 3),
    median: quantile(s, 0.5),
    p10: quantile(s, 0.1),
    p25: quantile(s, 0.25),
    p75: quantile(s, 0.75),
    p90: quantile(s, 0.9),
    pctNegative: round((neg / s.length) * 100, 1)
  };
}

function unpack(b: [number, number, number, number, number, number, number, number]): SimpleBar {
  return { time: b[0], open: b[1], high: b[2], low: b[3], close: b[4] };
}

function utcDate(tSec: number): string {
  return new Date(tSec * 1000).toISOString().slice(0, 10);
}

function utcYm(tSec: number): string {
  return new Date(tSec * 1000).toISOString().slice(0, 7);
}

function parseFundingCsv(csv: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const line of csv.split(/\r?\n/)) {
    if (!line) continue;
    const p = line.split(',');
    const tsMs = Number(p[0]);
    const rate = Number(p[2]);
    if (!Number.isFinite(tsMs) || tsMs <= 0 || !Number.isFinite(rate)) continue;
    const tSec = Math.round(tsMs / 1000);
    // Bucket to nearest minute/hour boundary (funding timestamps are exact 00/08/16 UTC)
    out.set(Math.round(tSec / 3600) * 3600, rate);
  }
  return out;
}

function parse1mCsv(csv: string): SimpleBar[] {
  const out: SimpleBar[] = [];
  for (const line of csv.split(/\r?\n/)) {
    if (!line) continue;
    const p = line.split(',');
    const rawOpen = Number(p[0]);
    if (!Number.isFinite(rawOpen) || rawOpen <= 0) continue;
    const close = Number(p[4]);
    if (!Number.isFinite(close) || close <= 0) continue;
    out.push({
      time: normalizeTsSec(rawOpen),
      open: Number(p[1]),
      high: Number(p[2]),
      low: Number(p[3]),
      close
    });
  }
  return out;
}

interface SimulatedTrade {
  candId: string;
  symbol: string;
  arm: 'A' | 'B' | 'C';
  entryTime: number;
  exitTime: number;
  exitReason: 'stop_loss' | 'take_profit' | 'time_stop' | 'kill_switch';
  used1m: boolean;
  gapThroughStop: boolean;
  sameBarBothHit: boolean;
  notional: number;
  netPnlUsd: number;
  fundingIncomeUsd: number;
  netReturnPct: number;
  tier: CoinTier;
  regime: Stage3Regime;
  isInSample: boolean;
  krutons: number | null;
}

interface ArmCandidate {
  rec: RawPumpCandidateRecord;
  entryTime: number;
  rawEntryPrice: number;
  stopPrice: number;
  targetPrice: number;
  stopDist: number;
  exitTime: number;
  rawExitPrice: number;
  exitReason: 'stop_loss' | 'take_profit' | 'time_stop';
  used1m: boolean;
  gapThroughStop: boolean;
  sameBarBothHit: boolean;
  priceNetReturnPct: number;
  fundingRateCrossed: number | null; // sum of 8h funding rates crossed during hold (short receives +rate)
  krutons: number | null;
  tier: CoinTier;
  regime: Stage3Regime;
}

function walkForward3(trades: SimulatedTrade[]) {
  if (trades.length < 3) return { wfPassed: 0, folds: [] as Array<{ fold: number; trades: number; expPct: number; positive: boolean }> };
  const s = [...trades].sort((a, b) => a.entryTime - b.entryTime);
  const sz = Math.floor(s.length / 3);
  let wfPassed = 0;
  const folds: Array<{ fold: number; trades: number; expPct: number; positive: boolean }> = [];
  for (let f = 0; f < 3; f++) {
    const sl = s.slice(f * sz, f === 2 ? s.length : (f + 1) * sz);
    const expPct = sl.length > 0 ? round(sl.reduce((a, t) => a + t.netReturnPct, 0) / sl.length, 3) : 0;
    const positive = sl.length > 0 && expPct > 0;
    if (positive) wfPassed++;
    folds.push({ fold: f + 1, trades: sl.length, expPct, positive });
  }
  return { wfPassed, folds };
}

function runPortfolioShortArm(params: {
  arm: 'A' | 'B' | 'C';
  events: ArmCandidate[];
  totalOriginalPumps: number;
  splitTimeSec: number;
  enforceK50: boolean;
  enforceKillSwitch: boolean;
}) {
  const { arm, events, totalOriginalPumps, splitTimeSec, enforceK50, enforceKillSwitch } = params;
  const startEq = 10_000;
  const feeRate = STAGE_L_SPEC.feeRatePerSide;
  const slipRate = STAGE_L_SPEC.slipRatePerSide;
  const maxConcurrent = 5;
  const maxAllocPct = 25;
  const killDdLimit = 15;

  let cash = startEq;
  let equity = startEq;
  let peakEquity = startEq;
  let maxDdPct = 0;
  let killTriggered = false;
  let killDate: string | null = null;
  let skippedByK = 0;
  let missingK = 0;
  let skippedByBudget = 0;
  let skippedBySlot = 0;
  let skippedByCash = 0;

  interface OpenShort {
    ev: ArmCandidate;
    qty: number;
    notional: number;
    fillEntry: number;
    entryFee: number;
    stressedRiskUsd: number;
  }
  const open: OpenShort[] = [];
  const trades: SimulatedTrade[] = [];

  const closeShort = (o: OpenShort, exitTime: number, rawExitPrice: number, exitReason: SimulatedTrade['exitReason']) => {
    const fillExit = rawExitPrice * (1 + slipRate);
    const exitNotional = o.qty * fillExit;
    const exitFee = exitNotional * feeRate;
    const pricePnl = (o.fillEntry - fillExit) * o.qty;
    const fundingIncomeUsd = o.ev.fundingRateCrossed !== null ? o.notional * o.ev.fundingRateCrossed : 0; // short RECEIVES positive funding
    const netPnlUsd = pricePnl - o.entryFee - exitFee + fundingIncomeUsd;
    cash += o.notional + netPnlUsd;

    if (cash > peakEquity) peakEquity = cash;
    const dd = peakEquity > 0 ? ((peakEquity - cash) / peakEquity) * 100 : 0;
    if (dd > maxDdPct) maxDdPct = dd;

    trades.push({
      candId: o.ev.rec.id,
      symbol: o.ev.rec.symbol,
      arm,
      entryTime: o.ev.entryTime,
      exitTime,
      exitReason,
      used1m: o.ev.used1m,
      gapThroughStop: o.ev.gapThroughStop,
      sameBarBothHit: o.ev.sameBarBothHit,
      notional: round(o.notional, 2),
      netPnlUsd: round(netPnlUsd, 2),
      fundingIncomeUsd: round(fundingIncomeUsd, 2),
      netReturnPct: round((netPnlUsd / o.notional) * 100, 3),
      tier: o.ev.tier,
      regime: o.ev.regime,
      isInSample: o.ev.entryTime < splitTimeSec,
      krutons: o.ev.krutons
    });
  };

  // Sort chronologically by entryTime
  const sorted = [...events].sort((a, b) => a.entryTime - b.entryTime);
  for (const ev of sorted) {
    // 1) Settle any open positions that exited <= ev.entryTime
    open.sort((a, b) => a.ev.exitTime - b.ev.exitTime);
    while (open.length > 0 && open[0].ev.exitTime <= ev.entryTime) {
      const o = open.shift()!;
      closeShort(o, o.ev.exitTime, o.ev.rawExitPrice, o.ev.exitReason);
      equity = cash + open.reduce((s, x) => s + x.notional, 0);
      if (enforceKillSwitch && !killTriggered && maxDdPct >= killDdLimit) {
        killTriggered = true;
        killDate = utcDate(o.ev.exitTime);
        while (open.length > 0) {
          const rest = open.shift()!;
          closeShort(rest, o.ev.exitTime, rest.ev.rawEntryPrice, 'kill_switch');
        }
        equity = cash;
      }
    }
    if (killTriggered) continue;

    // 2) K>=50 gate applied equally across all 3 arms (missing = NO entry)
    if (enforceK50) {
      if (ev.krutons === null) {
        missingK++;
        continue;
      }
      if (ev.krutons < 50) {
        skippedByK++;
        continue;
      }
    }

    // 3) Portfolio slot & duplicate symbol guard
    if (open.length >= maxConcurrent) {
      skippedBySlot++;
      continue;
    }
    if (open.some((o) => o.ev.rec.symbol === ev.rec.symbol)) continue;

    // 4) Frozen Arm C stressed-risk sizing (0.5% / trade + shared 2.0% portfolio budget)
    const eqNow = cash + open.reduce((s, x) => s + x.notional, 0);
    const openRiskUsd = open.reduce((s, x) => s + x.stressedRiskUsd, 0);
    const perPosRiskUsd = eqNow * (STAGE_L_SPEC.stressedRiskPerPosPct / 100);
    const remainingBudgetUsd = Math.max(0, eqNow * (STAGE_L_SPEC.stressedPortfolioBudgetPct / 100) - openRiskUsd);
    if (remainingBudgetUsd <= 0) {
      skippedByBudget++;
      continue;
    }
    const allowedRiskUsd = Math.min(perPosRiskUsd, remainingBudgetUsd);
    const fe = ev.rawEntryPrice * (1 - slipRate);
    const execCostPerUnit = fe * (2 * (feeRate + slipRate));
    const stressedRiskPerUnit = ev.stopDist + STAGE_L_SPEC.stressedAtrMult * ev.rec.atr14BeforeP + execCostPerUnit;
    if (!(stressedRiskPerUnit > 0)) continue;
    const notionalFromRisk = (allowedRiskUsd / stressedRiskPerUnit) * fe;
    const maxAlloc = eqNow * (maxAllocPct / 100);
    const notional = Math.min(notionalFromRisk, maxAlloc, cash * 0.96);
    if (notional < 25) {
      if (notionalFromRisk < 25 && cash * 0.96 >= 25) skippedByBudget++;
      else skippedByCash++;
      continue;
    }
    const entryFee = notional * feeRate;
    if (cash < notional + entryFee) {
      skippedByCash++;
      continue;
    }
    const qty = notional / fe;
    cash -= notional;
    open.push({
      ev,
      qty,
      notional,
      fillEntry: fe,
      entryFee,
      stressedRiskUsd: qty * stressedRiskPerUnit
    });
  }

  // Drain remaining open positions at end of sample
  open.sort((a, b) => a.ev.exitTime - b.ev.exitTime);
  while (open.length > 0) {
    const o = open.shift()!;
    closeShort(o, o.ev.exitTime, o.ev.rawExitPrice, o.ev.exitReason);
  }
  equity = cash;

  const wins = trades.filter((t) => t.netPnlUsd > 0);
  const losses = trades.filter((t) => t.netPnlUsd < 0);
  const gw = wins.reduce((s, t) => s + t.netPnlUsd, 0);
  const gl = Math.abs(losses.reduce((s, t) => s + t.netPnlUsd, 0));
  const totalNetUsd = round(trades.reduce((s, t) => s + t.netPnlUsd, 0), 2);
  const avgExp = (arr: SimulatedTrade[]) => (arr.length > 0 ? round(arr.reduce((s, t) => s + t.netReturnPct, 0) / arr.length, 3) : 0);
  const isArr = trades.filter((t) => t.isInSample);
  const oosArr = trades.filter((t) => !t.isInSample);
  const fArr = trades.filter((t) => t.entryTime >= FRESH_2426_SEC);
  const wf = walkForward3(trades);

  // Key Dot metric: net expectancy per ORIGINAL qualifying pump candidate (un-entered = $0 / 0%)
  const netUsdPerOriginalPump = totalOriginalPumps > 0 ? round(totalNetUsd / totalOriginalPumps, 3) : 0;
  const netPctPerOriginalPump =
    totalOriginalPumps > 0 ? round(trades.reduce((s, t) => s + t.netReturnPct, 0) / totalOriginalPumps, 4) : 0;

  // Per-tier and per-regime breakdowns
  const byTier: Record<string, { trades: number; winRatePct: number; expPct: number; pf: number; netUsd: number }> = {};
  for (const tier of ['low_cap', 'mid', 'major'] as CoinTier[]) {
    const arr = trades.filter((t) => t.tier === tier);
    const g = arr.filter((t) => t.netPnlUsd > 0).reduce((s, t) => s + t.netPnlUsd, 0);
    const l = Math.abs(arr.filter((t) => t.netPnlUsd < 0).reduce((s, t) => s + t.netPnlUsd, 0));
    byTier[tier] = {
      trades: arr.length,
      winRatePct: arr.length > 0 ? round((arr.filter((t) => t.netPnlUsd > 0).length / arr.length) * 100, 1) : 0,
      expPct: avgExp(arr),
      pf: l > 0 ? round(g / l, 2) : g > 0 ? 99 : 0,
      netUsd: round(arr.reduce((s, t) => s + t.netPnlUsd, 0), 2)
    };
  }
  const byRegime: Record<string, { trades: number; winRatePct: number; expPct: number; pf: number; netUsd: number }> = {};
  for (const reg of ['trending', 'ranging'] as Stage3Regime[]) {
    const arr = trades.filter((t) => t.regime === reg);
    const g = arr.filter((t) => t.netPnlUsd > 0).reduce((s, t) => s + t.netPnlUsd, 0);
    const l = Math.abs(arr.filter((t) => t.netPnlUsd < 0).reduce((s, t) => s + t.netPnlUsd, 0));
    byRegime[reg] = {
      trades: arr.length,
      winRatePct: arr.length > 0 ? round((arr.filter((t) => t.netPnlUsd > 0).length / arr.length) * 100, 1) : 0,
      expPct: avgExp(arr),
      pf: l > 0 ? round(g / l, 2) : g > 0 ? 99 : 0,
      netUsd: round(arr.reduce((s, t) => s + t.netPnlUsd, 0), 2)
    };
  }

  const exitCounts = {
    stop_loss: trades.filter((t) => t.exitReason === 'stop_loss').length,
    take_profit: trades.filter((t) => t.exitReason === 'take_profit').length,
    time_stop: trades.filter((t) => t.exitReason === 'time_stop').length,
    kill_switch: trades.filter((t) => t.exitReason === 'kill_switch').length
  };

  const profitFactor = gl > 0 ? round(gw / gl, 2) : gw > 0 ? 99 : 0;
  const gatePassed =
    trades.length >= 20 &&
    avgExp(trades) > 0 &&
    profitFactor > 1 &&
    isArr.length >= 5 &&
    avgExp(isArr) > 0 &&
    oosArr.length >= 5 &&
    avgExp(oosArr) > 0 &&
    fArr.length >= 5 &&
    avgExp(fArr) > 0 &&
    wf.wfPassed === 3;

  return {
    arm,
    enforceK50,
    enforceKillSwitch,
    trades: trades.length,
    used1mTrades: trades.filter((t) => t.used1m).length,
    gapThroughStops: trades.filter((t) => t.gapThroughStop).length,
    sameBarStopFirst: trades.filter((t) => t.sameBarBothHit).length,
    winRatePct: trades.length > 0 ? round((wins.length / trades.length) * 100, 1) : 0,
    finalEquity: round(equity, 2),
    totalNetUsd,
    totalReturnPct: round(((equity - startEq) / startEq) * 100, 2),
    totalFundingIncomeUsd: round(trades.reduce((s, t) => s + t.fundingIncomeUsd, 0), 2),
    maxDdPct: round(maxDdPct, 2),
    killSwitchTriggered: killTriggered,
    killSwitchDate: killDate,
    expectancyPct: avgExp(trades),
    netUsdPerOriginalPump,
    netPctPerOriginalPump,
    profitFactor,
    isTrades: isArr.length,
    isExpPct: avgExp(isArr),
    oosTrades: oosArr.length,
    oosExpPct: avgExp(oosArr),
    fresh2426Trades: fArr.length,
    fresh2426ExpPct: avgExp(fArr),
    wfPassed: wf.wfPassed,
    folds: wf.folds,
    exitCounts,
    skippedByK,
    missingK,
    skippedByBudget,
    skippedBySlot,
    skippedByCash,
    byTier,
    byRegime,
    gatePassed
  };
}

async function main(): Promise<void> {
  const t0 = Date.now();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krutons-stagel-eval-'));

  try {
    const cands: RawPumpCandidateRecord[] = [];
    await readNdjsonGz<RawPumpCandidateRecord>(IN_CANDS_GZ, (r) => cands.push(r));
    cands.sort((a, b) => a.pTime - b.pTime);
    console.log(`[stage-l-eval] Loaded ${cands.length} qualifying >=15% 15m pump candidates`);

    // Load PIT tiers + causal daily regime lookup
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

    // --- 1) UNCONDITIONAL BASE RATE (BEFORE ANY ENTRY!) ---
    const ret1: number[] = [];
    const ret4: number[] = [];
    const ret8: number[] = [];
    let failedHigh = 0;
    let retraceOk = 0;
    let abovePrev = 0;
    let sig2 = 0;
    let sig3 = 0;
    let all3 = 0;
    for (const c of cands) {
      const pClose = c.pBar[4];
      const eClose = c.eBar[4];
      if (pClose > 0) {
        ret1.push(((eClose / pClose) - 1) * 100);
        if (c.forwardBars[2]) ret4.push(((c.forwardBars[2][4] / pClose) - 1) * 100); // P+4
        if (c.forwardBars[6]) ret8.push(((c.forwardBars[6][4] / pClose) - 1) * 100); // P+8 (2h)
      }
      if (c.confirm.failedHigh) failedHigh++;
      if (c.confirm.retraceOk) retraceOk++;
      if (c.confirm.abovePrevClose) abovePrev++;
      if (c.confirm.signal2Passed) sig2++;
      if (c.confirm.signal3Passed) sig3++;
      if (c.confirm.confirmed) all3++;
    }
    const baseRate = {
      totalQualifyingPumps: cands.length,
      uniqueSymbols: new Set(cands.map((c) => c.symbol)).size,
      firstPumpDate: cands.length ? utcDate(cands[0].pTime) : null,
      lastPumpDate: cands.length ? utcDate(cands[cands.length - 1].pTime) : null,
      pumpReturnPctDist: distStats(cands.map((c) => c.pumpReturnPct)),
      unconditionalFwd1Bar15mPct: distStats(ret1),
      unconditionalFwd4Bars1hPct: distStats(ret4),
      unconditionalFwd8Bars2hPct: distStats(ret8),
      signalRatesPct: {
        failedHigh: cands.length ? round((failedHigh / cands.length) * 100, 1) : 0,
        retraceGe35: cands.length ? round((retraceOk / cands.length) * 100, 1) : 0,
        closeAbovePrevClose: cands.length ? round((abovePrev / cands.length) * 100, 1) : 0,
        signal2PassedAll: cands.length ? round((sig2 / cands.length) * 100, 1) : 0,
        signal3TakerBuyLe45: cands.length ? round((sig3 / cands.length) * 100, 1) : 0,
        confirmedAll3: cands.length ? round((all3 / cands.length) * 100, 1) : 0
      },
      confirmedCount: all3
    };
    console.log(`[stage-l-eval] BASE RATE: ${cands.length} pumps (${baseRate.uniqueSymbols} syms) | fwd 2h median=${baseRate.unconditionalFwd8Bars2hPct.median}% mean=${baseRate.unconditionalFwd8Bars2hPct.mean}% | confirmedAll3=${all3} (${baseRate.signalRatesPct.confirmedAll3}%)`);

    // --- 2) FETCH 1m DAILY ZIPs FOR EXACT EXECUTION AROUND FILLS/EXITS ---
    // Fetch 1m daily ZIPs for ALL candidate (symbol, date) days covering [eTime .. eTime + 10*900s]
    // Cap only if absurdly huge (>2500 days); report exact 1m coverage honestly!
    const dayKeys = new Set<string>();
    for (const c of cands) {
      dayKeys.add(`${c.symbol}:${utcDate(c.eTime)}`);
      dayKeys.add(`${c.symbol}:${utcDate(c.eTime + 10 * 900)}`);
    }
    const dayList = Array.from(dayKeys).sort();
    const bars1mBySymDay = new Map<string, SimpleBar[]>();
    let m1Ok = 0;
    let m1CsOk = 0;
    let m1Missing = 0;
    const m1Limit = Math.min(dayList.length, 4000);
    console.log(`[stage-l-eval] Fetching ${m1Limit}/${dayList.length} 1m daily ZIPs for fill/exit precision...`);

    const BATCH = 200;
    for (let i = 0; i < m1Limit; i += BATCH) {
      const slice = dayList.slice(i, i + BATCH);
      const tasks = slice.map((dk) => {
        const [sym, date] = dk.split(':');
        return {
          dk, sym, date,
          zipPath: path.join(tmpDir, `1m_${sym}_${date}.zip`),
          csPath: path.join(tmpDir, `1m_${sym}_${date}.CHECKSUM`)
        };
      });
      const cfgLines: string[] = [];
      for (const t of tasks) {
        const url = `https://data.binance.vision/data/futures/um/daily/klines/${t.sym}/1m/${t.sym}-1m-${t.date}.zip`;
        cfgLines.push(`url = "${url}"`, `output = "${t.zipPath}"`, `url = "${url}.CHECKSUM"`, `output = "${t.csPath}"`);
      }
      const cfgPath = path.join(tmpDir, 'curl_1m.txt');
      fs.writeFileSync(cfgPath, cfgLines.join('\n'));
      try {
        await execFileAsync('curl', ['-sZ', '--parallel-max', '64', '--retry', '1', '--max-time', '20', '-K', cfgPath]);
      } catch { /* individual 404s checked below */ }

      for (const t of tasks) {
        if (!fs.existsSync(t.zipPath)) { m1Missing++; continue; }
        const buf = fs.readFileSync(t.zipPath);
        if (!isZipBuffer(buf)) {
          m1Missing++;
          try { fs.unlinkSync(t.zipPath); } catch { /* ignore */ }
          if (fs.existsSync(t.csPath)) try { fs.unlinkSync(t.csPath); } catch { /* ignore */ }
          continue;
        }
        if (fs.existsSync(t.csPath)) {
          const exp = fs.readFileSync(t.csPath, 'utf8').trim().split(/\s+/)[0]?.toLowerCase() ?? '';
          const act = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
          if (/^[a-f0-9]{64}$/.test(exp) && exp === act) m1CsOk++;
        }
        try {
          const { stdout } = await execFileAsync('unzip', ['-p', t.zipPath], { maxBuffer: 12 * 1024 * 1024 });
          bars1mBySymDay.set(t.dk, parse1mCsv(stdout));
          m1Ok++;
        } catch { m1Missing++; }
        finally {
          try { fs.unlinkSync(t.zipPath); } catch { /* ignore */ }
          if (fs.existsSync(t.csPath)) try { fs.unlinkSync(t.csPath); } catch { /* ignore */ }
        }
      }
    }
    console.log(`[stage-l-eval] 1m daily ZIPs: ok=${m1Ok}, sha256=${m1CsOk}, miss=${m1Missing}`);

    // --- 3) FETCH EXACT 8h FUNDING RATE ZIPs FOR MONTHS CROSSING A FUNDING BOUNDARY ---
    const fundMonths = new Set<string>();
    for (const c of cands) {
      fundMonths.add(`${c.symbol}:${utcYm(c.eTime)}`);
      fundMonths.add(`${c.symbol}:${utcYm(c.eTime + 10 * 900)}`);
    }
    const fmList = Array.from(fundMonths).sort();
    const fundingBySymHour = new Map<string, Map<number, number>>();
    let fundOk = 0;
    let fundMiss = 0;
    console.log(`[stage-l-eval] Fetching ${fmList.length} exact 8h fundingRate monthly ZIPs...`);
    for (let i = 0; i < fmList.length; i += 250) {
      const slice = fmList.slice(i, i + 250);
      const tasks = slice.map((fk) => {
        const [sym, ym] = fk.split(':');
        return { sym, ym, zipPath: path.join(tmpDir, `fr_${sym}_${ym}.zip`) };
      });
      const cfgLines: string[] = [];
      for (const t of tasks) {
        const url = `https://data.binance.vision/data/futures/um/monthly/fundingRate/${t.sym}/${t.sym}-fundingRate-${t.ym}.zip`;
        cfgLines.push(`url = "${url}"`, `output = "${t.zipPath}"`);
      }
      const cfgPath = path.join(tmpDir, 'curl_fr.txt');
      fs.writeFileSync(cfgPath, cfgLines.join('\n'));
      try {
        await execFileAsync('curl', ['-sZ', '--parallel-max', '64', '--retry', '1', '--max-time', '15', '-K', cfgPath]);
      } catch { /* ignore individual 404s */ }
      for (const t of tasks) {
        if (!fs.existsSync(t.zipPath)) { fundMiss++; continue; }
        const buf = fs.readFileSync(t.zipPath);
        if (!isZipBuffer(buf)) { fundMiss++; try { fs.unlinkSync(t.zipPath); } catch { /* ignore */ } continue; }
        try {
          const { stdout } = await execFileAsync('unzip', ['-p', t.zipPath], { maxBuffer: 4 * 1024 * 1024 });
          const parsed = parseFundingCsv(stdout);
          let m = fundingBySymHour.get(t.sym);
          if (!m) { m = new Map(); fundingBySymHour.set(t.sym, m); }
          for (const [h, r] of parsed.entries()) m.set(h, r);
          fundOk++;
        } catch { fundMiss++; }
        finally { try { fs.unlinkSync(t.zipPath); } catch { /* ignore */ } }
      }
    }
    console.log(`[stage-l-eval] Funding ZIPs: ok=${fundOk}, miss=${fundMiss}`);

    const get1mWindow = (sym: string, startSec: number, maxBars1m: number): SimpleBar[] => {
      const endSec = startSec + maxBars1m * 60;
      const d1 = utcDate(startSec);
      const d2 = utcDate(endSec);
      const b1 = bars1mBySymDay.get(`${sym}:${d1}`) ?? [];
      const b2 = d2 !== d1 ? bars1mBySymDay.get(`${sym}:${d2}`) ?? [] : [];
      const combined = b2.length ? [...b1, ...b2] : b1;
      return combined.filter((b) => b.time >= startSec && b.time < endSec).sort((a, b) => a.time - b.time);
    };

    const getCrossedFunding = (sym: string, entrySec: number, exitSec: number): number | null => {
      const m = fundingBySymHour.get(sym);
      if (!m) return null;
      let sum = 0;
      const hStart = Math.ceil(entrySec / 3600) * 3600;
      for (let h = hStart; h <= exitSec; h += 3600) {
        const r = m.get(h);
        if (r !== undefined) sum += r;
      }
      return sum;
    };

    // --- 4) BUILD EVENTS FOR ARMS A, B, AND C ---
    const buildArmEvent = (rec: RawPumpCandidateRecord, arm: 'A' | 'B' | 'C'): ArmCandidate | null => {
      if (arm === 'C' && !rec.confirm.confirmed) return null;
      const entryTime = arm === 'A' ? rec.eTime : rec.eTime + 900;
      const m1Bars = get1mWindow(rec.symbol, entryTime, STAGE_L_SPEC.timeStopBars15m * 15);
      const bars15m =
        arm === 'A'
          ? [unpack(rec.eBar), ...rec.forwardBars.map(unpack)]
          : rec.forwardBars.map(unpack);
      const use1m = m1Bars.length >= 90; // >= 75% of the 120 1m bars present
      const execBars = use1m ? m1Bars : bars15m;
      if (execBars.length === 0) return null;
      const rawEntryPrice = execBars[0].open;
      const lv = computePumpShortLevels(rawEntryPrice, rec.pBar[2], rec.atr14BeforeP);
      if (!lv.valid) return null;
      const res = resolvePumpShortOnBars({
        rawEntryPrice,
        stopPrice: lv.stopPrice,
        targetPrice: lv.targetPrice,
        forwardBars: execBars,
        maxBars: use1m ? STAGE_L_SPEC.timeStopBars15m * 15 : STAGE_L_SPEC.timeStopBars15m
      });
      if (!res) return null;

      const ym = utcYm(rec.pTime);
      const dateStr = utcDate(rec.pTime);
      const tier = pitBySym.get(rec.symbol)?.get(ym) ?? 'low_cap';
      const regime = regimeBySymDate.get(rec.symbol)?.get(dateStr) ?? 'ranging';

      return {
        rec,
        entryTime,
        rawEntryPrice,
        stopPrice: lv.stopPrice,
        targetPrice: lv.targetPrice,
        stopDist: lv.stopDist,
        exitTime: res.exitTime,
        rawExitPrice: res.rawExitPrice,
        exitReason: res.exitReason,
        used1m: use1m,
        gapThroughStop: res.gapThroughStop,
        sameBarBothHit: res.sameBarBothHit,
        priceNetReturnPct: res.netReturnPct,
        fundingRateCrossed: getCrossedFunding(rec.symbol, entryTime, res.exitTime),
        krutons: arm === 'A' ? rec.kBeforeP : rec.kBeforeE,
        tier,
        regime
      };
    };

    const eventsA: ArmCandidate[] = [];
    const eventsB: ArmCandidate[] = [];
    const eventsC: ArmCandidate[] = [];
    let skipInvalidA = 0;
    let skipInvalidB = 0;
    let skipInvalidC = 0;
    for (const c of cands) {
      const ea = buildArmEvent(c, 'A');
      if (ea) eventsA.push(ea); else skipInvalidA++;
      const eb = buildArmEvent(c, 'B');
      if (eb) eventsB.push(eb); else skipInvalidB++;
      if (c.confirm.confirmed) {
        const ec = buildArmEvent(c, 'C');
        if (ec) eventsC.push(ec); else skipInvalidC++;
      }
    }

    const minT = cands.length ? cands[0].pTime : 0;
    const maxT = cands.length ? cands[cands.length - 1].pTime : 0;
    const splitTimeSec = minT + (maxT - minT) * 0.65;

    // Run primary (K>=50, KILL=ON 15%), ungated (K>=0, KILL=ON 15%), and KILL=OFF context
    const resK50KillOn = {
      A: runPortfolioShortArm({ arm: 'A', events: eventsA, totalOriginalPumps: cands.length, splitTimeSec, enforceK50: true, enforceKillSwitch: true }),
      B: runPortfolioShortArm({ arm: 'B', events: eventsB, totalOriginalPumps: cands.length, splitTimeSec, enforceK50: true, enforceKillSwitch: true }),
      C: runPortfolioShortArm({ arm: 'C', events: eventsC, totalOriginalPumps: cands.length, splitTimeSec, enforceK50: true, enforceKillSwitch: true })
    };
    const resK50KillOff = {
      A: runPortfolioShortArm({ arm: 'A', events: eventsA, totalOriginalPumps: cands.length, splitTimeSec, enforceK50: true, enforceKillSwitch: false }),
      B: runPortfolioShortArm({ arm: 'B', events: eventsB, totalOriginalPumps: cands.length, splitTimeSec, enforceK50: true, enforceKillSwitch: false }),
      C: runPortfolioShortArm({ arm: 'C', events: eventsC, totalOriginalPumps: cands.length, splitTimeSec, enforceK50: true, enforceKillSwitch: false })
    };
    const resUngatedKillOn = {
      A: runPortfolioShortArm({ arm: 'A', events: eventsA, totalOriginalPumps: cands.length, splitTimeSec, enforceK50: false, enforceKillSwitch: true }),
      B: runPortfolioShortArm({ arm: 'B', events: eventsB, totalOriginalPumps: cands.length, splitTimeSec, enforceK50: false, enforceKillSwitch: true }),
      C: runPortfolioShortArm({ arm: 'C', events: eventsC, totalOriginalPumps: cands.length, splitTimeSec, enforceK50: false, enforceKillSwitch: true })
    };
    const resUngatedKillOff = {
      A: runPortfolioShortArm({ arm: 'A', events: eventsA, totalOriginalPumps: cands.length, splitTimeSec, enforceK50: false, enforceKillSwitch: false }),
      B: runPortfolioShortArm({ arm: 'B', events: eventsB, totalOriginalPumps: cands.length, splitTimeSec, enforceK50: false, enforceKillSwitch: false }),
      C: runPortfolioShortArm({ arm: 'C', events: eventsC, totalOriginalPumps: cands.length, splitTimeSec, enforceK50: false, enforceKillSwitch: false })
    };

    const cBeatsAB =
      resK50KillOn.C.netUsdPerOriginalPump > resK50KillOn.A.netUsdPerOriginalPump &&
      resK50KillOn.C.netUsdPerOriginalPump > resK50KillOn.B.netUsdPerOriginalPump;
    const passAll = resK50KillOn.C.gatePassed && cBeatsAB;

    const payload = {
      stage: 'Stage L — Pump Exhaustion Short (15m)',
      runAt: new Date().toISOString(),
      elapsedSeconds: round((Date.now() - t0) / 1000, 1),
      researchOnly: true,
      spec: STAGE_L_SPEC,
      executionAudit: {
        m1DaysTotal: dayList.length,
        m1DaysFetchedCap: m1Limit,
        m1ZipsOk: m1Ok,
        m1Sha256Verified: m1CsOk,
        m1Missing: m1Missing,
        fundingMonthsTotal: fmList.length,
        fundingZipsOk: fundOk,
        fundingZipsMissing: fundMiss,
        invalidSkipped: { A: skipInvalidA, B: skipInvalidB, C: skipInvalidC },
        validEvents: { A: eventsA.length, B: eventsB.length, C: eventsC.length }
      },
      baseRate,
      resultsK50KillOn: resK50KillOn,
      resultsK50KillOffContext: resK50KillOff,
      resultsUngatedKillOn: resUngatedKillOn,
      resultsUngatedKillOffContext: resUngatedKillOff,
      verdict: {
        cGatePassedK50KillOn: resK50KillOn.C.gatePassed,
        cBeatsAandBPerOriginalPump: cBeatsAB,
        finalDecision: passAll ? 'PASS' : 'ARCHIVE'
      }
    };
    fs.writeFileSync(OUT_JSON, JSON.stringify(payload, null, 2));

    console.log('\n=== STAGE L SUMMARY (K>=50, KILL=ON 15%) ===');
    for (const k of ['A', 'B', 'C'] as const) {
      const r = resK50KillOn[k];
      console.log(`Arm ${k}: ${r.trades}t (1m:${r.used1mTrades}) ret=${r.totalReturnPct}% DD=${r.maxDdPct}% kill=${r.killSwitchTriggered}${r.killSwitchDate ? `(${r.killSwitchDate})` : ''} exp=${r.expectancyPct}% PF=${r.profitFactor} $/origPump=$${r.netUsdPerOriginalPump} IS=${r.isExpPct}% OOS=${r.oosExpPct}% F24-26=${r.fresh2426ExpPct}% WF=${r.wfPassed}/3 gate=${r.gatePassed}`);
    }
    console.log(`FINAL DECISION: ${payload.verdict.finalDecision} | Saved -> ${OUT_JSON}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[stage-l-eval] Fatal:', err);
  process.exit(1);
});
