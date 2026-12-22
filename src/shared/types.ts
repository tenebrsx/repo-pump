export const PAPER_ONLY = true as const;

export type ExchangeSource = 'binance' | 'mexc';
export type Timeframe = '1m' | '5m' | '15m' | '1h';
export type StrategyId = 'mean_reversion' | 'momentum_breakout' | 'volatility_scanner';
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
  updatedAt: number;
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
  defaultKrutonsThreshold: number; // default 70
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
  timestamp: number;
}

export const STRATEGY_META: Record<StrategyId, { name: string; description: string }> = {
  mean_reversion: {
    name: 'Mean reversion',
    description:
      'Buys stretched downside z-score moves below Bollinger Band lower rail with oversold RSI and healthy liquidity; exits at mean or stop/target.'
  },
  momentum_breakout: {
    name: 'Momentum breakout',
    description:
      'Enters high-volume breakouts above the 20-bar range and VWAP when trend filter (EMA50 > EMA200) confirms upside continuation.'
  },
  volatility_scanner: {
    name: 'Volatility / volume scanner',
    description:
      'Targets surging low-cap/rotating USDT pairs showing sharp 24h momentum, elevated volume surge vs baseline, and controllable ATR expansion.'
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
  defaultKrutonsThreshold: 70,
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
