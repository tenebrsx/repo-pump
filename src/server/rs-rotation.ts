import fs from 'fs';
import path from 'path';
import type { BacktestMetrics, Candle, StrategyId } from '../shared/types';
import { classifyCoinTier, computeAtrPct1d, type CoinTier } from './classification';
import { round, smaLast } from './indicators';

export const RS_ROTATION_STRATEGY_ID = 'rs_r9_fix6_top2' as const;

export const RS_ROTATION_SPEC = {
  id: RS_ROTATION_STRATEGY_ID,
  lookbackDays: 14,
  rebalanceDays: 7,
  topN: 2,
  slotAllocationPct: 12.5, // Hard 25% cap split across Top-2 slots = 12.5% each
  btcSmaPeriod: 200
} as const;

export function isRsRotationStrategy(id: StrategyId): id is typeof RS_ROTATION_STRATEGY_ID {
  return id === RS_ROTATION_STRATEGY_ID;
}

export interface RsTierGateEntry {
  tier: CoinTier;
  verdict: 'PASS' | 'FAIL' | 'INSUFFICIENT_DATA';
  allowed: boolean;
  trades: number;
  expectancyPct: number;
  profitFactor: number;
  isExpPct: number;
  oosExpPct: number;
}

export interface RsRotationConfig {
  id: typeof RS_ROTATION_STRATEGY_ID;
  label: string;
  runAt: number;
  overallPassed: boolean;
  agg: BacktestMetrics | null;
  is: BacktestMetrics | null;
  oos: BacktestMetrics | null;
  wfPassed: number;
  tierGates: Record<CoinTier, RsTierGateEntry>;
  allowedTiers: CoinTier[];
  blockedTiers: CoinTier[];
  reason: string;
}

/**
 * Reads Round 9 exact variant rs_r9_fix6_top2 from data/round9_rs_rescue_results.json.
 * Per-tier gate enables ONLY tiers whose verdict on expanded94 (2018–2026) is exactly 'PASS';
 * 'FAIL' and 'INSUFFICIENT_DATA' are strictly blocked.
 */
export function loadRsRotationConfig(filePath?: string): RsRotationConfig {
  const file = filePath ?? path.resolve(process.cwd(), 'data/round9_rs_rescue_results.json');
  const emptyGates: Record<CoinTier, RsTierGateEntry> = {
    major: { tier: 'major', verdict: 'INSUFFICIENT_DATA', allowed: false, trades: 0, expectancyPct: 0, profitFactor: 0, isExpPct: 0, oosExpPct: 0 },
    mid: { tier: 'mid', verdict: 'INSUFFICIENT_DATA', allowed: false, trades: 0, expectancyPct: 0, profitFactor: 0, isExpPct: 0, oosExpPct: 0 },
    low_cap: { tier: 'low_cap', verdict: 'INSUFFICIENT_DATA', allowed: false, trades: 0, expectancyPct: 0, profitFactor: 0, isExpPct: 0, oosExpPct: 0 }
  };

  if (!fs.existsSync(file)) {
    return {
      id: RS_ROTATION_STRATEGY_ID,
      label: 'RS rotation 14d Top-2 (12.5% each)',
      runAt: Date.now(),
      overallPassed: false,
      agg: null,
      is: null,
      oos: null,
      wfPassed: 0,
      tierGates: emptyGates,
      allowedTiers: [],
      blockedTiers: ['major', 'mid', 'low_cap'],
      reason: 'Missing data/round9_rs_rescue_results.json — RS rotation blocked.'
    };
  }

  try {
    const json = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      runAt?: string;
      results?: Array<{
        id: string;
        label: string;
        expanded94?: {
          verdict?: string;
          wfPassed?: number;
          agg?: BacktestMetrics;
          is?: BacktestMetrics;
          oos?: BacktestMetrics;
          byTier?: Partial<
            Record<
              CoinTier,
              { trades: number; expPct: number; pf: number; isExpPct: number; oosExpPct: number; verdict: string }
            >
          >;
        };
      }>;
    };
    const row = (json.results ?? []).find((r) => r.id === RS_ROTATION_STRATEGY_ID);
    const exp = row?.expanded94;
    if (!row || !exp || !exp.byTier) {
      return {
        id: RS_ROTATION_STRATEGY_ID,
        label: 'RS rotation 14d Top-2 (12.5% each)',
        runAt: Date.now(),
        overallPassed: false,
        agg: null,
        is: null,
        oos: null,
        wfPassed: 0,
        tierGates: emptyGates,
        allowedTiers: [],
        blockedTiers: ['major', 'mid', 'low_cap'],
        reason: `Variant ${RS_ROTATION_STRATEGY_ID} missing from round9_rs_rescue_results.json — RS rotation blocked.`
      };
    }

    const tiers: CoinTier[] = ['major', 'mid', 'low_cap'];
    const tierGates = { ...emptyGates };
    const allowedTiers: CoinTier[] = [];
    const blockedTiers: CoinTier[] = [];

    for (const tier of tiers) {
      const t = exp.byTier[tier];
      const verdict =
        t?.verdict === 'PASS' || t?.verdict === 'FAIL' || t?.verdict === 'INSUFFICIENT_DATA'
          ? t.verdict
          : 'INSUFFICIENT_DATA';
      const allowed = verdict === 'PASS';
      tierGates[tier] = {
        tier,
        verdict,
        allowed,
        trades: t?.trades ?? 0,
        expectancyPct: t?.expPct ?? 0,
        profitFactor: t?.pf ?? 0,
        isExpPct: t?.isExpPct ?? 0,
        oosExpPct: t?.oosExpPct ?? 0
      };
      if (allowed) allowedTiers.push(tier);
      else blockedTiers.push(tier);
    }

    const overallPassed = exp.verdict === 'PASS' && allowedTiers.length > 0;
    const partText = tiers
      .map((t) => {
        const g = tierGates[t];
        return `${t}: ${g.allowed ? 'ALLOWED' : `BLOCKED (${g.verdict})`} [${g.trades}t, ${g.expectancyPct >= 0 ? '+' : ''}${g.expectancyPct.toFixed(2)}%]`;
      })
      .join(' | ');

    return {
      id: RS_ROTATION_STRATEGY_ID,
      label: row.label,
      runAt: json.runAt ? Date.parse(json.runAt) : Date.now(),
      overallPassed,
      agg: exp.agg ?? null,
      is: exp.is ?? null,
      oos: exp.oos ?? null,
      wfPassed: exp.wfPassed ?? 0,
      tierGates,
      allowedTiers,
      blockedTiers,
      reason: `Round 9 EXP94 (${exp.agg?.trades ?? 0}t, +${(exp.agg?.expectancyPct ?? 0).toFixed(3)}%, PF ${(exp.agg?.profitFactor ?? 0).toFixed(2)}, WF ${exp.wfPassed ?? 0}/3) — Top-2 @ 12.5% ea, BTC>SMA200, weekly | ${partText}.`
    };
  } catch (err) {
    return {
      id: RS_ROTATION_STRATEGY_ID,
      label: 'RS rotation 14d Top-2 (12.5% each)',
      runAt: Date.now(),
      overallPassed: false,
      agg: null,
      is: null,
      oos: null,
      wfPassed: 0,
      tierGates: emptyGates,
      allowedTiers: [],
      blockedTiers: ['major', 'mid', 'low_cap'],
      reason: `Failed to parse round9_rs_rescue_results.json: ${(err as Error).message}`
    };
  }
}

export function isBtcAboveSma200(btcD1: Candle[], liveBtcPrice?: number): {
  riskOn: boolean;
  btcPrice: number;
  sma200: number | null;
} {
  if (btcD1.length < RS_ROTATION_SPEC.btcSmaPeriod) {
    return { riskOn: false, btcPrice: liveBtcPrice ?? btcD1[btcD1.length - 1]?.close ?? 0, sma200: null };
  }
  const closes = btcD1.map((c) => c.close);
  if (liveBtcPrice && liveBtcPrice > 0) closes[closes.length - 1] = liveBtcPrice;
  const sma200 = smaLast(closes.slice(-RS_ROTATION_SPEC.btcSmaPeriod), RS_ROTATION_SPEC.btcSmaPeriod);
  const last = closes[closes.length - 1];
  return {
    riskOn: Number.isFinite(sma200) && sma200 > 0 && last > sma200,
    btcPrice: last,
    sma200: Number.isFinite(sma200) ? round(sma200, 2) : null
  };
}

export interface RsCandidateInput {
  symbol: string;
  source: 'binance' | 'mexc';
  d1Candles: Candle[];
  livePrice: number;
  quoteVolume24h: number;
  spreadBps: number;
}

export interface RsSelectedTarget {
  symbol: string;
  source: 'binance' | 'mexc';
  tier: CoinTier;
  ret14dPct: number;
  livePrice: number;
  slotAllocationPct: number;
  atrPct1d: number;
}

export interface RsRotationPlan {
  riskOn: boolean;
  btcPrice: number;
  btcSma200: number | null;
  targets: RsSelectedTarget[];
  skippedByTier: Array<{ symbol: string; tier: CoinTier; ret14dPct: number; reason: string }>;
}

/**
 * Pure weekly target selection matching rs_r9_fix6_top2:
 *  - Risk-off (empty targets) when BTCUSDT <= SMA(200)
 *  - Computes 14d return > 0 across candidates
 *  - Strictly blocks tiers not marked allowed in config.tierGates (major blocked per Round 9 EXP94)
 *  - Selects Top-2 among allowed tiers at 12.5% equity each
 */
export function selectRsTop2Targets(params: {
  btcD1: Candle[];
  liveBtcPrice?: number;
  candidates: RsCandidateInput[];
  config: RsRotationConfig;
}): RsRotationPlan {
  const { btcD1, liveBtcPrice, candidates, config } = params;
  const btcState = isBtcAboveSma200(btcD1, liveBtcPrice);
  if (!btcState.riskOn) {
    return {
      riskOn: false,
      btcPrice: btcState.btcPrice,
      btcSma200: btcState.sma200,
      targets: [],
      skippedByTier: []
    };
  }

  const ranked: RsSelectedTarget[] = [];
  const skippedByTier: Array<{ symbol: string; tier: CoinTier; ret14dPct: number; reason: string }> = [];

  for (const c of candidates) {
    const d1 = c.d1Candles;
    if (d1.length < RS_ROTATION_SPEC.lookbackDays + 1 || c.livePrice <= 0) continue;
    const prevIdx = d1.length - 1 - RS_ROTATION_SPEC.lookbackDays;
    const prevClose = d1[prevIdx]?.close ?? 0;
    if (prevClose <= 0) continue;
    const ret14 = (c.livePrice - prevClose) / prevClose;
    if (ret14 <= 0) continue;

    const atrPct1d = round(computeAtrPct1d(d1, 14), 2);
    const tier = classifyCoinTier({
      quoteVolume24h: c.quoteVolume24h,
      spreadBps: c.spreadBps,
      atrPct1d
    });
    const gate = config.tierGates[tier];
    if (!gate?.allowed) {
      skippedByTier.push({
        symbol: c.symbol,
        tier,
        ret14dPct: round(ret14 * 100, 2),
        reason: `Tier ${tier} blocked by Round 9 EXP94 (${gate?.verdict ?? 'INSUFFICIENT_DATA'})`
      });
      continue;
    }

    ranked.push({
      symbol: c.symbol,
      source: c.source,
      tier,
      ret14dPct: round(ret14 * 100, 2),
      livePrice: c.livePrice,
      slotAllocationPct: RS_ROTATION_SPEC.slotAllocationPct,
      atrPct1d
    });
  }

  ranked.sort((a, b) => b.ret14dPct - a.ret14dPct);
  return {
    riskOn: true,
    btcPrice: btcState.btcPrice,
    btcSma200: btcState.sma200,
    targets: ranked.slice(0, RS_ROTATION_SPEC.topN),
    skippedByTier
  };
}
