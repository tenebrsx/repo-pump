export const PAPER_ONLY = true as const;

export type ExchangeSource = 'binance' | 'mexc';
export type Timeframe = '1m' | '5m' | '15m' | '1h';
export type StrategyId =
  | 'mean_reversion'
  | 'momentum_breakout'
  | 'volatility_scanner'
  | 'squeeze_1d_bb30_atr25'
  | 'scan_squeeze_vol_1d_125'
  | 'scan_squeeze_vol_1d_150'
  | 'squeeze_conf_1d_4h_uptrend'
  | 'squeeze_conf_1d_4h_up_vol'
  | 'rs_r9_fix6_top2'
  | 'vwap_r7_reclaim_trail30_btc_up'
  | 'don_r5_1d_20_10_bb_ema200';
export type MarketRegime =
  | 'trending_up'
  | 'trending_down'
  | 'ranging'
  | 'high_volatility'
  | 'low_volume';

export type KrutonsTier = 'Low' | 'Medium' | 'High' | 'Extreme';

export interface KrutonsComponents {
  meanReversion: number; // 0-100
  momentumTrend: number; // 0-100
  volumeSurge: number; // 0-100
  volatilityRegime: number; // 0-100
  liquidity: number; // 0-100
}

export interface KrutonsWeights {
  meanReversion: number;
  momentumTrend: number;
  volumeSurge: number;
  volatilityRegime: number;
  liquidity: number;
}

export interface KrutonsScore {
  total: number; // 0-100
  tier: KrutonsTier;
  components: KrutonsComponents;
  weightsUsed: KrutonsWeights;
}

export interface Candle {
  time: number; // Unix seconds
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quoteVolume?: number;
  closed?: boolean;
}

export interface IndicatorSnapshot {
  price: number;
  zScore: number;
  rsi: number;
  volumeSurge: number;
  ema20: number;
  ema50: number;
  ema200: number;
  atr: number;
  atrPct: number;
  bbUpper: number;
  bbMiddle: number;
  bbLower: number;
  bbWidthPct: number;
  vwap: number;
  high20: number;
  low20: number;
  spreadBps: number;
  quoteVolume24h: number;
  depth1PctUsd?: number;
  priceChange24h: number;
  trendSlopePct: number;
}

export interface FeedHealth {
  source: ExchangeSource;
  status: 'connected' | 'reconnecting' | 'stale' | 'disconnected';
  lastTickAt: number | null;
  latencyMs: number | null;
  symbolsLive: number;
  reconnectCount: number;
  lastError: string | null;
  lastGoodRefreshAt?: number | null;
  refreshFailed?: boolean;
  lastRefreshError?: string | null;
}

export interface WhaleActivity {
  wallSide: 'bid' | 'ask' | 'none';
  wallPrice: number | null;
  wallMultiple: number;
  wallPersistent: boolean;
  spoofCount: number;
  takerImbalance1h: number; // -1..+1
  takerImbalance4h: number; // -1..+1
  bigTradeCount: number;
  bigBuyCount: number;
  bigSellCount: number;
  score: number; // informational 0-100 (NOT in Krutons score — see BACKTEST.md A/B)
  depth1PctUsd?: number; // spoof-aware bid+ask notional within ±1% of mid-price
  rawDepth1PctUsd?: number; // raw bid+ask notional within ±1% before spoof exclusion
  spoofExcludedUsd?: number; // unconfirmed/vanishing wall notional excluded
  updatedAt: number;
}

export interface BotDirectionReadout {
  direction: 'LONG' | 'SHORT' | 'NONE';
  label: 'LONG' | 'SHORT' | 'No direction';
  beta: true;
  validated: boolean;
  basis: string;
  entryPrice: number | null;
  stopPrice: number | null;
  targetPrice: number | null;
  stopDistPct: number | null;
  expectedR: number | null;
  krutonsBias: string;
  upperBand: number | null;
  lowerBand: number | null;
  midBand: number | null;
  compressed: boolean;
  reasoning: string;
}

export interface ScannerEntry {
  symbol: string;
  source: ExchangeSource;
  isMajor: boolean;
  price: number;
  prevPrice: number;
  priceChange24h: number;
  quoteVolume24h: number;
  volumeSurge: number;
  atrPct: number;
  spreadBps: number;
  regime: MarketRegime;
  opportunityScore: number;
  krutons: KrutonsScore;
  bestStrategy: StrategyId | null;
  signalReady: boolean;
  lastTickAt: number;
  bid?: number;
  ask?: number;
  whale?: WhaleActivity | null;
  botDirection?: BotDirectionReadout | null;
  guard?: ExecutionGuardDecision | null;
}

export interface SignalEvent {
  id: string;
  timestamp: number;
  symbol: string;
  source: ExchangeSource;
  strategy: StrategyId;
  side: 'long';
  price: number;
  stopPrice: number;
  targetPrice: number;
  regime: MarketRegime;
  krutons: KrutonsScore;
  indicators: IndicatorSnapshot;
  reasoning: string;
  accepted: boolean;
  rejectReason?: string;
  guard?: ExecutionGuardDecision | null;
}

export interface Position {
  id: string;
  symbol: string;
  source: ExchangeSource;
  strategy: StrategyId;
  side: 'long';
  entryTime: number;
  entryPrice: number; // Fill price incl. slippage
  rawEntryPrice: number;
  currentPrice: number;
  qty: number;
  notional: number;
  entryFee: number;
  entrySlippageUsd: number;
  stopPrice: number;
  targetPrice: number;
  highestPrice: number;
  unrealizedPnl: number;
  unrealizedPnlPct: number;
  krutons: KrutonsScore;
  indicators: IndicatorSnapshot;
  regime: MarketRegime;
  reasoning: string;
  sizeMultiplier: number;
}

export type ExitReason =
  | 'stop_loss'
  | 'take_profit'
  | 'mean_revert'
  | 'trailing_stop'
  | 'time_stop'
  | 'kill_switch'
  | 'manual_close';

export interface PostExitFollowUp {
  priceAfter5m?: number | null;
  priceAfter15m?: number | null;
  priceAfter1h?: number | null;
  movePct5m?: number | null;
  movePct15m?: number | null;
  movePct1h?: number | null;
  verdict: 'pending' | 'continued' | 'reversed' | 'flat';
}

export interface ClosedTrade {
  id: string;
  symbol: string;
  source: ExchangeSource;
  strategy: StrategyId;
  side: 'long';
  entryTime: number;
  exitTime: number;
  holdingSeconds: number;
  rawEntryPrice: number;
  entryPrice: number;
  rawExitPrice: number;
  exitPrice: number;
  qty: number;
  notional: number;
  entryFee: number;
  exitFee: number;
  totalFees: number;
  entrySlippageUsd: number;
  exitSlippageUsd: number;
  totalSlippageUsd: number;
  grossPnl: number;
  netPnl: number;
  netPnlPct: number;
  stopPrice: number;
  targetPrice: number;
  exitReason: ExitReason;
  krutons: KrutonsScore;
  indicators: IndicatorSnapshot;
  regime: MarketRegime;
  reasoning: string;
  outcome: 'win' | 'loss' | 'breakeven';
  reviewTags: string[];
  reviewSummary: string;
  postExit: PostExitFollowUp;
  isShadow?: boolean;
}

export interface BacktestMetrics {
  trades: number;
  wins: number;
  losses: number;
  winRate: number; // 0-1
  totalReturnPct: number;
  totalReturnUsd: number;
  expectancyUsd: number;
  expectancyPct: number;
  profitFactor: number;
  maxDrawdownPct: number;
  sharpe: number;
  avgHoldingHours: number;
  feesPaidUsd: number;
  slippagePaidUsd: number;
}

export interface CoinBacktestResult {
  symbol: string;
  source: ExchangeSource;
  candles: number;
  timeframe: Timeframe;
  daysCovered: number;
  metrics: BacktestMetrics;
  inSample: BacktestMetrics;
  outOfSample: BacktestMetrics;
}

export interface StrategyBacktestReport {
  strategy: StrategyId;
  strategyName: string;
  runAt: number;
  feeRate: number;
  slippageBps: number;
  timeframe: Timeframe;
  daysRequested: number;
  aggregate: BacktestMetrics;
  inSample: BacktestMetrics;
  outOfSample: BacktestMetrics;
  perCoin: CoinBacktestResult[];
  enabledRecommendation: boolean;
  reason: string;
  equityCurve: Array<{ time: number; equity: number }>;
}

export interface StrategyRuntimeState {
  id: StrategyId;
  name: string;
  description: string;
  userEnabled: boolean;
  backtestPassed: boolean;
  backtestExpectancyPct: number;
  backtestOosExpectancyPct: number;
  autoPaused: boolean;
  autoPauseReason: string | null;
  active: boolean;
  statusReason: string;
  krutonsThreshold: number; // Base or adaptive
  sizeMultiplier: number; // 0.25..1.0 (never > 1.0 hard cap)
  avoidedRegimes: MarketRegime[];
  liveStats: BacktestMetrics;
  backtestStats: BacktestMetrics | null;
  lastBacktestAt: number | null;
}

export interface RiskSettings {
  startingBalance: number;
  maxRiskPerTradePct: number; // default 2
  maxConcurrentPositions: number; // default 5
  maxAllocationPerCoinPct: number; // default 25
  maxDailyLossPct: number; // default 5
  maxDrawdownKillPct: number; // default 15
  feeRatePct: number; // default 0.1 (% per side)
  slippageBps: number; // default 10 (0.10% per side)
  defaultKrutonsThreshold: number; // default 50
  maxHoldHours: number; // default 24
  customWatchlist: string[]; // optional pinned symbols
}

export interface WalletState {
  paperOnly: true;
  startingBalance: number;
  cash: number;
  equity: number;
  peakEquity: number;
  drawdownPct: number;
  dayStartEquity: number;
  dayKey: string;
  dailyPnlUsd: number;
  dailyPnlPct: number;
  realizedPnlUsd: number;
  unrealizedPnlUsd: number;
  totalFeesUsd: number;
  totalSlippageUsd: number;
  usedMarginUsd: number;
}

export interface WeightChangeEntry {
  id: string;
  timestamp: number;
  weights: KrutonsWeights;
  previousWeights: KrutonsWeights;
  sampleSize: number;
  inSampleExpectancyPct: number;
  outOfSampleExpectancyPct: number;
  applied: boolean;
  reason: string;
}

export interface LearningChangeLog {
  id: string;
  timestamp: number;
  category:
    | 'weights'
    | 'threshold'
    | 'sizing'
    | 'auto_pause'
    | 'auto_resume'
    | 'regime'
    | 'discarded'
    | 'override'
    | 'reset';
  strategy?: StrategyId;
  summary: string;
  detail: string;
  applied: boolean;
  inSampleExpectancyPct?: number;
  outOfSampleExpectancyPct?: number;
}

export interface RegimeStat {
  strategy: StrategyId;
  regime: MarketRegime;
  trades: number;
  wins: number;
  winRate: number;
  expectancyPct: number;
  netPnlUsd: number;
  avoided: boolean;
}

export interface KrutonsBandStat {
  band: '0-39' | '40-69' | '70-89' | '90-100';
  tier: KrutonsTier;
  trades: number;
  wins: number;
  winRate: number;
  expectancyPct: number;
  avgPnlUsd: number;
}

export interface LosingPatternStat {
  tag: string;
  label: string;
  count: number;
  totalLossUsd: number;
  avgLossUsd: number;
  sharePct: number;
}

export interface LearningState {
  enabled: boolean;
  frozen: boolean;
  minTradesForUpdate: number; // 20
  maxWeightStepPct: number; // 10
  closedTradesEvaluated: number;
  lastUpdateAt: number | null;
  baselineWeights: KrutonsWeights;
  currentWeights: KrutonsWeights;
  weightHistory: WeightChangeEntry[];
  changelog: LearningChangeLog[];
  regimeStats: RegimeStat[];
  bandStats: KrutonsBandStat[];
  topLosingPatterns: LosingPatternStat[];
  bestStrategy: { id: StrategyId; expectancyPct: number; trades: number } | null;
  worstStrategy: { id: StrategyId; expectancyPct: number; trades: number } | null;
}

export interface EngineStatus {
  paperOnly: true;
  running: boolean;
  paused: boolean;
  pauseReason: string | null;
  killSwitchTriggered: boolean;
  startedAt: number;
  uptimeSeconds: number;
  lastLoopAt: number;
  backtestInProgress: boolean;
  feeds: FeedHealth[];
}

export interface TokenPositionCalc {
  hasSetup: boolean;
  strategy: StrategyId | null;
  strategyName: string | null;
  side: 'long' | null;
  reasoning: string;
  entryPrice: number | null;
  stopPrice: number | null;
  targetPrice: number | null;
  stopDistPct: number | null;
  expectedR: number | null;
  krutonsThreshold: number | null;
  sizeUsd: number | null;
  qty: number | null;
  riskUsd: number | null;
  riskPctOfEquity: number | null;
  maxRiskCapUsd: number;
  maxAllocCapUsd: number;
  estimatedEntryFeeUsd: number | null;
  estimatedSlippageUsd: number | null;
  cappedBy: 'risk_2pct' | 'alloc_25pct' | 'available_cash' | 'below_min' | null;
  sizeMultiplier: number;
  exitNote: string | null;
  checkedStrategies: Array<{ id: StrategyId; name: string; status: string }>;
}

export interface TokenInspectResult {
  query: string;
  symbol: string;
  source: ExchangeSource;
  origin: 'watchlist' | 'on_demand';
  originLabel: 'Live watchlist' | 'Fetched on demand';
  price: number;
  priceChange24h: number;
  quoteVolume24h: number;
  spreadBps: number;
  atr: number;
  atrPct: number;
  volumeSurge: number;
  regime: MarketRegime;
  krutons: KrutonsScore;
  whale: WhaleActivity | null;
  whaleSingleSnapshot: boolean;
  botDirection?: BotDirectionReadout | null;
  lowLiquidity: boolean;
  liquidityReasons: string[];
  setup: TokenPositionCalc;
  bestStrategy: StrategyId | null;
  signalReady: boolean;
  fetchedAt: number;
  equitySnapshotUsd: number;
  cashSnapshotUsd: number;
  paperOnly: true;
}

export interface PlannerDecision {
  id: string;
  timestamp: number;
  action: 'picked' | 'picked_over' | 'blocked_correlation' | 'blocked_cluster_cap' | 'slot_capped';
  symbol: string;
  strategy: StrategyId;
  competingStrategies?: StrategyId[];
  evScore: number;
  krutons: number;
  expectancyPct: number;
  correlatedWith?: string;
  correlation?: number;
  detail: string;
}

export interface PlannerState {
  mode: 'enforce' | 'display_only';
  correlationLimit: number; // default 0.8
  clusterCorrelationThreshold: number; // default 0.7
  maxClusterExposurePct: number; // default 35
  lookbackDays: number; // default 30
  validationSummary: string;
  decisions: PlannerDecision[];
}

export interface ShadowPosition {
  id: string;
  symbol: string;
  source: ExchangeSource;
  strategy: StrategyId;
  side: 'long';
  entryTime: number;
  entryPrice: number;
  rawEntryPrice: number;
  currentPrice: number;
  qty: number;
  notional: number;
  entryFee: number;
  entrySlippageUsd: number;
  stopPrice: number;
  targetPrice: number;
  highestPrice: number;
  unrealizedPnl: number;
  unrealizedPnlPct: number;
  krutons: KrutonsScore;
  indicators: IndicatorSnapshot;
  regime: MarketRegime;
  reasoning: string;
  isShadow: true;
}

export interface ShadowStrategySummary {
  strategy: StrategyId;
  name: string;
  openCount: number;
  closedCount: number;
  wins: number;
  winRate: number;
  expectancyPct: number;
  netPnlUsd: number;
}

export interface ShadowState {
  enabled: true;
  minNotionalUsd: number;
  openPositions: ShadowPosition[];
  recentTrades: ClosedTrade[];
  totalClosedTrades: number;
  totalNetPnlUsd: number;
  byStrategy: ShadowStrategySummary[];
  note: string;
}

export interface DashboardSnapshot {
  paperOnly: true;
  engine: EngineStatus;
  wallet: WalletState;
  risk: RiskSettings;
  strategies: StrategyRuntimeState[];
  positions: Position[];
  scanner: ScannerEntry[];
  recentSignals: SignalEvent[];
  recentTrades: ClosedTrade[];
  equityCurve: Array<{ time: number; equity: number }>;
  learning: LearningState;
  backtests: StrategyBacktestReport[];
  planner?: PlannerState;
  shadow?: ShadowState;
  timestamp: number;
}

export const ALL_STRATEGY_IDS: StrategyId[] = [
  'scan_squeeze_vol_1d_125',
  'rs_r9_fix6_top2',
  'vwap_r7_reclaim_trail30_btc_up',
  'squeeze_conf_1d_4h_uptrend',
  'squeeze_1d_bb30_atr25',
  'squeeze_conf_1d_4h_up_vol',
  'scan_squeeze_vol_1d_150',
  'mean_reversion',
  'momentum_breakout',
  'volatility_scanner'
];

export const DAILY_SQUEEZE_STRATEGIES: StrategyId[] = [
  'squeeze_conf_1d_4h_uptrend',
  'squeeze_1d_bb30_atr25',
  'squeeze_conf_1d_4h_up_vol',
  'scan_squeeze_vol_1d_125',
  'scan_squeeze_vol_1d_150'
];

export const STRATEGY_META: Record<StrategyId, { name: string; description: string }> = {
  mean_reversion: {
    name: 'Mean reversion (1h legacy)',
    description:
      'Legacy 1h z-score dip buyer (hard-paused on majors, ranging only). Kept disabled because net expectancy failed the locked gate.'
  },
  momentum_breakout: {
    name: 'Momentum breakout (1h legacy)',
    description:
      'Legacy 1h high-volume breakout above 20-bar range & VWAP. Kept disabled because net expectancy failed the locked gate.'
  },
  volatility_scanner: {
    name: 'Volatility scanner (1h legacy)',
    description:
      'Legacy 1h momentum-chasing scanner. Kept disabled because net expectancy failed the locked gate.'
  },
  squeeze_1d_bb30_atr25: {
    name: 'Squeeze 1d (BB≤30, 2.5x ATR)',
    description:
      'Daily BB(20) compression (<=30th pct in last 5 bars) breaking above upper BB. 2.0x ATR initial stop, 2.5x ATR trail, exit below BB(20) mid.'
  },
  scan_squeeze_vol_1d_125: {
    name: 'Squeeze scanner 1d (BB≤35, vol≥1.25x)',
    description:
      'Pre-breakout daily compression (<=35th pct) + relative volume >=1.25x 20d avg on upper BB break. 2.0x ATR stop, 2.5x ATR trail.'
  },
  scan_squeeze_vol_1d_150: {
    name: 'Squeeze scanner 1d (BB≤30, vol≥1.5x)',
    description:
      'Pre-breakout daily compression (<=30th pct) + relative volume >=1.5x 20d avg on upper BB break. Positive in all 3 walk-forward folds.'
  },
  squeeze_conf_1d_4h_uptrend: {
    name: 'Squeeze 1d + 4h uptrend (#1)',
    description:
      'Daily BB compression (<=30th pct) breaking upper BB aligned with 4h uptrend (close > EMA50 > EMA200). 2.0x ATR stop, 2.5x ATR trail.'
  },
  squeeze_conf_1d_4h_up_vol: {
    name: 'Squeeze 1d + 4h uptrend + vol≥1.25x',
    description:
      'Daily BB compression (<=30th pct) + 4h uptrend (close > EMA50 > EMA200) + daily rel volume >=1.25x. 2.0x ATR stop, 2.5x ATR trail.'
  },
  rs_r9_fix6_top2: {
    name: 'RS rotation 14d Top-2 (12.5% ea)',
    description:
      'Round 9 winner (EXP94 2018–26): weekly Top-2 14d momentum rotation while BTC > SMA200 (12.5% equity per slot, no stop; exits on weekly rebalance or BTC <= SMA200). Per-tier gated: mid & low_cap allowed; major blocked.'
  },
  vwap_r7_reclaim_trail30_btc_up: {
    name: 'VWAP 20d reclaim (BTC>EMA50, 3.0x ATR trail)',
    description:
      'Stage C winner (611 coins, PIT tiers): 1d 20d-VWAP reclaim + close > EMA50 + rel vol >= 1.25x while BTC > EMA50. 2.0x ATR stop, 3.0x ATR trail, exit < d1 EMA20. Cell-gated: major:ranging, mid:ranging, low_cap:trending at global K≥50.'
  },
  don_r5_1d_20_10_bb_ema200: {
    name: 'Donchian 1d (20/10, BB≤30, >EMA200)',
    description:
      'Round 5 spec: 1d Donchian 20-day high break from BB(20) compression (<=30th pct in last 5 bars) with close > EMA200. 2.0x ATR initial stop, 2.5x ATR trailing stop, 10-day low exit.'
  }
};

export const DEFAULT_KRUTONS_WEIGHTS: KrutonsWeights = {
  meanReversion: 0.24,
  momentumTrend: 0.22,
  volumeSurge: 0.22,
  volatilityRegime: 0.16,
  liquidity: 0.16
};

export const DEFAULT_RISK_SETTINGS: RiskSettings = {
  startingBalance: 10000,
  maxRiskPerTradePct: 2,
  maxConcurrentPositions: 5,
  maxAllocationPerCoinPct: 25,
  maxDailyLossPct: 5,
  maxDrawdownKillPct: 15,
  feeRatePct: 0.1,
  slippageBps: 10,
  defaultKrutonsThreshold: 50,
  maxHoldHours: 24,
  customWatchlist: []
};

export const HARD_RISK_LIMITS = {
  maxRiskPerTradePct: 2,
  maxConcurrentPositions: 5,
  maxAllocationPerCoinPct: 25,
  maxDailyLossPct: 5,
  maxDrawdownKillPct: 15
} as const;

export const REGIME_LABELS: Record<MarketRegime, string> = {
  trending_up: 'Trending up',
  trending_down: 'Trending down',
  ranging: 'Ranging',
  high_volatility: 'High volatility',
  low_volume: 'Low volume'
};

export const LOSS_TAG_LABELS: Record<string, string> = {
  stopped_then_reversed: 'Stopped out then reversed',
  exit_too_early: 'Exited too early',
  entry_too_late: 'Entered too late / chased',
  krutons_low_volume_overconfident: 'Krutons overconfident on low volume',
  mean_reversion_in_trend: 'Mean reversion failed in strong trend',
  breakout_fakeout: 'Breakout fakeout',
  high_volatility_whipsaw: 'High volatility whipsaw',
  fee_slippage_drag: 'Fees & slippage ate the edge',
  time_stop_stagnant: 'Stagnant trade hit time stop',
  regime_mismatch: 'Strategy mismatched market regime'
};

// =====================================================================
// Stage G — Immutable Callout / Indication Layer (measurement + API)
// =====================================================================

export type CalloutDirection = 'long' | 'short';
export type CalloutExecutionStatus = 'fired' | 'blocked';
export type CalloutOutcomeStatus = 'open' | 'target_hit' | 'stopped' | 'expired';

export interface CalloutRecord {
  id: string;
  symbol: string;
  source: ExchangeSource;
  tier: 'major' | 'mid' | 'low_cap';
  regime: 'trending' | 'ranging';
  rawRegime: MarketRegime;
  cell: string; // `${tier}:${regime}`
  strategy: StrategyId;
  direction: CalloutDirection;
  entryPrice: number;
  stopPrice: number;
  targetPrice: number;
  timestamp: number; // Unix ms
  krutonsTotal: number;
  krutonsTier: KrutonsTier;
  krutonsComponents: KrutonsComponents;
  cellBacktestExpectancyPct: number | null;
  cellBacktestSource: string | null;
  cellBacktestTrades: number | null;
  cellBacktestVerdict: string | null;
  executionStatus: CalloutExecutionStatus;
  blockReason: string | null;
  horizonHours: number;
  expiresAt: number; // Unix ms
  reasoning: string;
  guard?: ExecutionGuardDecision | null;
  publishedLiquidity?: CalloutLiquiditySnapshot | null;
}

export interface CalloutOutcome {
  calloutId: string;
  status: 'target_hit' | 'stopped' | 'expired';
  resolvedAt: number; // Unix ms
  exitPrice: number;
  grossReturnPct: number;
  netReturnPct: number;
  hitR: number | null;
  holdingHours: number;
  mfePct: number;
  maePct: number;
}

export interface CalloutWithOutcome {
  callout: CalloutRecord;
  outcome: CalloutOutcome | null;
  status: CalloutOutcomeStatus;
}

export interface CalloutFilter {
  strategy?: StrategyId;
  symbol?: string;
  tier?: 'major' | 'mid' | 'low_cap';
  regime?: 'trending' | 'ranging';
  cell?: string;
  status?: CalloutOutcomeStatus;
  executionStatus?: CalloutExecutionStatus;
  limit?: number;
  offset?: number;
}

export interface CalloutAccuracyBucket {
  strategy: StrategyId;
  cell: string;
  tier: 'major' | 'mid' | 'low_cap';
  regime: 'trending' | 'ranging';
  totalCallouts: number;
  firedCount: number;
  blockedCount: number;
  openCount: number;
  resolvedCount: number;
  targetHitCount: number;
  stoppedCount: number;
  expiredCount: number;
  hitRatePct: number | null;
  winRatePct: number | null;
  expectancyGrossPct: number | null;
  expectancyNetPct: number | null;
  avgHoldingHours: number | null;
  cellBacktestExpectancyPct: number | null;
  cellBacktestVerdict: string | null;
  cellBacktestSource: string | null;
}

export interface CalloutAccuracyReport {
  paperOnly: true;
  generatedAt: number;
  totals: {
    totalCallouts: number;
    firedCount: number;
    blockedCount: number;
    openCount: number;
    resolvedCount: number;
    targetHitCount: number;
    stoppedCount: number;
    expiredCount: number;
    hitRatePct: number | null;
    winRatePct: number | null;
    expectancyGrossPct: number | null;
    expectancyNetPct: number | null;
  };
  byStrategyCell: CalloutAccuracyBucket[];
}

// =====================================================================
// Stage I — Execution Quality Guard (LOG-ONLY, separate from Krutons)
// =====================================================================

export type GuardVerdict = 'clear' | 'deferred' | 'rejected';

export interface DepthBandsUsd {
  bps10: number;
  bps25: number;
  bps50: number;
}

export interface CrowdingFlag {
  crowded: boolean;
  status: 'clear' | 'crowded' | 'unavailable';
  reasons: string[];
  bookImbalance50bps: number | null; // -1..+1 ((bid50-ask50)/(bid50+ask50))
  funding24hCumPct: number | null;
  fundingPercentile90d: number | null;
  oiChange24hPct: number | null;
  experimental: true;
}

export interface ExecutionGuardDecision {
  verdict: GuardVerdict;
  reason: string;
  reasons: string[];
  symbol: string;
  side: 'long' | 'short';
  orderNotionalUsd: number;
  spreadBps: number | null;
  trailingMedianSpreadBps: number | null;
  trailingSamples: number;
  spreadShockMult: number | null;
  bidDepth: DepthBandsUsd | null;
  askDepth: DepthBandsUsd | null;
  oppositeDepth50BpsUsd: number | null;
  oppositeDepthToNotionalRatio: number | null;
  vwapFillPrice: number | null;
  estOneWayCostBps: number | null;
  bookLevelsUsed: number;
  depthFilledFully: boolean;
  deferWindowMs: number;
  dataSource: 'live_book' | 'collector_snapshot' | 'missing';
  legacyDepthOnly?: boolean;
  crowding: CrowdingFlag;
  logOnly: true;
  evaluatedAt: number;
}

// =====================================================================
// Stage O — Frozen Forward Validation (24h Maturity + Matched Benchmark)
// =====================================================================

export type LiquidityBand = 'tight' | 'normal' | 'wide' | 'unknown';
export type ValidationVerdict = 'INCONCLUSIVE' | 'PASS' | 'FAIL';
export type PaperValidationStatus = 'PENDING' | 'PASS' | 'FAIL';

export interface CalloutLiquiditySnapshot {
  spreadBps: number | null;
  depth1PctUsd: number | null;
  quoteVolume24h: number | null;
  oppositeDepth50BpsUsd: number | null;
  liquidityBand: LiquidityBand;
  capturedAt: number;
}

export interface MatchedBenchmarkPeer {
  symbol: string;
  source: ExchangeSource;
  tier: 'major' | 'mid' | 'low_cap';
  liquidityBand: LiquidityBand;
  direction: CalloutDirection;
  pubPrice: number;
  spreadBps: number | null;
  depth1PctUsd: number | null;
}

export interface CalloutMatchedBenchmark {
  calloutId: string;
  createdAt: number; // publication timestamp (no lookahead)
  targetTier: 'major' | 'mid' | 'low_cap';
  targetLiquidityBand: LiquidityBand;
  targetDirection: CalloutDirection;
  matchQuality: 'exact' | 'no_match';
  universeSizeAtPub: number;
  peers: MatchedBenchmarkPeer[];
}

export interface MatchedPeerOutcome24h {
  symbol: string;
  source: ExchangeSource;
  pubPrice: number;
  exitPrice: number | null;
  grossReturnPct: number | null;
  netReturnPct: number | null;
  priceMissing: boolean;
}

export interface Callout24hOutcome {
  calloutId: string;
  maturesAt: number; // exact callout.timestamp + 24h
  resolvedAt: number; // Unix ms
  delayMs: number;
  feeRatePct: number;
  slippageBps: number;
  calloutEntryPrice: number;
  calloutExitPrice: number | null;
  calloutPriceMissing: boolean;
  calloutGrossReturnPct: number | null;
  calloutNetReturnPct: number | null;
  benchmarkPeerCount: number;
  benchmarkResolvedPeerCount: number;
  benchmarkNetReturnPct: number | null;
  excessReturnPct: number | null;
  peerOutcomes: MatchedPeerOutcome24h[];
}

export interface FreezeIntegrityFileResult {
  file: string;
  expectedSha256: string;
  actualSha256: string | null;
  ok: boolean;
}

export interface FreezeIntegrityReport {
  freezeId: string;
  frozenAtIso: string;
  intact: boolean;
  checkedCount: number;
  mismatches: string[];
  files: FreezeIntegrityFileResult[];
}

export interface ValidationBucketSummary {
  key: string;
  maturedCount: number;
  matchedMaturedCount: number;
  meanNetReturnPct: number | null;
  meanExcessReturnPct: number | null;
  winRatePct: number | null;
}

export interface ValidationStatusReport {
  paperOnly: true;
  generatedAt: number;
  freezeId: string;
  frozenAtIso: string;
  horizonHours: 24;
  costModel: {
    feeRatePctPerSide: number;
    slippageBpsPerSide: number;
    roundTripNominalPct: number;
  };
  gates: {
    minMaturedCallouts: number;
    minDaysElapsed: number;
    bootstrapResamples: number;
    bootstrapMethod: string;
    bootstrapSeed: number;
  };
  verdict: ValidationVerdict;
  verdictReason: string;
  calloutsPass: boolean | null;
  paperStatus: PaperValidationStatus;
  branchingDiagnosis: string;
  daysElapsed: number;
  totalCallouts: number;
  pending24hCount: number;
  maturedCount: number;
  matchedMaturedCount: number;
  unmatchedMaturedCount: number;
  missingPriceCount: number;
  blockCount: number;
  meanGrossReturnPct: number | null;
  meanNetReturnPct: number | null;
  medianNetReturnPct: number | null;
  winRatePct: number | null;
  netReturnCi95: [number, number] | null;
  meanBenchmarkNetReturnPct: number | null;
  meanExcessReturnPct: number | null;
  medianExcessReturnPct: number | null;
  excessReturnCi95: [number, number] | null;
  byTier: ValidationBucketSummary[];
  byStrategy: ValidationBucketSummary[];
  byExecutionStatus: ValidationBucketSummary[];
  paperPortfolio: {
    startingBalance: number;
    equity: number;
    cash: number;
    drawdownPct: number;
    peakEquity: number;
    killSwitchTriggered: boolean;
    killSwitchLimitPct: number;
    paused: boolean;
    pauseReason: string | null;
    realizedPnlUsd: number;
    unrealizedPnlUsd: number;
    totalFeesUsd: number;
    totalSlippageUsd: number;
    openPositionsCount: number;
    closedTradesCount: number;
    fillsRecorded: number;
    skippedEntriesCount: number;
    totalSignalsRecorded: number;
  };
  freezeIntegrity: FreezeIntegrityReport;
}

export interface ValidationCalloutEntry {
  callout: CalloutRecord;
  benchmark: CalloutMatchedBenchmark | null;
  outcome24h: Callout24hOutcome | null;
  maturityStatus: 'pending' | 'matured' | 'missing_price';
}
