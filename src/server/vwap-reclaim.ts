import fs from 'fs';
import path from 'path';
import type { BacktestMetrics, Candle, IndicatorSnapshot, KrutonsWeights, StrategyId } from '../shared/types';
import {
  classifyCoinTier,
  classifyStage3Regime,
  computeAtrPct1d,
  makeCellKey,
  type CellKey,
  type CoinTier,
  type Stage3Regime
} from './classification';
import { atrLast, ema, round, smaLast } from './indicators';
import { scoreKrutons } from './krutons';
import type { StrategyCandidate } from './strategies';

export const VWAP_RECLAIM_STRATEGY_ID = 'vwap_r7_reclaim_trail30_btc_up' as const;

export const VWAP_RECLAIM_ALLOWED_CELLS: CellKey[] = [
  'major:ranging',
  'mid:ranging',
  'low_cap:trending'
];

export const VWAP_RECLAIM_SPEC = {
  id: VWAP_RECLAIM_STRATEGY_ID,
  vwapLen: 20,
  emaFastExitLen: 20,
  emaTrendLen: 50,
  volAvgLen: 20,
  minVolRatio: 1.25,
  initAtrMult: 2.0,
  minStopPct: 0.02,
  trailAtrMult: 3.0,
  btcEmaLen: 50,
  globalKrutonsThreshold: 50
} as const;

export function isVwapReclaimStrategy(id: StrategyId): id is typeof VWAP_RECLAIM_STRATEGY_ID {
  return id === VWAP_RECLAIM_STRATEGY_ID;
}

export interface VwapCellGateEntry {
  cell: CellKey;
  tier: CoinTier;
  regime: Stage3Regime;
  allowed: boolean;
  verdict: 'PASS' | 'FAIL' | 'INSUFFICIENT_DATA';
  trades: number;
  expectancyPct: number;
  profitFactor: number;
  isExpPct: number;
  oosExpPct: number;
  fresh2426ExpPct: number;
  wfPassed: number;
}

export interface VwapReclaimConfig {
  id: typeof VWAP_RECLAIM_STRATEGY_ID;
  label: string;
  runAt: number;
  overallPassed: boolean;
  enabledCells: CellKey[];
  blockedCells: CellKey[];
  cellGates: Record<CellKey, VwapCellGateEntry>;
  combinedAgg: BacktestMetrics | null;
  combinedIS: BacktestMetrics | null;
  combinedOOS: BacktestMetrics | null;
  krutonsThreshold: number;
  reason: string;
}

const ALL_CELLS: CellKey[] = [
  'major:trending',
  'major:ranging',
  'mid:trending',
  'mid:ranging',
  'low_cap:trending',
  'low_cap:ranging'
];

function emptyCellGate(cell: CellKey): VwapCellGateEntry {
  const [tier, regime] = cell.split(':') as [CoinTier, Stage3Regime];
  return {
    cell,
    tier,
    regime,
    allowed: false,
    verdict: 'INSUFFICIENT_DATA',
    trades: 0,
    expectancyPct: 0,
    profitFactor: 0,
    isExpPct: 0,
    oosExpPct: 0,
    fresh2426ExpPct: 0,
    wfPassed: 0
  };
}

/**
 * Loads Stage C 611-coin results for vwap_r7_reclaim_trail30_btc_up and restricts
 * live execution strictly to its 3 Stage C passing cells:
 *   major:ranging, mid:ranging, low_cap:trending
 * under the engine's global Krutons threshold 50.
 */
export function loadVwapReclaimConfig(filePath?: string): VwapReclaimConfig {
  const file = filePath ?? path.resolve(process.cwd(), 'data/stage_c/stage_c_611_results.json');
  const cellGates = {} as Record<CellKey, VwapCellGateEntry>;
  for (const ck of ALL_CELLS) cellGates[ck] = emptyCellGate(ck);

  if (!fs.existsSync(file)) {
    return {
      id: VWAP_RECLAIM_STRATEGY_ID,
      label: 'VWAP 20d reclaim (BTC>EMA50, 3.0x ATR trail)',
      runAt: Date.now(),
      overallPassed: false,
      enabledCells: [],
      blockedCells: [...ALL_CELLS],
      cellGates,
      combinedAgg: null,
      combinedIS: null,
      combinedOOS: null,
      krutonsThreshold: VWAP_RECLAIM_SPEC.globalKrutonsThreshold,
      reason: 'Missing data/stage_c/stage_c_611_results.json — VWAP live gate blocked.'
    };
  }

  try {
    const json = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      runAt?: string;
      reports?: Record<
        string,
        {
          label?: string;
          cells?: Partial<
            Record<
              CellKey,
              {
                trades: number;
                wins: number;
                losses: number;
                expPct: number;
                pf: number;
                maxDdPct: number;
                totalNetUsd: number;
                feesUsd: number;
                slippageUsd: number;
                isTrades: number;
                isExpPct: number;
                oosTrades: number;
                oosExpPct: number;
                fresh2426ExpPct: number;
                foldsPassed: number;
                verdict: string;
              }
            >
          >;
        }
      >;
    };
    const rep = json.reports?.[VWAP_RECLAIM_STRATEGY_ID];
    if (!rep?.cells) {
      return {
        id: VWAP_RECLAIM_STRATEGY_ID,
        label: 'VWAP 20d reclaim (BTC>EMA50, 3.0x ATR trail)',
        runAt: Date.now(),
        overallPassed: false,
        enabledCells: [],
        blockedCells: [...ALL_CELLS],
        cellGates,
        combinedAgg: null,
        combinedIS: null,
        combinedOOS: null,
        krutonsThreshold: VWAP_RECLAIM_SPEC.globalKrutonsThreshold,
        reason: `Strategy ${VWAP_RECLAIM_STRATEGY_ID} missing from stage_c_611_results.json — blocked.`
      };
    }

    const enabledCells: CellKey[] = [];
    const blockedCells: CellKey[] = [];
    const allowedSet = new Set<CellKey>(VWAP_RECLAIM_ALLOWED_CELLS);

    for (const ck of ALL_CELLS) {
      const c = rep.cells[ck];
      const verdict =
        c?.verdict === 'PASS' || c?.verdict === 'FAIL' || c?.verdict === 'INSUFFICIENT_DATA'
          ? c.verdict
          : 'INSUFFICIENT_DATA';
      const allowed = allowedSet.has(ck) && verdict === 'PASS';
      const [tier, regime] = ck.split(':') as [CoinTier, Stage3Regime];
      cellGates[ck] = {
        cell: ck,
        tier,
        regime,
        allowed,
        verdict,
        trades: c?.trades ?? 0,
        expectancyPct: c?.expPct ?? 0,
        profitFactor: c?.pf ?? 0,
        isExpPct: c?.isExpPct ?? 0,
        oosExpPct: c?.oosExpPct ?? 0,
        fresh2426ExpPct: c?.fresh2426ExpPct ?? 0,
        wfPassed: c?.foldsPassed ?? 0
      };
      if (allowed) enabledCells.push(ck);
      else blockedCells.push(ck);
    }

    const enabledRaw = enabledCells.map((ck) => rep.cells![ck]!).filter(Boolean);
    const totalTrades = enabledRaw.reduce((s, c) => s + c.trades, 0);
    const totalWins = enabledRaw.reduce((s, c) => s + c.wins, 0);
    const totalLosses = enabledRaw.reduce((s, c) => s + c.losses, 0);
    const totalNetUsd = round(enabledRaw.reduce((s, c) => s + c.totalNetUsd, 0), 2);
    const weightedExp = totalTrades > 0 ? round(enabledRaw.reduce((s, c) => s + c.expPct * c.trades, 0) / totalTrades, 3) : 0;
    const weightedPf = totalTrades > 0 ? round(enabledRaw.reduce((s, c) => s + c.pf * c.trades, 0) / totalTrades, 2) : 0;
    const maxDd = enabledRaw.length > 0 ? round(Math.max(...enabledRaw.map((c) => c.maxDdPct)), 2) : 0;
    const totalFees = round(enabledRaw.reduce((s, c) => s + c.feesUsd, 0), 2);
    const totalSlip = round(enabledRaw.reduce((s, c) => s + c.slippageUsd, 0), 2);

    const isTrades = enabledRaw.reduce((s, c) => s + c.isTrades, 0);
    const isExp = isTrades > 0 ? round(enabledRaw.reduce((s, c) => s + c.isExpPct * c.isTrades, 0) / isTrades, 3) : 0;
    const oosTrades = enabledRaw.reduce((s, c) => s + c.oosTrades, 0);
    const oosExp = oosTrades > 0 ? round(enabledRaw.reduce((s, c) => s + c.oosExpPct * c.oosTrades, 0) / oosTrades, 3) : 0;

    const mkMetrics = (trades: number, wins: number, losses: number, netUsd: number, expPct: number, pf: number, dd: number): BacktestMetrics => ({
      trades,
      wins,
      losses,
      winRate: trades > 0 ? round(wins / trades, 4) : 0,
      totalReturnPct: round((netUsd / 10_000) * 100, 2),
      totalReturnUsd: netUsd,
      expectancyUsd: trades > 0 ? round(netUsd / trades, 2) : 0,
      expectancyPct: expPct,
      profitFactor: pf,
      maxDrawdownPct: dd,
      sharpe: 0,
      avgHoldingHours: 0,
      feesPaidUsd: totalFees,
      slippagePaidUsd: totalSlip
    });

    const parts = enabledCells.map((ck) => {
      const g = cellGates[ck];
      return `${ck} (${g.trades}t, +${g.expectancyPct.toFixed(2)}%, PF ${g.profitFactor.toFixed(2)}, WF ${g.wfPassed}/3)`;
    });

    return {
      id: VWAP_RECLAIM_STRATEGY_ID,
      label: rep.label ?? 'VWAP 20d reclaim (BTC>EMA50, 3.0x ATR trail)',
      runAt: json.runAt ? Date.parse(json.runAt) : Date.now(),
      overallPassed: enabledCells.length > 0,
      enabledCells,
      blockedCells,
      cellGates,
      combinedAgg: totalTrades > 0 ? mkMetrics(totalTrades, totalWins, totalLosses, totalNetUsd, weightedExp, weightedPf, maxDd) : null,
      combinedIS: isTrades > 0 ? mkMetrics(isTrades, 0, 0, 0, isExp, weightedPf, maxDd) : null,
      combinedOOS: oosTrades > 0 ? mkMetrics(oosTrades, 0, 0, 0, oosExp, weightedPf, maxDd) : null,
      krutonsThreshold: VWAP_RECLAIM_SPEC.globalKrutonsThreshold,
      reason: `Stage C 611-coin live cells at K≥${VWAP_RECLAIM_SPEC.globalKrutonsThreshold}: ${parts.join(' | ')} — blocked: ${blockedCells.join(', ')}.`
    };
  } catch (err) {
    return {
      id: VWAP_RECLAIM_STRATEGY_ID,
      label: 'VWAP 20d reclaim (BTC>EMA50, 3.0x ATR trail)',
      runAt: Date.now(),
      overallPassed: false,
      enabledCells: [],
      blockedCells: [...ALL_CELLS],
      cellGates,
      combinedAgg: null,
      combinedIS: null,
      combinedOOS: null,
      krutonsThreshold: VWAP_RECLAIM_SPEC.globalKrutonsThreshold,
      reason: `Failed to parse stage_c_611_results.json: ${(err as Error).message}`
    };
  }
}

export function rollingVwap(candles: Candle[], i: number, len = VWAP_RECLAIM_SPEC.vwapLen): number {
  const start = Math.max(0, i - len + 1);
  let pv = 0;
  let v = 0;
  for (let k = start; k <= i; k++) {
    const tp = (candles[k].high + candles[k].low + candles[k].close) / 3;
    pv += tp * candles[k].volume;
    v += candles[k].volume;
  }
  return v > 0 ? pv / v : candles[i].close;
}

export function evaluateVwapReclaimEntry(params: {
  d1Candles: Candle[];
  btcD1Candles: Candle[];
  livePrice: number;
  quoteVolume24h: number;
  spreadBps: number;
  indFallback: IndicatorSnapshot;
  weights: KrutonsWeights;
  config: VwapReclaimConfig;
  globalKrutonsThreshold?: number;
}): {
  candidate: StrategyCandidate | null;
  tier: CoinTier;
  regime: Stage3Regime;
  cell: CellKey;
  cellAllowed: boolean;
  rejectReason?: string;
} {
  const {
    d1Candles,
    btcD1Candles,
    livePrice,
    quoteVolume24h,
    spreadBps,
    indFallback,
    weights,
    config,
    globalKrutonsThreshold = VWAP_RECLAIM_SPEC.globalKrutonsThreshold
  } = params;

  const minBars = 205;
  if (d1Candles.length < minBars || btcD1Candles.length < 55 || !Number.isFinite(livePrice) || livePrice <= 0) {
    return {
      candidate: null,
      tier: 'low_cap',
      regime: 'ranging',
      cell: 'low_cap:ranging',
      cellAllowed: false,
      rejectReason: 'Insufficient daily history for VWAP reclaim / EMA200 / BTC EMA50'
    };
  }

  // Macro filter: BTCUSDT daily close > EMA50
  const btcCl = btcD1Candles.map((c) => c.close);
  const btcE50 = ema(btcCl, VWAP_RECLAIM_SPEC.btcEmaLen);
  const btcLi = btcCl.length - 1;
  const btcAboveEma50 = btcE50[btcLi] > 0 && btcCl[btcLi] > btcE50[btcLi];
  if (!btcAboveEma50) {
    return {
      candidate: null,
      tier: 'low_cap',
      regime: 'ranging',
      cell: 'low_cap:ranging',
      cellAllowed: false,
      rejectReason: 'BTC daily close <= EMA50'
    };
  }

  // Build synthetic latest candle close at livePrice so tick evaluation mirrors daily close rule
  const i = d1Candles.length - 1;
  const cl = d1Candles.map((c) => c.close);
  cl[i] = livePrice;
  const vw = rollingVwap(d1Candles, i, VWAP_RECLAIM_SPEC.vwapLen);
  const vwPrev = rollingVwap(d1Candles, i - 1, VWAP_RECLAIM_SPEC.vwapLen);
  const e50 = ema(cl, VWAP_RECLAIM_SPEC.emaTrendLen);

  // Trigger: 20d VWAP reclaim + close > EMA50 + rel vol >= 1.25x 20d avg
  if (!(livePrice > vw && cl[i - 1] <= vwPrev && livePrice > e50[i])) {
    return { candidate: null, tier: 'low_cap', regime: 'ranging', cell: 'low_cap:ranging', cellAllowed: false };
  }
  const avgVol = smaLast(d1Candles.slice(i - VWAP_RECLAIM_SPEC.volAvgLen, i).map((c) => c.volume), VWAP_RECLAIM_SPEC.volAvgLen);
  const volRatio = avgVol > 0 ? d1Candles[i].volume / avgVol : 0;
  if (avgVol > 0 && volRatio < VWAP_RECLAIM_SPEC.minVolRatio) {
    return { candidate: null, tier: 'low_cap', regime: 'ranging', cell: 'low_cap:ranging', cellAllowed: false };
  }

  // Cell classification (frozen Stage 3 rules)
  const atrPct1d = computeAtrPct1d(d1Candles, 14);
  const tier = classifyCoinTier({ quoteVolume24h, spreadBps, atrPct1d });
  const regReading = classifyStage3Regime(d1Candles);
  const cell = makeCellKey(tier, regReading.regime);
  const gate = config.cellGates[cell];
  const cellAllowed = Boolean(gate?.allowed);

  const atr1d = atrLast(d1Candles.slice(Math.max(0, i - 20), i + 1), 14);
  const stopDist = Math.max(atr1d * VWAP_RECLAIM_SPEC.initAtrMult, livePrice * VWAP_RECLAIM_SPEC.minStopPct);
  if (!Number.isFinite(stopDist) || stopDist <= 0) {
    return { candidate: null, tier, regime: regReading.regime, cell, cellAllowed };
  }

  const ind: IndicatorSnapshot = {
    ...indFallback,
    price: livePrice,
    volumeSurge: Math.max(indFallback.volumeSurge, round(volRatio, 2)),
    vwap: vw
  };
  const krutons = scoreKrutons(ind, weights, 'momentum_breakout');
  const stopPrice = Math.max(livePrice * 0.01, livePrice - stopDist);
  const targetPrice = livePrice + stopDist * 3.0; // display reference (actual exit is 3.0x ATR trail or <EMA20)

  let rejectReason: string | undefined;
  if (!cellAllowed) {
    rejectReason = `Stage D VWAP cell gate: ${cell} blocked (${gate?.verdict ?? 'MISSING'}) — allowed: ${config.enabledCells.join(', ')}.`;
  } else if (krutons.total < globalKrutonsThreshold) {
    rejectReason = `Krutons ${krutons.total} below global threshold ${globalKrutonsThreshold}`;
  }

  const candidate: StrategyCandidate = {
    strategy: VWAP_RECLAIM_STRATEGY_ID,
    side: 'long',
    price: livePrice,
    stopPrice,
    targetPrice,
    regime: regReading.regime === 'trending' ? 'trending_up' : 'ranging',
    krutons,
    indicators: ind,
    reasoning: `VWAP 20d reclaim (${cell}, vol ${volRatio.toFixed(2)}x, close > EMA50, BTC > EMA50). Init stop 2.0x ATR, 3.0x ATR trail, exit < d1 EMA20. Global K≥${globalKrutonsThreshold}.`
  };

  return {
    candidate,
    tier,
    regime: regReading.regime,
    cell,
    cellAllowed,
    rejectReason
  };
}

export function checkVwapReclaimExit(params: {
  livePrice: number;
  stopPrice: number;
  highestPrice: number;
  d1Candles: Candle[];
}): { shouldExit: boolean; reason?: 'stop_loss' | 'trailing_stop'; nextStopPrice: number } {
  const { livePrice, stopPrice, highestPrice, d1Candles } = params;
  let nextStopPrice = stopPrice;

  if (livePrice <= stopPrice) {
    return { shouldExit: true, reason: 'stop_loss', nextStopPrice };
  }
  if (d1Candles.length >= 25) {
    const a = atrLast(d1Candles.slice(-21), 14);
    if (Number.isFinite(a) && a > 0) {
      const cand = highestPrice - a * VWAP_RECLAIM_SPEC.trailAtrMult;
      if (cand > nextStopPrice) nextStopPrice = cand;
    }
    const cl = d1Candles.map((c) => c.close);
    const e20 = ema(cl, VWAP_RECLAIM_SPEC.emaFastExitLen);
    const li = cl.length - 1;
    if (e20[li] > 0 && livePrice < e20[li]) {
      return { shouldExit: true, reason: 'trailing_stop', nextStopPrice };
    }
  }
  return { shouldExit: false, nextStopPrice };
}
