import fs from 'fs';
import path from 'path';
import readline from 'readline';
import zlib from 'zlib';
import type { BacktestMetrics, Candle } from '../shared/types';
import { computeMetrics } from './backtester';
import {
  ALL_CELL_KEYS,
  classifyStage3Regime,
  makeCellKey,
  REGIME_THRESHOLDS,
  TIER_RISK_RULES,
  type CellKey,
  type CoinTier,
  type Stage3Regime
} from './classification';
import { atrLast, ema, round, smaLast, stdDevLast } from './indicators';
import { DAILY_SQUEEZE_SPECS } from './strategies';

// =====================================================================
// STAGE C — 611-COIN RE-VALIDATION WITH POINT-IN-TIME TIERS + FUNDING
// Research only — NO live changes, NO threshold tuning.
//
// Strategies re-run:
//   Live (2):
//     1. scan_squeeze_vol_1d_125 (NOTE: unfiltered K>=0; 1h Krutons not re-fetched)
//     2. rs_r9_fix6_top2
//   Key near-passers (4):
//     3. mr_r7_relbtc_z25_btc_up
//     4. vwap_r7_reclaim_trail30_btc_up
//     5. rs_r9_fix3_ema50
//     6. rs_r9_fix2_voladj
// =====================================================================

const FEE_RATE = 0.001; // 0.1% per side (LOCKED)
const SLIP_RATE = 0.001; // 10 bps per side (LOCKED)
const START_EQUITY = 10_000;
const BASE_MAX_RISK_PCT = 0.02;
const BASE_MAX_ALLOC_PCT = 0.25;
const MIN_TRADES_CELL = 20; // round-validity rule: >=20 trades per cell
const MIN_COINS_YEAR = 80; // round-validity rule: >=80 coins (2018=17, 2019=63 insufficient_data)
const FRESH_2426_START_SEC = Math.floor(Date.parse('2024-01-01T00:00:00Z') / 1000);
const VALID_YEARS_START_SEC = Math.floor(Date.parse('2020-01-01T00:00:00Z') / 1000);

const STAGE_A_DIR = path.resolve(process.cwd(), 'data/stage_a');
const STAGE_B_DIR = path.resolve(process.cwd(), 'data/stage_b');
const STAGE_C_DIR = path.resolve(process.cwd(), 'data/stage_c');
const OUT_JSON = path.join(STAGE_C_DIR, 'stage_c_611_results.json');

type BarTuple = [number, number, number, number, number, number, number];

interface ManifestPair {
  symbol: string;
  canonicalVenue: 'spot' | 'perp' | null;
  passedFilter: boolean;
  isDelistedOnCanonical: boolean;
  fundingCoverage: string;
}

interface PitMonthEntry {
  ym: string;
  tier: CoinTier;
  warmup: boolean;
}

interface CoinBundle {
  symbol: string;
  venue: 'spot' | 'perp';
  isDelisted: boolean;
  d1: Candle[];
  barIdxByTime: Map<number, number>;
  regimeByIdx: Stage3Regime[];
  tierByYm: Map<string, CoinTier>;
  yearEndTierByYear: Map<number, CoinTier>;
  fundingDaily: Map<string, number>; // date YYYY-MM-DD -> sumRate (8h funding summed per UTC day)
}

interface TradeRec {
  symbol: string;
  venue: 'spot' | 'perp';
  isDelisted: boolean;
  entryTime: number;
  exitTime: number;
  entryYear: number;
  entryYm: string;
  pitTier: CoinTier;
  yearEndTier: CoinTier;
  tierDiffersFromYearEnd: boolean;
  regime: Stage3Regime;
  cell: CellKey;
  notional: number;
  pricePnlUsd: number;
  fundingUsd: number; // positive = cost paid by long perp, negative = credit received
  netPnlUsd: number;
  netPnlPct: number;
  feesUsd: number;
  slippageUsd: number;
  holdingHours: number;
  isInSample: boolean;
}

async function readNdjsonGz<T>(filePath: string, onLine: (obj: T) => void): Promise<number> {
  let count = 0;
  const rs = fs.createReadStream(filePath);
  const gz = zlib.createGunzip();
  const rl = readline.createInterface({ input: rs.pipe(gz), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    onLine(JSON.parse(line) as T);
    count++;
  }
  return count;
}

function tupleToCandle(t: BarTuple): Candle {
  return {
    time: t[0],
    open: t[1],
    high: t[2],
    low: t[3],
    close: t[4],
    volume: t[5],
    quoteVolume: t[6],
    closed: true
  };
}

function isoDate(tSec: number): string {
  return new Date(tSec * 1000).toISOString().slice(0, 10);
}

/**
 * Computes total funding cost (USD) for a LONG position held across daily closes.
 * Spot pairs: always 0.
 * Perp pairs: sums UTC daily funding rates for days with entryDate < day <= exitDate.
 * Positive sumRate = long pays funding (positive costUsd, subtracted from P&L).
 */
function calcLongFundingCostUsd(b: CoinBundle, entryTime: number, exitTime: number, notional: number): number {
  if (b.venue !== 'perp' || b.fundingDaily.size === 0 || exitTime <= entryTime) return 0;
  let sumRate = 0;
  for (let t = entryTime + 86_400; t <= exitTime; t += 86_400) {
    const r = b.fundingDaily.get(isoDate(t));
    if (r !== undefined) sumRate += r;
  }
  return notional * sumRate;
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

function rollingVwap(candles: Candle[], i: number, len: number): number {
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

function relBtcZScore(
  b: CoinBundle,
  i: number,
  cl: number[],
  btcPriceMap: Map<number, number>,
  len: number
): { z: number; ratio: number; mean: number } | null {
  if (b.symbol === 'BTCUSDT' || i < len) return null;
  const ratios: number[] = [];
  for (let k = i - len; k <= i; k++) {
    const bp = btcPriceMap.get(b.d1[k].time);
    if (bp && bp > 0) ratios.push(cl[k] / bp);
  }
  if (ratios.length < len) return null;
  const m = smaLast(ratios, len);
  const sd = stdDevLast(ratios, len, m);
  if (sd <= 0) return null;
  const last = ratios[ratios.length - 1];
  return { z: (last - m) / sd, ratio: last, mean: m };
}

function makeTrade(params: {
  b: CoinBundle;
  entryTime: number;
  exitTime: number;
  entryIdx: number;
  entryPrice: number;
  rawExit: number;
  qty: number;
  notional: number;
  entryFee: number;
  entrySlip: number;
  isInSample: boolean;
}): TradeRec {
  const { b, entryTime, exitTime, entryIdx, entryPrice, rawExit, qty, notional, entryFee, entrySlip, isInSample } = params;
  const fx = rawExit * (1 - SLIP_RATE);
  const exitFee = fx * qty * FEE_RATE;
  const pricePnlUsd = (fx - entryPrice) * qty;
  const fundingUsd = calcLongFundingCostUsd(b, entryTime, exitTime, notional);
  const netPnlUsd = pricePnlUsd - entryFee - exitFee - fundingUsd;
  const entryDate = isoDate(entryTime);
  const entryYm = entryDate.slice(0, 7);
  const entryYear = Number(entryDate.slice(0, 4));
  const pitTier = b.tierByYm.get(entryYm) ?? 'low_cap';
  const yearEndTier = b.yearEndTierByYear.get(entryYear) ?? pitTier;
  const regime = b.regimeByIdx[entryIdx] ?? 'ranging';
  return {
    symbol: b.symbol,
    venue: b.venue,
    isDelisted: b.isDelisted,
    entryTime,
    exitTime,
    entryYear,
    entryYm,
    pitTier,
    yearEndTier,
    tierDiffersFromYearEnd: pitTier !== yearEndTier,
    regime,
    cell: makeCellKey(pitTier, regime),
    notional,
    pricePnlUsd,
    fundingUsd,
    netPnlUsd,
    netPnlPct: notional > 0 ? (netPnlUsd / notional) * 100 : 0,
    feesUsd: entryFee + exitFee,
    slippageUsd: entrySlip + Math.abs(rawExit - fx) * qty,
    holdingHours: (exitTime - entryTime) / 3600,
    isInSample
  };
}

// =====================================================================
// STRATEGY 1: scan_squeeze_vol_1d_125 (Stage 3.5 exact rules, K>=0)
// =====================================================================
function simulateS125(bundles: CoinBundle[]): TradeRec[] {
  const spec = DAILY_SQUEEZE_SPECS.scan_squeeze_vol_1d_125;
  const warmup = 205;
  const trades: TradeRec[] = [];

  for (const b of bundles) {
    const c = b.d1;
    if (c.length < warmup + 25) continue;
    const cl = c.map((x) => x.close);
    const splitIdx = warmup + Math.floor((c.length - warmup) * 0.65);

    let open: {
      entryTime: number;
      entryIdx: number;
      entryPrice: number;
      qty: number;
      notional: number;
      entryFee: number;
      entrySlip: number;
      stopPrice: number;
      high: number;
      isInSample: boolean;
    } | null = null;

    for (let i = warmup; i < c.length; i++) {
      const bar = c[i];
      if (open) {
        let rawExit: number | null = null;
        if (bar.low <= open.stopPrice) rawExit = open.stopPrice;
        else {
          if (bar.high > open.high) open.high = bar.high;
          const a = atrLast(c.slice(Math.max(0, i - 20), i + 1), 14);
          const tr = open.high - a * spec.trailAtrMult;
          if (tr > open.stopPrice) open.stopPrice = tr;
          const bbMid = smaLast(cl.slice(i - 19, i + 1), 20);
          if (bar.close < bbMid) rawExit = bar.close;
          else if ((bar.time - open.entryTime) / 3600 >= 720) rawExit = bar.close;
        }
        if (rawExit !== null) {
          trades.push(
            makeTrade({
              b,
              entryTime: open.entryTime,
              exitTime: bar.time,
              entryIdx: open.entryIdx,
              entryPrice: open.entryPrice,
              rawExit,
              qty: open.qty,
              notional: open.notional,
              entryFee: open.entryFee,
              entrySlip: open.entrySlip,
              isInSample: open.isInSample
            })
          );
          open = null;
        }
        continue;
      }

      const m = smaLast(cl.slice(i - 19, i + 1), 20);
      const sd = stdDevLast(cl.slice(i - 19, i + 1), 20, m);
      const upper = m + 2 * sd;
      if (!(cl[i] > upper && cl[i - 1] <= upper)) continue;
      if (!isBbCompressed(cl, i, spec.bbPct, spec.lookbackBars)) continue;
      const avgVol = smaLast(c.slice(Math.max(0, i - 20), i).map((x) => x.volume), 20);
      const ratio = avgVol > 0 ? bar.volume / avgVol : 1;
      if (ratio < spec.minVolRatio) continue;

      const atr1d = atrLast(c.slice(Math.max(0, i - 20), i + 1), 14);
      const stopDist = Math.max(atr1d * spec.initAtrMult, cl[i] * 0.02);
      if (!Number.isFinite(stopDist) || stopDist <= 0) continue;

      // Point-in-time tier size multiplier (frozen Stage 3 rule)
      const entryYm = isoDate(bar.time).slice(0, 7);
      const pitTier = b.tierByYm.get(entryYm) ?? 'low_cap';
      const mult = TIER_RISK_RULES[pitTier].sizeMultiplier;
      const notional = Math.min(
        ((START_EQUITY * BASE_MAX_RISK_PCT * mult) / stopDist) * bar.close,
        START_EQUITY * BASE_MAX_ALLOC_PCT * mult
      );
      if (notional < 25) continue;
      const fe = bar.close * (1 + SLIP_RATE);
      const qty = notional / fe;
      open = {
        entryTime: bar.time,
        entryIdx: i,
        entryPrice: fe,
        qty,
        notional,
        entryFee: notional * FEE_RATE,
        entrySlip: Math.abs(fe - bar.close) * qty,
        stopPrice: fe - stopDist,
        high: bar.high,
        isInSample: i < splitIdx
      };
    }
  }
  return trades.sort((a, b) => a.exitTime - b.exitTime);
}

// =====================================================================
// STRATEGIES 2, 5, 6: Round 9 RS rotation variants (exact rules)
// =====================================================================
interface RsSpec {
  id: string;
  topN: number;
  lb: number;
  reb: number;
  volAdjusted?: boolean;
  requireAboveEma50?: boolean;
}

function simulateRsRotation(bundles: CoinBundle[], btc1d: Candle[], spec: RsSpec): TradeRec[] {
  const btcCl = btc1d.map((c) => c.close);
  const btc200 = new Map<number, boolean>();
  for (let i = 0; i < btc1d.length; i++) {
    if (i >= 200) btc200.set(btc1d[i].time, btcCl[i] > smaLast(btcCl.slice(i - 199, i + 1), 200));
  }

  const timeSet = new Set<number>();
  const bundleBySym = new Map<string, CoinBundle>();
  const ema50Map = new Map<string, number[]>();
  const atrArrMap = new Map<string, number[]>();

  for (const b of bundles) {
    bundleBySym.set(b.symbol, b);
    const cl = b.d1.map((c) => c.close);
    if (spec.requireAboveEma50) ema50Map.set(b.symbol, ema(cl, 50));
    if (spec.volAdjusted) {
      const atrVals = new Array<number>(b.d1.length).fill(0);
      for (let i = 15; i < b.d1.length; i++) {
        atrVals[i] = atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14);
      }
      atrArrMap.set(b.symbol, atrVals);
    }
    for (const c of b.d1) {
      if (btc200.has(c.time)) timeSet.add(c.time);
    }
  }

  const tl = Array.from(timeSet).sort((a, b) => a - b);
  const warmup = Math.max(spec.lb + 5, 25);
  const splitIdx = warmup + Math.floor((tl.length - warmup) * 0.65);
  const slot = (START_EQUITY * BASE_MAX_ALLOC_PCT) / spec.topN;

  const open = new Map<
    string,
    { entryTime: number; entryIdx: number; entryPrice: number; qty: number; fee: number; slip: number; isIS: boolean; lastClose: number }
  >();
  const trades: TradeRec[] = [];

  const closePos = (sym: string, t: number, rawExit: number) => {
    const cur = open.get(sym);
    const b = bundleBySym.get(sym);
    if (!cur || !b) return;
    trades.push(
      makeTrade({
        b,
        entryTime: cur.entryTime,
        exitTime: t,
        entryIdx: cur.entryIdx,
        entryPrice: cur.entryPrice,
        rawExit,
        qty: cur.qty,
        notional: slot,
        entryFee: cur.fee,
        entrySlip: cur.slip,
        isInSample: cur.isIS
      })
    );
    open.delete(sym);
  };

  for (let i = warmup; i < tl.length; i++) {
    const t = tl[i];
    if ((i - warmup) % spec.reb !== 0) continue;

    // Update last known close for open positions (handles delisted coins gracefully)
    for (const [sym, pos] of open.entries()) {
      const b = bundleBySym.get(sym)!;
      const idx = b.barIdxByTime.get(t);
      if (idx !== undefined) pos.lastClose = b.d1[idx].close;
    }

    const tp = tl[i - spec.lb];
    const targetSyms: string[] = [];

    if (btc200.get(t) === true) {
      const ranked: Array<{ sym: string; score: number }> = [];
      for (const b of bundles) {
        const aIdx = b.barIdxByTime.get(tp);
        const zIdx = b.barIdxByTime.get(t);
        if (aIdx === undefined || zIdx === undefined) continue;
        const aClose = b.d1[aIdx].close;
        const zClose = b.d1[zIdx].close;
        if (aClose <= 0 || zClose <= 0) continue;
        const ret = (zClose - aClose) / aClose;
        if (ret <= 0) continue;
        if (spec.requireAboveEma50) {
          const e50 = ema50Map.get(b.symbol)?.[zIdx] ?? 0;
          if (!(zClose > e50 && e50 > 0)) continue;
        }
        let score = ret;
        if (spec.volAdjusted) {
          const atr = atrArrMap.get(b.symbol)?.[zIdx] ?? 0;
          const atrPct = zClose > 0 && atr > 0 ? atr / zClose : 0;
          if (atrPct <= 0) continue;
          score = ret / atrPct;
        }
        ranked.push({ sym: b.symbol, score });
      }
      ranked.sort((a, b) => b.score - a.score);
      for (const r of ranked.slice(0, spec.topN)) targetSyms.push(r.sym);
    }

    const targetSet = new Set(targetSyms);
    for (const sym of Array.from(open.keys())) {
      if (!targetSet.has(sym)) {
        const b = bundleBySym.get(sym)!;
        const idx = b.barIdxByTime.get(t);
        const rx = idx !== undefined ? b.d1[idx].close : open.get(sym)!.lastClose;
        closePos(sym, t, rx);
      }
    }

    for (const sym of targetSyms) {
      if (open.has(sym)) continue;
      const b = bundleBySym.get(sym)!;
      const idx = b.barIdxByTime.get(t);
      if (idx === undefined) continue;
      const close = b.d1[idx].close;
      if (close <= 0) continue;
      const fe = close * (1 + SLIP_RATE);
      const qty = slot / fe;
      open.set(sym, {
        entryTime: t,
        entryIdx: idx,
        entryPrice: fe,
        qty,
        fee: slot * FEE_RATE,
        slip: Math.abs(fe - close) * qty,
        isIS: i < splitIdx,
        lastClose: close
      });
    }
  }
  return trades.sort((a, b) => a.exitTime - b.exitTime);
}

// =====================================================================
// STRATEGIES 3, 4: Round 7 near-passers (exact rules)
// =====================================================================
function simulateMrRelBtcZ25BtcUp(bundles: CoinBundle[], btc1d: Candle[]): TradeRec[] {
  const btcPriceMap = new Map<number, number>();
  const btcAboveEma50 = new Map<number, boolean>();
  const btcCl = btc1d.map((c) => c.close);
  const btcE50 = ema(btcCl, 50);
  btc1d.forEach((c, i) => {
    btcPriceMap.set(c.time, c.close);
    if (i >= 50) btcAboveEma50.set(c.time, btcCl[i] > btcE50[i]);
  });

  const warmup = 55;
  const trades: TradeRec[] = [];
  for (const b of bundles) {
    const c = b.d1;
    if (c.length < warmup + 25) continue;
    const cl = c.map((x) => x.close);
    const splitIdx = warmup + Math.floor((c.length - warmup) * 0.65);

    let open: {
      entryTime: number;
      entryIdx: number;
      entryPrice: number;
      qty: number;
      notional: number;
      entryFee: number;
      entrySlip: number;
      stopPrice: number;
      isInSample: boolean;
    } | null = null;

    for (let i = warmup; i < c.length; i++) {
      const bar = c[i];
      if (open) {
        let rawExit: number | null = null;
        if (bar.low <= open.stopPrice) rawExit = open.stopPrice;
        else {
          const r = relBtcZScore(b, i, cl, btcPriceMap, 20);
          if (r && r.ratio >= r.mean) rawExit = bar.close;
        }
        if (rawExit !== null) {
          trades.push(
            makeTrade({
              b,
              entryTime: open.entryTime,
              exitTime: bar.time,
              entryIdx: open.entryIdx,
              entryPrice: open.entryPrice,
              rawExit,
              qty: open.qty,
              notional: open.notional,
              entryFee: open.entryFee,
              entrySlip: open.entrySlip,
              isInSample: open.isInSample
            })
          );
          open = null;
        }
        continue;
      }
      if (!btcAboveEma50.get(bar.time)) continue;
      const r = relBtcZScore(b, i, cl, btcPriceMap, 20);
      if (!r || r.z > -2.5) continue;
      const stopDist = Math.max(atrLast(c.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.025);
      if (!Number.isFinite(stopDist) || stopDist <= 0) continue;
      const notional = Math.min(((START_EQUITY * BASE_MAX_RISK_PCT) / stopDist) * bar.close, START_EQUITY * BASE_MAX_ALLOC_PCT);
      if (notional < 25) continue;
      const fe = bar.close * (1 + SLIP_RATE);
      const qty = notional / fe;
      open = {
        entryTime: bar.time,
        entryIdx: i,
        entryPrice: fe,
        qty,
        notional,
        entryFee: notional * FEE_RATE,
        entrySlip: Math.abs(fe - bar.close) * qty,
        stopPrice: fe - stopDist,
        isInSample: i < splitIdx
      };
    }
  }
  return trades.sort((a, b) => a.exitTime - b.exitTime);
}

function simulateVwapReclaimTrail30BtcUp(bundles: CoinBundle[], btc1d: Candle[]): TradeRec[] {
  const btcAboveEma50 = new Map<number, boolean>();
  const btcCl = btc1d.map((c) => c.close);
  const btcE50 = ema(btcCl, 50);
  btc1d.forEach((c, i) => {
    if (i >= 50) btcAboveEma50.set(c.time, btcCl[i] > btcE50[i]);
  });

  const warmup = 60;
  const trades: TradeRec[] = [];
  for (const b of bundles) {
    const c = b.d1;
    if (c.length < warmup + 25) continue;
    const cl = c.map((x) => x.close);
    const e20 = ema(cl, 20);
    const e50 = ema(cl, 50);
    const splitIdx = warmup + Math.floor((c.length - warmup) * 0.65);

    let open: {
      entryTime: number;
      entryIdx: number;
      entryPrice: number;
      qty: number;
      notional: number;
      entryFee: number;
      entrySlip: number;
      stopPrice: number;
      high: number;
      isInSample: boolean;
    } | null = null;

    for (let i = warmup; i < c.length; i++) {
      const bar = c[i];
      if (open) {
        let rawExit: number | null = null;
        if (bar.low <= open.stopPrice) rawExit = open.stopPrice;
        else {
          if (bar.high > open.high) open.high = bar.high;
          const a = atrLast(c.slice(Math.max(0, i - 20), i + 1), 14);
          const tr = open.high - a * 3.0;
          if (tr > open.stopPrice) open.stopPrice = tr;
          if (cl[i] < e20[i]) rawExit = bar.close;
        }
        if (rawExit !== null) {
          trades.push(
            makeTrade({
              b,
              entryTime: open.entryTime,
              exitTime: bar.time,
              entryIdx: open.entryIdx,
              entryPrice: open.entryPrice,
              rawExit,
              qty: open.qty,
              notional: open.notional,
              entryFee: open.entryFee,
              entrySlip: open.entrySlip,
              isInSample: open.isInSample
            })
          );
          open = null;
        }
        continue;
      }
      if (!btcAboveEma50.get(bar.time)) continue;
      const vw = rollingVwap(c, i, 20);
      const vwPrev = rollingVwap(c, i - 1, 20);
      if (!(cl[i] > vw && cl[i - 1] <= vwPrev && cl[i] > e50[i])) continue;
      const av = smaLast(c.slice(i - 20, i).map((x) => x.volume), 20);
      if (av > 0 && bar.volume < av * 1.25) continue;
      const stopDist = Math.max(atrLast(c.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02);
      if (!Number.isFinite(stopDist) || stopDist <= 0) continue;
      const notional = Math.min(((START_EQUITY * BASE_MAX_RISK_PCT) / stopDist) * bar.close, START_EQUITY * BASE_MAX_ALLOC_PCT);
      if (notional < 25) continue;
      const fe = bar.close * (1 + SLIP_RATE);
      const qty = notional / fe;
      open = {
        entryTime: bar.time,
        entryIdx: i,
        entryPrice: fe,
        qty,
        notional,
        entryFee: notional * FEE_RATE,
        entrySlip: Math.abs(fe - bar.close) * qty,
        stopPrice: fe - stopDist,
        high: bar.high,
        isInSample: i < splitIdx
      };
    }
  }
  return trades.sort((a, b) => a.exitTime - b.exitTime);
}

// =====================================================================
// METRICS, HONEST GATE, ROUND-VALIDITY RULE, DIAGNOSTICS
// =====================================================================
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

function calcFolds(trades: TradeRec[]) {
  if (trades.length < 3) return [];
  const sorted = [...trades].sort((a, b) => a.exitTime - b.exitTime);
  const minT = sorted[0].exitTime;
  const maxT = sorted[sorted.length - 1].exitTime;
  const span = Math.max(1, maxT - minT);
  return [0, 1, 2].map((f) => {
    const s = minT + (span * f) / 3;
    const e = minT + (span * (f + 1)) / 3;
    const sl = sorted.filter((t) => (f === 2 ? t.exitTime >= s && t.exitTime <= e : t.exitTime >= s && t.exitTime < e));
    const m = computeMetrics(toSim(sl), START_EQUITY);
    return {
      fold: f + 1,
      trades: m.trades,
      expPct: round(m.expectancyPct, 3),
      pf: round(m.profitFactor, 2),
      positive: m.trades > 0 && m.expectancyPct > 0
    };
  });
}

function concentrationOf(trades: TradeRec[]) {
  const byCoin = new Map<string, { trades: number; netPnlUsd: number }>();
  for (const t of trades) {
    const cur = byCoin.get(t.symbol) ?? { trades: 0, netPnlUsd: 0 };
    cur.trades++;
    cur.netPnlUsd += t.netPnlUsd;
    byCoin.set(t.symbol, cur);
  }
  const ranked = Array.from(byCoin.entries())
    .map(([symbol, v]) => ({ symbol, trades: v.trades, netPnlUsd: round(v.netPnlUsd, 2) }))
    .sort((a, b) => b.netPnlUsd - a.netPnlUsd);
  const totalNet = round(trades.reduce((s, t) => s + t.netPnlUsd, 0), 2);
  const top1 = ranked[0] ?? null;
  const exTop1Net = top1 ? round(totalNet - top1.netPnlUsd, 2) : totalNet;
  return {
    uniqueCoins: ranked.length,
    top1Symbol: top1?.symbol ?? null,
    top1NetUsd: top1?.netPnlUsd ?? 0,
    top1SharePct: top1 && totalNet > 0 ? round((top1.netPnlUsd / totalNet) * 100, 1) : null,
    exTop1NetUsd: exTop1Net,
    top3: ranked.slice(0, 3)
  };
}

function evaluateBucket(trades: TradeRec[], requireFresh2426 = false, activeCoinsInBucket = 611) {
  const agg: BacktestMetrics = computeMetrics(toSim(trades), START_EQUITY);
  const is: BacktestMetrics = computeMetrics(toSim(trades.filter((t) => t.isInSample)), START_EQUITY);
  const oos: BacktestMetrics = computeMetrics(toSim(trades.filter((t) => !t.isInSample)), START_EQUITY);
  const fresh2426 = computeMetrics(toSim(trades.filter((t) => t.entryTime >= FRESH_2426_START_SEC)), START_EQUITY);
  const folds = calcFolds(trades);
  const foldsPassed = folds.filter((f) => f.positive).length;
  const conc = concentrationOf(trades);
  const totalFundingUsd = round(trades.reduce((s, t) => s + t.fundingUsd, 0), 2);
  const perpTrades = trades.filter((t) => t.venue === 'perp').length;
  const spotTrades = trades.filter((t) => t.venue === 'spot').length;
  const delistedTrades = trades.filter((t) => t.isDelisted).length;
  const tierDiffCount = trades.filter((t) => t.tierDiffersFromYearEnd).length;
  const tierDiffPct = trades.length > 0 ? round((tierDiffCount / trades.length) * 100, 1) : 0;

  const baseGate =
    agg.trades >= 5 &&
    agg.expectancyPct > 0 &&
    agg.profitFactor > 1 &&
    is.trades > 0 &&
    is.expectancyPct > 0 &&
    oos.trades > 0 &&
    oos.expectancyPct > 0;
  const freshOk = !requireFresh2426 || (fresh2426.trades > 0 && fresh2426.expectancyPct > 0);
  const validSample = activeCoinsInBucket >= MIN_COINS_YEAR && agg.trades >= MIN_TRADES_CELL;
  const verdict: 'PASS' | 'FAIL' | 'INSUFFICIENT_DATA' = !validSample
    ? 'INSUFFICIENT_DATA'
    : baseGate && freshOk
      ? 'PASS'
      : 'FAIL';

  return {
    trades: agg.trades,
    wins: agg.wins,
    losses: agg.losses,
    winRatePct: round(agg.winRate * 100, 1),
    expPct: round(agg.expectancyPct, 3),
    pf: round(agg.profitFactor, 2),
    maxDdPct: round(agg.maxDrawdownPct, 2),
    totalNetUsd: round(agg.totalReturnUsd, 2),
    totalFundingUsd,
    feesUsd: round(agg.feesPaidUsd, 2),
    slippageUsd: round(agg.slippagePaidUsd, 2),
    isTrades: is.trades,
    isExpPct: round(is.expectancyPct, 3),
    isPf: round(is.profitFactor, 2),
    oosTrades: oos.trades,
    oosExpPct: round(oos.expectancyPct, 3),
    oosPf: round(oos.profitFactor, 2),
    fresh2426Trades: fresh2426.trades,
    fresh2426ExpPct: round(fresh2426.expectancyPct, 3),
    fresh2426Pf: round(fresh2426.profitFactor, 2),
    fresh2426NetUsd: round(fresh2426.totalReturnUsd, 2),
    foldsPassed,
    folds,
    conc,
    spotTrades,
    perpTrades,
    delistedTrades,
    tierDiffCount,
    tierDiffPct,
    baseGatePassed: baseGate,
    fresh2426Passed: fresh2426.trades > 0 && fresh2426.expectancyPct > 0,
    verdict
  };
}

function summarizeByYear(trades: TradeRec[], yearActiveCounts: Record<string, number>) {
  const out: Record<string, any> = {};
  for (let y = 2018; y <= 2026; y++) {
    const yt = trades.filter((t) => t.entryYear === y);
    const activeCoins = yearActiveCounts[String(y)] ?? 0;
    const validYear = activeCoins >= MIN_COINS_YEAR;
    const m = computeMetrics(toSim(yt), START_EQUITY);
    const funding = round(yt.reduce((s, t) => s + t.fundingUsd, 0), 2);
    out[String(y)] = {
      activeCoins,
      validityStatus: validYear ? 'valid' : 'insufficient_data',
      trades: yt.length,
      winRatePct: round(m.winRate * 100, 1),
      expPct: round(m.expectancyPct, 3),
      pf: round(m.profitFactor, 2),
      netUsd: round(m.totalReturnUsd, 2),
      fundingUsd: funding
    };
  }
  return out;
}

function fmtPct(n: number): string {
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;
}

async function main(): Promise<void> {
  fs.mkdirSync(STAGE_C_DIR, { recursive: true });
  const t0 = Date.now();

  const manifest = JSON.parse(fs.readFileSync(path.join(STAGE_A_DIR, 'manifest.json'), 'utf8')) as {
    pairs: ManifestPair[];
  };
  const stageB = JSON.parse(fs.readFileSync(path.join(STAGE_B_DIR, 'classification_report.json'), 'utf8')) as {
    contemporaneousByYear: Record<string, { activeCoins: number }>;
  };
  const yearActiveCounts: Record<string, number> = {};
  for (const [y, v] of Object.entries(stageB.contemporaneousByYear)) yearActiveCounts[y] = v.activeCoins;

  const survivors = manifest.pairs.filter((p) => p.passedFilter && p.canonicalVenue);
  const wantSpot = new Set(survivors.filter((p) => p.canonicalVenue === 'spot').map((p) => p.symbol));
  const wantPerp = new Set(survivors.filter((p) => p.canonicalVenue === 'perp').map((p) => p.symbol));
  const pairMeta = new Map(survivors.map((p) => [p.symbol, p]));

  console.log(`[stage-c] Loading Stage A 611 canonical histories (spot=${wantSpot.size}, perp=${wantPerp.size}), Stage B PIT tiers, and perp funding...`);

  const candleMap = new Map<string, Candle[]>();
  await readNdjsonGz<{ symbol: string; candles: BarTuple[] }>(path.join(STAGE_A_DIR, 'spot_d1.ndjson.gz'), (r) => {
    if (wantSpot.has(r.symbol)) candleMap.set(r.symbol, r.candles.map(tupleToCandle));
  });
  await readNdjsonGz<{ symbol: string; candles: BarTuple[] }>(path.join(STAGE_A_DIR, 'perp_d1.ndjson.gz'), (r) => {
    if (wantPerp.has(r.symbol)) candleMap.set(r.symbol, r.candles.map(tupleToCandle));
  });

  const pitMap = new Map<string, { tierByYm: Map<string, CoinTier>; yearEndTierByYear: Map<number, CoinTier> }>();
  await readNdjsonGz<{ symbol: string; months: PitMonthEntry[] }>(path.join(STAGE_B_DIR, 'pit_tiers_monthly.ndjson.gz'), (r) => {
    const tierByYm = new Map<string, CoinTier>();
    const yearEnd = new Map<number, CoinTier>();
    for (const m of r.months) {
      tierByYm.set(m.ym, m.tier);
      yearEnd.set(Number(m.ym.slice(0, 4)), m.tier);
    }
    pitMap.set(r.symbol, { tierByYm, yearEndTierByYear: yearEnd });
  });

  const fundingMap = new Map<string, Map<string, number>>();
  await readNdjsonGz<{ symbol: string; daily: Record<string, { sumRate: number }> }>(
    path.join(STAGE_A_DIR, 'perp_only_funding_daily.ndjson.gz'),
    (r) => {
      const dm = new Map<string, number>();
      for (const [day, agg] of Object.entries(r.daily)) dm.set(day, agg.sumRate);
      fundingMap.set(r.symbol, dm);
    }
  );

  // Build CoinBundles with causal daily regime labels (unchanged Stage 3 formula)
  const bundles: CoinBundle[] = [];
  for (const p of survivors) {
    const d1 = candleMap.get(p.symbol) ?? [];
    if (d1.length === 0) continue;
    const barIdxByTime = new Map<number, number>();
    const regimeByIdx = new Array<Stage3Regime>(d1.length);
    for (let i = 0; i < d1.length; i++) {
      barIdxByTime.set(d1[i].time, i);
      regimeByIdx[i] =
        i < REGIME_THRESHOLDS.emaPeriod
          ? 'ranging'
          : classifyStage3Regime(d1.slice(Math.max(0, i - 260), i + 1)).regime;
    }
    const pm = pitMap.get(p.symbol);
    bundles.push({
      symbol: p.symbol,
      venue: p.canonicalVenue!,
      isDelisted: p.isDelistedOnCanonical,
      d1,
      barIdxByTime,
      regimeByIdx,
      tierByYm: pm?.tierByYm ?? new Map(),
      yearEndTierByYear: pm?.yearEndTierByYear ?? new Map(),
      fundingDaily: fundingMap.get(p.symbol) ?? new Map()
    });
  }
  const btcBundle = bundles.find((b) => b.symbol === 'BTCUSDT');
  if (!btcBundle) throw new Error('BTCUSDT missing from Stage A dataset');
  console.log(`[stage-c] Ready: ${bundles.length} bundles | ${fundingMap.size} perp funding maps | BTC ${btcBundle.d1.length}d`);

  // Load 94-coin & Round 7 baselines directly from existing JSON files
  const s35 = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'data/stage35_2018_2026_results.json'), 'utf8'));
  const r9 = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'data/round9_rs_rescue_results.json'), 'utf8'));
  const r7 = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'data/round7_results.json'), 'utf8'));
  const s3 = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'data/stage3_cell_results.json'), 'utf8')) as {
    classifiedCoins: Array<{ symbol: string }>;
  };
  const s94Set = new Set(s3.classifiedCoins.map((c) => c.symbol));

  // Execute all 6 strategies on the 611-coin universe
  const runs: Array<{ id: string; group: 'live' | 'near_passer'; label: string; note: string; trades: TradeRec[] }> = [
    {
      id: 'scan_squeeze_vol_1d_125',
      group: 'live',
      label: '1d BB<=35th squeeze + vol>=1.25x, 2.5x ATR trail, PIT tier size mult',
      note: 'UNFILTERED (K>=0): historical 1h Krutons windows were NOT re-fetched for 611 coins to avoid ~8k REST calls. Compare also s94Subset (same 92/94 coins, K>=0) vs Stage 3.5 K-gated.',
      trades: simulateS125(bundles)
    },
    {
      id: 'rs_r9_fix6_top2',
      group: 'live',
      label: 'RS rotation Top-2 (12.5% ea), 14d mom, weekly, BTC>SMA200',
      note: 'Cross-sectional rotation across full 611-coin pool; each trade assigned its PIT tier:regime cell at entry time.',
      trades: simulateRsRotation(bundles, btcBundle.d1, { id: 'rs_r9_fix6_top2', topN: 2, lb: 14, reb: 7 })
    },
    {
      id: 'rs_r9_fix3_ema50',
      group: 'near_passer',
      label: 'RS rotation Top-1 (25%), 14d mom, weekly, BTC>SMA200 + coin>EMA50',
      note: 'Cross-sectional rotation across full 611-coin pool; each trade assigned its PIT tier:regime cell at entry time.',
      trades: simulateRsRotation(bundles, btcBundle.d1, { id: 'rs_r9_fix3_ema50', topN: 1, lb: 14, reb: 7, requireAboveEma50: true })
    },
    {
      id: 'rs_r9_fix2_voladj',
      group: 'near_passer',
      label: 'RS rotation Top-1 (25%), vol-adj 14d mom (ret/ATR%), weekly, BTC>SMA200',
      note: 'Cross-sectional rotation across full 611-coin pool; each trade assigned its PIT tier:regime cell at entry time.',
      trades: simulateRsRotation(bundles, btcBundle.d1, { id: 'rs_r9_fix2_voladj', topN: 1, lb: 14, reb: 7, volAdjusted: true })
    },
    {
      id: 'mr_r7_relbtc_z25_btc_up',
      group: 'near_passer',
      label: '1d rel-BTC 20d z<=-2.5 ONLY when BTC>EMA50, exit at 20d ratio mean',
      note: 'No prior 94-coin 2018-2026 run exists; baseline comparison is Round 7 3x12-coin universes (Primary, Old Holdout, Fresh 2022-24).',
      trades: simulateMrRelBtcZ25BtcUp(bundles, btcBundle.d1)
    },
    {
      id: 'vwap_r7_reclaim_trail30_btc_up',
      group: 'near_passer',
      label: '1d 20d-VWAP reclaim + close>EMA50 + vol>=1.25x + BTC>EMA50, 3.0x ATR trail & EMA20 exit',
      note: 'No prior 94-coin 2018-2026 run exists; baseline comparison is Round 7 3x12-coin universes (Primary, Old Holdout, Fresh 2022-24).',
      trades: simulateVwapReclaimTrail30BtcUp(bundles, btcBundle.d1)
    }
  ];

  const reports: Record<string, any> = {};

  for (const run of runs) {
    const overall = evaluateBucket(run.trades, true, bundles.length);
    const validYears2020Plus = evaluateBucket(
      run.trades.filter((t) => t.entryTime >= VALID_YEARS_START_SEC),
      true,
      bundles.length
    );
    const tradingOnly = evaluateBucket(run.trades.filter((t) => !t.isDelisted), true, bundles.filter((b) => !b.isDelisted).length);
    const delistedOnly = evaluateBucket(run.trades.filter((t) => t.isDelisted), false, bundles.filter((b) => b.isDelisted).length);
    const spotOnly = evaluateBucket(run.trades.filter((t) => t.venue === 'spot'), true, wantSpot.size);
    const perpOnly = evaluateBucket(run.trades.filter((t) => t.venue === 'perp'), true, wantPerp.size);
    const s94Subset = evaluateBucket(run.trades.filter((t) => s94Set.has(t.symbol)), true, 92);

    // Per tier x regime (6 cells)
    const cells: Record<CellKey, any> = {} as Record<CellKey, any>;
    for (const ck of ALL_CELL_KEYS) {
      const ct = run.trades.filter((t) => t.cell === ck);
      cells[ck] = evaluateBucket(ct, true, bundles.length);
    }

    // Per tier (3 tiers)
    const byTier: Record<CoinTier, any> = {} as Record<CoinTier, any>;
    for (const tier of ['major', 'mid', 'low_cap'] as CoinTier[]) {
      const tt = run.trades.filter((t) => t.pitTier === tier);
      byTier[tier] = evaluateBucket(tt, true, bundles.length);
    }

    const byYear = summarizeByYear(run.trades, yearActiveCounts);

    // Attach prior baseline directly from existing JSON files
    let priorBaseline: any = null;
    if (run.id === 'scan_squeeze_vol_1d_125') {
      const cMap: Record<string, any> = {};
      for (const ck of ALL_CELL_KEYS) {
        const c = s35.strategyReports.scan_squeeze_vol_1d_125.cells[ck];
        cMap[ck] = {
          trades: c.agg.trades,
          expPct: c.agg.expectancyPct,
          pf: c.agg.profitFactor,
          totalNetUsd: c.agg.totalReturnUsd,
          isExpPct: c.is.expectancyPct,
          oosExpPct: c.oos.expectancyPct,
          wfPassed: c.foldsPassed,
          passed: c.passed
        };
      }
      priorBaseline = {
        source: 'data/stage35_2018_2026_results.json (94 coins, static tiers, K-gated)',
        cells: cMap
      };
    } else if (run.id.startsWith('rs_r9_')) {
      const entry = (r9.results as any[]).find((x) => x.id === run.id);
      if (entry) {
        const e = entry.expanded94;
        priorBaseline = {
          source: 'data/round9_rs_rescue_results.json (94 coins, static tiers, spot-only)',
          overall: {
            trades: e.agg.trades,
            expPct: e.agg.expectancyPct,
            pf: e.agg.profitFactor,
            maxDdPct: e.agg.maxDrawdownPct,
            totalNetUsd: e.agg.totalReturnUsd,
            exTop1NetUsd: e.concentration.exTop1NetUsd,
            top1Symbol: e.concentration.top1Symbol,
            top1SharePct: e.concentration.top1SharePct,
            isExpPct: e.is.expectancyPct,
            oosExpPct: e.oos.expectancyPct,
            wfPassed: e.wfPassed,
            verdict: e.verdict
          },
          byTier: e.byTier
        };
      }
    } else {
      const rep = (r7.reports as any[]).find((x) => x.id === run.id);
      if (rep) {
        priorBaseline = {
          source: 'data/round7_results.json (3x12 coins — NO prior 94-coin 2018-2026 run)',
          primary: { trades: rep.pAgg.trades, expPct: rep.pAgg.expectancyPct, pf: rep.pAgg.profitFactor, netUsd: rep.pAgg.totalReturnUsd, pass: rep.primaryPass },
          oldHoldout: { trades: rep.oldHAgg.trades, expPct: rep.oldHAgg.expectancyPct, pf: rep.oldHAgg.profitFactor, netUsd: rep.oldHAgg.totalReturnUsd, pass: rep.oldHoldoutPass },
          fresh22_24: { trades: rep.freshHAgg.trades, expPct: rep.freshHAgg.expectancyPct, pf: rep.freshHAgg.profitFactor, netUsd: rep.freshHAgg.totalReturnUsd, pass: rep.freshHoldoutPass },
          wfPassed: rep.foldsPassed,
          verdict: rep.verdict
        };
      }
    }

    reports[run.id] = {
      id: run.id,
      group: run.group,
      label: run.label,
      note: run.note,
      overall,
      validYears2020Plus,
      tradingOnly,
      delistedOnly,
      spotOnly,
      perpOnly,
      s94Subset,
      byTier,
      cells,
      byYear,
      priorBaseline
    };

    console.log(
      `\n=== [${run.id}] (${run.group}) | ALL 611: ${overall.trades}t ${fmtPct(overall.expPct)} PF ${overall.pf} DD ${overall.maxDdPct}% $${overall.totalNetUsd} (exTop1 $${overall.conc.exTop1NetUsd} [${overall.conc.top1Symbol} ${overall.conc.top1SharePct}%]) fund=$${overall.totalFundingUsd} | IS ${fmtPct(overall.isExpPct)} / OOS ${fmtPct(overall.oosExpPct)} / F24-26 ${fmtPct(overall.fresh2426ExpPct)} | WF ${overall.foldsPassed}/3 | tierDiff ${overall.tierDiffPct}% -> ${overall.verdict}`
    );
    console.log(
      `  slices | 2020+: ${validYears2020Plus.trades}t ${fmtPct(validYears2020Plus.expPct)} PF ${validYears2020Plus.pf} | trading: ${tradingOnly.trades}t ${fmtPct(tradingOnly.expPct)} $${tradingOnly.totalNetUsd} | delisted: ${delistedOnly.trades}t ${fmtPct(delistedOnly.expPct)} $${delistedOnly.totalNetUsd} | spot: ${spotOnly.trades}t ${fmtPct(spotOnly.expPct)} | perp: ${perpOnly.trades}t ${fmtPct(perpOnly.expPct)} (fund $${perpOnly.totalFundingUsd})`
    );
    console.log('  byTier:');
    for (const tier of ['major', 'mid', 'low_cap'] as CoinTier[]) {
      const t = byTier[tier];
      console.log(
        `    ${tier.padEnd(8)} | ${String(t.trades).padStart(4)}t | ${fmtPct(t.expPct).padStart(8)} | PF ${t.pf.toFixed(2).padStart(4)} | $${t.totalNetUsd.toFixed(0).padStart(7)} | exTop1 $${t.conc.exTop1NetUsd.toFixed(0).padStart(7)} | IS ${fmtPct(t.isExpPct)} / OOS ${fmtPct(t.oosExpPct)} / F24-26 ${fmtPct(t.fresh2426ExpPct)} | WF ${t.foldsPassed}/3 | tDiff ${t.tierDiffPct}% | ${t.verdict}`
      );
    }
    console.log('  byCell:');
    for (const ck of ALL_CELL_KEYS) {
      const c = cells[ck];
      console.log(
        `    ${ck.padEnd(17)} | ${String(c.trades).padStart(4)}t | ${fmtPct(c.expPct).padStart(8)} | PF ${c.pf.toFixed(2).padStart(4)} | $${c.totalNetUsd.toFixed(0).padStart(7)} | exTop1 $${c.conc.exTop1NetUsd.toFixed(0).padStart(7)} | IS ${fmtPct(c.isExpPct)} / OOS ${fmtPct(c.oosExpPct)} / F24-26 ${fmtPct(c.fresh2426ExpPct)} | WF ${c.foldsPassed}/3 | tDiff ${c.tierDiffPct}% | ${c.verdict}`
      );
    }
  }

  // Verify perp funding was actually read & applied
  const totalTradesAll = runs.reduce((s, r) => s + r.trades.length, 0);
  const totalPerpTradesAll = runs.reduce((s, r) => s + r.trades.filter((t) => t.venue === 'perp').length, 0);
  const totalFundingAbsAll = round(runs.reduce((s, r) => s + r.trades.reduce((a, t) => a + Math.abs(t.fundingUsd), 0), 0), 2);
  const elapsedSec = round((Date.now() - t0) / 1000, 1);

  fs.writeFileSync(
    OUT_JSON,
    JSON.stringify(
      {
        stage: 'Stage C — 611-Coin Re-Validation with Point-in-Time Tiers + Actual Perp Funding',
        runAt: new Date().toISOString(),
        elapsedSeconds: elapsedSec,
        researchOnly: true,
        universeCount: bundles.length,
        spotPairsCount: wantSpot.size,
        perpPairsCount: wantPerp.size,
        delistedPairsCount: bundles.filter((b) => b.isDelisted).length,
        fundingMapsLoaded: fundingMap.size,
        fundingModeling: {
          spot: 'Zero funding cost (spot-primary, 410 pairs).',
          perp: 'Actual UTC daily summed 8h funding rates from data/stage_a/perp_only_funding_daily.ndjson.gz (201/201 complete after Stage B). Long perp pays positive funding, receives negative funding, for days with entryDate < day <= exitDate.',
          totalTradesAcross6Strategies: totalTradesAll,
          totalPerpTradesAcross6Strategies: totalPerpTradesAll,
          totalAbsFundingUsdApplied: totalFundingAbsAll
        },
        costModel: {
          feeRatePerSide: FEE_RATE,
          slippageBpsPerSide: SLIP_RATE * 10_000,
          startEquityUsd: START_EQUITY
        },
        validityRules: {
          honestGate: 'trades >= 5, expPct > 0, PF > 1.0, IS exp > 0, OOS exp > 0, AND fresh 2024-2026 exp > 0 (plus WF diagnostic reported).',
          roundValidity: '80+ coins overall AND 20+ trades per cell; below that verdict is INSUFFICIENT_DATA, not FAIL.',
          insufficientDataYears: [2018, 2019]
        },
        tierStabilityNote:
          'Per Stage B diagnostic, mid<->low_cap churn is 92.3% of monthly transitions due to short ATR(14) volatility spikes. Thresholds were NOT tuned. Each bucket reports tierDiffPct (% of trades whose entry-time PIT tier differs from that coin’s year-end tier).',
        survivorshipNote:
          'Includes 148 delisted BREAK/SETTLING pairs retained by Binance exchangeInfo, reducing survivorship bias vs the 94-coin universe. Pairs completely purged from exchangeInfo are still absent. Inspect tradingOnly vs delistedOnly slices separately.',
        yearActiveCounts,
        pairFundingCheckCount: Array.from(pairMeta.values()).filter((p) => p.canonicalVenue === 'perp' && p.fundingCoverage === 'complete').length,
        reports
      },
      null,
      2
    )
  );
  console.log(`\n[stage-c] Done in ${elapsedSec}s | perpTrades=${totalPerpTradesAll} | absFundingApplied=$${totalFundingAbsAll} | saved to ${OUT_JSON}`);
}

main().catch((err) => {
  console.error('[stage-c] Fatal:', err);
  process.exit(1);
});
