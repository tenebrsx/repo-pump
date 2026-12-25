import type { ExchangeSource, ExecutionGuardDecision, KrutonsScore, MarketRegime, WhaleActivity } from './types';

export type ManualSide = 'long' | 'short';
export type ManualOrderType = 'market' | 'limit';

export interface ManualWalletState {
  paperOnly: true;
  startingBalance: number;
  balance: number; // Cash + realized P&L - locked margin - fees paid on entry
  availableMargin: number;
  usedMargin: number;
  equity: number;
  realizedPnlUsd: number;
  unrealizedPnlUsd: number;
  totalFeesUsd: number;
  totalSlippageUsd: number;
  updatedAt: number;
}

export interface ManualPosition {
  id: string;
  symbol: string;
  source: ExchangeSource;
  side: ManualSide;
  leverage: number; // 1-20
  marginMode: 'isolated';
  margin: number; // Isolated USDT locked
  qty: number;
  notional: number;
  rawEntryPrice: number;
  entryPrice: number; // Incl. slippage on market fills
  currentPrice: number;
  liqPrice: number;
  takeProfit: number | null;
  stopLoss: number | null;
  entryFee: number;
  entrySlippageUsd: number;
  unrealizedPnl: number;
  roePct: number; // % return on isolated margin
  openedAt: number;
}

export interface ManualOrder {
  id: string;
  symbol: string;
  source: ExchangeSource;
  side: ManualSide;
  orderType: ManualOrderType;
  leverage: number;
  sizeUsdt: number; // Desired notional in USDT
  qty: number;
  limitPrice: number | null;
  takeProfit: number | null;
  stopLoss: number | null;
  reservedMargin: number;
  status: 'open' | 'filled' | 'cancelled';
  createdAt: number;
  filledAt: number | null;
  fillPrice: number | null;
}

export type ManualCloseReason = 'manual_close' | 'close_all' | 'take_profit' | 'stop_loss' | 'liquidation';

export interface ManualClosedTrade {
  id: string;
  symbol: string;
  source: ExchangeSource;
  side: ManualSide;
  leverage: number;
  margin: number;
  qty: number;
  notional: number;
  rawEntryPrice: number;
  entryPrice: number;
  rawExitPrice: number;
  exitPrice: number;
  entryFee: number;
  exitFee: number;
  totalFees: number;
  entrySlippageUsd: number;
  exitSlippageUsd: number;
  totalSlippageUsd: number;
  grossPnl: number;
  netPnl: number;
  roePct: number;
  closeReason: ManualCloseReason;
  openedAt: number;
  closedAt: number;
}

export interface OrderBookLevel {
  price: number;
  qty: number;
  total: number;
}

export interface PublicOrderBook {
  symbol: string;
  source: ExchangeSource;
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
  timestamp: number;
}

export interface PublicMarketTrade {
  id: string;
  price: number;
  qty: number;
  side: 'buy' | 'sell';
  time: number;
}

export interface ManualBotHint {
  symbol: string;
  source: ExchangeSource;
  krutons: KrutonsScore | null;
  bias: 'Long' | 'Short' | 'Neutral';
  regime: MarketRegime | null;
  trendLabel: string;
  volumeSurge: number;
  priceChange24h: number;
  whale?: WhaleActivity | null;
  guard?: ExecutionGuardDecision | null;
  note: string;
}

export interface ManualSnapshot {
  paperOnly: true;
  wallet: ManualWalletState;
  positions: ManualPosition[];
  openOrders: ManualOrder[];
  tradeHistory: ManualClosedTrade[];
  feeRatePct: number;
  slippageBps: number;
  timestamp: number;
}

export function estimateLiquidationPrice(entryPrice: number, side: ManualSide, leverage: number): number {
  const mmr = 0.005; // 0.5% maintenance margin rate (isolated)
  const lev = Math.max(1, Math.min(20, leverage));
  if (side === 'long') {
    return Math.max(0, entryPrice * (1 - 1 / lev + mmr));
  }
  return entryPrice * (1 + 1 / lev - mmr);
}
