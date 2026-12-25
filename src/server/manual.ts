import crypto from 'crypto';
import EventEmitter from 'events';
import type {
  ManualBotHint,
  ManualClosedTrade,
  ManualCloseReason,
  ManualOrder,
  ManualOrderType,
  ManualPosition,
  ManualSide,
  ManualSnapshot,
  ManualWalletState
} from '../shared/manual-types';
import { estimateLiquidationPrice } from '../shared/manual-types';
import type { ExchangeSource, RiskSettings, ScannerEntry } from '../shared/types';
import { PAPER_ONLY } from '../shared/types';
import type { PaperDatabase } from './db';
import type { MarketFeedManager, TickerTick } from './feeds';
import { clamp, computeIndicators, detectRegime, round } from './indicators';
import { scoreKrutons } from './krutons';

export interface PlaceManualOrderInput {
  symbol: string;
  source?: ExchangeSource;
  side: ManualSide;
  orderType: ManualOrderType;
  leverage: number;
  sizeUnit: 'usdt' | 'coins';
  sizeValue: number; // Notional in USDT or quantity in coins
  limitPrice?: number | null;
  takeProfit?: number | null;
  stopLoss?: number | null;
}

/**
 * ManualTradingDesk — DEMO / PAPER ONLY, completely isolated from PaperTradingEngine.
 * Uses its own separate $10,000 virtual wallet and separate SQLite tables (manual_*).
 * NEVER touches the bot's wallet, positions, strategies, trades, or learning loop.
 */
export class ManualTradingDesk extends EventEmitter {
  public readonly paperOnly = PAPER_ONLY;
  private db: PaperDatabase;
  private feeds: MarketFeedManager;
  private getRisk: () => RiskSettings;

  private wallet!: ManualWalletState;
  private positions = new Map<string, ManualPosition>();
  private orders = new Map<string, ManualOrder>();
  private manualTickPrices = new Map<string, number>(); // key `${symbol}` fallback live cache

  constructor(db: PaperDatabase, feeds: MarketFeedManager, getRisk: () => RiskSettings) {
    super();
    this.db = db;
    this.feeds = feeds;
    this.getRisk = getRisk;
  }

  init(): void {
    const saved = this.db.getManualWallet();
    if (saved) {
      this.wallet = { ...saved, paperOnly: true };
    } else {
      this.wallet = this.createFreshWallet(10_000);
      this.db.saveManualWallet(this.wallet);
    }

    for (const pos of this.db.loadManualPositions()) {
      this.positions.set(pos.id, pos);
    }
    for (const ord of this.db.loadManualOrders(200)) {
      this.orders.set(ord.id, ord);
    }

    this.feeds.on('tick', (tick: TickerTick) => this.onTick(tick));
    this.recomputeWallet();
    console.log(
      `[manual-desk] Initialized SEPARATE manual paper wallet $${this.wallet.equity.toFixed(2)} | ${this.positions.size} open positions | ${this.getOpenOrders().length} open orders`
    );
  }

  private createFreshWallet(balance: number): ManualWalletState {
    return {
      paperOnly: true,
      startingBalance: balance,
      balance,
      availableMargin: balance,
      usedMargin: 0,
      equity: balance,
      realizedPnlUsd: 0,
      unrealizedPnlUsd: 0,
      totalFeesUsd: 0,
      totalSlippageUsd: 0,
      updatedAt: Date.now()
    };
  }

  private feeRate(): number {
    return this.getRisk().feeRatePct / 100;
  }

  private slipRate(): number {
    return this.getRisk().slippageBps / 10_000;
  }

  private getOpenOrders(): ManualOrder[] {
    return Array.from(this.orders.values()).filter((o) => o.status === 'open');
  }

  private resolveLivePrice(symbol: string, preferredSource?: ExchangeSource): { price: number; source: ExchangeSource } | null {
    const sym = symbol.toUpperCase();
    // Prefer MEXC if specified or available, fallback to Binance
    if (preferredSource === 'mexc') {
      const m = this.feeds.getTicker(sym, 'mexc');
      if (m?.price) return { price: m.price, source: 'mexc' };
    }
    const b = this.feeds.getTicker(sym, 'binance');
    const m = this.feeds.getTicker(sym, 'mexc');
    if (m?.price && (!b?.price || preferredSource === 'mexc')) {
      return { price: m.price, source: 'mexc' };
    }
    if (b?.price) return { price: b.price, source: 'binance' };
    const cached = this.manualTickPrices.get(sym);
    if (cached && cached > 0) {
      return { price: cached, source: preferredSource ?? 'binance' };
    }
    return null;
  }

  private async fetchLivePriceFallback(symbol: string, preferredSource?: ExchangeSource): Promise<{ price: number; source: ExchangeSource }> {
    const sym = symbol.toUpperCase();
    const first = this.resolveLivePrice(sym, preferredSource);
    if (first) return first;

    // Try MEXC public REST first, then Binance fallback
    const order: ExchangeSource[] = preferredSource === 'binance' ? ['binance', 'mexc'] : ['mexc', 'binance'];
    for (const src of order) {
      try {
        const url =
          src === 'mexc'
            ? `https://api.mexc.com/api/v3/ticker/price?symbol=${sym}`
            : `https://api.binance.com/api/v3/ticker/price?symbol=${sym}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
        if (!res.ok) continue;
        const d = (await res.json()) as { price?: string };
        const px = Number(d.price);
        if (Number.isFinite(px) && px > 0) {
          this.manualTickPrices.set(sym, px);
          return { price: px, source: src };
        }
      } catch {
        // try next source
      }
    }
    throw new Error(`No live market price available for ${sym}.`);
  }

  private onTick(tick: TickerTick): void {
    this.manualTickPrices.set(tick.symbol, tick.price);
    let dirty = false;

    // 1. Update open manual positions & check liquidation / TP / SL
    for (const pos of Array.from(this.positions.values())) {
      if (pos.symbol !== tick.symbol) continue;
      pos.currentPrice = tick.price;
      const gross =
        pos.side === 'long'
          ? (tick.price - pos.entryPrice) * pos.qty
          : (pos.entryPrice - tick.price) * pos.qty;
      pos.unrealizedPnl = round(gross - pos.entryFee, 2);
      pos.roePct = pos.margin > 0 ? round((pos.unrealizedPnl / pos.margin) * 100, 2) : 0;
      dirty = true;

      // Liquidation check (isolated margin)
      if (pos.side === 'long' && tick.price <= pos.liqPrice) {
        this.closePosition(pos.id, tick.price, 'liquidation');
        continue;
      }
      if (pos.side === 'short' && tick.price >= pos.liqPrice) {
        this.closePosition(pos.id, tick.price, 'liquidation');
        continue;
      }
      // TP / SL checks
      if (pos.takeProfit != null) {
        if ((pos.side === 'long' && tick.price >= pos.takeProfit) || (pos.side === 'short' && tick.price <= pos.takeProfit)) {
          this.closePosition(pos.id, pos.takeProfit, 'take_profit');
          continue;
        }
      }
      if (pos.stopLoss != null) {
        if ((pos.side === 'long' && tick.price <= pos.stopLoss) || (pos.side === 'short' && tick.price >= pos.stopLoss)) {
          this.closePosition(pos.id, pos.stopLoss, 'stop_loss');
          continue;
        }
      }
    }

    // 2. Check open limit orders for fill (with strict 2% live-mark safety band!)
    for (const ord of this.getOpenOrders()) {
      if (ord.symbol !== tick.symbol || ord.limitPrice == null) continue;
      const hitLong = ord.side === 'long' && tick.price <= ord.limitPrice;
      const hitShort = ord.side === 'short' && tick.price >= ord.limitPrice;
      if (!hitLong && !hitShort) continue;

      // Guard: a limit fill must execute near the live mark price for THAT pair, NEVER at a bogus limit price.
      // Validate BOTH: fill price (live tick.price) is within 2% of order limitPrice.
      const driftPct = tick.price > 0 ? Math.abs(tick.price - ord.limitPrice) / tick.price : 1;
      if (!Number.isFinite(tick.price) || tick.price <= 0 || driftPct > 0.02) {
        console.warn(
          `[manual-guard] REJECTED limit fill for ${ord.symbol} ${ord.side.toUpperCase()} — limitPrice ${ord.limitPrice} is ${(driftPct * 100).toFixed(1)}% away from live mark ${tick.price} (max 2% allowed). Order cancelled to prevent instant liquidation.`
        );
        ord.status = 'cancelled';
        ord.reservedMargin = 0;
        this.db.upsertManualOrder(ord);
        dirty = true;
        continue;
      }

      // Fill at the LIVE mark/last price (never above market on buy / never below market on sell)
      this.fillLimitOrder(ord, tick.price);
      dirty = true;
    }

    if (dirty) {
      this.recomputeWallet();
      this.emit('snapshot');
    }
  }

  private recomputeWallet(): void {
    let usedPosMargin = 0;
    let unrealized = 0;
    for (const p of this.positions.values()) {
      usedPosMargin += p.margin;
      const gross =
        p.side === 'long'
          ? (p.currentPrice - p.entryPrice) * p.qty
          : (p.entryPrice - p.currentPrice) * p.qty;
      unrealized += gross - p.entryFee;
    }

    let reservedOrderMargin = 0;
    for (const o of this.getOpenOrders()) {
      reservedOrderMargin += o.reservedMargin;
    }

    this.wallet.usedMargin = round(usedPosMargin + reservedOrderMargin, 2);
    this.wallet.availableMargin = round(Math.max(0, this.wallet.balance - usedPosMargin - reservedOrderMargin), 2);
    this.wallet.unrealizedPnlUsd = round(unrealized, 2);
    this.wallet.equity = round(Math.max(0, this.wallet.balance + unrealized), 2);
    this.wallet.updatedAt = Date.now();
    this.db.saveManualWallet(this.wallet);
  }

  async placeOrder(input: PlaceManualOrderInput): Promise<{ position?: ManualPosition; order: ManualOrder }> {
    const symbol = input.symbol.trim().toUpperCase();
    if (!symbol.endsWith('USDT') || symbol.length < 5) {
      throw new Error('Symbol must be a valid USDT pair.');
    }
    const side: ManualSide = input.side === 'short' ? 'short' : 'long';
    const orderType: ManualOrderType = input.orderType === 'limit' ? 'limit' : 'market';
    const leverage = Math.round(clamp(Number(input.leverage) || 1, 1, 20));
    const sizeValue = Number(input.sizeValue);
    if (!Number.isFinite(sizeValue) || sizeValue <= 0) {
      throw new Error('Order size must be greater than zero.');
    }

    const live = await this.fetchLivePriceFallback(symbol, input.source);
    const refPrice = orderType === 'limit' && input.limitPrice && input.limitPrice > 0 ? Number(input.limitPrice) : live.price;
    const notional = input.sizeUnit === 'coins' ? sizeValue * refPrice : sizeValue;
    if (!Number.isFinite(notional) || notional < 5) {
      throw new Error('Minimum order notional is $5 USDT (paper).');
    }

    const requiredMargin = notional / leverage;
    const feeEst = notional * this.feeRate();
    if (requiredMargin + feeEst > this.wallet.availableMargin + 0.01) {
      throw new Error(
        `Insufficient available manual margin. Need $${(requiredMargin + feeEst).toFixed(2)}, have $${this.wallet.availableMargin.toFixed(2)}.`
      );
    }

    const takeProfit = input.takeProfit && Number(input.takeProfit) > 0 ? Number(input.takeProfit) : null;
    const stopLoss = input.stopLoss && Number(input.stopLoss) > 0 ? Number(input.stopLoss) : null;

    if (orderType === 'limit') {
      const limitPrice = Number(input.limitPrice);
      if (!Number.isFinite(limitPrice) || limitPrice <= 0) {
        throw new Error('Limit orders require a valid positive limit price.');
      }
      // Reject fat-finger / stale-price limit orders far from live mark (prevents typos like 5720.8 on $725 ZEC!)
      const relDiff = Math.abs(limitPrice - live.price) / live.price;
      if (relDiff > 0.35) {
        throw new Error(
          `Limit price ${limitPrice} is ${(relDiff * 100).toFixed(1)}% away from live ${symbol} price ${live.price}. Max allowed deviation is 35%.`
        );
      }
      // Warn/block marketable limits that cross the live book by > 2% (would fill far from limit)
      const crossesTooFar =
        (side === 'long' && limitPrice > live.price * 1.02) ||
        (side === 'short' && limitPrice < live.price * 0.98);
      if (crossesTooFar) {
        throw new Error(
          `Limit ${side.toUpperCase()} price ${limitPrice} crosses live ${symbol} mark ${live.price} by more than 2% (${(relDiff * 100).toFixed(1)}%). Use a Market order or a price near live mark.`
        );
      }
      const order: ManualOrder = {
        id: crypto.randomUUID(),
        symbol,
        source: live.source,
        side,
        orderType: 'limit',
        leverage,
        sizeUsdt: round(notional, 2),
        qty: notional / limitPrice,
        limitPrice,
        takeProfit,
        stopLoss,
        reservedMargin: round(requiredMargin, 2),
        status: 'open',
        createdAt: Date.now(),
        filledAt: null,
        fillPrice: null
      };
      this.orders.set(order.id, order);
      this.db.upsertManualOrder(order);
      this.recomputeWallet();
      this.emit('snapshot');
      return { order };
    }

    // Market order fills immediately at live price + slippage + fee
    const slip = this.slipRate();
    const fillPrice = side === 'long' ? live.price * (1 + slip) : live.price * (1 - slip);
    const qty = notional / fillPrice;
    const entryFee = notional * this.feeRate();
    const entrySlippageUsd = Math.abs(fillPrice - live.price) * qty;
    const margin = round(notional / leverage, 2);

    this.wallet.totalFeesUsd = round(this.wallet.totalFeesUsd + entryFee, 2);
    this.wallet.totalSlippageUsd = round(this.wallet.totalSlippageUsd + entrySlippageUsd, 2);

    const pos: ManualPosition = {
      id: crypto.randomUUID(),
      symbol,
      source: live.source,
      side,
      leverage,
      marginMode: 'isolated',
      margin,
      qty,
      notional: round(notional, 2),
      rawEntryPrice: live.price,
      entryPrice: fillPrice,
      currentPrice: live.price,
      liqPrice: estimateLiquidationPrice(fillPrice, side, leverage),
      takeProfit,
      stopLoss,
      entryFee: round(entryFee, 2),
      entrySlippageUsd: round(entrySlippageUsd, 2),
      unrealizedPnl: round(-entryFee, 2),
      roePct: margin > 0 ? round((-entryFee / margin) * 100, 2) : 0,
      openedAt: Date.now()
    };

    const order: ManualOrder = {
      id: pos.id,
      symbol,
      source: live.source,
      side,
      orderType: 'market',
      leverage,
      sizeUsdt: pos.notional,
      qty,
      limitPrice: null,
      takeProfit,
      stopLoss,
      reservedMargin: 0,
      status: 'filled',
      createdAt: pos.openedAt,
      filledAt: pos.openedAt,
      fillPrice
    };

    this.positions.set(pos.id, pos);
    this.db.upsertManualPosition(pos);
    this.orders.set(order.id, order);
    this.db.upsertManualOrder(order);
    this.recomputeWallet();
    this.emit('snapshot');
    console.log(
      `[manual-fill] OPEN ${side.toUpperCase()} ${leverage}x ${symbol} $${pos.notional.toFixed(2)} @ ${fillPrice} (liq ${pos.liqPrice.toFixed(4)})`
    );
    return { position: pos, order };
  }

  private fillLimitOrder(order: ManualOrder, limitPrice: number): void {
    const entryFee = order.sizeUsdt * this.feeRate();
    const qty = order.sizeUsdt / limitPrice;
    const margin = order.reservedMargin;
    const now = Date.now();

    order.status = 'filled';
    order.filledAt = now;
    order.fillPrice = limitPrice;
    order.reservedMargin = 0;
    this.db.upsertManualOrder(order);

    this.wallet.totalFeesUsd = round(this.wallet.totalFeesUsd + entryFee, 2);

    const pos: ManualPosition = {
      id: order.id,
      symbol: order.symbol,
      source: order.source,
      side: order.side,
      leverage: order.leverage,
      marginMode: 'isolated',
      margin,
      qty,
      notional: order.sizeUsdt,
      rawEntryPrice: limitPrice,
      entryPrice: limitPrice,
      currentPrice: limitPrice,
      liqPrice: estimateLiquidationPrice(limitPrice, order.side, order.leverage),
      takeProfit: order.takeProfit,
      stopLoss: order.stopLoss,
      entryFee: round(entryFee, 2),
      entrySlippageUsd: 0,
      unrealizedPnl: round(-entryFee, 2),
      roePct: margin > 0 ? round((-entryFee / margin) * 100, 2) : 0,
      openedAt: now
    };
    this.positions.set(pos.id, pos);
    this.db.upsertManualPosition(pos);
    console.log(
      `[manual-fill] LIMIT FILLED ${pos.side.toUpperCase()} ${pos.leverage}x ${pos.symbol} $${pos.notional.toFixed(2)} @ ${limitPrice}`
    );
  }

  cancelOrder(orderId: string): ManualOrder | null {
    const ord = this.orders.get(orderId);
    if (!ord || ord.status !== 'open') return null;
    ord.status = 'cancelled';
    ord.reservedMargin = 0;
    this.db.upsertManualOrder(ord);
    this.recomputeWallet();
    this.emit('snapshot');
    return ord;
  }

  closePosition(positionId: string, rawExitPrice?: number, reason: ManualCloseReason = 'manual_close'): ManualClosedTrade | null {
    const pos = this.positions.get(positionId);
    if (!pos) return null;

    const live = this.resolveLivePrice(pos.symbol, pos.source);
    const baseExit = rawExitPrice && rawExitPrice > 0 ? rawExitPrice : live?.price ?? pos.currentPrice;
    const slip = reason === 'take_profit' ? 0 : this.slipRate();
    const exitPrice = pos.side === 'long' ? baseExit * (1 - slip) : baseExit * (1 + slip);
    const exitNotional = exitPrice * pos.qty;
    const exitFee = exitNotional * this.feeRate();
    const exitSlippageUsd = Math.abs(baseExit - exitPrice) * pos.qty;

    let grossPnl =
      pos.side === 'long'
        ? (exitPrice - pos.entryPrice) * pos.qty
        : (pos.entryPrice - exitPrice) * pos.qty;

    // Isolated margin caps worst-case loss at -margin
    let netPnl = grossPnl - pos.entryFee - exitFee;
    if (reason === 'liquidation' || netPnl < -pos.margin) {
      netPnl = -pos.margin;
    }

    const roePct = pos.margin > 0 ? round((netPnl / pos.margin) * 100, 2) : 0;

    this.positions.delete(positionId);
    this.db.deleteManualPosition(positionId);

    this.wallet.balance = round(Math.max(0, this.wallet.balance + netPnl), 2);
    this.wallet.realizedPnlUsd = round(this.wallet.realizedPnlUsd + netPnl, 2);
    this.wallet.totalFeesUsd = round(this.wallet.totalFeesUsd + exitFee, 2);
    this.wallet.totalSlippageUsd = round(this.wallet.totalSlippageUsd + exitSlippageUsd, 2);

    const closed: ManualClosedTrade = {
      id: pos.id,
      symbol: pos.symbol,
      source: pos.source,
      side: pos.side,
      leverage: pos.leverage,
      margin: pos.margin,
      qty: pos.qty,
      notional: pos.notional,
      rawEntryPrice: pos.rawEntryPrice,
      entryPrice: pos.entryPrice,
      rawExitPrice: baseExit,
      exitPrice,
      entryFee: pos.entryFee,
      exitFee: round(exitFee, 2),
      totalFees: round(pos.entryFee + exitFee, 2),
      entrySlippageUsd: pos.entrySlippageUsd,
      exitSlippageUsd: round(exitSlippageUsd, 2),
      totalSlippageUsd: round(pos.entrySlippageUsd + exitSlippageUsd, 2),
      grossPnl: round(grossPnl, 2),
      netPnl: round(netPnl, 2),
      roePct,
      closeReason: reason,
      openedAt: pos.openedAt,
      closedAt: Date.now()
    };

    this.db.saveManualTrade(closed);
    this.recomputeWallet();
    this.emit('snapshot');
    console.log(
      `[manual-fill] CLOSE ${pos.side.toUpperCase()} ${pos.symbol} (${reason}) net $${closed.netPnl.toFixed(2)} (ROE ${closed.roePct}%)`
    );
    return closed;
  }

  closeAllPositions(): ManualClosedTrade[] {
    const out: ManualClosedTrade[] = [];
    for (const pos of Array.from(this.positions.values())) {
      const t = this.closePosition(pos.id, undefined, 'close_all');
      if (t) out.push(t);
    }
    return out;
  }

  resetManualWallet(balance = 10_000): ManualWalletState {
    const startBal = clamp(Number(balance) || 10_000, 100, 10_000_000);
    this.positions.clear();
    this.db.clearManualPositions();
    for (const o of this.getOpenOrders()) {
      o.status = 'cancelled';
      o.reservedMargin = 0;
      this.db.upsertManualOrder(o);
    }
    this.wallet = this.createFreshWallet(startBal);
    this.db.saveManualWallet(this.wallet);
    this.emit('snapshot');
    console.log(`[manual-desk] Manual wallet reset to $${startBal.toFixed(2)} (bot wallet untouched).`);
    return this.wallet;
  }

  buildHint(symbol: string, source: ExchangeSource, scanner: ScannerEntry[]): ManualBotHint {
    const sym = symbol.toUpperCase();
    const match =
      scanner.find((s) => s.symbol === sym && s.source === source) ??
      scanner.find((s) => s.symbol === sym);

    if (match) {
      let bias: ManualBotHint['bias'] = 'Neutral';
      if (match.regime === 'trending_up' && match.krutons.components.momentumTrend >= 60) bias = 'Long';
      else if (match.regime === 'trending_down' && match.krutons.components.momentumTrend <= 45) bias = 'Short';
      else if (match.krutons.components.meanReversion >= 70) bias = 'Long';

      const trendLabel =
        match.regime === 'trending_up'
          ? 'Bullish trend'
          : match.regime === 'trending_down'
            ? 'Bearish trend'
            : match.regime === 'high_volatility'
              ? 'High volatility'
              : match.regime === 'low_volume'
                ? 'Low volume'
                : 'Ranging';

      return {
        symbol: sym,
        source: match.source,
        krutons: match.krutons,
        bias,
        regime: match.regime,
        trendLabel,
        volumeSurge: match.volumeSurge,
        priceChange24h: match.priceChange24h,
        whale: match.whale ?? null,
        guard: match.guard ?? null,
        note: 'Hint only — Manual Trading never auto-enters.'
      };
    }

    // Fallback compute from cached candles if available
    const candles = this.feeds.getCandles(sym, '1h', source);
    const ind = computeIndicators(candles);
    if (ind) {
      const reg = detectRegime(ind);
      const kr = scoreKrutons(ind);
      const bias: ManualBotHint['bias'] =
        reg === 'trending_up' ? 'Long' : reg === 'trending_down' ? 'Short' : 'Neutral';
      return {
        symbol: sym,
        source,
        krutons: kr,
        bias,
        regime: reg,
        trendLabel: reg.replace('_', ' '),
        volumeSurge: ind.volumeSurge,
        priceChange24h: ind.priceChange24h,
        note: 'Hint only — Manual Trading never auto-enters.'
      };
    }

    return {
      symbol: sym,
      source,
      krutons: null,
      bias: 'Neutral',
      regime: null,
      trendLabel: 'Loading indicators',
      volumeSurge: 1,
      priceChange24h: 0,
      note: 'Hint only — Manual Trading never auto-enters.'
    };
  }

  getSnapshot(): ManualSnapshot {
    return {
      paperOnly: true,
      wallet: { ...this.wallet },
      positions: Array.from(this.positions.values()),
      openOrders: this.getOpenOrders(),
      tradeHistory: this.db.loadManualTrades(250),
      feeRatePct: this.getRisk().feeRatePct,
      slippageBps: this.getRisk().slippageBps,
      timestamp: Date.now()
    };
  }
}
