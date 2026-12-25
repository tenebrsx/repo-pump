import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronDown, Search, X } from 'lucide-react';
import type {
  ManualBotHint,
  ManualOrderType,
  ManualSide,
  ManualSnapshot,
  PublicMarketTrade,
  PublicOrderBook
} from '../shared/manual-types';
import { estimateLiquidationPrice } from '../shared/manual-types';
import type { Candle, ExchangeSource, ScannerEntry, Timeframe } from '../shared/types';
import { REGIME_LABELS } from '../shared/types';
import { ExecutionGuardBadge } from './ExecutionGuardBadge';
import { fmtCompactUsd, fmtDateTime, fmtPct, fmtPrice, fmtTime, fmtUsd, tierClass } from './format';
import { LiveChart, type ChartMode, type ChartPriceLineSpec } from './LiveChart';

interface ManualTradingProps {
  manualSnap: ManualSnapshot;
  onManualSnap: (s: ManualSnapshot) => void;
  scanner: ScannerEntry[];
  livePrices: Record<string, { price: number; prev: number; ts: number }>;
  onToast: (msg: string) => void;
  onChartUpdateSubscribe?: (symbol: string, source: ExchangeSource) => void;
  latestKline: { symbol: string; source: ExchangeSource; timeframe: Timeframe; candle: Candle } | null;
}

const CHART_MODE_KEY = 'krutons_manual_chart_mode';
const LEVERAGE_PRESETS = [1, 2, 5, 10, 15, 20];

function readSavedChartMode(): ChartMode {
  try {
    const v = window.localStorage.getItem(CHART_MODE_KEY);
    return v === 'line' ? 'line' : 'candles';
  } catch {
    return 'candles';
  }
}

export function ManualTrading({
  manualSnap,
  onManualSnap,
  scanner,
  livePrices,
  onToast,
  onChartUpdateSubscribe,
  latestKline
}: ManualTradingProps) {
  const [symbol, setSymbol] = useState<string>(() => {
    const mexcFirst = scanner.find((s) => s.source === 'mexc');
    return mexcFirst ? mexcFirst.symbol : 'BTCUSDT';
  });
  const [source, setSource] = useState<ExchangeSource>(() => {
    const mexcFirst = scanner.find((s) => s.source === 'mexc');
    return mexcFirst ? 'mexc' : 'binance';
  });
  const [timeframe, setTimeframe] = useState<Timeframe>('1m');
  const [chartMode, setChartMode] = useState<ChartMode>(() => readSavedChartMode());
  const [pairSearch, setPairSearch] = useState('');
  const [showPairMenu, setShowPairMenu] = useState(false);

  // Chart & Book state
  const [candles, setCandles] = useState<Candle[]>([]);
  const [liveCandle, setLiveCandle] = useState<Candle | null>(null);
  const [book, setBook] = useState<PublicOrderBook | null>(null);
  const [recentTrades, setRecentTrades] = useState<PublicMarketTrade[]>([]);
  const [bookSource, setBookSource] = useState<ExchangeSource>('mexc');
  const [bookTab, setBookTab] = useState<'book' | 'trades'>('book');
  const [hint, setHint] = useState<ManualBotHint | null>(null);

  // Order panel state (classic futures flow)
  const [side, setSide] = useState<ManualSide>('long');
  const [orderType, setOrderType] = useState<ManualOrderType>('limit');
  const [leverage, setLeverage] = useState<number>(5);
  const [showLevPanel, setShowLevPanel] = useState(false);
  const [sizeUnit, setSizeUnit] = useState<'usdt' | 'coins'>('usdt');
  const [sizeInput, setSizeInput] = useState<string>('500');
  const [limitPriceInput, setLimitPriceInput] = useState<string>('');
  const [useTpSl, setUseTpSl] = useState<boolean>(false);
  const [tpInput, setTpInput] = useState<string>('');
  const [slInput, setSlInput] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Bottom dock tab
  const [dockTab, setDockTab] = useState<'positions' | 'orders' | 'history' | 'assets'>('positions');

  // Persist Candles / Line choice across pair switches and reloads
  const handleSelectChartMode = (mode: ChartMode) => {
    setChartMode(mode);
    try {
      window.localStorage.setItem(CHART_MODE_KEY, mode);
    } catch {
      // ignore storage errors
    }
  };

  // Prefer live WS tick from preferred source, fallback to alternate
  const livePrice = useMemo(() => {
    const p1 = livePrices[`${source}:${symbol}`]?.price;
    const p2 = livePrices[`mexc:${symbol}`]?.price;
    const p3 = livePrices[`binance:${symbol}`]?.price;
    const scanPx = scanner.find((s) => s.symbol === symbol)?.price;
    const lastCandlePx = liveCandle?.close ?? candles[candles.length - 1]?.close;
    return p1 ?? p2 ?? p3 ?? scanPx ?? lastCandlePx ?? 0;
  }, [livePrices, source, symbol, scanner, liveCandle, candles]);

  // Seed limit price cleanly when switching pairs
  useEffect(() => {
    if (livePrice > 0 && !limitPriceInput) {
      setLimitPriceInput(String(livePrice));
    }
  }, [livePrice, limitPriceInput]);

  // Apply WS klines matching active manual chart
  useEffect(() => {
    if (!latestKline) return;
    if (latestKline.symbol === symbol && latestKline.timeframe === timeframe) {
      setLiveCandle(latestKline.candle);
    }
  }, [latestKline, symbol, timeframe]);

  // Load candles on pair/timeframe change
  const loadCandles = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/candles?symbol=${encodeURIComponent(symbol)}&source=${source}&timeframe=${timeframe}`
      );
      if (!res.ok) return;
      const d = (await res.json()) as { candles: Candle[] };
      setCandles(d.candles ?? []);
      const last = d.candles?.[d.candles.length - 1] ?? null;
      setLiveCandle(last);
      onChartUpdateSubscribe?.(symbol, source);
    } catch {
      // ignore transient error
    }
  }, [symbol, source, timeframe, onChartUpdateSubscribe]);

  useEffect(() => {
    void loadCandles();
  }, [loadCandles]);

  // Poll live public order book, recent trades, and bot hint (MEXC first, Binance fallback)
  useEffect(() => {
    let active = true;
    const fetchBookAndHint = async () => {
      try {
        const [bookRes, hintRes] = await Promise.all([
          fetch(`/api/manual/book?symbol=${encodeURIComponent(symbol)}&source=${source}`),
          fetch(`/api/manual/hint?symbol=${encodeURIComponent(symbol)}&source=${source}`)
        ]);
        if (!active) return;
        if (bookRes.ok) {
          const bd = (await bookRes.json()) as {
            book: PublicOrderBook;
            recentTrades: PublicMarketTrade[];
            source: ExchangeSource;
          };
          setBook(bd.book);
          setRecentTrades(bd.recentTrades ?? []);
          setBookSource(bd.source);
        }
        if (hintRes.ok) {
          setHint((await hintRes.json()) as ManualBotHint);
        }
      } catch {
        // leave existing book
      }
    };
    void fetchBookAndHint();
    const timer = window.setInterval(() => void fetchBookAndHint(), 2000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [symbol, source]);

  // Pair list ordered with MEXC pairs first, then Binance
  const pairOptions = useMemo(() => {
    const sorted = [...scanner].sort((a, b) => {
      if (a.source === 'mexc' && b.source !== 'mexc') return -1;
      if (a.source !== 'mexc' && b.source === 'mexc') return 1;
      return b.quoteVolume24h - a.quoteVolume24h;
    });
    const q = pairSearch.trim().toUpperCase();
    if (!q) return sorted;
    return sorted.filter((p) => p.symbol.includes(q) || p.source.toUpperCase().includes(q));
  }, [scanner, pairSearch]);

  const activeScannerRow = useMemo(
    () =>
      scanner.find((s) => s.symbol === symbol && s.source === source) ??
      scanner.find((s) => s.symbol === symbol) ??
      null,
    [scanner, symbol, source]
  );

  // Derived 24h high/low from loaded candles if present
  const stats24h = useMemo(() => {
    if (candles.length === 0) return { high: null, low: null };
    const lookback = timeframe === '1m' ? 1440 : timeframe === '5m' ? 288 : timeframe === '15m' ? 96 : 24;
    const slice = candles.slice(-Math.min(lookback, candles.length));
    let high = -Infinity;
    let low = Infinity;
    for (const c of slice) {
      if (c.high > high) high = c.high;
      if (c.low < low) low = c.low;
    }
    return {
      high: Number.isFinite(high) ? high : null,
      low: Number.isFinite(low) ? low : null
    };
  }, [candles, timeframe]);

  // Order sizing & isolated liquidation math preview
  const refPrice = orderType === 'limit' && Number(limitPriceInput) > 0 ? Number(limitPriceInput) : livePrice;
  const parsedSize = Number(sizeInput) || 0;
  const notionalUsd = sizeUnit === 'coins' ? parsedSize * refPrice : parsedSize;
  const marginRequired = leverage > 0 ? notionalUsd / leverage : notionalUsd;
  const feeRate = manualSnap.feeRatePct / 100;
  const slipRate = manualSnap.slippageBps / 10_000;
  const estFee = notionalUsd * feeRate;
  const estSlipUsd = orderType === 'market' ? notionalUsd * slipRate : 0;
  const estFillPrice =
    orderType === 'market'
      ? side === 'long'
        ? refPrice * (1 + slipRate)
        : refPrice * (1 - slipRate)
      : refPrice;
  const estLiqPrice = estFillPrice > 0 ? estimateLiquidationPrice(estFillPrice, side, leverage) : 0;

  const setPercentSize = (pct: number) => {
    if (refPrice <= 0 || pct <= 0) {
      setSizeInput('0');
      return;
    }
    const maxNotional = manualSnap.wallet.availableMargin * leverage * (pct / 100) * 0.99;
    if (sizeUnit === 'usdt') {
      setSizeInput(Math.max(0, maxNotional).toFixed(2));
    } else {
      setSizeInput(Math.max(0, maxNotional / refPrice).toFixed(refPrice >= 10 ? 4 : 1));
    }
  };

  const handleSubmitOrder = async () => {
    setFormError(null);
    if (parsedSize <= 0) {
      setFormError('Enter an amount greater than 0.');
      return;
    }
    if (orderType === 'limit' && (!Number(limitPriceInput) || Number(limitPriceInput) <= 0)) {
      setFormError('Enter a valid limit price.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch('/api/manual/order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol,
          source,
          side,
          orderType,
          leverage,
          sizeUnit,
          sizeValue: parsedSize,
          limitPrice: orderType === 'limit' ? Number(limitPriceInput) : null,
          takeProfit: useTpSl && tpInput ? Number(tpInput) : null,
          stopLoss: useTpSl && slInput ? Number(slInput) : null
        })
      });
      const data = await res.json();
      if (!res.ok) {
        setFormError(data.error ?? `Order rejected (HTTP ${res.status})`);
        return;
      }
      if (data.snapshot) onManualSnap(data.snapshot);
      onToast(
        orderType === 'limit'
          ? `Limit ${side.toUpperCase()} placed: ${symbol} @ ${fmtPrice(Number(limitPriceInput))}`
          : `Opened ${side.toUpperCase()} ${leverage}x ${symbol} (${fmtUsd(notionalUsd)}) — DEMO only.`
      );
      setDockTab(orderType === 'limit' ? 'orders' : 'positions');
    } catch (err) {
      setFormError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleClosePosition = async (id: string, sym: string) => {
    const res = await fetch(`/api/manual/positions/${id}/close`, { method: 'POST' });
    const data = await res.json();
    if (res.ok && data.snapshot) {
      onManualSnap(data.snapshot);
      onToast(`Closed ${sym} (${fmtUsd(data.trade?.netPnl, true)}).`);
    }
  };

  const handleCloseAll = async () => {
    const res = await fetch('/api/manual/positions/close-all', { method: 'POST' });
    const data = await res.json();
    if (res.ok && data.snapshot) {
      onManualSnap(data.snapshot);
      onToast(`Closed ${data.closedCount ?? 0} manual position(s).`);
    }
  };

  const handleCancelOrder = async (id: string) => {
    const res = await fetch(`/api/manual/orders/${id}/cancel`, { method: 'POST' });
    const data = await res.json();
    if (res.ok && data.snapshot) {
      onManualSnap(data.snapshot);
      onToast('Cancelled open limit order.');
    }
  };

  // Horizontal price lines for open manual position on active pair
  const chartExtraLines = useMemo<ChartPriceLineSpec[]>(() => {
    const pos = manualSnap.positions.find((p) => p.symbol === symbol);
    if (!pos) return [];
    const lines: ChartPriceLineSpec[] = [
      {
        price: pos.entryPrice,
        color: pos.side === 'long' ? '#0ECB81' : '#F6465D',
        title: `${pos.side.toUpperCase()} ${pos.leverage}x`,
        lineStyle: 0
      },
      {
        price: pos.liqPrice,
        color: '#F0B90B',
        title: 'Liq',
        lineStyle: 2
      }
    ];
    if (pos.takeProfit) lines.push({ price: pos.takeProfit, color: '#0ECB81', title: 'TP', lineStyle: 2 });
    if (pos.stopLoss) lines.push({ price: pos.stopLoss, color: '#F6465D', title: 'SL', lineStyle: 2 });
    return lines;
  }, [manualSnap.positions, symbol]);

  const maxBidTotal = book?.bids.length ? Math.max(...book.bids.map((b) => b.total), 1) : 1;
  const maxAskTotal = book?.asks.length ? Math.max(...book.asks.map((a) => a.total), 1) : 1;
  const changeUp = (activeScannerRow?.priceChange24h ?? 0) >= 0;

  return (
    <div className="mx-shell">
      {/* 1. Top Ticker Header Bar (MEXC Futures arrangement, plain DEMO mark) */}
      <header className="mx-tickerbar">
        <div className="mx-ticker-left">
          <span className="mx-demo-mark">DEMO</span>

          {/* Pair Dropdown */}
          <div style={{ position: 'relative' }}>
            <button
              type="button"
              className="mx-pair-trigger"
              onClick={() => setShowPairMenu((v) => !v)}
              aria-expanded={showPairMenu}
            >
              <div>
                <div className="mx-pair-title">
                  {symbol} <span className="mx-perp-tag">Perpetual</span>
                </div>
                <div className="mx-pair-sub">Isolated · {source.toUpperCase()} public feed</div>
              </div>
              <ChevronDown size={14} className="muted" />
            </button>

            {showPairMenu && (
              <div className="mx-pair-popover">
                <div className="mx-popover-search">
                  <Search size={13} className="muted" />
                  <input
                    autoFocus
                    type="text"
                    placeholder="Search contract (e.g. BTC, SOL, SKYAI)"
                    value={pairSearch}
                    onChange={(e) => setPairSearch(e.target.value)}
                  />
                  <button type="button" className="mx-icon-btn" onClick={() => setShowPairMenu(false)}>
                    <X size={13} />
                  </button>
                </div>
                <div className="mx-popover-list">
                  {pairOptions.map((p) => (
                    <button
                      key={`${p.source}:${p.symbol}`}
                      type="button"
                      className="mx-pair-row"
                      onClick={() => {
                        setSymbol(p.symbol);
                        setSource(p.source);
                        setLimitPriceInput(String(p.price));
                        setShowPairMenu(false);
                      }}
                    >
                      <span className="mx-pair-row-name">
                        {p.symbol}
                        <span className="mx-src-pill">{p.source}</span>
                      </span>
                      <span className="tabular">{fmtPrice(p.price)}</span>
                      <span className={`tabular ${p.priceChange24h >= 0 ? 'mx-up' : 'mx-down'}`}>
                        {fmtPct(p.priceChange24h)}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className={`mx-last-price tabular ${changeUp ? 'mx-up' : 'mx-down'}`}>
            {fmtPrice(livePrice)}
          </div>

          <div className="mx-stat-group">
            <div className="mx-stat">
              <span>24h Change</span>
              <strong className={`tabular ${changeUp ? 'mx-up' : 'mx-down'}`}>
                {activeScannerRow ? fmtPct(activeScannerRow.priceChange24h) : '—'}
              </strong>
            </div>
            <div className="mx-stat">
              <span>24h High</span>
              <strong className="tabular">{fmtPrice(stats24h.high)}</strong>
            </div>
            <div className="mx-stat">
              <span>24h Low</span>
              <strong className="tabular">{fmtPrice(stats24h.low)}</strong>
            </div>
            <div className="mx-stat">
              <span>24h Vol (USDT)</span>
              <strong className="tabular">
                {activeScannerRow ? fmtCompactUsd(activeScannerRow.quoteVolume24h) : '—'}
              </strong>
            </div>
            <div className="mx-stat">
              <span>Book Source</span>
              <strong className="tabular">{bookSource.toUpperCase()}</strong>
            </div>
          </div>
        </div>

        {/* Read-only Bot Signal Hint */}
        <div className="mx-hint" title="Read-only hint from bot scanner. Manual Trading NEVER auto-enters.">
          <span className="mx-hint-label">Bot hint</span>
          {hint?.krutons && (
            <span className={`krutons-chip ${tierClass(hint.krutons.tier)}`} style={{ minWidth: 28, fontSize: 10.5 }}>
              K{Math.round(hint.krutons.total)}
            </span>
          )}
          <span className={`mx-bias ${hint?.bias === 'Long' ? 'mx-up' : hint?.bias === 'Short' ? 'mx-down' : ''}`}>
            {hint?.bias ?? 'Neutral'}
          </span>
          <span className="mx-hint-meta">
            {hint?.trendLabel ?? '—'} · Vol {(hint?.volumeSurge ?? 1).toFixed(1)}x
          </span>
          {hint?.whale && (
            <>
              <span className="mx-divider" style={{ margin: '0 2px' }} />
              <span className="mx-hint-label" title="Read-only live public whale activity (never auto-enters).">
                Whale
              </span>
              <span className="mx-hint-meta tabular">
                {hint.whale.wallSide !== 'none'
                  ? hint.whale.wallPersistent
                    ? `${hint.whale.wallSide === 'bid' ? 'Bid' : 'Ask'} ${hint.whale.wallMultiple}x`
                    : `unconfirmed ${hint.whale.wallMultiple}x`
                  : 'no wall'}{' '}
                ·{' '}
                <span className={hint.whale.takerImbalance1h > 0.05 ? 'mx-up' : hint.whale.takerImbalance1h < -0.05 ? 'mx-down' : ''}>
                  {hint.whale.takerImbalance1h >= 0 ? '+' : ''}{Math.round(hint.whale.takerImbalance1h * 100)}%
                </span>
                {hint.whale.bigTradeCount > 0 ? ` · ${hint.whale.bigTradeCount} big` : ''}
              </span>
            </>
          )}
          {hint?.guard && (
            <>
              <span className="mx-hint-sep">|</span>
              <ExecutionGuardBadge guard={hint.guard} compact />
            </>
          )}
        </div>
      </header>

      {/* 2. Tight-Gutter 3-Column Trading Workspace */}
      <div className="mx-workspace">
        {/* Left: Live Chart Panel */}
        <section className="mx-panel mx-chart-panel">
          <div className="mx-chart-toolbar">
            <div className="mx-toolbar-left">
              <span className="mx-tool-label">Time</span>
              {(['1m', '5m', '15m', '1h'] as Timeframe[]).map((tf) => (
                <button
                  key={tf}
                  type="button"
                  className={`mx-tool-btn tabular ${timeframe === tf ? 'active' : ''}`}
                  onClick={() => setTimeframe(tf)}
                >
                  {tf}
                </button>
              ))}
              <span className="mx-divider" />
              <div className="mx-chart-switch" role="group" aria-label="Chart type">
                <button
                  type="button"
                  className={`mx-tool-btn ${chartMode === 'candles' ? 'active' : ''}`}
                  onClick={() => handleSelectChartMode('candles')}
                >
                  Candles
                </button>
                <button
                  type="button"
                  className={`mx-tool-btn ${chartMode === 'line' ? 'active' : ''}`}
                  onClick={() => handleSelectChartMode('line')}
                >
                  Line
                </button>
              </div>
            </div>
            <div className="mx-toolbar-right">
              <span className="mx-tool-meta">PAPER ONLY · Tick-by-tick live stream</span>
            </div>
          </div>

          <div className="mx-chart-canvas">
            <LiveChart
              candles={candles}
              liveCandle={liveCandle}
              livePrice={livePrice}
              extraLines={chartExtraLines}
              height={495}
              symbol={`mx:${source}:${symbol}:${timeframe}`}
              chartMode={chartMode}
              bgColor="#0B0E11"
              gridColor="#171B22"
              upColor="#0ECB81"
              downColor="#F6465D"
              lineColor="#0ECB81"
            />
          </div>
        </section>

        {/* Center: Order Book & Market Trades */}
        <section className="mx-panel mx-book-panel">
          <div className="mx-subtabs">
            <button
              type="button"
              className={`mx-subtab ${bookTab === 'book' ? 'active' : ''}`}
              onClick={() => setBookTab('book')}
            >
              Order Book
            </button>
            <button
              type="button"
              className={`mx-subtab ${bookTab === 'trades' ? 'active' : ''}`}
              onClick={() => setBookTab('trades')}
            >
              Market Trades
            </button>
          </div>

          {bookTab === 'book' ? (
            <div className="mx-book-body">
              <div className="mx-book-cols">
                <span>Price (USDT)</span>
                <span style={{ textAlign: 'right' }}>Size</span>
                <span style={{ textAlign: 'right' }}>Sum</span>
              </div>
              {!book || (book.asks.length === 0 && book.bids.length === 0) ? (
                <div className="mx-empty">Waiting for live order book…</div>
              ) : (
                <>
                  <div className="mx-book-rows">
                    {book.asks.slice(-11).map((a, i) => (
                      <button
                        key={`a-${i}`}
                        type="button"
                        className="mx-book-row"
                        onClick={() => {
                          setOrderType('limit');
                          setLimitPriceInput(String(a.price));
                        }}
                      >
                        <span className="mx-depth ask" style={{ width: `${Math.min(100, (a.total / maxAskTotal) * 100)}%` }} />
                        <span className="mx-down tabular">{fmtPrice(a.price)}</span>
                        <span className="tabular" style={{ textAlign: 'right' }}>{a.qty.toFixed(a.qty < 1 ? 4 : 1)}</span>
                        <span className="tabular mx-muted" style={{ textAlign: 'right' }}>{a.total.toFixed(a.total < 1 ? 3 : 1)}</span>
                      </button>
                    ))}
                  </div>
                  <div className="mx-mid-bar">
                    <span className={`mx-mid-price tabular ${changeUp ? 'mx-up' : 'mx-down'}`}>
                      {fmtPrice(livePrice)}
                    </span>
                    <span className="mx-mid-sub">{bookSource.toUpperCase()} live</span>
                  </div>
                  <div className="mx-book-rows">
                    {book.bids.slice(0, 11).map((b, i) => (
                      <button
                        key={`b-${i}`}
                        type="button"
                        className="mx-book-row"
                        onClick={() => {
                          setOrderType('limit');
                          setLimitPriceInput(String(b.price));
                        }}
                      >
                        <span className="mx-depth bid" style={{ width: `${Math.min(100, (b.total / maxBidTotal) * 100)}%` }} />
                        <span className="mx-up tabular">{fmtPrice(b.price)}</span>
                        <span className="tabular" style={{ textAlign: 'right' }}>{b.qty.toFixed(b.qty < 1 ? 4 : 1)}</span>
                        <span className="tabular mx-muted" style={{ textAlign: 'right' }}>{b.total.toFixed(b.total < 1 ? 3 : 1)}</span>
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          ) : (
            <div className="mx-book-body">
              <div className="mx-book-cols">
                <span>Price (USDT)</span>
                <span style={{ textAlign: 'right' }}>Size</span>
                <span style={{ textAlign: 'right' }}>Time</span>
              </div>
              {recentTrades.length === 0 ? (
                <div className="mx-empty">Waiting for live trades…</div>
              ) : (
                <div className="mx-book-rows" style={{ maxHeight: 465, overflowY: 'auto' }}>
                  {recentTrades.map((t) => (
                    <div key={t.id} className="mx-book-row">
                      <span className={`tabular ${t.side === 'buy' ? 'mx-up' : 'mx-down'}`}>{fmtPrice(t.price)}</span>
                      <span className="tabular" style={{ textAlign: 'right' }}>{t.qty.toFixed(t.qty < 1 ? 4 : 1)}</span>
                      <span className="tabular mx-muted" style={{ textAlign: 'right', fontSize: 10.5 }}>{fmtTime(t.time)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>

        {/* Right: Order Entry Panel (MEXC Futures Control Order) */}
        <section className="mx-panel mx-order-panel">
          <div className="mx-order-top">
            <span className="mx-mode-pill">Isolated</span>
            <button
              type="button"
              className="mx-lev-btn tabular"
              onClick={() => setShowLevPanel((v) => !v)}
            >
              {leverage}x
            </button>
          </div>

          {showLevPanel && (
            <div className="mx-lev-drawer">
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5 }}>
                <span className="mx-muted">Leverage (paper only)</span>
                <span className="tabular" style={{ color: '#F0B90B', fontWeight: 600 }}>{leverage}x</span>
              </div>
              <input
                type="range"
                min={1}
                max={20}
                step={1}
                value={leverage}
                onChange={(e) => setLeverage(Number(e.target.value))}
                style={{ width: '100%', accentColor: '#F0B90B' }}
              />
              <div className="mx-lev-presets">
                {LEVERAGE_PRESETS.map((lv) => (
                  <button
                    key={lv}
                    type="button"
                    className={`mx-preset-btn tabular ${leverage === lv ? 'active' : ''}`}
                    onClick={() => setLeverage(lv)}
                  >
                    {lv}x
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Open Long / Open Short Tabs */}
          <div className="mx-side-tabs">
            <button
              type="button"
              className={`mx-side-tab long ${side === 'long' ? 'active' : ''}`}
              onClick={() => setSide('long')}
            >
              Open Long
            </button>
            <button
              type="button"
              className={`mx-side-tab short ${side === 'short' ? 'active' : ''}`}
              onClick={() => setSide('short')}
            >
              Open Short
            </button>
          </div>

          {/* Limit / Market */}
          <div className="mx-ordertype-row">
            <button
              type="button"
              className={`mx-ot-btn ${orderType === 'limit' ? 'active' : ''}`}
              onClick={() => {
                setOrderType('limit');
                if (!limitPriceInput && livePrice > 0) setLimitPriceInput(String(livePrice));
              }}
            >
              Limit
            </button>
            <button
              type="button"
              className={`mx-ot-btn ${orderType === 'market' ? 'active' : ''}`}
              onClick={() => setOrderType('market')}
            >
              Market
            </button>
          </div>

          {/* Price Input */}
          <div className="mx-input-group">
            <span className="mx-input-label">Price</span>
            {orderType === 'limit' ? (
              <input
                type="number"
                step="any"
                value={limitPriceInput}
                onChange={(e) => setLimitPriceInput(e.target.value)}
                placeholder={String(livePrice)}
              />
            ) : (
              <input type="text" readOnly value="Market Price" className="mx-readonly" />
            )}
            {orderType === 'limit' ? (
              <button
                type="button"
                className="mx-inline-link"
                onClick={() => setLimitPriceInput(String(livePrice))}
              >
                Last
              </button>
            ) : (
              <span className="mx-input-suffix">USDT</span>
            )}
          </div>

          {/* Quantity / Amount Input */}
          <div className="mx-input-group">
            <span className="mx-input-label">Amount</span>
            <input
              type="number"
              step="any"
              min="0"
              value={sizeInput}
              onChange={(e) => setSizeInput(e.target.value)}
            />
            <button
              type="button"
              className="mx-inline-link"
              onClick={() => setSizeUnit((u) => (u === 'usdt' ? 'coins' : 'usdt'))}
              title="Toggle USDT or Coins"
            >
              {sizeUnit === 'usdt' ? 'USDT' : symbol.replace('USDT', '')} ⇄
            </button>
          </div>

          {/* Quick Percent Selector */}
          <div className="mx-pct-row">
            {[0, 25, 50, 75, 100].map((pct) => (
              <button
                key={pct}
                type="button"
                className="mx-preset-btn tabular"
                onClick={() => setPercentSize(pct)}
              >
                {pct}%
              </button>
            ))}
          </div>

          {/* Inline Leverage Quick Selector (always visible for fast flow) */}
          <div className="mx-lev-presets">
            {LEVERAGE_PRESETS.map((lv) => (
              <button
                key={lv}
                type="button"
                className={`mx-preset-btn tabular ${leverage === lv ? 'active' : ''}`}
                onClick={() => setLeverage(lv)}
              >
                {lv}x
              </button>
            ))}
          </div>

          {/* TP / SL Toggle */}
          <label className="mx-check-row">
            <input
              type="checkbox"
              checked={useTpSl}
              onChange={(e) => setUseTpSl(e.target.checked)}
            />
            <span>TP / SL</span>
          </label>

          {useTpSl && (
            <div className="mx-tpsl-grid">
              <div className="mx-input-group compact">
                <span className="mx-input-label">TP</span>
                <input
                  type="number"
                  step="any"
                  placeholder="Price"
                  value={tpInput}
                  onChange={(e) => setTpInput(e.target.value)}
                />
              </div>
              <div className="mx-input-group compact">
                <span className="mx-input-label">SL</span>
                <input
                  type="number"
                  step="any"
                  placeholder="Price"
                  value={slInput}
                  onChange={(e) => setSlInput(e.target.value)}
                />
              </div>
            </div>
          )}

          {formError && <div className="mx-error">{formError}</div>}

          {/* Primary Action Button */}
          <button
            type="button"
            disabled={submitting || livePrice <= 0}
            className={`mx-submit-btn ${side === 'long' ? 'long' : 'short'}`}
            onClick={() => void handleSubmitOrder()}
          >
            {submitting
              ? 'Submitting…'
              : `${side === 'long' ? 'Open Long' : 'Open Short'} (${orderType === 'limit' ? 'Limit' : 'Market'})`}
          </button>

          {/* Pre-order Estimates */}
          <div className="mx-meta-list tabular">
            <div>
              <span>Avail</span>
              <strong>{fmtUsd(manualSnap.wallet.availableMargin)}</strong>
            </div>
            <div>
              <span>Cost (Margin)</span>
              <strong>{fmtUsd(marginRequired)}</strong>
            </div>
            <div>
              <span>Notional</span>
              <strong>{fmtUsd(notionalUsd)}</strong>
            </div>
            <div>
              <span>Est. Fee ({manualSnap.feeRatePct}%)</span>
              <strong>{fmtUsd(estFee)}</strong>
            </div>
            <div>
              <span>Est. Slippage</span>
              <strong>{fmtUsd(estSlipUsd)}</strong>
            </div>
            <div>
              <span>Est. Liq. Price</span>
              <strong style={{ color: '#F0B90B' }}>{fmtPrice(estLiqPrice)}</strong>
            </div>
          </div>

          {/* Separate Manual Assets Mini-Panel */}
          <div className="mx-assets-card">
            <div className="mx-assets-head">
              <span>Assets (USDT — DEMO)</span>
              <span className="mx-muted" style={{ fontSize: 10 }}>Separate wallet</span>
            </div>
            <div className="mx-meta-list tabular">
              <div>
                <span>Equity</span>
                <strong>{fmtUsd(manualSnap.wallet.equity)}</strong>
              </div>
              <div>
                <span>Unrealized PNL</span>
                <strong className={manualSnap.wallet.unrealizedPnlUsd >= 0 ? 'mx-up' : 'mx-down'}>
                  {fmtUsd(manualSnap.wallet.unrealizedPnlUsd, true)}
                </strong>
              </div>
              <div>
                <span>Realized PNL</span>
                <strong className={manualSnap.wallet.realizedPnlUsd >= 0 ? 'mx-up' : 'mx-down'}>
                  {fmtUsd(manualSnap.wallet.realizedPnlUsd, true)}
                </strong>
              </div>
            </div>
          </div>
        </section>
      </div>

      {/* 3. Bottom Positions / Open Orders / History / Assets Dock */}
      <section className="mx-panel mx-dock-panel">
        <div className="mx-dock-head">
          <div className="mx-dock-tabs" role="tablist">
            <button
              type="button"
              className={`mx-dock-tab ${dockTab === 'positions' ? 'active' : ''}`}
              onClick={() => setDockTab('positions')}
            >
              Positions ({manualSnap.positions.length})
            </button>
            <button
              type="button"
              className={`mx-dock-tab ${dockTab === 'orders' ? 'active' : ''}`}
              onClick={() => setDockTab('orders')}
            >
              Open Orders ({manualSnap.openOrders.length})
            </button>
            <button
              type="button"
              className={`mx-dock-tab ${dockTab === 'history' ? 'active' : ''}`}
              onClick={() => setDockTab('history')}
            >
              Order History ({manualSnap.tradeHistory.length})
            </button>
            <button
              type="button"
              className={`mx-dock-tab ${dockTab === 'assets' ? 'active' : ''}`}
              onClick={() => setDockTab('assets')}
            >
              Assets
            </button>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span className="mx-muted tabular" style={{ fontSize: 11.5 }}>
              Manual Equity: <strong style={{ color: '#EAECEF' }}>{fmtUsd(manualSnap.wallet.equity)}</strong>
            </span>
            {manualSnap.positions.length > 0 && (
              <button type="button" className="mx-closeall-btn" onClick={() => void handleCloseAll()}>
                Close All
              </button>
            )}
          </div>
        </div>

        <div className="table-wrap mx-table-wrap">
          {dockTab === 'positions' &&
            (manualSnap.positions.length === 0 ? (
              <div className="mx-empty">No open positions.</div>
            ) : (
              <table className="mx-table">
                <thead>
                  <tr>
                    <th>Contracts</th>
                    <th>Side</th>
                    <th className="num">Lev</th>
                    <th className="num">Size (USDT)</th>
                    <th className="num">Margin</th>
                    <th className="num">Entry Price</th>
                    <th className="num">Mark Price</th>
                    <th className="num">Est. Liq. Price</th>
                    <th className="num">TP / SL</th>
                    <th className="num">Unrealized PNL (ROE%)</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {manualSnap.positions.map((p) => (
                    <tr key={p.id}>
                      <td>
                        <button
                          type="button"
                          className="mx-link-sym"
                          onClick={() => {
                            setSymbol(p.symbol);
                            setSource(p.source);
                          }}
                        >
                          {p.symbol} <span className="mx-muted">Perp</span>
                        </button>
                      </td>
                      <td>
                        <span className={p.side === 'long' ? 'mx-up' : 'mx-down'} style={{ fontWeight: 600 }}>
                          {p.side === 'long' ? 'Long' : 'Short'}
                        </span>
                      </td>
                      <td className="num tabular">{p.leverage}x</td>
                      <td className="num tabular">{fmtUsd(p.notional)}</td>
                      <td className="num tabular">{fmtUsd(p.margin)}</td>
                      <td className="num tabular">{fmtPrice(p.entryPrice)}</td>
                      <td className="num tabular">{fmtPrice(p.currentPrice)}</td>
                      <td className="num tabular" style={{ color: '#F0B90B' }}>{fmtPrice(p.liqPrice)}</td>
                      <td className="num tabular mx-muted">
                        {p.takeProfit ? fmtPrice(p.takeProfit) : '—'} / {p.stopLoss ? fmtPrice(p.stopLoss) : '—'}
                      </td>
                      <td className={`num tabular ${p.unrealizedPnl >= 0 ? 'mx-up' : 'mx-down'}`}>
                        {fmtUsd(p.unrealizedPnl, true)} ({fmtPct(p.roePct)})
                      </td>
                      <td>
                        <button
                          type="button"
                          className="mx-row-action"
                          onClick={() => void handleClosePosition(p.id, p.symbol)}
                        >
                          Close
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ))}

          {dockTab === 'orders' &&
            (manualSnap.openOrders.length === 0 ? (
              <div className="mx-empty">No open orders.</div>
            ) : (
              <table className="mx-table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Contracts</th>
                    <th>Side</th>
                    <th className="num">Lev</th>
                    <th className="num">Amount (USDT)</th>
                    <th className="num">Order Price</th>
                    <th className="num">Reserved Margin</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {manualSnap.openOrders.map((o) => (
                    <tr key={o.id}>
                      <td className="tabular mx-muted">{fmtDateTime(o.createdAt)}</td>
                      <td style={{ fontWeight: 500 }}>{o.symbol}</td>
                      <td className={o.side === 'long' ? 'mx-up' : 'mx-down'}>
                        {o.side === 'long' ? 'Long' : 'Short'}
                      </td>
                      <td className="num tabular">{o.leverage}x</td>
                      <td className="num tabular">{fmtUsd(o.sizeUsdt)}</td>
                      <td className="num tabular">{fmtPrice(o.limitPrice)}</td>
                      <td className="num tabular">{fmtUsd(o.reservedMargin)}</td>
                      <td>
                        <button type="button" className="mx-row-action" onClick={() => void handleCancelOrder(o.id)}>
                          Cancel
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ))}

          {dockTab === 'history' &&
            (manualSnap.tradeHistory.length === 0 ? (
              <div className="mx-empty">No order history yet.</div>
            ) : (
              <table className="mx-table">
                <thead>
                  <tr>
                    <th>Closed</th>
                    <th>Contracts</th>
                    <th>Side</th>
                    <th className="num">Lev</th>
                    <th className="num">Size (USDT)</th>
                    <th className="num">Entry → Exit</th>
                    <th className="num">Fees + Slip</th>
                    <th className="num">Realized PNL (ROE%)</th>
                    <th>Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {manualSnap.tradeHistory.map((t) => (
                    <tr key={t.id}>
                      <td className="tabular mx-muted">{fmtDateTime(t.closedAt)}</td>
                      <td style={{ fontWeight: 500 }}>{t.symbol}</td>
                      <td className={t.side === 'long' ? 'mx-up' : 'mx-down'} style={{ fontWeight: 600 }}>
                        {t.side === 'long' ? 'Long' : 'Short'}
                      </td>
                      <td className="num tabular">{t.leverage}x</td>
                      <td className="num tabular">{fmtUsd(t.notional)}</td>
                      <td className="num tabular">
                        {fmtPrice(t.entryPrice)} → {fmtPrice(t.exitPrice)}
                      </td>
                      <td className="num tabular mx-muted">{fmtUsd(t.totalFees + t.totalSlippageUsd)}</td>
                      <td className={`num tabular ${t.netPnl >= 0 ? 'mx-up' : 'mx-down'}`}>
                        {fmtUsd(t.netPnl, true)} ({fmtPct(t.roePct)})
                      </td>
                      <td className="mx-muted">{t.closeReason.replace('_', ' ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ))}

          {dockTab === 'assets' && (
            <div style={{ padding: '14px 16px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 12 }}>
              <div className="mx-asset-tile">
                <span>Wallet Balance</span>
                <strong className="tabular">{fmtUsd(manualSnap.wallet.balance)}</strong>
              </div>
              <div className="mx-asset-tile">
                <span>Equity</span>
                <strong className="tabular">{fmtUsd(manualSnap.wallet.equity)}</strong>
              </div>
              <div className="mx-asset-tile">
                <span>Available Margin</span>
                <strong className="tabular">{fmtUsd(manualSnap.wallet.availableMargin)}</strong>
              </div>
              <div className="mx-asset-tile">
                <span>Used Margin</span>
                <strong className="tabular">{fmtUsd(manualSnap.wallet.usedMargin)}</strong>
              </div>
              <div className="mx-asset-tile">
                <span>Realized PNL</span>
                <strong className={`tabular ${manualSnap.wallet.realizedPnlUsd >= 0 ? 'mx-up' : 'mx-down'}`}>
                  {fmtUsd(manualSnap.wallet.realizedPnlUsd, true)}
                </strong>
              </div>
              <div className="mx-asset-tile">
                <span>Total Fees + Slippage</span>
                <strong className="tabular">{fmtUsd(manualSnap.wallet.totalFeesUsd + manualSnap.wallet.totalSlippageUsd)}</strong>
              </div>
              {hint?.regime && (
                <div className="mx-asset-tile">
                  <span>Active Pair Regime</span>
                  <strong>{REGIME_LABELS[hint.regime]}</strong>
                </div>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
