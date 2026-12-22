import type { KrutonsTier } from '../shared/types';

export function fmtPrice(price: number | null | undefined): string {
  if (price == null || !Number.isFinite(price)) return '—';
  if (price >= 1000) return price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (price >= 10) return price.toFixed(3);
  if (price >= 1) return price.toFixed(4);
  if (price >= 0.01) return price.toFixed(5);
  if (price >= 0.0001) return price.toFixed(6);
  return price.toFixed(8);
}

export function fmtUsd(amount: number | null | undefined, signed = false): string {
  if (amount == null || !Number.isFinite(amount)) return '—';
  const sign = signed ? (amount > 0 ? '+' : amount < 0 ? '-' : '') : amount < 0 ? '-' : '';
  const abs = Math.abs(amount);
  return `${sign}$${abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function fmtCompactUsd(val: number): string {
  if (!Number.isFinite(val)) return '—';
  if (val >= 1e9) return `$${(val / 1e9).toFixed(2)}B`;
  if (val >= 1e6) return `$${(val / 1e6).toFixed(1)}M`;
  if (val >= 1e3) return `$${(val / 1e3).toFixed(0)}K`;
  return `$${val.toFixed(0)}`;
}

export function fmtPct(val: number | null | undefined, digits = 2, signed = true): string {
  if (val == null || !Number.isFinite(val)) return '—';
  const prefix = signed && val > 0 ? '+' : '';
  return `${prefix}${val.toFixed(digits)}%`;
}

export function fmtTime(tsMs: number | null | undefined): string {
  if (!tsMs) return '—';
  return new Date(tsMs).toLocaleTimeString('en-US', { hour12: false });
}

export function fmtDateTime(tsMs: number | null | undefined): string {
  if (!tsMs) return '—';
  const d = new Date(tsMs);
  return `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${d.toLocaleTimeString('en-US', { hour12: false })}`;
}

export function fmtDuration(sec: number): string {
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${h}h ${m}m`;
}

export function tierClass(tier: KrutonsTier): string {
  switch (tier) {
    case 'Extreme':
      return 'extreme';
    case 'High':
      return 'high';
    case 'Medium':
      return 'medium';
    default:
      return 'low';
  }
}

export function agoLabel(tsMs: number | null): string {
  if (!tsMs) return 'never';
  const diff = Math.max(0, Math.round((Date.now() - tsMs) / 1000));
  if (diff < 2) return 'just now';
  if (diff < 60) return `${diff}s ago`;
  return `${Math.floor(diff / 60)}m ago`;
}
