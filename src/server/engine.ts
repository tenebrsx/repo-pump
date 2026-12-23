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
  checkDailySqueezeExit,
  checkDonchianExit,
  checkStrategyExit,
  DAILY_SQUEEZE_SPECS,
  DONCHIAN_R5_SPEC,
  evaluateBotDirection,
  evaluateDailySqueezeEntry,
  evaluateDonchianEntry,
  evaluateStrategyEntry,
  isDailySqueezeStrategy,
  isDonchianStrategy
} from './strategies';
import { WhaleTracker } from './whale';

const STRATEGY_IDS: StrategyId[] = ALL_STRATEGY_IDS;
const LEGACY_1H_STRATEGIES: StrategyId[] = ['mean_reversion', 'momentum_breakout', 'volatility_scanner'];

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

  private startedAt = Date.now();
  private lastLoopAt = Date.now();
  private paused = false;
  private pauseReason: string | null = null;
  private killSwitchTriggered = false;
  private backtestInProgress = false;

  private wallet!: WalletState;
  private risk!: RiskSettings;
  private positions = new Map<string, Position>();
  private strategyMeta: Record<StrategyId, PersistedStrategyMeta>;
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
    this.strategyMeta = this.loadOrInitStrategyMeta();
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

  private loadDonK50RevalResult(): {
    runAt: number;
    k50: {
      passAll: boolean;
      passReason: string;
      pAgg: BacktestMetrics;
      pIS: BacktestMetrics;
      pOOS: BacktestMetrics;
    };
  } | null {
    const file = path.resolve(process.cwd(), 'data/don_k80_reval_results.json');
    if (!fs.existsSync(file)) return null;
    try {
      const json = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        runAt?: string;
        results?: Array<{
          threshold: number;
          passAll: boolean;
          passReason: string;
          pAgg: BacktestMetrics;
          pIS: BacktestMetrics;
          pOOS: BacktestMetrics;
        }>;
      };
      const k50 = (json.results ?? []).find((r) => r.threshold === 50);
      if (!k50) return null;
      return { runAt: json.runAt ? Date.parse(json.runAt) : Date.now(), k50 };
    } catch (err) {
      console.warn('[engine] Could not load don_k80_reval_results.json:', (err as Error).message);
      return null;
    }
  }

  private loadOrInitStrategyMeta(): Record<StrategyId, PersistedStrategyMeta> {
    const saved = this.db.getStrategyStates();
    const risk = this.db.getRiskSettings();
    const validated = this.loadValidatedDailyBacktests();
    const k50Reval = this.loadK50RevalResults();
    const donK50 = this.loadDonK50RevalResult();
    const globalThreshold = 50;
    const minLiveThreshold = Math.max(globalThreshold, Math.min(risk.defaultKrutonsThreshold, globalThreshold));
    const out = {} as Record<StrategyId, PersistedStrategyMeta>;
    for (const sid of STRATEGY_IDS) {
      const isDaily = isDailySqueezeStrategy(sid);
      const isDon = isDonchianStrategy(sid);
      const vbt = validated.get(sid);
      const k50 = k50Reval?.byId.get(sid);
      if (isDon && donK50) {
        const passed = donK50.k50.passAll;
        out[sid] = {
          id: sid,
          userEnabled: saved[sid]?.userEnabled ?? true,
          backtestPassed: passed,
          backtestExpectancyPct: donK50.k50.pAgg.expectancyPct,
          backtestOosExpectancyPct: donK50.k50.pOOS.expectancyPct,
          autoPaused: !passed,
          autoPauseReason: passed
            ? null
            : `Auto-paused at Krutons ≥ 50: failed honest re-validation (${donK50.k50.passReason}).`,
          krutonsThreshold: minLiveThreshold,
          sizeMultiplier: saved[sid]?.sizeMultiplier ?? 1.0,
          avoidedRegimes: saved[sid]?.avoidedRegimes ?? [],
          lastBacktestAt: donK50.runAt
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

    // Restore persisted backtests & seed exact validated BACKTEST.md daily-squeeze reports
    for (const bt of this.db.loadBacktests()) {
      this.backtests.set(bt.strategy, bt);
    }
    const validatedDaily = this.loadValidatedDailyBacktests();
    for (const [sid, rep] of validatedDaily.entries()) {
      this.backtests.set(sid, rep);
      this.db.saveBacktest(rep);
    }
    const donK50 = this.loadDonK50RevalResult();
    if (donK50) {
      const donRep: StrategyBacktestReport = {
        strategy: DONCHIAN_R5_SPEC.id,
        strategyName: STRATEGY_META[DONCHIAN_R5_SPEC.id].name,
        runAt: donK50.runAt,
        feeRate: 0.001,
        slippageBps: 10,
        timeframe: '1h',
        daysRequested: 730,
        aggregate: donK50.k50.pAgg,
        inSample: donK50.k50.pIS,
        outOfSample: donK50.k50.pOOS,
        perCoin: [],
        enabledRecommendation: donK50.k50.passAll,
        reason: donK50.k50.passReason,
        equityCurve: []
      };
      this.backtests.set(DONCHIAN_R5_SPEC.id, donRep);
      this.db.saveBacktest(donRep);
    }
    this.db.saveStrategyStates(this.strategyMeta);

    // Wire live market events
    this.feeds.on('tick', (tick: TickerTick) => this.onTick(tick));
    this.feeds.on('kline', (kt: KlineTick) => this.onKline(kt));

    await this.feeds.start();
    this.whale.start(() => this.feeds.getWatchlist().map((w) => ({ symbol: w.symbol, source: w.source })));
    this.refreshScanner();

    // Run strategy evaluation + risk guard loop every 2.5 seconds
    this.evalTimer = setInterval(() => this.runEvaluationLoop(), 2500);
    // Record equity curve snapshot every 30 seconds
    this.equityTimer = setInterval(() => this.recordEquitySnapshot(), 30_000);
    // Update post-exit follow-ups every 60 seconds
    this.postExitTimer = setInterval(() => {
      this.learning.updatePostExitFollowUps((sym, src) => this.feeds.getTicker(sym, src)?.price ?? null);
    }, 60_000);

    // Run initial backtest in background only if legacy 1h reports don't exist yet
    if (LEGACY_1H_STRATEGIES.some((sid) => !this.backtests.has(sid))) {
      setTimeout(() => {
        void this.runAllBacktests(60);
      }, 2500);
    }

    const enabledIds = STRATEGY_IDS.filter((sid) => this.isStrategyActive(this.strategyMeta[sid]));
    const pausedDaily = DAILY_SQUEEZE_STRATEGIES.filter((sid) => !this.isStrategyActive(this.strategyMeta[sid]));
    const donState = this.strategyMeta[DONCHIAN_R5_SPEC.id];
    console.log(
      `[engine] Started PAPER-ONLY engine | Virtual wallet $${this.wallet.equity.toFixed(2)} | ${this.positions.size} open positions | ${this.feeds.getWatchlist().length} pairs`
    );
    console.log(
      `[engine] Live auto-entry Krutons threshold: >= ${this.risk.defaultKrutonsThreshold} | Donchian: ${DONCHIAN_R5_SPEC.id}=${donState.krutonsThreshold} (${this.isStrategyActive(donState) ? 'ENABLED' : 'PAUSED at K>=50'}) | daily-squeeze thresholds: ${DAILY_SQUEEZE_STRATEGIES.map((sid) => `${sid}=${this.strategyMeta[sid].krutonsThreshold}`).join(', ')}`
    );
    console.log(
      `[engine] ENABLED live strategies (${enabledIds.length}): ${enabledIds.join(', ') || 'NONE'}`
    );
    if (pausedDaily.length > 0) {
      console.log(
        `[engine] PAUSED daily-squeeze strategies at K>=50 (${pausedDaily.length}): ${pausedDaily.join(', ')}`
      );
    }
    if (!this.isStrategyActive(donState)) {
      console.log(`[engine] PAUSED Donchian (${DONCHIAN_R5_SPEC.id}): ${donState.autoPauseReason}`);
    }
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
        } else if (isDonchianStrategy(pos.strategy)) {
          const htf = this.feeds.getHtfCandles(pos.symbol, pos.source);
          const donCheck = checkDonchianExit({
            livePrice: tick.price,
            stopPrice: pos.stopPrice,
            highestPrice: pos.highestPrice,
            d1Candles: htf.d1,
            trailAtrMult: DONCHIAN_R5_SPEC.trailAtrMult
          });
          if (donCheck.nextStopPrice > pos.stopPrice) {
            pos.stopPrice = donCheck.nextStopPrice;
            this.db.upsertPosition(pos);
          }
          if (donCheck.shouldExit && donCheck.reason) {
            this.closePosition(pos.id, tick.price, donCheck.reason);
          } else if ((Date.now() - pos.entryTime) / 3_600_000 >= 1440) {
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
        const meta = this.strategyMeta[sid];
        if (!this.isStrategyActive(meta)) continue;

        let candidate: ReturnType<typeof evaluateStrategyEntry> = null;
        let threshold: number;

        if (isDonchianStrategy(sid)) {
          const htf = this.feeds.getHtfCandles(entry.symbol, entry.source);
          if (htf.d1.length < DONCHIAN_R5_SPEC.warmup) continue;
          candidate = evaluateDonchianEntry({
            d1Candles: htf.d1,
            livePrice: tick.price,
            indFallback: ind,
            weights
          });
          threshold = Math.max(this.risk.defaultKrutonsThreshold, meta.krutonsThreshold);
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

        if (candidate.krutons.total < threshold) {
          accepted = false;
          rejectReason = `Krutons ${candidate.krutons.total} below threshold ${threshold}`;
        } else if (meta.avoidedRegimes.includes(candidate.regime)) {
          accepted = false;
          rejectReason = `Regime ${candidate.regime} avoided by learning loop`;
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
          rejectReason
        };

        if (!accepted) {
          this.db.saveSignal(sigEvent);
          this.lastEntryAttempt.set(entry.symbol, Date.now());
          continue;
        }

        const clampedMult = clamp(meta.sizeMultiplier, 0.25, 1.0);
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
        this.openPaperPosition(pick.symbol, pick.source, pick.candidate, pick.sizeMultiplier);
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
          this.db.saveSignal({
            ...c.sigEvent,
            accepted: false,
            rejectReason: blockDec ? `Planner: ${blockDec.detail}` : 'Planner skipped lower-ranked setup'
          });
          this.lastEntryAttempt.set(c.symbol, Date.now());
        }
      }
    }

    this.emit('snapshot');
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

  private runAdaptiveLearning(): void {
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
      currentAvoidedRegimes: avoids
    });

    for (const adj of adjustments) {
      const m = this.strategyMeta[adj.strategy];
      m.krutonsThreshold = adj.newThreshold;
      m.sizeMultiplier = adj.newSizeMultiplier;
      m.avoidedRegimes = adj.avoidedRegimes;
      if (adj.shouldAutoPause && !m.autoPaused) {
        m.autoPaused = true;
        m.autoPauseReason = adj.autoPauseReason;
      }
    }
    this.db.saveStrategyStates(this.strategyMeta);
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
          let cand: ReturnType<typeof evaluateStrategyEntry> = null;
          let threshold: number;
          if (isDonchianStrategy(sid)) {
            if (htf.d1.length < DONCHIAN_R5_SPEC.warmup) continue;
            cand = evaluateDonchianEntry({
              d1Candles: htf.d1,
              livePrice: tick.price,
              indFallback: ind,
              weights
            });
            threshold = Math.max(this.risk.defaultKrutonsThreshold, this.strategyMeta[sid].krutonsThreshold);
          } else if (isDailySqueezeStrategy(sid)) {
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
        botDirection
      });
    }

    entries.sort((a, b) => b.opportunityScore - a.opportunityScore);
    this.scannerCache = entries;
  }

  private isStrategyActive(meta: PersistedStrategyMeta): boolean {
    return meta.userEnabled && meta.backtestPassed && !meta.autoPaused;
  }

  private getStrategyStatusReason(meta: PersistedStrategyMeta): string {
    if (!meta.userEnabled) return 'Paused manually by user.';
    if (meta.autoPaused) return meta.autoPauseReason ?? 'Auto-paused by learning loop.';
    if (!meta.backtestPassed) {
      return `Disabled: backtest did not prove positive expectancy net of fees/slippage (expectancy ${meta.backtestExpectancyPct.toFixed(3)}%, OOS ${meta.backtestOosExpectancyPct.toFixed(3)}%).`;
    }
    const thresh = Math.max(this.risk.defaultKrutonsThreshold, meta.krutonsThreshold);
    const kind = isDonchianStrategy(meta.id)
      ? 'live daily Donchian 20/10 + BB≤30 + EMA200, 2.5x ATR trail'
      : isDailySqueezeStrategy(meta.id)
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
        const meta = this.strategyMeta[sid];
        const name = STRATEGY_META[sid].name;
        let cand: ReturnType<typeof evaluateStrategyEntry> = null;
        let threshold: number;

        if (isDonchianStrategy(sid)) {
          if (candles1d.length < DONCHIAN_R5_SPEC.warmup) {
            checkedStrategies.push({ id: sid, name, status: `Insufficient 1d history (${candles1d.length}/${DONCHIAN_R5_SPEC.warmup} bars)` });
            continue;
          }
          cand = evaluateDonchianEntry({
            d1Candles: candles1d,
            livePrice: price,
            indFallback: ind,
            weights
          });
          threshold = Math.max(this.risk.defaultKrutonsThreshold, meta.krutonsThreshold);
        } else if (isDailySqueezeStrategy(sid)) {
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
      timestamp: Date.now()
    };
  }

  stop(): void {
    if (this.evalTimer) clearInterval(this.evalTimer);
    if (this.equityTimer) clearInterval(this.equityTimer);
    if (this.postExitTimer) clearInterval(this.postExitTimer);
    this.whale.stop();
    this.feeds.stop();
    this.db.persistNow();
  }
}
