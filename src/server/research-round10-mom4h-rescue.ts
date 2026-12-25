import fs from 'fs';
import path from 'path';
import type { BacktestMetrics, Candle } from '../shared/types';
import { computeMetrics } from './backtester';
import { atrLast, ema, round, smaLast } from './indicators';

const FEE_RATE = 0.001; // 0.1% per side (LOCKED)
const SLIP_RATE = 0.001; // 10 bps per side (LOCKED)
const START_EQUITY = 10_000;
const MAX_RISK_PCT = 0.02;
const MAX_ALLOC_PCT = 0.25;
const WARMUP = 205;

const PRIMARY_COINS = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'PNUTUSDT', 'MIRAUSDT', 'BMTUSDT',
  'HOMEUSDT', 'BANKUSDT', 'INITUSDT', 'LAYERUSDT', 'GTCUSDT', 'MEMEUSDT'
];
const OLD_HOLDOUT_COINS = [
  'ZKCUSDT', 'STOUSDT', 'KATUSDT', 'ZECUSDT', 'RESOLVUSDT', 'GALAUSDT',
  'WLDUSDT', 'EULUSDT', 'SUIUSDT', 'NEARUSDT', 'DOGEUSDT', 'AVAXUSDT'
];
const FRESH_R5_COINS = [
  'ADAUSDT', 'LINKUSDT', 'ATOMUSDT', 'DOTUSDT', 'LTCUSDT', 'BCHUSDT',
  'XRPUSDT', 'UNIUSDT', 'AAVEUSDT', 'OPUSDT', 'FETUSDT', 'INJUSDT'
];
const FRESH_END_MS = Date.parse('2024-12-20T00:00:00Z');

type CoinTier = 'major' | 'mid' | 'low_cap';

interface CoinBundle {
  symbol: string;
  tier?: CoinTier;
  h4: Candle[];
}

interface TradeRec {
  symbol: string;
  tier?: CoinTier;
  entryTime: number;
  exitTime: number;
  netPnlUsd: number;
  netPnlPct: number;
  feesUsd: number;
  slippageUsd: number;
  holdingHours: number;
  isInSample: boolean;
}

interface FixSpec {
  id: string;
  label: string;
  maxRangePct?: number; // default 0.35
  minVolRatio?: number; // vs 20-bar avg volume
  requireBtcSma200?: boolean;
  requireEma50Stack?: boolean; // close > EMA50 > EMA200
  trailAtrMult?: number; // default 3.0
  exitLowBars?: number; // default 40
  requireStrongClose?: boolean; // close in top 25% of bar & bullish body >= 50% of range
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchKlines(
  symbol: string,
  interval: '4h' | '1d',
  maxBars: number,
  endTimeMs?: number
): Promise<Candle[]> {
  const out: Candle[] = [];
  let endTime = endTimeMs;
  let rem = maxBars;
  let g = 0;
  while (rem > 0 && g < 4) {
    g++;
    const lim = Math.min(1000, rem);
    const url = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${lim}${
      endTime ? `&endTime=${endTime}` : ''
    }`;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (r.status === 429) {
        await sleep(3000);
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

function buildBtc200Map(btcD1: Candle[]): Array<{ time: number; riskOn: boolean }> {
  const cl = btcD1.map((c) => c.close);
  const out: Array<{ time: number; riskOn: boolean }> = [];
  for (let i = 200; i < btcD1.length; i++) {
    out.push({ time: btcD1[i].time, riskOn: cl[i] > smaLast(cl.slice(i - 199, i + 1), 200) });
  }
  return out;
}

function isBtcRiskOnAt(btcMap: Array<{ time: number; riskOn: boolean }>, tSec: number): boolean {
  let lo = 0;
  let hi = btcMap.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (btcMap[mid].time <= tSec) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans >= 0 ? btcMap[ans].riskOn : false;
}

function simulateMom4h(
  bundles: CoinBundle[],
  btcMap: Array<{ time: number; riskOn: boolean }>,
  spec: FixSpec
): TradeRec[] {
  const maxRange = spec.maxRangePct ?? 0.35;
  const trailMult = spec.trailAtrMult ?? 3.0;
  const exitLowBars = spec.exitLowBars ?? 40;
  const trades: TradeRec[] = [];

  for (const b of bundles) {
    const c = b.h4;
    if (c.length < WARMUP + 30) continue;
    const cl = c.map((x) => x.close);
    const e50 = spec.requireEma50Stack ? ema(cl, 50) : [];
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
      highest: number;
      isIS: boolean;
    } | null = null;

    for (let i = WARMUP; i < c.length; i++) {
      const bar = c[i];
      if (open) {
        let rawExit: number | null = null;
        if (bar.low <= open.stopPrice) rawExit = open.stopPrice;
        else {
          if (bar.high > open.highest) open.highest = bar.high;
          if (trailMult > 0) {
            const a = atrLast(c.slice(Math.max(0, i - 20), i + 1), 14);
            const tr = open.highest - a * trailMult;
            if (tr > open.stopPrice) open.stopPrice = tr;
          }
          let ll = Infinity;
          for (let j = i - exitLowBars; j < i; j++) ll = Math.min(ll, c[j].low);
          if (bar.close < ll) rawExit = bar.close;
        }
        if (rawExit !== null) {
          const fx = rawExit * (1 - SLIP_RATE);
          const ef = fx * open.qty * FEE_RATE;
          const net = (fx - open.entryPrice) * open.qty - open.entryFee - ef;
          trades.push({
            symbol: b.symbol,
            tier: b.tier,
            entryTime: open.entryTime,
            exitTime: bar.time,
            netPnlUsd: net,
            netPnlPct: (net / open.notional) * 100,
            feesUsd: open.entryFee + ef,
            slippageUsd: open.entrySlip + Math.abs(rawExit - fx) * open.qty,
            holdingHours: (bar.time - open.entryTime) / 3600,
            isInSample: open.isIS
          });
          open = null;
        }
        continue;
      }

      if (cl[i] <= e200[i]) continue;
      if (spec.requireEma50Stack && !(cl[i] > e50[i] && e50[i] > e200[i])) continue;
      if (spec.requireBtcSma200 && !isBtcRiskOnAt(btcMap, bar.time)) continue;

      let hh = -Infinity;
      let ll = Infinity;
      for (let j = i - 120; j < i; j++) {
        if (c[j].high > hh) hh = c[j].high;
        if (c[j].low < ll) ll = c[j].low;
      }
      if (ll <= 0 || (hh - ll) / ll > maxRange) continue;
      if (!(cl[i] > hh && cl[i - 1] <= hh)) continue;

      if (spec.minVolRatio && spec.minVolRatio > 0) {
        const avgV = smaLast(c.slice(Math.max(0, i - 20), i).map((x) => x.volume), 20);
        if (avgV <= 0 || bar.volume / avgV < spec.minVolRatio) continue;
      }

      if (spec.requireStrongClose) {
        const span = bar.high - bar.low;
        if (span <= 0) continue;
        const body = bar.close - bar.open;
        const closePos = (bar.close - bar.low) / span;
        if (body <= 0 || body / span < 0.5 || closePos < 0.75) continue;
      }

      const stopDist = Math.max(atrLast(c.slice(Math.max(0, i - 20), i + 1), 14) * 2.2, cl[i] * 0.02);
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
        highest: bar.high,
        isIS: i < splitIdx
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
      expPct: m.expectancyPct,
      pf: m.profitFactor,
      positive: m.trades > 0 && m.expectancyPct > 0
    };
  });
}

function gateCheck(agg: BacktestMetrics, is: BacktestMetrics, oos: BacktestMetrics): boolean {
  return (
    agg.trades >= 5 &&
    agg.expectancyPct > 0 &&
    agg.profitFactor > 1 &&
    is.trades > 0 &&
    is.expectancyPct > 0 &&
    oos.trades > 0 &&
    oos.expectancyPct > 0
  );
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
  return {
    uniqueCoins: ranked.length,
    top1Symbol: top1?.symbol ?? null,
    top1NetUsd: top1?.netPnlUsd ?? 0,
    top1SharePct: top1 && totalNet > 0 ? round((top1.netPnlUsd / totalNet) * 100, 1) : null,
    exTop1NetUsd: top1 ? round(totalNet - top1.netPnlUsd, 2) : totalNet,
    top3: ranked.slice(0, 3)
  };
}

function fmtPct(n: number, d = 2): string {
  return `${n >= 0 ? '+' : ''}${n.toFixed(d)}%`;
}

async function main(): Promise<void> {
  const s3 = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'data/stage3_cell_results.json'), 'utf8')) as {
    classifiedCoins: Array<{ symbol: string; tier: CoinTier }>;
  };

  console.log('[round10] Fetching 4h bars (3000 bars ≈ 500d) for 3x12 universes + BTC 1d maps...');
  const loadSmall = async (syms: string[], endMs?: number): Promise<CoinBundle[]> => {
    const out: CoinBundle[] = [];
    for (const s of syms) {
      const h4 = await fetchKlines(s, '4h', 2500, endMs);
      if (h4.length >= 250) out.push({ symbol: s, h4 });
    }
    return out;
  };
  const [pB, ohB, fhB, recentBtcD1, freshBtcD1] = await Promise.all([
    loadSmall(PRIMARY_COINS),
    loadSmall(OLD_HOLDOUT_COINS),
    loadSmall(FRESH_R5_COINS, FRESH_END_MS),
    fetchKlines('BTCUSDT', '1d', 1000),
    fetchKlines('BTCUSDT', '1d', 1000, FRESH_END_MS)
  ]);

  console.log(`[round10] Fetching 4h bars (3000 bars ≈ 500d) for expanded ${s3.classifiedCoins.length}-coin universe...`);
  const expB: CoinBundle[] = [];
  for (let i = 0; i < s3.classifiedCoins.length; i += 6) {
    await Promise.all(
      s3.classifiedCoins.slice(i, i + 6).map(async (c) => {
        const h4 = await fetchKlines(c.symbol, '4h', 3000);
        if (h4.length >= 250) expB.push({ symbol: c.symbol, tier: c.tier, h4 });
      })
    );
    if (i + 6 < s3.classifiedCoins.length) await sleep(150);
  }
  const recentBtcMap = buildBtc200Map(recentBtcD1);
  const freshBtcMap = buildBtc200Map(freshBtcD1);
  console.log(`[round10] Loaded: Primary=${pB.length}, OldHold=${ohB.length}, Fresh22-24=${fhB.length}, EXP=${expB.length} coins`);

  const specs: FixSpec[] = [
    { id: 'mom_r10_base', label: 'BASELINE: 4h 120-bar consol (<=35%) + close>EMA200 (2.2x ATR stop, 3.0x trail, 40-bar low exit)' },
    { id: 'mom_r10_fix1_vol150', label: 'FIX 1: + breakout volume >= 1.5x 20-bar avg', minVolRatio: 1.5 },
    { id: 'mom_r10_fix2_btc200', label: 'FIX 2: + macro BTCUSDT > daily SMA200', requireBtcSma200: true },
    { id: 'mom_r10_fix3_ema50_200', label: 'FIX 3: + EMA stack (close > EMA50 > EMA200)', requireEma50Stack: true },
    { id: 'mom_r10_fix4_tight25', label: 'FIX 4: tighter consolidation (range <= 25% vs 35%)', maxRangePct: 0.25 },
    { id: 'mom_r10_fix5_trail20', label: 'FIX 5: tighter trailing stop (2.0x ATR vs 3.0x)', trailAtrMult: 2.0 },
    { id: 'mom_r10_fix6_exit20', label: 'FIX 6: faster channel exit (20-bar low vs 40-bar)', exitLowBars: 20 },
    { id: 'mom_r10_fix7_strongbar', label: 'FIX 7: + strong breakout bar (bull body>=50%, close top 25%)', requireStrongClose: true }
  ];

  const results = specs.map((spec) => {
    const pT = simulateMom4h(pB, recentBtcMap, spec);
    const ohT = simulateMom4h(ohB, recentBtcMap, spec);
    const fhT = simulateMom4h(fhB, freshBtcMap, spec);
    const eT = simulateMom4h(expB, recentBtcMap, spec);

    const pAgg = computeMetrics(toSim(pT), START_EQUITY);
    const pIS = computeMetrics(toSim(pT.filter((t) => t.isInSample)), START_EQUITY);
    const pOOS = computeMetrics(toSim(pT.filter((t) => !t.isInSample)), START_EQUITY);
    const ni = computeMetrics(toSim(pT.filter((t) => t.symbol !== 'INITUSDT')), START_EQUITY);
    const ohAgg = computeMetrics(toSim(ohT), START_EQUITY);
    const ohIS = computeMetrics(toSim(ohT.filter((t) => t.isInSample)), START_EQUITY);
    const ohOOS = computeMetrics(toSim(ohT.filter((t) => !t.isInSample)), START_EQUITY);
    const fhAgg = computeMetrics(toSim(fhT), START_EQUITY);
    const fhIS = computeMetrics(toSim(fhT.filter((t) => t.isInSample)), START_EQUITY);
    const fhOOS = computeMetrics(toSim(fhT.filter((t) => !t.isInSample)), START_EQUITY);

    const smallFolds = calcFolds([...pT, ...ohT, ...fhT]);
    const smallWf = smallFolds.filter((f) => f.positive).length;
    const primaryPass = gateCheck(pAgg, pIS, pOOS) && ni.trades >= 5 && ni.expectancyPct > 0;
    const oldHoldPass = gateCheck(ohAgg, ohIS, ohOOS);
    const freshPass = gateCheck(fhAgg, fhIS, fhOOS);
    const smallAllPass = primaryPass && oldHoldPass && freshPass && smallWf === 3;

    const eAgg = computeMetrics(toSim(eT), START_EQUITY);
    const eIS = computeMetrics(toSim(eT.filter((t) => t.isInSample)), START_EQUITY);
    const eOOS = computeMetrics(toSim(eT.filter((t) => !t.isInSample)), START_EQUITY);
    const expFolds = calcFolds(eT);
    const expWf = expFolds.filter((f) => f.positive).length;
    const expValid = expB.length >= 80 && eAgg.trades >= 20;
    const expVerdict: 'PASS' | 'FAIL' | 'INSUFFICIENT_DATA' = !expValid
      ? 'INSUFFICIENT_DATA'
      : gateCheck(eAgg, eIS, eOOS)
        ? 'PASS'
        : 'FAIL';

    const expByTier: Record<CoinTier, any> = {} as Record<CoinTier, any>;
    for (const tier of ['major', 'mid', 'low_cap'] as CoinTier[]) {
      const tt = eT.filter((t) => t.tier === tier);
      const m = computeMetrics(toSim(tt), START_EQUITY);
      const tIS = computeMetrics(toSim(tt.filter((t) => t.isInSample)), START_EQUITY);
      const tOOS = computeMetrics(toSim(tt.filter((t) => !t.isInSample)), START_EQUITY);
      const tv = expB.length < 80 || m.trades < 20 ? 'INSUFFICIENT_DATA' : gateCheck(m, tIS, tOOS) ? 'PASS' : 'FAIL';
      expByTier[tier] = {
        trades: m.trades,
        expPct: m.expectancyPct,
        pf: m.profitFactor,
        isTrades: tIS.trades,
        isExpPct: tIS.expectancyPct,
        oosTrades: tOOS.trades,
        oosExpPct: tOOS.expectancyPct,
        verdict: tv,
        conc: concentrationOf(tt)
      };
    }

    console.log(
      `[${spec.id}] 3x12:${smallAllPass ? 'PASS' : 'FAIL'} P ${pAgg.trades}t ${fmtPct(pAgg.expectancyPct)} (IS ${fmtPct(pIS.expectancyPct)}/OOS ${fmtPct(pOOS.expectancyPct)}) OH ${ohAgg.trades}t ${fmtPct(ohAgg.expectancyPct)} FH ${fhAgg.trades}t ${fmtPct(fhAgg.expectancyPct)} WF ${smallWf}/3 || EXP(${expB.length}c): ${eAgg.trades}t ${fmtPct(eAgg.expectancyPct)} PF ${eAgg.profitFactor.toFixed(2)} (IS ${fmtPct(eIS.expectancyPct)}/OOS ${fmtPct(eOOS.expectancyPct)}) WF ${expWf}/3 -> ${expVerdict}`
    );

    return {
      id: spec.id,
      label: spec.label,
      smallSets: {
        primary: { agg: pAgg, is: pIS, oos: pOOS, niTrades: ni.trades, niExpPct: ni.expectancyPct, conc: concentrationOf(pT), pass: primaryPass },
        oldHoldout: { agg: ohAgg, is: ohIS, oos: ohOOS, conc: concentrationOf(ohT), pass: oldHoldPass },
        fresh22_24: { agg: fhAgg, is: fhIS, oos: fhOOS, conc: concentrationOf(fhT), pass: freshPass },
        folds: smallFolds,
        wfPassed: smallWf,
        allPassed: smallAllPass
      },
      expanded: {
        coins: expB.length,
        windowNote: 'Up to 3000 4h bars (~500 recent days) per coin',
        agg: eAgg,
        is: eIS,
        oos: eOOS,
        folds: expFolds,
        wfPassed: expWf,
        conc: concentrationOf(eT),
        byTier: expByTier,
        verdict: expVerdict
      }
    };
  });

  const outPath = path.resolve(process.cwd(), 'data/round10_mom4h_rescue_results.json');
  fs.writeFileSync(
    outPath,
    JSON.stringify(
      {
        runAt: new Date().toISOString(),
        round: 'Round 10 — Momentum 4h consolidation + EMA200 rescue',
        baselineId: 'mom_fix_4h_120_ema200',
        feeRate: FEE_RATE,
        slipRate: SLIP_RATE,
        validityRule: '80+ coins AND 20+ trades per cell to judge; below that verdict is INSUFFICIENT_DATA.',
        universeCounts: {
          primary: pB.length,
          oldHoldout: ohB.length,
          fresh22_24: fhB.length,
          expanded: expB.length
        },
        results
      },
      null,
      2
    )
  );
  console.log(`\n[round10] Saved results to ${outPath}`);
}

main().catch((err) => {
  console.error('[round10] Fatal:', err);
  process.exit(1);
});
