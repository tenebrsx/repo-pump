import fs from 'fs';
import path from 'path';
import type { BacktestMetrics, Candle } from '../shared/types';
import { DEFAULT_KRUTONS_WEIGHTS } from '../shared/types';
import { computeMetrics } from './backtester';
import {
  BINANCE_MAX_SPREAD_BPS,
  BINANCE_MIN_QUOTE_VOL_24H,
  BINANCE_UNIVERSE_MAX_PAIRS,
  isValidSpotPair
} from './feeds';
import { atrLast, computeIndicators, ema, round, smaLast, stdDevLast } from './indicators';
import { scoreKrutons } from './krutons';

const FEE_RATE = 0.001; // 0.1% per side (LOCKED)
const SLIP_RATE = 0.001; // 10 bps per side (LOCKED)
const START_EQUITY = 10_000;
const MAX_RISK_PCT = 0.02;
const MAX_ALLOC_PCT = 0.25;
const WARMUP = 205;

const PRIMARY_12 = new Set([
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'PNUTUSDT', 'MIRAUSDT', 'BMTUSDT',
  'HOMEUSDT', 'BANKUSDT', 'INITUSDT', 'LAYERUSDT', 'GTCUSDT', 'MEMEUSDT'
]);
const OLD_HOLDOUT_12 = new Set([
  'ZKCUSDT', 'STOUSDT', 'KATUSDT', 'ZECUSDT', 'RESOLVUSDT', 'GALAUSDT',
  'WLDUSDT', 'EULUSDT', 'SUIUSDT', 'NEARUSDT', 'DOGEUSDT', 'AVAXUSDT'
]);
const FRESH_R5_12 = new Set([
  'ADAUSDT', 'LINKUSDT', 'ATOMUSDT', 'DOTUSDT', 'LTCUSDT', 'BCHUSDT',
  'XRPUSDT', 'UNIUSDT', 'AAVEUSDT', 'OPUSDT', 'FETUSDT', 'INJUSDT'
]);

interface UniversePair {
  symbol: string;
  quoteVolume24h: number;
  spreadBps: number;
  group: 'primary_12' | 'old_holdout_12' | 'fresh_r5_12' | 'new_expanded';
}

interface CoinBundle {
  meta: UniversePair;
  d1: Candle[];
}

interface TradeRec {
  symbol: string;
  group: UniversePair['group'];
  entryTime: number;
  exitTime: number;
  netPnlUsd: number;
  netPnlPct: number;
  feesUsd: number;
  slippageUsd: number;
  holdingHours: number;
  isInSample: boolean;
  krutons1h: number | null;
}

interface FoldStat {
  fold: number;
  trades: number;
  expPct: number;
  pf: number;
  positive: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchUniverse(): Promise<{
  totalRaw: number;
  totalValidSpot: number;
  totalQualifying: number;
  pairs: UniversePair[];
}> {
  const res = await fetch('https://api.binance.com/api/v3/ticker/24hr', {
    signal: AbortSignal.timeout(15_000)
  });
  if (!res.ok) throw new Error(`Binance ticker/24hr HTTP ${res.status}`);
  const data = (await res.json()) as Array<{
    symbol: string;
    lastPrice: string;
    quoteVolume: string;
    bidPrice: string;
    askPrice: string;
  }>;
  let totalValidSpot = 0;
  const qualifying: UniversePair[] = [];
  for (const t of data) {
    if (!isValidSpotPair(t.symbol)) continue;
    const price = Number(t.lastPrice);
    const qv = Number(t.quoteVolume);
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(qv)) continue;
    totalValidSpot++;
    const bid = Number(t.bidPrice);
    const ask = Number(t.askPrice);
    const sp =
      Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask >= bid
        ? ((ask - bid) / ((ask + bid) / 2)) * 10_000
        : Infinity;
    if (qv >= BINANCE_MIN_QUOTE_VOL_24H && sp <= BINANCE_MAX_SPREAD_BPS) {
      const group: UniversePair['group'] = PRIMARY_12.has(t.symbol)
        ? 'primary_12'
        : OLD_HOLDOUT_12.has(t.symbol)
          ? 'old_holdout_12'
          : FRESH_R5_12.has(t.symbol)
            ? 'fresh_r5_12'
            : 'new_expanded';
      qualifying.push({
        symbol: t.symbol,
        quoteVolume24h: round(qv, 2),
        spreadBps: round(sp, 2),
        group
      });
    }
  }
  qualifying.sort((a, b) => b.quoteVolume24h - a.quoteVolume24h);
  return {
    totalRaw: data.length,
    totalValidSpot,
    totalQualifying: qualifying.length,
    pairs: qualifying.slice(0, BINANCE_UNIVERSE_MAX_PAIRS)
  };
}

async function fetchKlines(
  symbol: string,
  interval: '1h' | '1d',
  maxBars: number,
  endTimeMs?: number
): Promise<Candle[]> {
  const out: Candle[] = [];
  let endTime = endTimeMs;
  let rem = maxBars;
  let g = 0;
  while (rem > 0 && g < 3) {
    g++;
    const lim = Math.min(1000, rem);
    const url = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${lim}${
      endTime ? `&endTime=${endTime}` : ''
    }`;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(12_000) });
      if (r.status === 429) {
        await sleep(2500);
        continue;
      }
      if (!r.ok) break;
      const rows = (await r.json()) as Array<Array<string | number>>;
      if (!Array.isArray(rows) || rows.length === 0) break;
      out.unshift(
        ...rows.map((x) => ({
          time: Math.floor(Number(x[0]) / 1000),
          open: Number(x[1]),
          high: Number(x[2]),
          low: Number(x[3]),
          close: Number(x[4]),
          volume: Number(x[5]),
          quoteVolume: Number(x[7]),
          closed: true
        }))
      );
      rem -= rows.length;
      endTime = Number(rows[0][0]) - 1;
      if (rows.length < lim) break;
    } catch {
      break;
    }
  }
  const m = new Map<number, Candle>();
  for (const c of out) if (Number.isFinite(c.time) && c.close > 0) m.set(c.time, c);
  return Array.from(m.values()).sort((a, b) => a.time - b.time);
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

function simulateDonchian(bundles: CoinBundle[]): TradeRec[] {
  const trades: TradeRec[] = [];
  for (const b of bundles) {
    const c = b.d1;
    if (c.length < WARMUP + 25) continue;
    const cl = c.map((x) => x.close);
    const e200 = ema(cl, 200);
    const splitIdx = WARMUP + Math.floor((c.length - WARMUP) * 0.65);

    let open: {
      entryTime: number;
      entryPrice: number;
      qty: number;
      notional: number;
      entryFee: number;
      entrySlip: number;
      stopPrice: number;
      high: number;
      isInSample: boolean;
    } | null = null;

    for (let i = WARMUP; i < c.length; i++) {
      const bar = c[i];
      if (open) {
        let rawExit: number | null = null;
        if (bar.low <= open.stopPrice) rawExit = open.stopPrice;
        else {
          if (bar.high > open.high) open.high = bar.high;
          const a = atrLast(c.slice(Math.max(0, i - 20), i + 1), 14);
          const tr = open.high - a * 2.5;
          if (tr > open.stopPrice) open.stopPrice = tr;
          let ll = Infinity;
          for (let j = i - 10; j < i; j++) ll = Math.min(ll, c[j].low);
          if (bar.close < ll) rawExit = bar.close;
        }
        if (rawExit !== null) {
          const fx = rawExit * (1 - SLIP_RATE);
          const ef = fx * open.qty * FEE_RATE;
          const net = (fx - open.entryPrice) * open.qty - open.entryFee - ef;
          trades.push({
            symbol: b.meta.symbol,
            group: b.meta.group,
            entryTime: open.entryTime,
            exitTime: bar.time,
            netPnlUsd: net,
            netPnlPct: (net / open.notional) * 100,
            feesUsd: open.entryFee + ef,
            slippageUsd: open.entrySlip + Math.abs(rawExit - fx) * open.qty,
            holdingHours: (bar.time - open.entryTime) / 3600,
            isInSample: open.isInSample,
            krutons1h: null
          });
          open = null;
        }
        continue;
      }

      if (cl[i] <= e200[i] || !isBbCompressed(cl, i, 0.30, 5)) continue;
      let hh = -Infinity;
      for (let j = i - 20; j < i; j++) hh = Math.max(hh, c[j].high);
      if (cl[i] <= hh) continue;

      const stopDist = Math.max(atrLast(c.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02);
      if (!Number.isFinite(stopDist) || stopDist <= 0) continue;
      const notional = Math.min(((START_EQUITY * MAX_RISK_PCT) / stopDist) * bar.close, START_EQUITY * MAX_ALLOC_PCT);
      if (notional < 25) continue;
      const fe = bar.close * (1 + SLIP_RATE);
      const qty = notional / fe;
      open = {
        entryTime: bar.time,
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

function calcFolds(trades: TradeRec[]): FoldStat[] {
  if (trades.length < 3) return [];
  const sorted = [...trades].sort((a, b) => a.exitTime - b.exitTime);
  const minT = sorted[0].exitTime;
  const maxT = sorted[sorted.length - 1].exitTime;
  const span = Math.max(1, maxT - minT);
  const out: FoldStat[] = [];
  for (let f = 0; f < 3; f++) {
    const s = minT + (span * f) / 3;
    const e = minT + (span * (f + 1)) / 3;
    const sl = sorted.filter((t) => (f === 2 ? t.exitTime >= s && t.exitTime <= e : t.exitTime >= s && t.exitTime < e));
    const m = computeMetrics(toSim(sl), START_EQUITY);
    out.push({ fold: f + 1, trades: m.trades, expPct: m.expectancyPct, pf: m.profitFactor, positive: m.trades > 0 && m.expectancyPct > 0 });
  }
  return out;
}

function summarizeSubset(name: string, trades: TradeRec[]) {
  const agg = computeMetrics(toSim(trades), START_EQUITY);
  const is = computeMetrics(toSim(trades.filter((t) => t.isInSample)), START_EQUITY);
  const oos = computeMetrics(toSim(trades.filter((t) => !t.isInSample)), START_EQUITY);
  const nonInit = computeMetrics(toSim(trades.filter((t) => t.symbol !== 'INITUSDT')), START_EQUITY);
  const folds = calcFolds(trades);
  const foldsPassed = folds.filter((f) => f.positive).length;
  const passesGate =
    agg.trades >= 5 &&
    agg.expectancyPct > 0 &&
    agg.profitFactor > 1 &&
    is.trades > 0 &&
    is.expectancyPct > 0 &&
    oos.trades > 0 &&
    oos.expectancyPct > 0;
  return { name, agg, is, oos, nonInit, folds, foldsPassed, passesGate };
}

function fmtPct(n: number, d = 2): string {
  return `${n >= 0 ? '+' : ''}${n.toFixed(d)}%`;
}

async function main(): Promise<void> {
  console.log('[don-stage2] Fetching live qualifying Binance USDT universe...');
  const univ = await fetchUniverse();
  console.log(
    `[don-stage2] Raw=${univ.totalRaw}, ValidCryptoSpot=${univ.totalValidSpot}, Qualifying(qv>=$${BINANCE_MIN_QUOTE_VOL_24H / 1e6}M, sp<=${BINANCE_MAX_SPREAD_BPS}bps)=${univ.totalQualifying}, Selected=${univ.pairs.length}`
  );
  console.log(
    `[don-stage2] Groups in selected ${univ.pairs.length}: primary_12=${univ.pairs.filter((p) => p.group === 'primary_12').length}, old_holdout_12=${univ.pairs.filter((p) => p.group === 'old_holdout_12').length}, fresh_r5_12=${univ.pairs.filter((p) => p.group === 'fresh_r5_12').length}, new_expanded=${univ.pairs.filter((p) => p.group === 'new_expanded').length}`
  );

  // Fetch 730d daily bars (throttled batches of 8)
  const bundles: CoinBundle[] = [];
  const skippedShortHistory: Array<{ symbol: string; bars: number }> = [];
  for (let i = 0; i < univ.pairs.length; i += 8) {
    const batch = univ.pairs.slice(i, i + 8);
    await Promise.all(
      batch.map(async (meta) => {
        const d1 = await fetchKlines(meta.symbol, '1d', 730);
        if (d1.length >= WARMUP + 25) {
          bundles.push({ meta, d1 });
        } else {
          skippedShortHistory.push({ symbol: meta.symbol, bars: d1.length });
        }
      })
    );
    if (i + 8 < univ.pairs.length) await sleep(150);
  }
  bundles.sort((a, b) => b.meta.quoteVolume24h - a.meta.quoteVolume24h);
  console.log(
    `[don-stage2] Loaded 730d d1 bars: eligible=${bundles.length} (>=${WARMUP + 25} bars), skippedShortHistory=${skippedShortHistory.length}`
  );

  const rawTrades = simulateDonchian(bundles);
  console.log(`[don-stage2] Unfiltered (K>=0) raw Donchian trades across ${bundles.length} coins: ${rawTrades.length}`);

  // Fetch exact causal 1h Krutons windows for every unique entry
  const uniqueEntries = new Map<string, { symbol: string; entryTime: number; d1: Candle[] }>();
  for (const t of rawTrades) {
    const key = `${t.symbol}:${t.entryTime}`;
    if (!uniqueEntries.has(key)) {
      const b = bundles.find((x) => x.meta.symbol === t.symbol);
      if (b) uniqueEntries.set(key, { symbol: t.symbol, entryTime: t.entryTime, d1: b.d1 });
    }
  }
  console.log(`[don-stage2] Scoring causal 1h Krutons for ${uniqueEntries.size} unique Donchian entries...`);
  const scoreMap = new Map<string, number>();
  let scoredFail = 0;
  const arr = Array.from(uniqueEntries.entries());
  for (let i = 0; i < arr.length; i += 8) {
    await Promise.all(
      arr.slice(i, i + 8).map(async ([key, e]) => {
        const h1 = await fetchKlines(e.symbol, '1h', 260, (e.entryTime + 86_399) * 1000);
        if (h1.length < 40) {
          scoredFail++;
          return;
        }
        const dIdx = e.d1.findIndex((x) => x.time === e.entryTime);
        const cur = dIdx >= 0 ? e.d1[dIdx] : null;
        const prev = dIdx >= 1 ? e.d1[dIdx - 1] : null;
        const qv = cur?.quoteVolume ?? h1.slice(-24).reduce((s, c) => s + (c.quoteVolume ?? c.volume * c.close), 0);
        const chg = cur && prev && prev.close > 0 ? ((cur.close - prev.close) / prev.close) * 100 : 0;
        const ind = computeIndicators(h1, { quoteVolume24h: qv, priceChange24h: chg, spreadBps: 8 });
        if (!ind) {
          scoredFail++;
          return;
        }
        scoreMap.set(key, scoreKrutons(ind, DEFAULT_KRUTONS_WEIGHTS, 'momentum_breakout').total);
      })
    );
    if (i + 8 < arr.length) await sleep(120);
  }
  for (const t of rawTrades) {
    const s = scoreMap.get(`${t.symbol}:${t.entryTime}`);
    t.krutons1h = typeof s === 'number' ? s : null;
  }
  console.log(`[don-stage2] Scored ${scoreMap.size}/${uniqueEntries.size} entries (missing/short 1h: ${scoredFail})`);

  const k50Trades = rawTrades.filter((t) => t.krutons1h !== null && t.krutons1h >= 50);

  const buildSubsets = (label: string, trades: TradeRec[]) => ({
    label,
    allExpanded: summarizeSubset(`${label}: All Expanded (${bundles.length} eligible)`, trades),
    primary12: summarizeSubset(`${label}: Original Primary 12 subset`, trades.filter((t) => t.group === 'primary_12')),
    beyondPrimary12: summarizeSubset(`${label}: Beyond Primary 12`, trades.filter((t) => t.group !== 'primary_12')),
    oldHoldout12: summarizeSubset(`${label}: Old Holdout 12 subset`, trades.filter((t) => t.group === 'old_holdout_12')),
    freshR5_12: summarizeSubset(`${label}: Fresh R5 12 subset (2024-26 window)`, trades.filter((t) => t.group === 'fresh_r5_12')),
    brandNewOnly: summarizeSubset(`${label}: Strictly New Coins (beyond all 36 prior)`, trades.filter((t) => t.group === 'new_expanded'))
  });

  const summaryK0 = buildSubsets('K>=0 (unfiltered)', rawTrades);
  const summaryK50 = buildSubsets('K>=50 (live threshold)', k50Trades);

  // Per-coin breakdown for both K>=0 and K>=50
  const buildPerCoin = (trades: TradeRec[]) =>
    bundles
      .map((b) => {
        const ct = trades.filter((t) => t.symbol === b.meta.symbol);
        const m = computeMetrics(toSim(ct), START_EQUITY);
        const isM = computeMetrics(toSim(ct.filter((t) => t.isInSample)), START_EQUITY);
        const oosM = computeMetrics(toSim(ct.filter((t) => !t.isInSample)), START_EQUITY);
        const wins = ct.filter((t) => t.netPnlUsd > 0).length;
        return {
          symbol: b.meta.symbol,
          group: b.meta.group,
          quoteVolume24h: b.meta.quoteVolume24h,
          spreadBps: b.meta.spreadBps,
          bars: b.d1.length,
          trades: m.trades,
          wins,
          winRatePct: m.trades > 0 ? round((wins / m.trades) * 100, 1) : 0,
          expectancyPct: round(m.expectancyPct, 3),
          netPnlUsd: round(m.totalReturnUsd, 2),
          pf: round(m.profitFactor, 2),
          isTrades: isM.trades,
          isExpPct: round(isM.expectancyPct, 3),
          oosTrades: oosM.trades,
          oosExpPct: round(oosM.expectancyPct, 3)
        };
      })
      .sort((a, b) => b.netPnlUsd - a.netPnlUsd);

  const perCoinK0 = buildPerCoin(rawTrades);
  const perCoinK50 = buildPerCoin(k50Trades);

  const printSub = (s: ReturnType<typeof summarizeSubset>) => {
    console.log(
      `  ${s.name.padEnd(46)} | ${String(s.agg.trades).padStart(3)}t | exp ${fmtPct(s.agg.expectancyPct, 3)} | PF ${s.agg.profitFactor.toFixed(2)} | DD ${s.agg.maxDrawdownPct.toFixed(1)}% | IS ${fmtPct(s.is.expectancyPct)}/${s.is.trades}t | OOS ${fmtPct(s.oos.expectancyPct)}/${s.oos.trades}t | WF ${s.foldsPassed}/3 | ${s.passesGate ? 'PASS' : 'FAIL'}`
    );
  };

  console.log('\n=== DONCHIAN STAGE 2 EXPANDED UNIVERSE SUMMARY (K>=0) ===');
  Object.values(summaryK0).forEach((v) => typeof v === 'object' && printSub(v));
  console.log('\n=== DONCHIAN STAGE 2 EXPANDED UNIVERSE SUMMARY (K>=50 LIVE THRESHOLD) ===');
  Object.values(summaryK50).forEach((v) => typeof v === 'object' && printSub(v));

  const k50ActiveCoins = perCoinK50.filter((c) => c.trades > 0);
  console.log(
    `\nPer-coin K>=50 breadths: ${k50ActiveCoins.length} coins traded | ${k50ActiveCoins.filter((c) => c.netPnlUsd > 0).length} profitable | ${k50ActiveCoins.filter((c) => c.netPnlUsd < 0).length} losing | ${perCoinK50.filter((c) => c.trades === 0).length} zero-trade`
  );

  const k0ActiveCoins = perCoinK0.filter((c) => c.trades > 0);
  console.log(
    `Per-coin K>=0  breadths: ${k0ActiveCoins.length} coins traded | ${k0ActiveCoins.filter((c) => c.netPnlUsd > 0).length} profitable | ${k0ActiveCoins.filter((c) => c.netPnlUsd < 0).length} losing | ${perCoinK0.filter((c) => c.trades === 0).length} zero-trade`
  );

  const outPath = path.resolve(process.cwd(), 'data/don_stage2_universe_results.json');
  fs.writeFileSync(
    outPath,
    JSON.stringify(
      {
        runAt: new Date().toISOString(),
        strategyId: 'don_r5_1d_20_10_bb_ema200',
        spec: '1d Donchian(20/10) from BB(20)<=30th pct (5-bar lookback) + close>EMA200, 2.0x ATR stop (min 2%), 2.5x ATR trail, 10d low exit',
        feeRate: FEE_RATE,
        slipRate: SLIP_RATE,
        startEquity: START_EQUITY,
        maxRiskPct: MAX_RISK_PCT,
        maxAllocPct: MAX_ALLOC_PCT,
        survivorshipNote:
          'Ranked by CURRENT 24h Binance quote volume (qv>=$1M, spread<=30bps, spot-crypto only, excluding tokenized equities/ETFs & stablecoins). Delisted coins from the prior 2 years are not included.',
        universeFilter: {
          minQuoteVol24h: BINANCE_MIN_QUOTE_VOL_24H,
          maxSpreadBps: BINANCE_MAX_SPREAD_BPS,
          maxPairs: BINANCE_UNIVERSE_MAX_PAIRS,
          totalRaw: univ.totalRaw,
          totalValidCryptoSpot: univ.totalValidSpot,
          totalQualifying: univ.totalQualifying,
          selectedCount: univ.pairs.length,
          eligibleCount: bundles.length,
          skippedShortHistoryCount: skippedShortHistory.length,
          skippedShortHistory
        },
        scoringCoverage: {
          uniqueEntries: uniqueEntries.size,
          scoredOk: scoreMap.size,
          scoredMissing: scoredFail
        },
        summaryK0,
        summaryK50,
        breadthK0: {
          activeCoins: k0ActiveCoins.length,
          profitableCoins: k0ActiveCoins.filter((c) => c.netPnlUsd > 0).length,
          losingCoins: k0ActiveCoins.filter((c) => c.netPnlUsd < 0).length,
          zeroTradeCoins: perCoinK0.filter((c) => c.trades === 0).length
        },
        breadthK50: {
          activeCoins: k50ActiveCoins.length,
          profitableCoins: k50ActiveCoins.filter((c) => c.netPnlUsd > 0).length,
          losingCoins: k50ActiveCoins.filter((c) => c.netPnlUsd < 0).length,
          zeroTradeCoins: perCoinK50.filter((c) => c.trades === 0).length
        },
        perCoinK50,
        perCoinK0
      },
      null,
      2
    )
  );
  console.log(`\n[don-stage2] Saved full results to ${outPath}`);
}

main().catch((err) => {
  console.error('[don-stage2] Fatal:', err);
  process.exit(1);
});
