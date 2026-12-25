import fs from 'fs';
import path from 'path';
import type {
  CrowdingFlag,
  DepthBandsUsd,
  ExchangeSource,
  ExecutionGuardDecision,
  GuardVerdict
} from '../shared/types';
import { round } from './indicators';

// =====================================================================
// Stage I — Execution Quality Guard (LOG-ONLY, built for VWAP first)
// - Dot's hypotheses (calibrate ONLY on real collector snapshots, never
//   on invented historical spread/depth/OI from OHLCV).
// - Keeps liquidity, crowding (experimental flag-only), and Krutons
//   conviction COMPLETELY SEPARATE.
// - NEVER defers or blocks protective exits (stops/trailing stops).
// - NO taker-flow filter (Stage H proved taker-flow does not help).
// =====================================================================

export const EXECUTION_GUARD_CONFIG = {
  maxSpreadBps: 20,
  maxSpreadShockMult: 3.0,
  minTrailingSamples: 3,
  trailingWindowMs: 30 * 60_000, // 30 minutes
  maxEstOneWayCostBps: 25, // walk-the-book one-way cost (half-spread + book sweep vs mid)
  minOppositeDepth50BpsMult: 5.0, // opposite depth within 50 bps must be >= 5x order notional
  deferWindowMs: 5 * 60_000, // wait up to 5 min for conditions to improve, then cancel
  crowdingFundingPct90d: 90, // experimental flag-only
  crowdingOiRise24hPct: 10, // experimental flag-only
  defaultRefNotionalUsd: 1000,
  logOnly: true as const
} as const;

export interface BookLevel {
  price: number;
  qty: number;
}

export interface OrderBookSnapshot {
  symbol: string;
  source: ExchangeSource;
  ts: number; // Unix ms
  bid: number;
  ask: number;
  mid: number;
  spreadBps: number;
  bids: BookLevel[];
  asks: BookLevel[];
  bidDepth: DepthBandsUsd | null;
  askDepth: DepthBandsUsd | null;
  /** Present on pre-upgrade collector rows (no 10/25/50 bps bands or raw levels yet). */
  legacyBidDepth1PctUsd?: number;
  legacyAskDepth1PctUsd?: number;
  dataSource: 'live_book' | 'collector_snapshot';
}

export interface SpreadSample {
  ts: number;
  spreadBps: number;
}

export interface CrowdingInput {
  bookImbalance50bps?: number | null;
  funding24hCumPct?: number | null;
  fundingPercentile90d?: number | null;
  oiChange24hPct?: number | null;
  side: 'long' | 'short';
  unavailableReason?: string;
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Computes real USD depth within 10 / 25 / 50 bps of mid-price on one side.
 */
export function computeDepthBands(
  levels: BookLevel[],
  mid: number,
  side: 'bid' | 'ask'
): DepthBandsUsd {
  let bps10 = 0;
  let bps25 = 0;
  let bps50 = 0;
  if (!(mid > 0)) return { bps10: 0, bps25: 0, bps50: 0 };

  for (const lv of levels) {
    if (!(lv.price > 0) || !(lv.qty > 0)) continue;
    const distBps =
      side === 'bid'
        ? ((mid - lv.price) / mid) * 10_000
        : ((lv.price - mid) / mid) * 10_000;
    if (distBps < -1) continue; // ignore crossed anomalies
    const notional = lv.price * lv.qty;
    if (distBps <= 10) bps10 += notional;
    if (distBps <= 25) bps25 += notional;
    if (distBps <= 50) bps50 += notional;
  }

  return {
    bps10: round(bps10, 2),
    bps25: round(bps25, 2),
    bps50: round(bps50, 2)
  };
}

/**
 * Walks the opposite side of the real order book to estimate VWAP fill price
 * and one-way execution cost in bps vs mid-price (half-spread + sweep impact).
 */
export function walkTheBookVwap(
  oppositeLevels: BookLevel[],
  mid: number,
  side: 'long' | 'short',
  orderNotionalUsd: number
): {
  vwapFillPrice: number | null;
  estOneWayCostBps: number | null;
  filledUsd: number;
  depthFilledFully: boolean;
  levelsUsed: number;
} {
  if (!(mid > 0) || !(orderNotionalUsd > 0) || oppositeLevels.length === 0) {
    return {
      vwapFillPrice: null,
      estOneWayCostBps: null,
      filledUsd: 0,
      depthFilledFully: false,
      levelsUsed: 0
    };
  }

  const sorted = [...oppositeLevels]
    .filter((lv) => lv.price > 0 && lv.qty > 0)
    .sort((a, b) => (side === 'long' ? a.price - b.price : b.price - a.price));

  let remainingUsd = orderNotionalUsd;
  let totalQty = 0;
  let filledUsd = 0;
  let levelsUsed = 0;

  for (const lv of sorted) {
    if (remainingUsd <= 0) break;
    const lvUsd = lv.price * lv.qty;
    const takeUsd = Math.min(remainingUsd, lvUsd);
    totalQty += takeUsd / lv.price;
    filledUsd += takeUsd;
    remainingUsd -= takeUsd;
    levelsUsed += 1;
  }

  if (!(totalQty > 0) || !(filledUsd > 0)) {
    return {
      vwapFillPrice: null,
      estOneWayCostBps: null,
      filledUsd: 0,
      depthFilledFully: false,
      levelsUsed: 0
    };
  }

  const vwapFillPrice = filledUsd / totalQty;
  const estOneWayCostBps =
    side === 'long'
      ? ((vwapFillPrice - mid) / mid) * 10_000
      : ((mid - vwapFillPrice) / mid) * 10_000;

  return {
    vwapFillPrice: Number(vwapFillPrice.toPrecision(8)),
    estOneWayCostBps: round(Math.max(0, estOneWayCostBps), 2),
    filledUsd: round(filledUsd, 2),
    depthFilledFully: remainingUsd <= 1e-6,
    levelsUsed
  };
}

/**
 * Computes trailing window median spread in bps (strictly causal: ts <= nowMs).
 */
export function computeTrailingMedianSpread(
  history: SpreadSample[],
  nowMs: number,
  windowMs = EXECUTION_GUARD_CONFIG.trailingWindowMs
): { medianBps: number | null; count: number } {
  const cutoff = nowMs - windowMs;
  const vals: number[] = [];
  for (const s of history) {
    if (s.ts >= cutoff && s.ts <= nowMs && Number.isFinite(s.spreadBps) && s.spreadBps >= 0) {
      vals.push(s.spreadBps);
    }
  }
  return { medianBps: median(vals), count: vals.length };
}

/**
 * Experimental crowding flag — FLAG-ONLY, never blocks/defers an entry,
 * never folded into Krutons conviction score.
 */
export function evaluateCrowdingFlag(input: CrowdingInput): CrowdingFlag {
  const reasons: string[] = [];
  const fundPct = input.fundingPercentile90d ?? null;
  const oiChg = input.oiChange24hPct ?? null;
  const imb = input.bookImbalance50bps ?? null;

  if (fundPct === null || oiChg === null) {
    if (input.unavailableReason) reasons.push(input.unavailableReason);
    else reasons.push('Perp funding/OI unavailable (fapi HTTP 451 from host)');
    return {
      crowded: false,
      status: 'unavailable',
      reasons,
      bookImbalance50bps: imb !== null ? round(imb, 3) : null,
      funding24hCumPct: input.funding24hCumPct ?? null,
      fundingPercentile90d: fundPct,
      oiChange24hPct: oiChg,
      experimental: true
    };
  }

  const crowdedLong =
    input.side === 'long' &&
    fundPct > EXECUTION_GUARD_CONFIG.crowdingFundingPct90d &&
    oiChg > EXECUTION_GUARD_CONFIG.crowdingOiRise24hPct;
  const crowdedShort =
    input.side === 'short' &&
    fundPct < 100 - EXECUTION_GUARD_CONFIG.crowdingFundingPct90d &&
    oiChg > EXECUTION_GUARD_CONFIG.crowdingOiRise24hPct;

  if (crowdedLong) {
    reasons.push(`Crowded long: funding ${fundPct.toFixed(0)}th pct (>90th) + OI +${oiChg.toFixed(1)}% 24h`);
  } else if (crowdedShort) {
    reasons.push(`Crowded short: funding ${fundPct.toFixed(0)}th pct (<10th) + OI +${oiChg.toFixed(1)}% 24h`);
  }

  return {
    crowded: crowdedLong || crowdedShort,
    status: crowdedLong || crowdedShort ? 'crowded' : 'clear',
    reasons,
    bookImbalance50bps: imb !== null ? round(imb, 3) : null,
    funding24hCumPct: input.funding24hCumPct ?? null,
    fundingPercentile90d: fundPct,
    oiChange24hPct: oiChg,
    experimental: true
  };
}

/**
 * HARD CONTRACT: Protective exits (stop-loss, trailing stop, kill-switch)
 * are NEVER deferred or rejected by the Execution Quality Guard.
 */
export function evaluateProtectiveExitGuard(): {
  verdict: 'clear';
  neverDeferred: true;
  reason: string;
} {
  return {
    verdict: 'clear',
    neverDeferred: true,
    reason: 'Protective exits bypass Execution Quality Guard — never deferred or rejected.'
  };
}

/**
 * Evaluates a single entry candidate against Dot's Execution Quality Guard rules.
 * Always returns `logOnly: true` in Stage I (live blocking remains user's decision).
 */
export function evaluateExecutionGuard(params: {
  symbol: string;
  side: 'long' | 'short';
  orderNotionalUsd: number;
  snapshot: OrderBookSnapshot | null;
  trailingSpreadHistory: SpreadSample[];
  nowMs?: number;
  crowdingInput?: Omit<CrowdingInput, 'side' | 'bookImbalance50bps'>;
}): ExecutionGuardDecision {
  const { symbol, side, orderNotionalUsd, snapshot, trailingSpreadHistory, crowdingInput } = params;
  const nowMs = params.nowMs ?? Date.now();
  const safeNotional = Math.max(1, orderNotionalUsd);

  if (!snapshot || !(snapshot.mid > 0)) {
    return {
      verdict: 'deferred',
      reason: 'No live order book snapshot available yet (defer up to 5 min)',
      reasons: ['No live order book snapshot available yet'],
      symbol,
      side,
      orderNotionalUsd: round(safeNotional, 2),
      spreadBps: null,
      trailingMedianSpreadBps: null,
      trailingSamples: 0,
      spreadShockMult: null,
      bidDepth: null,
      askDepth: null,
      oppositeDepth50BpsUsd: null,
      oppositeDepthToNotionalRatio: null,
      vwapFillPrice: null,
      estOneWayCostBps: null,
      bookLevelsUsed: 0,
      depthFilledFully: false,
      deferWindowMs: EXECUTION_GUARD_CONFIG.deferWindowMs,
      dataSource: 'missing',
      crowding: evaluateCrowdingFlag({ side, ...crowdingInput }),
      logOnly: true,
      evaluatedAt: nowMs
    };
  }

  const spreadBps = round(snapshot.spreadBps, 2);
  const trail = computeTrailingMedianSpread(trailingSpreadHistory, nowMs);
  const trailingMedianSpreadBps = trail.medianBps !== null ? round(trail.medianBps, 2) : null;
  const spreadShockMult =
    trail.count >= EXECUTION_GUARD_CONFIG.minTrailingSamples &&
    trail.medianBps !== null &&
    trail.medianBps > 0
      ? round(snapshot.spreadBps / trail.medianBps, 2)
      : null;

  const bidDepth =
    snapshot.bidDepth ??
    (snapshot.bids.length > 0 ? computeDepthBands(snapshot.bids, snapshot.mid, 'bid') : null);
  const askDepth =
    snapshot.askDepth ??
    (snapshot.asks.length > 0 ? computeDepthBands(snapshot.asks, snapshot.mid, 'ask') : null);

  let legacyDepthOnly = false;
  let oppositeDepth50BpsUsd: number | null = null;
  if (bidDepth && askDepth) {
    oppositeDepth50BpsUsd = side === 'long' ? askDepth.bps50 : bidDepth.bps50;
  } else if (snapshot.legacyBidDepth1PctUsd !== undefined || snapshot.legacyAskDepth1PctUsd !== undefined) {
    // Pre-upgrade collector rows had ±1% depth only; disclose plainly rather than inventing 50 bps.
    legacyDepthOnly = true;
    oppositeDepth50BpsUsd =
      side === 'long' ? snapshot.legacyAskDepth1PctUsd ?? 0 : snapshot.legacyBidDepth1PctUsd ?? 0;
  }

  const oppositeDepthToNotionalRatio =
    oppositeDepth50BpsUsd !== null && safeNotional > 0
      ? round(oppositeDepth50BpsUsd / safeNotional, 2)
      : null;

  const oppLevels = side === 'long' ? snapshot.asks : snapshot.bids;
  const walk = walkTheBookVwap(oppLevels, snapshot.mid, side, safeNotional);

  // If raw levels weren't stored on a legacy collector row, approximate one-way cost = half-spread only
  // and clearly record bookLevelsUsed = 0 (never fabricate sweep impact!).
  const estOneWayCostBps =
    walk.estOneWayCostBps !== null ? walk.estOneWayCostBps : round(spreadBps / 2, 2);

  let bookImbalance50bps: number | null = null;
  if (bidDepth && askDepth && bidDepth.bps50 + askDepth.bps50 > 0) {
    bookImbalance50bps = (bidDepth.bps50 - askDepth.bps50) / (bidDepth.bps50 + askDepth.bps50);
  } else if (
    snapshot.legacyBidDepth1PctUsd !== undefined &&
    snapshot.legacyAskDepth1PctUsd !== undefined &&
    snapshot.legacyBidDepth1PctUsd + snapshot.legacyAskDepth1PctUsd > 0
  ) {
    bookImbalance50bps =
      (snapshot.legacyBidDepth1PctUsd - snapshot.legacyAskDepth1PctUsd) /
      (snapshot.legacyBidDepth1PctUsd + snapshot.legacyAskDepth1PctUsd);
  }

  const reasons: string[] = [];
  let verdict: GuardVerdict = 'clear';
  const elevate = (next: GuardVerdict) => {
    if (next === 'rejected') verdict = 'rejected';
    else if (next === 'deferred' && verdict === 'clear') verdict = 'deferred';
  };

  if (spreadBps > EXECUTION_GUARD_CONFIG.maxSpreadBps) {
    reasons.push(`Spread ${spreadBps.toFixed(1)} bps > ${EXECUTION_GUARD_CONFIG.maxSpreadBps} bps max`);
    elevate('rejected');
  }
  if (spreadShockMult !== null && spreadShockMult > EXECUTION_GUARD_CONFIG.maxSpreadShockMult) {
    reasons.push(
      `Spread shock ${spreadShockMult.toFixed(2)}x > ${EXECUTION_GUARD_CONFIG.maxSpreadShockMult}x trailing 30m median (${trailingMedianSpreadBps?.toFixed(2)} bps)`
    );
    elevate('deferred');
  }
  if (
    oppositeDepth50BpsUsd !== null &&
    oppositeDepth50BpsUsd < EXECUTION_GUARD_CONFIG.minOppositeDepth50BpsMult * safeNotional
  ) {
    const label = legacyDepthOnly ? '±1% legacy opp depth' : 'opp 50 bps depth';
    reasons.push(
      `${label} $${Math.round(oppositeDepth50BpsUsd).toLocaleString()} < ${EXECUTION_GUARD_CONFIG.minOppositeDepth50BpsMult}x order ($${Math.round(safeNotional).toLocaleString()})`
    );
    elevate('rejected');
  }
  if (walk.estOneWayCostBps !== null && walk.estOneWayCostBps > EXECUTION_GUARD_CONFIG.maxEstOneWayCostBps) {
    reasons.push(
      `Est one-way cost ${walk.estOneWayCostBps.toFixed(1)} bps > ${EXECUTION_GUARD_CONFIG.maxEstOneWayCostBps} bps max`
    );
    elevate('rejected');
  }
  if (oppLevels.length > 0 && !walk.depthFilledFully) {
    reasons.push(`Visible book could not fill $${Math.round(safeNotional).toLocaleString()} (${walk.levelsUsed} levels)`);
    elevate('deferred');
  }

  const crowding = evaluateCrowdingFlag({
    side,
    bookImbalance50bps,
    ...crowdingInput
  });

  const reason =
    reasons.length > 0
      ? reasons.join(' · ')
      : `Clear (${spreadBps.toFixed(1)} bps, cost ~${estOneWayCostBps.toFixed(1)} bps${oppositeDepthToNotionalRatio !== null ? `, depth ${oppositeDepthToNotionalRatio.toFixed(1)}x` : ''})`;

  return {
    verdict,
    reason,
    reasons,
    symbol,
    side,
    orderNotionalUsd: round(safeNotional, 2),
    spreadBps,
    trailingMedianSpreadBps,
    trailingSamples: trail.count,
    spreadShockMult,
    bidDepth,
    askDepth,
    oppositeDepth50BpsUsd: oppositeDepth50BpsUsd !== null ? round(oppositeDepth50BpsUsd, 2) : null,
    oppositeDepthToNotionalRatio,
    vwapFillPrice: walk.vwapFillPrice,
    estOneWayCostBps,
    bookLevelsUsed: walk.levelsUsed,
    depthFilledFully: walk.depthFilledFully,
    deferWindowMs: EXECUTION_GUARD_CONFIG.deferWindowMs,
    dataSource: snapshot.dataSource,
    ...(legacyDepthOnly ? { legacyDepthOnly: true } : {}),
    crowding,
    logOnly: true,
    evaluatedAt: nowMs
  };
}

interface RawCollectorLine {
  ts: string;
  symbol: string;
  bid: number;
  ask: number;
  mid: number;
  spreadBps: number;
  bidDepth1PctUsd?: number;
  askDepth1PctUsd?: number;
  bidDepth10BpsUsd?: number;
  bidDepth25BpsUsd?: number;
  bidDepth50BpsUsd?: number;
  askDepth10BpsUsd?: number;
  askDepth25BpsUsd?: number;
  askDepth50BpsUsd?: number;
  bids?: Array<[number | string, number | string]>;
  asks?: Array<[number | string, number | string]>;
}

export function parseCollectorSnapshotLine(line: string): OrderBookSnapshot | null {
  try {
    const r = JSON.parse(line) as RawCollectorLine;
    const ts = Date.parse(r.ts);
    if (!r.symbol || !Number.isFinite(ts) || !(r.mid > 0)) return null;
    const bids: BookLevel[] = Array.isArray(r.bids)
      ? r.bids.map(([p, q]) => ({ price: Number(p), qty: Number(q) })).filter((x) => x.price > 0 && x.qty > 0)
      : [];
    const asks: BookLevel[] = Array.isArray(r.asks)
      ? r.asks.map(([p, q]) => ({ price: Number(p), qty: Number(q) })).filter((x) => x.price > 0 && x.qty > 0)
      : [];
    const hasBands =
      typeof r.bidDepth10BpsUsd === 'number' &&
      typeof r.bidDepth25BpsUsd === 'number' &&
      typeof r.bidDepth50BpsUsd === 'number' &&
      typeof r.askDepth10BpsUsd === 'number' &&
      typeof r.askDepth25BpsUsd === 'number' &&
      typeof r.askDepth50BpsUsd === 'number';
    return {
      symbol: r.symbol.toUpperCase(),
      source: 'binance',
      ts,
      bid: Number(r.bid),
      ask: Number(r.ask),
      mid: Number(r.mid),
      spreadBps: Number(r.spreadBps),
      bids,
      asks,
      bidDepth: hasBands
        ? { bps10: r.bidDepth10BpsUsd!, bps25: r.bidDepth25BpsUsd!, bps50: r.bidDepth50BpsUsd! }
        : null,
      askDepth: hasBands
        ? { bps10: r.askDepth10BpsUsd!, bps25: r.askDepth25BpsUsd!, bps50: r.askDepth50BpsUsd! }
        : null,
      legacyBidDepth1PctUsd: r.bidDepth1PctUsd,
      legacyAskDepth1PctUsd: r.askDepth1PctUsd,
      dataSource: 'collector_snapshot'
    };
  } catch {
    return null;
  }
}

/**
 * Live LOG-ONLY monitor: seeds trailing 30-min spread history from the real
 * collector NDJSON file and refreshes live depth snapshots (limit=50) from
 * Binance's official public mirror (data-api.binance.vision) / MEXC.
 */
export class ExecutionGuardMonitor {
  private latest = new Map<string, OrderBookSnapshot>(); // symbol -> latest snapshot
  private history = new Map<string, SpreadSample[]>(); // symbol -> trailing samples
  private recentDecisions: ExecutionGuardDecision[] = [];
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private readonly maxHistoryMs = 60 * 60_000; // retain 60m in RAM for 30m trailing median

  seedFromCollectorFile(
    filePath = path.resolve(process.cwd(), 'data/stage_h/liquidity_snapshots.ndjson')
  ): number {
    if (!fs.existsSync(filePath)) return 0;
    try {
      const content = fs.readFileSync(filePath, 'utf8').trim();
      if (!content) return 0;
      const lines = content.split('\n');
      const start = Math.max(0, lines.length - 2000);
      let loaded = 0;
      for (let i = start; i < lines.length; i++) {
        const snap = parseCollectorSnapshotLine(lines[i]);
        if (!snap) continue;
        this.recordSnapshot(snap);
        loaded++;
      }
      return loaded;
    } catch {
      return 0;
    }
  }

  recordSnapshot(snap: OrderBookSnapshot): void {
    const prev = this.latest.get(snap.symbol);
    if (!prev || snap.ts >= prev.ts) {
      this.latest.set(snap.symbol, snap);
    }
    const list = this.history.get(snap.symbol) ?? [];
    list.push({ ts: snap.ts, spreadBps: snap.spreadBps });
    const cutoff = Math.max(snap.ts, Date.now()) - this.maxHistoryMs;
    const trimmed = list.filter((s) => s.ts >= cutoff);
    this.history.set(snap.symbol, trimmed);
  }

  evaluate(
    symbol: string,
    side: 'long' | 'short' = 'long',
    orderNotionalUsd: number = EXECUTION_GUARD_CONFIG.defaultRefNotionalUsd,
    recordDecision = false
  ): ExecutionGuardDecision {
    const sym = symbol.toUpperCase();
    const snap = this.latest.get(sym) ?? null;
    const hist = this.history.get(sym) ?? [];
    const decision = evaluateExecutionGuard({
      symbol: sym,
      side,
      orderNotionalUsd,
      snapshot: snap,
      trailingSpreadHistory: hist,
      nowMs: Date.now()
    });
    if (recordDecision) {
      this.recentDecisions.unshift(decision);
      if (this.recentDecisions.length > 200) {
        this.recentDecisions = this.recentDecisions.slice(0, 200);
      }
    }
    return decision;
  }

  start(getPairs: () => Array<{ symbol: string; source: ExchangeSource }>): void {
    if (this.timer) return;
    const refresh = async () => {
      if (this.polling) return;
      this.polling = true;
      try {
        const pairs = getPairs().slice(0, 20);
        for (const p of pairs) {
          await this.fetchAndRecord(p.symbol, p.source);
        }
      } catch {
        // Guard is read-only / log-only; never interrupt engine loop
      } finally {
        this.polling = false;
      }
    };
    void refresh();
    this.timer = setInterval(() => void refresh(), 30_000);
  }

  async fetchAndRecord(symbol: string, source: ExchangeSource): Promise<OrderBookSnapshot | null> {
    const sym = symbol.toUpperCase();
    const url =
      source === 'mexc'
        ? `https://api.mexc.com/api/v3/depth?symbol=${encodeURIComponent(sym)}&limit=50`
        : `https://data-api.binance.vision/api/v3/depth?symbol=${encodeURIComponent(sym)}&limit=50`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) return null;
      const d = (await res.json()) as {
        bids?: Array<[string, string]>;
        asks?: Array<[string, string]>;
      };
      const bids: BookLevel[] = (d.bids ?? [])
        .map(([p, q]) => ({ price: Number(p), qty: Number(q) }))
        .filter((x) => x.price > 0 && x.qty > 0)
        .sort((a, b) => b.price - a.price);
      const asks: BookLevel[] = (d.asks ?? [])
        .map(([p, q]) => ({ price: Number(p), qty: Number(q) }))
        .filter((x) => x.price > 0 && x.qty > 0)
        .sort((a, b) => a.price - b.price);
      if (bids.length === 0 || asks.length === 0) return null;
      const bid = bids[0].price;
      const ask = asks[0].price;
      const mid = (bid + ask) / 2;
      if (!(mid > 0) || ask < bid) return null;
      const spreadBps = ((ask - bid) / mid) * 10_000;
      const snap: OrderBookSnapshot = {
        symbol: sym,
        source,
        ts: Date.now(),
        bid,
        ask,
        mid,
        spreadBps,
        bids,
        asks,
        bidDepth: computeDepthBands(bids, mid, 'bid'),
        askDepth: computeDepthBands(asks, mid, 'ask'),
        dataSource: 'live_book'
      };
      this.recordSnapshot(snap);
      return snap;
    } catch {
      return null;
    }
  }

  getApiStatus(): {
    paperOnly: true;
    logOnly: true;
    strategyScope: 'vwap_first';
    config: typeof EXECUTION_GUARD_CONFIG;
    trackedSymbols: number;
    symbols: Record<string, ExecutionGuardDecision>;
    recentDecisions: ExecutionGuardDecision[];
  } {
    const symbols: Record<string, ExecutionGuardDecision> = {};
    for (const sym of this.latest.keys()) {
      symbols[sym] = this.evaluate(sym, 'long', EXECUTION_GUARD_CONFIG.defaultRefNotionalUsd, false);
    }
    return {
      paperOnly: true,
      logOnly: true,
      strategyScope: 'vwap_first',
      config: EXECUTION_GUARD_CONFIG,
      trackedSymbols: this.latest.size,
      symbols,
      recentDecisions: this.recentDecisions.slice(0, 60)
    };
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
