import type { Candle, StrategyId } from '../shared/types';
import {
  makeCellKey,
  TIER_RISK_RULES,
  type CellKey,
  type CoinTier,
  type Stage3Regime
} from './classification';
import { atrLast, ema, round, smaLast, stdDevLast } from './indicators';
import { coordinateCandidates, PLANNER_DEFAULTS, type PlannerCandidate } from './planner';
import { DAILY_SQUEEZE_SPECS } from './strategies';
import { rollingVwap, VWAP_RECLAIM_SPEC } from './vwap-reclaim';

// =====================================================================
// LIVE-PARITY DAILY PORTFOLIO SIMULATOR (Stage E + Stage F)
// Mirrors src/server/engine.ts account-level controls:
//   1. Single shared cash wallet (starting $10,000)
//   2. 5-concurrent position cap
//   3. Available-cash check (cash * 0.96, skip if < $25 or < notional + fee)
//   4. Dynamic marked-to-market equity sizing (2% risk, 25% alloc cap)
//   5. Continuous daily marked-to-market drawdown (NOT closed-trade only)
//   6. 5% daily marked-to-market loss pause (auto-clears next UTC day)
//   7. Optional 15% max drawdown kill switch (halts + closes at MTM)
//   8. Exact live cell gating (_125, _125 low_cap:t, RS blocks major pre-rank, VWAP 3 cells, MR low_cap)
//   9. Actual daily funding accrual for perp-primary pairs (0 for spot)
//  10. Locked costs: 0.1% fee + 10 bps slippage per side
//  11. [Stage F] 30d return correlation guard (>0.80) + cluster cap (35% >0.70) via planner.ts verbatim
//  12. [Stage F] Real causal 1h Krutons gating (K>=50/55) via pluggable lookup
//  13. [Stage F] Optional 1h intraday trigger price adjustment & candidate recording
// =====================================================================

export type SimStrategyId =
  | 'scan_squeeze_vol_1d_125'
  | 'scan_squeeze_vol_1d_125_low_trending'
  | 'rs_r9_fix6_top2'
  | 'vwap_r7_reclaim_trail30_btc_up'
  | 'mr_r7_relbtc_z25_btc_up_low_cap';

export interface SimCoinBundle {
  symbol: string;
  venue: 'spot' | 'perp';
  isDelisted: boolean;
  d1: Candle[];
  barIdxByTime: Map<number, number>;
  regimeByIdx: Stage3Regime[];
  tierByYm: Map<string, CoinTier>;
  fundingDaily: Map<string, number>;
}

export interface IntradayTriggerInfo {
  triggeredIntraday: boolean;
  firstTriggerHourIdx: number | null;
  intradayPrice: number | null;
  driftPct: number | null; // (intradayPrice - dailyClose) / dailyClose * 100
}

export interface PortfolioSimOptions {
  bundles: SimCoinBundle[];
  btcD1: Candle[];
  strategies: SimStrategyId[];
  startEquity?: number;
  feeRate?: number;
  slipRate?: number;
  maxConcurrent?: number;
  maxRiskPct?: number;
  maxAllocPct?: number;
  maxDailyLossPct?: number;
  maxDrawdownKillPct?: number;
  enforceKillSwitch?: boolean;
  startTimeSec?: number;
  // Stage F parity options (default off so Stage E Suite 13 remains backward-compatible)
  useCorrelationGuard?: boolean;
  krutonsLookup?: (symbol: string, entryTimeSec: number) => number | null;
  enforceKrutons?: boolean; // when true, applies K>=50 (and K>=55 for _125 mid:ranging)
  lowCapS125MinK?: number; // default 50 (global K>=50)
  lowCapS125SizeMult?: number; // default TIER_RISK_RULES.low_cap.sizeMultiplier (0.5); Stage J passes 1.0 to match live wiring
  intradayPriceLookup?: (strategy: SimStrategyId, symbol: string, entryTimeSec: number) => IntradayTriggerInfo | null;
  useIntradayFillPrice?: boolean;
  onCandidateSeen?: (strategy: SimStrategyId, bundle: SimCoinBundle, entryTimeSec: number, entryIdx: number, cell: CellKey) => void;
  // Stage J — Dot's frozen stressed-risk portfolio sizing (default 'existing' keeps prior stages identical)
  sizingMode?: 'existing' | 'stressed_0_5' | 'stressed_0_5_budget_2';
  stressedRiskPerPosPct?: number; // frozen default 0.5
  stressedPortfolioBudgetPct?: number; // frozen default 2.0
  stressedAtrMult?: number; // frozen default 0.5
}

export interface PortfolioSimTrade {
  strategy: SimStrategyId;
  symbol: string;
  venue: 'spot' | 'perp';
  cell: CellKey;
  entryTime: number;
  exitTime: number;
  exitReason: string;
  notional: number;
  fundingUsd: number;
  netPnlUsd: number;
  netPnlPct: number;
  feesUsd: number;
  slippageUsd: number;
  holdingHours: number;
  isInSample: boolean;
  krutons: number | null;
  intradayDriftPct: number | null;
}

export interface PortfolioSimResult {
  trades: PortfolioSimTrade[];
  finalCash: number;
  finalEquity: number;
  totalNetUsd: number;
  totalReturnPct: number;
  totalFundingUsd: number;
  maxMarkToMarketDdPct: number;
  maxClosedTradeDdPct: number;
  maxConcurrentSeen: number;
  minCashSeen: number;
  killSwitchTriggered: boolean;
  killSwitchDate: string | null;
  killSwitchDdPct: number | null;
  dailyLossPauseDays: number;
  skippedBySlotCap: number;
  skippedByCash: number;
  skippedByDailyLoss: number;
  skippedByKillSwitch: number;
  skippedByCorrelation: number;
  skippedByClusterCap: number;
  skippedBySameCoinDedup: number;
  skippedByKrutons: number;
  missingKrutons: number;
  skippedByRiskBudget: number;
  avgCapitalUtilizationPct: number;
  maxCapitalUtilizationPct: number;
  avgOpenStressedRiskPct: number;
  maxOpenStressedRiskPct: number;
  winRatePct: number;
  expectancyPct: number;
  profitFactor: number;
  isTrades: number;
  isExpPct: number;
  oosTrades: number;
  oosExpPct: number;
  fresh2426Trades: number;
  fresh2426ExpPct: number;
  byStrategy: Record<string, { trades: number; expPct: number; pf: number; netUsd: number }>;
  equityCurveSamples: Array<{ date: string; equity: number; ddPct: number }>;
}

const S125_ALLOWED = new Set<CellKey>(['major:ranging', 'mid:ranging']);
const VWAP_ALLOWED = new Set<CellKey>(['major:ranging', 'mid:ranging', 'low_cap:trending']);
const RS_ALLOWED_TIERS = new Set<CoinTier>(['mid', 'low_cap']);
const FRESH_2426_SEC = Math.floor(Date.parse('2024-01-01T00:00:00Z') / 1000);

const STRAT_EXPECTANCY_REF: Record<SimStrategyId, number> = {
  scan_squeeze_vol_1d_125: 3.834,
  scan_squeeze_vol_1d_125_low_trending: 3.32,
  rs_r9_fix6_top2: 5.837,
  vwap_r7_reclaim_trail30_btc_up: 4.426,
  mr_r7_relbtc_z25_btc_up_low_cap: 3.36
};

function isoDate(tSec: number): string {
  return new Date(tSec * 1000).toISOString().slice(0, 10);
}

function isBbCompressed(closes: number[], i: number, pct: number, lb: number): boolean {
  if (i < 85) return false;
  const ws: number[] = [];
  for (let k = i - 65; k < i; k++) {
    const sl = closes.slice(k - 19, k + 1);
    const m = smaLast(sl, 20);
    const s = stdDevLast(sl, 20, m);
    ws.push(m > 0 ? (4 * s) / m : 0);
  }
  const sorted = [...ws].sort((a, b) => a - b);
  const thr = sorted[Math.floor(sorted.length * pct)] ?? 0;
  return ws.slice(-lb).some((w) => w <= thr);
}

function relBtcZScore(
  d1: Candle[],
  i: number,
  cl: number[],
  btcPriceMap: Map<number, number>,
  len: number
): { z: number; ratio: number; mean: number } | null {
  if (i < len) return null;
  const ratios: number[] = [];
  for (let k = i - len; k <= i; k++) {
    const bp = btcPriceMap.get(d1[k].time);
    if (bp && bp > 0) ratios.push(cl[k] / bp);
  }
  if (ratios.length < len) return null;
  const m = smaLast(ratios, len);
  const sd = stdDevLast(ratios, len, m);
  if (sd <= 0) return null;
  const last = ratios[ratios.length - 1];
  return { z: (last - m) / sd, ratio: last, mean: m };
}

function minKrutonsFor(strategy: SimStrategyId, cell: CellKey, lowCapS125MinK: number): number {
  if (strategy === 'rs_r9_fix6_top2') return 0; // live RS rotation has no Krutons gate
  if (strategy === 'scan_squeeze_vol_1d_125') {
    return cell === 'mid:ranging' ? 55 : 50; // exact Stage 3.5 live rule
  }
  if (strategy === 'scan_squeeze_vol_1d_125_low_trending') return lowCapS125MinK;
  return 50; // VWAP & MR low_cap at global K>=50
}

function toBaseStrategyId(s: SimStrategyId): StrategyId {
  if (s === 'scan_squeeze_vol_1d_125_low_trending') return 'scan_squeeze_vol_1d_125';
  if (s === 'mr_r7_relbtc_z25_btc_up_low_cap') return 'mean_reversion';
  return s;
}

export function runParityPortfolioSim(opts: PortfolioSimOptions): PortfolioSimResult {
  const startEq = opts.startEquity ?? 10_000;
  const feeRate = opts.feeRate ?? 0.001;
  const slipRate = opts.slipRate ?? 0.001;
  const maxConcurrent = opts.maxConcurrent ?? 5;
  const maxRiskPct = opts.maxRiskPct ?? 2;
  const maxAllocPct = opts.maxAllocPct ?? 25;
  const maxDailyLossPct = opts.maxDailyLossPct ?? 5;
  const maxDdKillPct = opts.maxDrawdownKillPct ?? 15;
  const enforceKill = opts.enforceKillSwitch ?? true;
  const useCorrGuard = opts.useCorrelationGuard ?? false;
  const enforceK = opts.enforceKrutons ?? false;
  const lowCapS125MinK = opts.lowCapS125MinK ?? 50;
  const lowCapS125SizeMult = opts.lowCapS125SizeMult ?? TIER_RISK_RULES.low_cap.sizeMultiplier;
  const sizingMode = opts.sizingMode ?? 'existing';
  const stressedRiskPerPosPct = opts.stressedRiskPerPosPct ?? 0.5;
  const stressedPortfolioBudgetPct = opts.stressedPortfolioBudgetPct ?? 2.0;
  const stressedAtrMult = opts.stressedAtrMult ?? 0.5;
  const stratSet = new Set(opts.strategies);

  const estExecCostPerUnit = (refPrice: number): number => refPrice * (2 * (feeRate + slipRate));
  const stressedRiskPerUnit = (refPrice: number, stopPrice: number, atr14: number): number => {
    const safeAtr = Number.isFinite(atr14) && atr14 > 0 ? atr14 : 0;
    const adverseStopDist = stopPrice > 0 ? Math.max(0, refPrice - stopPrice) : safeAtr * 2;
    return adverseStopDist + stressedAtrMult * safeAtr + estExecCostPerUnit(refPrice);
  };

  const bundleBySym = new Map<string, SimCoinBundle>();
  const closesBySym = new Map<string, number[]>();
  const e20BySym = new Map<string, number[]>();
  const e50BySym = new Map<string, number[]>();
  const timeSet = new Set<number>();

  for (const b of opts.bundles) {
    bundleBySym.set(b.symbol, b);
    const cl = b.d1.map((c) => c.close);
    closesBySym.set(b.symbol, cl);
    e20BySym.set(b.symbol, ema(cl, 20));
    e50BySym.set(b.symbol, ema(cl, 50));
    for (const c of b.d1) {
      if (opts.startTimeSec !== undefined && c.time < opts.startTimeSec) continue;
      timeSet.add(c.time);
    }
  }
  const timeline = Array.from(timeSet).sort((a, b) => a - b);
  const splitIdx = Math.floor(timeline.length * 0.65);

  const btcCl = opts.btcD1.map((c) => c.close);
  const btcE50 = ema(btcCl, VWAP_RECLAIM_SPEC.btcEmaLen);
  const btcAboveSma200 = new Map<number, boolean>();
  const btcAboveEma50 = new Map<number, boolean>();
  const btcPriceMap = new Map<number, number>();
  for (let i = 0; i < opts.btcD1.length; i++) {
    const t = opts.btcD1[i].time;
    btcPriceMap.set(t, btcCl[i]);
    if (i >= 199) btcAboveSma200.set(t, btcCl[i] > smaLast(btcCl.slice(i - 199, i + 1), 200));
    if (i >= 50) btcAboveEma50.set(t, btcCl[i] > btcE50[i]);
  }

  interface OpenPos {
    id: string;
    strategy: SimStrategyId;
    symbol: string;
    bundle: SimCoinBundle;
    cell: CellKey;
    entryTime: number;
    entryPrice: number;
    qty: number;
    notional: number;
    entryFee: number;
    entrySlip: number;
    stopPrice: number;
    highest: number;
    lastClose: number;
    lastIdx: number;
    fundingAccruedUsd: number;
    isInSample: boolean;
    krutons: number | null;
    intradayDriftPct: number | null;
  }

  const open = new Map<string, OpenPos>();
  const trades: PortfolioSimTrade[] = [];

  let cash = startEq;
  let equity = startEq;
  let peakEquity = startEq;
  let maxMtmDd = 0;
  let closedEq = startEq;
  let closedPeak = startEq;
  let maxClosedDd = 0;
  let maxConcurrentSeen = 0;
  let minCashSeen = startEq;
  let killTriggered = false;
  let killDate: string | null = null;
  let killDdPct: number | null = null;
  let dailyLossPauseDays = 0;
  let skippedBySlotCap = 0;
  let skippedByCash = 0;
  let skippedByDailyLoss = 0;
  let skippedByKillSwitch = 0;
  let skippedByCorrelation = 0;
  let skippedByClusterCap = 0;
  let skippedBySameCoinDedup = 0;
  let skippedByKrutons = 0;
  let missingKrutons = 0;
  let skippedByRiskBudget = 0;
  let activeDayCount = 0;
  let capUtilSumPct = 0;
  let maxCapUtilPct = 0;
  let openRiskSumPct = 0;
  let maxOpenRiskPct = 0;
  let lastRsRebalanceIdx = -999;
  let posSeq = 0;
  const equityCurveSamples: Array<{ date: string; equity: number; ddPct: number }> = [];

  const computeOpenStressedRiskUsd = (t: number): number => {
    let total = 0;
    for (const pos of open.values()) {
      const idx = pos.bundle.barIdxByTime.get(t);
      if (idx !== undefined) {
        pos.lastClose = pos.bundle.d1[idx].close;
        pos.lastIdx = idx;
      }
      const atrIdx = pos.lastIdx;
      const atr14 =
        atrIdx >= 14 ? atrLast(pos.bundle.d1.slice(Math.max(0, atrIdx - 20), atrIdx + 1), 14) : 0;
      total += pos.qty * stressedRiskPerUnit(pos.lastClose, pos.stopPrice, atr14);
    }
    return total;
  };

  const markEquity = (t: number): number => {
    let posValue = 0;
    for (const pos of open.values()) {
      const idx = pos.bundle.barIdxByTime.get(t);
      if (idx !== undefined) {
        pos.lastClose = pos.bundle.d1[idx].close;
        pos.lastIdx = idx;
      }
      posValue += pos.qty * pos.lastClose - pos.fundingAccruedUsd;
    }
    return cash + posValue;
  };

  const closePos = (pos: OpenPos, t: number, rawExit: number, reason: string) => {
    const fx = rawExit * (1 - slipRate);
    const exitNotional = fx * pos.qty;
    const exitFee = exitNotional * feeRate;
    const exitSlip = Math.abs(rawExit - fx) * pos.qty;
    const pricePnl = (fx - pos.entryPrice) * pos.qty;
    const net = pricePnl - pos.entryFee - exitFee - pos.fundingAccruedUsd;
    cash += exitNotional - exitFee - pos.fundingAccruedUsd;

    trades.push({
      strategy: pos.strategy,
      symbol: pos.symbol,
      venue: pos.bundle.venue,
      cell: pos.cell,
      entryTime: pos.entryTime,
      exitTime: t,
      exitReason: reason,
      notional: pos.notional,
      fundingUsd: pos.fundingAccruedUsd,
      netPnlUsd: net,
      netPnlPct: pos.notional > 0 ? (net / pos.notional) * 100 : 0,
      feesUsd: pos.entryFee + exitFee,
      slippageUsd: pos.entrySlip + exitSlip,
      holdingHours: (t - pos.entryTime) / 3600,
      isInSample: pos.isInSample,
      krutons: pos.krutons,
      intradayDriftPct: pos.intradayDriftPct
    });

    closedEq += net;
    if (closedEq > closedPeak) closedPeak = closedEq;
    const cDd = closedPeak > 0 ? ((closedPeak - closedEq) / closedPeak) * 100 : 0;
    if (cDd > maxClosedDd) maxClosedDd = cDd;

    open.delete(pos.id);
  };

  const tryOpen = (params: {
    strategy: SimStrategyId;
    bundle: SimCoinBundle;
    cell: CellKey;
    entryIdx: number;
    t: number;
    rawPrice: number;
    stopDist: number;
    atr14: number;
    sizeMult: number;
    slotAllocPct?: number;
    isInSample: boolean;
    krutons: number | null;
    intradayDriftPct: number | null;
  }): boolean => {
    if (killTriggered) {
      skippedByKillSwitch++;
      return false;
    }
    if (open.size >= maxConcurrent) {
      skippedBySlotCap++;
      return false;
    }
    if (Array.from(open.values()).some((p) => p.symbol === params.bundle.symbol)) {
      return false;
    }

    const eqNow = markEquity(params.t);
    const fe = params.rawPrice * (1 + slipRate);
    let notional: number;
    let blockedByBudget = false;
    if (params.slotAllocPct !== undefined) {
      const cap = Math.min(params.slotAllocPct, maxAllocPct);
      notional = Math.min(eqNow * (cap / 100), cash * 0.96);
    } else if (sizingMode === 'stressed_0_5' || sizingMode === 'stressed_0_5_budget_2') {
      const perPosRiskUsd = eqNow * (stressedRiskPerPosPct / 100);
      const remainingBudgetUsd =
        sizingMode === 'stressed_0_5_budget_2'
          ? Math.max(0, eqNow * (stressedPortfolioBudgetPct / 100) - computeOpenStressedRiskUsd(params.t))
          : perPosRiskUsd;
      if (sizingMode === 'stressed_0_5_budget_2' && remainingBudgetUsd <= 0) {
        skippedByRiskBudget++;
        return false;
      }
      const allowedRiskUsd = Math.min(perPosRiskUsd, remainingBudgetUsd);
      const stopEst = params.stopDist > 0 ? fe - params.stopDist : 0;
      const rpu = stressedRiskPerUnit(fe, stopEst, params.atr14);
      const notionalFromRisk = rpu > 0 ? (allowedRiskUsd / rpu) * fe : 0;
      const maxAlloc = eqNow * (maxAllocPct / 100) * params.sizeMult;
      if (sizingMode === 'stressed_0_5_budget_2' && notionalFromRisk < 25 && cash * 0.96 >= 25 && maxAlloc >= 25) {
        blockedByBudget = true;
      }
      notional = Math.min(notionalFromRisk, maxAlloc, cash * 0.96);
    } else {
      const riskUsd = eqNow * (maxRiskPct / 100) * params.sizeMult;
      const maxAlloc = eqNow * (maxAllocPct / 100) * params.sizeMult;
      notional = Math.min((riskUsd / params.stopDist) * params.rawPrice, maxAlloc, cash * 0.96);
    }
    if (!Number.isFinite(notional) || notional < 25) {
      if (blockedByBudget) skippedByRiskBudget++;
      else skippedByCash++;
      return false;
    }
    const entryFee = notional * feeRate;
    if (cash < notional + entryFee) {
      skippedByCash++;
      return false;
    }
    const qty = notional / fe;
    cash -= notional + entryFee;
    if (cash < minCashSeen) minCashSeen = cash;

    const id = `p${++posSeq}`;
    open.set(id, {
      id,
      strategy: params.strategy,
      symbol: params.bundle.symbol,
      bundle: params.bundle,
      cell: params.cell,
      entryTime: params.t,
      entryPrice: fe,
      qty,
      notional,
      entryFee,
      entrySlip: Math.abs(fe - params.rawPrice) * qty,
      stopPrice: params.stopDist > 0 ? fe - params.stopDist : 0,
      highest: params.rawPrice,
      lastClose: params.rawPrice,
      lastIdx: params.entryIdx,
      fundingAccruedUsd: 0,
      isInSample: params.isInSample,
      krutons: params.krutons,
      intradayDriftPct: params.intradayDriftPct
    });
    if (open.size > maxConcurrentSeen) maxConcurrentSeen = open.size;
    return true;
  };

  for (let ti = 0; ti < timeline.length; ti++) {
    const t = timeline[ti];
    const dateStr = isoDate(t);
    const ym = dateStr.slice(0, 7);
    const dayStartEquity = equity;

    // 1) Daily funding accrual & stop/exit checks
    for (const pos of Array.from(open.values())) {
      if (pos.bundle.venue === 'perp' && pos.entryTime < t) {
        const rate = pos.bundle.fundingDaily.get(dateStr);
        if (rate !== undefined) pos.fundingAccruedUsd += pos.notional * rate;
      }

      const idx = pos.bundle.barIdxByTime.get(t);
      if (idx === undefined) continue;
      const bar = pos.bundle.d1[idx];
      pos.lastClose = bar.close;
      pos.lastIdx = idx;

      if (pos.strategy === 'rs_r9_fix6_top2') continue;

      if (pos.strategy === 'scan_squeeze_vol_1d_125' || pos.strategy === 'scan_squeeze_vol_1d_125_low_trending') {
        if (bar.low <= pos.stopPrice) {
          closePos(pos, t, pos.stopPrice, 'stop_loss');
          continue;
        }
        if (bar.high > pos.highest) pos.highest = bar.high;
        const a = atrLast(pos.bundle.d1.slice(Math.max(0, idx - 20), idx + 1), 14);
        const tr = pos.highest - a * DAILY_SQUEEZE_SPECS.scan_squeeze_vol_1d_125.trailAtrMult;
        if (tr > pos.stopPrice) pos.stopPrice = tr;
        const cl = closesBySym.get(pos.symbol)!;
        const bbMid = smaLast(cl.slice(Math.max(0, idx - 19), idx + 1), 20);
        if (bar.close < bbMid) closePos(pos, t, bar.close, 'mean_revert');
        else if ((t - pos.entryTime) / 3600 >= 720) closePos(pos, t, bar.close, 'time_stop');
      } else if (pos.strategy === 'vwap_r7_reclaim_trail30_btc_up') {
        if (bar.low <= pos.stopPrice) {
          closePos(pos, t, pos.stopPrice, 'stop_loss');
          continue;
        }
        if (bar.high > pos.highest) pos.highest = bar.high;
        const a = atrLast(pos.bundle.d1.slice(Math.max(0, idx - 20), idx + 1), 14);
        const tr = pos.highest - a * VWAP_RECLAIM_SPEC.trailAtrMult;
        if (tr > pos.stopPrice) pos.stopPrice = tr;
        const e20 = e20BySym.get(pos.symbol)![idx];
        if (e20 > 0 && bar.close < e20) closePos(pos, t, bar.close, 'trailing_stop');
      } else if (pos.strategy === 'mr_r7_relbtc_z25_btc_up_low_cap') {
        if (bar.low <= pos.stopPrice) {
          closePos(pos, t, pos.stopPrice, 'stop_loss');
          continue;
        }
        const cl = closesBySym.get(pos.symbol)!;
        const r = relBtcZScore(pos.bundle.d1, idx, cl, btcPriceMap, 20);
        if (r && r.ratio >= r.mean) closePos(pos, t, bar.close, 'mean_revert');
      }
    }

    // 2) Continuous daily MTM equity, drawdown, daily loss pause, kill switch
    equity = markEquity(t);
    if (equity > peakEquity) peakEquity = equity;
    const ddPct = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0;
    if (ddPct > maxMtmDd) maxMtmDd = ddPct;
    const dailyPct = dayStartEquity > 0 ? ((equity - dayStartEquity) / dayStartEquity) * 100 : 0;
    const pausedToday = dailyPct <= -maxDailyLossPct;
    if (pausedToday) dailyLossPauseDays++;

    if (enforceKill && !killTriggered && ddPct >= maxDdKillPct) {
      killTriggered = true;
      killDate = dateStr;
      killDdPct = round(ddPct, 2);
      for (const pos of Array.from(open.values())) {
        closePos(pos, t, pos.lastClose, 'kill_switch');
      }
      equity = cash;
    }

    if (!killTriggered && equity > 0) {
      activeDayCount++;
      let invested = 0;
      for (const pos of open.values()) invested += pos.qty * pos.lastClose;
      const utilPct = (invested / equity) * 100;
      capUtilSumPct += utilPct;
      if (utilPct > maxCapUtilPct) maxCapUtilPct = utilPct;
      const riskPctNow = (computeOpenStressedRiskUsd(t) / equity) * 100;
      openRiskSumPct += riskPctNow;
      if (riskPctNow > maxOpenRiskPct) maxOpenRiskPct = riskPctNow;
    }

    if (ti % 30 === 0 || ti === timeline.length - 1) {
      equityCurveSamples.push({ date: dateStr, equity: round(equity, 2), ddPct: round(ddPct, 2) });
    }

    // 3) RS Rotation weekly rebalance
    if (stratSet.has('rs_r9_fix6_top2') && !killTriggered && !pausedToday && ti - lastRsRebalanceIdx >= 7 && ti >= 14) {
      lastRsRebalanceIdx = ti;
      const tp = timeline[ti - 14];
      const targets: Array<{ bundle: SimCoinBundle; cell: CellKey; ret14: number; close: number }> = [];

      if (btcAboveSma200.get(t) === true) {
        const ranked: Array<{ bundle: SimCoinBundle; cell: CellKey; ret14: number; close: number }> = [];
        for (const b of opts.bundles) {
          const aIdx = b.barIdxByTime.get(tp);
          const zIdx = b.barIdxByTime.get(t);
          if (aIdx === undefined || zIdx === undefined) continue;
          const aClose = b.d1[aIdx].close;
          const zClose = b.d1[zIdx].close;
          if (aClose <= 0 || zClose <= 0) continue;
          const ret14 = (zClose - aClose) / aClose;
          if (ret14 <= 0) continue;
          const tier = b.tierByYm.get(ym) ?? 'low_cap';
          if (!RS_ALLOWED_TIERS.has(tier)) continue;
          const regime = b.regimeByIdx[zIdx] ?? 'ranging';
          ranked.push({ bundle: b, cell: makeCellKey(tier, regime), ret14, close: zClose });
        }
        ranked.sort((a, b) => b.ret14 - a.ret14);
        targets.push(...ranked.slice(0, 2));
      }

      const targetSyms = new Set(targets.map((x) => x.bundle.symbol));
      for (const pos of Array.from(open.values())) {
        if (pos.strategy !== 'rs_r9_fix6_top2') continue;
        if (!targetSyms.has(pos.symbol)) closePos(pos, t, pos.lastClose, 'time_stop');
      }
      for (const tgt of targets) {
        tryOpen({
          strategy: 'rs_r9_fix6_top2',
          bundle: tgt.bundle,
          cell: tgt.cell,
          entryIdx: tgt.bundle.barIdxByTime.get(t) ?? 0,
          t,
          rawPrice: tgt.close,
          stopDist: 0,
          atr14: 0,
          sizeMult: 1.0,
          slotAllocPct: 12.5,
          isInSample: ti < splitIdx,
          krutons: null,
          intradayDriftPct: null
        });
      }
    }

    if (killTriggered) continue;
    if (pausedToday) {
      if (stratSet.size > (stratSet.has('rs_r9_fix6_top2') ? 1 : 0)) skippedByDailyLoss++;
      continue;
    }

    interface Cand {
      strategy: SimStrategyId;
      bundle: SimCoinBundle;
      cell: CellKey;
      entryIdx: number;
      rawPrice: number;
      stopDist: number;
      atr14: number;
      sizeMult: number;
      krutons: number | null;
      intradayDriftPct: number | null;
      estNotional: number;
      rankScore: number;
    }
    const cands: Cand[] = [];
    const btcUpE50 = btcAboveEma50.get(t) === true;

    const pushCandidate = (
      strategy: SimStrategyId,
      bundle: SimCoinBundle,
      idx: number,
      cell: CellKey,
      closePrice: number,
      stopDist: number,
      atr14: number,
      sizeMult: number,
      fallbackRankScore: number
    ) => {
      if (Array.from(open.values()).some((p) => p.symbol === bundle.symbol)) return;
      opts.onCandidateSeen?.(strategy, bundle, t, idx, cell);

      let kScore: number | null = null;
      if (opts.krutonsLookup) {
        kScore = opts.krutonsLookup(bundle.symbol, t);
        if (enforceK) {
          const minK = minKrutonsFor(strategy, cell, lowCapS125MinK);
          if (minK > 0) {
            if (kScore === null) {
              missingKrutons++;
              return;
            }
            if (kScore < minK) {
              skippedByKrutons++;
              return;
            }
          }
        }
      }

      let rawPrice = closePrice;
      let intradayDriftPct: number | null = null;
      if (opts.intradayPriceLookup) {
        const info = opts.intradayPriceLookup(strategy, bundle.symbol, t);
        if (info && info.intradayPrice && info.intradayPrice > 0) {
          intradayDriftPct = info.driftPct;
          if (opts.useIntradayFillPrice) {
            rawPrice = info.intradayPrice;
          }
        }
      }

      const eqNow = markEquity(t);
      const maxAlloc = eqNow * (maxAllocPct / 100) * sizeMult;
      let estNotional: number;
      if (sizingMode === 'stressed_0_5' || sizingMode === 'stressed_0_5_budget_2') {
        const fe = rawPrice * (1 + slipRate);
        const stopEst = stopDist > 0 ? fe - stopDist : 0;
        const rpu = stressedRiskPerUnit(fe, stopEst, atr14);
        const perPosRiskUsd = eqNow * (stressedRiskPerPosPct / 100);
        const notionalFromRisk = rpu > 0 ? (perPosRiskUsd / rpu) * fe : 0;
        estNotional = Math.min(notionalFromRisk, maxAlloc, cash * 0.96);
      } else {
        const riskUsd = eqNow * (maxRiskPct / 100) * sizeMult;
        estNotional = Math.min((riskUsd / stopDist) * rawPrice, maxAlloc, cash * 0.96);
      }

      const evScore =
        kScore !== null ? STRAT_EXPECTANCY_REF[strategy] * kScore : fallbackRankScore;

      cands.push({
        strategy,
        bundle,
        cell,
        entryIdx: idx,
        rawPrice,
        stopDist,
        atr14,
        sizeMult,
        krutons: kScore,
        intradayDriftPct,
        estNotional,
        rankScore: evScore
      });
    };

    for (const b of opts.bundles) {
      const idx = b.barIdxByTime.get(t);
      if (idx === undefined || idx < 205) continue;
      const bar = b.d1[idx];
      const cl = closesBySym.get(b.symbol)!;
      const tier = b.tierByYm.get(ym) ?? 'low_cap';
      const regime = b.regimeByIdx[idx] ?? 'ranging';
      const cell = makeCellKey(tier, regime);

      if (stratSet.has('vwap_r7_reclaim_trail30_btc_up') && btcUpE50 && VWAP_ALLOWED.has(cell)) {
        const vw = rollingVwap(b.d1, idx, VWAP_RECLAIM_SPEC.vwapLen);
        const vwPrev = rollingVwap(b.d1, idx - 1, VWAP_RECLAIM_SPEC.vwapLen);
        const e50 = e50BySym.get(b.symbol)![idx];
        if (cl[idx] > vw && cl[idx - 1] <= vwPrev && cl[idx] > e50) {
          const av = smaLast(b.d1.slice(idx - 20, idx).map((x) => x.volume), 20);
          const vr = av > 0 ? bar.volume / av : 0;
          if (vr >= VWAP_RECLAIM_SPEC.minVolRatio) {
            const atr1d = atrLast(b.d1.slice(Math.max(0, idx - 20), idx + 1), 14);
            const stopDist = Math.max(atr1d * VWAP_RECLAIM_SPEC.initAtrMult, cl[idx] * VWAP_RECLAIM_SPEC.minStopPct);
            if (stopDist > 0) pushCandidate('vwap_r7_reclaim_trail30_btc_up', b, idx, cell, bar.close, stopDist, atr1d, 1.0, 4.43 * vr);
          }
        }
      }

      const wantS125Live = stratSet.has('scan_squeeze_vol_1d_125') && S125_ALLOWED.has(cell);
      const wantS125LowT = stratSet.has('scan_squeeze_vol_1d_125_low_trending') && cell === 'low_cap:trending';
      if (wantS125Live || wantS125LowT) {
        const spec = DAILY_SQUEEZE_SPECS.scan_squeeze_vol_1d_125;
        const m = smaLast(cl.slice(idx - 19, idx + 1), 20);
        const sd = stdDevLast(cl.slice(idx - 19, idx + 1), 20, m);
        const upper = m + 2 * sd;
        if (cl[idx] > upper && cl[idx - 1] <= upper && isBbCompressed(cl, idx, spec.bbPct, spec.lookbackBars)) {
          const av = smaLast(b.d1.slice(idx - 20, idx).map((x) => x.volume), 20);
          const vr = av > 0 ? bar.volume / av : 1;
          if (vr >= spec.minVolRatio) {
            const atr1d = atrLast(b.d1.slice(Math.max(0, idx - 20), idx + 1), 14);
            const stopDist = Math.max(atr1d * spec.initAtrMult, cl[idx] * 0.02);
            if (stopDist > 0) {
              const sid: SimStrategyId = wantS125Live ? 'scan_squeeze_vol_1d_125' : 'scan_squeeze_vol_1d_125_low_trending';
              const sMult = sid === 'scan_squeeze_vol_1d_125_low_trending' ? lowCapS125SizeMult : TIER_RISK_RULES[tier].sizeMultiplier;
              pushCandidate(sid, b, idx, cell, bar.close, stopDist, atr1d, sMult, 3.83 * vr);
            }
          }
        }
      }

      if (stratSet.has('mr_r7_relbtc_z25_btc_up_low_cap') && btcUpE50 && tier === 'low_cap' && b.symbol !== 'BTCUSDT') {
        const r = relBtcZScore(b.d1, idx, cl, btcPriceMap, 20);
        if (r && r.z <= -2.5) {
          const atr1d = atrLast(b.d1.slice(Math.max(0, idx - 20), idx + 1), 14);
          const stopDist = Math.max(atr1d * 2.0, cl[idx] * 0.025);
          if (stopDist > 0) {
            pushCandidate('mr_r7_relbtc_z25_btc_up_low_cap', b, idx, cell, bar.close, stopDist, atr1d, 1.0, 3.36 * Math.abs(r.z));
          }
        }
      }
    }

    if (cands.length === 0) continue;

    if (useCorrGuard) {
      // Exact live planner.ts coordinateCandidates(): dedup + EV rank + 30d corr >0.80 + 35% cluster cap
      const plannerCands: Array<PlannerCandidate & { payload: Cand }> = cands.map((c) => ({
        symbol: c.bundle.symbol,
        strategy: toBaseStrategyId(c.strategy),
        side: 'long',
        backtestExpectancyPct: STRAT_EXPECTANCY_REF[c.strategy],
        krutonsTotal: c.krutons ?? 70,
        estimatedNotionalUsd: c.estNotional,
        evScore: c.rankScore,
        payload: c
      }));
      const coord = coordinateCandidates({
        candidates: plannerCands,
        openPositions: Array.from(open.values()).map((p) => ({
          symbol: p.symbol,
          side: 'long',
          notionalUsd: p.notional
        })),
        maxConcurrentPositions: maxConcurrent,
        equityUsd: markEquity(t),
        getD1Candles: (sym) => {
          const b = bundleBySym.get(sym);
          if (!b) return [];
          const iEnd = b.barIdxByTime.get(t);
          if (iEnd === undefined) return [];
          return b.d1.slice(Math.max(0, iEnd - 35), iEnd + 1); // strictly causal <= t
        },
        correlationLimit: PLANNER_DEFAULTS.correlationLimit,
        clusterCorrelationThreshold: PLANNER_DEFAULTS.clusterCorrelationThreshold,
        maxClusterExposurePct: PLANNER_DEFAULTS.maxClusterExposurePct,
        now: t * 1000
      });

      for (const d of coord.decisions) {
        if (d.action === 'blocked_correlation') skippedByCorrelation++;
        else if (d.action === 'blocked_cluster_cap') skippedByClusterCap++;
        else if (d.action === 'picked_over') skippedBySameCoinDedup++;
        else if (d.action === 'slot_capped') skippedBySlotCap++;
      }

      for (const pick of coord.selected) {
        const c = pick.payload;
        tryOpen({
          strategy: c.strategy,
          bundle: c.bundle,
          cell: c.cell,
          entryIdx: c.entryIdx,
          t,
          rawPrice: c.rawPrice,
          stopDist: c.stopDist,
          atr14: c.atr14,
          sizeMult: c.sizeMult,
          isInSample: ti < splitIdx,
          krutons: c.krutons,
          intradayDriftPct: c.intradayDriftPct
        });
      }
    } else {
      cands.sort((a, b) => b.rankScore - a.rankScore);
      for (const c of cands) {
        tryOpen({
          strategy: c.strategy,
          bundle: c.bundle,
          cell: c.cell,
          entryIdx: c.entryIdx,
          t,
          rawPrice: c.rawPrice,
          stopDist: c.stopDist,
          atr14: c.atr14,
          sizeMult: c.sizeMult,
          isInSample: ti < splitIdx,
          krutons: c.krutons,
          intradayDriftPct: c.intradayDriftPct
        });
      }
    }
  }

  if (timeline.length > 0) {
    equity = markEquity(timeline[timeline.length - 1]);
  }

  const wins = trades.filter((t) => t.netPnlUsd > 0);
  const losses = trades.filter((t) => t.netPnlUsd < 0);
  const grossWin = wins.reduce((s, t) => s + t.netPnlUsd, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netPnlUsd, 0));
  const totalNet = round(trades.reduce((s, t) => s + t.netPnlUsd, 0), 2);
  const avgExp = (arr: PortfolioSimTrade[]) =>
    arr.length > 0 ? round(arr.reduce((s, t) => s + t.netPnlPct, 0) / arr.length, 3) : 0;

  const isArr = trades.filter((t) => t.isInSample);
  const oosArr = trades.filter((t) => !t.isInSample);
  const fArr = trades.filter((t) => t.entryTime >= FRESH_2426_SEC);

  const byStrategy: Record<string, { trades: number; expPct: number; pf: number; netUsd: number }> = {};
  for (const sid of opts.strategies) {
    const st = trades.filter((t) => t.strategy === sid);
    const gw = st.filter((t) => t.netPnlUsd > 0).reduce((s, t) => s + t.netPnlUsd, 0);
    const gl = Math.abs(st.filter((t) => t.netPnlUsd < 0).reduce((s, t) => s + t.netPnlUsd, 0));
    byStrategy[sid] = {
      trades: st.length,
      expPct: avgExp(st),
      pf: gl > 0 ? round(gw / gl, 2) : gw > 0 ? 99 : 0,
      netUsd: round(st.reduce((s, t) => s + t.netPnlUsd, 0), 2)
    };
  }

  return {
    trades,
    finalCash: round(cash, 2),
    finalEquity: round(equity, 2),
    totalNetUsd: totalNet,
    totalReturnPct: round(((equity - startEq) / startEq) * 100, 2),
    totalFundingUsd: round(trades.reduce((s, t) => s + t.fundingUsd, 0), 2),
    maxMarkToMarketDdPct: round(maxMtmDd, 2),
    maxClosedTradeDdPct: round(maxClosedDd, 2),
    maxConcurrentSeen,
    minCashSeen: round(minCashSeen, 2),
    killSwitchTriggered: killTriggered,
    killSwitchDate: killDate,
    killSwitchDdPct: killDdPct,
    dailyLossPauseDays,
    skippedBySlotCap,
    skippedByCash,
    skippedByDailyLoss,
    skippedByKillSwitch,
    skippedByCorrelation,
    skippedByClusterCap,
    skippedBySameCoinDedup,
    skippedByKrutons,
    missingKrutons,
    skippedByRiskBudget,
    avgCapitalUtilizationPct: activeDayCount > 0 ? round(capUtilSumPct / activeDayCount, 2) : 0,
    maxCapitalUtilizationPct: round(maxCapUtilPct, 2),
    avgOpenStressedRiskPct: activeDayCount > 0 ? round(openRiskSumPct / activeDayCount, 2) : 0,
    maxOpenStressedRiskPct: round(maxOpenRiskPct, 2),
    winRatePct: trades.length > 0 ? round((wins.length / trades.length) * 100, 1) : 0,
    expectancyPct: avgExp(trades),
    profitFactor: grossLoss > 0 ? round(grossWin / grossLoss, 2) : grossWin > 0 ? 99 : 0,
    isTrades: isArr.length,
    isExpPct: avgExp(isArr),
    oosTrades: oosArr.length,
    oosExpPct: avgExp(oosArr),
    fresh2426Trades: fArr.length,
    fresh2426ExpPct: avgExp(fArr),
    byStrategy,
    equityCurveSamples
  };
}
