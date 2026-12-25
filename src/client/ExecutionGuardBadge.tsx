import React from 'react';
import type { ExecutionGuardDecision } from '../shared/types';

interface Props {
  guard?: ExecutionGuardDecision | null;
  compact?: boolean;
  showReason?: boolean;
}

export function ExecutionGuardBadge({ guard, compact = false, showReason = false }: Props) {
  if (!guard) {
    return (
      <span
        className="exec-guard-chip muted"
        title="Execution Quality Guard (LOG-ONLY) — waiting for live synchronized book snapshot."
      >
        Guard pending
      </span>
    );
  }

  const label =
    guard.verdict === 'clear'
      ? 'Guard clear'
      : guard.verdict === 'deferred'
        ? 'Guard deferred'
        : 'Guard rejected';

  const tone =
    guard.verdict === 'clear' ? 'up' : guard.verdict === 'deferred' ? 'amber' : 'down';

  const parts = [
    `${label} (LOG-ONLY — does not block live entries or protective exits)`,
    guard.reason,
    guard.spreadBps !== null ? `Spread: ${guard.spreadBps.toFixed(2)} bps` : null,
    guard.trailingMedianSpreadBps !== null
      ? `30m median: ${guard.trailingMedianSpreadBps.toFixed(2)} bps (${guard.trailingSamples} samples${guard.spreadShockMult !== null ? `, shock ${guard.spreadShockMult.toFixed(2)}x` : ''})`
      : null,
    guard.oppositeDepth50BpsUsd !== null
      ? `${guard.legacyDepthOnly ? 'Legacy ±1% opp depth' : 'Opp 50 bps depth'}: $${Math.round(guard.oppositeDepth50BpsUsd).toLocaleString()}${guard.oppositeDepthToNotionalRatio !== null ? ` (${guard.oppositeDepthToNotionalRatio.toFixed(1)}x order)` : ''}`
      : null,
    guard.estOneWayCostBps !== null ? `Est 1-way cost: ${guard.estOneWayCostBps.toFixed(2)} bps` : null,
    `Crowding (experimental flag-only): ${guard.crowding.status}${guard.crowding.reasons.length ? ` — ${guard.crowding.reasons.join('; ')}` : ''}`
  ].filter(Boolean);

  return (
    <span className={`exec-guard-wrap ${compact ? 'compact' : ''}`} title={parts.join('\n')}>
      <span className={`exec-guard-chip ${tone}`}>{label}</span>
      {showReason && (
        <span className="exec-guard-reason tabular">
          {guard.verdict === 'clear'
            ? `${guard.spreadBps !== null ? `${guard.spreadBps.toFixed(1)} bps` : '—'}${guard.estOneWayCostBps !== null ? ` · cost ${guard.estOneWayCostBps.toFixed(1)} bps` : ''}`
            : guard.reason}
          {guard.crowding.crowded ? ' · crowded flag' : ''}
        </span>
      )}
    </span>
  );
}
