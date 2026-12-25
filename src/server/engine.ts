import crypto from 'crypto';
import EventEmitter from 'events';
import fs from 'fs';
import path from 'path';
import type {
  BacktestMetrics,
  Candle,
  ClosedTrade,
  DashboardSnapshot,
  EngineStatus,
  ExchangeSource,
  ExitReason,
  MarketRegime,
  PlannerDecision,
  Position,
  RiskSettings,
  ScannerEntry,
  ShadowPosition,
  ShadowState,
  ShadowStrategySummary,
  SignalEvent,
  StrategyBacktestReport,
  StrategyId,
  StrategyRuntimeState,
  TokenInspectResult,
  TokenPositionCalc,
  WalletState
} from '../shared/types';
import {
  ALL_STRATEGY_IDS,
  DAILY_SQUEEZE_STRATEGIES,
  DEFAULT_RISK_SETTINGS,
  HARD_RISK_LIMITS,
  PAPER_ONLY,
  STRATEGY_META
} from '../shared/types';
import { computeMetrics, runStrategyBacktest } from './backtester';
import {
  classifyCoinTier,
  classifyStage3Regime,
  computeAtrPct1d,
  evaluateCellGate,
  type CellGateTable,
  type CellKey,
  type CoinTier,
  type Stage3Regime
} from './classification';
import { CalloutTracker } from './callouts';
import { EXECUTION_GUARD_CONFIG, ExecutionGuardMonitor } from './execution-guard';
import type { PaperDatabase, PersistedStrategyMeta } from './db';
import type { KlineTick, MarketFeedManager, TickerTick } from './feeds';
import { clamp, computeIndicators, detectRegime, round } from './indicators';
import { scoreKrutons } from './krutons';
import { LearningEngine } from './learning';
import {
  computeEvScore,
  coordinateCandidates,
  PLANNER_DEFAULTS,
  type PlannerCandidate
} from './planner';
import {
  isRsRotationStrategy,
  loadRsRotationConfig,
  RS_ROTATION_SPEC,
  RS_ROTATION_STRATEGY_ID,
  selectRsTop2Targets,
  type RsRotationConfig
} from './rs-rotation';
import {
  checkVwapReclaimExit,
  evaluateVwapReclaimEntry,
  isVwapReclaimStrategy,
  loadVwapReclaimConfig,
  VWAP_RECLAIM_SPEC,
  VWAP_RECLAIM_STRATEGY_ID,
  type VwapReclaimConfig
} from './vwap-reclaim';
import {
  checkDailySqueezeExit,
  checkStrategyExit,
  DAILY_SQUEEZE_SPECS,
  evaluateBotDirection,
  evaluateDailySqueezeEntry,
  evaluateStrategyEntry,
  isDailySqueezeStrategy
} from './strategies';
import { WhaleTracker } from './whale';
import { VenueLiquidityTracker } from './venue-liquidity';
import {
  buildCalloutLiquiditySnapshot,
  computeValidationStatus,
  verifyFreezeIntegrity,
  type MatchedUniverseCandidate
} from './validation';

const STRATEGY_IDS: StrategyId[] = ALL_STRATEGY_IDS;
const LEGACY_1H_STRATEGIES: StrategyId[] = ['mean_reversion', 'momentum_breakout', 'volatility_scanner'];
const LIVE_STAGE35_STRATEGY_ID: StrategyId = 'scan_squeeze_vol_1d_125';
const LIVE_STAGE35_ALLOWED_CELLS: CellKey[] = ['major:ranging', 'mid:ranging', 'low_cap:trending'];
const LIVE_STAGE35_CELL_OVERRIDES: Partial<
  Record<CellKey, { krutonsThreshold: number; sizeMultiplier: number; evidenceNote: string }>
> = {
  'low_cap:trending': {
    krutonsThreshold: 50,
    sizeMultiplier: 1.0,
    evidenceNote:
      'Delegated wiring (Stage F): spot-410 K>=50 712t +5.043% PF 1.38 OOS +0.704% WF 2/3; 611 K>=0 825t +4.90% PF 1.33 OOS +1.431% (fails at K>=65)'
  }
};
export const ARCHIVED_STRATEGIES: ReadonlySet<StrategyId> = new Set<StrategyId>(['rs_r9_fix6_top2']);
const RS_ARCHIVED_REASON =
  'ARCHIVED (Stage C/H verdict: retire) — collapsed on 611 coins and failed all 5 Dot variants + combo. Kept in shadow ledger at $25 min (1x); never re-enabled automatically.';

function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * PaperTradingEngine — HARD-CODED PAPER ONLY.
 * No API keys, no exchange accounts, no real order execution path exists anywhere in this repo.
 */
export class PaperTradingEngine extends EventEmitter {
  public readonly paperOnly = PAPER_ONLY;
  private db: PaperDatabase;
  private feeds: MarketFeedManager;
  private learning: LearningEngine;
  public readonly whale = new WhaleTracker();
  public readonly venueLiquidity = new VenueLiquidityTracker();
  public readonly callouts: CalloutTracker;
  public readonly executionGuard = new ExecutionGuardMonitor();

  private startedAt = Date.now();
  private lastLoopAt = Date.now();
  private paused = false;
  private pauseReason: string | null = null;
  private killSwitchTriggered = false;
  private backtestInProgress = false;

  private wallet!: WalletState;
  private risk!: RiskSettings;
  private positions = new Map<string, Position>();
  private shadowPositions = new Map<string, ShadowPosition>();
  private readonly shadowMinNotionalUsd = 25;
  private readonly maxShadowPositionsPerStrategy = 2;
  private readonly maxTotalShadowPositions = 16;
  private lastShadowAttempt = new Map<string, number>(); // symbol:strategy cooldown
  private strategyMeta: Record<StrategyId, PersistedStrategyMeta>;
  private liveCellGateTable: CellGateTable = {};
  private rsRotationConfig: RsRotationConfig;
  private vwapReclaimConfig: VwapReclaimConfig;
  private lastRsRebalanceAt = 0;
  private backtests = new Map<StrategyId, StrategyBacktestReport>();
  private scannerCache: ScannerEntry[] = [];
  private plannerDecisions: PlannerDecision[] = [];
  private readonly plannerMode: 'enforce' | 'display_only' = 'enforce';
  private readonly plannerValidationSummary =
    'Validated on 36 coins (2022–2026): uncoordinated lost -11.24% (50.9% DD) on Fresh 2022–24; coordinated turned positive (+12.49%, 18.4% DD) and cut DD roughly in half across all 3 universes (Primary DD 39.5%→24.9%, Old Hold DD 24.4%→11.0%).';
  private lastEntryAttempt = new Map<string, number>(); // symbol cooldown
  private evalTimer: NodeJS.Timeout | null = null;
  private equityTimer: NodeJS.Timeout | null = null;
  private postExitTimer: NodeJS.Timeout | null = null;

  constructor(db: PaperDatabase, feeds: MarketFeedManager) {
    super();
    this.db = db;
    this.feeds = feeds;
    this.learning = new LearningEngine(db);
    this.callouts = new CalloutTracker(db, () => this.risk ?? DEFAULT_RISK_SETTINGS, {
      getMatchedUniverse: () => this.buildMatchedBenchmarkUniverse()
    });
    this.liveCellGateTable = this.loadStage35CellGateTable().table;
    this.rsRotationConfig = loadRsRotationConfig();
    this.vwapReclaimConfig = loadVwapReclaimConfig();
    this.strategyMeta = this.loadOrInitStrategyMeta();
  }

  /**
   * Loads the Stage 3.5 2018–2026 cellGateTable from disk and restricts live execution
   * strictly to scan_squeeze_vol_1d_125 on:
   *   - major:ranging (K>=50, 1.0x)
   *   - mid:ranging (K>=55, 0.75x)
   *   - low_cap:trending (K>=50, 1.0x — Stage F delegated wiring; fails at K>=65)
   * low_cap:ranging, major:trending, and mid:trending remain hard-blocked.
   */
  private loadStage35CellGateTable(): {
    table: CellGateTable;
    runAt: number;
    enabledCells: CellKey[];
    combinedAgg: BacktestMetrics | null;
    combinedIS: BacktestMetrics | null;
    combinedOOS: BacktestMetrics | null;
    reason: string;
  } {
    const file = path.resolve(process.cwd(), 'data/stage35_2018_2026_results.json');
    if (!fs.existsSync(file)) {
      return {
        table: {},
        runAt: Date.now(),
        enabledCells: [],
        combinedAgg: null,
        combinedIS: null,
        combinedOOS: null,
        reason: 'Missing data/stage35_2018_2026_results.json — live cell gate blocked.'
      };
    }
    try {
      const json = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        runAt?: string;
        cellGateTable?: CellGateTable;
        strategyReports?: Record<
          string,
          {
            cells?: Record<
              string,
              { passed?: boolean; agg: BacktestMetrics; is: BacktestMetrics; oos: BacktestMetrics; foldsPassed?: number }
            >;
          }
        >;
      };
      const sourceEntries = json.cellGateTable?.[LIVE_STAGE35_STRATEGY_ID];
      const restricted: Partial<Record<CellKey, NonNullable<NonNullable<CellGateTable[StrategyId]>[CellKey]>>> = {};
      const enabledCells: CellKey[] = [];
      for (const ck of LIVE_STAGE35_ALLOWED_CELLS) {
        const e = sourceEntries?.[ck];
        const ov = LIVE_STAGE35_CELL_OVERRIDES[ck];
        if (ov && e) {
          restricted[ck] = {
            ...e,
            passed: true,
            krutonsThreshold: ov.krutonsThreshold,
            sizeMultiplier: ov.sizeMultiplier
          };
          enabledCells.push(ck);
        } else if (e && e.passed === true) {
          restricted[ck] = { ...e };
          enabledCells.push(ck);
        }
      }
      const repCells = json.strategyReports?.[LIVE_STAGE35_STRATEGY_ID]?.cells;
      const cellObjs = enabledCells.map((ck) => repCells?.[ck]).filter(Boolean) as Array<{
        agg: BacktestMetrics;
        is: BacktestMetrics;
        oos: BacktestMetrics;
        foldsPassed?: number;
      }>;
      const combine = (pick: (x: { agg: BacktestMetrics; is: BacktestMetrics; oos: BacktestMetrics }) => BacktestMetrics): BacktestMetrics | null => {
        if (cellObjs.length === 0) return null;
        const ms = cellObjs.map(pick);
        const trades = ms.reduce((s, m) => s + m.trades, 0);
        const wins = ms.reduce((s, m) => s + m.wins, 0);
        const losses = ms.reduce((s, m) => s + m.losses, 0);
        const totalReturnUsd = round(ms.reduce((s, m) => s + m.totalReturnUsd, 0), 2);
        const expectancyPct = trades > 0 ? round(ms.reduce((s, m) => s + m.expectancyPct * m.trades, 0) / trades, 3) : 0;
        const feesPaidUsd = round(ms.reduce((s, m) => s + m.feesPaidUsd, 0), 2);
        const slippagePaidUsd = round(ms.reduce((s, m) => s + m.slippagePaidUsd, 0), 2);
        const maxDrawdownPct = round(Math.max(...ms.map((m) => m.maxDrawdownPct)), 2);
        const avgHoldingHours = trades > 0 ? round(ms.reduce((s, m) => s + m.avgHoldingHours * m.trades, 0) / trades, 1) : 0;
        return {
          trades,
          wins,
          losses,
          winRate: trades > 0 ? round(wins / trades, 4) : 0,
          totalReturnPct: round((totalReturnUsd / 10_000) * 100, 2),
          totalReturnUsd,
          expectancyUsd: trades > 0 ? round(totalReturnUsd / trades, 2) : 0,
          expectancyPct,
          profitFactor: trades > 0 ? round(ms.reduce((s, m) => s + m.profitFactor * m.trades, 0) / trades, 2) : 0,
          maxDrawdownPct,
          sharpe: 0,
          avgHoldingHours,
          feesPaidUsd,
          slippagePaidUsd
        };
      };
      const combinedAgg = combine((x) => x.agg);
      const combinedIS = combine((x) => x.is);
      const combinedOOS = combine((x) => x.oos);
      const parts = enabledCells.map((ck) => {
        const c = repCells?.[ck];
        const params =
          ck === 'major:ranging'
            ? 'K≥50, 1.0x'
            : ck === 'mid:ranging'
              ? 'K≥55, 0.75x'
              : 'K≥50, 1.0x [Stage F]';
        return c ? `${ck} (${params}: ${c.agg.trades}t, +${c.agg.expectancyPct.toFixed(3)}%, PF ${c.agg.profitFactor.toFixed(2)}, WF ${c.foldsPassed ?? 0}/3)` : `${ck} (${params})`;
      });
      return {
        table: enabledCells.length > 0 ? { [LIVE_STAGE35_STRATEGY_ID]: restricted } : {},
        runAt: json.runAt ? Date.parse(json.runAt) : Date.now(),
        enabledCells,
        combinedAgg,
        combinedIS,
        combinedOOS,
        reason: `Stage 3.5 + Stage F cell-gated live (${parts.join(' | ')}) — low_cap:ranging, major:trending, mid:trending BLOCKED.`
      };
    } catch (err) {
      console.warn('[engine] Could not load stage35_2018_2026_results.json:', (err as Error).message);
      return {
        table: {},
        runAt: Date.now(),
        enabledCells: [],
        combinedAgg: null,
        combinedIS: null,
        combinedOOS: null,
        reason: 'Failed to parse data/stage35_2018_2026_results.json — live cell gate blocked.'
      };
    }
  }

  private loadValidatedDailyBacktests(): Map<StrategyId, StrategyBacktestReport> {
    const out = new Map<StrategyId, StrategyBacktestReport>();
    const files = [
      path.resolve(process.cwd(), 'data/new_strategies_results.json'),
      path.resolve(process.cwd(), 'data/round2_results.json'),
      path.resolve(process.cwd(), 'data/round3_results.json')
    ];
    for (const file of files) {
      if (!fs.existsSync(file)) continue;
      try {
        const json = JSON.parse(fs.readFileSync(file, 'utf8')) as {
          runAt?: string;
          reports?: Array<{
            id: string;
            label: string;
            finalEnabled: boolean;
            primaryAgg: BacktestMetrics;
            primaryIS: BacktestMetrics;
            primaryOOS: BacktestMetrics;
            holdoutAgg: BacktestMetrics;
            verdict?: string;
            reason?: string;
          }>;
        };
        const runAt = json.runAt ? Date.parse(json.runAt) : Date.now();
        for (const r of json.reports ?? []) {
          if (!DAILY_SQUEEZE_STRATEGIES.includes(r.id as StrategyId) || !r.finalEnabled) continue;
          const sid = r.id as StrategyId;
          out.set(sid, {
            strategy: sid,
            strategyName: STRATEGY_META[sid].name,
            runAt,
            feeRate: 0.1,
            slippageBps: 10,
            timeframe: '1h',
            daysRequested: 730,
            aggregate: r.primaryAgg,
            inSample: r.primaryIS,
            outOfSample: r.primaryOOS,
            perCoin: [],
            enabledRecommendation: true,
            reason:
              r.verdict ??
              r.reason ??
              `Validated in BACKTEST.md: primary +${r.primaryAgg.expectancyPct.toFixed(2)}%, holdout +${r.holdoutAgg.expectancyPct.toFixed(2)}%.`,
            equityCurve: []
          });
        }
      } catch (err) {
        console.warn('[engine] Could not load validated backtest file:', file, (err as Error).message);
      }
    }
    return out;
  }

  private loadK80RevalResults(): {
    runAt: number;
    byId: Map<
      StrategyId,
      {
        passAll: boolean;
        passReason: string;
        pAgg: BacktestMetrics;
        pIS: BacktestMetrics;
        pOOS: BacktestMetrics;
      }
    >;
  } | null {
    const file = path.resolve(process.cwd(), 'data/k80_reval_results.json');
    if (!fs.existsSync(file)) return null;
    try {
      const json = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        runAt?: string;
        reports?: Array<{
          id: string;
          k80: {
            passAll: boolean;
            passReason: string;
            pAgg: BacktestMetrics;
            pIS: BacktestMetrics;
            pOOS: BacktestMetrics;
          };
        }>;
      };
      const byId = new Map<
        StrategyId,
        { passAll: boolean; passReason: string; pAgg: BacktestMetrics; pIS: BacktestMetrics; pOOS: BacktestMetrics }
      >();
      for (const r of json.reports ?? []) {
        if (DAILY_SQUEEZE_STRATEGIES.includes(r.id as StrategyId) && r.k80) {
          byId.set(r.id as StrategyId, r.k80);
        }
      }
      return { runAt: json.runAt ? Date.parse(json.runAt) : Date.now(), byId };
    } catch (err) {
      console.warn('[engine] Could not load k80_reval_results.json:', (err as Error).message);
      return null;
    }
  }

  private loadK50RevalResults(): {
    runAt: number;
    byId: Map<
      StrategyId,
      {
        passAll: boolean;
        passReason: string;
        pAgg: BacktestMetrics;
        pIS: BacktestMetrics;
        pOOS: BacktestMetrics;
      }
    >;
  } | null {
    const file = path.resolve(process.cwd(), 'data/k50_reval_results.json');
    if (!fs.existsSync(file)) return null;
    try {
      const json = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        runAt?: string;
        reports?: Array<{
          id: string;
          passAll: boolean;
          passReason: string;
          pAgg: BacktestMetrics;
          pIS: BacktestMetrics;
          pOOS: BacktestMetrics;
        }>;
      };
      const byId = new Map<
        StrategyId,
        { passAll: boolean; passReason: string; pAgg: BacktestMetrics; pIS: BacktestMetrics; pOOS: BacktestMetrics }
      >();
      for (const r of json.reports ?? []) {
        if (DAILY_SQUEEZE_STRATEGIES.includes(r.id as StrategyId)) {
          byId.set(r.id as StrategyId, {
            passAll: r.passAll,
            passReason: r.passReason,
            pAgg: r.pAgg,
            pIS: r.pIS,
            pOOS: r.pOOS
          });
        }
      }
      return { runAt: json.runAt ? Date.parse(json.runAt) : Date.now(), byId };
    } catch (err) {
      console.warn('[engine] Could not load k50_reval_results.json:', (err as Error).message);
      return null;
    }
  }

  private loadOrInitStrategyMeta(): Record<StrategyId, PersistedStrategyMeta> {
    const saved = this.db.getStrategyStates();
    const risk = this.db.getRiskSettings();
    const validated = this.loadValidatedDailyBacktests();
    const k50Reval = this.loadK50RevalResults();
    const s35 = this.loadStage35CellGateTable();
    const rsCfg = loadRsRotationConfig();
    const vwapCfg = loadVwapReclaimConfig();
    const globalThreshold = 50;
    const minLiveThreshold = Math.max(globalThreshold, Math.min(risk.defaultKrutonsThreshold, globalThreshold));
    const out = {} as Record<StrategyId, PersistedStrategyMeta>;
    for (const sid of STRATEGY_IDS) {
      const isDaily = isDailySqueezeStrategy(sid);
      const vbt = validated.get(sid);
      const k50 = k50Reval?.byId.get(sid);
      if (sid === LIVE_STAGE35_STRATEGY_ID && s35.enabledCells.length > 0) {
        out[sid] = {
          id: sid,
          userEnabled: saved[sid]?.userEnabled ?? true,
          backtestPassed: true,
          backtestExpectancyPct: s35.combinedAgg?.expectancyPct ?? 0,
          backtestOosExpectancyPct: s35.combinedOOS?.expectancyPct ?? 0,
          autoPaused: false,
          autoPauseReason: null,
          krutonsThreshold: minLiveThreshold,
          sizeMultiplier: saved[sid]?.sizeMultiplier ?? 1.0,
          avoidedRegimes: saved[sid]?.avoidedRegimes ?? [],
          lastBacktestAt: s35.runAt
        };
      } else if (isRsRotationStrategy(sid) || ARCHIVED_STRATEGIES.has(sid)) {
        // ARCHIVED per Stage C/H verdict: never live, moved into isolated shadow ledger ($25 min, 1x).
        out[sid] = {
          id: sid,
          userEnabled: false,
          backtestPassed: false,
          backtestExpectancyPct: rsCfg.agg?.expectancyPct ?? 0,
          backtestOosExpectancyPct: rsCfg.oos?.expectancyPct ?? 0,
          autoPaused: true,
          autoPauseReason: RS_ARCHIVED_REASON,
          krutonsThreshold: minLiveThreshold,
          sizeMultiplier: saved[sid]?.sizeMultiplier ?? 1.0,
          avoidedRegimes: saved[sid]?.avoidedRegimes ?? [],
          lastBacktestAt: rsCfg.runAt
        };
      } else if (isVwapReclaimStrategy(sid)) {
        out[sid] = {
          id: sid,
          userEnabled: saved[sid]?.userEnabled ?? true,
          backtestPassed: vwapCfg.overallPassed,
          backtestExpectancyPct: vwapCfg.combinedAgg?.expectancyPct ?? 0,
          backtestOosExpectancyPct: vwapCfg.combinedOOS?.expectancyPct ?? 0,
          autoPaused: !vwapCfg.overallPassed,
          autoPauseReason: vwapCfg.overallPassed ? null : vwapCfg.reason,
          krutonsThreshold: minLiveThreshold,
          sizeMultiplier: saved[sid]?.sizeMultiplier ?? 1.0,
          avoidedRegimes: saved[sid]?.avoidedRegimes ?? [],
          lastBacktestAt: vwapCfg.runAt
        };
      } else if (isDaily && k50) {
        out[sid] = {
          id: sid,
          userEnabled: saved[sid]?.userEnabled ?? true,
          backtestPassed: k50.passAll,
          backtestExpectancyPct: k50.pAgg.expectancyPct,
          backtestOosExpectancyPct: k50.pOOS.expectancyPct,
          autoPaused: !k50.passAll,
          autoPauseReason: k50.passAll
            ? null
            : `Auto-paused at Krutons ≥ 50: failed honest re-validation (${k50.passReason}).`,
          krutonsThreshold: minLiveThreshold,
          sizeMultiplier: saved[sid]?.sizeMultiplier ?? 1.0,
          avoidedRegimes: saved[sid]?.avoidedRegimes ?? [],
          lastBacktestAt: k50Reval!.runAt
        };
      } else if (saved[sid]) {
        out[sid] = {
          ...saved[sid],
          krutonsThreshold: minLiveThreshold
        };
        if (isDaily && vbt) {
          out[sid].backtestPassed = true;
          out[sid].backtestExpectancyPct = vbt.aggregate.expectancyPct;
          out[sid].backtestOosExpectancyPct = vbt.outOfSample.expectancyPct;
          out[sid].lastBacktestAt = vbt.runAt;
        }
      } else {
        out[sid] = {
          id: sid,
          userEnabled: true,
          backtestPassed: false, // Must prove positive expectancy first!
          backtestExpectancyPct: 0,
          backtestOosExpectancyPct: 0,
          autoPaused: false,
          autoPauseReason: null,
          krutonsThreshold: minLiveThreshold,
          sizeMultiplier: 1.0,
          avoidedRegimes: [],
          lastBacktestAt: null
        };
      }
    }
    return out;
  }

  async init(): Promise<void> {
    if (this.paperOnly !== true) {
      throw new Error('SAFETY VIOLATION: Engine is hard-coded PAPER_ONLY.');
    }

    const savedRisk = this.db.getRiskSettings();
    savedRisk.defaultKrutonsThreshold = 50;
    this.risk = this.enforceHardRiskLimits(savedRisk);
    this.db.saveRiskSettings(this.risk);
    this.feeds.setCustomWatchlist(this.risk.customWatchlist);
    this.callouts.init();

    const flags = this.db.getEngineFlags();
    this.paused = flags.paused;
    this.pauseReason = flags.pauseReason;
    this.killSwitchTriggered = flags.killSwitchTriggered;

    // Load or initialize $10,000 simulated wallet
    const savedWallet = this.db.getWallet();
    if (savedWallet) {
      this.wallet = { ...savedWallet, paperOnly: true };
    } else {
      this.wallet = this.createFreshWallet(this.risk.startingBalance);
      this.db.saveWallet(this.wallet);
      this.db.recordEquityPoint(Math.floor(Date.now() / 1000), this.wallet.equity);
    }

    // Restore open positions
    for (const pos of this.db.loadPositions()) {
      this.positions.set(pos.id, pos);
    }

    // Restore open shadow positions (isolated ledger — never mixed into main wallet/positions)
    for (const spos of this.db.loadShadowPositions()) {
      this.shadowPositions.set(spos.id, { ...spos, isShadow: true });
    }

    // Restore persisted backtests for registered strategies only (keep JSON files & historical trades untouched)
    for (const bt of this.db.loadBacktests()) {
      if (STRATEGY_IDS.includes(bt.strategy)) {
        this.backtests.set(bt.strategy, bt);
      }
    }
    const validatedDaily = this.loadValidatedDailyBacktests();
    for (const [sid, rep] of validatedDaily.entries()) {
      this.backtests.set(sid, rep);
      this.db.saveBacktest(rep);
    }
    const s35 = this.loadStage35CellGateTable();
    this.liveCellGateTable = s35.table;
    if (s35.enabledCells.length > 0 && s35.combinedAgg && s35.combinedIS && s35.combinedOOS) {
      const s35Rep: StrategyBacktestReport = {
        strategy: LIVE_STAGE35_STRATEGY_ID,
        strategyName: STRATEGY_META[LIVE_STAGE35_STRATEGY_ID].name,
        runAt: s35.runAt,
        feeRate: 0.001,
        slippageBps: 10,
        timeframe: '1h',
        daysRequested: 3279,
        aggregate: s35.combinedAgg,
        inSample: s35.combinedIS,
        outOfSample: s35.combinedOOS,
        perCoin: [],
        enabledRecommendation: true,
        reason: s35.reason,
        equityCurve: []
      };
      this.backtests.set(LIVE_STAGE35_STRATEGY_ID, s35Rep);
      this.db.saveBacktest(s35Rep);
    }
    this.rsRotationConfig = loadRsRotationConfig();
    if (this.rsRotationConfig.agg && this.rsRotationConfig.is && this.rsRotationConfig.oos) {
      const rsRep: StrategyBacktestReport = {
        strategy: RS_ROTATION_STRATEGY_ID,
        strategyName: STRATEGY_META[RS_ROTATION_STRATEGY_ID].name,
        runAt: this.rsRotationConfig.runAt,
        feeRate: 0.001,
        slippageBps: 10,
        timeframe: '1h',
        daysRequested: 3279,
        aggregate: this.rsRotationConfig.agg,
        inSample: this.rsRotationConfig.is,
        outOfSample: this.rsRotationConfig.oos,
        perCoin: [],
        enabledRecommendation: this.rsRotationConfig.overallPassed,
        reason: this.rsRotationConfig.reason,
        equityCurve: []
      };
      this.backtests.set(RS_ROTATION_STRATEGY_ID, rsRep);
      this.db.saveBacktest(rsRep);
    }
    this.vwapReclaimConfig = loadVwapReclaimConfig();
    if (this.vwapReclaimConfig.combinedAgg && this.vwapReclaimConfig.combinedIS && this.vwapReclaimConfig.combinedOOS) {
      const vwapRep: StrategyBacktestReport = {
        strategy: VWAP_RECLAIM_STRATEGY_ID,
        strategyName: STRATEGY_META[VWAP_RECLAIM_STRATEGY_ID].name,
        runAt: this.vwapReclaimConfig.runAt,
        feeRate: 0.001,
        slippageBps: 10,
        timeframe: '1h',
        daysRequested: 3279,
        aggregate: this.vwapReclaimConfig.combinedAgg,
        inSample: this.vwapReclaimConfig.combinedIS,
        outOfSample: this.vwapReclaimConfig.combinedOOS,
        perCoin: [],
        enabledRecommendation: this.vwapReclaimConfig.overallPassed,
        reason: this.vwapReclaimConfig.reason,
        equityCurve: []
      };
      this.backtests.set(VWAP_RECLAIM_STRATEGY_ID, vwapRep);
      this.db.saveBacktest(vwapRep);
    }
    // Restore last weekly rebalance time from open/closed rs_r9_fix6_top2 records
    const rsOpenTimes = Array.from(this.positions.values())
      .filter((p) => isRsRotationStrategy(p.strategy))
      .map((p) => p.entryTime);
    const rsClosedTimes = this.db
      .loadAllTradesAsc()
      .filter((t) => isRsRotationStrategy(t.strategy))
      .map((t) => t.exitTime);
    this.lastRsRebalanceAt = Math.max(0, ...rsOpenTimes, ...rsClosedTimes);
    this.db.saveStrategyStates(this.strategyMeta);

    // Wire live market events
    this.feeds.on('tick', (tick: TickerTick) => this.onTick(tick));
    this.feeds.on('kline', (kt: KlineTick) => this.onKline(kt));

    await this.feeds.start();
    const seededSnaps = this.executionGuard.seedFromCollectorFile();
    this.whale.start(() => this.feeds.getWatchlist().map((w) => ({ symbol: w.symbol, source: w.source })));
    this.venueLiquidity.start(() => this.feeds.getWatchlist().map((w) => ({ symbol: w.symbol, source: w.source })));
    this.executionGuard.start(() => this.feeds.getWatchlist().map((w) => ({ symbol: w.symbol, source: w.source })));
    console.log(
      `[exec-guard] Stage I LOG-ONLY guard initialized (VWAP first) | seeded ${seededSnaps} real collector snapshots | never blocks live entries or exits`
    );
    this.refreshScanner();

    // Run strategy evaluation + risk guard loop every 2.5 seconds
    this.evalTimer = setInterval(() => this.runEvaluationLoop(), 2500);
    // Record equity curve snapshot every 30 seconds
    this.equityTimer = setInterval(() => this.recordEquitySnapshot(), 30_000);
    // Update post-exit follow-ups, expire stale Stage G callouts, and resolve matured Stage O +24h callouts
    this.postExitTimer = setInterval(() => {
      this.learning.updatePostExitFollowUps((sym, src) => this.feeds.getTicker(sym, src)?.price ?? null);
      const nowMs = Date.now();
      const getPx = (sym: string, src: ExchangeSource) => this.feeds.getTicker(sym, src)?.price ?? null;
      this.callouts.resolveExpired(nowMs, getPx);
      this.callouts.resolveMatured24h(nowMs, getPx);
    }, 60_000);

    // Run initial backtest in background only if legacy 1h reports don't exist yet
    if (LEGACY_1H_STRATEGIES.some((sid) => !this.backtests.has(sid))) {
      setTimeout(() => {
        void this.runAllBacktests(60);
      }, 2500);
    }

    const enabledIds = STRATEGY_IDS.filter((sid) => this.isStrategyActive(this.strategyMeta[sid]));
    const pausedDaily = DAILY_SQUEEZE_STRATEGIES.filter((sid) => !this.isStrategyActive(this.strategyMeta[sid]));
    console.log(
      `[engine] Started PAPER-ONLY engine | Virtual wallet $${this.wallet.equity.toFixed(2)} | ${this.positions.size} open positions | ${this.feeds.getWatchlist().length} pairs`
    );
    console.log(
      `[engine] Live auto-entry Krutons threshold: >= ${this.risk.defaultKrutonsThreshold} | daily-squeeze thresholds: ${DAILY_SQUEEZE_STRATEGIES.map((sid) => `${sid}=${this.strategyMeta[sid].krutonsThreshold}`).join(', ')}`
    );
    console.log(
      `[engine] ENABLED live strategies (${enabledIds.length} of ${STRATEGY_IDS.length}): ${enabledIds.join(', ') || 'NONE'}`
    );
    if (pausedDaily.length > 0) {
      console.log(
        `[engine] PAUSED daily-squeeze strategies at K>=50 (${pausedDaily.length}): ${pausedDaily.join(', ')}`
      );
    }
    const shadowIds = STRATEGY_IDS.filter((sid) => !this.isStrategyActive(this.strategyMeta[sid]));
    console.log(
      `[engine] Stage 3.5 + Stage F cell gate ACTIVE: ${LIVE_STAGE35_STRATEGY_ID} -> ${s35.enabledCells.join(', ') || 'NONE'} (major:ranging K>=50 1.0x | mid:ranging K>=55 0.75x | low_cap:trending K>=50 1.0x | low_cap:ranging, major:trending, mid:trending BLOCKED)`
    );
    console.log(
      `[engine] RS rotation ARCHIVED: ${RS_ROTATION_STRATEGY_ID} -> NEVER live, isolated shadow ledger at $${this.shadowMinNotionalUsd} min (1x) | code, backtests, and journal intact`
    );
    console.log(
      `[engine] Stage D VWAP reclaim ${this.vwapReclaimConfig.overallPassed ? 'ACTIVE' : 'BLOCKED'}: ${VWAP_RECLAIM_STRATEGY_ID} -> enabled cells [${this.vwapReclaimConfig.enabledCells.join(', ') || 'NONE'}] | blocked [${this.vwapReclaimConfig.blockedCells.join(', ')}] | global K>=${VWAP_RECLAIM_SPEC.globalKrutonsThreshold}, 3.0x ATR trail, BTC>EMA50`
    );
    console.log(
      `[engine] Shadow learning mode: ON | ${shadowIds.length} paused/archived strategies at $${this.shadowMinNotionalUsd} min (1x) | ${this.shadowPositions.size} open shadow pos | main wallet untouched`
    );
  }

  private createFreshWallet(balance: number): WalletState {
    return {
      paperOnly: true,
      startingBalance: balance,
      cash: balance,
      equity: balance,
      peakEquity: balance,
      drawdownPct: 0,
      dayStartEquity: balance,
      dayKey: todayKey(),
      dailyPnlUsd: 0,
      dailyPnlPct: 0,
      realizedPnlUsd: 0,
      unrealizedPnlUsd: 0,
      totalFeesUsd: 0,
      totalSlippageUsd: 0,
      usedMarginUsd: 0
    };
  }

  private enforceHardRiskLimits(input: RiskSettings): RiskSettings {
    return {
      ...DEFAULT_RISK_SETTINGS,
      ...input,
      startingBalance: clamp(input.startingBalance || 10000, 100, 10_000_000),
      maxRiskPerTradePct: clamp(input.maxRiskPerTradePct, 0.1, HARD_RISK_LIMITS.maxRiskPerTradePct),
      maxConcurrentPositions: Math.floor(
        clamp(input.maxConcurrentPositions, 1, HARD_RISK_LIMITS.maxConcurrentPositions)
      ),
      maxAllocationPerCoinPct: clamp(
        input.maxAllocationPerCoinPct,
        1,
        HARD_RISK_LIMITS.maxAllocationPerCoinPct
      ),
      maxDailyLossPct: clamp(input.maxDailyLossPct, 0.5, HARD_RISK_LIMITS.maxDailyLossPct),
      maxDrawdownKillPct: clamp(input.maxDrawdownKillPct, 2, HARD_RISK_LIMITS.maxDrawdownKillPct),
      feeRatePct: clamp(input.feeRatePct, 0, 1),
      slippageBps: clamp(input.slippageBps, 0, 100),
      defaultKrutonsThreshold: clamp(input.defaultKrutonsThreshold, 40, 95),
      maxHoldHours: clamp(input.maxHoldHours, 1, 168),
      customWatchlist: Array.isArray(input.customWatchlist)
        ? input.customWatchlist.map((s) => String(s).trim().toUpperCase()).filter(Boolean)
        : []
    };
  }

  private onTick(tick: TickerTick): void {
    // Stage G passive callout outcome tracking (never touches wallet or live positions)
    this.callouts.onPriceTick(tick.symbol, tick.source, tick.price, Date.now());

    // Update open positions on every live tick!
    let updatedPos = false;
    for (const pos of Array.from(this.positions.values())) {
      if (pos.symbol === tick.symbol && pos.source === tick.source) {
        pos.currentPrice = tick.price;
        if (tick.price > pos.highestPrice) pos.highestPrice = tick.price;
        pos.unrealizedPnl = round((tick.price - pos.entryPrice) * pos.qty - pos.entryFee, 2);
        pos.unrealizedPnlPct = round(
          pos.notional > 0 ? (pos.unrealizedPnl / pos.notional) * 100 : 0,
          2
        );
        updatedPos = true;

        // Instant stop / target / 2.5x ATR trailing-stop check on every tick
        if (isRsRotationStrategy(pos.strategy)) {
          // Round 9 rs_r9_fix6_top2 uses weekly rotation + BTC>SMA200 exit (no intra-week hard stop)
          continue;
        }
        if (isVwapReclaimStrategy(pos.strategy)) {
          const htf = this.feeds.getHtfCandles(pos.symbol, pos.source);
          const vwapCheck = checkVwapReclaimExit({
            livePrice: tick.price,
            stopPrice: pos.stopPrice,
            highestPrice: pos.highestPrice,
            d1Candles: htf.d1
          });
          if (vwapCheck.nextStopPrice > pos.stopPrice) {
            pos.stopPrice = vwapCheck.nextStopPrice;
            this.db.upsertPosition(pos);
          }
          if (vwapCheck.shouldExit && vwapCheck.reason) {
            this.closePosition(pos.id, tick.price, vwapCheck.reason);
          }
          continue;
        }
        if (isDailySqueezeStrategy(pos.strategy)) {
          const htf = this.feeds.getHtfCandles(pos.symbol, pos.source);
          const spec = DAILY_SQUEEZE_SPECS[pos.strategy];
          const dsCheck = checkDailySqueezeExit({
            livePrice: tick.price,
            stopPrice: pos.stopPrice,
            highestPrice: pos.highestPrice,
            d1Candles: htf.d1,
            trailAtrMult: spec.trailAtrMult
          });
          if (dsCheck.nextStopPrice > pos.stopPrice) {
            pos.stopPrice = dsCheck.nextStopPrice;
            this.db.upsertPosition(pos);
          }
          if (dsCheck.shouldExit && dsCheck.reason) {
            this.closePosition(pos.id, tick.price, dsCheck.reason);
          } else if ((Date.now() - pos.entryTime) / 3_600_000 >= 720) {
            this.closePosition(pos.id, tick.price, 'time_stop');
          }
        } else {
          const candles = this.feeds.getCandles(pos.symbol, '1h', pos.source);
          const ind = computeIndicators(candles, {
            quoteVolume24h: tick.quoteVolume24h,
            priceChange24h: tick.priceChange24h,
            spreadBps: tick.spreadBps
          });
          const check = checkStrategyExit({
            strategy: pos.strategy,
            price: tick.price,
            entryPrice: pos.entryPrice,
            stopPrice: pos.stopPrice,
            targetPrice: pos.targetPrice,
            highestPrice: pos.highestPrice,
            holdingHours: (Date.now() - pos.entryTime) / 3_600_000,
            maxHoldHours: this.risk.maxHoldHours,
            indicators: ind
          });
          if (check.shouldExit && check.reason) {
            this.closePosition(pos.id, tick.price, check.reason);
          }
        }
      }
    }

    if (updatedPos) {
      this.recomputeWallet();
    }

    // Update isolated shadow positions on every live tick (never touches main wallet/positions)
    for (const spos of Array.from(this.shadowPositions.values())) {
      if (spos.symbol === tick.symbol && spos.source === tick.source) {
        spos.currentPrice = tick.price;
        if (tick.price > spos.highestPrice) spos.highestPrice = tick.price;
        spos.unrealizedPnl = round((tick.price - spos.entryPrice) * spos.qty - spos.entryFee, 2);
        spos.unrealizedPnlPct = round(
          spos.notional > 0 ? (spos.unrealizedPnl / spos.notional) * 100 : 0,
          2
        );

        if (isRsRotationStrategy(spos.strategy)) {
          // Archived RS shadow positions rotate/exit solely inside evaluateRsShadowRebalance()
          continue;
        }
        if (isDailySqueezeStrategy(spos.strategy)) {
          const htf = this.feeds.getHtfCandles(spos.symbol, spos.source);
          const spec = DAILY_SQUEEZE_SPECS[spos.strategy];
          const dsCheck = checkDailySqueezeExit({
            livePrice: tick.price,
            stopPrice: spos.stopPrice,
            highestPrice: spos.highestPrice,
            d1Candles: htf.d1,
            trailAtrMult: spec.trailAtrMult
          });
          if (dsCheck.nextStopPrice > spos.stopPrice) {
            spos.stopPrice = dsCheck.nextStopPrice;
            this.db.upsertShadowPosition(spos);
          }
          if (dsCheck.shouldExit && dsCheck.reason) {
            this.closeShadowPosition(spos.id, tick.price, dsCheck.reason);
          } else if ((Date.now() - spos.entryTime) / 3_600_000 >= 720) {
            this.closeShadowPosition(spos.id, tick.price, 'time_stop');
          }
        } else {
          const candles = this.feeds.getCandles(spos.symbol, '1h', spos.source);
          const ind = computeIndicators(candles, {
            quoteVolume24h: tick.quoteVolume24h,
            priceChange24h: tick.priceChange24h,
            spreadBps: tick.spreadBps
          });
          const check = checkStrategyExit({
            strategy: spos.strategy,
            price: tick.price,
            entryPrice: spos.entryPrice,
            stopPrice: spos.stopPrice,
            targetPrice: spos.targetPrice,
            highestPrice: spos.highestPrice,
            holdingHours: (Date.now() - spos.entryTime) / 3_600_000,
            maxHoldHours: this.risk.maxHoldHours,
            indicators: ind
          });
          if (check.shouldExit && check.reason) {
            this.closeShadowPosition(spos.id, tick.price, check.reason);
          }
        }
      }
    }

    this.emit('tick', tick);
  }

  private onKline(kt: KlineTick): void {
    this.emit('kline', kt);
  }

  private recomputeWallet(): void {
    const dk = todayKey();
    if (this.wallet.dayKey !== dk) {
      this.wallet.dayKey = dk;
      this.wallet.dayStartEquity = this.wallet.equity;
      // If paused solely for daily loss, auto-clear on new UTC day
      if (this.paused && this.pauseReason?.includes('Daily paper loss limit') && !this.killSwitchTriggered) {
        this.paused = false;
        this.pauseReason = null;
        this.saveFlags();
      }
    }

    let unrealized = 0;
    let usedMargin = 0;
    for (const p of this.positions.values()) {
      unrealized += (p.currentPrice - p.entryPrice) * p.qty;
      usedMargin += p.notional;
    }

    this.wallet.unrealizedPnlUsd = round(unrealized, 2);
    this.wallet.usedMarginUsd = round(usedMargin, 2);
    this.wallet.equity = round(this.wallet.cash + usedMargin + unrealized, 2);

    if (this.wallet.equity > this.wallet.peakEquity) {
      this.wallet.peakEquity = this.wallet.equity;
    }
    this.wallet.drawdownPct =
      this.wallet.peakEquity > 0
        ? round(((this.wallet.peakEquity - this.wallet.equity) / this.wallet.peakEquity) * 100, 2)
        : 0;
    this.wallet.dailyPnlUsd = round(this.wallet.equity - this.wallet.dayStartEquity, 2);
    this.wallet.dailyPnlPct =
      this.wallet.dayStartEquity > 0
        ? round((this.wallet.dailyPnlUsd / this.wallet.dayStartEquity) * 100, 2)
        : 0;

    this.db.saveWallet(this.wallet);

    // Hard risk limits check: max drawdown kill-switch & daily loss pause
    if (!this.killSwitchTriggered && this.wallet.drawdownPct >= this.risk.maxDrawdownKillPct) {
      this.triggerKillSwitch(
        `Max drawdown kill-switch triggered at ${this.wallet.drawdownPct.toFixed(2)}% (limit ${this.risk.maxDrawdownKillPct}%).`
      );
    } else if (!this.paused && this.wallet.dailyPnlPct <= -this.risk.maxDailyLossPct) {
      this.paused = true;
      this.pauseReason = `Daily paper loss limit hit (${this.wallet.dailyPnlPct.toFixed(2)}%, limit -${this.risk.maxDailyLossPct}%). Engine paused for the day.`;
      this.saveFlags();
    }
  }

  private recordEquitySnapshot(): void {
    this.recomputeWallet();
    this.db.recordEquityPoint(Math.floor(Date.now() / 1000), this.wallet.equity);
  }

  private runEvaluationLoop(): void {
    this.lastLoopAt = Date.now();
    this.recomputeWallet();
    this.refreshScanner();

    if (this.paused || this.killSwitchTriggered || this.backtestInProgress) {
      this.emit('snapshot');
      return;
    }

    // Evaluate paused strategies in isolated shadow ledger (independent of main slot cap)
    this.evaluateShadowCandidates();

    // Evaluate Round 9 weekly RS rotation (rs_r9_fix6_top2) independently
    this.evaluateRsRotationRebalance();

    if (this.positions.size >= this.risk.maxConcurrentPositions) {
      this.emit('snapshot');
      return;
    }

    const weights = this.learning.getWeights();
    type LiveBatchCandidate = PlannerCandidate & {
      source: ExchangeSource;
      candidate: NonNullable<ReturnType<typeof evaluateStrategyEntry>>;
      sizeMultiplier: number;
      sigEvent: SignalEvent;
    };
    const batchCandidates: LiveBatchCandidate[] = [];

    for (const entry of this.scannerCache) {
      // Never trade on stale data!
      if (!this.feeds.isFeedFresh(entry.source, 20_000)) continue;

      // Skip if already holding this symbol
      if (Array.from(this.positions.values()).some((p) => p.symbol === entry.symbol)) continue;

      // Per-symbol cooldown (5 minutes after last signal/attempt)
      const lastAttempt = this.lastEntryAttempt.get(entry.symbol) ?? 0;
      if (Date.now() - lastAttempt < 5 * 60_000) continue;

      const candles = this.feeds.getCandles(entry.symbol, '1h', entry.source);
      const tick = this.feeds.getTicker(entry.symbol, entry.source);
      if (!tick || candles.length < 35) continue;

      const ind = computeIndicators(candles, {
        quoteVolume24h: tick.quoteVolume24h,
        priceChange24h: tick.priceChange24h,
        spreadBps: tick.spreadBps
      });
      if (!ind) continue;

      for (const sid of STRATEGY_IDS) {
        if (isRsRotationStrategy(sid)) continue; // handled by weekly evaluateRsRotationRebalance()
        const meta = this.strategyMeta[sid];
        if (!this.isStrategyActive(meta)) continue;

        let candidate: ReturnType<typeof evaluateStrategyEntry> = null;
        let threshold: number;
        let vwapRejectOverride: string | undefined;

        if (isVwapReclaimStrategy(sid)) {
          const htf = this.feeds.getHtfCandles(entry.symbol, entry.source);
          const btcHtf = this.feeds.getHtfCandles('BTCUSDT', 'binance');
          threshold = Math.max(this.risk.defaultKrutonsThreshold, meta.krutonsThreshold);
          const vwapRes = evaluateVwapReclaimEntry({
            d1Candles: htf.d1,
            btcD1Candles: btcHtf.d1,
            livePrice: tick.price,
            quoteVolume24h: tick.quoteVolume24h,
            spreadBps: tick.spreadBps,
            indFallback: ind,
            weights,
            config: this.vwapReclaimConfig,
            globalKrutonsThreshold: threshold
          });
          candidate = vwapRes.candidate;
          vwapRejectOverride = vwapRes.rejectReason;
        } else if (isDailySqueezeStrategy(sid)) {
          const htf = this.feeds.getHtfCandles(entry.symbol, entry.source);
          if (htf.d1.length < 90) continue;
          candidate = evaluateDailySqueezeEntry({
            strategy: sid,
            d1Candles: htf.d1,
            h4Candles: htf.h4,
            livePrice: tick.price,
            indFallback: ind,
            weights
          });
          threshold = Math.max(this.risk.defaultKrutonsThreshold, meta.krutonsThreshold);
        } else {
          const liveParams =
            sid === 'mean_reversion'
              ? { allowMajors: false, rangingOnly: true, profileMode: 'tiered' as const }
              : sid === 'momentum_breakout'
                ? { profileMode: 'tiered' as const, requireStrictTrend: true }
                : { profileMode: 'tiered' as const };
          candidate = evaluateStrategyEntry(sid, ind, candles, weights, {
            symbol: entry.symbol,
            params: liveParams
          });
          threshold = Math.max(this.risk.defaultKrutonsThreshold, meta.krutonsThreshold);
        }
        if (!candidate) continue;

        let accepted = true;
        let rejectReason: string | undefined;
        let cellSizeMultiplier = 1.0;

        if (isVwapReclaimStrategy(sid)) {
          if (vwapRejectOverride) {
            accepted = false;
            rejectReason = vwapRejectOverride;
          }
        } else if (sid === LIVE_STAGE35_STRATEGY_ID) {
          const htf = this.feeds.getHtfCandles(entry.symbol, entry.source);
          if (htf.d1.length < 205) {
            accepted = false;
            rejectReason = `Stage 3.5 cell gate: insufficient daily history (${htf.d1.length}/205 bars) for EMA200/ADX14`;
          } else {
            const atrPct1d = computeAtrPct1d(htf.d1, 14);
            const tier = classifyCoinTier({
              quoteVolume24h: tick.quoteVolume24h,
              spreadBps: tick.spreadBps,
              atrPct1d
            });
            const regReading = classifyStage3Regime(htf.d1);
            const cellDecision = evaluateCellGate({
              strategy: sid,
              tier,
              regime: regReading.regime,
              krutonsScore: candidate.krutons.total,
              globalKrutonsThreshold: threshold,
              cellTable: this.liveCellGateTable
            });
            if (!cellDecision.allowed) {
              accepted = false;
              rejectReason = `Stage 3.5 cell gate: ${cellDecision.detail}`;
            } else {
              cellSizeMultiplier = cellDecision.riskRule.sizeMultiplier;
            }
          }
        } else if (candidate.krutons.total < threshold) {
          accepted = false;
          rejectReason = `Krutons ${candidate.krutons.total} below threshold ${threshold}`;
        }

        if (accepted && meta.avoidedRegimes.includes(candidate.regime)) {
          accepted = false;
          rejectReason = `Regime ${candidate.regime} avoided by learning loop`;
        }

        const estGuardNotional = (() => {
          const rUsd = this.wallet.equity * (this.risk.maxRiskPerTradePct / 100);
          const sDist = Math.max(candidate.price - candidate.stopPrice, candidate.price * 0.008);
          return Math.min((rUsd / sDist) * candidate.price, this.wallet.equity * (this.risk.maxAllocationPerCoinPct / 100), Math.max(100, this.wallet.cash * 0.96));
        })();
        // Stage I LOG-ONLY Execution Quality Guard (NEVER blocks/defers live entries or exits!)
        const guardDecision = this.executionGuard?.evaluate(entry.symbol, 'long', estGuardNotional, true) ?? null;
        if (guardDecision && (isVwapReclaimStrategy(sid) || guardDecision.verdict !== 'clear')) {
          console.log(
            `[exec-guard] LOG-ONLY ${entry.symbol} ${sid} -> ${guardDecision.verdict.toUpperCase()} | ${guardDecision.reason} | crowding:${guardDecision.crowding.status}`
          );
        }

        const sigEvent: SignalEvent = {
          id: crypto.randomUUID(),
          timestamp: Date.now(),
          symbol: entry.symbol,
          source: entry.source,
          strategy: sid,
          side: 'long',
          price: candidate.price,
          stopPrice: candidate.stopPrice,
          targetPrice: candidate.targetPrice,
          regime: candidate.regime,
          krutons: candidate.krutons,
          indicators: candidate.indicators,
          reasoning: candidate.reasoning,
          accepted,
          rejectReason,
          guard: guardDecision
        };

        if (!accepted) {
          this.db.saveSignal(sigEvent);
          this.lastEntryAttempt.set(entry.symbol, Date.now());
          this.recordPassiveCallout(entry.symbol, entry.source, candidate, 'blocked', rejectReason ?? 'Blocked by gate', tick.quoteVolume24h, tick.spreadBps, guardDecision);
          continue;
        }

        const clampedMult = clamp(Math.min(meta.sizeMultiplier, cellSizeMultiplier), 0.25, 1.0);
        const riskUsd = this.wallet.equity * (this.risk.maxRiskPerTradePct / 100) * clampedMult;
        const stopDist = Math.max(candidate.price - candidate.stopPrice, candidate.price * 0.008);
        const maxAlloc = this.wallet.equity * (this.risk.maxAllocationPerCoinPct / 100) * clampedMult;
        const estNotional = Math.min((riskUsd / stopDist) * candidate.price, maxAlloc, this.wallet.cash * 0.96);

        batchCandidates.push({
          symbol: entry.symbol,
          source: entry.source,
          strategy: sid,
          side: 'long',
          backtestExpectancyPct: meta.backtestExpectancyPct,
          krutonsTotal: candidate.krutons.total,
          estimatedNotionalUsd: estNotional,
          evScore: computeEvScore(meta.backtestExpectancyPct, candidate.krutons.total),
          candidate,
          sizeMultiplier: clampedMult,
          sigEvent
        });
      }
    }

    if (batchCandidates.length > 0) {
      const coord = coordinateCandidates({
        candidates: batchCandidates,
        openPositions: Array.from(this.positions.values()).map((p) => ({
          symbol: p.symbol,
          side: p.side,
          notionalUsd: p.notional
        })),
        maxConcurrentPositions: this.risk.maxConcurrentPositions,
        equityUsd: this.wallet.equity,
        getD1Candles: (sym) => this.feeds.getHtfCandles(sym).d1,
        correlationLimit: PLANNER_DEFAULTS.correlationLimit,
        clusterCorrelationThreshold: PLANNER_DEFAULTS.clusterCorrelationThreshold,
        maxClusterExposurePct: PLANNER_DEFAULTS.maxClusterExposurePct
      });

      for (const d of coord.decisions) {
        this.plannerDecisions.unshift(d);
        console.log(`[planner] ${d.action.toUpperCase()} | ${d.detail}`);
      }
      if (this.plannerDecisions.length > 100) {
        this.plannerDecisions = this.plannerDecisions.slice(0, 100);
      }

      const toEnter = this.plannerMode === 'enforce' ? coord.selected : batchCandidates;
      for (const pick of toEnter) {
        if (this.positions.size >= this.risk.maxConcurrentPositions) break;
        this.db.saveSignal(pick.sigEvent);
        this.lastEntryAttempt.set(pick.symbol, Date.now());
        const beforeCount = this.positions.size;
        this.openPaperPosition(pick.symbol, pick.source, pick.candidate, pick.sizeMultiplier);
        if (this.positions.size > beforeCount) {
          const tickInfo = this.feeds.getTicker(pick.symbol, pick.source);
          this.recordPassiveCallout(
            pick.symbol,
            pick.source,
            pick.candidate,
            'fired',
            null,
            tickInfo?.quoteVolume24h ?? pick.candidate.indicators.quoteVolume24h,
            tickInfo?.spreadBps ?? pick.candidate.indicators.spreadBps,
            pick.sigEvent.guard ?? null
          );
        } else {
          // Stage O: never silently drop a skipped entry — record it in both signals and callout ledger
          const skipReason = 'Skipped: notional below $25 minimum or insufficient cash';
          this.db.saveSignal({
            ...pick.sigEvent,
            accepted: false,
            rejectReason: skipReason
          });
          const tickInfo = this.feeds.getTicker(pick.symbol, pick.source);
          this.recordPassiveCallout(
            pick.symbol,
            pick.source,
            pick.candidate,
            'blocked',
            skipReason,
            tickInfo?.quoteVolume24h ?? pick.candidate.indicators.quoteVolume24h,
            tickInfo?.spreadBps ?? pick.candidate.indicators.spreadBps,
            pick.sigEvent.guard ?? null
          );
        }
      }

      // Record blocked signals with exact planner reason
      const selectedKeys = new Set(coord.selected.map((s) => `${s.symbol}:${s.strategy}`));
      for (const c of batchCandidates) {
        const key = `${c.symbol}:${c.strategy}`;
        if (selectedKeys.has(key)) continue;
        const blockDec = coord.decisions.find(
          (d) =>
            d.symbol === c.symbol &&
            (d.action === 'blocked_correlation' ||
              d.action === 'blocked_cluster_cap' ||
              d.action === 'slot_capped' ||
              (d.action === 'picked_over' && d.competingStrategies?.includes(c.strategy)))
        );
        if (this.plannerMode === 'enforce') {
          const plannerReason = blockDec ? `Planner: ${blockDec.detail}` : 'Planner skipped lower-ranked setup';
          this.db.saveSignal({
            ...c.sigEvent,
            accepted: false,
            rejectReason: plannerReason
          });
          this.lastEntryAttempt.set(c.symbol, Date.now());
          const tickInfo = this.feeds.getTicker(c.symbol, c.source);
          this.recordPassiveCallout(
            c.symbol,
            c.source,
            c.candidate,
            'blocked',
            plannerReason,
            tickInfo?.quoteVolume24h ?? c.candidate.indicators.quoteVolume24h,
            tickInfo?.spreadBps ?? c.candidate.indicators.spreadBps,
            c.sigEvent.guard ?? null
          );
        }
      }
    }

    this.emit('snapshot');
  }

  private evaluateRsRotationRebalance(): void {
    const meta = this.strategyMeta[RS_ROTATION_STRATEGY_ID];
    if (!meta || !this.isStrategyActive(meta)) return;

    const now = Date.now();
    const rebalanceIntervalMs = RS_ROTATION_SPEC.rebalanceDays * 86_400_000;
    if (this.lastRsRebalanceAt > 0 && now - this.lastRsRebalanceAt < rebalanceIntervalMs) {
      return;
    }

    const btcHtf = this.feeds.getHtfCandles('BTCUSDT', 'binance');
    const btcTick = this.feeds.getTicker('BTCUSDT', 'binance');
    if (btcHtf.d1.length < RS_ROTATION_SPEC.btcSmaPeriod) return; // wait until HTF bars hydrate

    const candidates = this.scannerCache
      .filter((entry) => this.feeds.isFeedFresh(entry.source, 20_000))
      .map((entry) => {
        const htf = this.feeds.getHtfCandles(entry.symbol, entry.source);
        const tick = this.feeds.getTicker(entry.symbol, entry.source);
        return {
          symbol: entry.symbol,
          source: entry.source,
          d1Candles: htf.d1,
          livePrice: tick?.price ?? entry.price,
          quoteVolume24h: tick?.quoteVolume24h ?? entry.quoteVolume24h,
          spreadBps: tick?.spreadBps ?? entry.spreadBps
        };
      })
      .filter((c) => c.d1Candles.length >= RS_ROTATION_SPEC.lookbackDays + 1);

    // Wait until initial HTF hydration covers a meaningful slice of the universe
    if (candidates.length < 10) return;

    const plan = selectRsTop2Targets({
      btcD1: btcHtf.d1,
      liveBtcPrice: btcTick?.price,
      candidates,
      config: this.rsRotationConfig
    });

    this.lastRsRebalanceAt = now;

    if (!plan.riskOn) {
      console.log(
        `[rs-rotation] RISK-OFF: BTC ${plan.btcPrice.toFixed(2)} <= SMA200 ${plan.btcSma200 ?? 'n/a'} — rotating to cash.`
      );
    } else {
      console.log(
        `[rs-rotation] REBALANCE (BTC ${plan.btcPrice.toFixed(2)} > SMA200 ${plan.btcSma200}): Top-2 [${plan.targets.map((t) => `${t.symbol}(${t.tier}, +${t.ret14dPct}%)`).join(', ') || 'NONE'}] | tier-blocked: ${plan.skippedByTier.slice(0, 5).map((s) => `${s.symbol}(${s.tier})`).join(', ') || 'none'}`
      );
    }

    const targetSyms = new Set(plan.targets.map((t) => t.symbol));
    for (const pos of Array.from(this.positions.values())) {
      if (!isRsRotationStrategy(pos.strategy)) continue;
      if (!targetSyms.has(pos.symbol)) {
        const px = this.feeds.getTicker(pos.symbol, pos.source)?.price ?? pos.currentPrice;
        this.closePosition(pos.id, px, 'time_stop');
      }
    }

    // Stage G passive callouts for tier-blocked RS candidates (no live behavior change)
    for (const skipped of plan.skippedByTier) {
      const cand = candidates.find((c) => c.symbol === skipped.symbol);
      if (!cand) continue;
      const candles = this.feeds.getCandles(cand.symbol, '1h', cand.source);
      const ind = computeIndicators(candles, {
        quoteVolume24h: cand.quoteVolume24h,
        priceChange24h: skipped.ret14dPct,
        spreadBps: cand.spreadBps
      });
      const fallbackInd = ind ?? {
        price: cand.livePrice,
        zScore: 0,
        rsi: 50,
        volumeSurge: 1,
        ema20: cand.livePrice,
        ema50: cand.livePrice,
        ema200: cand.livePrice,
        atr: 0,
        atrPct: 0,
        bbUpper: cand.livePrice,
        bbMiddle: cand.livePrice,
        bbLower: cand.livePrice,
        bbWidthPct: 0,
        vwap: cand.livePrice,
        high20: cand.livePrice,
        low20: cand.livePrice,
        spreadBps: cand.spreadBps,
        quoteVolume24h: cand.quoteVolume24h,
        priceChange24h: skipped.ret14dPct,
        trendSlopePct: 0
      };
      const regime: Stage3Regime =
        cand.d1Candles.length >= 205 ? classifyStage3Regime(cand.d1Candles).regime : 'ranging';
      this.callouts.recordCallout({
        symbol: cand.symbol,
        source: cand.source,
        tier: skipped.tier,
        regime,
        rawRegime: detectRegime(fallbackInd),
        strategy: RS_ROTATION_STRATEGY_ID,
        direction: 'long',
        entryPrice: cand.livePrice,
        stopPrice: 0,
        targetPrice: 0,
        krutons: scoreKrutons(fallbackInd, this.learning.getWeights(), 'momentum_breakout'),
        executionStatus: 'blocked',
        blockReason: skipped.reason,
        reasoning: `RS rotation 14d +${skipped.ret14dPct}% (${skipped.tier} tier blocked; BTC > SMA200)`,
        publishedLiquidity: buildCalloutLiquiditySnapshot({
          spreadBps: cand.spreadBps,
          depth1PctUsd: this.whale.get(cand.symbol, cand.source)?.depth1PctUsd ?? null,
          quoteVolume24h: cand.quoteVolume24h
        })
      });
    }

    for (const target of plan.targets) {
      if (this.positions.size >= this.risk.maxConcurrentPositions) break;
      if (Array.from(this.positions.values()).some((p) => p.symbol === target.symbol)) continue;
      this.openRsRotationPosition(target, plan.btcSma200);
    }
  }

  private openRsRotationPosition(
    target: ReturnType<typeof selectRsTop2Targets>['targets'][number],
    btcSma200: number | null
  ): void {
    const feeRate = this.risk.feeRatePct / 100;
    const slipRate = this.risk.slippageBps / 10_000;
    // Exact rs_r9_fix6_top2 sizing: 12.5% equity per slot (bounded strictly by 25% hard cap & cash)
    const capPct = Math.min(target.slotAllocationPct, this.risk.maxAllocationPerCoinPct);
    const notional = Math.min(this.wallet.equity * (capPct / 100), this.wallet.cash * 0.96);
    if (notional < 25) return;

    const fillPrice = target.livePrice * (1 + slipRate);
    const qty = notional / fillPrice;
    const entryFee = notional * feeRate;
    const entrySlippageUsd = Math.abs(fillPrice - target.livePrice) * qty;
    if (this.wallet.cash < notional + entryFee) return;

    const candles = this.feeds.getCandles(target.symbol, '1h', target.source);
    const ind = computeIndicators(candles, {
      quoteVolume24h: this.feeds.getTicker(target.symbol, target.source)?.quoteVolume24h ?? 0,
      priceChange24h: target.ret14dPct,
      spreadBps: this.feeds.getTicker(target.symbol, target.source)?.spreadBps ?? 10
    });
    const fallbackInd = ind ?? {
      price: target.livePrice,
      zScore: 0,
      rsi: 50,
      volumeSurge: 1,
      ema20: target.livePrice,
      ema50: target.livePrice,
      ema200: target.livePrice,
      atr: (target.atrPct1d / 100) * target.livePrice,
      atrPct: target.atrPct1d,
      bbUpper: target.livePrice,
      bbMiddle: target.livePrice,
      bbLower: target.livePrice,
      bbWidthPct: 0,
      vwap: target.livePrice,
      high20: target.livePrice,
      low20: target.livePrice,
      spreadBps: 10,
      quoteVolume24h: 0,
      priceChange24h: target.ret14dPct,
      trendSlopePct: 0
    };
    const krutons = scoreKrutons(fallbackInd, this.learning.getWeights(), 'momentum_breakout');
    const regime = detectRegime(fallbackInd);

    this.wallet.cash = round(this.wallet.cash - notional - entryFee, 2);
    this.wallet.totalFeesUsd = round(this.wallet.totalFeesUsd + entryFee, 2);
    this.wallet.totalSlippageUsd = round(this.wallet.totalSlippageUsd + entrySlippageUsd, 2);

    const pos: Position = {
      id: crypto.randomUUID(),
      symbol: target.symbol,
      source: target.source,
      strategy: RS_ROTATION_STRATEGY_ID,
      side: 'long',
      entryTime: Date.now(),
      entryPrice: fillPrice,
      rawEntryPrice: target.livePrice,
      currentPrice: target.livePrice,
      qty,
      notional: round(notional, 2),
      entryFee: round(entryFee, 2),
      entrySlippageUsd: round(entrySlippageUsd, 2),
      stopPrice: 0, // rs_r9_fix6_top2 exits via weekly rotation / BTC<=SMA200 (no intra-week stop)
      targetPrice: 0,
      highestPrice: target.livePrice,
      unrealizedPnl: round(-entryFee, 2),
      unrealizedPnlPct: round((-entryFee / notional) * 100, 2),
      krutons,
      indicators: fallbackInd,
      regime,
      reasoning: `rs_r9_fix6_top2 weekly Top-2 rotation: 14d ret +${target.ret14dPct}% (${target.tier} tier PASS), BTC > SMA200 (${btcSma200 ?? 'n/a'}). Slot ${capPct}% equity; exits on weekly rebalance or BTC <= SMA200.`,
      sizeMultiplier: 0.5
    };

    this.positions.set(pos.id, pos);
    this.db.upsertPosition(pos);
    this.recomputeWallet();
    const rsD1 = this.feeds.getHtfCandles(target.symbol, target.source).d1;
    const rsRegime: Stage3Regime =
      rsD1.length >= 205 ? classifyStage3Regime(rsD1).regime : 'trending';
    this.callouts.recordCallout({
      symbol: target.symbol,
      source: target.source,
      tier: target.tier,
      regime: rsRegime,
      rawRegime: regime,
      strategy: RS_ROTATION_STRATEGY_ID,
      direction: 'long',
      entryPrice: target.livePrice,
      stopPrice: 0,
      targetPrice: 0,
      krutons,
      executionStatus: 'fired',
      blockReason: null,
      reasoning: pos.reasoning,
      publishedLiquidity: buildCalloutLiquiditySnapshot({
        spreadBps: fallbackInd.spreadBps,
        depth1PctUsd: this.whale.get(target.symbol, target.source)?.depth1PctUsd ?? null,
        quoteVolume24h: fallbackInd.quoteVolume24h
      })
    });
    console.log(
      `[paper-fill] OPEN LONG ${target.symbol} (${RS_ROTATION_STRATEGY_ID}, ${target.tier}) $${notional.toFixed(2)} (${capPct}% slot) @ ${fillPrice} | 14d +${target.ret14dPct}%`
    );
  }

  private openPaperPosition(
    symbol: string,
    source: ExchangeSource,
    candidate: NonNullable<ReturnType<typeof evaluateStrategyEntry>>,
    sizeMultiplier: number
  ): void {
    const feeRate = this.risk.feeRatePct / 100;
    const slipRate = this.risk.slippageBps / 10_000;

    // ATR-based sizing bounded strictly by hard risk limits
    const clampedMult = clamp(sizeMultiplier, 0.25, 1.0); // Never > 1.0
    const riskUsd = this.wallet.equity * (this.risk.maxRiskPerTradePct / 100) * clampedMult;
    const stopDist = Math.max(candidate.price - candidate.stopPrice, candidate.price * 0.008);
    let notional = (riskUsd / stopDist) * candidate.price;
    const maxAlloc = this.wallet.equity * (this.risk.maxAllocationPerCoinPct / 100) * clampedMult;
    notional = Math.min(notional, maxAlloc, this.wallet.cash * 0.96);

    if (notional < 25) return;

    const fillPrice = candidate.price * (1 + slipRate);
    const qty = notional / fillPrice;
    const entryFee = notional * feeRate;
    const entrySlippageUsd = Math.abs(fillPrice - candidate.price) * qty;

    if (this.wallet.cash < notional + entryFee) return;

    this.wallet.cash = round(this.wallet.cash - notional - entryFee, 2);
    this.wallet.totalFeesUsd = round(this.wallet.totalFeesUsd + entryFee, 2);
    this.wallet.totalSlippageUsd = round(this.wallet.totalSlippageUsd + entrySlippageUsd, 2);

    const pos: Position = {
      id: crypto.randomUUID(),
      symbol,
      source,
      strategy: candidate.strategy,
      side: 'long',
      entryTime: Date.now(),
      entryPrice: fillPrice,
      rawEntryPrice: candidate.price,
      currentPrice: candidate.price,
      qty,
      notional: round(notional, 2),
      entryFee: round(entryFee, 2),
      entrySlippageUsd: round(entrySlippageUsd, 2),
      stopPrice: candidate.stopPrice,
      targetPrice: candidate.targetPrice,
      highestPrice: candidate.price,
      unrealizedPnl: round(-entryFee, 2),
      unrealizedPnlPct: round((-entryFee / notional) * 100, 2),
      krutons: candidate.krutons,
      indicators: candidate.indicators,
      regime: candidate.regime,
      reasoning: candidate.reasoning,
      sizeMultiplier: clampedMult
    };

    this.positions.set(pos.id, pos);
    this.db.upsertPosition(pos);
    this.recomputeWallet();
    console.log(
      `[paper-fill] OPEN LONG ${symbol} (${candidate.strategy}) $${notional.toFixed(2)} @ ${fillPrice} | Krutons ${candidate.krutons.total}`
    );
  }

  closePosition(positionId: string, rawExitPrice: number, exitReason: ExitReason): ClosedTrade | null {
    const pos = this.positions.get(positionId);
    if (!pos) return null;

    const feeRate = this.risk.feeRatePct / 100;
    const slipRate = this.risk.slippageBps / 10_000;
    const exitPrice = rawExitPrice * (1 - slipRate);
    const exitNotional = exitPrice * pos.qty;
    const exitFee = exitNotional * feeRate;
    const exitSlippageUsd = Math.abs(rawExitPrice - exitPrice) * pos.qty;
    const grossPnl = (exitPrice - pos.entryPrice) * pos.qty;
    const netPnl = grossPnl - pos.entryFee - exitFee;
    const netPnlPct = pos.notional > 0 ? (netPnl / pos.notional) * 100 : 0;
    const exitTime = Date.now();

    this.positions.delete(positionId);
    this.db.deletePosition(positionId);

    this.wallet.cash = round(this.wallet.cash + exitNotional - exitFee, 2);
    this.wallet.realizedPnlUsd = round(this.wallet.realizedPnlUsd + netPnl, 2);
    this.wallet.totalFeesUsd = round(this.wallet.totalFeesUsd + exitFee, 2);
    this.wallet.totalSlippageUsd = round(this.wallet.totalSlippageUsd + exitSlippageUsd, 2);

    const draft: ClosedTrade = {
      id: pos.id,
      symbol: pos.symbol,
      source: pos.source,
      strategy: pos.strategy,
      side: pos.side,
      entryTime: pos.entryTime,
      exitTime,
      holdingSeconds: Math.max(1, Math.round((exitTime - pos.entryTime) / 1000)),
      rawEntryPrice: pos.rawEntryPrice,
      entryPrice: pos.entryPrice,
      rawExitPrice,
      exitPrice,
      qty: pos.qty,
      notional: pos.notional,
      entryFee: pos.entryFee,
      exitFee: round(exitFee, 2),
      totalFees: round(pos.entryFee + exitFee, 2),
      entrySlippageUsd: pos.entrySlippageUsd,
      exitSlippageUsd: round(exitSlippageUsd, 2),
      totalSlippageUsd: round(pos.entrySlippageUsd + exitSlippageUsd, 2),
      grossPnl: round(grossPnl, 2),
      netPnl: round(netPnl, 2),
      netPnlPct: round(netPnlPct, 3),
      stopPrice: pos.stopPrice,
      targetPrice: pos.targetPrice,
      exitReason,
      krutons: pos.krutons,
      indicators: pos.indicators,
      regime: pos.regime,
      reasoning: pos.reasoning,
      outcome: 'breakeven',
      reviewTags: [],
      reviewSummary: '',
      postExit: { verdict: 'pending' }
    };

    const review = this.learning.reviewClosedTrade(draft);
    draft.outcome = review.outcome;
    draft.reviewTags = review.tags;
    draft.reviewSummary = review.summary;

    this.db.saveTrade(draft);
    this.recomputeWallet();
    this.db.recordEquityPoint(Math.floor(exitTime / 1000), this.wallet.equity);

    // Run learning cycle on closed trade
    this.runAdaptiveLearning();

    console.log(
      `[paper-fill] CLOSE ${pos.symbol} (${exitReason}) net $${draft.netPnl.toFixed(2)} (${draft.netPnlPct.toFixed(2)}%) | ${draft.reviewSummary}`
    );
    return draft;
  }

  private evaluateShadowCandidates(): void {
    // Evaluate archived RS rotation in the isolated shadow ledger ($25 min, 1x)
    this.evaluateRsShadowRebalance();

    const weights = this.learning.getWeights();
    const pausedIds = STRATEGY_IDS.filter((sid) => !this.isStrategyActive(this.strategyMeta[sid]));
    if (pausedIds.length === 0) return;

    for (const entry of this.scannerCache) {
      if (this.shadowPositions.size >= this.maxTotalShadowPositions) break;
      if (!this.feeds.isFeedFresh(entry.source, 20_000)) continue;

      const candles = this.feeds.getCandles(entry.symbol, '1h', entry.source);
      const tick = this.feeds.getTicker(entry.symbol, entry.source);
      if (!tick || candles.length < 35) continue;

      const ind = computeIndicators(candles, {
        quoteVolume24h: tick.quoteVolume24h,
        priceChange24h: tick.priceChange24h,
        spreadBps: tick.spreadBps
      });
      if (!ind) continue;

      for (const sid of pausedIds) {
        if (isRsRotationStrategy(sid) || isVwapReclaimStrategy(sid)) continue;
        if (this.shadowPositions.size >= this.maxTotalShadowPositions) break;
        const meta = this.strategyMeta[sid];
        if (this.isStrategyActive(meta)) continue;

        const key = `${entry.symbol}:${sid}`;
        const lastAttempt = this.lastShadowAttempt.get(key) ?? 0;
        if (Date.now() - lastAttempt < 5 * 60_000) continue;

        const openForStrat = Array.from(this.shadowPositions.values()).filter((p) => p.strategy === sid);
        if (openForStrat.length >= this.maxShadowPositionsPerStrategy) continue;
        if (openForStrat.some((p) => p.symbol === entry.symbol)) continue;

        let candidate: ReturnType<typeof evaluateStrategyEntry> = null;
        if (isDailySqueezeStrategy(sid)) {
          const htf = this.feeds.getHtfCandles(entry.symbol, entry.source);
          if (htf.d1.length < 90) continue;
          candidate = evaluateDailySqueezeEntry({
            strategy: sid,
            d1Candles: htf.d1,
            h4Candles: htf.h4,
            livePrice: tick.price,
            indFallback: ind,
            weights
          });
        } else {
          const liveParams =
            sid === 'mean_reversion'
              ? { allowMajors: false, rangingOnly: true, profileMode: 'tiered' as const }
              : sid === 'momentum_breakout'
                ? { profileMode: 'tiered' as const, requireStrictTrend: true }
                : { profileMode: 'tiered' as const };
          candidate = evaluateStrategyEntry(sid, ind, candles, weights, {
            symbol: entry.symbol,
            params: liveParams
          });
        }
        if (!candidate) continue;

        const threshold = Math.max(this.risk.defaultKrutonsThreshold, meta.krutonsThreshold);
        if (candidate.krutons.total < threshold) {
          this.lastShadowAttempt.set(key, Date.now());
          this.recordPassiveCallout(
            entry.symbol,
            entry.source,
            candidate,
            'blocked',
            `Krutons ${candidate.krutons.total} below threshold ${threshold} (strategy paused)`,
            tick.quoteVolume24h,
            tick.spreadBps
          );
          continue;
        }
        if (meta.avoidedRegimes.includes(candidate.regime)) {
          this.lastShadowAttempt.set(key, Date.now());
          this.recordPassiveCallout(
            entry.symbol,
            entry.source,
            candidate,
            'blocked',
            `Regime ${candidate.regime} avoided by learning loop (strategy paused)`,
            tick.quoteVolume24h,
            tick.spreadBps
          );
          continue;
        }

        this.lastShadowAttempt.set(key, Date.now());
        this.recordPassiveCallout(
          entry.symbol,
          entry.source,
          candidate,
          'blocked',
          'Strategy paused (shadow learning mode — 1x min)',
          tick.quoteVolume24h,
          tick.spreadBps
        );
        this.openShadowPosition(entry.symbol, entry.source, candidate);
      }
    }
  }

  private openShadowPosition(
    symbol: string,
    source: ExchangeSource,
    candidate: NonNullable<ReturnType<typeof evaluateStrategyEntry>>
  ): ShadowPosition {
    const feeRate = this.risk.feeRatePct / 100;
    const slipRate = this.risk.slippageBps / 10_000;
    const notional = this.shadowMinNotionalUsd; // Fixed minimum 1x notional — never touches main wallet
    const fillPrice = candidate.price * (1 + slipRate);
    const qty = notional / fillPrice;
    const entryFee = notional * feeRate;
    const entrySlippageUsd = Math.abs(fillPrice - candidate.price) * qty;

    const pos: ShadowPosition = {
      id: `shadow-${crypto.randomUUID()}`,
      symbol,
      source,
      strategy: candidate.strategy,
      side: 'long',
      entryTime: Date.now(),
      entryPrice: fillPrice,
      rawEntryPrice: candidate.price,
      currentPrice: candidate.price,
      qty,
      notional: round(notional, 2),
      entryFee: round(entryFee, 2),
      entrySlippageUsd: round(entrySlippageUsd, 2),
      stopPrice: candidate.stopPrice,
      targetPrice: candidate.targetPrice,
      highestPrice: candidate.price,
      unrealizedPnl: round(-entryFee, 2),
      unrealizedPnlPct: round((-entryFee / notional) * 100, 2),
      krutons: candidate.krutons,
      indicators: candidate.indicators,
      regime: candidate.regime,
      reasoning: candidate.reasoning,
      isShadow: true
    };

    this.shadowPositions.set(pos.id, pos);
    this.db.upsertShadowPosition(pos);
    console.log(
      `[shadow-fill] OPEN LONG ${symbol} (${candidate.strategy}) $${notional.toFixed(2)} (1x min) @ ${fillPrice} | Krutons ${candidate.krutons.total} | main wallet untouched`
    );
    return pos;
  }

  closeShadowPosition(positionId: string, rawExitPrice: number, exitReason: ExitReason): ClosedTrade | null {
    const pos = this.shadowPositions.get(positionId);
    if (!pos) return null;

    const feeRate = this.risk.feeRatePct / 100;
    const slipRate = this.risk.slippageBps / 10_000;
    const exitPrice = rawExitPrice * (1 - slipRate);
    const exitNotional = exitPrice * pos.qty;
    const exitFee = exitNotional * feeRate;
    const exitSlippageUsd = Math.abs(rawExitPrice - exitPrice) * pos.qty;
    const grossPnl = (exitPrice - pos.entryPrice) * pos.qty;
    const netPnl = grossPnl - pos.entryFee - exitFee;
    const netPnlPct = pos.notional > 0 ? (netPnl / pos.notional) * 100 : 0;
    const exitTime = Date.now();

    this.shadowPositions.delete(positionId);
    this.db.deleteShadowPosition(positionId);

    const draft: ClosedTrade = {
      id: pos.id,
      symbol: pos.symbol,
      source: pos.source,
      strategy: pos.strategy,
      side: pos.side,
      entryTime: pos.entryTime,
      exitTime,
      holdingSeconds: Math.max(1, Math.round((exitTime - pos.entryTime) / 1000)),
      rawEntryPrice: pos.rawEntryPrice,
      entryPrice: pos.entryPrice,
      rawExitPrice,
      exitPrice,
      qty: pos.qty,
      notional: pos.notional,
      entryFee: pos.entryFee,
      exitFee: round(exitFee, 2),
      totalFees: round(pos.entryFee + exitFee, 2),
      entrySlippageUsd: pos.entrySlippageUsd,
      exitSlippageUsd: round(exitSlippageUsd, 2),
      totalSlippageUsd: round(pos.entrySlippageUsd + exitSlippageUsd, 2),
      grossPnl: round(grossPnl, 2),
      netPnl: round(netPnl, 2),
      netPnlPct: round(netPnlPct, 3),
      stopPrice: pos.stopPrice,
      targetPrice: pos.targetPrice,
      exitReason,
      krutons: pos.krutons,
      indicators: pos.indicators,
      regime: pos.regime,
      reasoning: pos.reasoning,
      outcome: 'breakeven',
      reviewTags: [],
      reviewSummary: '',
      postExit: { verdict: 'pending' },
      isShadow: true
    };

    const review = this.learning.reviewClosedTrade(draft);
    draft.outcome = review.outcome;
    draft.reviewTags = review.tags;
    draft.reviewSummary = review.summary;

    this.db.saveShadowTrade(draft);

    // Feed shadow trade into regime-blocking + Krutons weight learning ONLY (never re-enables or alters live gating/wallet)
    this.runAdaptiveLearning({ shadowOnly: true });

    console.log(
      `[shadow-fill] CLOSE ${pos.symbol} (${pos.strategy}, ${exitReason}) net $${draft.netPnl.toFixed(2)} (${draft.netPnlPct.toFixed(2)}%) | main wallet untouched`
    );
    return draft;
  }

  private runAdaptiveLearning(opts?: { shadowOnly?: boolean }): void {
    const thresholds = {} as Record<StrategyId, number>;
    const mults = {} as Record<StrategyId, number>;
    const avoids = {} as Record<StrategyId, MarketRegime[]>;
    for (const sid of STRATEGY_IDS) {
      thresholds[sid] = this.strategyMeta[sid].krutonsThreshold;
      mults[sid] = this.strategyMeta[sid].sizeMultiplier;
      avoids[sid] = this.strategyMeta[sid].avoidedRegimes as MarketRegime[];
    }
    const adjustments = this.learning.runLearningCycle({
      baseThreshold: this.risk.defaultKrutonsThreshold,
      currentThresholds: thresholds,
      currentSizeMultipliers: mults,
      currentAvoidedRegimes: avoids,
      shadowOnly: opts?.shadowOnly
    });

    for (const adj of adjustments) {
      const m = this.strategyMeta[adj.strategy];
      const wasActive = this.isStrategyActive(m);
      // Regime-blocking learns from both live + shadow outcomes
      m.avoidedRegimes = adj.avoidedRegimes;
      // Shadow outcomes NEVER alter live gating, autoPaused, backtestPassed, threshold, or live size.
      // Paused strategies stay paused until a fresh honest re-validation passes.
      if (!opts?.shadowOnly && wasActive) {
        m.krutonsThreshold = Math.max(this.risk.defaultKrutonsThreshold, adj.newThreshold);
        m.sizeMultiplier = adj.newSizeMultiplier;
        if (adj.shouldAutoPause && !m.autoPaused) {
          m.autoPaused = true;
          m.autoPauseReason = adj.autoPauseReason;
        }
      }
    }
    this.db.saveStrategyStates(this.strategyMeta);
  }

  private buildShadowState(): ShadowState {
    const pausedIds = STRATEGY_IDS.filter((sid) => !this.isStrategyActive(this.strategyMeta[sid]));
    const openPositions = Array.from(this.shadowPositions.values()).map((p) => ({ ...p, isShadow: true as const }));
    const allClosed = this.db.loadAllShadowTradesAsc();
    const recentTrades = this.db.loadShadowTrades(100);
    const totalNetPnlUsd = round(allClosed.reduce((s, t) => s + t.netPnl, 0), 2);

    const byStrategy: ShadowStrategySummary[] = pausedIds.map((sid) => {
      const openCount = openPositions.filter((p) => p.strategy === sid).length;
      const trades = allClosed.filter((t) => t.strategy === sid);
      const wins = trades.filter((t) => t.netPnl > 0).length;
      const closedCount = trades.length;
      const netPnlUsd = round(trades.reduce((s, t) => s + t.netPnl, 0), 2);
      const expectancyPct =
        closedCount > 0 ? round(trades.reduce((s, t) => s + t.netPnlPct, 0) / closedCount, 3) : 0;
      return {
        strategy: sid,
        name: STRATEGY_META[sid].name,
        openCount,
        closedCount,
        wins,
        winRate: closedCount > 0 ? round((wins / closedCount) * 100, 1) : 0,
        expectancyPct,
        netPnlUsd
      };
    });

    return {
      enabled: true,
      minNotionalUsd: this.shadowMinNotionalUsd,
      openPositions,
      recentTrades,
      totalClosedTrades: allClosed.length,
      totalNetPnlUsd,
      byStrategy,
      note: 'Paused strategies run at minimum size ($25, 1x) in an isolated shadow ledger using the same entry rules (Krutons ≥ 50). Shadow trades feed regime-blocking and Krutons weight learning, never touch the main wallet/stats, and never re-enable a strategy without a fresh honest re-validation.'
    };
  }

  private refreshScanner(): void {
    const weights = this.learning.getWeights();
    const entries: ScannerEntry[] = [];

    for (const w of this.feeds.getWatchlist()) {
      const tick = this.feeds.getTicker(w.symbol, w.source);
      if (!tick) continue;
      const candles = this.feeds.getCandles(w.symbol, '1h', w.source);
      const ind = computeIndicators(candles, {
        quoteVolume24h: tick.quoteVolume24h,
        priceChange24h: tick.priceChange24h,
        spreadBps: tick.spreadBps
      });

      let regime: MarketRegime = 'ranging';
      const whale = this.whale.get(w.symbol, w.source);
      const baseInd = ind ?? {
        price: tick.price,
        zScore: 0,
        rsi: 50,
        volumeSurge: 1,
        ema20: tick.price,
        ema50: tick.price,
        ema200: tick.price,
        atr: tick.price * 0.015,
        atrPct: 1.5,
        bbUpper: tick.price * 1.03,
        bbMiddle: tick.price,
        bbLower: tick.price * 0.97,
        bbWidthPct: 6,
        vwap: tick.price,
        high20: tick.price,
        low20: tick.price,
        spreadBps: tick.spreadBps,
        quoteVolume24h: tick.quoteVolume24h,
        priceChange24h: tick.priceChange24h,
        trendSlopePct: 0
      };
      // Display-only Krutons score includes spoof-aware ±1% order-book depth when available;
      // auto-entry rules in runEvaluationLoop() NEVER pass depth1PctUsd.
      let krutons = scoreKrutons(
        typeof whale?.depth1PctUsd === 'number'
          ? { ...baseInd, depth1PctUsd: whale.depth1PctUsd }
          : baseInd,
        weights
      );

      let bestStrategy: StrategyId | null = null;
      let signalReady = false;
      if (ind) {
        regime = detectRegime(ind);
        let bestScore = krutons.total;
        const htf = this.feeds.getHtfCandles(w.symbol, w.source);
        for (const sid of STRATEGY_IDS) {
          if (isRsRotationStrategy(sid)) continue;
          let cand: ReturnType<typeof evaluateStrategyEntry> = null;
          let threshold: number;
          if (isDailySqueezeStrategy(sid)) {
            if (htf.d1.length < 90) continue;
            cand = evaluateDailySqueezeEntry({
              strategy: sid,
              d1Candles: htf.d1,
              h4Candles: htf.h4,
              livePrice: tick.price,
              indFallback: ind,
              weights
            });
            threshold = Math.max(this.risk.defaultKrutonsThreshold, this.strategyMeta[sid].krutonsThreshold);
          } else {
            const liveParams =
              sid === 'mean_reversion'
                ? { allowMajors: false, rangingOnly: true, profileMode: 'tiered' as const }
                : { profileMode: 'tiered' as const };
            cand = evaluateStrategyEntry(sid, ind, candles, weights, {
              symbol: w.symbol,
              params: liveParams
            });
            threshold = Math.max(
              this.risk.defaultKrutonsThreshold,
              this.strategyMeta[sid].krutonsThreshold
            );
          }
          if (cand && cand.krutons.total >= bestScore - 2) {
            bestScore = cand.krutons.total;
            krutons = cand.krutons;
            bestStrategy = sid;
            signalReady = cand.krutons.total >= threshold;
          }
        }
      }

      // Opportunity rank combines Krutons conviction + momentum/volatility + volume surge
      const oppScore = round(
        krutons.total * 0.58 +
          clamp(Math.abs(tick.priceChange24h) * 1.1, 0, 22) +
          clamp(((ind?.volumeSurge ?? 1) - 1) * 10, 0, 14) +
          (signalReady ? 6 : 0),
        1
      );

      const htfForDir = this.feeds.getHtfCandles(w.symbol, w.source);
      const botDirection = evaluateBotDirection({
        d1Candles: htfForDir.d1,
        livePrice: tick.price,
        krutons
      });

      entries.push({
        symbol: w.symbol,
        source: w.source,
        isMajor: w.isMajor,
        price: tick.price,
        prevPrice: tick.prevPrice,
        priceChange24h: round(tick.priceChange24h, 2),
        quoteVolume24h: tick.quoteVolume24h,
        volumeSurge: ind?.volumeSurge ?? 1,
        atrPct: ind?.atrPct ?? round(w.volatilityPct / 6, 2),
        spreadBps: round(tick.spreadBps, 1),
        regime,
        opportunityScore: oppScore,
        krutons,
        bestStrategy,
        signalReady,
        lastTickAt: tick.timestamp,
        bid: tick.bid,
        ask: tick.ask,
        whale,
        botDirection,
        guard: this.executionGuard?.evaluate(w.symbol, 'long', EXECUTION_GUARD_CONFIG.defaultRefNotionalUsd, false) ?? null
      });
    }

    entries.sort((a, b) => b.opportunityScore - a.opportunityScore);
    this.scannerCache = entries;
  }

  private evaluateRsShadowRebalance(): void {
    const now = Date.now();
    const rebalanceIntervalMs = RS_ROTATION_SPEC.rebalanceDays * 86_400_000;
    if (this.lastRsRebalanceAt > 0 && now - this.lastRsRebalanceAt < rebalanceIntervalMs) {
      return;
    }

    const btcHtf = this.feeds.getHtfCandles('BTCUSDT', 'binance');
    const btcTick = this.feeds.getTicker('BTCUSDT', 'binance');
    if (btcHtf.d1.length < RS_ROTATION_SPEC.btcSmaPeriod) return;

    const candidates = this.scannerCache
      .filter((entry) => this.feeds.isFeedFresh(entry.source, 20_000))
      .map((entry) => {
        const htf = this.feeds.getHtfCandles(entry.symbol, entry.source);
        const tick = this.feeds.getTicker(entry.symbol, entry.source);
        return {
          symbol: entry.symbol,
          source: entry.source,
          d1Candles: htf.d1,
          livePrice: tick?.price ?? entry.price,
          quoteVolume24h: tick?.quoteVolume24h ?? entry.quoteVolume24h,
          spreadBps: tick?.spreadBps ?? entry.spreadBps
        };
      })
      .filter((c) => c.d1Candles.length >= RS_ROTATION_SPEC.lookbackDays + 1);

    if (candidates.length < 10) return;

    const plan = selectRsTop2Targets({
      btcD1: btcHtf.d1,
      liveBtcPrice: btcTick?.price,
      candidates,
      config: this.rsRotationConfig
    });
    this.lastRsRebalanceAt = now;

    if (!plan.riskOn) {
      console.log(
        `[rs-shadow] ARCHIVED RISK-OFF: BTC ${plan.btcPrice.toFixed(2)} <= SMA200 ${plan.btcSma200 ?? 'n/a'} — shadow RS in cash.`
      );
    }

    const targetSyms = new Set(plan.targets.map((t) => t.symbol));
    for (const spos of Array.from(this.shadowPositions.values())) {
      if (!isRsRotationStrategy(spos.strategy)) continue;
      if (!targetSyms.has(spos.symbol)) {
        const px = this.feeds.getTicker(spos.symbol, spos.source)?.price ?? spos.currentPrice;
        this.closeShadowPosition(spos.id, px, 'time_stop');
      }
    }

    for (const target of plan.targets) {
      if (this.shadowPositions.size >= this.maxTotalShadowPositions) break;
      const openForRs = Array.from(this.shadowPositions.values()).filter((p) => isRsRotationStrategy(p.strategy));
      if (openForRs.length >= this.maxShadowPositionsPerStrategy) break;
      if (openForRs.some((p) => p.symbol === target.symbol)) continue;

      const candles = this.feeds.getCandles(target.symbol, '1h', target.source);
      const tick = this.feeds.getTicker(target.symbol, target.source);
      const ind = computeIndicators(candles, {
        quoteVolume24h: tick?.quoteVolume24h ?? 0,
        priceChange24h: target.ret14dPct,
        spreadBps: tick?.spreadBps ?? 10
      }) ?? {
        price: target.livePrice,
        zScore: 0,
        rsi: 50,
        volumeSurge: 1,
        ema20: target.livePrice,
        ema50: target.livePrice,
        ema200: target.livePrice,
        atr: (target.atrPct1d / 100) * target.livePrice,
        atrPct: target.atrPct1d,
        bbUpper: target.livePrice,
        bbMiddle: target.livePrice,
        bbLower: target.livePrice,
        bbWidthPct: 0,
        vwap: target.livePrice,
        high20: target.livePrice,
        low20: target.livePrice,
        spreadBps: tick?.spreadBps ?? 10,
        quoteVolume24h: tick?.quoteVolume24h ?? 0,
        priceChange24h: target.ret14dPct,
        trendSlopePct: 0
      };
      const krutons = scoreKrutons(ind, this.learning.getWeights(), 'momentum_breakout');
      const regime = detectRegime(ind);
      this.openShadowPosition(target.symbol, target.source, {
        strategy: RS_ROTATION_STRATEGY_ID,
        side: 'long',
        price: target.livePrice,
        stopPrice: 0,
        targetPrice: 0,
        regime,
        krutons,
        indicators: ind,
        reasoning: `[ARCHIVED RS SHADOW] 14d ret +${target.ret14dPct}% (${target.tier}), BTC > SMA200 (${plan.btcSma200 ?? 'n/a'}). $25 min (1x) shadow only.`
      });
    }
  }

  private isStrategyActive(meta: PersistedStrategyMeta): boolean {
    if (ARCHIVED_STRATEGIES.has(meta.id)) return false;
    return meta.userEnabled && meta.backtestPassed && !meta.autoPaused;
  }

  private getStrategyStatusReason(meta: PersistedStrategyMeta): string {
    if (ARCHIVED_STRATEGIES.has(meta.id)) return meta.autoPauseReason ?? RS_ARCHIVED_REASON;
    if (!meta.userEnabled) return 'Paused manually by user.';
    if (meta.autoPaused) return meta.autoPauseReason ?? 'Auto-paused by learning loop.';
    if (!meta.backtestPassed) {
      return `Disabled: backtest did not prove positive expectancy net of fees/slippage (expectancy ${meta.backtestExpectancyPct.toFixed(3)}%, OOS ${meta.backtestOosExpectancyPct.toFixed(3)}%).`;
    }
    if (meta.id === LIVE_STAGE35_STRATEGY_ID) {
      const cells = Object.keys(this.liveCellGateTable[LIVE_STAGE35_STRATEGY_ID] ?? {});
      return `Active — Stage 3.5 + Stage F cell-gated (${cells.join(', ')}): major:ranging K≥50 1.0x | mid:ranging K≥55 0.75x | low_cap:trending K≥50 1.0x | low_cap:ranging, major:trending, mid:trending BLOCKED.`;
    }
    if (isRsRotationStrategy(meta.id)) {
      return `Active — Round 9 Top-2 @ 12.5% ea (weekly, BTC>SMA200): allowed tiers [${this.rsRotationConfig.allowedTiers.join(', ')}] | blocked [${this.rsRotationConfig.blockedTiers.join(', ')}].`;
    }
    if (isVwapReclaimStrategy(meta.id)) {
      return `Active — Stage D VWAP 20d reclaim (BTC>EMA50, 3.0x ATR trail, exit < d1 EMA20): enabled cells [${this.vwapReclaimConfig.enabledCells.join(', ')}] | blocked [${this.vwapReclaimConfig.blockedCells.join(', ')}] | global K≥${Math.max(this.risk.defaultKrutonsThreshold, meta.krutonsThreshold)}.`;
    }
    const thresh = Math.max(this.risk.defaultKrutonsThreshold, meta.krutonsThreshold);
    const kind = isDailySqueezeStrategy(meta.id)
      ? 'live daily+4h evaluation, exact BACKTEST.md spec'
      : 'live evaluation';
    return `Active (${kind}): validated +${meta.backtestExpectancyPct.toFixed(3)}%/trade, OOS +${meta.backtestOosExpectancyPct.toFixed(3)}%. Krutons ≥ ${thresh}.`;
  }

  async runAllBacktests(days = 45): Promise<StrategyBacktestReport[]> {
    if (this.backtestInProgress) {
      return Array.from(this.backtests.values());
    }
    this.backtestInProgress = true;
    this.emit('snapshot');
    try {
      const targetSymbols = this.feeds.getWatchlist().slice(0, 12);
      const datasets: Array<{ symbol: string; source: ExchangeSource; candles: import('../shared/types').Candle[] }> = [];

      for (const w of targetSymbols) {
        try {
          const candles = await this.feeds.fetchHistoricalKlines(w.symbol, w.source, '1h', 1000, days);
          if (candles.length >= 100) {
            datasets.push({ symbol: w.symbol, source: w.source, candles });
          }
        } catch {
          // continue
        }
      }

      const weights = this.learning.getWeights();
      const reports: StrategyBacktestReport[] = [];

      for (const sid of LEGACY_1H_STRATEGIES) {
        const report = runStrategyBacktest({
          strategy: sid,
          datasets,
          timeframe: '1h',
          daysRequested: days,
          risk: this.risk,
          weights,
          threshold: this.risk.defaultKrutonsThreshold
        });
        this.backtests.set(sid, report);
        this.db.saveBacktest(report);

        const m = this.strategyMeta[sid];
        m.backtestPassed = report.enabledRecommendation;
        m.backtestExpectancyPct = report.aggregate.expectancyPct;
        m.backtestOosExpectancyPct = report.outOfSample.expectancyPct;
        m.lastBacktestAt = report.runAt;

        // Re-enable auto-paused strategy ONLY if a fresh backtest passes!
        if (m.autoPaused && report.enabledRecommendation) {
          m.autoPaused = false;
          m.autoPauseReason = null;
          m.sizeMultiplier = 0.5; // Re-enter cautiously at half size
          this.learning.addChangelog({
            category: 'auto_resume',
            strategy: sid,
            summary: `${STRATEGY_META[sid].name} re-enabled after fresh backtest passed`,
            detail: report.reason,
            applied: true,
            inSampleExpectancyPct: report.inSample.expectancyPct,
            outOfSampleExpectancyPct: report.outOfSample.expectancyPct
          });
        }
        reports.push(report);
      }

      this.db.saveStrategyStates(this.strategyMeta);
      console.log(
        `[backtest] Completed ${days}d across ${datasets.length} pairs: ` +
          reports.map((r) => `${r.strategy}=${r.enabledRecommendation ? 'PASS' : 'FAIL'}(${r.aggregate.expectancyPct}%)`).join(', ')
      );
      return reports;
    } finally {
      this.backtestInProgress = false;
      this.emit('snapshot');
    }
  }

  // Controls
  pause(reason = 'Paused manually by user.'): void {
    this.paused = true;
    this.pauseReason = reason;
    this.saveFlags();
    this.emit('snapshot');
  }

  resume(): void {
    if (this.killSwitchTriggered) {
      this.killSwitchTriggered = false;
    }
    this.paused = false;
    this.pauseReason = null;
    this.saveFlags();
    this.emit('snapshot');
  }

  triggerKillSwitch(reason = 'Manual kill switch triggered by user.'): ClosedTrade[] {
    const closed: ClosedTrade[] = [];
    for (const pos of Array.from(this.positions.values())) {
      const px = this.feeds.getTicker(pos.symbol, pos.source)?.price ?? pos.currentPrice;
      const t = this.closePosition(pos.id, px, 'kill_switch');
      if (t) closed.push(t);
    }
    this.paused = true;
    this.killSwitchTriggered = true;
    this.pauseReason = reason;
    this.saveFlags();
    this.emit('snapshot');
    return closed;
  }

  toggleStrategy(id: StrategyId, enabled: boolean): StrategyRuntimeState {
    if (ARCHIVED_STRATEGIES.has(id)) {
      return this.buildStrategyStates().find((s) => s.id === id)!;
    }
    const m = this.strategyMeta[id];
    m.userEnabled = enabled;
    this.db.saveStrategyStates(this.strategyMeta);
    this.emit('snapshot');
    return this.buildStrategyStates().find((s) => s.id === id)!;
  }

  updateRiskSettings(patch: Partial<RiskSettings>): RiskSettings {
    const merged = this.enforceHardRiskLimits({ ...this.risk, ...patch });
    this.risk = merged;
    this.db.saveRiskSettings(merged);
    this.feeds.setCustomWatchlist(merged.customWatchlist);
    // Sync raised base threshold across all strategies so configured floor always applies
    for (const sid of STRATEGY_IDS) {
      if (this.strategyMeta[sid].krutonsThreshold < merged.defaultKrutonsThreshold) {
        this.strategyMeta[sid].krutonsThreshold = merged.defaultKrutonsThreshold;
      }
    }
    this.db.saveStrategyStates(this.strategyMeta);
    this.emit('snapshot');
    return this.risk;
  }

  resetPaperWallet(balance?: number): WalletState {
    this.db.clearPositions();
    this.positions.clear();
    const startBal = clamp(balance ?? this.risk.startingBalance, 100, 10_000_000);
    this.risk.startingBalance = startBal;
    this.db.saveRiskSettings(this.risk);
    this.wallet = this.createFreshWallet(startBal);
    this.db.saveWallet(this.wallet);
    this.db.clearEquityCurve();
    this.db.recordEquityPoint(Math.floor(Date.now() / 1000), this.wallet.equity);
    this.killSwitchTriggered = false;
    this.paused = false;
    this.pauseReason = null;
    this.saveFlags();
    this.emit('snapshot');
    return this.wallet;
  }

  setLearningEnabled(enabled: boolean): void {
    this.learning.setEnabled(enabled);
    this.emit('snapshot');
  }

  setLearningFrozen(frozen: boolean): void {
    this.learning.setFrozen(frozen);
    this.emit('snapshot');
  }

  resetLearning(): void {
    this.learning.resetLearning();
    this.strategyMeta = this.loadOrInitStrategyMeta();
    this.emit('snapshot');
  }

  private saveFlags(): void {
    this.db.saveEngineFlags({
      paused: this.paused,
      pauseReason: this.pauseReason,
      killSwitchTriggered: this.killSwitchTriggered
    });
  }

  private buildStrategyStates(): StrategyRuntimeState[] {
    const allTrades = this.db.loadAllTradesAsc();
    return STRATEGY_IDS.map((sid) => {
      const m = this.strategyMeta[sid];
      const bt = this.backtests.get(sid) ?? null;
      const liveTrades = allTrades.filter((t) => t.strategy === sid).map((t) => ({
        entryTime: t.entryTime,
        exitTime: t.exitTime,
        netPnlUsd: t.netPnl,
        netPnlPct: t.netPnlPct,
        feesUsd: t.totalFees,
        slippageUsd: t.totalSlippageUsd,
        holdingHours: t.holdingSeconds / 3600
      }));
      const liveStats: BacktestMetrics = computeMetrics(liveTrades, this.wallet.startingBalance);
      return {
        id: sid,
        name: STRATEGY_META[sid].name,
        description: STRATEGY_META[sid].description,
        userEnabled: m.userEnabled,
        backtestPassed: m.backtestPassed,
        backtestExpectancyPct: m.backtestExpectancyPct,
        backtestOosExpectancyPct: m.backtestOosExpectancyPct,
        autoPaused: m.autoPaused,
        autoPauseReason: m.autoPauseReason,
        active: this.isStrategyActive(m),
        statusReason: this.getStrategyStatusReason(m),
        krutonsThreshold: Math.max(this.risk.defaultKrutonsThreshold, m.krutonsThreshold),
        sizeMultiplier: m.sizeMultiplier,
        avoidedRegimes: m.avoidedRegimes as MarketRegime[],
        liveStats,
        backtestStats: bt?.aggregate ?? null,
        lastBacktestAt: m.lastBacktestAt
      };
    });
  }

  /**
   * Read-only token search / inspection for the Terminal.
   * Uses live scanner data instantly when in the watchlist; otherwise fetches on demand via public REST.
   * Never adds searched coins to the watchlist, never mutates whale cache, never auto-enters trades.
   */
  async inspectToken(rawQuery: string): Promise<TokenInspectResult | null> {
    const cleaned = rawQuery.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!cleaned) return null;
    const targetSymbol = cleaned.endsWith('USDT') && cleaned.length > 4 ? cleaned : `${cleaned}USDT`;

    const weights = this.learning.getWeights();

    // 1. Check live watchlist / scanner cache first (Binance preferred if both somehow present)
    const watchMatch =
      this.scannerCache.find((s) => s.symbol === targetSymbol && s.source === 'binance') ??
      this.scannerCache.find((s) => s.symbol === targetSymbol && s.source === 'mexc') ??
      this.scannerCache.find((s) => s.symbol === targetSymbol);

    let symbol: string;
    let source: ExchangeSource;
    let origin: 'watchlist' | 'on_demand';
    let price: number;
    let priceChange24h: number;
    let quoteVolume24h: number;
    let spreadBps: number;
    let atr: number;
    let atrPct: number;
    let volumeSurge: number;
    let regime: MarketRegime;
    let krutons: ReturnType<typeof scoreKrutons>;
    let whale: TokenInspectResult['whale'] = null;
    let whaleSingleSnapshot = false;
    let candles1h: Candle[] = [];
    let candles4h: Candle[] = [];
    let candles1d: Candle[] = [];
    let ind: ReturnType<typeof computeIndicators> = null;
    let bestStrategy: StrategyId | null = null;
    let signalReady = false;

    if (watchMatch) {
      symbol = watchMatch.symbol;
      source = watchMatch.source;
      origin = 'watchlist';
      candles1h = this.feeds.getCandles(symbol, '1h', source);
      const htf = this.feeds.getHtfCandles(symbol, source);
      candles4h = htf.h4;
      candles1d = htf.d1;
      const tick = this.feeds.getTicker(symbol, source);
      ind = computeIndicators(candles1h, {
        quoteVolume24h: watchMatch.quoteVolume24h,
        priceChange24h: watchMatch.priceChange24h,
        spreadBps: watchMatch.spreadBps
      });
      // Preserve exact parity with scanner metrics
      price = tick?.price ?? watchMatch.price;
      priceChange24h = watchMatch.priceChange24h;
      quoteVolume24h = watchMatch.quoteVolume24h;
      spreadBps = watchMatch.spreadBps;
      atrPct = watchMatch.atrPct;
      atr = ind?.atr ?? (atrPct / 100) * price;
      volumeSurge = watchMatch.volumeSurge;
      regime = watchMatch.regime;
      krutons = watchMatch.krutons;
      whale = watchMatch.whale ?? this.whale.get(symbol, source);
      whaleSingleSnapshot = false;
      bestStrategy = watchMatch.bestStrategy;
      signalReady = watchMatch.signalReady;
    } else {
      const fetched = await this.feeds.fetchTokenOnDemand(targetSymbol);
      if (!fetched) return null;
      symbol = fetched.symbol;
      source = fetched.source;
      origin = 'on_demand';
      price = fetched.price;
      priceChange24h = fetched.priceChange24h;
      quoteVolume24h = fetched.quoteVolume24h;
      spreadBps = fetched.spreadBps;
      candles1h = fetched.candles1h;
      candles4h = fetched.candles4h;
      candles1d = fetched.candles1d;

      ind = computeIndicators(candles1h, {
        quoteVolume24h,
        priceChange24h,
        spreadBps
      });
      regime = ind ? detectRegime(ind) : 'ranging';
      atr = ind?.atr ?? price * 0.015;
      atrPct = ind?.atrPct ?? 1.5;
      volumeSurge = ind?.volumeSurge ?? 1;
      krutons = scoreKrutons(
        ind ?? {
          price,
          zScore: 0,
          rsi: 50,
          volumeSurge: 1,
          ema20: price,
          ema50: price,
          ema200: price,
          atr,
          atrPct,
          bbUpper: price * 1.03,
          bbMiddle: price,
          bbLower: price * 0.97,
          bbWidthPct: 6,
          vwap: price,
          high20: price,
          low20: price,
          spreadBps,
          quoteVolume24h,
          priceChange24h,
          trendSlopePct: 0
        },
        weights
      );
      whale = await this.whale.inspectPairReadOnly(symbol, source, {
        bids: fetched.rawDepth?.bids,
        asks: fetched.rawDepth?.asks,
        trades: fetched.rawTrades ?? undefined,
        klines1h: fetched.rawKlines1h?.slice(-5)
      });
      if (whale && typeof whale.depth1PctUsd === 'number') {
        const displayInd = ind ?? {
          price,
          zScore: 0,
          rsi: 50,
          volumeSurge: 1,
          ema20: price,
          ema50: price,
          ema200: price,
          atr,
          atrPct,
          bbUpper: price * 1.03,
          bbMiddle: price,
          bbLower: price * 0.97,
          bbWidthPct: 6,
          vwap: price,
          high20: price,
          low20: price,
          spreadBps,
          quoteVolume24h,
          priceChange24h,
          trendSlopePct: 0
        };
        krutons = scoreKrutons({ ...displayInd, depth1PctUsd: whale.depth1PctUsd }, weights);
      }
      whaleSingleSnapshot = true;
    }

    // 2. Liquidity warning check (spread > 30 bps or 24h volume < $1M)
    const liquidityReasons: string[] = [];
    if (spreadBps > 30) {
      liquidityReasons.push(`Spread ${spreadBps.toFixed(1)} bps (> 30 bps)`);
    }
    if (quoteVolume24h < 1_000_000) {
      const volStr = quoteVolume24h >= 1_000 ? `$${(quoteVolume24h / 1_000).toFixed(0)}K` : `$${quoteVolume24h.toFixed(0)}`;
      liquidityReasons.push(`24h volume ${volStr} (< $1M)`);
    }
    const lowLiquidity = liquidityReasons.length > 0;

    // 3. Evaluate currently enabled/active strategies using exact engine rules
    const activeStrategyIds = STRATEGY_IDS.filter((sid) => this.isStrategyActive(this.strategyMeta[sid]));
    const checkedStrategies: Array<{ id: StrategyId; name: string; status: string }> = [];
    let bestAccepted: {
      candidate: NonNullable<ReturnType<typeof evaluateStrategyEntry>>;
      threshold: number;
      sizeMultiplier: number;
    } | null = null;

    if (ind) {
      for (const sid of activeStrategyIds) {
        if (isRsRotationStrategy(sid)) {
          checkedStrategies.push({
            id: sid,
            name: STRATEGY_META[sid].name,
            status: `Weekly cross-sectional rotation (Top-2 @ 12.5% ea, BTC>SMA200; allowed [${this.rsRotationConfig.allowedTiers.join(', ')}], blocked [${this.rsRotationConfig.blockedTiers.join(', ')}])`
          });
          continue;
        }
        const meta = this.strategyMeta[sid];
        const name = STRATEGY_META[sid].name;
        let cand: ReturnType<typeof evaluateStrategyEntry> = null;
        let threshold: number;

        if (isDailySqueezeStrategy(sid)) {
          if (candles1d.length < 90) {
            checkedStrategies.push({ id: sid, name, status: `Insufficient 1d history (${candles1d.length}/90 bars)` });
            continue;
          }
          const spec = DAILY_SQUEEZE_SPECS[sid];
          if (spec.require4hUptrend && candles4h.length < 205) {
            checkedStrategies.push({ id: sid, name, status: `Insufficient 4h history (${candles4h.length}/205 bars)` });
            continue;
          }
          cand = evaluateDailySqueezeEntry({
            strategy: sid,
            d1Candles: candles1d,
            h4Candles: candles4h,
            livePrice: price,
            indFallback: ind,
            weights
          });
          threshold = Math.max(this.risk.defaultKrutonsThreshold, meta.krutonsThreshold);
        } else {
          const liveParams =
            sid === 'mean_reversion'
              ? { allowMajors: false, rangingOnly: true, profileMode: 'tiered' as const }
              : sid === 'momentum_breakout'
                ? { profileMode: 'tiered' as const, requireStrictTrend: true }
                : { profileMode: 'tiered' as const };
          cand = evaluateStrategyEntry(sid, ind, candles1h, weights, {
            symbol,
            params: liveParams
          });
          threshold = Math.max(this.risk.defaultKrutonsThreshold, meta.krutonsThreshold);
        }

        if (!cand) {
          checkedStrategies.push({ id: sid, name, status: 'No trigger' });
          continue;
        }
        if (cand.krutons.total < threshold) {
          checkedStrategies.push({
            id: sid,
            name,
            status: `Blocked: Krutons ${cand.krutons.total.toFixed(1)} < ${threshold}`
          });
          continue;
        }
        if (meta.avoidedRegimes.includes(cand.regime)) {
          checkedStrategies.push({
            id: sid,
            name,
            status: `Blocked: regime ${cand.regime} avoided`
          });
          continue;
        }
        checkedStrategies.push({ id: sid, name, status: 'Triggered' });
        if (!bestAccepted || cand.krutons.total > bestAccepted.candidate.krutons.total) {
          bestAccepted = {
            candidate: cand,
            threshold,
            sizeMultiplier: clamp(meta.sizeMultiplier, 0.25, 1.0)
          };
        }
      }
    } else {
      for (const sid of activeStrategyIds) {
        checkedStrategies.push({
          id: sid,
          name: STRATEGY_META[sid].name,
          status: 'Insufficient 1h history'
        });
      }
    }

    // For outside coins, mirror bestStrategy / signalReady from active evaluations
    if (origin === 'on_demand' && bestAccepted) {
      bestStrategy = bestAccepted.candidate.strategy;
      signalReady = true;
    }

    const baseRiskCapUsd = round(this.wallet.equity * (this.risk.maxRiskPerTradePct / 100), 2);
    const baseAllocCapUsd = round(this.wallet.equity * (this.risk.maxAllocationPerCoinPct / 100), 2);

    let setup: TokenPositionCalc;
    if (!bestAccepted) {
      const triggeredButBlocked = checkedStrategies.filter((c) => c.status.startsWith('Blocked:'));
      const reason =
        activeStrategyIds.length === 0
          ? 'No strategies are currently enabled.'
          : triggeredButBlocked.length > 0
            ? `${triggeredButBlocked.length} strategy signal(s) fired but were blocked by bot filters (${triggeredButBlocked.map((c) => c.status).join('; ')}).`
            : `None of the ${activeStrategyIds.length} enabled strategies triggered a valid entry on ${symbol}.`;
      setup = {
        hasSetup: false,
        strategy: null,
        strategyName: null,
        side: null,
        reasoning: reason,
        entryPrice: null,
        stopPrice: null,
        targetPrice: null,
        stopDistPct: null,
        expectedR: null,
        krutonsThreshold: null,
        sizeUsd: null,
        qty: null,
        riskUsd: null,
        riskPctOfEquity: null,
        maxRiskCapUsd: baseRiskCapUsd,
        maxAllocCapUsd: baseAllocCapUsd,
        estimatedEntryFeeUsd: null,
        estimatedSlippageUsd: null,
        cappedBy: null,
        sizeMultiplier: 1,
        exitNote: null,
        checkedStrategies
      };
    } else {
      const { candidate, threshold, sizeMultiplier } = bestAccepted;
      const feeRate = this.risk.feeRatePct / 100;
      const slipRate = this.risk.slippageBps / 10_000;
      const riskCapUsd = this.wallet.equity * (this.risk.maxRiskPerTradePct / 100) * sizeMultiplier;
      const allocCapUsd = this.wallet.equity * (this.risk.maxAllocationPerCoinPct / 100) * sizeMultiplier;
      const cashCapUsd = Math.max(0, this.wallet.cash * 0.96);

      const stopDist = Math.max(candidate.price - candidate.stopPrice, candidate.price * 0.008);
      const rawNotional = (riskCapUsd / stopDist) * candidate.price;
      let notional = Math.min(rawNotional, allocCapUsd, cashCapUsd);
      let cappedBy: TokenPositionCalc['cappedBy'] = 'risk_2pct';
      if (cashCapUsd < Math.min(rawNotional, allocCapUsd)) cappedBy = 'available_cash';
      else if (allocCapUsd < rawNotional) cappedBy = 'alloc_25pct';
      if (notional < 25) {
        cappedBy = 'below_min';
        notional = 0;
      }

      const fillPrice = candidate.price * (1 + slipRate);
      const qty = notional > 0 ? notional / fillPrice : 0;
      const actualRiskUsd = notional > 0 ? (notional / candidate.price) * stopDist : 0;
      const rewardDist = Math.max(0, candidate.targetPrice - candidate.price);
      const expectedR = stopDist > 0 ? round(rewardDist / stopDist, 2) : null;
      const exitNote = isDailySqueezeStrategy(candidate.strategy)
        ? `Init stop ${DAILY_SQUEEZE_SPECS[candidate.strategy].initAtrMult.toFixed(1)}x ATR · Trail ${DAILY_SQUEEZE_SPECS[candidate.strategy].trailAtrMult.toFixed(1)}x ATR · Exit below BB(20) mid (target shown at 4.0x ATR)`
        : 'ATR stop/target with trailing stop protection';

      setup = {
        hasSetup: true,
        strategy: candidate.strategy,
        strategyName: STRATEGY_META[candidate.strategy].name,
        side: 'long',
        reasoning: candidate.reasoning,
        entryPrice: candidate.price,
        stopPrice: candidate.stopPrice,
        targetPrice: candidate.targetPrice,
        stopDistPct: round((stopDist / candidate.price) * 100, 2),
        expectedR,
        krutonsThreshold: threshold,
        sizeUsd: round(notional, 2),
        qty,
        riskUsd: round(actualRiskUsd, 2),
        riskPctOfEquity: this.wallet.equity > 0 ? round((actualRiskUsd / this.wallet.equity) * 100, 2) : 0,
        maxRiskCapUsd: round(riskCapUsd, 2),
        maxAllocCapUsd: round(allocCapUsd, 2),
        estimatedEntryFeeUsd: round(notional * feeRate, 2),
        estimatedSlippageUsd: round(Math.abs(fillPrice - candidate.price) * qty, 2),
        cappedBy,
        sizeMultiplier,
        exitNote,
        checkedStrategies
      };
    }

    const botDirection =
      watchMatch?.botDirection ??
      evaluateBotDirection({
        d1Candles: candles1d,
        livePrice: price,
        krutons
      });

    return {
      query: rawQuery.trim(),
      symbol,
      source,
      origin,
      originLabel: origin === 'watchlist' ? 'Live watchlist' : 'Fetched on demand',
      price,
      priceChange24h: round(priceChange24h, 2),
      quoteVolume24h,
      spreadBps: round(spreadBps, 2),
      atr,
      atrPct: round(atrPct, 2),
      volumeSurge: round(volumeSurge, 2),
      regime,
      krutons,
      whale,
      whaleSingleSnapshot,
      botDirection,
      lowLiquidity,
      liquidityReasons,
      setup,
      bestStrategy,
      signalReady,
      fetchedAt: Date.now(),
      equitySnapshotUsd: this.wallet.equity,
      cashSnapshotUsd: this.wallet.cash,
      paperOnly: true
    };
  }

  private resolveTierAndRegime(
    symbol: string,
    source: ExchangeSource,
    quoteVolume24h: number,
    spreadBps: number,
    fallbackAtrPct: number,
    fallbackRawRegime: MarketRegime
  ): { tier: CoinTier; regime: Stage3Regime } {
    const htf = this.feeds.getHtfCandles(symbol, source);
    if (htf.d1.length >= 205) {
      const atrPct1d = computeAtrPct1d(htf.d1, 14);
      const tier = classifyCoinTier({ quoteVolume24h, spreadBps, atrPct1d });
      const regime = classifyStage3Regime(htf.d1).regime;
      return { tier, regime };
    }
    const tier = classifyCoinTier({ quoteVolume24h, spreadBps, atrPct1d: fallbackAtrPct });
    const regime: Stage3Regime =
      fallbackRawRegime === 'trending_up' || fallbackRawRegime === 'trending_down'
        ? 'trending'
        : 'ranging';
    return { tier, regime };
  }

  private buildMatchedBenchmarkUniverse(): MatchedUniverseCandidate[] {
    const out: MatchedUniverseCandidate[] = [];
    for (const entry of this.scannerCache) {
      const tick = this.feeds.getTicker(entry.symbol, entry.source);
      const fresh = this.feeds.isFeedFresh(entry.source, 30_000) && Boolean(tick && tick.price > 0);
      if (!tick || !Number.isFinite(tick.price) || tick.price <= 0) continue;
      const whale = this.whale.get(entry.symbol, entry.source);
      const { tier } = this.resolveTierAndRegime(
        entry.symbol,
        entry.source,
        tick.quoteVolume24h,
        tick.spreadBps,
        entry.atrPct,
        entry.regime
      );
      const direction: 'long' | 'short' =
        entry.botDirection?.direction === 'LONG'
          ? 'long'
          : entry.botDirection?.direction === 'SHORT'
            ? 'short'
            : entry.regime === 'trending_up' || entry.priceChange24h >= 0
              ? 'long'
              : 'short';
      out.push({
        symbol: entry.symbol,
        source: entry.source,
        tier,
        direction,
        pubPrice: tick.price,
        spreadBps: Number.isFinite(tick.spreadBps) ? tick.spreadBps : null,
        depth1PctUsd: typeof whale?.depth1PctUsd === 'number' ? whale.depth1PctUsd : null,
        quoteVolume24h: Number.isFinite(tick.quoteVolume24h) ? tick.quoteVolume24h : null,
        fresh
      });
    }
    return out;
  }

  getValidationStatus() {
    const counts = this.db.countSignalsAndTrades();
    return computeValidationStatus({
      rows: this.callouts.getRawValidationRows(),
      wallet: { ...this.wallet },
      risk: { ...this.risk },
      killSwitchTriggered: this.killSwitchTriggered,
      paused: this.paused,
      pauseReason: this.pauseReason,
      openPositionsCount: this.positions.size,
      closedTradesCount: counts.closedTradesCount,
      totalSignalsRecorded: counts.totalSignalsRecorded,
      skippedEntriesCount: counts.skippedEntriesCount
    });
  }

  getFreezeIntegrity() {
    return verifyFreezeIntegrity();
  }

  private recordPassiveCallout(
    symbol: string,
    source: ExchangeSource,
    candidate: NonNullable<ReturnType<typeof evaluateStrategyEntry>>,
    executionStatus: 'fired' | 'blocked',
    blockReason: string | null,
    quoteVolume24h: number,
    spreadBps: number,
    guard?: import('../shared/types').ExecutionGuardDecision | null
  ): void {
    try {
      const { tier, regime } = this.resolveTierAndRegime(
        symbol,
        source,
        quoteVolume24h,
        spreadBps,
        candidate.indicators.atrPct,
        candidate.regime
      );
      const resolvedGuard =
        guard ??
        this.executionGuard?.evaluate(
          symbol,
          candidate.side === 'long' ? 'long' : 'short',
          EXECUTION_GUARD_CONFIG.defaultRefNotionalUsd,
          false
        ) ??
        null;
      const publishedLiquidity = buildCalloutLiquiditySnapshot({
        spreadBps: Number.isFinite(spreadBps) ? spreadBps : resolvedGuard?.spreadBps ?? null,
        depth1PctUsd: this.whale.get(symbol, source)?.depth1PctUsd ?? null,
        quoteVolume24h,
        oppositeDepth50BpsUsd: resolvedGuard?.oppositeDepth50BpsUsd ?? null
      });
      this.callouts.recordCallout({
        symbol,
        source,
        tier,
        regime,
        rawRegime: candidate.regime,
        strategy: candidate.strategy,
        direction: candidate.side === 'long' ? 'long' : 'short',
        entryPrice: candidate.price,
        stopPrice: candidate.stopPrice,
        targetPrice: candidate.targetPrice,
        krutons: candidate.krutons,
        executionStatus,
        blockReason,
        reasoning: candidate.reasoning,
        guard: resolvedGuard,
        publishedLiquidity
      });
    } catch {
      // Passive measurement layer must never interrupt live trading
    }
  }

  getEngineStatus(): EngineStatus {
    return {
      paperOnly: true,
      running: true,
      paused: this.paused,
      pauseReason: this.pauseReason,
      killSwitchTriggered: this.killSwitchTriggered,
      startedAt: this.startedAt,
      uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
      lastLoopAt: this.lastLoopAt,
      backtestInProgress: this.backtestInProgress,
      feeds: this.feeds.getHealth()
    };
  }

  getSnapshot(): DashboardSnapshot {
    const avoided = {} as Record<StrategyId, MarketRegime[]>;
    for (const sid of STRATEGY_IDS) {
      avoided[sid] = this.strategyMeta[sid].avoidedRegimes as MarketRegime[];
    }
    return {
      paperOnly: true,
      engine: this.getEngineStatus(),
      wallet: { ...this.wallet },
      risk: { ...this.risk },
      strategies: this.buildStrategyStates(),
      positions: Array.from(this.positions.values()),
      scanner: this.scannerCache,
      recentSignals: this.db.loadSignals(60),
      recentTrades: this.db.loadTrades(250),
      equityCurve: this.db.loadEquityCurve(1000),
      learning: this.learning.buildLearningState(avoided),
      backtests: Array.from(this.backtests.values()),
      planner: {
        mode: this.plannerMode,
        correlationLimit: PLANNER_DEFAULTS.correlationLimit,
        clusterCorrelationThreshold: PLANNER_DEFAULTS.clusterCorrelationThreshold,
        maxClusterExposurePct: PLANNER_DEFAULTS.maxClusterExposurePct,
        lookbackDays: PLANNER_DEFAULTS.lookbackDays,
        validationSummary: this.plannerValidationSummary,
        decisions: this.plannerDecisions.slice(0, 60)
      },
      shadow: this.buildShadowState(),
      timestamp: Date.now()
    };
  }

  stop(): void {
    if (this.evalTimer) clearInterval(this.evalTimer);
    if (this.equityTimer) clearInterval(this.equityTimer);
    if (this.postExitTimer) clearInterval(this.postExitTimer);
    this.whale.stop();
    this.venueLiquidity.stop();
    this.executionGuard.stop();
    this.feeds.stop();
    this.db.persistNow();
  }
}
