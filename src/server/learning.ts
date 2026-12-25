import crypto from 'crypto';
import type {
  ClosedTrade,
  KrutonsBandStat,
  KrutonsWeights,
  LearningChangeLog,
  LearningState,
  LosingPatternStat,
  MarketRegime,
  RegimeStat,
  StrategyId,
  WeightChangeEntry
} from '../shared/types';
import {
  ALL_STRATEGY_IDS,
  DEFAULT_KRUTONS_WEIGHTS,
  LOSS_TAG_LABELS,
  REGIME_LABELS,
  STRATEGY_META
} from '../shared/types';
import { evaluateWeightsOnTrades } from './backtester';
import type { PaperDatabase } from './db';
import { clamp, round } from './indicators';
import { normalizeWeights } from './krutons';

const WEIGHT_KEYS: Array<keyof KrutonsWeights> = [
  'meanReversion',
  'momentumTrend',
  'volumeSurge',
  'volatilityRegime',
  'liquidity'
];

const STRATEGY_IDS: StrategyId[] = ALL_STRATEGY_IDS;
const ALL_REGIMES: MarketRegime[] = [
  'trending_up',
  'trending_down',
  'ranging',
  'high_volatility',
  'low_volume'
];

export interface StrategyAdaptiveAdjustment {
  strategy: StrategyId;
  newThreshold: number;
  newSizeMultiplier: number;
  shouldAutoPause: boolean;
  autoPauseReason: string | null;
  avoidedRegimes: MarketRegime[];
}

export class LearningEngine {
  private db: PaperDatabase;
  private minTradesForUpdate = 20;
  private maxWeightStepPct = 10;

  constructor(db: PaperDatabase) {
    this.db = db;
  }

  getWeights(): KrutonsWeights {
    const meta = this.db.getLearningMeta();
    return normalizeWeights(meta.currentWeights as unknown as KrutonsWeights);
  }

  isEnabled(): boolean {
    return this.db.getLearningMeta().enabled;
  }

  isFrozen(): boolean {
    return this.db.getLearningMeta().frozen;
  }

  setEnabled(enabled: boolean): void {
    const meta = this.db.getLearningMeta();
    meta.enabled = enabled;
    this.db.saveLearningMeta(meta);
    this.addChangelog({
      category: 'override',
      summary: enabled ? 'Learning turned ON by user' : 'Learning turned OFF by user',
      detail: enabled
        ? 'Self-learning evaluations will resume after new closed trades while keeping all hard risk limits unchanged.'
        : 'Adaptive weight, threshold, sizing, and regime updates are paused until re-enabled. Trade journaling continues.',
      applied: true
    });
  }

  setFrozen(frozen: boolean): void {
    const meta = this.db.getLearningMeta();
    meta.frozen = frozen;
    this.db.saveLearningMeta(meta);
    this.addChangelog({
      category: 'override',
      summary: frozen ? 'Krutons weights frozen by user' : 'Krutons weights unfrozen by user',
      detail: frozen
        ? 'Current Krutons component weights are locked and will not change automatically.'
        : 'Weights may adapt slowly (max ±10% per update, OOS validated) after 20+ closed trades.',
      applied: true
    });
  }

  resetLearning(): void {
    this.db.resetLearningTables();
    this.db.saveLearningMeta({
      enabled: true,
      frozen: false,
      lastUpdateAt: null,
      baselineWeights: { ...DEFAULT_KRUTONS_WEIGHTS },
      currentWeights: { ...DEFAULT_KRUTONS_WEIGHTS },
      closedTradesEvaluated: 0
    });
    const states = this.db.getStrategyStates();
    const baseThreshold = this.db.getRiskSettings().defaultKrutonsThreshold;
    for (const sid of STRATEGY_IDS) {
      if (states[sid]) {
        states[sid].krutonsThreshold = baseThreshold;
        states[sid].sizeMultiplier = 1.0;
        states[sid].avoidedRegimes = [];
        states[sid].autoPaused = false;
        states[sid].autoPauseReason = null;
      }
    }
    this.db.saveStrategyStates(states);
    this.addChangelog({
      category: 'reset',
      summary: 'Learning state reset to baseline',
      detail:
        'Weights, adaptive thresholds, sizing multipliers, regime filters, and changelog were reset. Trade journal history and hard risk limits are preserved.',
      applied: true
    });
  }

  /**
   * Post-trade automatic review tagging WHY a trade won or lost.
   */
  reviewClosedTrade(trade: ClosedTrade): {
    outcome: 'win' | 'loss' | 'breakeven';
    tags: string[];
    summary: string;
  } {
    const outcome: 'win' | 'loss' | 'breakeven' =
      trade.netPnl > 0.25 ? 'win' : trade.netPnl < -0.25 ? 'loss' : 'breakeven';
    const tags: string[] = [];

    if (outcome === 'loss') {
      if (
        trade.exitReason === 'stop_loss' &&
        (trade.postExit.movePct15m ?? 0) > 1.2 ||
        (trade.exitReason === 'stop_loss' && (trade.postExit.movePct1h ?? 0) > 1.8)
      ) {
        tags.push('stopped_then_reversed');
      }
      if (
        trade.krutons.total >= 70 &&
        (trade.indicators.volumeSurge < 1.15 || trade.indicators.quoteVolume24h < 2_500_000)
      ) {
        tags.push('krutons_low_volume_overconfident');
      }
      if (
        trade.strategy === 'mean_reversion' &&
        (trade.regime === 'trending_down' || trade.indicators.trendSlopePct < -2.0)
      ) {
        tags.push('mean_reversion_in_trend');
      }
      if (
        (trade.strategy === 'momentum_breakout' || trade.strategy === 'volatility_scanner') &&
        trade.exitReason === 'stop_loss' &&
        trade.holdingSeconds < 7200
      ) {
        tags.push('breakout_fakeout');
      }
      if (
        (trade.strategy === 'momentum_breakout' || trade.strategy === 'volatility_scanner') &&
        (trade.indicators.rsi >= 68 || trade.indicators.zScore >= 1.9)
      ) {
        tags.push('entry_too_late');
      }
      if (trade.regime === 'high_volatility' || trade.indicators.atrPct >= 3.2) {
        tags.push('high_volatility_whipsaw');
      }
      if (trade.grossPnl > 0 && trade.netPnl < 0) {
        tags.push('fee_slippage_drag');
      } else if (trade.totalFees + trade.totalSlippageUsd > Math.abs(trade.netPnl) * 0.45) {
        tags.push('fee_slippage_drag');
      }
      if (trade.exitReason === 'time_stop') {
        tags.push('time_stop_stagnant');
      }
      if (
        (trade.strategy === 'momentum_breakout' && trade.regime === 'ranging') ||
        (trade.strategy === 'mean_reversion' && trade.regime === 'high_volatility')
      ) {
        tags.push('regime_mismatch');
      }
      if (tags.length === 0) {
        tags.push('breakout_fakeout');
      }
    } else if (outcome === 'win') {
      if (
        (trade.exitReason === 'take_profit' || trade.exitReason === 'mean_revert' || trade.exitReason === 'trailing_stop') &&
        (trade.postExit.movePct1h ?? 0) > 2.5
      ) {
        tags.push('exit_too_early');
      }
    }

    let summary: string;
    if (outcome === 'win') {
      summary = `Won $${trade.netPnl.toFixed(2)} (${trade.netPnlPct >= 0 ? '+' : ''}${trade.netPnlPct.toFixed(2)}%) via ${trade.exitReason.replace('_', ' ')} in ${REGIME_LABELS[trade.regime]} regime.`;
      if (tags.includes('exit_too_early')) {
        summary += ` Post-exit kept climbing (+${trade.postExit.movePct1h?.toFixed(1)}% 1h later).`;
      }
    } else if (outcome === 'loss') {
      const readable = tags.map((t) => LOSS_TAG_LABELS[t] ?? t).join('; ');
      summary = `Lost $${Math.abs(trade.netPnl).toFixed(2)} (${trade.netPnlPct.toFixed(2)}%) — ${readable}.`;
    } else {
      summary = `Breakeven ($${trade.netPnl.toFixed(2)}) after fees/slippage.`;
    }

    return { outcome, tags, summary };
  }

  /**
   * Update post-exit price action for recently closed trades so we learn whether
   * price reversed after stops or kept rallying after exits.
   */
  updatePostExitFollowUps(getPrice: (symbol: string, source: ClosedTrade['source']) => number | null): number {
    const livePending = this.db.loadPendingPostExitTrades();
    const shadowPending =
      typeof this.db.loadPendingPostExitShadowTrades === 'function'
        ? this.db.loadPendingPostExitShadowTrades()
        : [];
    const pending = [...livePending, ...shadowPending];
    const now = Date.now();
    let updated = 0;

    for (const trade of pending) {
      const px = getPrice(trade.symbol, trade.source);
      if (!px || px <= 0) continue;
      const elapsedSec = (now - trade.exitTime) / 1000;
      let changed = false;

      if (elapsedSec >= 300 && trade.postExit.priceAfter5m == null) {
        trade.postExit.priceAfter5m = px;
        trade.postExit.movePct5m = round(((px - trade.rawExitPrice) / trade.rawExitPrice) * 100, 3);
        changed = true;
      }
      if (elapsedSec >= 900 && trade.postExit.priceAfter15m == null) {
        trade.postExit.priceAfter15m = px;
        trade.postExit.movePct15m = round(((px - trade.rawExitPrice) / trade.rawExitPrice) * 100, 3);
        changed = true;
      }
      if (elapsedSec >= 3600 && trade.postExit.priceAfter1h == null) {
        trade.postExit.priceAfter1h = px;
        trade.postExit.movePct1h = round(((px - trade.rawExitPrice) / trade.rawExitPrice) * 100, 3);
        const mv = trade.postExit.movePct1h;
        if (trade.outcome === 'loss' && mv > 1.0) trade.postExit.verdict = 'reversed';
        else if (trade.outcome === 'win' && mv > 1.0) trade.postExit.verdict = 'continued';
        else if (mv < -1.0) trade.postExit.verdict = trade.outcome === 'loss' ? 'continued' : 'reversed';
        else trade.postExit.verdict = 'flat';
        changed = true;
      }

      if (changed) {
        const rev = this.reviewClosedTrade(trade);
        trade.reviewTags = rev.tags;
        trade.reviewSummary = rev.summary;
        if (trade.isShadow) {
          this.db.saveShadowTrade(trade);
        } else {
          this.db.saveTrade(trade);
        }
        updated++;
      }
    }
    return updated;
  }

  /**
   * Called after every closed trade (or periodically). Performs guarded adaptive
   * updates strictly respecting:
   *  - Learning enabled & not frozen (human overrides)
   *  - Minimum 20 closed trades before weight updates
   *  - Max ±10% step per weight per update
   *  - Out-of-sample validation gate (discards overfit proposals)
   */
  runLearningCycle(params: {
    baseThreshold: number;
    currentThresholds: Record<StrategyId, number>;
    currentSizeMultipliers: Record<StrategyId, number>;
    currentAvoidedRegimes: Record<StrategyId, MarketRegime[]>;
    shadowOnly?: boolean;
  }): StrategyAdaptiveAdjustment[] {
    const meta = this.db.getLearningMeta();
    const allTrades =
      typeof this.db.loadAllJournalForLearningAsc === 'function'
        ? this.db.loadAllJournalForLearningAsc()
        : this.db.loadAllTradesAsc();
    meta.closedTradesEvaluated = allTrades.length;
    this.db.saveLearningMeta(meta);

    if (!meta.enabled) return [];

    // Recent window: last 100 trades OR last 14 days, whichever is larger
    const cutoff14d = Date.now() - 14 * 86400 * 1000;
    const byDate = allTrades.filter((t) => t.exitTime >= cutoff14d);
    const byCount = allTrades.slice(-100);
    const windowTrades = byDate.length >= byCount.length ? byDate : byCount;

    // 1. Adaptive Krutons weights (only if not frozen and >= 20 trades)
    if (!meta.frozen && windowTrades.length >= this.minTradesForUpdate) {
      this.tryUpdateKrutonsWeights(windowTrades, params.baseThreshold);
    }

    // 2. Adaptive thresholds, position sizing, auto-pause & regime avoidance per strategy
    const adjustments: StrategyAdaptiveAdjustment[] = [];
    for (const sid of STRATEGY_IDS) {
      const stratTrades = windowTrades.filter((t) => t.strategy === sid);
      const allStratTrades = allTrades.filter((t) => t.strategy === sid);
      const prevThreshold = params.currentThresholds[sid] ?? params.baseThreshold;
      const prevMult = params.currentSizeMultipliers[sid] ?? 1.0;
      const prevAvoid = params.currentAvoidedRegimes[sid] ?? [];

      let newThreshold = prevThreshold;
      let newSizeMultiplier = prevMult;
      let shouldAutoPause = false;
      let autoPauseReason: string | null = null;

      if (!params.shadowOnly && stratTrades.length >= 8) {
        const recent = stratTrades.slice(-20);
        const recentExp = recent.reduce((s, t) => s + t.netPnlPct, 0) / recent.length;

        if (recentExp < 0) {
          // Raise threshold slowly (max 90), cut size in half (floor 0.25)
          newThreshold = clamp(Math.round(prevThreshold + 3), params.baseThreshold, 90);
          newSizeMultiplier = round(clamp(prevMult * 0.5, 0.25, 1.0), 2);

          if (recent.length >= 20) {
            shouldAutoPause = true;
            autoPauseReason = `Auto-paused: last 20 trades had negative expectancy (${recentExp.toFixed(2)}%/trade). Re-enable only after a fresh backtest passes.`;
            this.addChangelog({
              category: 'auto_pause',
              strategy: sid,
              summary: `${STRATEGY_META[sid].name} auto-paused after negative streak`,
              detail: autoPauseReason,
              applied: true,
              outOfSampleExpectancyPct: round(recentExp, 3)
            });
          } else if (newThreshold !== prevThreshold || newSizeMultiplier !== prevMult) {
            this.addChangelog({
              category: 'sizing',
              strategy: sid,
              summary: `${STRATEGY_META[sid].name} tightened due to negative expectancy (${recentExp.toFixed(2)}%)`,
              detail: `Krutons threshold raised ${prevThreshold} → ${newThreshold} and size multiplier cut ${prevMult}x → ${newSizeMultiplier}x.`,
              applied: true,
              outOfSampleExpectancyPct: round(recentExp, 3)
            });
          }
        } else if (recentExp > 0.25 && (prevMult < 1.0 || prevThreshold > params.baseThreshold)) {
          // Gradually recover back toward baseline — NEVER exceeding 1.0x hard risk cap
          newThreshold = Math.max(params.baseThreshold, prevThreshold - 2);
          newSizeMultiplier = round(Math.min(1.0, prevMult + 0.25), 2);
          this.addChangelog({
            category: 'threshold',
            strategy: sid,
            summary: `${STRATEGY_META[sid].name} recovering after positive expectancy (+${recentExp.toFixed(2)}%)`,
            detail: `Threshold relaxed ${prevThreshold} → ${newThreshold}, size multiplier ${prevMult}x → ${newSizeMultiplier}x (capped at 1.0x hard limit).`,
            applied: true,
            outOfSampleExpectancyPct: round(recentExp, 3)
          });
        }
      }

      // 3. Regime avoidance per strategy
      const avoidedRegimes: MarketRegime[] = [];
      for (const reg of ALL_REGIMES) {
        const regTrades = allStratTrades.filter((t) => t.regime === reg);
        if (regTrades.length >= 4) {
          const exp = regTrades.reduce((s, t) => s + t.netPnlPct, 0) / regTrades.length;
          if (exp < -0.15) {
            avoidedRegimes.push(reg);
          }
        }
      }
      const addedRegimes = avoidedRegimes.filter((r) => !prevAvoid.includes(r));
      for (const r of addedRegimes) {
        const regTrades = allStratTrades.filter((t) => t.regime === r);
        const exp = regTrades.reduce((s, t) => s + t.netPnlPct, 0) / regTrades.length;
        this.addChangelog({
          category: 'regime',
          strategy: sid,
          summary: `Avoiding ${REGIME_LABELS[r]} regime for ${STRATEGY_META[sid].name}`,
          detail: `Own history shows ${regTrades.length} trades in ${REGIME_LABELS[r]} averaged ${exp.toFixed(2)}%/trade.`,
          applied: true
        });
      }

      adjustments.push({
        strategy: sid,
        newThreshold,
        newSizeMultiplier,
        shouldAutoPause,
        autoPauseReason,
        avoidedRegimes
      });
    }

    return adjustments;
  }

  private tryUpdateKrutonsWeights(windowTrades: ClosedTrade[], threshold: number): void {
    const meta = this.db.getLearningMeta();
    const current = normalizeWeights(meta.currentWeights as unknown as KrutonsWeights);

    // Split chronologically: first 65% in-sample, last 35% out-of-sample
    const sorted = [...windowTrades].sort((a, b) => a.exitTime - b.exitTime);
    const splitIdx = Math.floor(sorted.length * 0.65);
    const inSample = sorted.slice(0, splitIdx);
    if (inSample.length < 10) return;

    const wins = inSample.filter((t) => t.outcome === 'win');
    const losses = inSample.filter((t) => t.outcome === 'loss');
    if (wins.length === 0 || losses.length === 0) return;

    // Compare mean component score in wins vs losses to derive gentle shift
    const candidateRaw: KrutonsWeights = { ...current };
    const deltas: string[] = [];
    for (const k of WEIGHT_KEYS) {
      const avgWin = wins.reduce((s, t) => s + t.krutons.components[k], 0) / wins.length;
      const avgLoss = losses.reduce((s, t) => s + t.krutons.components[k], 0) / losses.length;
      const diff = (avgWin - avgLoss) / 100; // typically -0.3 .. +0.3
      // Strictly cap per-update movement at ±10% relative to current weight
      const stepFactor = clamp(diff * 0.35, -this.maxWeightStepPct / 100, this.maxWeightStepPct / 100);
      candidateRaw[k] = current[k] * (1 + stepFactor);
      if (Math.abs(stepFactor) > 0.01) {
        deltas.push(`${k} ${stepFactor >= 0 ? '+' : ''}${(stepFactor * 100).toFixed(1)}%`);
      }
    }

    const proposed = normalizeWeights(candidateRaw);
    const baseEval = evaluateWeightsOnTrades(sorted, current, Math.min(threshold, 65));
    const propEval = evaluateWeightsOnTrades(sorted, proposed, Math.min(threshold, 65));

    const improvedOos =
      propEval.oosCount >= 2 && propEval.outOfSampleExpectancyPct >= baseEval.outOfSampleExpectancyPct;

    const entry: WeightChangeEntry = {
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      weights: proposed,
      previousWeights: current,
      sampleSize: sorted.length,
      inSampleExpectancyPct: propEval.inSampleExpectancyPct,
      outOfSampleExpectancyPct: propEval.outOfSampleExpectancyPct,
      applied: improvedOos,
      reason: improvedOos
        ? `Validated OOS (${baseEval.outOfSampleExpectancyPct.toFixed(3)}% → ${propEval.outOfSampleExpectancyPct.toFixed(3)}%/trade). Adjustments: ${deltas.join(', ') || 'minimal drift'}.`
        : `Discarded (anti-overfit gate): OOS expectancy did not improve (${baseEval.outOfSampleExpectancyPct.toFixed(3)}% → ${propEval.outOfSampleExpectancyPct.toFixed(3)}%/trade).`
    };

    this.db.saveWeightHistory(entry);

    if (improvedOos) {
      meta.currentWeights = { ...proposed };
      meta.lastUpdateAt = Date.now();
      this.db.saveLearningMeta(meta);
      this.addChangelog({
        category: 'weights',
        summary: 'Adaptive Krutons weights updated',
        detail: entry.reason,
        applied: true,
        inSampleExpectancyPct: propEval.inSampleExpectancyPct,
        outOfSampleExpectancyPct: propEval.outOfSampleExpectancyPct
      });
    } else {
      this.addChangelog({
        category: 'discarded',
        summary: 'Proposed Krutons weight update discarded (OOS check)',
        detail: entry.reason,
        applied: false,
        inSampleExpectancyPct: propEval.inSampleExpectancyPct,
        outOfSampleExpectancyPct: propEval.outOfSampleExpectancyPct
      });
    }
  }

  addChangelog(input: Omit<LearningChangeLog, 'id' | 'timestamp'>): void {
    this.db.saveChangelog({
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      ...input
    });
  }

  buildLearningState(avoidedByStrategy: Record<StrategyId, MarketRegime[]>): LearningState {
    const meta = this.db.getLearningMeta();
    const trades =
      typeof this.db.loadAllJournalForLearningAsc === 'function'
        ? this.db.loadAllJournalForLearningAsc()
        : this.db.loadAllTradesAsc();

    // 1. Krutons accuracy by band
    const bandDefs: Array<{
      band: KrutonsBandStat['band'];
      tier: KrutonsBandStat['tier'];
      min: number;
      max: number;
    }> = [
      { band: '0-39', tier: 'Low', min: 0, max: 39.99 },
      { band: '40-69', tier: 'Medium', min: 40, max: 69.99 },
      { band: '70-89', tier: 'High', min: 70, max: 89.99 },
      { band: '90-100', tier: 'Extreme', min: 90, max: 100.1 }
    ];
    const bandStats: KrutonsBandStat[] = bandDefs.map((d) => {
      const subset = trades.filter((t) => t.krutons.total >= d.min && t.krutons.total <= d.max);
      const wins = subset.filter((t) => t.outcome === 'win').length;
      const exp = subset.length > 0 ? subset.reduce((s, t) => s + t.netPnlPct, 0) / subset.length : 0;
      const avgUsd = subset.length > 0 ? subset.reduce((s, t) => s + t.netPnl, 0) / subset.length : 0;
      return {
        band: d.band,
        tier: d.tier,
        trades: subset.length,
        wins,
        winRate: subset.length > 0 ? round(wins / subset.length, 4) : 0,
        expectancyPct: round(exp, 3),
        avgPnlUsd: round(avgUsd, 2)
      };
    });

    // 2. Top losing patterns
    const lossTrades = trades.filter((t) => t.outcome === 'loss');
    const tagMap = new Map<string, { count: number; totalLoss: number }>();
    for (const t of lossTrades) {
      for (const tag of t.reviewTags) {
        const cur = tagMap.get(tag) ?? { count: 0, totalLoss: 0 };
        cur.count++;
        cur.totalLoss += Math.abs(t.netPnl);
        tagMap.set(tag, cur);
      }
    }
    const topLosingPatterns: LosingPatternStat[] = Array.from(tagMap.entries())
      .map(([tag, v]) => ({
        tag,
        label: LOSS_TAG_LABELS[tag] ?? tag,
        count: v.count,
        totalLossUsd: round(v.totalLoss, 2),
        avgLossUsd: round(v.count > 0 ? v.totalLoss / v.count : 0, 2),
        sharePct: lossTrades.length > 0 ? round((v.count / lossTrades.length) * 100, 1) : 0
      }))
      .sort((a, b) => b.count - a.count || b.totalLossUsd - a.totalLossUsd);

    // 3. Regime stats per strategy
    const regimeStats: RegimeStat[] = [];
    for (const sid of STRATEGY_IDS) {
      for (const reg of ALL_REGIMES) {
        const subset = trades.filter((t) => t.strategy === sid && t.regime === reg);
        if (subset.length === 0) continue;
        const wins = subset.filter((t) => t.outcome === 'win').length;
        const exp = subset.reduce((s, t) => s + t.netPnlPct, 0) / subset.length;
        const netPnlUsd = subset.reduce((s, t) => s + t.netPnl, 0);
        regimeStats.push({
          strategy: sid,
          regime: reg,
          trades: subset.length,
          wins,
          winRate: round(wins / subset.length, 4),
          expectancyPct: round(exp, 3),
          netPnlUsd: round(netPnlUsd, 2),
          avoided: (avoidedByStrategy[sid] ?? []).includes(reg)
        });
      }
    }

    // 4. Best / worst strategies
    const ranked = STRATEGY_IDS.map((sid) => {
      const sub = trades.filter((t) => t.strategy === sid);
      const exp = sub.length > 0 ? sub.reduce((s, t) => s + t.netPnlPct, 0) / sub.length : 0;
      return { id: sid, expectancyPct: round(exp, 3), trades: sub.length };
    }).filter((x) => x.trades > 0);
    ranked.sort((a, b) => b.expectancyPct - a.expectancyPct);

    return {
      enabled: meta.enabled,
      frozen: meta.frozen,
      minTradesForUpdate: this.minTradesForUpdate,
      maxWeightStepPct: this.maxWeightStepPct,
      closedTradesEvaluated: trades.length,
      lastUpdateAt: meta.lastUpdateAt,
      baselineWeights: normalizeWeights(meta.baselineWeights as unknown as KrutonsWeights),
      currentWeights: normalizeWeights(meta.currentWeights as unknown as KrutonsWeights),
      weightHistory: this.db.loadWeightHistory(60),
      changelog: this.db.loadChangelog(100),
      regimeStats,
      bandStats,
      topLosingPatterns,
      bestStrategy: ranked.length > 0 ? ranked[0] : null,
      worstStrategy: ranked.length > 1 ? ranked[ranked.length - 1] : null
    };
  }
}
