import crypto from 'crypto';
import type { Candle, PlannerDecision, StrategyId } from '../shared/types';
import { round } from './indicators';

export const PLANNER_DEFAULTS = {
  correlationLimit: 0.8,
  clusterCorrelationThreshold: 0.7,
  maxClusterExposurePct: 35,
  lookbackDays: 30,
  minOverlapPoints: 15
} as const;

export interface PlannerCandidate {
  symbol: string;
  strategy: StrategyId;
  side: 'long';
  backtestExpectancyPct: number;
  krutonsTotal: number;
  estimatedNotionalUsd: number;
  evScore: number; // backtestExpectancyPct * krutonsTotal
  payload?: unknown;
}

export interface PlannerOpenPosition {
  symbol: string;
  side: 'long';
  notionalUsd: number;
}

export interface CoordinateResult<T extends PlannerCandidate> {
  selected: T[];
  decisions: PlannerDecision[];
}

/**
 * Expected-value ranking score: strategy backtested expectancy (%) × current Krutons score.
 */
export function computeEvScore(backtestExpectancyPct: number, krutonsTotal: number): number {
  const safeExp = Number.isFinite(backtestExpectancyPct) ? backtestExpectancyPct : 0;
  const safeK = Number.isFinite(krutonsTotal) ? krutonsTotal : 0;
  return round(safeExp * safeK, 2);
}

/**
 * Pearson correlation of trailing daily log returns aligned by exact candle timestamp.
 * Returns null if fewer than minOverlapPoints overlapping return days exist.
 */
export function compute30dReturnCorrelation(
  d1A: Candle[],
  d1B: Candle[],
  lookbackDays = PLANNER_DEFAULTS.lookbackDays,
  minOverlapPoints = PLANNER_DEFAULTS.minOverlapPoints
): number | null {
  if (d1A.length < minOverlapPoints + 1 || d1B.length < minOverlapPoints + 1) return null;

  const retMap = (candles: Candle[]): Map<number, number> => {
    const slice = candles.slice(-(lookbackDays + 1));
    const map = new Map<number, number>();
    for (let i = 1; i < slice.length; i++) {
      const prev = slice[i - 1].close;
      const cur = slice[i].close;
      if (prev > 0 && cur > 0) {
        map.set(slice[i].time, Math.log(cur / prev));
      }
    }
    return map;
  };

  const rA = retMap(d1A);
  const rB = retMap(d1B);
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [t, va] of rA.entries()) {
    const vb = rB.get(t);
    if (vb !== undefined) {
      xs.push(va);
      ys.push(vb);
    }
  }
  if (xs.length < minOverlapPoints) return null;

  const n = xs.length;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    const a = xs[i] - mx;
    const b = ys[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  const den = Math.sqrt(dx * dy);
  if (!Number.isFinite(den) || den <= 0) return null;
  return round(Math.max(-1, Math.min(1, num / den)), 3);
}

/**
 * Coordinates all candidate entries firing in a single evaluation cycle:
 *  (1) Same-coin dedup: picks ONE strategy per coin (highest expectancy × Krutons).
 *  (2) Global EV ranking: highest EV setups claim the available concurrent slots first.
 *  (3) Correlation guard: blocks entries >0.80 30d-correlated with any open/picked same-direction position,
 *      and enforces maxClusterExposurePct across correlated (>0.70) clusters.
 */
export function coordinateCandidates<T extends PlannerCandidate>(params: {
  candidates: T[];
  openPositions: PlannerOpenPosition[];
  maxConcurrentPositions: number;
  equityUsd: number;
  getD1Candles: (symbol: string) => Candle[];
  correlationLimit?: number;
  clusterCorrelationThreshold?: number;
  maxClusterExposurePct?: number;
  now?: number;
}): CoordinateResult<T> {
  const {
    candidates,
    openPositions,
    maxConcurrentPositions,
    equityUsd,
    getD1Candles,
    correlationLimit = PLANNER_DEFAULTS.correlationLimit,
    clusterCorrelationThreshold = PLANNER_DEFAULTS.clusterCorrelationThreshold,
    maxClusterExposurePct = PLANNER_DEFAULTS.maxClusterExposurePct,
    now = Date.now()
  } = params;

  const decisions: PlannerDecision[] = [];
  if (candidates.length === 0) return { selected: [], decisions };

  // 1. Group candidates by symbol and pick ONE best strategy per coin (highest EV = exp × K)
  const bySymbol = new Map<string, T[]>();
  for (const c of candidates) {
    const list = bySymbol.get(c.symbol) ?? [];
    list.push(c);
    bySymbol.set(c.symbol, list);
  }

  const coinWinners: T[] = [];
  for (const [symbol, list] of bySymbol.entries()) {
    const sorted = [...list].sort((a, b) => b.evScore - a.evScore);
    const winner = sorted[0];
    coinWinners.push(winner);
    if (sorted.length > 1) {
      const losers = sorted.slice(1).map((x) => x.strategy);
      const loserDesc = sorted
        .slice(1)
        .map((x) => `${x.strategy} (EV ${x.evScore.toFixed(1)})`)
        .join(', ');
      decisions.push({
        id: crypto.randomUUID(),
        timestamp: now,
        action: 'picked_over',
        symbol,
        strategy: winner.strategy,
        competingStrategies: losers,
        evScore: winner.evScore,
        krutons: winner.krutonsTotal,
        expectancyPct: winner.backtestExpectancyPct,
        detail: `Picked ${winner.strategy} (EV ${winner.evScore.toFixed(1)} = ${winner.backtestExpectancyPct.toFixed(2)}% × ${winner.krutonsTotal.toFixed(1)}) over ${loserDesc} on ${symbol}.`
      });
    }
  }

  // 2. Rank coin winners globally by EV descending so best setups take the available slots first
  coinWinners.sort((a, b) => b.evScore - a.evScore);

  const slotsAvailable = Math.max(0, maxConcurrentPositions - openPositions.length);
  const selected: T[] = [];
  const activeBook: PlannerOpenPosition[] = openPositions.map((p) => ({ ...p }));
  const clusterCapUsd = equityUsd * (maxClusterExposurePct / 100);

  for (const cand of coinWinners) {
    if (selected.length >= slotsAvailable) {
      decisions.push({
        id: crypto.randomUUID(),
        timestamp: now,
        action: 'slot_capped',
        symbol: cand.symbol,
        strategy: cand.strategy,
        evScore: cand.evScore,
        krutons: cand.krutonsTotal,
        expectancyPct: cand.backtestExpectancyPct,
        detail: `Skipped ${cand.symbol} (${cand.strategy}, EV ${cand.evScore.toFixed(1)}): all ${maxConcurrentPositions} concurrent slots occupied by higher-EV positions.`
      });
      continue;
    }

    // 3a. Pairwise 30d correlation guard (> 0.80 same direction)
    const candD1 = getD1Candles(cand.symbol);
    let maxCorr = -Infinity;
    let maxCorrSym: string | null = null;
    let clusterExposureUsd = cand.estimatedNotionalUsd;
    const clusterPeers: string[] = [];

    for (const pos of activeBook) {
      if (pos.side !== cand.side) continue;
      if (pos.symbol === cand.symbol) {
        maxCorr = 1;
        maxCorrSym = pos.symbol;
        break;
      }
      const posD1 = getD1Candles(pos.symbol);
      const corr = compute30dReturnCorrelation(candD1, posD1);
      if (corr === null) continue;
      if (corr > maxCorr) {
        maxCorr = corr;
        maxCorrSym = pos.symbol;
      }
      if (corr > clusterCorrelationThreshold) {
        clusterExposureUsd += pos.notionalUsd;
        clusterPeers.push(`${pos.symbol}(${corr.toFixed(2)})`);
      }
    }

    if (maxCorrSym !== null && maxCorr > correlationLimit) {
      decisions.push({
        id: crypto.randomUUID(),
        timestamp: now,
        action: 'blocked_correlation',
        symbol: cand.symbol,
        strategy: cand.strategy,
        evScore: cand.evScore,
        krutons: cand.krutonsTotal,
        expectancyPct: cand.backtestExpectancyPct,
        correlatedWith: maxCorrSym,
        correlation: maxCorr,
        detail: `Blocked ${cand.symbol} (${cand.strategy}): 30d return corr ${maxCorr.toFixed(2)} > ${correlationLimit.toFixed(2)} with open ${cand.side} ${maxCorrSym}.`
      });
      continue;
    }

    // 3b. Correlated cluster exposure cap (default 35% of equity across r > 0.70 cluster)
    if (clusterPeers.length > 0 && clusterExposureUsd > clusterCapUsd) {
      decisions.push({
        id: crypto.randomUUID(),
        timestamp: now,
        action: 'blocked_cluster_cap',
        symbol: cand.symbol,
        strategy: cand.strategy,
        evScore: cand.evScore,
        krutons: cand.krutonsTotal,
        expectancyPct: cand.backtestExpectancyPct,
        correlatedWith: clusterPeers.join(', '),
        correlation: maxCorr > -Infinity ? maxCorr : undefined,
        detail: `Blocked ${cand.symbol} (${cand.strategy}): correlated cluster exposure $${clusterExposureUsd.toFixed(0)} > ${maxClusterExposurePct}% cap ($${clusterCapUsd.toFixed(0)}) with ${clusterPeers.join(', ')}.`
      });
      continue;
    }

    selected.push(cand);
    activeBook.push({
      symbol: cand.symbol,
      side: cand.side,
      notionalUsd: cand.estimatedNotionalUsd
    });
    decisions.push({
      id: crypto.randomUUID(),
      timestamp: now,
      action: 'picked',
      symbol: cand.symbol,
      strategy: cand.strategy,
      evScore: cand.evScore,
      krutons: cand.krutonsTotal,
      expectancyPct: cand.backtestExpectancyPct,
      detail: `Picked ${cand.symbol} via ${cand.strategy} (EV ${cand.evScore.toFixed(1)} = ${cand.backtestExpectancyPct.toFixed(2)}% × ${cand.krutonsTotal.toFixed(1)})${maxCorrSym ? `, max 30d corr ${maxCorr.toFixed(2)} vs ${maxCorrSym}` : ''}.`
    });
  }

  return { selected, decisions };
}
