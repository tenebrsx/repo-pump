import { useCallback, useState } from 'react';
import { AlertTriangle, RefreshCw, Search, ShieldCheck, X } from 'lucide-react';
import type { KrutonsWeights, ScannerEntry, TokenInspectResult } from '../shared/types';
import { REGIME_LABELS } from '../shared/types';
import { BotDirectionReadoutBox } from './BotDirectionReadoutBox';
import { fmtCompactUsd, fmtPct, fmtPrice, fmtTime, fmtUsd, tierClass } from './format';

const WEIGHT_LABELS: Record<keyof KrutonsWeights, string> = {
  meanReversion: 'Mean reversion',
  momentumTrend: 'Momentum / trend',
  volumeSurge: 'Volume surge',
  volatilityRegime: 'Volatility regime',
  liquidity: 'Liquidity'
};

const CAP_LABELS: Record<NonNullable<TokenInspectResult['setup']['cappedBy']>, string> = {
  risk_2pct: '2% equity risk cap',
  alloc_25pct: '25% per-coin allocation cap',
  available_cash: 'Available cash (96%)',
  below_min: 'Below $25 min order'
};

interface Props {
  scanner: ScannerEntry[];
}

export function TokenSearchPanel({ scanner }: Props) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<TokenInspectResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const runSearch = useCallback(async (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      setErrMsg('Type a symbol such as PEPE, STRK, or ONDO.');
      return;
    }
    setLoading(true);
    setErrMsg(null);
    try {
      const res = await fetch(`/api/token/inspect?symbol=${encodeURIComponent(trimmed)}`);
      const body = await res.json();
      if (!res.ok) {
        setResult(null);
        setErrMsg(body?.error ?? `Search failed (HTTP ${res.status})`);
        return;
      }
      setResult(body as TokenInspectResult);
    } catch (err) {
      setResult(null);
      setErrMsg(`Search failed: ${(err as Error).message}`);
    } finally {
      setLoading(false);
    }
  }, []);

  // Keep live metrics strictly synced with the scanner row if the searched token is in the watchlist
  const liveMatch = result?.origin === 'watchlist'
    ? scanner.find((s) => s.symbol === result.symbol && s.source === result.source) ?? null
    : null;

  const price = liveMatch?.price ?? result?.price ?? 0;
  const priceChange24h = liveMatch?.priceChange24h ?? result?.priceChange24h ?? 0;
  const quoteVolume24h = liveMatch?.quoteVolume24h ?? result?.quoteVolume24h ?? 0;
  const spreadBps = liveMatch?.spreadBps ?? result?.spreadBps ?? 0;
  const atrPct = liveMatch?.atrPct ?? result?.atrPct ?? 0;
  const atrPrice = liveMatch ? (liveMatch.atrPct / 100) * liveMatch.price : (result?.atr ?? 0);
  const volumeSurge = liveMatch?.volumeSurge ?? result?.volumeSurge ?? 1;
  const regime = liveMatch?.regime ?? result?.regime ?? 'ranging';
  const krutons = liveMatch?.krutons ?? result?.krutons ?? null;
  const whale = liveMatch?.whale ?? result?.whale ?? null;

  const liquidityReasons: string[] = [];
  if (result) {
    if (spreadBps > 30) liquidityReasons.push(`Spread ${spreadBps.toFixed(1)} bps (> 30 bps)`);
    if (quoteVolume24h < 1_000_000) liquidityReasons.push(`24h volume ${fmtCompactUsd(quoteVolume24h)} (< $1M)`);
  }
  const lowLiquidity = liquidityReasons.length > 0;

  return (
    <section className="panel token-search-panel" aria-label="Token search and risk calculator">
      <form
        className="token-search-bar"
        onSubmit={(e) => {
          e.preventDefault();
          void runSearch(query);
        }}
      >
        <div className="token-search-input-wrap">
          <Search size={14} className="muted" aria-hidden="true" />
          <input
            type="text"
            className="token-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Inspect any token (e.g. PEPE, STRK, ONDO)"
            aria-label="Token symbol search"
            autoComplete="off"
            spellCheck={false}
          />
          {query && (
            <button
              type="button"
              className="token-search-clear"
              aria-label="Clear search"
              onClick={() => {
                setQuery('');
                setResult(null);
                setErrMsg(null);
              }}
            >
              <X size={13} />
            </button>
          )}
        </div>
        <button type="submit" className="btn btn-amber btn-sm" disabled={loading}>
          {loading ? 'Checking…' : 'Inspect'}
        </button>
        <span className="token-search-hint">
          Binance first · MEXC fallback · read-only calculation
        </span>
      </form>

      {errMsg && (
        <div className="token-search-error" role="alert">
          <AlertTriangle size={13} style={{ flexShrink: 0 }} />
          <span>{errMsg}</span>
        </div>
      )}

      {result && krutons && (
        <div className="token-inspect-wrap">
          <div className="token-inspect-header">
            <div className="token-inspect-title-row">
              <strong className="token-inspect-symbol">{result.symbol}</strong>
              <span className="sym-src">{result.source}</span>
              <span className={`tag ${result.origin === 'watchlist' ? 'up' : 'amber'}`}>
                {result.originLabel}
              </span>
              <span className="token-inspect-price tabular">{fmtPrice(price)}</span>
              <span className={`tabular ${priceChange24h >= 0 ? 'up' : 'down'}`} style={{ fontSize: 12.5, fontWeight: 500 }}>
                {fmtPct(priceChange24h)}
              </span>
            </div>
            <div className="token-inspect-actions">
              <span className="panel-sub tabular">
                {result.origin === 'watchlist' ? 'Synced to scanner' : `Fetched ${fmtTime(result.fetchedAt)}`}
              </span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={loading}
                onClick={() => void runSearch(result.symbol)}
                title="Refresh metrics and setup calculation"
              >
                <RefreshCw size={12} />
                Refresh
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setResult(null);
                  setErrMsg(null);
                }}
                aria-label="Close token inspection"
              >
                <X size={12} />
              </button>
            </div>
          </div>

          {lowLiquidity && (
            <div className="token-liquidity-warn" role="status">
              <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>
                <strong>Low liquidity / unreliable:</strong> {liquidityReasons.join(' · ')}. Metrics and simulated sizing may suffer severe slippage or distorted spreads.
              </span>
            </div>
          )}

          <div className="token-inspect-grid">
            {/* Left: Full Metrics + Whale Activity */}
            <div className="token-inspect-col">
              <div className="token-kv-grid">
                <div className="token-kv">
                  <span className="token-kv-label">24h volume</span>
                  <span className={`token-kv-val tabular ${quoteVolume24h < 1_000_000 ? 'warn-ink' : ''}`}>
                    {fmtCompactUsd(quoteVolume24h)}
                  </span>
                </div>
                <div className="token-kv">
                  <span className="token-kv-label">Spread</span>
                  <span className={`token-kv-val tabular ${spreadBps > 30 ? 'warn-ink' : ''}`}>
                    {spreadBps.toFixed(1)} bps
                  </span>
                </div>
                <div className="token-kv">
                  <span className="token-kv-label">ATR (1h)</span>
                  <span className="token-kv-val tabular">
                    {fmtPrice(atrPrice)} ({atrPct.toFixed(2)}%)
                  </span>
                </div>
                <div className="token-kv">
                  <span className="token-kv-label">Volume surge</span>
                  <span className="token-kv-val tabular">{volumeSurge.toFixed(2)}x</span>
                </div>
                <div className="token-kv">
                  <span className="token-kv-label">Regime</span>
                  <span className="token-kv-val">{REGIME_LABELS[regime]}</span>
                </div>
                <div className="token-kv">
                  <span className="token-kv-label">Setup status</span>
                  <span className={`token-kv-val ${result.setup.hasSetup ? 'up' : 'muted'}`}>
                    {result.setup.hasSetup ? 'Strategy triggered' : 'No setup'}
                  </span>
                </div>
              </div>

              <div className="token-whale-box">
                <div className="token-section-head">
                  <span>Whale activity (display only)</span>
                  {whale && (
                    <span className="panel-sub tabular">
                      soft score {whale.score.toFixed(1)}
                    </span>
                  )}
                </div>
                {whale ? (
                  <div className="token-whale-grid tabular">
                    <div>
                      <span className="token-kv-label">Order-book wall</span>
                      <div className="token-whale-val">
                        {whale.wallSide !== 'none'
                          ? `${whale.wallSide === 'bid' ? 'Bid' : 'Ask'} ${whale.wallMultiple}x` +
                            (whale.wallPersistent
                              ? ' (held)'
                              : result.whaleSingleSnapshot
                                ? ' (1 snapshot)'
                                : ' (spoof?)')
                          : 'No wall ≥4x'}
                      </div>
                    </div>
                    <div>
                      <span className="token-kv-label">Taker imbalance</span>
                      <div className="token-whale-val">
                        1h{' '}
                        <span className={whale.takerImbalance1h > 0.05 ? 'up' : whale.takerImbalance1h < -0.05 ? 'down' : ''}>
                          {whale.takerImbalance1h >= 0 ? '+' : ''}
                          {Math.round(whale.takerImbalance1h * 100)}%
                        </span>
                        {' · '}4h{' '}
                        <span className={whale.takerImbalance4h > 0.05 ? 'up' : whale.takerImbalance4h < -0.05 ? 'down' : ''}>
                          {whale.takerImbalance4h >= 0 ? '+' : ''}
                          {Math.round(whale.takerImbalance4h * 100)}%
                        </span>
                      </div>
                    </div>
                    <div>
                      <span className="token-kv-label">Big trades (≥5x med)</span>
                      <div className="token-whale-val">
                        {whale.bigTradeCount} ({whale.bigBuyCount}B / {whale.bigSellCount}S)
                      </div>
                    </div>
                    <div>
                      <span className="token-kv-label">Vanishing walls</span>
                      <div className="token-whale-val">
                        {result.whaleSingleSnapshot ? 'Unverified (on demand)' : `${whale.spoofCount} ignored`}
                      </div>
                    </div>
                    {typeof whale.depth1PctUsd === 'number' && (
                      <div>
                        <span className="token-kv-label">Order-book depth (±1%)</span>
                        <div className="token-whale-val">
                          {fmtCompactUsd(whale.depth1PctUsd)}
                          {(whale.spoofExcludedUsd ?? 0) > 0
                            ? ` (excl. ${fmtCompactUsd(whale.spoofExcludedUsd!)})`
                            : ''}
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="panel-sub">Whale snapshot unavailable for this pair.</div>
                )}
              </div>
            </div>

            {/* Right: Krutons Breakdown + Position Calculation */}
            <div className="token-inspect-col">
              <div className="token-krutons-box">
                <div className="token-section-head">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className={`krutons-chip ${tierClass(krutons.tier)}`}>
                      {krutons.total.toFixed(1)}
                    </span>
                    <span style={{ fontWeight: 600 }}>Krutons Level — {krutons.tier}</span>
                  </div>
                  <span className="panel-sub">All 5 components</span>
                </div>
                <div className="token-comp-grid">
                  {(Object.keys(WEIGHT_LABELS) as Array<keyof KrutonsWeights>).map((k) => {
                    const val = krutons.components[k];
                    const wt = krutons.weightsUsed[k];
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
              </div>

              <BotDirectionReadoutBox
                direction={liveMatch?.botDirection ?? result.botDirection}
                compact
              />

              <div className={`token-calc-box ${result.setup.hasSetup ? 'active' : 'empty'}`}>
                <div className="token-section-head">
                  <span>Position calculation (bot risk rules)</span>
                  <span className="panel-sub tabular">
                    Eq {fmtUsd(result.equitySnapshotUsd)} · Max risk {fmtUsd(result.setup.maxRiskCapUsd)}
                  </span>
                </div>

                {result.setup.hasSetup ? (
                  <>
                    <div className="token-setup-head">
                      <span className="tag up">LONG · {result.setup.strategyName}</span>
                      {result.setup.expectedR != null && (
                        <span className="tag info tabular">Expected {result.setup.expectedR.toFixed(2)}R</span>
                      )}
                      {result.setup.cappedBy && (
                        <span className="panel-sub">Capped by: {CAP_LABELS[result.setup.cappedBy]}</span>
                      )}
                    </div>
                    <div className="token-kv-grid">
                      <div className="token-kv">
                        <span className="token-kv-label">Entry (trigger)</span>
                        <span className="token-kv-val tabular">{fmtPrice(result.setup.entryPrice)}</span>
                      </div>
                      <div className="token-kv">
                        <span className="token-kv-label">Stop loss</span>
                        <span className="token-kv-val tabular down">
                          {fmtPrice(result.setup.stopPrice)} (-{result.setup.stopDistPct?.toFixed(2)}%)
                        </span>
                      </div>
                      <div className="token-kv">
                        <span className="token-kv-label">Target</span>
                        <span className="token-kv-val tabular up">{fmtPrice(result.setup.targetPrice)}</span>
                      </div>
                      <div className="token-kv">
                        <span className="token-kv-label">ATR-based size</span>
                        <span className="token-kv-val tabular">{fmtUsd(result.setup.sizeUsd)}</span>
                      </div>
                      <div className="token-kv">
                        <span className="token-kv-label">Qty (est. fill)</span>
                        <span className="token-kv-val tabular">
                          {result.setup.qty != null ? result.setup.qty.toPrecision(5) : '—'}
                        </span>
                      </div>
                      <div className="token-kv">
                        <span className="token-kv-label">Risk at stop</span>
                        <span className="token-kv-val tabular">
                          {fmtUsd(result.setup.riskUsd)} ({result.setup.riskPctOfEquity?.toFixed(2)}%)
                        </span>
                      </div>
                    </div>
                    <div className="panel-sub" style={{ marginTop: 8 }}>
                      {result.setup.exitNote} · Est. fee {fmtUsd(result.setup.estimatedEntryFeeUsd)} · slip{' '}
                      {fmtUsd(result.setup.estimatedSlippageUsd)}
                    </div>
                  </>
                ) : (
                  <div className="token-no-setup">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                      <ShieldCheck size={14} className="muted" />
                      <strong style={{ fontSize: 13 }}>No setup</strong>
                    </div>
                    <div className="panel-sub">{result.setup.reasoning}</div>
                    {result.setup.checkedStrategies.length > 0 && (
                      <div className="token-checked-list">
                        {result.setup.checkedStrategies.map((cs) => (
                          <div key={cs.id} className="token-checked-row">
                            <span>{cs.name}</span>
                            <span className="muted">{cs.status}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>

          <div className="token-inspect-footer">
            Paper only · read-only calculation · never auto-enters trades or adds coins to the bot watchlist.
          </div>
        </div>
      )}
    </section>
  );
}
