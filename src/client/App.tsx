import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  BookOpen,
  Crosshair,
  History,
  Lock,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Settings,
  ShieldAlert,
  TrendingUp
} from 'lucide-react';
import type { ManualSnapshot } from '../shared/manual-types';
import type {
  Candle,
  ClosedTrade,
  DashboardSnapshot,
  ExchangeSource,
  KrutonsWeights,
  RiskSettings,
  Timeframe
} from '../shared/types';
import {
  HARD_RISK_LIMITS,
  REGIME_LABELS,
  STRATEGY_META
} from '../shared/types';
import { EquityChart } from './EquityChart';
import {
  agoLabel,
  fmtCompactUsd,
  fmtDateTime,
  fmtDuration,
  fmtPct,
  fmtPrice,
  fmtTime,
  fmtUsd,
  tierClass
} from './format';
import { BotDirectionReadoutBox } from './BotDirectionReadoutBox';
import { ExecutionGuardBadge } from './ExecutionGuardBadge';
import { VenueLiquidityPanel } from './VenueLiquidityPanel';
import { LiveChart } from './LiveChart';
import { ManualTrading } from './ManualTrading';
import { TokenSearchPanel } from './TokenSearchPanel';

type TabId = 'terminal' | 'manual' | 'strategies' | 'trades' | 'lessons' | 'settings';

const WEIGHT_LABELS: Record<keyof KrutonsWeights, string> = {
  meanReversion: 'Mean reversion',
  momentumTrend: 'Momentum / trend',
  volumeSurge: 'Volume surge',
  volatilityRegime: 'Volatility regime',
  liquidity: 'Liquidity'
};

interface ConfirmState {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<void> | void;
}

export function App() {
  const [tab, setTab] = useState<TabId>('terminal');
  const [snap, setSnap] = useState<DashboardSnapshot | null>(null);
  const [manualSnap, setManualSnap] = useState<ManualSnapshot | null>(null);
  const [latestKline, setLatestKline] = useState<{ symbol: string; source: ExchangeSource; timeframe: Timeframe; candle: Candle } | null>(null);
  const [resetManualBalanceInput, setResetManualBalanceInput] = useState('10000');
  const [wsConnected, setWsConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  // Live chart state
  const [selectedSymbol, setSelectedSymbol] = useState('BTCUSDT');
  const [selectedSource, setSelectedSource] = useState<ExchangeSource>('binance');
  const [timeframe, setTimeframe] = useState<Timeframe>('1m');
  const [candles, setCandles] = useState<Candle[]>([]);
  const [liveCandle, setLiveCandle] = useState<Candle | null>(null);
  const [livePrice, setLivePrice] = useState<number | null>(null);
  const [tickCount, setTickCount] = useState(0);
  const [livePrices, setLivePrices] = useState<Record<string, { price: number; prev: number; ts: number }>>({});

  // Detail selections
  const [selectedTrade, setSelectedTrade] = useState<ClosedTrade | null>(null);
  const [tradeFilter, setTradeFilter] = useState<'all' | 'win' | 'loss'>('all');
  const [expandedStrategy, setExpandedStrategy] = useState<string>('mean_reversion');

  // Risk form draft
  const [riskDraft, setRiskDraft] = useState<RiskSettings | null>(null);
  const [watchlistInput, setWatchlistInput] = useState('');
  const [resetBalanceInput, setResetBalanceInput] = useState('10000');

  // Dialog
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const activeChartRef = useRef({ symbol: 'BTCUSDT', source: 'binance' as ExchangeSource, tf: '1m' as Timeframe });

  useEffect(() => {
    activeChartRef.current = { symbol: selectedSymbol, source: selectedSource, tf: timeframe };
  }, [selectedSymbol, selectedSource, timeframe]);

  useEffect(() => {
    const d = dialogRef.current;
    if (!d) return;
    if (confirmState && !d.open) d.showModal();
    if (!confirmState && d.open) d.close();
  }, [confirmState]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 4000);
  }, []);

  const fetchCandles = useCallback(async (symbol: string, source: ExchangeSource, tf: Timeframe) => {
    try {
      const res = await fetch(`/api/candles?symbol=${encodeURIComponent(symbol)}&source=${source}&timeframe=${tf}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { candles: Candle[] };
      setCandles(data.candles ?? []);
      const last = data.candles?.[data.candles.length - 1] ?? null;
      setLiveCandle(last);
      setLivePrice(last?.close ?? null);
    } catch (err) {
      setError(`Could not load candles for ${symbol}: ${(err as Error).message}`);
    }
  }, []);

  useEffect(() => {
    void fetchCandles(selectedSymbol, selectedSource, timeframe);
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(
        JSON.stringify({ type: 'subscribe_chart', symbol: selectedSymbol, source: selectedSource })
      );
    }
  }, [selectedSymbol, selectedSource, timeframe, fetchCandles]);

  // Initial snapshot + live WebSocket connection with auto-reconnect
  useEffect(() => {
    let closedByUser = false;
    let reconnectTimer: number | null = null;

    const loadInitial = async () => {
      try {
        const [res, mRes] = await Promise.all([
          fetch('/api/snapshot'),
          fetch('/api/manual/snapshot')
        ]);
        if (res.ok) {
          const data = (await res.json()) as DashboardSnapshot;
          setSnap(data);
          setRiskDraft((prev) => prev ?? data.risk);
          setWatchlistInput((prev) => prev || data.risk.customWatchlist.join(', '));
          setError(null);
        }
        if (mRes.ok) {
          setManualSnap((await mRes.json()) as ManualSnapshot);
        }
      } catch (err) {
        setError(`Engine unreachable: ${(err as Error).message}`);
      }
    };

    const connectWs = () => {
      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const url = `${proto}://${window.location.host}/ws`;
      const ws = new WebSocket(url);
      wsRef.current = ws;

      ws.onopen = () => {
        setWsConnected(true);
        setError(null);
        ws.send(
          JSON.stringify({
            type: 'subscribe_chart',
            symbol: activeChartRef.current.symbol,
            source: activeChartRef.current.source
          })
        );
      };

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data) as { type: string; data: any };
          if (msg.type === 'snapshot') {
            const s = msg.data as DashboardSnapshot;
            setSnap(s);
            setRiskDraft((prev) => prev ?? s.risk);
          } else if (msg.type === 'manual_snapshot') {
            setManualSnap(msg.data as ManualSnapshot);
          } else if (msg.type === 'tick') {
            const t = msg.data as { symbol: string; source: ExchangeSource; price: number; prevPrice: number; timestamp: number };
            setTickCount((c) => c + 1);
            setLivePrices((prev) => ({
              ...prev,
              [`${t.source}:${t.symbol}`]: { price: t.price, prev: t.prevPrice, ts: t.timestamp }
            }));
            if (t.symbol === activeChartRef.current.symbol && t.source === activeChartRef.current.source) {
              setLivePrice(t.price);
            }
          } else if (msg.type === 'kline') {
            const k = msg.data as { symbol: string; source: ExchangeSource; timeframe: Timeframe; candle: Candle };
            setLatestKline(k);
            if (
              k.symbol === activeChartRef.current.symbol &&
              k.source === activeChartRef.current.source &&
              k.timeframe === activeChartRef.current.tf
            ) {
              setLiveCandle(k.candle);
              setLivePrice(k.candle.close);
            }
          }
        } catch {
          // ignore malformed message
        }
      };

      ws.onclose = () => {
        setWsConnected(false);
        if (!closedByUser) {
          reconnectTimer = window.setTimeout(connectWs, 2000);
        }
      };
      ws.onerror = () => {
        setWsConnected(false);
      };
    };

    void loadInitial();
    connectWs();

    return () => {
      closedByUser = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
  }, []);

  const apiPost = useCallback(
    async (path: string, body?: unknown, successMsg?: string) => {
      try {
        const res = await fetch(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: body ? JSON.stringify(body) : undefined
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (data?.snapshot) setSnap(data.snapshot);
        else if (data?.engine && data?.wallet) setSnap(data);
        if (successMsg) showToast(successMsg);
        return data;
      } catch (err) {
        setError(`Action failed: ${(err as Error).message}`);
        return null;
      }
    },
    [showToast]
  );

  const selectedScanner = useMemo(() => {
    if (!snap) return null;
    return (
      snap.scanner.find((s) => s.symbol === selectedSymbol && s.source === selectedSource) ??
      snap.scanner.find((s) => s.symbol === selectedSymbol) ??
      snap.scanner[0] ??
      null
    );
  }, [snap, selectedSymbol, selectedSource]);

  const activePositionForChart = useMemo(() => {
    return snap?.positions.find((p) => p.symbol === selectedSymbol && p.source === selectedSource);
  }, [snap, selectedSymbol, selectedSource]);

  const filteredTrades = useMemo(() => {
    if (!snap) return [];
    if (tradeFilter === 'all') return snap.recentTrades;
    return snap.recentTrades.filter((t) => t.outcome === tradeFilter);
  }, [snap, tradeFilter]);

  // Helper live price for scanner rows
  const displayPrice = (sym: string, src: ExchangeSource, fallback: number) =>
    livePrices[`${src}:${sym}`]?.price ?? fallback;

  const isFreshFlash = (sym: string, src: ExchangeSource) => {
    const p = livePrices[`${src}:${sym}`];
    if (!p || Date.now() - p.ts > 1200) return '';
    return p.price > p.prev ? 'up' : p.price < p.prev ? 'down' : '';
  };

  if (!snap) {
    return (
      <div className="shell">
        <div className="topbar">
          <div className="brand-group">
            <span className="brand-mark">
              <span className="brand-dot" />
              Krutons Desk
            </span>
            <span className="paper-badge">
              <Lock size={11} />
              PAPER ONLY
            </span>
          </div>
        </div>
        <div className="empty-state" style={{ marginTop: 80 }}>
          {error ? error : 'Connecting to local paper-trading engine and public market feeds…'}
        </div>
      </div>
    );
  }

  const binanceFeed = snap.engine.feeds.find((f) => f.source === 'binance');
  const mexcFeed = snap.engine.feeds.find((f) => f.source === 'mexc');
  const feedTitle = (f: typeof binanceFeed, fallback: string) => {
    if (!f) return fallback;
    const parts: string[] = [];
    if (f.refreshFailed) {
      parts.push(`Universe refresh failed: ${f.lastRefreshError ?? 'unknown error'} (keeping previous list)`);
    } else if (f.lastError) {
      parts.push(f.lastError);
    } else {
      parts.push(fallback);
    }
    parts.push(`Last good refresh: ${f.lastGoodRefreshAt ? fmtTime(f.lastGoodRefreshAt) : 'never'}`);
    return parts.join(' · ');
  };
  const failedRefreshFeeds = [binanceFeed, mexcFeed].filter((f) => f?.refreshFailed);
  const lastGoodRefreshTimes = [binanceFeed?.lastGoodRefreshAt, mexcFeed?.lastGoodRefreshAt].filter(
    (t): t is number => typeof t === 'number' && t > 0
  );
  const latestGoodRefreshAt = lastGoodRefreshTimes.length > 0 ? Math.max(...lastGoodRefreshTimes) : null;
  const chartLivePrice =
    livePrice ?? displayPrice(selectedSymbol, selectedSource, selectedScanner?.price ?? 0);

  return (
    <div className="shell">
      {/* Top Telemetry Bar */}
      <header className="topbar">
        <div className="brand-group">
          <span className="brand-mark">
            <span className="brand-dot" />
            Krutons Desk
          </span>
          <span className="paper-badge" title="Hard-coded simulation only. No API keys or real orders exist.">
            <Lock size={11} />
            PAPER ONLY
          </span>
          <div className="feed-strip">
            <span
              className={`feed-pill ${binanceFeed?.refreshFailed ? 'warn' : ''}`}
              title={feedTitle(binanceFeed, 'Binance public no-key WebSocket')}
            >
              <span className={`status-dot ${binanceFeed?.refreshFailed ? 'stale' : (binanceFeed?.status ?? 'disconnected')}`} />
              <span>Binance</span>
              <span className="tabular muted">
                {binanceFeed?.status === 'connected'
                  ? `${binanceFeed.symbolsLive}p · ${binanceFeed.latencyMs ?? 0}ms`
                  : binanceFeed?.status ?? 'offline'}
              </span>
              {binanceFeed?.refreshFailed && (
                <span className="tabular" style={{ color: 'var(--accent-amber)', fontSize: 10.5 }}>
                  refresh failed
                </span>
              )}
            </span>
            <span
              className={`feed-pill ${mexcFeed?.refreshFailed ? 'warn' : ''}`}
              title={feedTitle(mexcFeed, 'MEXC public secondary low-cap feed')}
            >
              <span className={`status-dot ${mexcFeed?.refreshFailed ? 'stale' : (mexcFeed?.status ?? 'disconnected')}`} />
              <span>MEXC</span>
              <span className="tabular muted">
                {mexcFeed?.status === 'connected'
                  ? `${mexcFeed.symbolsLive}p · ${agoLabel(mexcFeed.lastTickAt)}`
                  : mexcFeed?.status ?? 'offline'}
              </span>
              {mexcFeed?.refreshFailed && (
                <span className="tabular" style={{ color: 'var(--accent-amber)', fontSize: 10.5 }}>
                  refresh failed
                </span>
              )}
            </span>
          </div>
        </div>

        <div className="wallet-readout">
          <div className="metric-inline">
            <span className="label">Virtual equity</span>
            <span className="value tabular">{fmtUsd(snap.wallet.equity)}</span>
          </div>
          <div className="metric-inline">
            <span className="label">Available cash</span>
            <span className="value tabular">{fmtUsd(snap.wallet.cash)}</span>
          </div>
          <div className="metric-inline">
            <span className="label">Daily P&amp;L</span>
            <span className={`value tabular ${snap.wallet.dailyPnlUsd >= 0 ? 'up' : 'down'}`}>
              {fmtUsd(snap.wallet.dailyPnlUsd, true)} ({fmtPct(snap.wallet.dailyPnlPct)})
            </span>
          </div>
          <div className="metric-inline">
            <span className="label">Open</span>
            <span className="value tabular">
              {snap.positions.length}/{snap.risk.maxConcurrentPositions}
            </span>
          </div>
        </div>

        <div className="topbar-actions">
          {snap.engine.paused ? (
            <button
              type="button"
              className="btn btn-up"
              onClick={() => void apiPost('/api/engine/resume', {}, 'Engine resumed (paper only).')}
            >
              <Play size={13} />
              Resume engine
            </button>
          ) : (
            <button
              type="button"
              className="btn"
              onClick={() => void apiPost('/api/engine/pause', {}, 'Engine paused — no new paper entries.')}
            >
              <Pause size={13} />
              Pause
            </button>
          )}
          <button
            type="button"
            className="btn btn-danger"
            onClick={() =>
              setConfirmState({
                title: 'Trigger kill switch?',
                body: `This will immediately close all ${snap.positions.length} open paper position(s) at simulated market price (with fees/slippage) and pause trading.`,
                confirmLabel: 'Close all & pause',
                danger: true,
                onConfirm: async () => {
                  await apiPost('/api/engine/kill', {}, 'Kill switch executed. All paper positions closed.');
                }
              })
            }
          >
            <ShieldAlert size={13} />
            Kill switch
          </button>
        </div>
      </header>

      {/* Navigation Tabs */}
      <nav className="tabbar" aria-label="Workspace sections">
        <div className="tabs" role="tablist">
          {[
            { id: 'terminal', label: 'Terminal', icon: Activity },
            { id: 'manual', label: 'Manual Trading', icon: Crosshair },
            { id: 'strategies', label: 'Strategies & backtest', icon: BarChart3 },
            { id: 'trades', label: 'Trades & wallet', icon: History },
            { id: 'lessons', label: 'Lessons', icon: BookOpen },
            { id: 'settings', label: 'Settings & risk', icon: Settings }
          ].map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                className={`tab-btn ${tab === t.id ? 'active' : ''}`}
                onClick={() => setTab(t.id as TabId)}
              >
                <Icon size={14} />
                {t.label}
              </button>
            );
          })}
        </div>
        <div className="tab-status-note tabular">
          {wsConnected ? 'WS live' : 'WS reconnecting'} · {tickCount.toLocaleString()} ticks · uptime{' '}
          {fmtDuration(snap.engine.uptimeSeconds)}
        </div>
      </nav>

      {/* Status / Error Banners */}
      {snap.engine.killSwitchTriggered && (
        <div className="notice-banner danger">
          <span>
            <strong>Kill switch active:</strong> {snap.engine.pauseReason ?? 'All paper positions closed.'}
          </span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void apiPost('/api/engine/resume', {}, 'Kill switch cleared, engine resumed.')}
          >
            Reset &amp; resume
          </button>
        </div>
      )}
      {snap.engine.paused && !snap.engine.killSwitchTriggered && (
        <div className="notice-banner warn">
          <span>
            <strong>Engine paused:</strong> {snap.engine.pauseReason ?? 'New entries are halted.'}
          </span>
          <button
            type="button"
            className="btn btn-sm btn-up"
            onClick={() => void apiPost('/api/engine/resume', {}, 'Engine resumed.')}
          >
            Resume
          </button>
        </div>
      )}
      {error && (
        <div className="notice-banner danger">
          <span>{error}</span>
          <button type="button" className="btn btn-sm" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      )}
      {toast && (
        <div className="notice-banner" style={{ background: 'var(--signal-up-soft)', color: '#7ad8bf' }}>
          <span>{toast}</span>
        </div>
      )}

      {/* Main View */}
      <main className="main">
        {tab === 'terminal' && (
          <div className="stack-14">
            <TokenSearchPanel scanner={snap.scanner} />
            <div className="terminal-grid">
              {/* Ranked Scanner Sidebar */}
              <section className="panel" aria-label="Opportunity scanner">
                <div className="panel-header">
                  <div>
                    <h2 className="panel-title">Opportunity scanner</h2>
                    <div className="panel-sub tabular">
                      {snap.scanner.length} ranked USDT pairs
                      {latestGoodRefreshAt ? ` · refreshed ${fmtTime(latestGoodRefreshAt)}` : ''}
                    </div>
                  </div>
                  <span className="tag amber">Krutons ≥ {snap.risk.defaultKrutonsThreshold}</span>
                </div>
                {failedRefreshFeeds.length > 0 && (
                  <div className="scanner-refresh-warn">
                    <AlertTriangle size={12} style={{ flexShrink: 0, marginTop: 1 }} />
                    <span>
                      {failedRefreshFeeds
                        .map((f) => (f?.source === 'binance' ? 'Binance' : 'MEXC'))
                        .join(' & ')}{' '}
                      refresh failed — keeping last good list
                      {latestGoodRefreshAt ? ` (last ok ${fmtTime(latestGoodRefreshAt)})` : ''}.
                    </span>
                  </div>
                )}
                <div className="scanner-list">
                  {snap.scanner.map((row) => {
                    const price = displayPrice(row.symbol, row.source, row.price);
                    const flash = isFreshFlash(row.symbol, row.source);
                    const isSel = row.symbol === selectedSymbol && row.source === selectedSource;
                    return (
                      <button
                        key={`${row.source}:${row.symbol}`}
                        type="button"
                        className={`scanner-row ${isSel ? 'selected' : ''}`}
                        onClick={() => {
                          setSelectedSymbol(row.symbol);
                          setSelectedSource(row.source);
                        }}
                      >
                        <div>
                          <div className="sym-name">
                            {row.symbol.replace('USDT', '')}
                            <span className="sym-src">{row.source}</span>
                            {row.signalReady && (
                              <span className="tag up" style={{ margin: 0, fontSize: 9.5 }}>
                                Signal
                              </span>
                            )}
                          </div>
                          <div className="sym-meta tabular">
                            {fmtCompactUsd(row.quoteVolume24h)} · vol {row.volumeSurge.toFixed(1)}x ·{' '}
                            {REGIME_LABELS[row.regime]}
                          </div>
                          {row.whale && (
                            <div
                              className="sym-meta tabular"
                              style={{ fontSize: 10, color: 'var(--ink-secondary)', marginTop: 1 }}
                              title={`Whale tracker (display only — dropped from Krutons score after A/B test). ${row.whale.spoofCount} vanishing wall(s) ignored.`}
                            >
                              Whale:{' '}
                              {row.whale.wallSide !== 'none'
                                ? row.whale.wallPersistent
                                  ? `${row.whale.wallSide === 'bid' ? 'Bid' : 'Ask'} ${row.whale.wallMultiple}x`
                                  : `spoof? ${row.whale.wallMultiple}x`
                                : 'no wall'}{' '}
                              ·{' '}
                              <span className={row.whale.takerImbalance1h > 0.05 ? 'up' : row.whale.takerImbalance1h < -0.05 ? 'down' : ''}>
                                imb {row.whale.takerImbalance1h >= 0 ? '+' : ''}{Math.round(row.whale.takerImbalance1h * 100)}%
                              </span>
                              {row.whale.bigTradeCount > 0 ? ` · ${row.whale.bigTradeCount} big` : ''}
                            </div>
                          )}
                        </div>
                        <div style={{ textAlign: 'right' }}>
                          <div className={`tabular ${flash}`} style={{ fontSize: 12, fontWeight: 500 }}>
                            {fmtPrice(price)}
                          </div>
                          <div
                            className={`tabular ${row.priceChange24h >= 0 ? 'up' : 'down'}`}
                            style={{ fontSize: 10.5 }}
                          >
                            {fmtPct(row.priceChange24h, 2)}
                          </div>
                        </div>
                        <span
                          className={`krutons-chip ${tierClass(row.krutons.tier)}`}
                          title={`Krutons Level ${row.krutons.total} (${row.krutons.tier})`}
                        >
                          {Math.round(row.krutons.total)}
                        </span>
                      </button>
                    );
                  })}
                  {snap.scanner.length === 0 && (
                    <div className="empty-state">Waiting for live market tickers…</div>
                  )}
                </div>
              </section>

              {/* Right Column: Live Chart + Krutons Readout */}
              <div className="stack-14">
                <section className="panel">
                  <div className="panel-header">
                    <div className="chart-header-stats">
                      <h2 className="panel-title" style={{ fontSize: 15 }}>
                        {selectedSymbol}{' '}
                        <span className="muted" style={{ fontWeight: 400, fontSize: 11.5 }}>
                          ({selectedSource})
                        </span>
                      </h2>
                      <span className="chart-price tabular">{fmtPrice(chartLivePrice)}</span>
                      {selectedScanner && (
                        <>
                          <span
                            className={`tabular ${selectedScanner.priceChange24h >= 0 ? 'up' : 'down'}`}
                            style={{ fontSize: 12.5, fontWeight: 500 }}
                          >
                            {fmtPct(selectedScanner.priceChange24h)}
                          </span>
                          <span className="tag info">{REGIME_LABELS[selectedScanner.regime]}</span>
                          <span className="muted tabular" style={{ fontSize: 11.5 }}>
                            Spread {selectedScanner.spreadBps.toFixed(1)} bps · ATR{' '}
                            {selectedScanner.atrPct.toFixed(2)}%
                          </span>
                        </>
                      )}
                    </div>
                    <div className="tf-group" role="group" aria-label="Chart timeframe">
                      {(['1m', '5m', '15m', '1h'] as Timeframe[]).map((tf) => (
                        <button
                          key={tf}
                          type="button"
                          className={`tf-btn tabular ${timeframe === tf ? 'active' : ''}`}
                          onClick={() => setTimeframe(tf)}
                        >
                          {tf}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="chart-well">
                    <LiveChart
                      candles={candles}
                      liveCandle={liveCandle}
                      livePrice={chartLivePrice}
                      position={activePositionForChart}
                      symbol={`${selectedSource}:${selectedSymbol}:${timeframe}`}
                    />
                  </div>
                  {selectedScanner && (
                    <div className="panel-body">
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          marginBottom: 10,
                          flexWrap: 'wrap',
                          gap: 8
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          <span className={`krutons-chip ${tierClass(selectedScanner.krutons.tier)}`}>
                            {selectedScanner.krutons.total.toFixed(1)}
                          </span>
                          <span style={{ fontWeight: 600, fontSize: 12.5 }}>
                            Krutons Level — {selectedScanner.krutons.tier}
                          </span>
                          {selectedScanner.bestStrategy && (
                            <span className="tag amber">
                              Setup: {STRATEGY_META[selectedScanner.bestStrategy].name}
                            </span>
                          )}
                        </div>
                        <span className="panel-sub tabular">
                          Auto-entry requires Krutons ≥ {snap.risk.defaultKrutonsThreshold} and a backtest-passing
                          strategy
                        </span>
                      </div>
                      <div className="krutons-breakdown">
                        {(Object.keys(WEIGHT_LABELS) as Array<keyof KrutonsWeights>).map((k) => {
                          const val = selectedScanner.krutons.components[k];
                          const wt = selectedScanner.krutons.weightsUsed[k];
                          return (
                            <div key={k} className="comp-bar">
                              <div className="comp-bar-top">
                                <span>
                                  {WEIGHT_LABELS[k]}{' '}
                                  <span className="muted tabular">({Math.round(wt * 100)}%)</span>
                                </span>
                                <span className="tabular">{val.toFixed(0)}</span>
                              </div>
                              <div className="bar-track">
                                <div
                                  className={`bar-fill ${val >= 70 ? 'up' : val >= 45 ? '' : 'down'}`}
                                  style={{ width: `${Math.min(100, Math.max(0, val))}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                      {selectedScanner.whale && typeof selectedScanner.whale.depth1PctUsd === 'number' && (
                        <div className="panel-sub tabular" style={{ marginTop: 8, fontSize: 11.5 }}>
                          Liquidity inputs: 24h vol {fmtCompactUsd(selectedScanner.quoteVolume24h)} (45%) · spread{' '}
                          {selectedScanner.spreadBps.toFixed(1)} bps (25%) · ±1% depth{' '}
                          <strong style={{ color: 'var(--ink-primary)' }}>
                            {fmtCompactUsd(selectedScanner.whale.depth1PctUsd)}
                          </strong>{' '}
                          (30%, spoof-aware
                          {(selectedScanner.whale.spoofExcludedUsd ?? 0) > 0
                            ? `, excl. ${fmtCompactUsd(selectedScanner.whale.spoofExcludedUsd!)} unconfirmed wall`
                            : ''}
                          ) — display only
                        </div>
                      )}
                      <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                        <ExecutionGuardBadge guard={selectedScanner.guard} showReason />
                        <span className="muted" style={{ fontSize: 11 }}>
                          Log-only · never blocks live entries or protective exits
                        </span>
                      </div>
                      <BotDirectionReadoutBox direction={selectedScanner.botDirection} />
                      <VenueLiquidityPanel symbol={selectedScanner.symbol} />
                    </div>
                  )}
                </section>

                {/* Open Paper Positions */}
                <section className="panel">
                  <div className="panel-header">
                    <div>
                      <h2 className="panel-title">Open paper positions</h2>
                      <div className="panel-sub">
                        Unrealized P&amp;L:{' '}
                        <span className={snap.wallet.unrealizedPnlUsd >= 0 ? 'up' : 'down'}>
                          {fmtUsd(snap.wallet.unrealizedPnlUsd, true)}
                        </span>{' '}
                        · Used margin: {fmtUsd(snap.wallet.usedMarginUsd)}
                      </div>
                    </div>
                  </div>
                  <div className="table-wrap">
                    {snap.positions.length === 0 ? (
                      <div className="empty-state">
                        No open paper positions.{' '}
                        {snap.strategies.some((s) => s.active)
                          ? 'Watching live feeds for signals meeting Krutons threshold and regime checks.'
                          : 'All strategies are currently disabled or awaiting a passing backtest (see Strategies tab for honest results).'}
                      </div>
                    ) : (
                      <table>
                        <thead>
                          <tr>
                            <th>Pair</th>
                            <th>Strategy</th>
                            <th className="num">Size ($)</th>
                            <th className="num">Entry</th>
                            <th className="num">Current</th>
                            <th className="num">Stop / Target</th>
                            <th className="num">P&amp;L</th>
                            <th className="num">Krutons</th>
                            <th>Action</th>
                          </tr>
                        </thead>
                        <tbody>
                          {snap.positions.map((p) => (
                            <tr key={p.id}>
                              <td>
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  style={{ border: 'none', padding: 0, background: 'transparent', fontWeight: 600 }}
                                  onClick={() => {
                                    setSelectedSymbol(p.symbol);
                                    setSelectedSource(p.source);
                                  }}
                                >
                                  {p.symbol}
                                </button>
                                <div className="muted" style={{ fontSize: 10 }}>
                                  {REGIME_LABELS[p.regime]}
                                </div>
                              </td>
                              <td>{STRATEGY_META[p.strategy].name}</td>
                              <td className="num tabular">{fmtUsd(p.notional)}</td>
                              <td className="num tabular">{fmtPrice(p.entryPrice)}</td>
                              <td className="num tabular">{fmtPrice(p.currentPrice)}</td>
                              <td className="num tabular" style={{ fontSize: 11 }}>
                                <span className="down">{fmtPrice(p.stopPrice)}</span> /{' '}
                                <span className="up">{fmtPrice(p.targetPrice)}</span>
                              </td>
                              <td className={`num tabular ${p.unrealizedPnl >= 0 ? 'up' : 'down'}`}>
                                {fmtUsd(p.unrealizedPnl, true)} ({fmtPct(p.unrealizedPnlPct)})
                              </td>
                              <td className="num">
                                <span className={`krutons-chip ${tierClass(p.krutons.tier)}`}>
                                  {Math.round(p.krutons.total)}
                                </span>
                              </td>
                              <td>
                                <button
                                  type="button"
                                  className="btn btn-sm btn-danger"
                                  onClick={() =>
                                    void apiPost(`/api/positions/${p.id}/close`, {}, `Closed ${p.symbol} paper position.`)
                                  }
                                >
                                  Close
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                </section>

                {/* Recent Signal Log */}
                <section className="panel">
                  <div className="panel-header">
                    <h2 className="panel-title">Recent signals</h2>
                    <span className="panel-sub">Shows accepted fills and why candidates were filtered out</span>
                  </div>
                  <div className="table-wrap">
                    {snap.recentSignals.length === 0 ? (
                      <div className="empty-state">No signals logged yet.</div>
                    ) : (
                      <table>
                        <thead>
                          <tr>
                            <th>Time</th>
                            <th>Pair</th>
                            <th>Strategy</th>
                            <th className="num">Krutons</th>
                            <th>Regime</th>
                            <th>Status</th>
                            <th>Detail</th>
                          </tr>
                        </thead>
                        <tbody>
                          {snap.recentSignals.slice(0, 12).map((s) => (
                            <tr key={s.id}>
                              <td className="tabular muted">{fmtTime(s.timestamp)}</td>
                              <td style={{ fontWeight: 500 }}>{s.symbol}</td>
                              <td>{STRATEGY_META[s.strategy].name}</td>
                              <td className="num">
                                <span className={`krutons-chip ${tierClass(s.krutons.tier)}`}>
                                  {Math.round(s.krutons.total)}
                                </span>
                              </td>
                              <td>{REGIME_LABELS[s.regime]}</td>
                              <td>
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
                                  <span className={`tag ${s.accepted ? 'up' : 'amber'}`}>
                                    {s.accepted ? 'Entered' : 'Filtered'}
                                  </span>
                                  {s.guard && <ExecutionGuardBadge guard={s.guard} compact />}
                                </div>
                              </td>
                              <td className="wrap muted" style={{ fontSize: 11.5 }}>
                                {s.accepted ? s.reasoning : s.rejectReason}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                </section>
              </div>
            </div>
          </div>
        )}

        {/* Manual Trading Tab (Separate $10,000 DEMO Wallet) */}
        {tab === 'manual' && manualSnap && (
          <ManualTrading
            manualSnap={manualSnap}
            onManualSnap={setManualSnap}
            scanner={snap.scanner}
            livePrices={livePrices}
            onToast={showToast}
            latestKline={latestKline}
            onChartUpdateSubscribe={(sym, src) => {
              if (wsRef.current?.readyState === WebSocket.OPEN) {
                wsRef.current.send(JSON.stringify({ type: 'subscribe_chart', symbol: sym, source: src }));
              }
            }}
          />
        )}

        {/* Strategies & Backtest Tab */}
        {tab === 'strategies' && (
          <div className="stack-14">
            <div className="panel">
              <div className="panel-header">
                <div>
                  <h2 className="panel-title">Strategy gating &amp; walk-forward backtests</h2>
                  <div className="panel-sub">
                    {snap.strategies.filter((s) => s.active).length} of {snap.strategies.length} strategies ENABLED for live
                    paper trading. Gated net of {snap.risk.feeRatePct}% fees + {snap.risk.slippageBps} bps slippage in
                    aggregate, IS, OOS, non-INIT, and clean 12-coin holdout.
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-amber"
                  disabled={snap.engine.backtestInProgress}
                  onClick={() =>
                    void apiPost('/api/backtest/run', { days: 45 }, 'Fresh 45-day backtest completed.')
                  }
                >
                  <RefreshCw size={13} />
                  {snap.engine.backtestInProgress ? 'Running backtest…' : 'Re-run backtest (45d)'}
                </button>
              </div>
            </div>

            <div className="grid-3">
              {snap.strategies.map((s) => {
                const bt = snap.backtests.find((b) => b.strategy === s.id);
                return (
                  <section key={s.id} className="panel">
                    <div className="panel-header">
                      <div>
                        <h3 className="panel-title">{s.name}</h3>
                        <span className={`tag ${s.active ? 'up' : s.autoPaused ? 'down' : 'amber'}`}>
                          {s.active
                            ? 'Active (paper trading)'
                            : s.autoPaused
                              ? 'Auto-paused (learning)'
                              : s.backtestPassed
                                ? 'Paused by user'
                                : 'Disabled (failed backtest)'}
                        </span>
                      </div>
                      <button
                        type="button"
                        className={`btn btn-sm ${s.userEnabled ? '' : 'btn-up'}`}
                        onClick={() =>
                          void apiPost(
                            `/api/strategies/${s.id}/toggle`,
                            { enabled: !s.userEnabled },
                            `${s.name} ${s.userEnabled ? 'disabled' : 'enabled'}.`
                          )
                        }
                      >
                        {s.userEnabled ? 'Turn off' : 'Turn on'}
                      </button>
                    </div>
                    <div className="panel-body stack-14" style={{ gap: 10 }}>
                      <p className="muted prose-measure" style={{ margin: 0, fontSize: 12 }}>
                        {s.statusReason}
                      </p>
                      <div className="grid-2" style={{ gap: 8 }}>
                        <div className="kpi-cell" style={{ padding: '8px 10px' }}>
                          <div className="k-label">Backtest expectancy</div>
                          <div
                            className={`k-val ${s.backtestExpectancyPct > 0 ? 'up' : s.backtestExpectancyPct < 0 ? 'down' : ''}`}
                            style={{ fontSize: 15 }}
                          >
                            {fmtPct(s.backtestExpectancyPct, 3)}
                          </div>
                          <div className="k-sub tabular">
                            {s.backtestStats ? `${s.backtestStats.trades} trades · PF ${s.backtestStats.profitFactor}` : 'Pending'}
                          </div>
                        </div>
                        <div className="kpi-cell" style={{ padding: '8px 10px' }}>
                          <div className="k-label">Out-of-sample exp.</div>
                          <div
                            className={`k-val ${s.backtestOosExpectancyPct > 0 ? 'up' : s.backtestOosExpectancyPct < 0 ? 'down' : ''}`}
                            style={{ fontSize: 15 }}
                          >
                            {fmtPct(s.backtestOosExpectancyPct, 3)}
                          </div>
                          <div className="k-sub tabular">
                            {bt ? `IS ${fmtPct(bt.inSample.expectancyPct, 3)}` : 'No split yet'}
                          </div>
                        </div>
                        <div className="kpi-cell" style={{ padding: '8px 10px' }}>
                          <div className="k-label">Live paper trades</div>
                          <div className="k-val" style={{ fontSize: 15 }}>
                            {s.liveStats.trades}
                          </div>
                          <div className="k-sub tabular">
                            WR {(s.liveStats.winRate * 100).toFixed(1)}% · DD {s.liveStats.maxDrawdownPct}%
                          </div>
                        </div>
                        <div className="kpi-cell" style={{ padding: '8px 10px' }}>
                          <div className="k-label">Adaptive controls</div>
                          <div className="k-val" style={{ fontSize: 15 }}>
                            K ≥ {s.krutonsThreshold}
                          </div>
                          <div className="k-sub tabular">Size {s.sizeMultiplier}x max</div>
                        </div>
                      </div>
                      {s.avoidedRegimes.length > 0 && (
                        <div style={{ fontSize: 11.5 }}>
                          <span className="muted">Avoiding regimes: </span>
                          {s.avoidedRegimes.map((r) => (
                            <span key={r} className="tag down">
                              {REGIME_LABELS[r]}
                            </span>
                          ))}
                        </div>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setExpandedStrategy(s.id)}
                      >
                        Inspect per-coin backtest
                      </button>
                    </div>
                  </section>
                );
              })}
            </div>

            {(() => {
              const bt = snap.backtests.find((b) => b.strategy === expandedStrategy) ?? snap.backtests[0];
              if (!bt) {
                return (
                  <div className="panel">
                    <div className="empty-state">
                      Initial historical backtest is running or has not completed yet. Click "Re-run backtest" above.
                    </div>
                  </div>
                );
              }
              return (
                <section className="panel">
                  <div className="panel-header">
                    <div>
                      <h3 className="panel-title">{bt.strategyName} — Backtest breakdown</h3>
                      <div className="panel-sub tabular">
                        Run {fmtDateTime(bt.runAt)} · Return {fmtPct(bt.aggregate.totalReturnPct)} (
                        {fmtUsd(bt.aggregate.totalReturnUsd, true)}) · Max DD {bt.aggregate.maxDrawdownPct}% ·
                        Sharpe {bt.aggregate.sharpe} · Fees+Slip {fmtUsd(bt.aggregate.feesPaidUsd + bt.aggregate.slippagePaidUsd)}
                      </div>
                    </div>
                  </div>
                  <div className="panel-body">
                    <EquityChart
                      points={bt.equityCurve}
                      height={190}
                      color={bt.aggregate.totalReturnUsd >= 0 ? '#2FA687' : '#D15B66'}
                    />
                  </div>
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Pair</th>
                          <th>Feed</th>
                          <th className="num">Candles</th>
                          <th className="num">Trades</th>
                          <th className="num">Win rate</th>
                          <th className="num">Return</th>
                          <th className="num">Expectancy</th>
                          <th className="num">In-sample</th>
                          <th className="num">Out-of-sample</th>
                          <th className="num">PF</th>
                          <th className="num">Max DD</th>
                        </tr>
                      </thead>
                      <tbody>
                        {bt.perCoin.map((c) => (
                          <tr key={`${c.source}:${c.symbol}`}>
                            <td style={{ fontWeight: 500 }}>{c.symbol}</td>
                            <td className="muted">{c.source}</td>
                            <td className="num tabular">{c.candles}</td>
                            <td className="num tabular">{c.metrics.trades}</td>
                            <td className="num tabular">{(c.metrics.winRate * 100).toFixed(1)}%</td>
                            <td className={`num tabular ${c.metrics.totalReturnPct >= 0 ? 'up' : 'down'}`}>
                              {fmtPct(c.metrics.totalReturnPct)}
                            </td>
                            <td className={`num tabular ${c.metrics.expectancyPct >= 0 ? 'up' : 'down'}`}>
                              {fmtPct(c.metrics.expectancyPct, 3)}
                            </td>
                            <td className={`num tabular ${c.inSample.expectancyPct >= 0 ? 'up' : 'down'}`}>
                              {fmtPct(c.inSample.expectancyPct, 3)}
                            </td>
                            <td className={`num tabular ${c.outOfSample.expectancyPct >= 0 ? 'up' : 'down'}`}>
                              {fmtPct(c.outOfSample.expectancyPct, 3)}
                            </td>
                            <td className="num tabular">{c.metrics.profitFactor.toFixed(2)}</td>
                            <td className="num tabular">{c.metrics.maxDrawdownPct.toFixed(2)}%</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              );
            })()}
          </div>
        )}

        {/* Trades & Wallet Tab */}
        {tab === 'trades' && (
          <div className="stack-14">
            <div className="grid-4">
              <div className="kpi-cell">
                <div className="k-label">Virtual equity</div>
                <div className="k-val">{fmtUsd(snap.wallet.equity)}</div>
                <div className="k-sub tabular">Start {fmtUsd(snap.wallet.startingBalance)}</div>
              </div>
              <div className="kpi-cell">
                <div className="k-label">Realized P&amp;L</div>
                <div className={`k-val ${snap.wallet.realizedPnlUsd >= 0 ? 'up' : 'down'}`}>
                  {fmtUsd(snap.wallet.realizedPnlUsd, true)}
                </div>
                <div className="k-sub tabular">Unrealized {fmtUsd(snap.wallet.unrealizedPnlUsd, true)}</div>
              </div>
              <div className="kpi-cell">
                <div className="k-label">Fees &amp; slippage</div>
                <div className="k-val">{fmtUsd(snap.wallet.totalFeesUsd + snap.wallet.totalSlippageUsd)}</div>
                <div className="k-sub tabular">
                  Fees {fmtUsd(snap.wallet.totalFeesUsd)} · Slip {fmtUsd(snap.wallet.totalSlippageUsd)}
                </div>
              </div>
              <div className="kpi-cell">
                <div className="k-label">Drawdown from peak</div>
                <div className={`k-val ${snap.wallet.drawdownPct > 5 ? 'down' : ''}`}>
                  {snap.wallet.drawdownPct.toFixed(2)}%
                </div>
                <div className="k-sub tabular">
                  Peak {fmtUsd(snap.wallet.peakEquity)} · Kill {snap.risk.maxDrawdownKillPct}%
                </div>
              </div>
            </div>

            <section className="panel">
              <div className="panel-header">
                <h2 className="panel-title">Simulated equity curve</h2>
                <span className="panel-sub tabular">{snap.equityCurve.length} snapshots persisted locally</span>
              </div>
              <div className="panel-body">
                <EquityChart
                  points={snap.equityCurve}
                  height={210}
                  color={snap.wallet.equity >= snap.wallet.startingBalance ? '#2FA687' : '#D15B66'}
                />
              </div>
            </section>

            <section className="panel">
              <div className="panel-header">
                <div>
                  <h2 className="panel-title">Trade journal history</h2>
                  <div className="panel-sub">Click any trade to inspect Krutons components, indicators, and post-exit follow-up.</div>
                </div>
                <div className="tf-group">
                  {(['all', 'win', 'loss'] as const).map((f) => (
                    <button
                      key={f}
                      type="button"
                      className={`tf-btn ${tradeFilter === f ? 'active' : ''}`}
                      onClick={() => setTradeFilter(f)}
                    >
                      {f === 'all' ? `All (${snap.recentTrades.length})` : f === 'win' ? 'Wins' : 'Losses'}
                    </button>
                  ))}
                </div>
              </div>
              <div className="table-wrap">
                {filteredTrades.length === 0 ? (
                  <div className="empty-state">No closed paper trades recorded yet.</div>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <th>Exit time</th>
                        <th>Pair</th>
                        <th>Strategy</th>
                        <th className="num">Size</th>
                        <th className="num">Entry / Exit</th>
                        <th className="num">Fees+Slip</th>
                        <th className="num">Net P&amp;L</th>
                        <th className="num">Krutons</th>
                        <th>Review</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredTrades.map((t) => (
                        <tr
                          key={t.id}
                          style={{ cursor: 'pointer' }}
                          onClick={() => setSelectedTrade(t)}
                        >
                          <td className="tabular muted">{fmtDateTime(t.exitTime)}</td>
                          <td style={{ fontWeight: 500 }}>{t.symbol}</td>
                          <td>{STRATEGY_META[t.strategy].name}</td>
                          <td className="num tabular">{fmtUsd(t.notional)}</td>
                          <td className="num tabular" style={{ fontSize: 11 }}>
                            {fmtPrice(t.entryPrice)} → {fmtPrice(t.exitPrice)}
                          </td>
                          <td className="num tabular muted">
                            {fmtUsd(t.totalFees + t.totalSlippageUsd)}
                          </td>
                          <td className={`num tabular ${t.netPnl >= 0 ? 'up' : 'down'}`}>
                            {fmtUsd(t.netPnl, true)} ({fmtPct(t.netPnlPct)})
                          </td>
                          <td className="num">
                            <span className={`krutons-chip ${tierClass(t.krutons.tier)}`}>
                              {Math.round(t.krutons.total)}
                            </span>
                          </td>
                          <td className="wrap" style={{ fontSize: 11.5 }}>
                            {t.reviewSummary}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </section>

            {selectedTrade && (
              <section className="panel">
                <div className="panel-header">
                  <div>
                    <h3 className="panel-title">
                      Journal detail — {selectedTrade.symbol} ({selectedTrade.outcome})
                    </h3>
                    <div className="panel-sub">{selectedTrade.reviewSummary}</div>
                  </div>
                  <button type="button" className="btn btn-sm" onClick={() => setSelectedTrade(null)}>
                    Close detail
                  </button>
                </div>
                <div className="panel-body stack-14">
                  <div className="grid-3">
                    <div>
                      <div className="muted" style={{ fontSize: 11.5 }}>Reasoning at entry</div>
                      <p style={{ margin: '4px 0 0', fontSize: 12.5 }}>{selectedTrade.reasoning}</p>
                    </div>
                    <div className="tabular" style={{ fontSize: 12 }}>
                      <div className="muted" style={{ fontSize: 11.5, fontFamily: 'var(--font-sans)' }}>
                        Indicators at entry
                      </div>
                      <div>z-score: {selectedTrade.indicators.zScore}</div>
                      <div>RSI: {selectedTrade.indicators.rsi}</div>
                      <div>Vol surge: {selectedTrade.indicators.volumeSurge}x</div>
                      <div>ATR%: {selectedTrade.indicators.atrPct}%</div>
                      <div>Regime: {REGIME_LABELS[selectedTrade.regime]}</div>
                    </div>
                    <div className="tabular" style={{ fontSize: 12 }}>
                      <div className="muted" style={{ fontSize: 11.5, fontFamily: 'var(--font-sans)' }}>
                        Post-exit price action ({selectedTrade.postExit.verdict})
                      </div>
                      <div>5m: {fmtPct(selectedTrade.postExit.movePct5m)}</div>
                      <div>15m: {fmtPct(selectedTrade.postExit.movePct15m)}</div>
                      <div>1h: {fmtPct(selectedTrade.postExit.movePct1h)}</div>
                      <div>Hold time: {fmtDuration(selectedTrade.holdingSeconds)}</div>
                    </div>
                  </div>
                  <div className="krutons-breakdown">
                    {(Object.keys(WEIGHT_LABELS) as Array<keyof KrutonsWeights>).map((k) => (
                      <div key={k} className="comp-bar">
                        <div className="comp-bar-top">
                          <span>{WEIGHT_LABELS[k]}</span>
                          <span className="tabular">{selectedTrade.krutons.components[k].toFixed(0)}</span>
                        </div>
                        <div className="bar-track">
                          <div className="bar-fill" style={{ width: `${selectedTrade.krutons.components[k]}%` }} />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </section>
            )}
          </div>
        )}

        {/* Lessons (Learning Loop) Tab */}
        {tab === 'lessons' && (
          <div className="stack-14">
            <section className="panel">
              <div className="panel-header">
                <div>
                  <h2 className="panel-title">Self-learning loop &amp; human overrides</h2>
                  <div className="panel-sub">
                    Evaluates after every closed trade. Weight updates require ≥ {snap.learning.minTradesForUpdate}{' '}
                    closed trades, move max ±{snap.learning.maxWeightStepPct}%, and pass an out-of-sample gate. Hard
                    risk limits are never modified by learning.
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className={`btn btn-sm ${snap.learning.enabled ? 'btn-up' : 'btn-amber'}`}
                    onClick={() =>
                      void apiPost(
                        '/api/learning/enabled',
                        { enabled: !snap.learning.enabled },
                        `Learning turned ${snap.learning.enabled ? 'OFF' : 'ON'}.`
                      )
                    }
                  >
                    {snap.learning.enabled ? 'Learning: ON' : 'Learning: OFF'}
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm ${snap.learning.frozen ? 'btn-amber' : ''}`}
                    onClick={() =>
                      void apiPost(
                        '/api/learning/frozen',
                        { frozen: !snap.learning.frozen },
                        snap.learning.frozen ? 'Weights unfrozen.' : 'Weights frozen.'
                      )
                    }
                  >
                    <Lock size={12} />
                    {snap.learning.frozen ? 'Weights frozen' : 'Freeze weights'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    onClick={() =>
                      setConfirmState({
                        title: 'Reset learning state?',
                        body: 'Resets Krutons weights, adaptive thresholds, sizing multipliers, regime filters, and changelog back to baseline. Your trade journal and hard risk limits remain intact.',
                        confirmLabel: 'Reset learning',
                        danger: true,
                        onConfirm: async () => {
                          await apiPost('/api/learning/reset', {}, 'Learning reset to baseline.');
                        }
                      })
                    }
                  >
                    <RotateCcw size={12} />
                    Reset learning
                  </button>
                </div>
              </div>
              <div className="panel-body">
                <div className="grid-4">
                  <div className="kpi-cell">
                    <div className="k-label">Closed trades evaluated</div>
                    <div className="k-val">{snap.learning.closedTradesEvaluated}</div>
                    <div className="k-sub">
                      {snap.learning.closedTradesEvaluated >= snap.learning.minTradesForUpdate
                        ? 'Eligible for adaptive weight updates'
                        : `${snap.learning.minTradesForUpdate - snap.learning.closedTradesEvaluated} more needed for weights`}
                    </div>
                  </div>
                  <div className="kpi-cell">
                    <div className="k-label">Best strategy</div>
                    <div className="k-val up" style={{ fontSize: 15 }}>
                      {snap.learning.bestStrategy ? STRATEGY_META[snap.learning.bestStrategy.id].name : '—'}
                    </div>
                    <div className="k-sub tabular">
                      {snap.learning.bestStrategy
                        ? `${fmtPct(snap.learning.bestStrategy.expectancyPct, 3)} (${snap.learning.bestStrategy.trades}t)`
                        : 'Awaiting closed trades'}
                    </div>
                  </div>
                  <div className="kpi-cell">
                    <div className="k-label">Worst strategy</div>
                    <div className="k-val down" style={{ fontSize: 15 }}>
                      {snap.learning.worstStrategy ? STRATEGY_META[snap.learning.worstStrategy.id].name : '—'}
                    </div>
                    <div className="k-sub tabular">
                      {snap.learning.worstStrategy
                        ? `${fmtPct(snap.learning.worstStrategy.expectancyPct, 3)} (${snap.learning.worstStrategy.trades}t)`
                        : 'Awaiting closed trades'}
                    </div>
                  </div>
                  <div className="kpi-cell">
                    <div className="k-label">Last adaptation</div>
                    <div className="k-val" style={{ fontSize: 15 }}>
                      {snap.learning.lastUpdateAt ? fmtTime(snap.learning.lastUpdateAt) : 'Baseline'}
                    </div>
                    <div className="k-sub">
                      {snap.learning.frozen
                        ? 'Weights locked by human'
                        : snap.learning.enabled
                          ? 'Active & OOS guarded'
                          : 'Paused by human'}
                    </div>
                  </div>
                </div>
              </div>
            </section>

            <div className="grid-2">
              {/* Adaptive Krutons Weights */}
              <section className="panel">
                <div className="panel-header">
                  <h3 className="panel-title">Adaptive Krutons weights</h3>
                  <span className="panel-sub">Current vs baseline (sum = 100%)</span>
                </div>
                <div className="panel-body stack-14">
                  {(Object.keys(WEIGHT_LABELS) as Array<keyof KrutonsWeights>).map((k) => {
                    const cur = snap.learning.currentWeights[k] * 100;
                    const base = snap.learning.baselineWeights[k] * 100;
                    const diff = cur - base;
                    return (
                      <div key={k} className="comp-bar">
                        <div className="comp-bar-top">
                          <span>{WEIGHT_LABELS[k]}</span>
                          <span className="tabular">
                            {cur.toFixed(1)}%{' '}
                            <span className={diff > 0.1 ? 'up' : diff < -0.1 ? 'down' : 'muted'}>
                              (base {base.toFixed(1)}%{Math.abs(diff) > 0.1 ? `, ${diff > 0 ? '+' : ''}${diff.toFixed(1)}` : ''})
                            </span>
                          </span>
                        </div>
                        <div className="bar-track" style={{ height: 7 }}>
                          <div className="bar-fill info" style={{ width: `${Math.min(100, cur * 2.2)}%` }} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* Krutons Accuracy by Band */}
              <section className="panel">
                <div className="panel-header">
                  <h3 className="panel-title">Krutons accuracy by band</h3>
                  <span className="panel-sub">Win rate &amp; expectancy across conviction tiers</span>
                </div>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Band</th>
                        <th>Tier</th>
                        <th className="num">Trades</th>
                        <th className="num">Win rate</th>
                        <th className="num">Expectancy</th>
                        <th className="num">Avg P&amp;L</th>
                      </tr>
                    </thead>
                    <tbody>
                      {snap.learning.bandStats.map((b) => (
                        <tr key={b.band}>
                          <td className="tabular">{b.band}</td>
                          <td>
                            <span className={`krutons-chip ${tierClass(b.tier)}`}>{b.tier}</span>
                          </td>
                          <td className="num tabular">{b.trades}</td>
                          <td className="num tabular">{b.trades > 0 ? `${(b.winRate * 100).toFixed(1)}%` : '—'}</td>
                          <td className={`num tabular ${b.expectancyPct > 0 ? 'up' : b.expectancyPct < 0 ? 'down' : 'muted'}`}>
                            {b.trades > 0 ? fmtPct(b.expectancyPct, 3) : '—'}
                          </td>
                          <td className={`num tabular ${b.avgPnlUsd > 0 ? 'up' : b.avgPnlUsd < 0 ? 'down' : 'muted'}`}>
                            {b.trades > 0 ? fmtUsd(b.avgPnlUsd, true) : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>

            <div className="grid-2">
              {/* Top Losing Patterns */}
              <section className="panel">
                <div className="panel-header">
                  <h3 className="panel-title">Top losing patterns</h3>
                  <span className="panel-sub">Automatically tagged from trade journal + post-exit review</span>
                </div>
                <div className="table-wrap">
                  {snap.learning.topLosingPatterns.length === 0 ? (
                    <div className="empty-state">
                      No losing patterns logged yet. Every closed losing trade is automatically classified here.
                    </div>
                  ) : (
                    <table>
                      <thead>
                        <tr>
                          <th>Pattern</th>
                          <th className="num">Count</th>
                          <th className="num">Share</th>
                          <th className="num">Avg loss</th>
                          <th className="num">Total loss</th>
                        </tr>
                      </thead>
                      <tbody>
                        {snap.learning.topLosingPatterns.map((p) => (
                          <tr key={p.tag}>
                            <td>{p.label}</td>
                            <td className="num tabular">{p.count}</td>
                            <td className="num tabular">{p.sharePct}%</td>
                            <td className="num tabular down">-{fmtUsd(p.avgLossUsd)}</td>
                            <td className="num tabular down">-{fmtUsd(p.totalLossUsd)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </section>

              {/* Regime Performance */}
              <section className="panel">
                <div className="panel-header">
                  <h3 className="panel-title">Strategy × regime history</h3>
                  <span className="panel-sub">Avoids regimes where history shows negative expectancy (4+ trades)</span>
                </div>
                <div className="table-wrap">
                  {snap.learning.regimeStats.length === 0 ? (
                    <div className="empty-state">
                      No regime history recorded yet. Live trades will populate this matrix automatically.
                    </div>
                  ) : (
                    <table>
                      <thead>
                        <tr>
                          <th>Strategy</th>
                          <th>Regime</th>
                          <th className="num">Trades</th>
                          <th className="num">Win rate</th>
                          <th className="num">Exp %</th>
                          <th>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {snap.learning.regimeStats.map((r) => (
                          <tr key={`${r.strategy}:${r.regime}`}>
                            <td>{STRATEGY_META[r.strategy].name}</td>
                            <td>{REGIME_LABELS[r.regime]}</td>
                            <td className="num tabular">{r.trades}</td>
                            <td className="num tabular">{(r.winRate * 100).toFixed(1)}%</td>
                            <td className={`num tabular ${r.expectancyPct >= 0 ? 'up' : 'down'}`}>
                              {fmtPct(r.expectancyPct, 2)}
                            </td>
                            <td>
                              <span className={`tag ${r.avoided ? 'down' : 'up'}`}>
                                {r.avoided ? 'Avoided' : 'Allowed'}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </section>
            </div>

            {/* Weight History & Changelog */}
            <div className="grid-2">
              <section className="panel">
                <div className="panel-header">
                  <h3 className="panel-title">Weight history</h3>
                  <span className="panel-sub">Applied updates &amp; discarded anti-overfit candidates</span>
                </div>
                <div className="table-wrap">
                  {snap.learning.weightHistory.length === 0 ? (
                    <div className="empty-state">
                      No weight revisions yet. First evaluation runs automatically after 20 closed trades.
                    </div>
                  ) : (
                    <table>
                      <thead>
                        <tr>
                          <th>Date</th>
                          <th>Status</th>
                          <th className="num">IS / OOS</th>
                          <th>Reason</th>
                        </tr>
                      </thead>
                      <tbody>
                        {snap.learning.weightHistory.map((w) => (
                          <tr key={w.id}>
                            <td className="tabular muted">{fmtDateTime(w.timestamp)}</td>
                            <td>
                              <span className={`tag ${w.applied ? 'up' : 'amber'}`}>
                                {w.applied ? 'Applied' : 'Discarded'}
                              </span>
                            </td>
                            <td className="num tabular">
                              {fmtPct(w.inSampleExpectancyPct, 2)} / {fmtPct(w.outOfSampleExpectancyPct, 2)}
                            </td>
                            <td className="wrap" style={{ fontSize: 11.5 }}>{w.reason}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </section>

              <section className="panel">
                <div className="panel-header">
                  <h3 className="panel-title">Self-change log</h3>
                  <span className="panel-sub">Plain-language record of every adjustment &amp; reason</span>
                </div>
                <div className="table-wrap">
                  {snap.learning.changelog.length === 0 ? (
                    <div className="empty-state">No adaptive changes or overrides logged yet.</div>
                  ) : (
                    <table>
                      <thead>
                        <tr>
                          <th>Date</th>
                          <th>Type</th>
                          <th>What changed &amp; why</th>
                        </tr>
                      </thead>
                      <tbody>
                        {snap.learning.changelog.map((c) => (
                          <tr key={c.id}>
                            <td className="tabular muted">{fmtDateTime(c.timestamp)}</td>
                            <td>
                              <span className={`tag ${c.applied ? 'info' : 'amber'}`}>
                                {c.category.replace('_', ' ')}
                              </span>
                            </td>
                            <td className="wrap">
                              <div style={{ fontWeight: 500 }}>{c.summary}</div>
                              <div className="muted" style={{ fontSize: 11.5 }}>{c.detail}</div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </section>
            </div>

            {/* Strategy Planner / Coordinator Log */}
            <section className="panel">
              <div className="panel-header">
                <div>
                  <h3 className="panel-title">Strategy planner &amp; correlation guard log</h3>
                  <div className="panel-sub">
                    {snap.planner?.validationSummary ??
                      'Ranks simultaneous signals by expected value (expectancy × Krutons) and guards 30d correlation.'}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <span className={`tag ${snap.planner?.mode === 'enforce' ? 'up' : 'amber'}`}>
                    {snap.planner?.mode === 'enforce' ? 'Enforced' : 'Display only'}
                  </span>
                  <span className="tag info tabular">
                    30d corr ≤ {(snap.planner?.correlationLimit ?? 0.8).toFixed(2)} · Cluster ≤{' '}
                    {snap.planner?.maxClusterExposurePct ?? 35}%
                  </span>
                </div>
              </div>
              <div className="table-wrap">
                {!snap.planner || snap.planner.decisions.length === 0 ? (
                  <div className="empty-state">
                    No planner coordination decisions logged yet. Whenever enabled strategies fire on the same cycle,
                    every selection, dedup, slot cap, and correlation block is recorded here.
                  </div>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>Action</th>
                        <th>Pair</th>
                        <th>Strategy</th>
                        <th className="num">EV (exp×K)</th>
                        <th>Detail</th>
                      </tr>
                    </thead>
                    <tbody>
                      {snap.planner.decisions.map((d) => (
                        <tr key={d.id}>
                          <td className="tabular muted">{fmtDateTime(d.timestamp)}</td>
                          <td>
                            <span
                              className={`tag ${
                                d.action === 'picked'
                                  ? 'up'
                                  : d.action === 'picked_over'
                                    ? 'info'
                                    : d.action === 'blocked_correlation' || d.action === 'blocked_cluster_cap'
                                      ? 'down'
                                      : 'amber'
                              }`}
                            >
                              {d.action.replace('_', ' ')}
                            </span>
                          </td>
                          <td className="tabular" style={{ fontWeight: 500 }}>{d.symbol}</td>
                          <td>{STRATEGY_META[d.strategy]?.name ?? d.strategy}</td>
                          <td className="num tabular">{d.evScore.toFixed(1)}</td>
                          <td className="wrap" style={{ fontSize: 11.5 }}>{d.detail}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </section>

            {/* Shadow Learning Ledger (Separate from Main Wallet & Stats) */}
            <section className="panel" data-testid="shadow-learning-section">
              <div className="panel-header">
                <div>
                  <h3 className="panel-title">Shadow learning ledger (paused strategies)</h3>
                  <div className="panel-sub">
                    Isolated minimum-size ledger for paused strategies. Shadow trades feed regime-blocking and Krutons
                    weight learning only — they never touch the main wallet, main stats, or re-enable a strategy on
                    their own.
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <span className="tag amber">SHADOW · ISOLATED</span>
                  <span className="tag info tabular">
                    Min ${snap.shadow?.minNotionalUsd ?? 25} (1x) · Krutons ≥ {snap.risk.defaultKrutonsThreshold}
                  </span>
                  <span className="tag tabular">
                    {snap.shadow?.openPositions.length ?? 0} open · {snap.shadow?.totalClosedTrades ?? 0} closed ·{' '}
                    <span className={(snap.shadow?.totalNetPnlUsd ?? 0) >= 0 ? 'up' : 'down'}>
                      {fmtUsd(snap.shadow?.totalNetPnlUsd ?? 0, true)}
                    </span>
                  </span>
                </div>
              </div>

              <div className="table-wrap">
                {!snap.shadow || snap.shadow.byStrategy.length === 0 ? (
                  <div className="empty-state">No paused strategies currently tracked in shadow mode.</div>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <th>Paused strategy</th>
                        <th className="num">Open</th>
                        <th className="num">Closed</th>
                        <th className="num">Win rate</th>
                        <th className="num">Expectancy</th>
                        <th className="num">Shadow P&amp;L</th>
                        <th>Promotion rule</th>
                      </tr>
                    </thead>
                    <tbody>
                      {snap.shadow.byStrategy.map((row) => (
                        <tr key={row.strategy}>
                          <td>
                            <span className="tag amber" style={{ marginRight: 6 }}>SHADOW</span>
                            {row.name}
                          </td>
                          <td className="num tabular">{row.openCount}</td>
                          <td className="num tabular">{row.closedCount}</td>
                          <td className="num tabular">{row.closedCount > 0 ? `${row.winRate.toFixed(1)}%` : '—'}</td>
                          <td className={`num tabular ${row.closedCount > 0 ? (row.expectancyPct >= 0 ? 'up' : 'down') : 'muted'}`}>
                            {row.closedCount > 0 ? `${row.expectancyPct >= 0 ? '+' : ''}${row.expectancyPct.toFixed(3)}%` : '—'}
                          </td>
                          <td className={`num tabular ${row.closedCount > 0 ? (row.netPnlUsd >= 0 ? 'up' : 'down') : 'muted'}`}>
                            {row.closedCount > 0 ? fmtUsd(row.netPnlUsd, true) : '$0.00'}
                          </td>
                          <td className="muted" style={{ fontSize: 11.5 }}>
                            Requires fresh honest re-validation (never shadow P&amp;L)
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>

              <div className="panel-body" style={{ borderTop: '1px solid var(--border)' }}>
                <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8 }}>
                  Open shadow positions ({snap.shadow?.openPositions.length ?? 0})
                </div>
                {!snap.shadow || snap.shadow.openPositions.length === 0 ? (
                  <div className="muted" style={{ fontSize: 12 }}>
                    No open shadow positions right now. Waiting for a paused strategy setup at Krutons ≥{' '}
                    {snap.risk.defaultKrutonsThreshold}.
                  </div>
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Pair</th>
                          <th>Strategy</th>
                          <th className="num">Size</th>
                          <th className="num">Entry</th>
                          <th className="num">Current</th>
                          <th className="num">Stop / Target</th>
                          <th className="num">Shadow P&amp;L</th>
                          <th className="num">Krutons</th>
                        </tr>
                      </thead>
                      <tbody>
                        {snap.shadow.openPositions.map((p) => (
                          <tr key={p.id}>
                            <td className="tabular" style={{ fontWeight: 500 }}>
                              <span className="tag amber" style={{ marginRight: 6 }}>SHADOW</span>
                              {p.symbol}
                            </td>
                            <td>{STRATEGY_META[p.strategy]?.name ?? p.strategy}</td>
                            <td className="num tabular">${p.notional.toFixed(2)} (1x)</td>
                            <td className="num tabular">{fmtPrice(p.entryPrice)}</td>
                            <td className="num tabular">{fmtPrice(p.currentPrice)}</td>
                            <td className="num tabular">
                              <span className="down">{fmtPrice(p.stopPrice)}</span> /{' '}
                              <span className="up">{fmtPrice(p.targetPrice)}</span>
                            </td>
                            <td className={`num tabular ${p.unrealizedPnl >= 0 ? 'up' : 'down'}`}>
                              {fmtUsd(p.unrealizedPnl, true)} ({p.unrealizedPnlPct >= 0 ? '+' : ''}
                              {p.unrealizedPnlPct.toFixed(2)}%)
                            </td>
                            <td className="num tabular">{p.krutons.total.toFixed(1)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div className="panel-body" style={{ borderTop: '1px solid var(--border)' }}>
                <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8 }}>
                  Closed shadow trade journal ({snap.shadow?.totalClosedTrades ?? 0})
                </div>
                {!snap.shadow || snap.shadow.recentTrades.length === 0 ? (
                  <div className="muted" style={{ fontSize: 12 }}>
                    No closed shadow trades yet. Closed shadow trades appear here with a SHADOW flag and feed
                    regime-blocking + Krutons weight learning.
                  </div>
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Exit</th>
                          <th>Pair</th>
                          <th>Strategy</th>
                          <th>Regime</th>
                          <th className="num">Size</th>
                          <th className="num">Net P&amp;L</th>
                          <th className="num">Krutons</th>
                          <th>Review</th>
                        </tr>
                      </thead>
                      <tbody>
                        {snap.shadow.recentTrades.map((t) => (
                          <tr key={t.id}>
                            <td className="tabular muted">{fmtDateTime(t.exitTime)}</td>
                            <td className="tabular" style={{ fontWeight: 500 }}>
                              <span className="tag amber" style={{ marginRight: 6 }}>SHADOW</span>
                              {t.symbol}
                            </td>
                            <td>{STRATEGY_META[t.strategy]?.name ?? t.strategy}</td>
                            <td>{REGIME_LABELS[t.regime]}</td>
                            <td className="num tabular">${t.notional.toFixed(2)}</td>
                            <td className={`num tabular ${t.netPnl >= 0 ? 'up' : 'down'}`}>
                              {fmtUsd(t.netPnl, true)} ({t.netPnlPct >= 0 ? '+' : ''}
                              {t.netPnlPct.toFixed(2)}%)
                            </td>
                            <td className="num tabular">{t.krutons.total.toFixed(1)}</td>
                            <td className="wrap" style={{ fontSize: 11.5 }}>{t.reviewSummary}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </section>
          </div>
        )}

        {/* Settings & Hard Risk Limits Tab */}
        {tab === 'settings' && riskDraft && (
          <div className="stack-14">
            <section className="panel">
              <div className="panel-header">
                <div>
                  <h2 className="panel-title">Hard risk controls (enforced server-side)</h2>
                  <div className="panel-sub">
                    Learning never modifies these ceilings. Engine hard-caps inputs to prevent exceeding MISSION.md limits.
                  </div>
                </div>
                <span className="paper-badge">
                  <AlertTriangle size={11} />
                  Max {HARD_RISK_LIMITS.maxRiskPerTradePct}% risk · {HARD_RISK_LIMITS.maxConcurrentPositions} pos ·{' '}
                  {HARD_RISK_LIMITS.maxDrawdownKillPct}% kill
                </span>
              </div>
              <div className="panel-body stack-14">
                <div className="form-grid">
                  <div className="field">
                    <label htmlFor="f-risk">Max risk per trade (%)</label>
                    <input
                      id="f-risk"
                      type="number"
                      step="0.1"
                      min="0.1"
                      max={HARD_RISK_LIMITS.maxRiskPerTradePct}
                      value={riskDraft.maxRiskPerTradePct}
                      onChange={(e) =>
                        setRiskDraft({ ...riskDraft, maxRiskPerTradePct: Number(e.target.value) })
                      }
                    />
                    <span className="hint">Hard ceiling: {HARD_RISK_LIMITS.maxRiskPerTradePct}% of equity</span>
                  </div>
                  <div className="field">
                    <label htmlFor="f-conc">Max concurrent positions</label>
                    <input
                      id="f-conc"
                      type="number"
                      min="1"
                      max={HARD_RISK_LIMITS.maxConcurrentPositions}
                      value={riskDraft.maxConcurrentPositions}
                      onChange={(e) =>
                        setRiskDraft({ ...riskDraft, maxConcurrentPositions: Number(e.target.value) })
                      }
                    />
                    <span className="hint">Hard ceiling: {HARD_RISK_LIMITS.maxConcurrentPositions}</span>
                  </div>
                  <div className="field">
                    <label htmlFor="f-alloc">Max allocation per coin (%)</label>
                    <input
                      id="f-alloc"
                      type="number"
                      min="1"
                      max={HARD_RISK_LIMITS.maxAllocationPerCoinPct}
                      value={riskDraft.maxAllocationPerCoinPct}
                      onChange={(e) =>
                        setRiskDraft({ ...riskDraft, maxAllocationPerCoinPct: Number(e.target.value) })
                      }
                    />
                    <span className="hint">Hard ceiling: {HARD_RISK_LIMITS.maxAllocationPerCoinPct}%</span>
                  </div>
                  <div className="field">
                    <label htmlFor="f-daily">Max daily paper loss pause (%)</label>
                    <input
                      id="f-daily"
                      type="number"
                      step="0.5"
                      min="0.5"
                      max={HARD_RISK_LIMITS.maxDailyLossPct}
                      value={riskDraft.maxDailyLossPct}
                      onChange={(e) =>
                        setRiskDraft({ ...riskDraft, maxDailyLossPct: Number(e.target.value) })
                      }
                    />
                    <span className="hint">Hard ceiling: {HARD_RISK_LIMITS.maxDailyLossPct}%</span>
                  </div>
                  <div className="field">
                    <label htmlFor="f-dd">Max drawdown kill-switch (%)</label>
                    <input
                      id="f-dd"
                      type="number"
                      step="0.5"
                      min="2"
                      max={HARD_RISK_LIMITS.maxDrawdownKillPct}
                      value={riskDraft.maxDrawdownKillPct}
                      onChange={(e) =>
                        setRiskDraft({ ...riskDraft, maxDrawdownKillPct: Number(e.target.value) })
                      }
                    />
                    <span className="hint">Hard ceiling: {HARD_RISK_LIMITS.maxDrawdownKillPct}%</span>
                  </div>
                  <div className="field">
                    <label htmlFor="f-krutons">Default Krutons threshold</label>
                    <input
                      id="f-krutons"
                      type="number"
                      min="40"
                      max="95"
                      value={riskDraft.defaultKrutonsThreshold}
                      onChange={(e) =>
                        setRiskDraft({ ...riskDraft, defaultKrutonsThreshold: Number(e.target.value) })
                      }
                    />
                    <span className="hint">Default: 50 (Medium+ conviction)</span>
                  </div>
                  <div className="field">
                    <label htmlFor="f-fee">Fee per side (%)</label>
                    <input
                      id="f-fee"
                      type="number"
                      step="0.01"
                      min="0"
                      max="1"
                      value={riskDraft.feeRatePct}
                      onChange={(e) => setRiskDraft({ ...riskDraft, feeRatePct: Number(e.target.value) })}
                    />
                    <span className="hint">Default: 0.1% spot fee simulation</span>
                  </div>
                  <div className="field">
                    <label htmlFor="f-slip">Slippage per side (bps)</label>
                    <input
                      id="f-slip"
                      type="number"
                      min="0"
                      max="100"
                      value={riskDraft.slippageBps}
                      onChange={(e) => setRiskDraft({ ...riskDraft, slippageBps: Number(e.target.value) })}
                    />
                    <span className="hint">10 bps = 0.10% per side</span>
                  </div>
                </div>

                <div className="field">
                  <label htmlFor="f-watch">Pinned custom watchlist symbols (comma-separated USDT pairs)</label>
                  <input
                    id="f-watch"
                    type="text"
                    placeholder="e.g. PEPEUSDT, WIFUSDT, BONKUSDT"
                    value={watchlistInput}
                    onChange={(e) => setWatchlistInput(e.target.value)}
                  />
                  <span className="hint">
                    Engine always scans BTC/ETH/SOL majors plus rotating high-volume volatile USDT pairs.
                  </span>
                </div>

                <div style={{ display: 'flex', gap: 10 }}>
                  <button
                    type="button"
                    className="btn btn-amber"
                    onClick={async () => {
                      const customWatchlist = watchlistInput
                        .split(',')
                        .map((s) => s.trim().toUpperCase())
                        .filter(Boolean);
                      const res = await fetch('/api/risk', {
                        method: 'PUT',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ ...riskDraft, customWatchlist })
                      });
                      if (res.ok) {
                        const d = await res.json();
                        setSnap(d.snapshot);
                        setRiskDraft(d.risk);
                        showToast('Risk settings saved (hard limits enforced).');
                      }
                    }}
                  >
                    <TrendingUp size={13} />
                    Save risk settings
                  </button>
                </div>
              </div>
            </section>

            <section className="panel">
              <div className="panel-header">
                <h3 className="panel-title">Reset simulated bot wallet</h3>
                <span className="panel-sub">Paper only — resets the bot&apos;s virtual cash &amp; closes bot positions.</span>
              </div>
              <div className="panel-body" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <input
                  type="number"
                  min="100"
                  max="10000000"
                  value={resetBalanceInput}
                  onChange={(e) => setResetBalanceInput(e.target.value)}
                  style={{
                    width: 150,
                    padding: '6px 9px',
                    background: 'var(--bg-inset)',
                    border: '1px solid var(--border-hairline)',
                    borderRadius: 3,
                    fontFamily: 'var(--font-mono)'
                  }}
                />
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() =>
                    setConfirmState({
                      title: 'Reset bot virtual wallet?',
                      body: `Resets the bot's simulated wallet to $${Number(resetBalanceInput || 10000).toLocaleString()} and clears bot open positions and equity curve. Does NOT touch the Manual Trading wallet.`,
                      confirmLabel: 'Reset bot wallet',
                      danger: true,
                      onConfirm: async () => {
                        await apiPost(
                          '/api/wallet/reset',
                          { balance: Number(resetBalanceInput || 10000) },
                          `Bot virtual wallet reset to $${Number(resetBalanceInput || 10000).toLocaleString()}.`
                        );
                      }
                    })
                  }
                >
                  Reset bot wallet
                </button>
              </div>
            </section>

            <section className="panel">
              <div className="panel-header">
                <h3 className="panel-title">Reset manual trading wallet (separate)</h3>
                <span className="panel-sub">
                  DEMO — PAPER ONLY · Current equity: {manualSnap ? fmtUsd(manualSnap.wallet.equity) : '—'} · Does NOT touch the bot&apos;s wallet.
                </span>
              </div>
              <div className="panel-body" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <input
                  type="number"
                  min="100"
                  max="10000000"
                  value={resetManualBalanceInput}
                  onChange={(e) => setResetManualBalanceInput(e.target.value)}
                  style={{
                    width: 150,
                    padding: '6px 9px',
                    background: 'var(--bg-inset)',
                    border: '1px solid var(--border-hairline)',
                    borderRadius: 3,
                    fontFamily: 'var(--font-mono)'
                  }}
                />
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() =>
                    setConfirmState({
                      title: 'Reset manual trading wallet?',
                      body: `Resets the SEPARATE Manual Trading paper wallet to $${Number(resetManualBalanceInput || 10000).toLocaleString()}, closes manual positions, and cancels open manual limit orders. The bot's $10,000 wallet, positions, and learning state are NOT touched.`,
                      confirmLabel: 'Reset manual wallet',
                      danger: true,
                      onConfirm: async () => {
                        const res = await fetch('/api/manual/wallet/reset', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ balance: Number(resetManualBalanceInput || 10000) })
                        });
                        if (res.ok) {
                          const d = await res.json();
                          if (d.snapshot) setManualSnap(d.snapshot);
                          showToast(
                            `Manual wallet reset to $${Number(resetManualBalanceInput || 10000).toLocaleString()} (bot wallet untouched).`
                          );
                        }
                      }
                    })
                  }
                >
                  Reset manual wallet
                </button>
              </div>
            </section>
          </div>
        )}
      </main>

      {/* Native Confirmation Dialog */}
      <dialog
        ref={dialogRef}
        className="confirm-dialog"
        onCancel={(e) => {
          e.preventDefault();
          setConfirmState(null);
        }}
      >
        {confirmState && (
          <>
            <div className="dialog-body">
              <h3 className="dialog-title">{confirmState.title}</h3>
              <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
                {confirmState.body}
              </p>
            </div>
            <div className="dialog-actions">
              <button type="button" className="btn" onClick={() => setConfirmState(null)}>
                Cancel
              </button>
              <button
                type="button"
                className={`btn ${confirmState.danger ? 'btn-danger' : 'btn-amber'}`}
                onClick={async () => {
                  const fn = confirmState.onConfirm;
                  setConfirmState(null);
                  await fn();
                }}
              >
                {confirmState.confirmLabel}
              </button>
            </div>
          </>
        )}
      </dialog>
    </div>
  );
}
