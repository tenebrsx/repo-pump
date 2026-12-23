import { ArrowDownRight, ArrowUpRight, Compass, Minus } from 'lucide-react';
import type { BotDirectionReadout } from '../shared/types';
import { fmtPrice } from './format';

interface Props {
  direction: BotDirectionReadout | null | undefined;
  compact?: boolean;
}

export function BotDirectionReadoutBox({ direction, compact = false }: Props) {
  if (!direction) {
    return (
      <div className={`bot-dir-box none ${compact ? 'compact' : ''}`}>
        <div className="bot-dir-head">
          <div className="bot-dir-title-row">
            <Compass size={13} className="muted" aria-hidden="true" />
            <span className="bot-dir-title">Bot direction</span>
            <span className="tag amber" style={{ margin: 0, fontSize: 9.5 }}>
              BETA · UNVALIDATED
            </span>
          </div>
          <span className="bot-dir-pill none">No direction</span>
        </div>
        <div className="panel-sub">Waiting for daily candle history to evaluate squeeze breakout / breakdown.</div>
      </div>
    );
  }

  const isLong = direction.direction === 'LONG';
  const isShort = direction.direction === 'SHORT';
  const dirClass = isLong ? 'long' : isShort ? 'short' : 'none';

  return (
    <div className={`bot-dir-box ${dirClass} ${compact ? 'compact' : ''}`} role="region" aria-label="Bot direction beta readout">
      <div className="bot-dir-head">
        <div className="bot-dir-title-row">
          <Compass size={13} className="muted" aria-hidden="true" />
          <span className="bot-dir-title">Bot direction</span>
          <span className={`tag ${isShort ? 'down' : 'amber'}`} style={{ margin: 0, fontSize: 9.5 }}>
            {isShort ? 'SHORT · BETA / UNVALIDATED' : 'BETA · DISPLAY ONLY'}
          </span>
        </div>
        <span className={`bot-dir-pill ${dirClass} tabular`}>
          {isLong && <ArrowUpRight size={13} aria-hidden="true" />}
          {isShort && <ArrowDownRight size={13} aria-hidden="true" />}
          {!isLong && !isShort && <Minus size={13} aria-hidden="true" />}
          {direction.label}
        </span>
      </div>

      <div className="bot-dir-meta">
        <span>{direction.basis}</span>
        <span className="muted tabular">{direction.krutonsBias}</span>
      </div>

      {(isLong || isShort) && direction.entryPrice != null ? (
        <div className="bot-dir-levels tabular">
          <div className="bot-dir-kv">
            <span className="token-kv-label">Would-be entry</span>
            <span className="bot-dir-val">{fmtPrice(direction.entryPrice)}</span>
          </div>
          <div className="bot-dir-kv">
            <span className="token-kv-label">Would-be stop</span>
            <span className="bot-dir-val down">
              {fmtPrice(direction.stopPrice)}
              {direction.stopDistPct != null ? ` (${isLong ? '-' : '+'}${direction.stopDistPct.toFixed(2)}%)` : ''}
            </span>
          </div>
          <div className="bot-dir-kv">
            <span className="token-kv-label">Would-be target</span>
            <span className="bot-dir-val up">{fmtPrice(direction.targetPrice)}</span>
          </div>
          <div className="bot-dir-kv">
            <span className="token-kv-label">Est. R multiple</span>
            <span className="bot-dir-val">
              {direction.expectedR != null ? `${direction.expectedR.toFixed(2)}R` : '—'}
            </span>
          </div>
        </div>
      ) : (
        <div className="panel-sub" style={{ marginTop: 4 }}>
          {direction.reasoning}
        </div>
      )}

      {(isLong || isShort) && (
        <div className="panel-sub" style={{ marginTop: 6 }}>
          {direction.reasoning}
        </div>
      )}

      <div className="bot-dir-foot">
        Read-only · never auto-enters or alters Krutons scoring · short mirror is unvalidated (not backtested).
      </div>
    </div>
  );
}
