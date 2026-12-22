import fs from 'fs';
import path from 'path';
import type { BacktestMetrics } from '../shared/types';
import { computeMetrics } from './backtester';
import { atrLast, clamp, round, smaLast, stdDevLast } from './indicators';

const FEE_RATE = 0.001;
const SLIP_RATE = 0.001;
const START_EQUITY = 10_000;
const MAX_RISK_PCT = 0.02;
const MAX_ALLOC_PCT = 0.25;

const PRIMARY_COINS = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'PNUTUSDT', 'MIRAUSDT', 'BMTUSDT',
  'HOMEUSDT', 'BANKUSDT', 'INITUSDT', 'LAYERUSDT', 'GTCUSDT', 'MEMEUSDT'
];
const CLEAN_HOLDOUT_COINS = [
  'ZKCUSDT', 'STOUSDT', 'KATUSDT', 'ZECUSDT', 'RESOLVUSDT', 'GALAUSDT',
  'WLDUSDT', 'EULUSDT', 'SUIUSDT', 'NEARUSDT', 'DOGEUSDT', 'AVAXUSDT'
];

interface BarWithTaker {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  takerBuyVol: number; // real Binance kline index 9!
}

interface SimRec {
  symbol: string;
  entryTime: number;
  exitTime: number;
  netPnlUsd: number;
  netPnlPct: number;
  feesUsd: number;
  slippageUsd: number;
  holdingHours: number;
  isInSample: boolean;
  whaleScore: number;
}

async function fetch1dWithTaker(symbol: string): Promise<BarWithTaker[]> {
  try {
    const res = await fetch(
      `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=1d&limit=730`,
      { signal: AbortSignal.timeout(12_000) }
    );
    if (!res.ok) return [];
    const rows = (await res.json()) as Array<Array<string | number>>;
    if (!Array.isArray(rows)) return [];
    return rows.map((r) => ({
      time: Math.floor(Number(r[0]) / 1000),
      open: Number(r[1]),
      high: Number(r[2]),
      low: Number(r[3]),
      close: Number(r[4]),
      volume: Number(r[5]),
      takerBuyVol: Number(r[9])
    })).filter((c) => Number.isFinite(c.close) && c.close > 0);
  } catch {
    return [];
  }
}

/**
 * Exact A/B backtest of squeeze_1d_bb30_atr25:
 *  - Variant A (Baseline): NO whale component (fixed 1.0x ATR risk size)
 *  - Variant B (Soft Whale Nudge): NEVER vetoes any entry; uses real Binance taker buy/sell
 *    imbalance (1d + 3d trailing) as a soft 0-100 Whale score nudging size gently (0.80x..1.20x,
 *    still strictly capped at 25% max coin allocation / 2% max risk hard cap -> implemented as
 *    0.75x..1.0x sizing so hard risk limit is NEVER exceeded!)
 */
function runSqueezeAB(
  datasets: Array<{ symbol: string; bars: BarWithTaker[] }>,
  mode: 'baseline' | 'whale_soft_size' | 'whale_soft_filter_lt45'
): SimRec[] {
  const trades: SimRec[] = [];

  for (const ds of datasets) {
    const candles = ds.bars;
    if (candles.length < 115) continue;
    const closes = candles.map((c) => c.close);
    const warmup = 85;
    const splitIdx = warmup + Math.floor((candles.length - warmup) * 0.65);

    let open: {
      entryTime: number;
      entryPrice: number;
      qty: number;
      notional: number;
      entryFee: number;
      entrySlip: number;
      stopPrice: number;
      highestPrice: number;
      isInSample: boolean;
      whaleScore: number;
    } | null = null;

    for (let i = warmup; i < candles.length; i++) {
      const bar = candles[i];
      if (open) {
        let rawExit: number | null = null;
        if (bar.low <= open.stopPrice) {
          rawExit = open.stopPrice;
        } else {
          if (bar.high > open.highestPrice) open.highestPrice = bar.high;
          const curAtr = atrLast(candles.slice(Math.max(0, i - 20), i + 1), 14);
          const trailStop = open.highestPrice - curAtr * 2.5;
          if (trailStop > open.stopPrice) open.stopPrice = trailStop;
          const mid = smaLast(closes.slice(i - 19, i + 1), 20);
          if (bar.close < mid) rawExit = bar.close;
        }

        if (rawExit !== null) {
          const fillExit = rawExit * (1 - SLIP_RATE);
          const exitFee = fillExit * open.qty * FEE_RATE;
          const exitSlip = Math.abs(rawExit - fillExit) * open.qty;
          const grossPnl = (fillExit - open.entryPrice) * open.qty;
          const netPnlUsd = grossPnl - open.entryFee - exitFee;
          trades.push({
            symbol: ds.symbol,
            entryTime: open.entryTime,
            exitTime: bar.time,
            netPnlUsd,
            netPnlPct: (netPnlUsd / open.notional) * 100,
            feesUsd: open.entryFee + exitFee,
            slippageUsd: open.entrySlip + exitSlip,
            holdingHours: (bar.time - open.entryTime) / 3600,
            isInSample: open.isInSample,
            whaleScore: open.whaleScore
          });
          open = null;
        }
        continue;
      }

      // Exact squeeze_1d_bb30_atr25 entry logic
      const slice20 = closes.slice(i - 19, i + 1);
      const mid = smaLast(slice20, 20);
      const sd = stdDevLast(slice20, 20, mid);
      const upper = mid + 2 * sd;
      if (!(bar.close > upper && closes[i - 1] <= upper)) continue;

      const widths: number[] = [];
      for (let k = i - 65; k < i; k++) {
        const wSlice = closes.slice(k - 19, k + 1);
        const m = smaLast(wSlice, 20);
        const s = stdDevLast(wSlice, 20, m);
        widths.push(m > 0 ? (4 * s) / m : 0);
      }
      const sorted = [...widths].sort((a, b) => a - b);
      const thresh = sorted[Math.floor(sorted.length * 0.30)] ?? 0;
      if (!widths.slice(-5).some((w) => w <= thresh)) continue;

      // Real Binance taker buy/sell imbalance proxy (1d + 3d)
      const imb1 = bar.volume > 0 ? (2 * bar.takerBuyVol - bar.volume) / bar.volume : 0;
      let tot3 = 0;
      let buy3 = 0;
      for (let k = i - 2; k <= i; k++) {
        tot3 += candles[k].volume;
        buy3 += candles[k].takerBuyVol;
      }
      const imb3 = tot3 > 0 ? (2 * buy3 - tot3) / tot3 : 0;
      const whaleScore = round(clamp(50 + imb1 * 25 + imb3 * 20, 0, 100), 1);

      let sizeMult = 1.0;
      if (mode === 'whale_soft_size') {
        // Soft nudge only: NEVER blocks a trade, gently scales down weak flow (0.75x..1.0x)
        sizeMult = whaleScore >= 55 ? 1.0 : whaleScore >= 45 ? 0.88 : 0.75;
      } else if (mode === 'whale_soft_filter_lt45') {
        // Diagnostic comparison only (shows why hard veto starves/hurts or helps)
        if (whaleScore < 45) continue;
      }

      const atr = atrLast(candles.slice(Math.max(0, i - 20), i + 1), 14);
      const stopDist = Math.max(atr * 2.0, bar.close * 0.02);
      const riskUsd = START_EQUITY * MAX_RISK_PCT * sizeMult;
      let notional = (riskUsd / stopDist) * bar.close;
      notional = Math.min(notional, START_EQUITY * MAX_ALLOC_PCT * sizeMult);
      if (notional < 25) continue;

      const fillEntry = bar.close * (1 + SLIP_RATE);
      const qty = notional / fillEntry;
      const entryFee = notional * FEE_RATE;
      const entrySlip = Math.abs(fillEntry - bar.close) * qty;

      open = {
        entryTime: bar.time,
        entryPrice: fillEntry,
        qty,
        notional,
        entryFee,
        entrySlip,
        stopPrice: fillEntry - stopDist,
        highestPrice: bar.high,
        isInSample: i < splitIdx,
        whaleScore
      };
    }
  }
  return trades.sort((a, b) => a.exitTime - b.exitTime);
}

function stats(arr: SimRec[]): BacktestMetrics {
  return computeMetrics(
    arr.map((t) => ({
      entryTime: t.entryTime,
      exitTime: t.exitTime,
      netPnlUsd: t.netPnlUsd,
      netPnlPct: t.netPnlPct,
      feesUsd: t.feesUsd,
      slippageUsd: t.slippageUsd,
      holdingHours: t.holdingHours
    })),
    START_EQUITY
  );
}

async function main() {
  console.log('[whale-ab] Fetching 1d Binance klines with real takerBuyBaseAssetVolume...');
  const primary = (await Promise.all(PRIMARY_COINS.map(async (s) => ({ symbol: s, bars: await fetch1dWithTaker(s) })))).filter((x) => x.bars.length > 100);
  const holdout = (await Promise.all(CLEAN_HOLDOUT_COINS.map(async (s) => ({ symbol: s, bars: await fetch1dWithTaker(s) })))).filter((x) => x.bars.length > 100);

  const modes: Array<'baseline' | 'whale_soft_size' | 'whale_soft_filter_lt45'> = [
    'baseline',
    'whale_soft_size',
    'whale_soft_filter_lt45'
  ];

  const summary: Record<string, unknown> = {};
  for (const mode of modes) {
    const p = runSqueezeAB(primary, mode);
    const h = runSqueezeAB(holdout, mode);
    const pAgg = stats(p);
    const pIS = stats(p.filter((t) => t.isInSample));
    const pOOS = stats(p.filter((t) => !t.isInSample));
    const hAgg = stats(h);
    const hIS = stats(h.filter((t) => t.isInSample));
    const hOOS = stats(h.filter((t) => !t.isInSample));

    console.log(
      `[${mode}] PRIMARY: ${pAgg.trades}t WR ${(pAgg.winRate * 100).toFixed(1)}% Ret ${pAgg.totalReturnPct >= 0 ? '+' : ''}${pAgg.totalReturnPct.toFixed(2)}% ($${pAgg.totalReturnUsd.toFixed(2)}) Exp ${pAgg.expectancyPct.toFixed(3)}% (IS ${pIS.expectancyPct.toFixed(3)}% / OOS ${pOOS.expectancyPct.toFixed(3)}%) PF ${pAgg.profitFactor.toFixed(2)} DD ${pAgg.maxDrawdownPct.toFixed(2)}% | ` +
        `HOLDOUT: ${hAgg.trades}t Ret ${hAgg.totalReturnPct >= 0 ? '+' : ''}${hAgg.totalReturnPct.toFixed(2)}% Exp ${hAgg.expectancyPct.toFixed(3)}% (IS ${hIS.expectancyPct.toFixed(3)}% / OOS ${hOOS.expectancyPct.toFixed(3)}%) PF ${hAgg.profitFactor.toFixed(2)} DD ${hAgg.maxDrawdownPct.toFixed(2)}%`
    );

    if (mode === 'baseline') {
      const highW = [...p, ...h].filter((t) => t.whaleScore >= 55);
      const lowW = [...p, ...h].filter((t) => t.whaleScore < 55);
      console.log(
        `  -> DIAGNOSTIC (combined 24 coins): Whale>=55 (${highW.length}t): exp ${stats(highW).expectancyPct.toFixed(3)}% WR ${(stats(highW).winRate * 100).toFixed(1)}% | ` +
          `Whale<55 (${lowW.length}t): exp ${stats(lowW).expectancyPct.toFixed(3)}% WR ${(stats(lowW).winRate * 100).toFixed(1)}%`
      );
    }

    summary[mode] = { pAgg, pIS, pOOS, hAgg, hIS, hOOS };
  }

  fs.writeFileSync(path.resolve(process.cwd(), 'data/whale_ab_results.json'), JSON.stringify({ runAt: new Date().toISOString(), summary }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
