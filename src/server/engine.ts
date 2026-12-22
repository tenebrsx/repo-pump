import crypto from 'crypto';
import EventEmitter from 'events';
import type {
  BacktestMetrics,
  ClosedTrade,
  DashboardSnapshot,
  EngineStatus,
  ExchangeSource,
  ExitReason,
  MarketRegime,
  Position,
  RiskSettings,
  ScannerEntry,
  SignalEvent,
  StrategyBacktestReport,
  StrategyId,
  StrategyRuntimeState,
  WalletState
} from '../shared/types';
import {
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
import { checkStrategyExit, evaluateStrategyEntry } from './strategies';
import { WhaleTracker } from './whale';

const STRATEGY_IDS: StrategyId[] = ['mean_reversion', 'momentum_breakout', 'volatility_scanner'];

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

  private loadOrInitStrategyMeta(): Record<StrategyId, PersistedStrategyMeta> {
    const saved = this.db.getStrategyStates();
    const risk = this.db.getRiskSettings();
    const out = {} as Record<StrategyId, PersistedStrategyMeta>;
    for (const sid of STRATEGY_IDS) {
      out[sid] = saved[sid] ?? {
        id: sid,
        userEnabled: true,
        backtestPassed: false, // Must prove positive expectancy first!
        backtestExpectancyPct: 0,
        backtestOosExpectancyPct: 0,
        autoPaused: false,
        autoPauseReason: null,
        krutonsThreshold: risk.defaultKrutonsThreshold,
        sizeMultiplier: 1.0,
        avoidedRegimes: [],
        lastBacktestAt: null
      };
    }
    return out;
  }

  async init(): Promise<void> {
    if (this.paperOnly !== true) {
      throw new Error('SAFETY VIOLATION: Engine is hard-coded PAPER_ONLY.');
    }

    this.risk = this.enforceHardRiskLimits(this.db.getRiskSettings());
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

    // Restore persisted backtests
    for (const bt of this.db.loadBacktests()) {
      this.backtests.set(bt.strategy, bt);
    }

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

    // Run initial backtest in background if none exist yet so strategies prove themselves immediately
    if (this.backtests.size < STRATEGY_IDS.length) {
      setTimeout(() => {
        void this.runAllBacktests(45);
      }, 2500);
    }

    console.log(
      `[engine] Started PAPER-ONLY engine | Virtual wallet $${this.wallet.equity.toFixed(2)} | ${this.positions.size} open positions | ${this.feeds.getWatchlist().length} pairs`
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

        // Instant stop / target check on every tick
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

    for (const entry of this.scannerCache) {
      if (this.positions.size >= this.risk.maxConcurrentPositions) break;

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

        const liveParams =
          sid === 'mean_reversion'
            ? { allowMajors: false, rangingOnly: true, profileMode: 'tiered' as const }
            : sid === 'momentum_breakout'
              ? { profileMode: 'tiered' as const, requireStrictTrend: true }
              : { profileMode: 'tiered' as const };
        const candidate = evaluateStrategyEntry(sid, ind, candles, weights, {
          symbol: entry.symbol,
          params: liveParams
        });
        if (!candidate) continue;

        const threshold = Math.max(this.risk.defaultKrutonsThreshold, meta.krutonsThreshold);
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
        this.db.saveSignal(sigEvent);
        this.lastEntryAttempt.set(entry.symbol, Date.now());

        if (accepted) {
          this.openPaperPosition(entry.symbol, entry.source, candidate, meta.sizeMultiplier);
          break;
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
      let krutons = scoreKrutons(
        ind ?? {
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
        },
        weights
      );

      let bestStrategy: StrategyId | null = null;
      let signalReady = false;
      if (ind) {
        regime = detectRegime(ind);
        let bestScore = krutons.total;
        for (const sid of STRATEGY_IDS) {
          const liveParams =
            sid === 'mean_reversion'
              ? { allowMajors: false, rangingOnly: true, profileMode: 'tiered' as const }
              : { profileMode: 'tiered' as const };
          const cand = evaluateStrategyEntry(sid, ind, candles, weights, {
            symbol: w.symbol,
            params: liveParams
          });
          if (cand && cand.krutons.total >= bestScore - 2) {
            bestScore = cand.krutons.total;
            krutons = cand.krutons;
            bestStrategy = sid;
            const threshold = Math.max(
              this.risk.defaultKrutonsThreshold,
              this.strategyMeta[sid].krutonsThreshold
            );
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
        whale: this.whale.get(w.symbol, w.source)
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
    return `Active: passed backtest (+${meta.backtestExpectancyPct.toFixed(3)}%/trade, OOS +${meta.backtestOosExpectancyPct.toFixed(3)}%). Krutons ≥ ${Math.max(this.risk.defaultKrutonsThreshold, meta.krutonsThreshold)}.`;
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

      for (const sid of STRATEGY_IDS) {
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
    // Sync base threshold up if raised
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
