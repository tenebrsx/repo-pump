import type {
  BacktestMetrics,
  Candle,
  ClosedTrade,
  CoinBacktestResult,
  ExchangeSource,
  KrutonsWeights,
  RiskSettings,
  StrategyBacktestReport,
  StrategyId,
  Timeframe
} from '../shared/types';
import { DEFAULT_KRUTONS_WEIGHTS, STRATEGY_META } from '../shared/types';
import { computeIndicators, round } from './indicators';
import { scoreKrutons } from './krutons';
import { checkStrategyExit, computeVolSurgeVs20d, evaluateStrategyEntry, type StrategyParams } from './strategies';

interface SimTrade {
  entryTime: number;
  exitTime: number;
  netPnlUsd: number;
  netPnlPct: number;
  feesUsd: number;
  slippageUsd: number;
  holdingHours: number;
}

export function computeMetrics(trades: SimTrade[], startingEquity: number): BacktestMetrics {
  if (trades.length === 0) {
    return {
      trades: 0,
      wins: 0,
      losses: 0,
      winRate: 0,
      totalReturnPct: 0,
      totalReturnUsd: 0,
      expectancyUsd: 0,
      expectancyPct: 0,
      profitFactor: 0,
      maxDrawdownPct: 0,
      sharpe: 0,
      avgHoldingHours: 0,
      feesPaidUsd: 0,
      slippagePaidUsd: 0
    };
  }

  let wins = 0;
  let losses = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let totalPnl = 0;
  let totalPct = 0;
  let totalHold = 0;
  let fees = 0;
  let slip = 0;
  let eq = startingEquity;
  let peak = startingEquity;
  let maxDd = 0;
  const pctReturns: number[] = [];

  for (const t of trades) {
    totalPnl += t.netPnlUsd;
    totalPct += t.netPnlPct;
    totalHold += t.holdingHours;
    fees += t.feesUsd;
    slip += t.slippageUsd;
    pctReturns.push(t.netPnlPct);

    if (t.netPnlUsd > 0) {
      wins++;
      grossWin += t.netPnlUsd;
    } else if (t.netPnlUsd < 0) {
      losses++;
      grossLoss += Math.abs(t.netPnlUsd);
    }

    eq += t.netPnlUsd;
    if (eq > peak) peak = eq;
    const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;
  }

  const meanPct = totalPct / trades.length;
  const variance =
    pctReturns.length > 1
      ? pctReturns.reduce((s, r) => s + (r - meanPct) ** 2, 0) / (pctReturns.length - 1)
      : 0;
  const std = Math.sqrt(variance);
  const sharpe = std > 0 ? (meanPct / std) * Math.sqrt(Math.min(250, trades.length)) : 0;

  return {
    trades: trades.length,
    wins,
    losses,
    winRate: round(wins / trades.length, 4),
    totalReturnPct: round((totalPnl / startingEquity) * 100, 2),
    totalReturnUsd: round(totalPnl, 2),
    expectancyUsd: round(totalPnl / trades.length, 2),
    expectancyPct: round(meanPct, 3),
    profitFactor: grossLoss > 0 ? round(grossWin / grossLoss, 2) : grossWin > 0 ? 99 : 0,
    maxDrawdownPct: round(maxDd, 2),
    sharpe: round(sharpe, 2),
    avgHoldingHours: round(totalHold / trades.length, 1),
    feesPaidUsd: round(fees, 2),
    slippagePaidUsd: round(slip, 2)
  };
}

export function backtestSingleCoin(params: {
  symbol: string;
  source: ExchangeSource;
  timeframe: Timeframe;
  candles: Candle[];
  strategy: StrategyId;
  risk: RiskSettings;
  weights: KrutonsWeights;
  threshold: number;
  strategyParams?: StrategyParams;
}): {
  result: CoinBacktestResult;
  allTrades: SimTrade[];
  equitySeries: Array<{ time: number; equity: number }>;
} {
  const { symbol, source, timeframe, candles, strategy, risk, weights, threshold, strategyParams } = params;
  const feeRate = risk.feeRatePct / 100;
  const slipRate = risk.slippageBps / 10_000;
  const startingEq = risk.startingBalance;
  const warmup = Math.min(205, Math.max(40, Math.floor(candles.length * 0.2)));
  const splitIdx = warmup + Math.floor((candles.length - warmup) * 0.65);
  const barsPerDay = timeframe === '15m' ? 96 : timeframe === '5m' ? 288 : timeframe === '1m' ? 1440 : 24;
  const effectiveMaxHold = strategyParams?.maxHoldHours ?? risk.maxHoldHours;

  let equity = startingEq;
  const allTrades: SimTrade[] = [];
  const inSampleTrades: SimTrade[] = [];
  const outOfSampleTrades: SimTrade[] = [];
  const equitySeries: Array<{ time: number; equity: number }> = [];

  let open: {
    entryIdx: number;
    entryTime: number;
    entryPrice: number;
    qty: number;
    notional: number;
    entryFee: number;
    entrySlip: number;
    stopPrice: number;
    targetPrice: number;
    highestPrice: number;
    isInSample: boolean;
  } | null = null;

  for (let i = warmup; i < candles.length; i++) {
    const windowStart = Math.max(0, i - 220);
    const slice = candles.slice(windowStart, i + 1);
    const bar = candles[i];

    if (open) {
      if (bar.high > open.highestPrice) open.highestPrice = bar.high;
      const holdingHours = (bar.time - open.entryTime) / 3600;

      // Conservative intrabar fill check: stop checked before target
      let rawExit: number | null = null;
      const hitStop = bar.low <= open.stopPrice;
      const hitTarget = bar.high >= open.targetPrice;

      if (hitStop) {
        rawExit = open.stopPrice;
      } else if (hitTarget) {
        rawExit = open.targetPrice;
      } else {
        const ind = computeIndicators(slice);
        const exitCheck = checkStrategyExit({
          strategy,
          price: bar.close,
          entryPrice: open.entryPrice,
          stopPrice: open.stopPrice,
          targetPrice: open.targetPrice,
          highestPrice: open.highestPrice,
          holdingHours,
          maxHoldHours: effectiveMaxHold,
          indicators: ind,
          trailTriggerRiskMult: strategyParams?.trailTriggerRiskMult,
          trailGapRiskMult: strategyParams?.trailGapRiskMult
        });
        if (exitCheck.shouldExit) {
          rawExit = bar.close;
        }
      }

      if (rawExit !== null) {
        const fillExit = rawExit * (1 - slipRate);
        const exitNotional = fillExit * open.qty;
        const exitFee = exitNotional * feeRate;
        const exitSlip = Math.abs(rawExit - fillExit) * open.qty;
        const grossPnl = (fillExit - open.entryPrice) * open.qty;
        const netPnlUsd = grossPnl - open.entryFee - exitFee;
        const netPnlPct = (netPnlUsd / open.notional) * 100;

        equity += netPnlUsd;
        const st: SimTrade = {
          entryTime: open.entryTime,
          exitTime: bar.time,
          netPnlUsd,
          netPnlPct,
          feesUsd: open.entryFee + exitFee,
          slippageUsd: open.entrySlip + exitSlip,
          holdingHours
        };
        allTrades.push(st);
        if (open.isInSample) inSampleTrades.push(st);
        else outOfSampleTrades.push(st);
        equitySeries.push({ time: bar.time, equity: round(equity, 2) });
        open = null;
      }
      continue;
    }

    const ind = computeIndicators(slice, { spreadBps: source === 'mexc' ? 16 : 6 });
    if (!ind) continue;
    const volSliceStart = Math.max(0, i - barsPerDay * 20);
    const volSurge20d = strategyParams?.minVolSurge20d
      ? computeVolSurgeVs20d(candles.slice(volSliceStart, i + 1), barsPerDay)
      : undefined;
    const candidate = evaluateStrategyEntry(strategy, ind, slice, weights, {
      symbol,
      params: strategyParams,
      volSurge20d
    });
    if (!candidate) continue;
    if (candidate.krutons.total < threshold) continue;

    // ATR-based position sizing clamped by hard limits
    const riskUsd = equity * (risk.maxRiskPerTradePct / 100);
    const stopDist = Math.max(candidate.price - candidate.stopPrice, candidate.price * 0.008);
    let notional = (riskUsd / stopDist) * candidate.price;
    const maxAlloc = equity * (risk.maxAllocationPerCoinPct / 100);
    notional = Math.min(notional, maxAlloc, equity * 0.95);
    if (notional < 25) continue;

    const fillEntry = candidate.price * (1 + slipRate);
    const qty = notional / fillEntry;
    const entryFee = notional * feeRate;
    const entrySlip = Math.abs(fillEntry - candidate.price) * qty;

    open = {
      entryIdx: i,
      entryTime: bar.time,
      entryPrice: fillEntry,
      qty,
      notional,
      entryFee,
      entrySlip,
      stopPrice: candidate.stopPrice,
      targetPrice: candidate.targetPrice,
      highestPrice: bar.high,
      isInSample: i < splitIdx
    };
  }

  const daysCovered =
    candles.length >= 2 ? round((candles[candles.length - 1].time - candles[0].time) / 86400, 1) : 0;

  return {
    result: {
      symbol,
      source,
      candles: candles.length,
      timeframe,
      daysCovered,
      metrics: computeMetrics(allTrades, startingEq),
      inSample: computeMetrics(inSampleTrades, startingEq),
      outOfSample: computeMetrics(outOfSampleTrades, startingEq)
    },
    allTrades,
    equitySeries
  };
}

export function runStrategyBacktest(params: {
  strategy: StrategyId;
  datasets: Array<{ symbol: string; source: ExchangeSource; candles: Candle[] }>;
  timeframe: Timeframe;
  daysRequested: number;
  risk: RiskSettings;
  weights?: KrutonsWeights;
  threshold?: number;
  strategyParams?: StrategyParams;
}): StrategyBacktestReport {
  const weights = params.weights ?? DEFAULT_KRUTONS_WEIGHTS;
  const threshold = params.threshold ?? params.risk.defaultKrutonsThreshold;
  const perCoin: CoinBacktestResult[] = [];
  const allTrades: SimTrade[] = [];
  const inSampleTrades: SimTrade[] = [];
  const outOfSampleTrades: SimTrade[] = [];

  for (const ds of params.datasets) {
    if (ds.candles.length < 60) continue;
    const res = backtestSingleCoin({
      symbol: ds.symbol,
      source: ds.source,
      timeframe: params.timeframe,
      candles: ds.candles,
      strategy: params.strategy,
      risk: params.risk,
      weights,
      threshold,
      strategyParams: params.strategyParams
    });
    perCoin.push(res.result);
    allTrades.push(...res.allTrades);

    // Re-bucket into global IS/OOS via per-coin split timestamp
    const splitTime =
      ds.candles[Math.floor(ds.candles.length * 0.65)]?.time ?? ds.candles[ds.candles.length - 1].time;
    for (const t of res.allTrades) {
      if (t.entryTime < splitTime) inSampleTrades.push(t);
      else outOfSampleTrades.push(t);
    }
  }

  allTrades.sort((a, b) => a.exitTime - b.exitTime);
  const aggregate = computeMetrics(allTrades, params.risk.startingBalance);
  const inSample = computeMetrics(inSampleTrades, params.risk.startingBalance);
  const outOfSample = computeMetrics(outOfSampleTrades, params.risk.startingBalance);

  // Build aggregate equity curve
  let eq = params.risk.startingBalance;
  const equityCurve: Array<{ time: number; equity: number }> = [];
  for (const t of allTrades) {
    eq += t.netPnlUsd;
    equityCurve.push({ time: t.exitTime, equity: round(eq, 2) });
  }

  // Strict honest gating: positive expectancy in aggregate, in-sample, AND out-of-sample (min 5 trades, PF > 1)
  const minTrades = 5;
  const passedAgg = aggregate.trades >= minTrades && aggregate.expectancyPct > 0 && aggregate.profitFactor > 1;
  const passedIs = inSample.trades > 0 && inSample.expectancyPct > 0;
  const passedOos = outOfSample.trades > 0 && outOfSample.expectancyPct > 0;
  const enabledRecommendation = passedAgg && passedIs && passedOos;

  let reason: string;
  if (aggregate.trades < minTrades) {
    reason = `Disabled: only ${aggregate.trades} trades (minimum ${minTrades} required).`;
  } else if (aggregate.expectancyPct <= 0 || aggregate.profitFactor <= 1) {
    reason = `Disabled: aggregate expectancy ${aggregate.expectancyPct.toFixed(3)}%/trade, PF ${aggregate.profitFactor.toFixed(2)} net of ${params.risk.feeRatePct}% fees + ${params.risk.slippageBps}bps slippage.`;
  } else if (!passedIs) {
    reason = `Disabled: in-sample expectancy was negative/empty (${inSample.expectancyPct.toFixed(3)}%/trade, ${inSample.trades}t).`;
  } else if (!passedOos) {
    reason = `Disabled: out-of-sample expectancy failed (${outOfSample.expectancyPct.toFixed(3)}%/trade, ${outOfSample.trades}t) — possible overfit.`;
  } else {
    reason = `Passed primary gate: agg +${aggregate.expectancyPct.toFixed(3)}%, IS +${inSample.expectancyPct.toFixed(3)}%, OOS +${outOfSample.expectancyPct.toFixed(3)}% (PF ${aggregate.profitFactor.toFixed(2)}).`;
  }

  return {
    strategy: params.strategy,
    strategyName: STRATEGY_META[params.strategy].name,
    runAt: Date.now(),
    feeRate: params.risk.feeRatePct,
    slippageBps: params.risk.slippageBps,
    timeframe: params.timeframe,
    daysRequested: params.daysRequested,
    aggregate,
    inSample,
    outOfSample,
    perCoin,
    enabledRecommendation,
    reason,
    equityCurve
  };
}

/**
 * Evaluate a proposed set of Krutons weights on historical closed trades
 * split chronologically into in-sample (65%) and out-of-sample (35%) windows.
 */
export function evaluateWeightsOnTrades(
  trades: ClosedTrade[],
  weights: KrutonsWeights,
  threshold: number
): { inSampleExpectancyPct: number; outOfSampleExpectancyPct: number; isCount: number; oosCount: number } {
  if (trades.length < 10) {
    return { inSampleExpectancyPct: 0, outOfSampleExpectancyPct: 0, isCount: 0, oosCount: 0 };
  }
  const sorted = [...trades].sort((a, b) => a.exitTime - b.exitTime);
  const split = Math.floor(sorted.length * 0.65);

  const calc = (slice: ClosedTrade[]): { exp: number; n: number } => {
    const selected = slice.filter((t) => {
      const s = scoreKrutons(t.indicators, weights, t.strategy);
      return s.total >= threshold;
    });
    if (selected.length === 0) return { exp: -999, n: 0 };
    const mean = selected.reduce((sum, t) => sum + t.netPnlPct, 0) / selected.length;
    return { exp: round(mean, 4), n: selected.length };
  };

  const isRes = calc(sorted.slice(0, split));
  const oosRes = calc(sorted.slice(split));
  return {
    inSampleExpectancyPct: isRes.n > 0 ? isRes.exp : 0,
    outOfSampleExpectancyPct: oosRes.n > 0 ? oosRes.exp : 0,
    isCount: isRes.n,
    oosCount: oosRes.n
  };
}
