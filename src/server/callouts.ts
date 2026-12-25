import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  Callout24hOutcome,
  CalloutAccuracyBucket,
  CalloutAccuracyReport,
  CalloutDirection,
  CalloutExecutionStatus,
  CalloutFilter,
  CalloutLiquiditySnapshot,
  CalloutMatchedBenchmark,
  CalloutOutcome,
  CalloutOutcomeStatus,
  CalloutRecord,
  CalloutWithOutcome,
  ExchangeSource,
  ExecutionGuardDecision,
  KrutonsScore,
  MarketRegime,
  RiskSettings,
  StrategyId,
  ValidationCalloutEntry
} from '../shared/types';
import type { CoinTier, Stage3Regime } from './classification';
import { makeCellKey } from './classification';
import type { PaperDatabase } from './db';
import { round } from './indicators';
import {
  resolveCallout24hOutcome,
  selectMatchedBenchmarkCoins,
  STAGE_O_HORIZON_MS,
  type MatchedUniverseCandidate
} from './validation';

export interface CellBacktestInfo {
  expectancyPct: number;
  trades: number;
  verdict: string;
  source: string;
}

export type CellBacktestLookup = Partial<Record<StrategyId, Partial<Record<string, CellBacktestInfo>>>>;

/**
 * Loads exact cell backtested expectancies straight from the persisted research JSON files.
 * Returns null for cells without a recorded backtest result — never invents or guesses numbers.
 */
export function loadCellBacktestLookup(baseDir = process.cwd()): CellBacktestLookup {
  const lookup: CellBacktestLookup = {};

  // 1) Stage 3.5 (2018–2026) — primary source for scan_squeeze_vol_1d_125 and daily squeezes
  const s35Path = path.resolve(baseDir, 'data/stage35_2018_2026_results.json');
  if (fs.existsSync(s35Path)) {
    try {
      const s35 = JSON.parse(fs.readFileSync(s35Path, 'utf8')) as {
        cellGateTable?: Record<string, Record<string, { passed?: boolean }>>;
        strategyReports?: Record<
          string,
          { cells?: Record<string, { passed?: boolean; agg?: { trades?: number; expectancyPct?: number } }> }
        >;
      };
      for (const [sid, rep] of Object.entries(s35.strategyReports ?? {})) {
        const sId = sid as StrategyId;
        lookup[sId] = lookup[sId] ?? {};
        for (const [ck, cell] of Object.entries(rep.cells ?? {})) {
          const exp = cell.agg?.expectancyPct;
          const trades = cell.agg?.trades;
          if (typeof exp === 'number' && Number.isFinite(exp)) {
            const gatePassed = s35.cellGateTable?.[sid]?.[ck]?.passed ?? cell.passed;
            lookup[sId]![ck] = {
              expectancyPct: round(exp, 3),
              trades: typeof trades === 'number' ? trades : 0,
              verdict: gatePassed === true ? 'PASS' : 'FAIL',
              source: 'stage35_2018_2026'
            };
          }
        }
      }
    } catch {
      // Leave unpopulated if file unreadable
    }
  }

  // 2) Stage C (611-coin PIT tiers) — primary source for vwap_r7_reclaim_trail30_btc_up & fallback
  const scPath = path.resolve(baseDir, 'data/stage_c/stage_c_611_results.json');
  if (fs.existsSync(scPath)) {
    try {
      const sc = JSON.parse(fs.readFileSync(scPath, 'utf8')) as {
        reports?: Record<
          string,
          { cells?: Record<string, { trades?: number; expPct?: number; verdict?: string }> }
        >;
      };
      for (const [sid, rep] of Object.entries(sc.reports ?? {})) {
        const sId = sid as StrategyId;
        lookup[sId] = lookup[sId] ?? {};
        for (const [ck, cell] of Object.entries(rep.cells ?? {})) {
          if (typeof cell.expPct !== 'number' || !Number.isFinite(cell.expPct)) continue;
          // Prefer Stage C for VWAP; keep Stage 3.5 for _125 where live gating reads Stage 3.5
          if (sId === 'vwap_r7_reclaim_trail30_btc_up' || !lookup[sId]![ck]) {
            lookup[sId]![ck] = {
              expectancyPct: round(cell.expPct, 3),
              trades: typeof cell.trades === 'number' ? cell.trades : 0,
              verdict: typeof cell.verdict === 'string' ? cell.verdict : 'UNKNOWN',
              source: 'stage_c_611'
            };
          }
        }
      }
    } catch {
      // Leave unpopulated
    }
  }

  // 3) Round 9 EXP94 — primary source for rs_r9_fix6_top2 (tier-level gates mapped to tier cells)
  const r9Path = path.resolve(baseDir, 'data/round9_rs_rescue_results.json');
  if (fs.existsSync(r9Path)) {
    try {
      const r9 = JSON.parse(fs.readFileSync(r9Path, 'utf8')) as {
        results?: Array<{
          id: string;
          expanded94?: {
            byTier?: Partial<Record<CoinTier, { trades?: number; expPct?: number; verdict?: string }>>;
          };
        }>;
      };
      const rsRow = (r9.results ?? []).find((r) => r.id === 'rs_r9_fix6_top2');
      if (rsRow?.expanded94?.byTier) {
        lookup.rs_r9_fix6_top2 = lookup.rs_r9_fix6_top2 ?? {};
        for (const tier of ['major', 'mid', 'low_cap'] as CoinTier[]) {
          const info = rsRow.expanded94.byTier[tier];
          if (!info || typeof info.expPct !== 'number' || !Number.isFinite(info.expPct)) continue;
          for (const regime of ['trending', 'ranging'] as Stage3Regime[]) {
            const ck = makeCellKey(tier, regime);
            lookup.rs_r9_fix6_top2[ck] = {
              expectancyPct: round(info.expPct, 3),
              trades: typeof info.trades === 'number' ? info.trades : 0,
              verdict: typeof info.verdict === 'string' ? info.verdict : 'UNKNOWN',
              source: 'round9_expanded94'
            };
          }
        }
      }
    } catch {
      // Leave unpopulated
    }
  }

  return lookup;
}

export function defaultHorizonHours(strategy: StrategyId, maxHoldHours = 24): number {
  if (strategy === 'rs_r9_fix6_top2') return 168; // 7d weekly rebalance
  if (
    strategy === 'vwap_r7_reclaim_trail30_btc_up' ||
    strategy.startsWith('squeeze_') ||
    strategy.startsWith('scan_squeeze_') ||
    strategy.startsWith('don_')
  ) {
    return 720; // 30d daily horizon matching engine time_stop
  }
  return Math.max(1, maxHoldHours);
}

export interface RecordCalloutInput {
  symbol: string;
  source: ExchangeSource;
  tier: CoinTier;
  regime: Stage3Regime;
  rawRegime: MarketRegime;
  strategy: StrategyId;
  direction: CalloutDirection;
  entryPrice: number;
  stopPrice: number;
  targetPrice: number;
  timestamp?: number;
  krutons: KrutonsScore;
  executionStatus: CalloutExecutionStatus;
  blockReason?: string | null;
  reasoning: string;
  horizonHours?: number;
  guard?: ExecutionGuardDecision | null;
  publishedLiquidity?: CalloutLiquiditySnapshot | null;
}

/**
 * Passive, immutable callout/indication recorder & outcome tracker (Stage G).
 * Never touches wallet, positions, orders, thresholds, or live execution decisions.
 */
export class CalloutTracker {
  private db: PaperDatabase;
  private getRisk: () => Pick<RiskSettings, 'feeRatePct' | 'slippageBps' | 'maxHoldHours'>;
  private lookup: CellBacktestLookup;
  private dedupWindowMs: number;
  private getMatchedUniverse: (() => MatchedUniverseCandidate[]) | null;

  private openCallouts = new Map<string, CalloutRecord>();
  private open24h = new Map<string, { callout: CalloutRecord; benchmark: CalloutMatchedBenchmark | null }>();
  private extremes = new Map<string, { mfePct: number; maePct: number }>();
  private lastLoggedAt = new Map<string, number>(); // key: symbol:strategy:direction:executionStatus
  private lastExtremePersistAt = new Map<string, number>();

  constructor(
    db: PaperDatabase,
    getRisk: () => Pick<RiskSettings, 'feeRatePct' | 'slippageBps' | 'maxHoldHours'>,
    options?: {
      backtestLookup?: CellBacktestLookup;
      dedupWindowMs?: number;
      getMatchedUniverse?: () => MatchedUniverseCandidate[];
    }
  ) {
    this.db = db;
    this.getRisk = getRisk;
    this.lookup = options?.backtestLookup ?? loadCellBacktestLookup();
    this.dedupWindowMs = options?.dedupWindowMs ?? 6 * 3_600_000; // 6h dedup per coin+strat+dir+status
    this.getMatchedUniverse = options?.getMatchedUniverse ?? null;
  }

  init(): void {
    this.openCallouts.clear();
    this.open24h.clear();
    this.lastLoggedAt.clear();
    this.extremes = this.db.loadCalloutExtremes();

    const rows = this.db.loadCalloutsWithOutcomes();
    for (const { callout, outcome } of rows) {
      const dedupKey = `${callout.symbol}:${callout.strategy}:${callout.direction}:${callout.executionStatus}`;
      const prevTs = this.lastLoggedAt.get(dedupKey) ?? 0;
      if (callout.timestamp > prevTs) {
        this.lastLoggedAt.set(dedupKey, callout.timestamp);
      }
      if (!outcome) {
        this.openCallouts.set(callout.id, callout);
        if (!this.extremes.has(callout.id)) {
          this.extremes.set(callout.id, { mfePct: 0, maePct: 0 });
        }
      }
    }

    // Stage O: load every callout awaiting exact +24h maturity resolution (independent of Stage G stop/target)
    const stageORows = this.db.loadStageOValidationRows();
    for (const { callout, benchmark, outcome24h } of stageORows) {
      if (!outcome24h) {
        this.open24h.set(callout.id, { callout, benchmark });
      }
    }
  }

  getOpenCount(): number {
    return this.openCallouts.size;
  }

  getOpen24hCount(): number {
    return this.open24h.size;
  }

  recordCallout(input: RecordCalloutInput): CalloutRecord | null {
    if (!Number.isFinite(input.entryPrice) || input.entryPrice <= 0) return null;

    const now = input.timestamp ?? Date.now();
    const dedupKey = `${input.symbol}:${input.strategy}:${input.direction}:${input.executionStatus}`;

    // Skip if there is already an open callout for the same symbol+strategy+direction+status
    for (const open of this.openCallouts.values()) {
      if (
        open.symbol === input.symbol &&
        open.strategy === input.strategy &&
        open.direction === input.direction &&
        open.executionStatus === input.executionStatus
      ) {
        return null;
      }
    }

    // Cooldown dedup so resolved/blocked signals don't flood the immutable ledger
    const prevTs = this.lastLoggedAt.get(dedupKey) ?? 0;
    if (this.dedupWindowMs > 0 && now - prevTs < this.dedupWindowMs) {
      return null;
    }

    const cell = makeCellKey(input.tier, input.regime);
    const btInfo = this.lookup[input.strategy]?.[cell] ?? null;
    const risk = this.getRisk();
    const horizonHours = input.horizonHours ?? defaultHorizonHours(input.strategy, risk.maxHoldHours);

    const record: CalloutRecord = {
      id: `co-${crypto.randomUUID()}`,
      symbol: input.symbol,
      source: input.source,
      tier: input.tier,
      regime: input.regime,
      rawRegime: input.rawRegime,
      cell,
      strategy: input.strategy,
      direction: input.direction,
      entryPrice: input.entryPrice,
      stopPrice: Number.isFinite(input.stopPrice) && input.stopPrice > 0 ? input.stopPrice : 0,
      targetPrice: Number.isFinite(input.targetPrice) && input.targetPrice > 0 ? input.targetPrice : 0,
      timestamp: now,
      krutonsTotal: input.krutons.total,
      krutonsTier: input.krutons.tier,
      krutonsComponents: { ...input.krutons.components },
      cellBacktestExpectancyPct: btInfo ? btInfo.expectancyPct : null,
      cellBacktestSource: btInfo ? btInfo.source : null,
      cellBacktestTrades: btInfo ? btInfo.trades : null,
      cellBacktestVerdict: btInfo ? btInfo.verdict : null,
      executionStatus: input.executionStatus,
      blockReason: input.blockReason ?? null,
      horizonHours,
      expiresAt: now + horizonHours * 3_600_000,
      reasoning: input.reasoning,
      ...(input.guard !== undefined ? { guard: input.guard } : {}),
      ...(input.publishedLiquidity !== undefined ? { publishedLiquidity: input.publishedLiquidity } : {})
    };

    const inserted = this.db.insertCalloutImmutable(record);
    if (!inserted) return null;

    // Stage O: capture & persist contemporaneous matched benchmark set at publication time (zero future data)
    let benchmark: CalloutMatchedBenchmark | null = null;
    if (this.getMatchedUniverse) {
      try {
        benchmark = selectMatchedBenchmarkCoins(record, this.getMatchedUniverse());
        this.db.insertCalloutMatchedBenchmarkImmutable(benchmark);
      } catch {
        benchmark = null;
      }
    }

    this.lastLoggedAt.set(dedupKey, now);
    this.openCallouts.set(record.id, record);
    this.open24h.set(record.id, { callout: record, benchmark });
    this.extremes.set(record.id, { mfePct: 0, maePct: 0 });
    return record;
  }

  onPriceTick(symbol: string, source: ExchangeSource, price: number, nowMs = Date.now()): CalloutOutcome[] {
    if (!Number.isFinite(price) || price <= 0 || this.openCallouts.size === 0) return [];
    const resolved: CalloutOutcome[] = [];

    for (const c of Array.from(this.openCallouts.values())) {
      if (c.symbol !== symbol || c.source !== source) continue;
      const movePct =
        c.direction === 'long'
          ? ((price - c.entryPrice) / c.entryPrice) * 100
          : ((c.entryPrice - price) / c.entryPrice) * 100;

      const ext = this.extremes.get(c.id) ?? { mfePct: 0, maePct: 0 };
      let extChanged = false;
      if (movePct > ext.mfePct) {
        ext.mfePct = movePct;
        extChanged = true;
      }
      if (movePct < ext.maePct) {
        ext.maePct = movePct;
        extChanged = true;
      }
      this.extremes.set(c.id, ext);

      let status: CalloutOutcome['status'] | null = null;
      if (c.direction === 'long') {
        if (c.stopPrice > 0 && price <= c.stopPrice) status = 'stopped';
        else if (c.targetPrice > 0 && price >= c.targetPrice) status = 'target_hit';
        else if (nowMs >= c.expiresAt) status = 'expired';
      } else {
        if (c.stopPrice > 0 && price >= c.stopPrice) status = 'stopped';
        else if (c.targetPrice > 0 && price <= c.targetPrice) status = 'target_hit';
        else if (nowMs >= c.expiresAt) status = 'expired';
      }

      if (status) {
        const outcome = this.finalizeCallout(c, status, price, nowMs, ext);
        if (outcome) resolved.push(outcome);
      } else if (extChanged) {
        const lastPersist = this.lastExtremePersistAt.get(c.id) ?? 0;
        if (nowMs - lastPersist >= 30_000) {
          this.db.upsertCalloutExtremes(c.id, round(ext.mfePct, 3), round(ext.maePct, 3), nowMs);
          this.lastExtremePersistAt.set(c.id, nowMs);
        }
      }
    }

    return resolved;
  }

  resolveExpired(
    nowMs: number,
    getPrice: (symbol: string, source: ExchangeSource) => number | null
  ): CalloutOutcome[] {
    const resolved: CalloutOutcome[] = [];
    for (const c of Array.from(this.openCallouts.values())) {
      if (nowMs < c.expiresAt) continue;
      const px = getPrice(c.symbol, c.source);
      const exitPrice = px !== null && Number.isFinite(px) && px > 0 ? px : c.entryPrice;
      const ext = this.extremes.get(c.id) ?? { mfePct: 0, maePct: 0 };
      const outcome = this.finalizeCallout(c, 'expired', exitPrice, nowMs, ext);
      if (outcome) resolved.push(outcome);
    }
    return resolved;
  }

  /**
   * Stage O: resolves every callout reaching exact +24h maturity (independent of Stage G stop/target).
   * Uses the matched benchmark peer set fixed at publication time (zero lookahead).
   */
  resolveMatured24h(
    nowMs: number,
    getPrice: (symbol: string, source: ExchangeSource) => number | null
  ): Callout24hOutcome[] {
    if (this.open24h.size === 0) return [];
    const risk = this.getRisk();
    const resolved: Callout24hOutcome[] = [];

    for (const [id, entry] of Array.from(this.open24h.entries())) {
      if (nowMs < entry.callout.timestamp + STAGE_O_HORIZON_MS) continue;
      const outcome24 = resolveCallout24hOutcome({
        callout: entry.callout,
        benchmark: entry.benchmark,
        nowMs,
        getPrice,
        feeRatePct: risk.feeRatePct,
        slippageBps: risk.slippageBps
      });
      if (!outcome24) continue;
      const inserted = this.db.insertCallout24hOutcomeImmutable(outcome24);
      if (inserted) {
        this.open24h.delete(id);
        resolved.push(outcome24);
      }
    }
    return resolved;
  }

  getRawValidationRows() {
    return this.db.loadStageOValidationRows();
  }

  listValidationCallouts(filter: {
    status?: 'pending' | 'matured' | 'missing_price';
    strategy?: StrategyId;
    tier?: 'major' | 'mid' | 'low_cap';
    limit?: number;
    offset?: number;
  } = {}): {
    paperOnly: true;
    total: number;
    limit: number;
    offset: number;
    callouts: ValidationCalloutEntry[];
  } {
    const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 100)));
    const offset = Math.max(0, Math.floor(filter.offset ?? 0));
    const all = this.db.loadStageOValidationRows();
    const filtered: ValidationCalloutEntry[] = [];
    for (const { callout, benchmark, outcome24h } of all) {
      const maturityStatus: ValidationCalloutEntry['maturityStatus'] = !outcome24h
        ? 'pending'
        : outcome24h.calloutPriceMissing
          ? 'missing_price'
          : 'matured';
      if (filter.status && maturityStatus !== filter.status) continue;
      if (filter.strategy && callout.strategy !== filter.strategy) continue;
      if (filter.tier && callout.tier !== filter.tier) continue;
      filtered.push({ callout, benchmark, outcome24h, maturityStatus });
    }
    return {
      paperOnly: true,
      total: filtered.length,
      limit,
      offset,
      callouts: filtered.slice(offset, offset + limit)
    };
  }

  private finalizeCallout(
    c: CalloutRecord,
    status: CalloutOutcome['status'],
    exitPrice: number,
    resolvedAt: number,
    ext: { mfePct: number; maePct: number }
  ): CalloutOutcome | null {
    const risk = this.getRisk();
    const feeRate = risk.feeRatePct / 100;
    const slipRate = risk.slippageBps / 10_000;

    const grossReturnPct =
      c.direction === 'long'
        ? ((exitPrice - c.entryPrice) / c.entryPrice) * 100
        : ((c.entryPrice - exitPrice) / c.entryPrice) * 100;

    // Apply exact same round-trip friction model as engine (fee + slippage per side)
    const roundTripCostPct = (2 * feeRate + 2 * slipRate) * 100;
    const netReturnPct = grossReturnPct - roundTripCostPct;

    let hitR: number | null = null;
    if (c.stopPrice > 0) {
      const riskDist =
        c.direction === 'long' ? c.entryPrice - c.stopPrice : c.stopPrice - c.entryPrice;
      if (riskDist > 0) {
        const move = c.direction === 'long' ? exitPrice - c.entryPrice : c.entryPrice - exitPrice;
        hitR = round(move / riskDist, 3);
      }
    }

    const holdingHours = round(Math.max(0, (resolvedAt - c.timestamp) / 3_600_000), 2);
    const outcome: CalloutOutcome = {
      calloutId: c.id,
      status,
      resolvedAt,
      exitPrice,
      grossReturnPct: round(grossReturnPct, 3),
      netReturnPct: round(netReturnPct, 3),
      hitR,
      holdingHours,
      mfePct: round(ext.mfePct, 3),
      maePct: round(ext.maePct, 3)
    };

    const inserted = this.db.insertCalloutOutcomeImmutable(outcome);
    if (!inserted) return null;

    this.openCallouts.delete(c.id);
    this.extremes.delete(c.id);
    this.lastExtremePersistAt.delete(c.id);
    return outcome;
  }

  getCalloutById(id: string): CalloutWithOutcome | null {
    const rows = this.db.loadCalloutsWithOutcomes();
    const hit = rows.find((r) => r.callout.id === id);
    if (!hit) return null;
    return {
      callout: hit.callout,
      outcome: hit.outcome,
      status: hit.outcome ? hit.outcome.status : 'open'
    };
  }

  listCallouts(filter: CalloutFilter = {}): {
    paperOnly: true;
    total: number;
    limit: number;
    offset: number;
    callouts: CalloutWithOutcome[];
  } {
    const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 100)));
    const offset = Math.max(0, Math.floor(filter.offset ?? 0));
    const symFilter = filter.symbol ? filter.symbol.trim().toUpperCase() : null;

    const all = this.db.loadCalloutsWithOutcomes();
    const filtered: CalloutWithOutcome[] = [];

    for (const { callout, outcome } of all) {
      const status: CalloutOutcomeStatus = outcome ? outcome.status : 'open';
      if (filter.strategy && callout.strategy !== filter.strategy) continue;
      if (symFilter && callout.symbol !== symFilter) continue;
      if (filter.tier && callout.tier !== filter.tier) continue;
      if (filter.regime && callout.regime !== filter.regime) continue;
      if (filter.cell && callout.cell !== filter.cell) continue;
      if (filter.status && status !== filter.status) continue;
      if (filter.executionStatus && callout.executionStatus !== filter.executionStatus) continue;
      filtered.push({ callout, outcome, status });
    }

    return {
      paperOnly: true,
      total: filtered.length,
      limit,
      offset,
      callouts: filtered.slice(offset, offset + limit)
    };
  }

  computeAccuracyReport(filter: Pick<CalloutFilter, 'strategy' | 'tier' | 'regime' | 'cell' | 'executionStatus'> = {}): CalloutAccuracyReport {
    const all = this.db.loadCalloutsWithOutcomes();

    type Acc = {
      strategy: StrategyId;
      cell: string;
      tier: CoinTier;
      regime: Stage3Regime;
      totalCallouts: number;
      firedCount: number;
      blockedCount: number;
      openCount: number;
      resolvedCount: number;
      targetHitCount: number;
      stoppedCount: number;
      expiredCount: number;
      winCount: number;
      grossSum: number;
      netSum: number;
      holdSum: number;
      cellBacktestExpectancyPct: number | null;
      cellBacktestVerdict: string | null;
      cellBacktestSource: string | null;
    };

    const buckets = new Map<string, Acc>();
    let totalCallouts = 0;
    let firedCount = 0;
    let blockedCount = 0;
    let openCount = 0;
    let resolvedCount = 0;
    let targetHitCount = 0;
    let stoppedCount = 0;
    let expiredCount = 0;
    let winCount = 0;
    let grossSum = 0;
    let netSum = 0;

    for (const { callout, outcome } of all) {
      if (filter.strategy && callout.strategy !== filter.strategy) continue;
      if (filter.tier && callout.tier !== filter.tier) continue;
      if (filter.regime && callout.regime !== filter.regime) continue;
      if (filter.cell && callout.cell !== filter.cell) continue;
      if (filter.executionStatus && callout.executionStatus !== filter.executionStatus) continue;

      const key = `${callout.strategy}|${callout.cell}`;
      let b = buckets.get(key);
      if (!b) {
        const bt = this.lookup[callout.strategy]?.[callout.cell] ?? null;
        b = {
          strategy: callout.strategy,
          cell: callout.cell,
          tier: callout.tier,
          regime: callout.regime,
          totalCallouts: 0,
          firedCount: 0,
          blockedCount: 0,
          openCount: 0,
          resolvedCount: 0,
          targetHitCount: 0,
          stoppedCount: 0,
          expiredCount: 0,
          winCount: 0,
          grossSum: 0,
          netSum: 0,
          holdSum: 0,
          cellBacktestExpectancyPct: callout.cellBacktestExpectancyPct ?? bt?.expectancyPct ?? null,
          cellBacktestVerdict: callout.cellBacktestVerdict ?? bt?.verdict ?? null,
          cellBacktestSource: callout.cellBacktestSource ?? bt?.source ?? null
        };
        buckets.set(key, b);
      }

      b.totalCallouts += 1;
      totalCallouts += 1;

      if (callout.executionStatus === 'fired') {
        b.firedCount += 1;
        firedCount += 1;
      } else {
        b.blockedCount += 1;
        blockedCount += 1;
      }

      if (!outcome) {
        b.openCount += 1;
        openCount += 1;
        continue;
      }

      b.resolvedCount += 1;
      resolvedCount += 1;
      b.grossSum += outcome.grossReturnPct;
      b.netSum += outcome.netReturnPct;
      b.holdSum += outcome.holdingHours;
      grossSum += outcome.grossReturnPct;
      netSum += outcome.netReturnPct;

      if (outcome.netReturnPct > 0) {
        b.winCount += 1;
        winCount += 1;
      }
      if (outcome.status === 'target_hit') {
        b.targetHitCount += 1;
        targetHitCount += 1;
      } else if (outcome.status === 'stopped') {
        b.stoppedCount += 1;
        stoppedCount += 1;
      } else {
        b.expiredCount += 1;
        expiredCount += 1;
      }
    }

    const byStrategyCell: CalloutAccuracyBucket[] = Array.from(buckets.values())
      .map((b) => ({
        strategy: b.strategy,
        cell: b.cell,
        tier: b.tier,
        regime: b.regime,
        totalCallouts: b.totalCallouts,
        firedCount: b.firedCount,
        blockedCount: b.blockedCount,
        openCount: b.openCount,
        resolvedCount: b.resolvedCount,
        targetHitCount: b.targetHitCount,
        stoppedCount: b.stoppedCount,
        expiredCount: b.expiredCount,
        hitRatePct: b.resolvedCount > 0 ? round((b.targetHitCount / b.resolvedCount) * 100, 2) : null,
        winRatePct: b.resolvedCount > 0 ? round((b.winCount / b.resolvedCount) * 100, 2) : null,
        expectancyGrossPct: b.resolvedCount > 0 ? round(b.grossSum / b.resolvedCount, 3) : null,
        expectancyNetPct: b.resolvedCount > 0 ? round(b.netSum / b.resolvedCount, 3) : null,
        avgHoldingHours: b.resolvedCount > 0 ? round(b.holdSum / b.resolvedCount, 2) : null,
        cellBacktestExpectancyPct: b.cellBacktestExpectancyPct,
        cellBacktestVerdict: b.cellBacktestVerdict,
        cellBacktestSource: b.cellBacktestSource
      }))
      .sort((a, b) => b.totalCallouts - a.totalCallouts || a.strategy.localeCompare(b.strategy));

    return {
      paperOnly: true,
      generatedAt: Date.now(),
      totals: {
        totalCallouts,
        firedCount,
        blockedCount,
        openCount,
        resolvedCount,
        targetHitCount,
        stoppedCount,
        expiredCount,
        hitRatePct: resolvedCount > 0 ? round((targetHitCount / resolvedCount) * 100, 2) : null,
        winRatePct: resolvedCount > 0 ? round((winCount / resolvedCount) * 100, 2) : null,
        expectancyGrossPct: resolvedCount > 0 ? round(grossSum / resolvedCount, 3) : null,
        expectancyNetPct: resolvedCount > 0 ? round(netSum / resolvedCount, 3) : null
      },
      byStrategyCell
    };
  }
}
