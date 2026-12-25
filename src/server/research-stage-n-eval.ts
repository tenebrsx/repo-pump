import fs from 'fs';
import path from 'path';
import readline from 'readline';
import zlib from 'zlib';
import type { Candle } from '../shared/types';
import { classifyStage3Regime, REGIME_THRESHOLDS, type CoinTier, type Stage3Regime } from './classification';
import { round } from './indicators';
import type { RawPumpCandidateRecord } from './research-stage-l-fetch';

// =====================================================================
// STAGE N — LONG-SIDE 15m POST-PUMP CONTINUATION TEST (ONE BOUNDED TEST)
// PAPER ONLY, measurement only, NO live changes, NO wiring, NO re-fetch.
// Uses ONLY existing local files on disk:
//   - data/stage_l/pump_candidates_15m.ndjson.gz (2,718 pumps, 515 active syms / 537 perps)
//   - data/stage_l/stage_l_results.json (diagnostic base-rate reference)
//   - data/stage_b/pit_tiers_monthly.ndjson.gz
//   - data/stage_a/perp_d1.ndjson.gz + perp_only_funding_daily.ndjson.gz
// Plain disclosure:
//   - Temp 1m daily ZIPs & 336-pair 8h funding ZIPs from Stage L were cleaned
//     up after eval, so under strict "NO re-fetch" this run uses completed
//     15m OHLC bars (conservative stop-first, gap-through fills at open)
//     and local pro-rated daily funding for the 201 perp-primary pairs only.
// =====================================================================

const STAGE_A_DIR = path.resolve(process.cwd(), 'data/stage_a');
const STAGE_B_DIR = path.resolve(process.cwd(), 'data/stage_b');
const STAGE_L_DIR = path.resolve(process.cwd(), 'data/stage_l');
const OUT_DIR = path.resolve(process.cwd(), 'data/stage_n');
const OUT_JSON = path.join(OUT_DIR, 'stage_n_results.json');

const FEE_RATE = 0.001; // 0.1% per side
const SLIP_RATE = 0.001; // 10 bps per side
const STOP_ATR_MULT = 0.25;
const TIME_STOP_BARS = 8; // 8 x 15m = 2h
const STRESSED_RISK_PER_POS_PCT = 0.5;
const STRESSED_BUDGET_PCT = 2.0;
const STRESSED_ATR_MULT = 0.5;
const MAX_CONCURRENT = 5;
const MAX_ALLOC_PCT = 25;
const KILL_DD_PCT = 15;
const FRESH_2426_SEC = Math.floor(Date.parse('2024-01-01T00:00:00Z') / 1000);

// Stage M diagnostic base rate (next_2h)
const BASE_RATE_2H = { meanPct: 3.061, medianPct: 0.848, pctNegative: 47.8 };

type BarTuple = [number, number, number, number, number, number, number];
type SimpleBar = { time: number; open: number; high: number; low: number; close: number };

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

function utcDate(tSec: number): string {
  return new Date(tSec * 1000).toISOString().slice(0, 10);
}

function utcYm(tSec: number): string {
  return new Date(tSec * 1000).toISOString().slice(0, 7);
}

function unpack(b: [number, number, number, number, number, number, number, number]): SimpleBar {
  return { time: b[0], open: b[1], high: b[2], low: b[3], close: b[4] };
}

export function resolveLongContinuation15m(params: {
  pumpLow: number;
  atr14BeforeP: number;
  bars8: SimpleBar[]; // starting at E (bar 0 = E, bar 7 = P+8)
  feeRate?: number;
  slipRate?: number;
}): {
  valid: boolean;
  rawEntryPrice: number;
  stopPrice: number;
  exitTime: number;
  rawExitPrice: number;
  exitReason: 'stop_loss' | 'time_stop';
  barsHeld: number;
  gapThroughStop: boolean;
  netReturnPct: number;
} | null {
  const { pumpLow, atr14BeforeP, bars8 } = params;
  const feeRate = params.feeRate ?? FEE_RATE;
  const slipRate = params.slipRate ?? SLIP_RATE;
  if (bars8.length === 0) return null;

  const rawEntryPrice = bars8[0].open;
  if (!(rawEntryPrice > 0) || !(pumpLow > 0)) return null;
  const safeAtr = Number.isFinite(atr14BeforeP) && atr14BeforeP > 0 ? atr14BeforeP : 0;
  const stopPrice = pumpLow - STOP_ATR_MULT * safeAtr;
  if (!(stopPrice > 0) || stopPrice >= rawEntryPrice) {
    return {
      valid: false,
      rawEntryPrice,
      stopPrice,
      exitTime: bars8[0].time,
      rawExitPrice: rawEntryPrice,
      exitReason: 'stop_loss',
      barsHeld: 0,
      gapThroughStop: false,
      netReturnPct: 0
    };
  }

  const limit = Math.min(bars8.length, TIME_STOP_BARS);
  let exitTime = bars8[limit - 1].time;
  let rawExitPrice = bars8[limit - 1].close;
  let exitReason: 'stop_loss' | 'time_stop' = 'time_stop';
  let barsHeld = limit;
  let gapThroughStop = false;

  for (let i = 0; i < limit; i++) {
    const b = bars8[i];
    // Gap-through stop at bar open (worse fill for a long if open < stop)
    if (b.open <= stopPrice) {
      exitTime = b.time;
      rawExitPrice = b.open;
      exitReason = 'stop_loss';
      barsHeld = i + 1;
      gapThroughStop = b.open < stopPrice;
      break;
    }
    // Conservative intrabar stop-first
    if (b.low <= stopPrice) {
      exitTime = b.time;
      rawExitPrice = stopPrice;
      exitReason = 'stop_loss';
      barsHeld = i + 1;
      break;
    }
  }

  const fillEntry = rawEntryPrice * (1 + slipRate);
  const fillExit = rawExitPrice * (1 - slipRate);
  const pricePnlFrac = (fillExit - fillEntry) / fillEntry;
  const feeFrac = feeRate + feeRate * (fillExit / fillEntry);
  const netReturnPct = (pricePnlFrac - feeFrac) * 100;

  return {
    valid: true,
    rawEntryPrice,
    stopPrice,
    exitTime,
    rawExitPrice,
    exitReason,
    barsHeld,
    gapThroughStop,
    netReturnPct: round(netReturnPct, 4)
  };
}

interface LongEvent {
  rec: RawPumpCandidateRecord;
  entryTime: number;
  rawEntryPrice: number;
  stopPrice: number;
  stopDist: number;
  exitTime: number;
  rawExitPrice: number;
  exitReason: 'stop_loss' | 'time_stop';
  gapThroughStop: boolean;
  fundingRatePaid: number | null; // long PAYS +funding (subtracts)
  tier: CoinTier;
  regime: Stage3Regime;
  cell: string;
  krutons: number | null;
}

interface TradeOut {
  symbol: string;
  entryTime: number;
  exitTime: number;
  exitReason: 'stop_loss' | 'time_stop' | 'kill_switch';
  gapThroughStop: boolean;
  notional: number;
  netPnlUsd: number;
  priceOnlyNetPnlUsd: number;
  fundingCostUsd: number;
  netReturnPct: number;
  tier: CoinTier;
  regime: Stage3Regime;
  cell: string;
  isInSample: boolean;
}

function medianOf(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return round(s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2, 3);
}

function walkForward3(trades: TradeOut[]) {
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

function runArm(params: {
  arm: 'A' | 'B' | 'C';
  events: LongEvent[];
  splitTimeSec: number;
  enforceK50: boolean;
  enforceKillSwitch: boolean;
}) {
  const { arm, events, splitTimeSec, enforceK50, enforceKillSwitch } = params;
  const startEq = 10_000;
  let cash = startEq;
  let peakEq = startEq;
  let maxDdPct = 0;
  let killTriggered = false;
  let killDate: string | null = null;
  let skippedByK = 0;
  let missingK = 0;
  let skippedByBudget = 0;
  let skippedBySlot = 0;
  let skippedByCash = 0;

  interface OpenLong {
    ev: LongEvent;
    qty: number;
    notional: number;
    fillEntry: number;
    entryFee: number;
    stressedRiskUsd: number;
  }
  const open: OpenLong[] = [];
  const trades: TradeOut[] = [];

  const closeLong = (o: OpenLong, exitTime: number, rawExitPrice: number, exitReason: TradeOut['exitReason']) => {
    const fillExit = rawExitPrice * (1 - SLIP_RATE);
    const exitNotional = o.qty * fillExit;
    const exitFee = exitNotional * FEE_RATE;
    const pricePnl = (fillExit - o.fillEntry) * o.qty;
    const fundingCostUsd = o.ev.fundingRatePaid !== null ? o.notional * o.ev.fundingRatePaid : 0;
    const priceOnlyNet = pricePnl - o.entryFee - exitFee;
    const netPnlUsd = priceOnlyNet - fundingCostUsd;
    cash += o.notional + netPnlUsd;

    const eqNow = cash + open.reduce((s, x) => s + x.notional, 0);
    if (eqNow > peakEq) peakEq = eqNow;
    const dd = peakEq > 0 ? ((peakEq - eqNow) / peakEq) * 100 : 0;
    if (dd > maxDdPct) maxDdPct = dd;

    trades.push({
      symbol: o.ev.rec.symbol,
      entryTime: o.ev.entryTime,
      exitTime,
      exitReason,
      gapThroughStop: o.ev.gapThroughStop,
      notional: round(o.notional, 2),
      netPnlUsd: round(netPnlUsd, 2),
      priceOnlyNetPnlUsd: round(priceOnlyNet, 2),
      fundingCostUsd: round(fundingCostUsd, 2),
      netReturnPct: round((netPnlUsd / o.notional) * 100, 3),
      tier: o.ev.tier,
      regime: o.ev.regime,
      cell: o.ev.cell,
      isInSample: o.ev.entryTime < splitTimeSec
    });
  };

  const sorted = [...events].sort((a, b) => a.entryTime - b.entryTime);
  for (const ev of sorted) {
    open.sort((a, b) => a.ev.exitTime - b.ev.exitTime);
    while (open.length > 0 && open[0].ev.exitTime <= ev.entryTime) {
      const o = open.shift()!;
      closeLong(o, o.ev.exitTime, o.ev.rawExitPrice, o.ev.exitReason);
      if (enforceKillSwitch && !killTriggered && maxDdPct >= KILL_DD_PCT) {
        killTriggered = true;
        killDate = utcDate(o.ev.exitTime);
        while (open.length > 0) {
          const rest = open.shift()!;
          closeLong(rest, o.ev.exitTime, rest.ev.rawEntryPrice, 'kill_switch');
        }
      }
    }
    if (killTriggered) continue;

    if (enforceK50) {
      if (ev.krutons === null) { missingK++; continue; }
      if (ev.krutons < 50) { skippedByK++; continue; }
    }
    if (open.length >= MAX_CONCURRENT) { skippedBySlot++; continue; }
    if (open.some((o) => o.ev.rec.symbol === ev.rec.symbol)) continue;

    const eqNow = cash + open.reduce((s, x) => s + x.notional, 0);
    const openRiskUsd = open.reduce((s, x) => s + x.stressedRiskUsd, 0);
    const perPosRiskUsd = eqNow * (STRESSED_RISK_PER_POS_PCT / 100);
    const remBudget = Math.max(0, eqNow * (STRESSED_BUDGET_PCT / 100) - openRiskUsd);
    if (remBudget <= 0) { skippedByBudget++; continue; }

    const allowedRiskUsd = Math.min(perPosRiskUsd, remBudget);
    const fe = ev.rawEntryPrice * (1 + SLIP_RATE);
    const execCostPerUnit = fe * (2 * (FEE_RATE + SLIP_RATE));
    const rpu = ev.stopDist + STRESSED_ATR_MULT * ev.rec.atr14BeforeP + execCostPerUnit;
    if (!(rpu > 0)) continue;
    const notionalFromRisk = (allowedRiskUsd / rpu) * fe;
    const maxAlloc = eqNow * (MAX_ALLOC_PCT / 100);
    const notional = Math.min(notionalFromRisk, maxAlloc, cash * 0.96);
    if (notional < 25) {
      if (notionalFromRisk < 25 && cash * 0.96 >= 25) skippedByBudget++;
      else skippedByCash++;
      continue;
    }
    const entryFee = notional * FEE_RATE;
    if (cash < notional + entryFee) { skippedByCash++; continue; }
    const qty = notional / fe;
    cash -= notional;
    open.push({ ev, qty, notional, fillEntry: fe, entryFee, stressedRiskUsd: qty * rpu });
  }

  open.sort((a, b) => a.ev.exitTime - b.ev.exitTime);
  while (open.length > 0) {
    const o = open.shift()!;
    closeLong(o, o.ev.exitTime, o.ev.rawExitPrice, o.ev.exitReason);
  }

  const wins = trades.filter((t) => t.netPnlUsd > 0);
  const losses = trades.filter((t) => t.netPnlUsd < 0);
  const gw = wins.reduce((s, t) => s + t.netPnlUsd, 0);
  const gl = Math.abs(losses.reduce((s, t) => s + t.netPnlUsd, 0));
  const totalNetUsd = round(trades.reduce((s, t) => s + t.netPnlUsd, 0), 2);
  const totalPriceOnlyNetUsd = round(trades.reduce((s, t) => s + t.priceOnlyNetPnlUsd, 0), 2);
  const totalFundingCostUsd = round(trades.reduce((s, t) => s + t.fundingCostUsd, 0), 2);
  const avgExp = (arr: TradeOut[]) => (arr.length > 0 ? round(arr.reduce((s, t) => s + t.netReturnPct, 0) / arr.length, 3) : 0);
  const medExp = (arr: TradeOut[]) => medianOf(arr.map((t) => t.netReturnPct));
  const pctNeg = (arr: TradeOut[]) => (arr.length > 0 ? round((arr.filter((t) => t.netReturnPct < 0).length / arr.length) * 100, 1) : 0);

  const isArr = trades.filter((t) => t.isInSample);
  const oosArr = trades.filter((t) => !t.isInSample);
  const fArr = trades.filter((t) => t.entryTime >= FRESH_2426_SEC);
  const wf = walkForward3(trades);

  // exTop1 & exTop10 by symbol/trade netPnlUsd
  const sortedTradesDesc = [...trades].sort((a, b) => b.netPnlUsd - a.netPnlUsd);
  const top1Usd = sortedTradesDesc.slice(0, 1).reduce((s, t) => s + t.netPnlUsd, 0);
  const top10Usd = sortedTradesDesc.slice(0, 10).reduce((s, t) => s + t.netPnlUsd, 0);
  const exTop1NetUsd = round(totalNetUsd - top1Usd, 2);
  const exTop10NetUsd = round(totalNetUsd - top10Usd, 2);
  const exTop10ExpPct = sortedTradesDesc.length > 10 ? avgExp(sortedTradesDesc.slice(10)) : 0;

  // Per tier x regime breakdown
  const byCell: Record<string, { trades: number; expPct: number; medianPct: number; pctNeg: number; pf: number; netUsd: number }> = {};
  for (const tier of ['major', 'mid', 'low_cap'] as CoinTier[]) {
    for (const reg of ['trending', 'ranging'] as Stage3Regime[]) {
      const ck = `${tier}:${reg}`;
      const arr = trades.filter((t) => t.cell === ck);
      const g = arr.filter((t) => t.netPnlUsd > 0).reduce((s, t) => s + t.netPnlUsd, 0);
      const l = Math.abs(arr.filter((t) => t.netPnlUsd < 0).reduce((s, t) => s + t.netPnlUsd, 0));
      byCell[ck] = {
        trades: arr.length,
        expPct: avgExp(arr),
        medianPct: medExp(arr),
        pctNeg: pctNeg(arr),
        pf: l > 0 ? round(g / l, 2) : g > 0 ? 99 : 0,
        netUsd: round(arr.reduce((s, t) => s + t.netPnlUsd, 0), 2)
      };
    }
  }

  const pf = gl > 0 ? round(gw / gl, 2) : gw > 0 ? 99 : 0;
  const meanPct = avgExp(trades);
  const medianPct = medExp(trades);
  const negPct = pctNeg(trades);
  const gatePassed =
    trades.length >= 20 &&
    meanPct > 0 &&
    pf > 1 &&
    isArr.length >= 5 &&
    avgExp(isArr) > 0 &&
    oosArr.length >= 5 &&
    avgExp(oosArr) > 0 &&
    fArr.length >= 5 &&
    avgExp(fArr) > 0 &&
    wf.wfPassed === 3;
  const beatsBaseRate =
    meanPct > BASE_RATE_2H.meanPct &&
    medianPct > BASE_RATE_2H.medianPct &&
    negPct < BASE_RATE_2H.pctNegative;

  return {
    arm,
    enforceK50,
    enforceKillSwitch,
    trades: trades.length,
    winRatePct: trades.length > 0 ? round((wins.length / trades.length) * 100, 1) : 0,
    pctNegative: negPct,
    finalEquity: round(cash, 2),
    totalNetUsd,
    totalPriceOnlyNetUsd,
    totalFundingCostUsd,
    totalReturnPct: round(((cash - startEq) / startEq) * 100, 2),
    maxDdPct: round(maxDdPct, 2),
    killSwitchTriggered: killTriggered,
    killSwitchDate: killDate,
    expectancyPct: meanPct,
    medianPct,
    profitFactor: pf,
    top1Trade: sortedTradesDesc[0] ? `${sortedTradesDesc[0].symbol}(${utcDate(sortedTradesDesc[0].entryTime)}):$${sortedTradesDesc[0].netPnlUsd}` : null,
    exTop1NetUsd,
    exTop10NetUsd,
    exTop10ExpPct,
    isTrades: isArr.length,
    isExpPct: avgExp(isArr),
    oosTrades: oosArr.length,
    oosExpPct: avgExp(oosArr),
    fresh2426Trades: fArr.length,
    fresh2426ExpPct: avgExp(fArr),
    wfPassed: wf.wfPassed,
    folds: wf.folds,
    exitCounts: {
      stop_loss: trades.filter((t) => t.exitReason === 'stop_loss').length,
      time_stop: trades.filter((t) => t.exitReason === 'time_stop').length,
      kill_switch: trades.filter((t) => t.exitReason === 'kill_switch').length
    },
    gapThroughStops: trades.filter((t) => t.gapThroughStop).length,
    skippedByK,
    missingK,
    skippedByBudget,
    skippedBySlot,
    skippedByCash,
    byCell,
    gatePassed,
    beatsBaseRate,
    overallPass: gatePassed && beatsBaseRate
  };
}

async function main(): Promise<void> {
  const cands: RawPumpCandidateRecord[] = [];
  await readNdjsonGz<RawPumpCandidateRecord>(path.join(STAGE_L_DIR, 'pump_candidates_15m.ndjson.gz'), (r) => cands.push(r));
  cands.sort((a, b) => a.pTime - b.pTime);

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

  // Load local daily funding for the 201 perp-primary pairs ONLY (zero downloads!)
  const fundingDaily = new Map<string, Map<string, number>>();
  await readNdjsonGz<{ symbol: string; daily: Record<string, { sumRate: number }> }>(
    path.join(STAGE_A_DIR, 'perp_only_funding_daily.ndjson.gz'),
    (r) => {
      const dm = new Map<string, number>();
      for (const [d, v] of Object.entries(r.daily)) dm.set(d, v.sumRate);
      fundingDaily.set(r.symbol, dm);
    }
  );

  const countCrossed8h = (startSec: number, endSec: number): number => {
    let c = 0;
    const hStart = Math.ceil(startSec / 3600) * 3600;
    for (let h = hStart; h <= endSec; h += 3600) {
      const hr = new Date(h * 1000).getUTCHours();
      if (hr === 0 || hr === 8 || hr === 16) c++;
    }
    return c;
  };

  const allEvents: LongEvent[] = [];
  let invalidCount = 0;
  let fundingCoveredCount = 0;

  for (const rec of cands) {
    const bars8 = [unpack(rec.eBar), ...rec.forwardBars.slice(0, 7).map(unpack)];
    const res = resolveLongContinuation15m({
      pumpLow: rec.pBar[3],
      atr14BeforeP: rec.atr14BeforeP,
      bars8
    });
    if (!res || !res.valid) { invalidCount++; continue; }

    const dateStr = utcDate(rec.pTime);
    const ym = utcYm(rec.pTime);
    const tier = pitBySym.get(rec.symbol)?.get(ym) ?? 'low_cap';
    const regime = regimeBySymDate.get(rec.symbol)?.get(dateStr) ?? 'ranging';

    const fd = fundingDaily.get(rec.symbol)?.get(dateStr);
    const n8h = countCrossed8h(rec.eTime, res.exitTime);
    let fundingRatePaid: number | null = null;
    if (fd !== undefined) {
      fundingCoveredCount++;
      fundingRatePaid = (fd / 3) * n8h; // pro-rated local daily sum per 8h boundary crossed
    }

    allEvents.push({
      rec,
      entryTime: rec.eTime,
      rawEntryPrice: res.rawEntryPrice,
      stopPrice: res.stopPrice,
      stopDist: res.rawEntryPrice - res.stopPrice,
      exitTime: res.exitTime,
      rawExitPrice: res.rawExitPrice,
      exitReason: res.exitReason,
      gapThroughStop: res.gapThroughStop,
      fundingRatePaid,
      tier,
      regime,
      cell: `${tier}:${regime}`,
      krutons: rec.kBeforeP
    });
  }

  const eventsA = allEvents;
  const eventsB = allEvents.filter((e) => e.regime === 'ranging');
  const eventsC = allEvents.filter((e) => e.tier === 'mid' && e.regime === 'ranging');

  const minT = cands.length ? cands[0].pTime : 0;
  const maxT = cands.length ? cands[cands.length - 1].pTime : 0;
  const splitTimeSec = minT + (maxT - minT) * 0.65;

  const resK50KillOn = {
    A: runArm({ arm: 'A', events: eventsA, splitTimeSec, enforceK50: true, enforceKillSwitch: true }),
    B: runArm({ arm: 'B', events: eventsB, splitTimeSec, enforceK50: true, enforceKillSwitch: true }),
    C: runArm({ arm: 'C', events: eventsC, splitTimeSec, enforceK50: true, enforceKillSwitch: true })
  };
  const resK50KillOff = {
    A: runArm({ arm: 'A', events: eventsA, splitTimeSec, enforceK50: true, enforceKillSwitch: false }),
    B: runArm({ arm: 'B', events: eventsB, splitTimeSec, enforceK50: true, enforceKillSwitch: false }),
    C: runArm({ arm: 'C', events: eventsC, splitTimeSec, enforceK50: true, enforceKillSwitch: false })
  };
  const resUngatedKillOn = {
    A: runArm({ arm: 'A', events: eventsA, splitTimeSec, enforceK50: false, enforceKillSwitch: true }),
    B: runArm({ arm: 'B', events: eventsB, splitTimeSec, enforceK50: false, enforceKillSwitch: true }),
    C: runArm({ arm: 'C', events: eventsC, splitTimeSec, enforceK50: false, enforceKillSwitch: true })
  };
  const resUngatedKillOff = {
    A: runArm({ arm: 'A', events: eventsA, splitTimeSec, enforceK50: false, enforceKillSwitch: false }),
    B: runArm({ arm: 'B', events: eventsB, splitTimeSec, enforceK50: false, enforceKillSwitch: false }),
    C: runArm({ arm: 'C', events: eventsC, splitTimeSec, enforceK50: false, enforceKillSwitch: false })
  };

  const anyPass =
    resK50KillOn.A.overallPass || resK50KillOn.B.overallPass || resK50KillOn.C.overallPass;

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const payload = {
    stage: 'Stage N — Long-Side 15m Post-Pump Continuation Test',
    runAt: new Date().toISOString(),
    researchOnly: true,
    zeroDownloads: true,
    dataDisclosure: {
      sourceFiles: [
        'data/stage_l/pump_candidates_15m.ndjson.gz',
        'data/stage_l/stage_l_results.json',
        'data/stage_b/pit_tiers_monthly.ndjson.gz',
        'data/stage_a/perp_d1.ndjson.gz',
        'data/stage_a/perp_only_funding_daily.ndjson.gz'
      ],
      totalCandidates: cands.length,
      validEvents: { A: eventsA.length, B: eventsB.length, C: eventsC.length },
      invalidSkipped: invalidCount,
      resolutionDisclosure:
        'Temp 1m daily ZIPs from Stage L were cleaned up after eval; under strict "NO re-fetch", fills/exits use completed 15m OHLC bars (Open(E) entry, conservative stop-first, gap-through fills at open). Exact 1m intrabar fill/exit resolution is NOT verified in this zero-download run.',
      fundingDisclosure: `Exact 8h fundingRate ZIPs from Stage L were not retained on disk; local daily perp funding pro-rated per 8h boundary covers ${fundingCoveredCount}/${allEvents.length} events (201 perp-primary pairs). Remaining 336 spot-primary-with-perp events use 0 funding — both net and price-only P&L reported.`
    },
    baseRateBenchmark2h: BASE_RATE_2H,
    resultsK50KillOn: resK50KillOn,
    resultsK50KillOffContext: resK50KillOff,
    resultsUngatedKillOn: resUngatedKillOn,
    resultsUngatedKillOffContext: resUngatedKillOff,
    finalDecision: anyPass ? 'CANDIDATE_PASS' : 'ARCHIVE'
  };
  fs.writeFileSync(OUT_JSON, JSON.stringify(payload, null, 2));

  const dump = (title: string, obj: typeof resK50KillOn) => {
    console.log(`\n=== ${title} ===`);
    for (const k of ['A', 'B', 'C'] as const) {
      const r = obj[k];
      console.log(`Arm ${k}: ${r.trades}t WR=${r.winRatePct}% neg=${r.pctNegative}% eq=$${r.finalEquity} ret=${r.totalReturnPct}% (pxOnly $${r.totalPriceOnlyNetUsd} fund $${r.totalFundingCostUsd}) DD=${r.maxDdPct}% kill=${r.killSwitchTriggered}${r.killSwitchDate ? `(${r.killSwitchDate})` : ''} mean=${r.expectancyPct}% med=${r.medianPct}% PF=${r.profitFactor} exTop1=$${r.exTop1NetUsd} exTop10=$${r.exTop10NetUsd}(exp ${r.exTop10ExpPct}%) IS=${r.isExpPct}%(${r.isTrades}t) OOS=${r.oosExpPct}%(${r.oosTrades}t) F24-26=${r.fresh2426ExpPct}%(${r.fresh2426Trades}t) WF=${r.wfPassed}/3 gate=${r.gatePassed} beatBase=${r.beatsBaseRate} PASS=${r.overallPass}`);
      console.log(`  exits=${JSON.stringify(r.exitCounts)} gap=${r.gapThroughStops} skipK=${r.skippedByK} missK=${r.missingK} skipBud=${r.skippedByBudget} skipSlot=${r.skippedBySlot}`);
      console.log(`  byCell=${JSON.stringify(r.byCell)}`);
    }
  };
  dump('K>=50 KILL=ON 15%', resK50KillOn);
  dump('K>=50 KILL=OFF CONTEXT', resK50KillOff);
  dump('UNGATED K>=0 KILL=ON 15%', resUngatedKillOn);
  dump('UNGATED K>=0 KILL=OFF CONTEXT', resUngatedKillOff);
  console.log(`\nFINAL DECISION: ${payload.finalDecision} | Saved -> ${OUT_JSON}`);
}

// Guard so importing resolveLongContinuation15m in unit tests does not execute main()
if (require.main === module) {
  main().catch((err) => {
    console.error('[stage-n] Fatal:', err);
    process.exit(1);
  });
}
