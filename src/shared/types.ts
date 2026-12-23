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
  timestamp: number;
}

export const ALL_STRATEGY_IDS: StrategyId[] = [
  'don_r5_1d_20_10_bb_ema200',
  'squeeze_conf_1d_4h_uptrend',
  'squeeze_1d_bb30_atr25',
  'squeeze_conf_1d_4h_up_vol',
  'scan_squeeze_vol_1d_125',
  'scan_squeeze_vol_1d_150',
  'mean_reversion',
  'momentum_breakout',
  'volatility_scanner'
];

export const DAILY_DONCHIAN_STRATEGIES: StrategyId[] = ['don_r5_1d_20_10_bb_ema200'];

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
