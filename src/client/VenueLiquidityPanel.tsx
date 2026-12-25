import React, { useEffect, useState } from 'react';

interface VenueRow {
  venueId: string;
  venueName: string;
  symbol: string;
  mappedSymbol: string | null;
  status: 'live' | 'stale' | 'skipped' | 'error' | 'unavailable';
  spreadBps: number | null;
  depth1PctUsd: number | null;
  rawDepth1PctUsd: number | null;
  spoofExcludedUsd: number | null;
  updatedAt: number | null;
  lastError: string | null;
}

interface PairSummary {
  symbol: string;
  binanceDepth1PctUsd: number | null;
  totalDepthAcrossVenuesUsd: number | null;
  executableFromBinance: false;
  totalDepthDisclaimer: string;
  venuesLiveCount: number;
  updatedAt: number | null;
  venues: VenueRow[];
}

interface VenueApiResponse {
  displayOnly: true;
  executableFromBinance: false;
  totalDepthDisclaimer: string;
  pairs: Record<string, PairSummary>;
}

function fmtUsdCompact(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `$${(v / 1_000).toFixed(1)}K`;
  return `$${v.toFixed(0)}`;
}

function fmtAge(ts: number | null): string {
  if (!ts) return '—';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ago`;
}

export function VenueLiquidityPanel({ symbol }: { symbol: string }) {
  const [data, setData] = useState<VenueApiResponse | null>(null);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const res = await fetch(`/api/liquidity/venues?symbol=${encodeURIComponent(symbol)}`);
        if (!res.ok) return;
        const json = (await res.json()) as VenueApiResponse;
        if (active) setData(json);
      } catch {
        // Display-only panel: silently ignore transient UI fetch errors
      }
    };
    void load();
    const id = setInterval(() => void load(), 18_000);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, [symbol]);

  const summary = data?.pairs?.[symbol.toUpperCase()] ?? null;
  const rows = summary?.venues ?? [];

  return (
    <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--border-subtle, #232a36)' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: 12, color: 'var(--ink-primary)' }}>
            Multi-exchange liquidity ({symbol.toUpperCase()})
          </strong>
          <span className="tag muted" style={{ fontSize: 10.5 }}>Display only</span>
          {summary && (
            <span className="muted tabular" style={{ fontSize: 11 }}>
              {summary.venuesLiveCount}/{rows.length} live
            </span>
          )}
        </div>
        {summary && summary.totalDepthAcrossVenuesUsd !== null && (
          <div className="tabular" style={{ fontSize: 11.5 }}>
            <span className="muted">Total across venues: </span>
            <strong style={{ color: 'var(--ink-primary)' }}>
              {fmtUsdCompact(summary.totalDepthAcrossVenuesUsd)}
            </strong>{' '}
            <span className="tag amber" style={{ fontSize: 10 }}>
              NOT executable from Binance
            </span>
          </div>
        )}
      </div>

      <div className="muted" style={{ fontSize: 11, marginBottom: 6 }}>
        {data?.totalDepthDisclaimer ??
          'NOT executable from Binance — Binance depth governs execution; other venues inform display context only.'}
      </div>

      <div className="table-wrap" style={{ maxHeight: 220, overflowY: 'auto' }}>
        <table style={{ fontSize: 11.5 }}>
          <thead>
            <tr>
              <th>Venue</th>
              <th>Status</th>
              <th className="num">Spread</th>
              <th className="num">±1% Depth (spoof-aware)</th>
              <th className="num">Updated</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.venueId} title={r.lastError ?? (r.mappedSymbol ? `Symbol: ${r.mappedSymbol}` : '')}>
                <td>
                  <span style={{ color: r.venueId === 'binance' ? 'var(--ink-primary)' : undefined, fontWeight: r.venueId === 'binance' ? 600 : 400 }}>
                    {r.venueName}
                  </span>
                  {r.venueId === 'binance' && (
                    <span className="muted" style={{ fontSize: 10, marginLeft: 5 }}>(exec)</span>
                  )}
                </td>
                <td>
                  <span
                    className={`tag ${
                      r.status === 'live'
                        ? 'up'
                        : r.status === 'stale'
                          ? 'amber'
                          : r.status === 'error'
                            ? 'down'
                            : 'muted'
                    }`}
                    style={{ fontSize: 10 }}
                  >
                    {r.status}
                  </span>
                </td>
                <td className="num tabular">
                  {r.spreadBps !== null ? `${r.spreadBps.toFixed(1)} bps` : '—'}
                </td>
                <td className="num tabular">
                  {fmtUsdCompact(r.depth1PctUsd)}
                  {(r.spoofExcludedUsd ?? 0) > 0 && (
                    <span className="muted" style={{ fontSize: 10, marginLeft: 4 }}>
                      (−{fmtUsdCompact(r.spoofExcludedUsd)})
                    </span>
                  )}
                </td>
                <td className="num tabular muted">
                  {r.updatedAt ? fmtAge(r.updatedAt) : r.lastError ? 'skip/err' : '—'}
                </td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={5} className="muted" style={{ textAlign: 'center', padding: 10 }}>
                  Polling public order-book depth across 14 venues…
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
