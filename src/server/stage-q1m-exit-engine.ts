import type { Candle } from '../shared/types';
import { DEFAULT_KRUTONS_WEIGHTS } from '../shared/types';
import { atrLast, computeIndicators, round, rsiLast, smaLast } from './indicators';
import { scoreKrutons } from './krutons';

// =====================================================================
// STAGE Q-1M — EXIT-RULE ENGINE (per locked STAGE_Q_SPEC.md)
// 1m bars used ONLY for post-entry price path / exit timing.
// 1h Krutons & 1h structure checks evaluated strictly causally at 1h close.
// Costs: 0.1% fee + 10 bps slippage per side (multiplicative fills).
// =====================================================================

export type StageQArm = 'FROZEN' | 'Q-ALL' | 'Q1' | 'Q2' | 'Q3' | 'RANDOM';

export const STAGE_Q_ARMS: readonly StageQArm[] = ['FROZEN', 'Q-ALL', 'Q1', 'Q2', 'Q3', 'RANDOM'];

export const STAGE_Q_COSTS = {
  feeRate: 0.001, // 0.1% per side
  slipRate: 0.001, // 10 bps per side
  maxConcurrent: 5,
  maxAllocPct: 25,
  maxDailyLossPct: 5,
  maxDdKillPct: 15,
  q1KrutonsDropPts: 10,
  q1TrailAtrMult: 0.5,
  q2StopMult: 2.0,
  q2DailyAtrMult: 1.5,
  q2RiskPct: 1.0,
  frozenRiskPct: 2.0,
  q3KrutonsDropPts: 10,
  q3RsiThreshold: 75,
  q3PartialFrac: 0.5,
  frozenTimeStopSec: 720 * 3600, // 30d
  randomWindowSec: 24 * 3600 // 24h
} as const;

export interface MinuteBar {
  t: number; // Unix seconds (open time)
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface HourlyState {
  closeTime: number; // Unix seconds when this 1h bar closes
  open: number;
  high: number;
  low: number;
  close: number;
  prevHigh: number;
  krutons: number | null;
  atr14: number;
  rsi14: number;
}

/**
 * Builds causal 1h state series (exact live computeIndicators + scoreKrutons, >=25 bars).
 * Never uses future bars.
 */
export function buildCausalHourlyStates(h1Candles: Candle[]): HourlyState[] {
  const out: HourlyState[] = [];
  if (h1Candles.length < 25) return out;
  const closes = h1Candles.map((c) => c.close);
  for (let i = 24; i < h1Candles.length; i++) {
    const win = h1Candles.slice(Math.max(0, i - 259), i + 1);
    const ind = computeIndicators(win);
    const k = ind ? scoreKrutons(ind, DEFAULT_KRUTONS_WEIGHTS).total : null;
    const atr14 = atrLast(h1Candles.slice(Math.max(0, i - 28), i + 1), 14);
    const rsi14 = rsiLast(closes.slice(Math.max(0, i - 28), i + 1), 14);
    const bar = h1Candles[i];
    out.push({
      closeTime: bar.time + 3600,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      prevHigh: i > 0 ? h1Candles[i - 1].high : bar.high,
      krutons: k,
      atr14: Number.isFinite(atr14) && atr14 > 0 ? atr14 : 0,
      rsi14: Number.isFinite(rsi14) ? rsi14 : 50
    });
  }
  return out;
}

export interface Q1CheckInput {
  entryKrutons: number;
  peakKrutons: number;
  currentKrutons: number | null;
  entryCandleLow1h: number;
  highestLow1hSinceEntry: number;
  currentAtr1h: number;
  currentClose1h: number;
}

/**
 * Q1 WAIT-vs-listen early exit (strictly per STAGE_Q_SPEC.md):
 * Exit ONLY when BOTH hold:
 *   (a) Krutons fell >=10 pts from peak since entry AND < entry score
 *   (b) 1h close < entry-candle low OR < (highest 1h low since entry - 0.5 * ATR14_1h)
 */
export function shouldTriggerQ1Exit(inp: Q1CheckInput): boolean {
  if (inp.currentKrutons === null) return false;
  const kDropped10 = inp.peakKrutons - inp.currentKrutons >= STAGE_Q_COSTS.q1KrutonsDropPts;
  const kBelowEntry = inp.currentKrutons < inp.entryKrutons;
  const condA = kDropped10 && kBelowEntry;
  if (!condA) return false;

  const trailStruct = inp.highestLow1hSinceEntry - STAGE_Q_COSTS.q1TrailAtrMult * Math.max(0, inp.currentAtr1h);
  const condB = inp.currentClose1h < inp.entryCandleLow1h || inp.currentClose1h < trailStruct;
  return condB;
}

export interface Q3CheckInput {
  peakKrutons: number;
  currentKrutons: number | null;
  madeNewHighSinceEntry: boolean;
  currentHigh1h: number;
  prevHigh1h: number;
  currentClose1h: number;
  currentRsi1h: number;
}

/**
 * Q3 dynamic TP (strictly per STAGE_Q_SPEC.md):
 * Trigger when BOTH hold:
 *   - Krutons fell >=10 pts from peak since entry
 *   - Price exhaustion:
 *       (1h close < prior 1h high after making a new high)
 *       OR (1h RSI(14) > 75 with failed new high: high <= prevHigh)
 */
export function shouldTriggerQ3DynamicTp(inp: Q3CheckInput): boolean {
  if (inp.currentKrutons === null) return false;
  const kRolledOver = inp.peakKrutons - inp.currentKrutons >= STAGE_Q_COSTS.q3KrutonsDropPts;
  if (!kRolledOver) return false;

  const reversalBelowPriorHigh =
    inp.madeNewHighSinceEntry && inp.currentClose1h < inp.prevHigh1h;
  const rsiOverboughtFailedHigh =
    inp.currentRsi1h > STAGE_Q_COSTS.q3RsiThreshold && inp.currentHigh1h <= inp.prevHigh1h;
  return reversalBelowPriorHigh || rsiOverboughtFailedHigh;
}

/**
 * Q2 widened hard stop distance: max(2 * frozenStopDist, 1.5 * dailyAtr14).
 */
export function computeArmStopDist(arm: StageQArm, frozenStopDist: number, dailyAtr14: number): number {
  const usesQ2 = arm === 'Q2' || arm === 'Q-ALL';
  if (!usesQ2) return frozenStopDist;
  return Math.max(
    frozenStopDist * STAGE_Q_COSTS.q2StopMult,
    Math.max(0, dailyAtr14) * STAGE_Q_COSTS.q2DailyAtrMult
  );
}

export function computeArmRiskPct(arm: StageQArm): number {
  return arm === 'Q2' || arm === 'Q-ALL' ? STAGE_Q_COSTS.q2RiskPct : STAGE_Q_COSTS.frozenRiskPct;
}

export function computeLegNetReturnFrac(
  rawEntryPrice: number,
  rawExitPrice: number,
  feeRate = STAGE_Q_COSTS.feeRate,
  slipRate = STAGE_Q_COSTS.slipRate
): { netFrac: number; feeFrac: number; slipFrac: number } {
  const fillEntry = rawEntryPrice * (1 + slipRate);
  const fillExit = rawExitPrice * (1 - slipRate);
  const pricePnlFrac = (fillExit - fillEntry) / fillEntry;
  const feeFrac = feeRate + feeRate * (fillExit / fillEntry);
  const slipFrac = slipRate + slipRate * (rawExitPrice / rawEntryPrice);
  return { netFrac: pricePnlFrac - feeFrac, feeFrac, slipFrac };
}

export interface EntrySpec {
  id: string;
  symbol: string;
  strategy: 'scan_squeeze_vol_1d_125' | 'vwap_r7_reclaim_trail30_btc_up';
  cell: string;
  tier: string;
  entryTimeSec: number; // Unix seconds (entry executes on first 1m bar >= entryTimeSec)
  rawEntryPrice: number;
  frozenStopDist: number;
  dailyAtr14: number;
  entryKrutons: number;
  sizeMult: number; // cell size multiplier (e.g. 0.75 for mid:ranging _125)
  half: 'H1' | 'H2';
}

export interface DailyExitRef {
  dayCloseTimeSec: number;
  high: number;
  low: number;
  close: number;
  atr14: number;
  bbMid20: number;
  ema20: number;
}

export interface EntryReplayResult {
  entryId: string;
  symbol: string;
  strategy: EntrySpec['strategy'];
  cell: string;
  entryTimeSec: number;
  exitTimeSec: number;
  exitReason: string;
  partialTaken: boolean;
  partialExitTimeSec: number | null;
  partialRawExitPrice: number | null;
  weightedRawExitPrice: number;
  initialStopPrice: number;
  initialStopDist: number;
  riskPctUsed: number;
  netReturnPct: number;
  rMultiple: number;
  holdingHours: number;
  bars1mChecked: number;
  gapThroughStop: boolean;
  pricePath: Array<{ t: number; c: number }>; // sparse hourly marks for portfolio MTM curve
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Replays a single entry across its post-entry 1m bars under the exact locked arm rule.
 * Strictly causal: never peeks ahead.
 */
export function replayEntryOn1m(params: {
  entry: EntrySpec;
  arm: StageQArm;
  minuteBars: MinuteBar[]; // sorted ascending, starting at or before entryTimeSec
  hourlyStates: HourlyState[]; // sorted ascending by closeTime
  dailyRefs: DailyExitRef[]; // sorted ascending by dayCloseTimeSec (for FROZEN/Q2 daily trail & exits)
  randomSeed?: number;
  maxEndSec?: number; // hard cutoff (e.g. end of H1 / H2)
}): EntryReplayResult | null {
  const { entry, arm, minuteBars, hourlyStates, dailyRefs } = params;
  const maxEndSec = params.maxEndSec ?? entry.entryTimeSec + STAGE_Q_COSTS.frozenTimeStopSec;

  // Locate first 1m bar at or after entryTimeSec
  let startIdx = 0;
  while (startIdx < minuteBars.length && minuteBars[startIdx].t < entry.entryTimeSec) startIdx++;
  if (startIdx >= minuteBars.length) return null;

  const rawEntryPrice = minuteBars[startIdx].o > 0 ? minuteBars[startIdx].o : entry.rawEntryPrice;
  if (!(rawEntryPrice > 0)) return null;

  const stopDist = computeArmStopDist(arm, entry.frozenStopDist, entry.dailyAtr14);
  if (!(stopDist > 0) || stopDist >= rawEntryPrice) return null;
  const initialStopPrice = rawEntryPrice - stopDist;
  let stopPrice = initialStopPrice;
  let highestPrice = rawEntryPrice;

  const usesQ1 = arm === 'Q1' || arm === 'Q-ALL';
  const usesQ3 = arm === 'Q3' || arm === 'Q-ALL';
  const usesFrozenExits = arm === 'FROZEN' || arm === 'Q1' || arm === 'Q2';
  const isRandom = arm === 'RANDOM';

  const rng = mulberry32(params.randomSeed ?? 20260701);
  const randomExitTargetSec = entry.entryTimeSec + 60 + Math.floor(rng() * (STAGE_Q_COSTS.randomWindowSec - 60));

  // Causal pointer into hourlyStates strictly before entry for entry-candle low
  let hPtr = 0;
  while (hPtr < hourlyStates.length && hourlyStates[hPtr].closeTime <= entry.entryTimeSec) hPtr++;
  const entryH = hPtr > 0 ? hourlyStates[hPtr - 1] : hourlyStates[0];
  const entryCandleLow1h = entryH ? entryH.low : rawEntryPrice * 0.99;
  let peakKrutons = entry.entryKrutons;
  let highestLow1hSinceEntry = entryCandleLow1h;
  let highestHigh1hSinceEntry = entryH ? entryH.high : rawEntryPrice;
  let madeNewHighSinceEntry = false;

  // Causal pointer into dailyRefs
  let dPtr = 0;
  while (dPtr < dailyRefs.length && dailyRefs[dPtr].dayCloseTimeSec <= entry.entryTimeSec) dPtr++;

  let partialTaken = false;
  let partialExitTimeSec: number | null = null;
  let partialRawExitPrice: number | null = null;
  let remainingFrac = 1.0;
  let weightedExitNetFrac = 0;
  let weightedRawExit = 0;

  let exitTimeSec = minuteBars[startIdx].t;
  let exitReason = 'end_of_window';
  let gapThroughStop = false;
  let bars1mChecked = 0;
  const pricePath: Array<{ t: number; c: number }> = [];
  let lastPathHour = -1;

  const fillFinal = (t: number, rawPx: number, reason: string, gap = false) => {
    const leg = computeLegNetReturnFrac(rawEntryPrice, rawPx);
    weightedExitNetFrac += remainingFrac * leg.netFrac;
    weightedRawExit += remainingFrac * rawPx;
    remainingFrac = 0;
    exitTimeSec = t;
    exitReason = reason;
    if (gap) gapThroughStop = true;
  };

  for (let i = startIdx; i < minuteBars.length; i++) {
    const b = minuteBars[i];
    if (b.t > maxEndSec) {
      fillFinal(minuteBars[i - 1].t, minuteBars[i - 1].c, 'end_of_window');
      break;
    }
    bars1mChecked++;

    const hrBucket = Math.floor(b.t / 3600);
    if (hrBucket !== lastPathHour) {
      lastPathHour = hrBucket;
      pricePath.push({ t: b.t, c: b.c });
    }

    // 1) Hard stop check on 1m bar (gap-through at open fills worse; intrabar stop fills at stopPrice)
    if (b.o <= stopPrice) {
      fillFinal(b.t, b.o, partialTaken ? 'partial_then_stop' : 'stop_loss', b.o < stopPrice);
      break;
    }
    if (b.l <= stopPrice) {
      fillFinal(b.t, stopPrice, partialTaken ? 'partial_then_stop' : 'stop_loss', false);
      break;
    }
    if (b.h > highestPrice) highestPrice = b.h;

    // 2) RANDOM arm exit timing inside 24h window
    if (isRandom) {
      if (b.t + 60 >= randomExitTargetSec) {
        fillFinal(b.t + 60, b.c, 'random_24h');
        break;
      }
      continue;
    }

    // 3) Advance any newly completed 1h bars (for Q1 / Q3)
    while (hPtr < hourlyStates.length && hourlyStates[hPtr].closeTime <= b.t + 60) {
      const hs = hourlyStates[hPtr];
      hPtr++;
      if (hs.krutons !== null && hs.krutons > peakKrutons) peakKrutons = hs.krutons;
      if (hs.low > highestLow1hSinceEntry) highestLow1hSinceEntry = hs.low;
      if (hs.high > highestHigh1hSinceEntry) {
        highestHigh1hSinceEntry = hs.high;
        madeNewHighSinceEntry = true;
      }

      // Q3 dynamic TP (50% partial at first signal; remainder runs under Q1)
      if (usesQ3 && !partialTaken) {
        const hitQ3 = shouldTriggerQ3DynamicTp({
          peakKrutons,
          currentKrutons: hs.krutons,
          madeNewHighSinceEntry,
          currentHigh1h: hs.high,
          prevHigh1h: hs.prevHigh,
          currentClose1h: hs.close,
          currentRsi1h: hs.rsi14
        });
        if (hitQ3) {
          const takeFrac = STAGE_Q_COSTS.q3PartialFrac;
          const leg = computeLegNetReturnFrac(rawEntryPrice, b.c);
          weightedExitNetFrac += takeFrac * leg.netFrac;
          weightedRawExit += takeFrac * b.c;
          remainingFrac = 1 - takeFrac;
          partialTaken = true;
          partialExitTimeSec = b.t + 60;
          partialRawExitPrice = b.c;
          continue;
        }
      }

      // Q1 early exit (active on Q1/Q-ALL, and on remainder of Q3 after partial)
      const q1Active = usesQ1 || (usesQ3 && partialTaken);
      if (q1Active && remainingFrac > 0) {
        const hitQ1 = shouldTriggerQ1Exit({
          entryKrutons: entry.entryKrutons,
          peakKrutons,
          currentKrutons: hs.krutons,
          entryCandleLow1h,
          highestLow1hSinceEntry,
          currentAtr1h: hs.atr14,
          currentClose1h: hs.close
        });
        if (hitQ1) {
          fillFinal(b.t + 60, b.c, partialTaken ? 'q3_partial_then_q1' : 'q1_early_exit');
          break;
        }
      }
    }
    if (remainingFrac <= 0) break;

    // 4) Frozen daily trailing stop / mean-revert / EMA20 / 30d time expiry
    if (usesFrozenExits) {
      while (dPtr < dailyRefs.length && dailyRefs[dPtr].dayCloseTimeSec <= b.t + 60) {
        const dr = dailyRefs[dPtr];
        dPtr++;
        if (entry.strategy === 'scan_squeeze_vol_1d_125') {
          if (arm !== 'Q2') {
            const tr = highestPrice - dr.atr14 * 2.5;
            if (tr > stopPrice) stopPrice = tr;
          }
          if (dr.close < dr.bbMid20) {
            fillFinal(b.t + 60, b.c, 'frozen_bb_mid');
            break;
          }
        } else {
          if (arm !== 'Q2') {
            const tr = highestPrice - dr.atr14 * 3.0;
            if (tr > stopPrice) stopPrice = tr;
          }
          if (dr.ema20 > 0 && dr.close < dr.ema20) {
            fillFinal(b.t + 60, b.c, 'frozen_ema20');
            break;
          }
        }
      }
      if (remainingFrac <= 0) break;
      if (b.t + 60 - entry.entryTimeSec >= STAGE_Q_COSTS.frozenTimeStopSec) {
        fillFinal(b.t + 60, b.c, 'frozen_time_30d');
        break;
      }
    }
  }

  if (remainingFrac > 0) {
    const last = minuteBars[minuteBars.length - 1];
    fillFinal(last.t, last.c, 'end_of_data');
  }

  const netReturnPct = round(weightedExitNetFrac * 100, 4);
  const riskFrac = stopDist / rawEntryPrice;
  const rMultiple = riskFrac > 0 ? round(weightedExitNetFrac / riskFrac, 4) : 0;

  return {
    entryId: entry.id,
    symbol: entry.symbol,
    strategy: entry.strategy,
    cell: entry.cell,
    entryTimeSec: entry.entryTimeSec,
    exitTimeSec,
    exitReason,
    partialTaken,
    partialExitTimeSec,
    partialRawExitPrice,
    weightedRawExitPrice: round(weightedRawExit, 8),
    initialStopPrice: round(initialStopPrice, 8),
    initialStopDist: round(stopDist, 8),
    riskPctUsed: computeArmRiskPct(arm),
    netReturnPct,
    rMultiple,
    holdingHours: round(Math.max(0, (exitTimeSec - entry.entryTimeSec) / 3600), 2),
    bars1mChecked,
    gapThroughStop,
    pricePath
  };
}

/**
 * Deterministic UTC-day block bootstrap 95% CI on mean(diffValues).
 */
export function blockBootstrapDiffCI(
  obs: Array<{ entryTimeSec: number; diffPct: number }>,
  resamples = 2000,
  seed = 20261225
): { meanDiffPct: number | null; ci95: [number, number] | null; blockCount: number } {
  if (obs.length === 0) return { meanDiffPct: null, ci95: null, blockCount: 0 };
  const meanDiffPct = round(obs.reduce((s, o) => s + o.diffPct, 0) / obs.length, 4);
  const blocks = new Map<string, { sum: number; count: number }>();
  for (const o of obs) {
    const d = new Date(o.entryTimeSec * 1000).toISOString().slice(0, 10);
    const prev = blocks.get(d) ?? { sum: 0, count: 0 };
    prev.sum += o.diffPct;
    prev.count += 1;
    blocks.set(d, prev);
  }
  const list = Array.from(blocks.values());
  if (list.length < 2) return { meanDiffPct, ci95: null, blockCount: list.length };

  const rng = mulberry32(seed);
  const means = new Float64Array(resamples);
  for (let b = 0; b < resamples; b++) {
    let s = 0;
    let c = 0;
    for (let i = 0; i < list.length; i++) {
      const blk = list[Math.floor(rng() * list.length)];
      s += blk.sum;
      c += blk.count;
    }
    means[b] = c > 0 ? s / c : 0;
  }
  means.sort();
  const q = (p: number) => {
    const idx = (resamples - 1) * p;
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    return lo === hi ? means[lo] : means[lo] + (means[hi] - means[lo]) * (idx - lo);
  };
  return {
    meanDiffPct,
    ci95: [round(q(0.025), 4), round(q(0.975), 4)],
    blockCount: list.length
  };
}

export function buildDailyExitRefs(d1: Candle[]): DailyExitRef[] {
  const out: DailyExitRef[] = [];
  if (d1.length < 22) return out;
  const closes = d1.map((c) => c.close);
  let ema20 = closes[0];
  const k = 2 / 21;
  for (let i = 0; i < d1.length; i++) {
    ema20 = i === 0 ? closes[0] : closes[i] * k + ema20 * (1 - k);
    if (i < 20) continue;
    const bbMid20 = smaLast(closes.slice(i - 19, i + 1), 20);
    const atr14 = atrLast(d1.slice(Math.max(0, i - 20), i + 1), 14);
    out.push({
      dayCloseTimeSec: d1[i].time + 86_400,
      high: d1[i].high,
      low: d1[i].low,
      close: d1[i].close,
      atr14: Number.isFinite(atr14) && atr14 > 0 ? atr14 : 0,
      bbMid20,
      ema20
    });
  }
  return out;
}
