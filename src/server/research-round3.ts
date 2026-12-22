import fs from 'fs';
import path from 'path';
import type { BacktestMetrics, Candle } from '../shared/types';
import { computeMetrics } from './backtester';
import { atrLast, ema, round, smaLast, stdDevLast } from './indicators';

const FEE_RATE = 0.001; // 0.1% per side (LOCKED)
const SLIP_RATE = 0.001; // 10 bps per side (LOCKED)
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

interface FundingPoint { timeSec: number; rate: number; markPrice: number; }
interface CoinBundle {
  symbol: string;
  d1: Candle[];
  h4: Candle[];
  funding: FundingPoint[];
}

interface TradeRec {
  symbol: string;
  entryTime: number;
  exitTime: number;
  netPnlUsd: number;
  netPnlPct: number;
  fundingIncomeUsd?: number;
  pricePnlUsd?: number;
  feesUsd: number;
  slippageUsd: number;
  holdingHours: number;
  isInSample: boolean;
}

interface CoinSummary {
  symbol: string;
  bars: number;
  agg: BacktestMetrics;
  is: BacktestMetrics;
  oos: BacktestMetrics;
  fundingIncomeUsd?: number;
  pricePnlUsd?: number;
}

interface WalkForwardFold {
  fold: number;
  trades: number;
  expectancyPct: number;
  pf: number;
}

interface Round3Report {
  id: string;
  family: string;
  label: string;
  primaryAgg: BacktestMetrics;
  primaryIS: BacktestMetrics;
  primaryOOS: BacktestMetrics;
  primaryFundingUsd?: number;
  primaryPricePnlUsd?: number;
  primaryPass: boolean;
  nonInitTrades: number;
  nonInitExpPct: number;
  nonInitPass: boolean;
  holdoutAgg: BacktestMetrics;
  holdoutIS: BacktestMetrics;
  holdoutOOS: BacktestMetrics;
  holdoutFundingUsd?: number;
  holdoutPricePnlUsd?: number;
  holdoutPass: boolean;
  finalEnabled: boolean;
  isNearPasser: boolean;
  walkForward?: WalkForwardFold[];
  verdict: string;
  primaryPerCoin: CoinSummary[];
  holdoutPerCoin: CoinSummary[];
  note?: string;
}

// ---------- Data Fetching (public no-key Binance REST only) ----------

async function fetchKlines(symbol: string, interval: '4h' | '1d', maxBars: number): Promise<Candle[]> {
  const out: Candle[] = [];
  let endTime: number | undefined;
  let remaining = maxBars;
  let guard = 0;
  while (remaining > 0 && guard < 4) {
    guard++;
    const limit = Math.min(1000, remaining);
    const url =
      `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}` +
      (endTime ? `&endTime=${endTime}` : '');
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(12_000) });
      if (!res.ok) break;
      const rows = (await res.json()) as Array<Array<string | number>>;
      if (!Array.isArray(rows) || rows.length === 0) break;
      out.unshift(
        ...rows.map((r) => ({
          time: Math.floor(Number(r[0]) / 1000),
          open: Number(r[1]),
          high: Number(r[2]),
          low: Number(r[3]),
          close: Number(r[4]),
          volume: Number(r[5]),
          quoteVolume: Number(r[7]),
          closed: true
        }))
      );
      remaining -= rows.length;
      endTime = Number(rows[0][0]) - 1;
      if (rows.length < limit) break;
    } catch {
      break;
    }
  }
  const map = new Map<number, Candle>();
  for (const c of out) if (Number.isFinite(c.time) && c.close > 0) map.set(c.time, c);
  return Array.from(map.values()).sort((a, b) => a.time - b.time);
}

async function fetchFunding(symbol: string): Promise<FundingPoint[]> {
  try {
    const res = await fetch(`https://fapi.binance.com/fapi/v1/fundingRate?symbol=${symbol}&limit=1000`, {
      signal: AbortSignal.timeout(10_000)
    });
    if (!res.ok) return [];
    const rows = (await res.json()) as Array<{ fundingTime: number; fundingRate: string; markPrice?: string }>;
    return Array.isArray(rows)
      ? rows
          .map((r) => ({
            timeSec: Math.floor(Number(r.fundingTime) / 1000),
            rate: Number(r.fundingRate),
            markPrice: Number(r.markPrice ?? 0)
          }))
          .filter((p) => Number.isFinite(p.timeSec) && Number.isFinite(p.rate))
          .sort((a, b) => a.timeSec - b.timeSec)
      : [];
  } catch {
    return [];
  }
}

function getLatestFunding(funding: FundingPoint[], timeSec: number): FundingPoint | null {
  if (funding.length === 0) return null;
  let lo = 0, hi = funding.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (funding[mid].timeSec <= timeSec) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (ans < 0 || timeSec - funding[ans].timeSec > 86_400) return null;
  return funding[ans];
}

function isBbCompressed(closes: number[], i: number, pctThreshold: number, lookbackBars: number): boolean {
  if (i < 85) return false;
  const widths: number[] = [];
  for (let k = i - 65; k < i; k++) {
    const ws = closes.slice(k - 19, k + 1);
    const m = smaLast(ws, 20);
    const s = stdDevLast(ws, 20, m);
    widths.push(m > 0 ? (4 * s) / m : 0);
  }
  const sorted = [...widths].sort((a, b) => a - b);
  const thresh = sorted[Math.floor(sorted.length * pctThreshold)] ?? 0;
  return widths.slice(-lookbackBars).some((w) => w <= thresh);
}

// ---------- Metrics Helpers ----------

function toSim(arr: TradeRec[]) {
  return arr.map((t) => ({
    entryTime: t.entryTime,
    exitTime: t.exitTime,
    netPnlUsd: t.netPnlUsd,
    netPnlPct: t.netPnlPct,
    feesUsd: t.feesUsd,
    slippageUsd: t.slippageUsd,
    holdingHours: t.holdingHours
  }));
}

function strictPass(agg: BacktestMetrics, is: BacktestMetrics, oos: BacktestMetrics): boolean {
  return (
    agg.trades >= 5 && agg.expectancyPct > 0 && agg.profitFactor > 1 &&
    is.trades > 0 && is.expectancyPct > 0 &&
    oos.trades > 0 && oos.expectancyPct > 0
  );
}

function walkForward(trades: TradeRec[], folds = 3): WalkForwardFold[] {
  if (trades.length < 6) return [];
  const sorted = [...trades].sort((a, b) => a.exitTime - b.exitTime);
  const minT = sorted[0].exitTime;
  const maxT = sorted[sorted.length - 1].exitTime;
  const span = Math.max(1, maxT - minT);
  const out: WalkForwardFold[] = [];
  for (let f = 0; f < folds; f++) {
    const s = minT + (span * f) / folds;
    const e = minT + (span * (f + 1)) / folds;
    const slice = sorted.filter((t) => (f === folds - 1 ? t.exitTime >= s && t.exitTime <= e : t.exitTime >= s && t.exitTime < e));
    const m = computeMetrics(toSim(slice), START_EQUITY);
    out.push({ fold: f + 1, trades: m.trades, expectancyPct: m.expectancyPct, pf: m.profitFactor });
  }
  return out;
}

function summarize(bundles: CoinBundle[], trades: TradeRec[]): CoinSummary[] {
  return bundles.map((b) => {
    const ct = trades.filter((t) => t.symbol === b.symbol);
    const hasFund = ct.some((t) => t.fundingIncomeUsd != null);
    return {
      symbol: b.symbol,
      bars: b.d1.length,
      agg: computeMetrics(toSim(ct), START_EQUITY),
      is: computeMetrics(toSim(ct.filter((t) => t.isInSample)), START_EQUITY),
      oos: computeMetrics(toSim(ct.filter((t) => !t.isInSample)), START_EQUITY),
      fundingIncomeUsd: hasFund ? round(ct.reduce((s, t) => s + (t.fundingIncomeUsd ?? 0), 0), 2) : undefined,
      pricePnlUsd: hasFund ? round(ct.reduce((s, t) => s + (t.pricePnlUsd ?? 0), 0), 2) : undefined
    };
  });
}

function evalReport(params: {
  id: string;
  family: string;
  label: string;
  pBundles: CoinBundle[];
  hBundles: CoinBundle[];
  pTrades: TradeRec[];
  hTrades: TradeRec[];
  note?: string;
}): Round3Report {
  const pAgg = computeMetrics(toSim(params.pTrades), START_EQUITY);
  const pIS = computeMetrics(toSim(params.pTrades.filter((t) => t.isInSample)), START_EQUITY);
  const pOOS = computeMetrics(toSim(params.pTrades.filter((t) => !t.isInSample)), START_EQUITY);
  const nonInit = params.pTrades.filter((t) => t.symbol !== 'INITUSDT');
  const niAgg = computeMetrics(toSim(nonInit), START_EQUITY);
  const hAgg = computeMetrics(toSim(params.hTrades), START_EQUITY);
  const hIS = computeMetrics(toSim(params.hTrades.filter((t) => t.isInSample)), START_EQUITY);
  const hOOS = computeMetrics(toSim(params.hTrades.filter((t) => !t.isInSample)), START_EQUITY);

  const primaryPass = strictPass(pAgg, pIS, pOOS);
  const nonInitPass = niAgg.trades >= 5 && niAgg.expectancyPct > 0;
  const holdoutPass = strictPass(hAgg, hIS, hOOS);
  const finalEnabled = primaryPass && nonInitPass && holdoutPass;
  const isNearPasser = (primaryPass || holdoutPass) && !finalEnabled;

  const pHasF = params.pTrades.some((t) => t.fundingIncomeUsd != null);
  const hHasF = params.hTrades.some((t) => t.fundingIncomeUsd != null);

  let verdict: string;
  if (finalEnabled) {
    verdict = `ENABLED: Passed Primary (agg +${pAgg.expectancyPct.toFixed(3)}%, IS +${pIS.expectancyPct.toFixed(3)}%, OOS +${pOOS.expectancyPct.toFixed(3)}%), non-INIT (+${niAgg.expectancyPct.toFixed(3)}%), AND clean 12-coin holdout (agg +${hAgg.expectancyPct.toFixed(3)}%, IS +${hIS.expectancyPct.toFixed(3)}%, OOS +${hOOS.expectancyPct.toFixed(3)}%).`;
  } else if (primaryPass && !nonInitPass) {
    verdict = `REJECTED (INIT-dependent): excluding INITUSDT gave ${niAgg.expectancyPct.toFixed(3)}% over ${niAgg.trades}t.`;
  } else if (primaryPass && !holdoutPass) {
    verdict = `REJECTED (holdout failed): Primary passed (+${pAgg.expectancyPct.toFixed(3)}%), clean holdout failed (agg ${hAgg.expectancyPct.toFixed(3)}%, IS ${hIS.expectancyPct.toFixed(3)}%, OOS ${hOOS.expectancyPct.toFixed(3)}%).`;
  } else if (!primaryPass && holdoutPass) {
    verdict = `NEAR-PASSER (holdout passed, primary failed): Holdout +${hAgg.expectancyPct.toFixed(3)}% (PF ${hAgg.profitFactor.toFixed(2)}), Primary agg ${pAgg.expectancyPct.toFixed(3)}% (IS ${pIS.expectancyPct.toFixed(3)}%, OOS ${pOOS.expectancyPct.toFixed(3)}%).`;
  } else if (pAgg.trades < 5) {
    verdict = `DISABLED: only ${pAgg.trades} primary trades (<5 min).`;
  } else if (pAgg.expectancyPct <= 0 || pAgg.profitFactor <= 1) {
    verdict = `DISABLED: primary negative/flat (exp ${pAgg.expectancyPct.toFixed(3)}%, PF ${pAgg.profitFactor.toFixed(2)}).`;
  } else if (pIS.expectancyPct <= 0) {
    verdict = `DISABLED: primary IS failed (${pIS.expectancyPct.toFixed(3)}% over ${pIS.trades}t).`;
  } else {
    verdict = `DISABLED: primary OOS failed (${pOOS.expectancyPct.toFixed(3)}% over ${pOOS.trades}t).`;
  }

  return {
    id: params.id,
    family: params.family,
    label: params.label,
    primaryAgg: pAgg,
    primaryIS: pIS,
    primaryOOS: pOOS,
    primaryFundingUsd: pHasF ? round(params.pTrades.reduce((s, t) => s + (t.fundingIncomeUsd ?? 0), 0), 2) : undefined,
    primaryPricePnlUsd: pHasF ? round(params.pTrades.reduce((s, t) => s + (t.pricePnlUsd ?? 0), 0), 2) : undefined,
    primaryPass,
    nonInitTrades: niAgg.trades,
    nonInitExpPct: niAgg.expectancyPct,
    nonInitPass,
    holdoutAgg: hAgg,
    holdoutIS: hIS,
    holdoutOOS: hOOS,
    holdoutFundingUsd: hHasF ? round(params.hTrades.reduce((s, t) => s + (t.fundingIncomeUsd ?? 0), 0), 2) : undefined,
    holdoutPricePnlUsd: hHasF ? round(params.hTrades.reduce((s, t) => s + (t.pricePnlUsd ?? 0), 0), 2) : undefined,
    holdoutPass,
    finalEnabled,
    isNearPasser,
    walkForward: finalEnabled || isNearPasser ? walkForward([...params.pTrades, ...params.hTrades], 3) : undefined,
    verdict,
    primaryPerCoin: summarize(params.pBundles, params.pTrades),
    holdoutPerCoin: summarize(params.hBundles, params.hTrades),
    note: params.note
  };
}

// ---------- FAMILY 1: Market-Neutral Funding-Rate Carry ----------

function runFundingCarry(
  bundles: CoinBundle[],
  opts: { enterRate: number; exitRate: number; requireUptrend: boolean }
): TradeRec[] {
  const trades: TradeRec[] = [];
  const legNotional = START_EQUITY * (MAX_ALLOC_PCT / 2); // $1,250 spot + $1,250 short perp = $2,500 gross (<=25% cap)
  const totalCapital = legNotional * 2;

  for (const b of bundles) {
    if (b.funding.length < 30 || b.d1.length < 60) continue;
    const d1Closes = b.d1.map((c) => c.close);
    const d1Ema50 = ema(d1Closes, 50);

    const isDailyUptrend = (tSec: number): boolean => {
      let best = -1;
      for (let i = 0; i < b.d1.length; i++) {
        if (b.d1[i].time <= tSec) best = i;
        else break;
      }
      return best >= 50 && d1Closes[best] > d1Ema50[best];
    };

    const getSpotRefPrice = (tSec: number, fallback: number): number => {
      if (fallback > 0) return fallback;
      let best = -1;
      for (let i = 0; i < b.d1.length; i++) {
        if (b.d1[i].time <= tSec) best = i;
        else break;
      }
      return best >= 0 ? b.d1[best].close : 0;
    };

    const splitIdx = Math.floor(b.funding.length * 0.65);
    let open: {
      entryTime: number;
      spotEntry: number;
      perpEntry: number;
      qty: number;
      fundingIncomeUsd: number;
      entryFeeTotal: number;
      entrySlipTotal: number;
      isInSample: boolean;
    } | null = null;

    for (let i = 0; i < b.funding.length; i++) {
      const fp = b.funding[i];
      const mark = getSpotRefPrice(fp.timeSec, fp.markPrice);
      if (mark <= 0) continue;

      if (open) {
        // Short perp RECEIVES funding when positive, PAYS when negative; long spot receives 0
        open.fundingIncomeUsd += legNotional * fp.rate;

        if (fp.rate < opts.exitRate || i === b.funding.length - 1) {
          // Exit BOTH legs at same mark price with realistic fees + slippage on BOTH legs!
          const spotExit = mark * (1 - SLIP_RATE);
          const perpExit = mark * (1 + SLIP_RATE);
          const spotPnl = (spotExit - open.spotEntry) * open.qty;
          const perpPnl = (open.perpEntry - perpExit) * open.qty;
          const exitFeeTotal = (spotExit * open.qty + perpExit * open.qty) * FEE_RATE;
          const exitSlipTotal = (Math.abs(mark - spotExit) + Math.abs(perpExit - mark)) * open.qty;
          const pricePnlGross = spotPnl + perpPnl; // Pure delta-neutral residual (negative from slippage)
          const pricePnlNet = pricePnlGross - open.entryFeeTotal - exitFeeTotal;
          const netPnlUsd = open.fundingIncomeUsd + pricePnlNet;

          trades.push({
            symbol: b.symbol,
            entryTime: open.entryTime,
            exitTime: fp.timeSec,
            netPnlUsd,
            netPnlPct: (netPnlUsd / totalCapital) * 100,
            fundingIncomeUsd: round(open.fundingIncomeUsd, 4),
            pricePnlUsd: round(pricePnlNet, 4),
            feesUsd: open.entryFeeTotal + exitFeeTotal,
            slippageUsd: open.entrySlipTotal + exitSlipTotal,
            holdingHours: Math.max(8, (fp.timeSec - open.entryTime) / 3600),
            isInSample: open.isInSample
          });
          open = null;
        }
        continue;
      }

      if (fp.rate >= opts.enterRate && (!opts.requireUptrend || isDailyUptrend(fp.timeSec))) {
        const spotEntry = mark * (1 + SLIP_RATE);
        const perpEntry = mark * (1 - SLIP_RATE);
        const qty = legNotional / mark;
        const entryFeeTotal = (spotEntry * qty + perpEntry * qty) * FEE_RATE;
        const entrySlipTotal = (Math.abs(spotEntry - mark) + Math.abs(mark - perpEntry)) * qty;
        open = {
          entryTime: fp.timeSec,
          spotEntry,
          perpEntry,
          qty,
          fundingIncomeUsd: legNotional * fp.rate, // Collect entry funding settlement
          entryFeeTotal,
          entrySlipTotal,
          isInSample: i < splitIdx
        };
      }
    }
  }
  return trades.sort((a, b) => a.exitTime - b.exitTime);
}

// ---------- FAMILY 2: Dip-Buying in a Confirmed Uptrend (1d only) ----------

function runDipBuying(
  bundles: CoinBundle[],
  opts: {
    maType: 'sma50' | 'ema20' | 'sma50_deep';
    stopMode: 'swing' | 'atr';
    targetMode: 'swing' | 'atr';
    atrTargetMult?: number;
  }
): TradeRec[] {
  const trades: TradeRec[] = [];
  const warmup = 205;

  for (const b of bundles) {
    const c = b.d1;
    if (c.length < warmup + 25) continue;
    const closes = c.map((x) => x.close);
    const e20 = ema(closes, 20);
    const splitIdx = warmup + Math.floor((c.length - warmup) * 0.65);

    let open: {
      entryTime: number;
      entryPrice: number;
      qty: number;
      notional: number;
      entryFee: number;
      entrySlip: number;
      stopPrice: number;
      targetPrice: number;
      isInSample: boolean;
    } | null = null;

    for (let i = warmup; i < c.length; i++) {
      const bar = c[i];
      if (open) {
        let rawExit: number | null = null;
        if (bar.low <= open.stopPrice) rawExit = open.stopPrice; // Conservative stop-first
        else if (bar.high >= open.targetPrice) rawExit = open.targetPrice;

        if (rawExit !== null) {
          const fillExit = rawExit * (1 - SLIP_RATE);
          const exitFee = fillExit * open.qty * FEE_RATE;
          const netPnlUsd = (fillExit - open.entryPrice) * open.qty - open.entryFee - exitFee;
          trades.push({
            symbol: b.symbol,
            entryTime: open.entryTime,
            exitTime: bar.time,
            netPnlUsd,
            netPnlPct: (netPnlUsd / open.notional) * 100,
            feesUsd: open.entryFee + exitFee,
            slippageUsd: open.entrySlip + Math.abs(rawExit - fillExit) * open.qty,
            holdingHours: (bar.time - open.entryTime) / 3600,
            isInSample: open.isInSample
          });
          open = null;
        }
        continue;
      }

      // Macro uptrend ALWAYS required: close > 200d MA
      const ma200 = smaLast(closes.slice(i - 199, i + 1), 200);
      if (bar.close <= ma200) continue;

      const ma50 = smaLast(closes.slice(i - 49, i + 1), 50);
      const refMa = opts.maType === 'ema20' ? e20[i] : ma50;
      const prev = c[i - 1];
      const bullishCandle = bar.close > bar.open && bar.close > prev.close;

      let touchedAndBounced = false;
      if (opts.maType === 'sma50') {
        touchedAndBounced = (bar.low <= ma50 * 1.015 || prev.low <= ma50 * 1.015) && bar.close > ma50 && bullishCandle;
      } else if (opts.maType === 'ema20') {
        touchedAndBounced = (bar.low <= e20[i] * 1.01 || prev.low <= e20[i - 1] * 1.01) && bar.close > e20[i] && bullishCandle;
      } else {
        // Deep 3-5%+ dip below 50d MA, bounce confirmed (never catch knife mid-drop!)
        touchedAndBounced =
          (bar.low <= ma50 * 0.97 || prev.low <= ma50 * 0.97) &&
          bar.close > ma50 * 0.985 &&
          bullishCandle;
      }
      if (!touchedAndBounced) continue;

      const atr = atrLast(c.slice(Math.max(0, i - 20), i + 1), 14);
      let stopPrice: number;
      if (opts.stopMode === 'swing') {
        let swLow = Infinity;
        for (let j = i - 10; j <= i; j++) if (c[j].low < swLow) swLow = c[j].low;
        stopPrice = Math.min(swLow * 0.995, bar.close - atr * 0.8);
      } else {
        stopPrice = refMa - atr * 1.5;
      }
      const stopDist = bar.close - stopPrice;
      if (stopDist <= bar.close * 0.015 || stopDist <= 0) continue;

      let targetPrice: number;
      if (opts.targetMode === 'swing') {
        let swHigh = -Infinity;
        for (let j = i - 20; j < i; j++) if (c[j].high > swHigh) swHigh = c[j].high;
        targetPrice = Math.max(swHigh, bar.close + stopDist * 1.5);
      } else {
        targetPrice = bar.close + atr * (opts.atrTargetMult ?? 2.0);
      }
      if (targetPrice <= bar.close * 1.02) continue;

      const notional = Math.min(((START_EQUITY * MAX_RISK_PCT) / stopDist) * bar.close, START_EQUITY * MAX_ALLOC_PCT);
      if (notional < 25) continue;
      const fillEntry = bar.close * (1 + SLIP_RATE);
      const qty = notional / fillEntry;
      open = {
        entryTime: bar.time,
        entryPrice: fillEntry,
        qty,
        notional,
        entryFee: notional * FEE_RATE,
        entrySlip: Math.abs(fillEntry - bar.close) * qty,
        stopPrice,
        targetPrice,
        isInSample: i < splitIdx
      };
    }
  }
  return trades.sort((a, b) => a.exitTime - b.exitTime);
}

// ---------- FAMILY 3: Squeeze Confluence (vs plain squeeze_1d_bb30_atr25) ----------

function runSqueezeConfluence(
  bundles: CoinBundle[],
  opts: {
    require4hSqueeze?: boolean;
    require4hUptrend?: boolean;
    minVolRatio?: number;
    maxFunding?: number | null;
  }
): TradeRec[] {
  const trades: TradeRec[] = [];
  const warmup = 85;

  for (const b of bundles) {
    const c = b.d1;
    if (c.length < warmup + 25) continue;
    const closes = c.map((x) => x.close);
    const splitIdx = warmup + Math.floor((c.length - warmup) * 0.65);

    // Precompute 4h closes & EMAs if needed
    const h4Closes = b.h4.map((x) => x.close);
    const h4E50 = h4Closes.length > 50 ? ema(h4Closes, 50) : [];
    const h4E200 = h4Closes.length > 200 ? ema(h4Closes, 200) : [];

    const findH4Idx = (tSec: number): number => {
      let idx = -1;
      for (let k = 0; k < b.h4.length; k++) {
        if (b.h4[k].time <= tSec) idx = k;
        else break;
      }
      return idx;
    };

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
    } | null = null;

    for (let i = warmup; i < c.length; i++) {
      const bar = c[i];
      if (open) {
        let rawExit: number | null = null;
        if (bar.low <= open.stopPrice) {
          rawExit = open.stopPrice;
        } else {
          if (bar.high > open.highestPrice) open.highestPrice = bar.high;
          const a = atrLast(c.slice(Math.max(0, i - 20), i + 1), 14);
          const trail = open.highestPrice - a * 2.5;
          if (trail > open.stopPrice) open.stopPrice = trail;
          if (bar.close < smaLast(closes.slice(i - 19, i + 1), 20)) rawExit = bar.close;
        }

        if (rawExit !== null) {
          const fillExit = rawExit * (1 - SLIP_RATE);
          const exitFee = fillExit * open.qty * FEE_RATE;
          const netPnlUsd = (fillExit - open.entryPrice) * open.qty - open.entryFee - exitFee;
          trades.push({
            symbol: b.symbol,
            entryTime: open.entryTime,
            exitTime: bar.time,
            netPnlUsd,
            netPnlPct: (netPnlUsd / open.notional) * 100,
            feesUsd: open.entryFee + exitFee,
            slippageUsd: open.entrySlip + Math.abs(rawExit - fillExit) * open.qty,
            holdingHours: (bar.time - open.entryTime) / 3600,
            isInSample: open.isInSample
          });
          open = null;
        }
        continue;
      }

      // Base daily squeeze entry
      const m = smaLast(closes.slice(i - 19, i + 1), 20);
      const sd = stdDevLast(closes.slice(i - 19, i + 1), 20, m);
      if (!(bar.close > m + 2 * sd && closes[i - 1] <= m + 2 * sd)) continue;
      if (!isBbCompressed(closes, i, 0.30, 5)) continue;

      if (opts.require4hSqueeze) {
        const hi = findH4Idx(bar.time + 86_399);
        if (hi < 85 || !isBbCompressed(h4Closes, hi, 0.30, 6)) continue;
      }
      if (opts.require4hUptrend) {
        const hi = findH4Idx(bar.time + 86_399);
        if (hi < 205 || !(h4Closes[hi] > h4E50[hi] && h4E50[hi] > h4E200[hi])) continue;
      }
      if (opts.minVolRatio) {
        const avgV = smaLast(c.slice(i - 20, i).map((x) => x.volume), 20);
        if (avgV > 0 && bar.volume < avgV * opts.minVolRatio) continue;
      }
      if (opts.maxFunding != null) {
        const fp = getLatestFunding(b.funding, bar.time);
        if (fp !== null && fp.rate > opts.maxFunding) continue;
      }

      const atr = atrLast(c.slice(Math.max(0, i - 20), i + 1), 14);
      const stopDist = Math.max(atr * 2.0, bar.close * 0.02);
      const notional = Math.min(((START_EQUITY * MAX_RISK_PCT) / stopDist) * bar.close, START_EQUITY * MAX_ALLOC_PCT);
      if (notional < 25) continue;
      const fillEntry = bar.close * (1 + SLIP_RATE);
      const qty = notional / fillEntry;
      open = {
        entryTime: bar.time,
        entryPrice: fillEntry,
        qty,
        notional,
        entryFee: notional * FEE_RATE,
        entrySlip: Math.abs(fillEntry - bar.close) * qty,
        stopPrice: fillEntry - stopDist,
        highestPrice: bar.high,
        isInSample: i < splitIdx
      };
    }
  }
  return trades.sort((a, b) => a.exitTime - b.exitTime);
}

// ---------- Audit of Round 2 Funding Filter ----------

function auditRound2FundingFilter(bundles: CoinBundle[], label: string): {
  totalEntries: number;
  withFundingData: number;
  gt01Pct: number;
  gt02Pct: number;
  maxFrPct: number;
  minFrPct: number;
} {
  let totalEntries = 0, withFundingData = 0, gt01Pct = 0, gt02Pct = 0;
  let maxFr = -Infinity, minFr = Infinity;
  for (const b of bundles) {
    const closes = b.d1.map((x) => x.close);
    for (let i = 85; i < b.d1.length; i++) {
      const m = smaLast(closes.slice(i - 19, i + 1), 20);
      const sd = stdDevLast(closes.slice(i - 19, i + 1), 20, m);
      if (!(closes[i] > m + 2 * sd && closes[i - 1] <= m + 2 * sd)) continue;
      if (!isBbCompressed(closes, i, 0.30, 5)) continue;
      totalEntries++;
      const fp = getLatestFunding(b.funding, b.d1[i].time);
      if (fp !== null) {
        withFundingData++;
        if (fp.rate > 0.0001) gt01Pct++;
        if (fp.rate > 0.0002) gt02Pct++;
        if (fp.rate > maxFr) maxFr = fp.rate;
        if (fp.rate < minFr) minFr = fp.rate;
      }
    }
  }
  console.log(
    `[AUDIT ${label}] squeeze entries=${totalEntries}, withFundingData=${withFundingData}, skipped@0.01%=${gt01Pct}, skipped@0.02%=${gt02Pct}, maxFR=${Number.isFinite(maxFr) ? (maxFr * 100).toFixed(4) + '%' : 'n/a'}, minFR=${Number.isFinite(minFr) ? (minFr * 100).toFixed(4) + '%' : 'n/a'}`
  );
  return {
    totalEntries,
    withFundingData,
    gt01Pct,
    gt02Pct,
    maxFrPct: Number.isFinite(maxFr) ? round(maxFr * 100, 4) : 0,
    minFrPct: Number.isFinite(minFr) ? round(minFr * 100, 4) : 0
  };
}

// ---------- Main ----------

async function loadBundles(symbols: string[]): Promise<CoinBundle[]> {
  const out: CoinBundle[] = [];
  for (const sym of symbols) {
    const [d1, h4, funding] = await Promise.all([
      fetchKlines(sym, '1d', 730),
      fetchKlines(sym, '4h', 2200),
      fetchFunding(sym)
    ]);
    if (d1.length >= 120) out.push({ symbol: sym, d1, h4, funding });
  }
  return out;
}

function fmtPct(v: number, d = 2): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(d)}%`;
}

function fmtUsd(v: number | undefined): string {
  if (v == null) return '—';
  return `${v >= 0 ? '+' : '-'}$${Math.abs(v).toFixed(2)}`;
}

async function main() {
  console.log('[round3] Fetching 1d (~2y), 4h (~1y), and 8h funding history for Primary 12 & Clean Holdout 12...');
  const [pB, hB] = await Promise.all([loadBundles(PRIMARY_COINS), loadBundles(CLEAN_HOLDOUT_COINS)]);
  console.log(`[round3] Loaded Primary=${pB.length}, Holdout=${hB.length}`);

  // 0. Audit Round 2 funding filters explicitly
  const auditP = auditRound2FundingFilter(pB, 'PRIMARY');
  const auditH = auditRound2FundingFilter(hB, 'HOLDOUT');

  const reports: Round3Report[] = [];
  const push = (r: Round3Report) => {
    reports.push(r);
    const fInfo = r.primaryFundingUsd != null ? ` | Fund ${fmtUsd(r.primaryFundingUsd)} / Price+Fees ${fmtUsd(r.primaryPricePnlUsd)}` : '';
    console.log(
      `[${r.id}] ${r.finalEnabled ? '✅ ENABLED' : r.isNearPasser ? '⚠ NEAR/REJ' : '❌ OFF'} | ` +
      `P: ${r.primaryAgg.trades}t WR ${(r.primaryAgg.winRate * 100).toFixed(1)}% Ret ${fmtPct(r.primaryAgg.totalReturnPct)} Exp ${fmtPct(r.primaryAgg.expectancyPct, 3)} (IS ${fmtPct(r.primaryIS.expectancyPct, 3)} / OOS ${fmtPct(r.primaryOOS.expectancyPct, 3)}) PF ${r.primaryAgg.profitFactor.toFixed(2)} DD ${r.primaryAgg.maxDrawdownPct.toFixed(2)}%${fInfo} | ` +
      `H: ${r.holdoutAgg.trades}t Exp ${fmtPct(r.holdoutAgg.expectancyPct, 3)} (IS ${fmtPct(r.holdoutIS.expectancyPct, 3)} / OOS ${fmtPct(r.holdoutOOS.expectancyPct, 3)}) PF ${r.holdoutAgg.profitFactor.toFixed(2)}`
    );
  };

  // --- FAMILY 1: Market-Neutral Funding-Rate Carry ---
  push(evalReport({
    id: 'carry_fr05_hold02',
    family: '1. Funding-rate carry',
    label: 'Delta-neutral long spot + short perp: enter FR>=+0.05%/8h, exit <+0.02%',
    pBundles: pB, hBundles: hB,
    pTrades: runFundingCarry(pB, { enterRate: 0.0005, exitRate: 0.0002, requireUptrend: false }),
    hTrades: runFundingCarry(hB, { enterRate: 0.0005, exitRate: 0.0002, requireUptrend: false }),
    note: 'Paper backtest only. Both legs pay 0.1% fee + 10 bps slippage on entry & exit.'
  }));
  push(evalReport({
    id: 'carry_fr10_hold02',
    family: '1. Funding-rate carry',
    label: 'Delta-neutral long spot + short perp: enter FR>=+0.10%/8h, exit <+0.02%',
    pBundles: pB, hBundles: hB,
    pTrades: runFundingCarry(pB, { enterRate: 0.001, exitRate: 0.0002, requireUptrend: false }),
    hTrades: runFundingCarry(hB, { enterRate: 0.001, exitRate: 0.0002, requireUptrend: false }),
    note: 'Paper backtest only.'
  }));
  push(evalReport({
    id: 'carry_fr05_uptrend',
    family: '1. Funding-rate carry',
    label: 'Delta-neutral carry: enter FR>=+0.05%/8h AND daily close > EMA50, exit <+0.02%',
    pBundles: pB, hBundles: hB,
    pTrades: runFundingCarry(pB, { enterRate: 0.0005, exitRate: 0.0002, requireUptrend: true }),
    hTrades: runFundingCarry(hB, { enterRate: 0.0005, exitRate: 0.0002, requireUptrend: true }),
    note: 'Paper backtest only.'
  }));
  push(evalReport({
    id: 'carry_fr03_hold01_diag',
    family: '1. Funding-rate carry',
    label: 'Delta-neutral carry (diagnostic): enter FR>=+0.03%/8h, exit <+0.01%',
    pBundles: pB, hBundles: hB,
    pTrades: runFundingCarry(pB, { enterRate: 0.0003, exitRate: 0.0001, requireUptrend: false }),
    hTrades: runFundingCarry(hB, { enterRate: 0.0003, exitRate: 0.0001, requireUptrend: false }),
    note: 'Diagnostic lower threshold to inspect opportunity count across ~333d Binance funding.'
  }));

  // --- FAMILY 2: Dip-Buying in a Confirmed Uptrend (1d only) ---
  push(evalReport({
    id: 'dip_1d_50ma_swing',
    family: '2. Dip-buying (uptrend)',
    label: '1d Pullback to 50d MA (>200d MA) + bounce, swing stop / swing target',
    pBundles: pB, hBundles: hB,
    pTrades: runDipBuying(pB, { maType: 'sma50', stopMode: 'swing', targetMode: 'swing' }),
    hTrades: runDipBuying(hB, { maType: 'sma50', stopMode: 'swing', targetMode: 'swing' })
  }));
  push(evalReport({
    id: 'dip_1d_50ma_atr',
    family: '2. Dip-buying (uptrend)',
    label: '1d Pullback to 50d MA (>200d MA) + bounce, 1.5x ATR stop / 2.0x ATR target',
    pBundles: pB, hBundles: hB,
    pTrades: runDipBuying(pB, { maType: 'sma50', stopMode: 'atr', targetMode: 'atr', atrTargetMult: 2.0 }),
    hTrades: runDipBuying(hB, { maType: 'sma50', stopMode: 'atr', targetMode: 'atr', atrTargetMult: 2.0 })
  }));
  push(evalReport({
    id: 'dip_1d_20ema_swing',
    family: '2. Dip-buying (uptrend)',
    label: '1d Pullback to 20d EMA (>200d MA) + bounce, swing stop / swing target',
    pBundles: pB, hBundles: hB,
    pTrades: runDipBuying(pB, { maType: 'ema20', stopMode: 'swing', targetMode: 'swing' }),
    hTrades: runDipBuying(hB, { maType: 'ema20', stopMode: 'swing', targetMode: 'swing' })
  }));
  push(evalReport({
    id: 'dip_1d_20ema_atr',
    family: '2. Dip-buying (uptrend)',
    label: '1d Pullback to 20d EMA (>200d MA) + bounce, 1.5x ATR stop / 2.0x ATR target',
    pBundles: pB, hBundles: hB,
    pTrades: runDipBuying(pB, { maType: 'ema20', stopMode: 'atr', targetMode: 'atr', atrTargetMult: 2.0 }),
    hTrades: runDipBuying(hB, { maType: 'ema20', stopMode: 'atr', targetMode: 'atr', atrTargetMult: 2.0 })
  }));
  push(evalReport({
    id: 'dip_1d_50ma_deep_swing',
    family: '2. Dip-buying (uptrend)',
    label: '1d Deep dip 3-5%+ below 50d MA (>200d MA) + bounce, swing stop / target',
    pBundles: pB, hBundles: hB,
    pTrades: runDipBuying(pB, { maType: 'sma50_deep', stopMode: 'swing', targetMode: 'swing' }),
    hTrades: runDipBuying(hB, { maType: 'sma50_deep', stopMode: 'swing', targetMode: 'swing' })
  }));
  push(evalReport({
    id: 'dip_1d_50ma_deep_atr',
    family: '2. Dip-buying (uptrend)',
    label: '1d Deep dip 3-5%+ below 50d MA (>200d MA) + bounce, 1.5x ATR stop / 2.5x ATR target',
    pBundles: pB, hBundles: hB,
    pTrades: runDipBuying(pB, { maType: 'sma50_deep', stopMode: 'atr', targetMode: 'atr', atrTargetMult: 2.5 }),
    hTrades: runDipBuying(hB, { maType: 'sma50_deep', stopMode: 'atr', targetMode: 'atr', atrTargetMult: 2.5 })
  }));

  // --- FAMILY 3: Squeeze Confluence (head-to-head vs baseline squeeze_1d_bb30_atr25) ---
  push(evalReport({
    id: 'squeeze_1d_baseline_ref',
    family: '3. Squeeze confluence',
    label: 'BASELINE: plain squeeze_1d_bb30_atr25 (reference)',
    pBundles: pB, hBundles: hB,
    pTrades: runSqueezeConfluence(pB, {}),
    hTrades: runSqueezeConfluence(hB, {})
  }));
  push(evalReport({
    id: 'squeeze_conf_1d_4h_both',
    family: '3. Squeeze confluence',
    label: '(a) Daily squeeze + 4h squeeze firing together (both BB<=30th)',
    pBundles: pB, hBundles: hB,
    pTrades: runSqueezeConfluence(pB, { require4hSqueeze: true }),
    hTrades: runSqueezeConfluence(hB, { require4hSqueeze: true })
  }));
  push(evalReport({
    id: 'squeeze_conf_1d_4h_uptrend',
    family: '3. Squeeze confluence',
    label: '(b) Daily squeeze + 4h uptrend alignment (close > EMA50 > EMA200)',
    pBundles: pB, hBundles: hB,
    pTrades: runSqueezeConfluence(pB, { require4hUptrend: true }),
    hTrades: runSqueezeConfluence(hB, { require4hUptrend: true })
  }));
  push(evalReport({
    id: 'squeeze_conf_1d_vol_fund',
    family: '3. Squeeze confluence',
    label: '(c) Daily squeeze + vol surge>=1.5x + funding filter (<=+0.02%/8h)',
    pBundles: pB, hBundles: hB,
    pTrades: runSqueezeConfluence(pB, { minVolRatio: 1.5, maxFunding: 0.0002 }),
    hTrades: runSqueezeConfluence(hB, { minVolRatio: 1.5, maxFunding: 0.0002 })
  }));
  push(evalReport({
    id: 'squeeze_conf_1d_4h_up_vol',
    family: '3. Squeeze confluence',
    label: '(d) Daily squeeze + 4h uptrend + vol surge>=1.25x',
    pBundles: pB, hBundles: hB,
    pTrades: runSqueezeConfluence(pB, { require4hUptrend: true, minVolRatio: 1.25 }),
    hTrades: runSqueezeConfluence(hB, { require4hUptrend: true, minVolRatio: 1.25 })
  }));

  fs.writeFileSync(
    path.resolve(process.cwd(), 'data/round3_results.json'),
    JSON.stringify({ runAt: new Date().toISOString(), audit: { primary: auditP, holdout: auditH }, reports }, null, 2)
  );

  // Build Round 3 markdown section and append cleanly to BACKTEST.md
  const basePath = path.resolve(process.cwd(), 'BACKTEST.md');
  const existing = fs.existsSync(basePath) ? fs.readFileSync(basePath, 'utf8') : '';
  const marker = '\n## Round 3 —';
  const cleaned = existing.includes(marker) ? existing.slice(0, existing.indexOf(marker)) : existing.trimEnd();

  const md: string[] = [];
  md.push('');
  md.push('');
  md.push(`## Round 3 — Funding Carry, Uptrend Dip-Buying & Squeeze Confluence (${new Date().toISOString()})`);
  md.push('');
  md.push('### Round 2 Funding-Filter Audit (`squeeze_1d_funding_filter_01` / `02`)');
  md.push(`- **Primary squeeze entries audited:** ${auditP.totalEntries} (${auditP.withFundingData} with funding history in window). **Skipped at \`+0.01%\`: \`${auditP.gt01Pct}\` | Skipped at \`+0.02%\`: \`${auditP.gt02Pct}\`** | Funding range: \`${auditP.minFrPct}%\` to \`${auditP.maxFrPct}%\`.`);
  md.push(`- **Holdout squeeze entries audited:** ${auditH.totalEntries} (${auditH.withFundingData} with funding history). **Skipped at \`+0.01%\`: \`${auditH.gt01Pct}\` | Skipped at \`+0.02%\`: \`${auditH.gt02Pct}\`** | Funding range: \`${auditH.minFrPct}%\` to \`${auditH.maxFrPct}%\`.`);
  if (auditP.gt01Pct === 0 && auditH.gt01Pct === 0) {
    md.push('- **Honest verdict:** Because the filter skipped **0 trades**, `squeeze_1d_funding_filter_01` and `squeeze_1d_funding_filter_02` are **NOT distinct variants** — they are identical aliases of plain `squeeze_1d_bb30_atr25`.');
  } else {
    md.push(`- **Honest verdict:** Filter skipped ${auditP.gt01Pct + auditH.gt01Pct} trade(s) total across both sets.`);
  }
  md.push('');
  md.push('### Round 3 — Per-family verdicts');
  for (const fam of ['1. Funding-rate carry', '2. Dip-buying (uptrend)', '3. Squeeze confluence']) {
    const fRows = reports.filter((r) => r.family === fam && r.id !== 'squeeze_1d_baseline_ref');
    const pass = fRows.filter((r) => r.finalEnabled);
    const near = fRows.filter((r) => r.isNearPasser);
    md.push(`- **${fam}**: ${pass.length > 0 ? `**PASSED (${pass.map((x) => `\`${x.id}\``).join(', ')})**` : near.length > 0 ? `No full pass (${near.length} near-passer / rejected)` : 'Still **DISABLED** — 0 variants passed.'}`);
  }
  md.push('');
  md.push('### Round 3 — All variants tested (locked gate: 0.1% fee + 10 bps slip/side, 65/35 IS/OOS, clean 12-coin holdout)');
  md.push('');
  md.push('| Family | Variant | Prim T | Prim WR | Prim Ret | Prim Exp | Prim IS | Prim OOS | Prim PF | Prim DD | Non-INIT | Hold T | Hold Exp | Hold IS | Hold OOS | Hold PF | Verdict |');
  md.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const r of reports) {
    const p = r.primaryAgg;
    const h = r.holdoutAgg;
    md.push(`| ${r.family} | ${r.label} | ${p.trades} | ${(p.winRate * 100).toFixed(1)}% | ${fmtPct(p.totalReturnPct)} | ${fmtPct(p.expectancyPct, 3)} | ${fmtPct(r.primaryIS.expectancyPct, 3)} | ${fmtPct(r.primaryOOS.expectancyPct, 3)} | ${p.profitFactor.toFixed(2)} | ${p.maxDrawdownPct.toFixed(2)}% | ${fmtPct(r.nonInitExpPct, 3)} (${r.nonInitTrades}t) | ${h.trades} | ${fmtPct(h.expectancyPct, 3)} | ${fmtPct(r.holdoutIS.expectancyPct, 3)} | ${fmtPct(r.holdoutOOS.expectancyPct, 3)} | ${h.profitFactor.toFixed(2)} | **${r.id === 'squeeze_1d_baseline_ref' ? 'BASELINE' : r.finalEnabled ? 'ENABLED' : r.isNearPasser ? 'NEAR/REJ' : 'DISABLED'}** |`);
  }
  md.push('');
  md.push('### Family 1 — Funding Income vs Price P&L (incl. both-leg fees/slippage)');
  md.push('');
  md.push('| Variant | Prim Trades | Prim Funding Income | Prim Price + Fees/Slip | Prim Net | Hold Trades | Hold Funding Income | Hold Price + Fees/Slip | Hold Net |');
  md.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const r of reports.filter((x) => x.family === '1. Funding-rate carry')) {
    md.push(`| \`${r.id}\` | ${r.primaryAgg.trades} | ${fmtUsd(r.primaryFundingUsd)} | ${fmtUsd(r.primaryPricePnlUsd)} | ${fmtUsd(r.primaryAgg.totalReturnUsd)} | ${r.holdoutAgg.trades} | ${fmtUsd(r.holdoutFundingUsd)} | ${fmtUsd(r.holdoutPricePnlUsd)} | ${fmtUsd(r.holdoutAgg.totalReturnUsd)} |`);
  }
  md.push('');
  md.push('### Round 3 — Walk-forward validation (3 chronological folds — passers & near-passers)');
  md.push('');
  const wfRows = reports.filter((r) => r.id !== 'squeeze_1d_baseline_ref' && (r.finalEnabled || r.isNearPasser));
  if (wfRows.length === 0) {
    md.push('*No new passers or near-passers in Round 3.*');
  } else {
    md.push('| Variant | Status | Fold 1 (early) | Fold 2 (mid) | Fold 3 (recent) | Verdict |');
    md.push('| --- | --- | --- | --- | --- | --- |');
    for (const r of wfRows) {
      const wf = r.walkForward ?? [];
      const f = (k: number) => (wf[k] ? `${wf[k].trades}t ${fmtPct(wf[k].expectancyPct, 2)} (PF ${wf[k].pf.toFixed(2)})` : '—');
      md.push(`| \`${r.id}\` | ${r.finalEnabled ? 'ENABLED' : 'NEAR/REJ'} | ${f(0)} | ${f(1)} | ${f(2)} | ${r.verdict} |`);
    }
  }
  md.push('');
  md.push('### Round 3 — Per-coin tables (passers & top candidates)');
  md.push('');
  const detailList = wfRows.slice(0, 4);
  for (const r of detailList) {
    md.push(`#### \`${r.id}\` — ${r.label}`);
    md.push(`- **Verdict:** ${r.verdict}`);
    md.push('');
    md.push('| Set | Coin | Bars | Trades | WR | Return % | Exp % | IS Exp % | OOS Exp % | PF | Max DD % |');
    md.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const c of r.primaryPerCoin.filter((x) => x.agg.trades > 0)) {
      md.push(`| Primary | ${c.symbol} | ${c.bars} | ${c.agg.trades} | ${(c.agg.winRate * 100).toFixed(1)}% | ${fmtPct(c.agg.totalReturnPct)} | ${fmtPct(c.agg.expectancyPct, 3)} | ${fmtPct(c.is.expectancyPct, 3)} | ${fmtPct(c.oos.expectancyPct, 3)} | ${c.agg.profitFactor.toFixed(2)} | ${c.agg.maxDrawdownPct.toFixed(2)}% |`);
    }
    for (const c of r.holdoutPerCoin.filter((x) => x.agg.trades > 0)) {
      md.push(`| Holdout | ${c.symbol} | ${c.bars} | ${c.agg.trades} | ${(c.agg.winRate * 100).toFixed(1)}% | ${fmtPct(c.agg.totalReturnPct)} | ${fmtPct(c.agg.expectancyPct, 3)} | ${fmtPct(c.is.expectancyPct, 3)} | ${fmtPct(c.oos.expectancyPct, 3)} | ${c.agg.profitFactor.toFixed(2)} | ${c.agg.maxDrawdownPct.toFixed(2)}% |`);
    }
    md.push('');
  }

  fs.writeFileSync(basePath, `${cleaned}${md.join('\n')}\n`, 'utf8');
  console.log('[round3] Appended Round 3 results to BACKTEST.md');
}

main().catch((e) => {
  console.error('[round3] Fatal:', e);
  process.exit(1);
});
