import fs from 'fs';
import path from 'path';
import type { BacktestMetrics, Candle } from '../shared/types';
import { computeMetrics } from './backtester';
import { atrLast, ema, round, smaLast } from './indicators';

const FEE_RATE = 0.001; // 0.1% per side (LOCKED)
const SLIP_RATE = 0.001; // 10 bps per side (LOCKED)
const START_EQUITY = 10_000;
const MAX_ALLOC_PCT = 0.25; // Hard 25% cap (shared across Top-N slots)
const START_2018_MS = Date.parse('2018-01-01T00:00:00Z');
const START_2018_SEC = Math.floor(START_2018_MS / 1000);

// Exact Round 5 universes (for direct rescue comparison)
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

interface CoinBundle {
  symbol: string;
  tier?: 'major' | 'mid' | 'low_cap';
  d1: Candle[];
}

interface TradeRec {
  symbol: string;
  entryTime: number;
  exitTime: number;
  netPnlUsd: number;
  netPnlPct: number;
  feesUsd: number;
  slippageUsd: number;
  holdingHours: number;
  isInSample: boolean;
}

interface FoldStat {
  fold: number;
  trades: number;
  expPct: number;
  pf: number;
  positive: boolean;
}

interface FixSpec {
  id: string;
  label: string;
  topN?: number;
  lb?: number;
  reb?: number;
  volAdjusted?: boolean;
  hardStopPct?: number; // e.g. 0.15 = -15% daily low stop
  trailAtrMult?: number; // e.g. 2.5x ATR daily trailing stop
  requireAboveEma50?: boolean;
  maxRet14Pct?: number; // e.g. 0.60 = skip coins already > +60% over 14d
  requireBeatBtc?: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchD1Window(symbol: string, maxBars: number, endTimeMs?: number): Promise<Candle[]> {
  const out: Candle[] = [];
  let endTime = endTimeMs;
  let rem = maxBars;
  let g = 0;
  while (rem > 0 && g < 3) {
    g++;
    const lim = Math.min(1000, rem);
    const url = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=1d&limit=${lim}${
      endTime ? `&endTime=${endTime}` : ''
    }`;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(12_000) });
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

async function fetchD1From2018(symbol: string): Promise<Candle[]> {
  const out: Candle[] = [];
  let startTime = START_2018_MS;
  let guard = 0;
  while (guard < 6) {
    guard++;
    const url = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=1d&startTime=${startTime}&limit=1000`;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (r.status === 429) {
        await sleep(3000);
        continue;
      }
      if (!r.ok) break;
      const rows = (await r.json()) as Array<Array<string | number>>;
      if (!Array.isArray(rows) || rows.length === 0) break;
      for (const x of rows) {
        const t = Math.floor(Number(x[0]) / 1000);
        if (t < START_2018_SEC) continue;
        out.push({
          time: t,
          open: Number(x[1]),
          high: Number(x[2]),
          low: Number(x[3]),
          close: Number(x[4]),
          volume: Number(x[5]),
          quoteVolume: Number(x[7]),
          closed: true
        });
      }
      if (rows.length < 1000) break;
      const lastOpenMs = Number(rows[rows.length - 1][0]);
      if (!Number.isFinite(lastOpenMs) || lastOpenMs <= startTime) break;
      startTime = lastOpenMs + 86_400_000;
    } catch {
      break;
    }
  }
  const m = new Map<number, Candle>();
  for (const c of out) if (Number.isFinite(c.time) && c.time >= START_2018_SEC && c.close > 0) m.set(c.time, c);
  return Array.from(m.values()).sort((a, b) => a.time - b.time);
}

function runRotation(bundles: CoinBundle[], btc1d: Candle[], spec: FixSpec): TradeRec[] {
  const lb = spec.lb ?? 14;
  const reb = spec.reb ?? 7;
  const topN = spec.topN ?? 1;

  const btcCl = btc1d.map((c) => c.close);
  const btc200 = new Map<number, boolean>();
  const btcCloseMap = new Map<number, number>();
  for (let i = 0; i < btc1d.length; i++) {
    btcCloseMap.set(btc1d[i].time, btcCl[i]);
    if (i >= 200) {
      btc200.set(btc1d[i].time, btcCl[i] > smaLast(btcCl.slice(i - 199, i + 1), 200));
    }
  }

  const timeSet = new Set<number>();
  const barMap = new Map<string, Map<number, { idx: number; bar: Candle }>>();
  const ema50Map = new Map<string, number[]>();
  const atrArrMap = new Map<string, number[]>();

  for (const b of bundles) {
    const mp = new Map<number, { idx: number; bar: Candle }>();
    const cl = b.d1.map((c) => c.close);
    if (spec.requireAboveEma50) ema50Map.set(b.symbol, ema(cl, 50));
    if (spec.volAdjusted || spec.trailAtrMult) {
      const atrVals: number[] = new Array(b.d1.length).fill(0);
      for (let i = 15; i < b.d1.length; i++) {
        atrVals[i] = atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14);
      }
      atrArrMap.set(b.symbol, atrVals);
    }
    for (let i = 0; i < b.d1.length; i++) {
      const c = b.d1[i];
      mp.set(c.time, { idx: i, bar: c });
      if (btc200.has(c.time)) timeSet.add(c.time);
    }
    barMap.set(b.symbol, mp);
  }

  const tl = Array.from(timeSet).sort((a, b) => a - b);
  const warmup = Math.max(lb + 5, 25);
  const splitIdx = warmup + Math.floor((tl.length - warmup) * 0.65);
  const slot = (START_EQUITY * MAX_ALLOC_PCT) / topN;

  interface OpenPos {
    sym: string;
    entryTime: number;
    entryPrice: number;
    qty: number;
    fee: number;
    slip: number;
    isIS: boolean;
    stopPrice: number;
    highest: number;
  }

  const open = new Map<string, OpenPos>();
  const trades: TradeRec[] = [];

  const closePos = (sym: string, t: number, rawExit: number) => {
    const cur = open.get(sym);
    if (!cur) return;
    const fx = rawExit * (1 - SLIP_RATE);
    const ef = fx * cur.qty * FEE_RATE;
    const net = (fx - cur.entryPrice) * cur.qty - cur.fee - ef;
    trades.push({
      symbol: sym,
      entryTime: cur.entryTime,
      exitTime: t,
      netPnlUsd: net,
      netPnlPct: (net / slot) * 100,
      feesUsd: cur.fee + ef,
      slippageUsd: cur.slip + Math.abs(rawExit - fx) * cur.qty,
      holdingHours: (t - cur.entryTime) / 3600,
      isInSample: cur.isIS
    });
    open.delete(sym);
  };

  for (let i = warmup; i < tl.length; i++) {
    const t = tl[i];

    // Daily intraday stop/trail check (between weekly rebalances)
    if (spec.hardStopPct || spec.trailAtrMult) {
      for (const [sym, pos] of Array.from(open.entries())) {
        const rec = barMap.get(sym)?.get(t);
        if (!rec) continue;
        if (pos.stopPrice > 0 && rec.bar.low <= pos.stopPrice) {
          closePos(sym, t, pos.stopPrice);
          continue;
        }
        if (rec.bar.high > pos.highest) pos.highest = rec.bar.high;
        if (spec.trailAtrMult) {
          const atr = atrArrMap.get(sym)?.[rec.idx] ?? 0;
          if (atr > 0) {
            const cand = pos.highest - atr * spec.trailAtrMult;
            if (cand > pos.stopPrice) pos.stopPrice = cand;
          }
        }
      }
    }

    // Rebalance only every `reb` days
    if ((i - warmup) % reb !== 0) continue;

    const tp = tl[i - lb];
    const targetSyms: string[] = [];

    if (btc200.get(t) === true) {
      const btcNow = btcCloseMap.get(t);
      const btcPrev = btcCloseMap.get(tp);
      const btcRet = btcNow && btcPrev && btcPrev > 0 ? (btcNow - btcPrev) / btcPrev : 0;

      const ranked: Array<{ sym: string; score: number }> = [];
      for (const b of bundles) {
        const aRec = barMap.get(b.symbol)?.get(tp);
        const zRec = barMap.get(b.symbol)?.get(t);
        if (!aRec || !zRec || aRec.bar.close <= 0) continue;
        const ret = (zRec.bar.close - aRec.bar.close) / aRec.bar.close;
        if (ret <= 0) continue;
        if (spec.maxRet14Pct !== undefined && ret > spec.maxRet14Pct) continue;
        if (spec.requireBeatBtc && ret <= btcRet) continue;
        if (spec.requireAboveEma50) {
          const e50 = ema50Map.get(b.symbol)?.[zRec.idx] ?? 0;
          if (!(zRec.bar.close > e50 && e50 > 0)) continue;
        }
        let score = ret;
        if (spec.volAdjusted) {
          const atr = atrArrMap.get(b.symbol)?.[zRec.idx] ?? 0;
          const atrPct = zRec.bar.close > 0 && atr > 0 ? atr / zRec.bar.close : 0;
          if (atrPct <= 0) continue;
          score = ret / atrPct;
        }
        ranked.push({ sym: b.symbol, score });
      }
      ranked.sort((a, b) => b.score - a.score);
      for (const r of ranked.slice(0, topN)) targetSyms.push(r.sym);
    }

    const targetSet = new Set(targetSyms);
    for (const sym of Array.from(open.keys())) {
      if (!targetSet.has(sym)) {
        const rx = barMap.get(sym)?.get(t)?.bar.close ?? open.get(sym)!.entryPrice;
        closePos(sym, t, rx);
      }
    }

    for (const sym of targetSyms) {
      if (open.has(sym)) continue;
      const rec = barMap.get(sym)?.get(t);
      if (!rec || rec.bar.close <= 0) continue;
      const fe = rec.bar.close * (1 + SLIP_RATE);
      const qty = slot / fe;
      let stopPrice = 0;
      if (spec.hardStopPct) {
        stopPrice = fe * (1 - spec.hardStopPct);
      }
      if (spec.trailAtrMult) {
        const atr = atrArrMap.get(sym)?.[rec.idx] ?? 0;
        const atrStop = atr > 0 ? fe - atr * spec.trailAtrMult : 0;
        stopPrice = Math.max(stopPrice, atrStop);
      }
      open.set(sym, {
        sym,
        entryTime: t,
        entryPrice: fe,
        qty,
        fee: slot * FEE_RATE,
        slip: Math.abs(fe - rec.bar.close) * qty,
        isIS: i < splitIdx,
        stopPrice,
        highest: rec.bar.high
      });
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

function fmtPct(n: number, d = 2): string {
  return `${n >= 0 ? '+' : ''}${n.toFixed(d)}%`;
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

async function main(): Promise<void> {
  const s3 = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'data/stage3_cell_results.json'), 'utf8')) as {
    classifiedCoins: Array<{ symbol: string; tier: 'major' | 'mid' | 'low_cap' }>;
  };

  console.log('[round9] Loading Round 5 12-coin universes (Primary, Old Holdout, Fresh 2022–24)...');
  const loadSmall = async (syms: string[], endMs?: number): Promise<CoinBundle[]> => {
    const out: CoinBundle[] = [];
    for (const s of syms) {
      const d1 = await fetchD1Window(s, 730, endMs);
      if (d1.length >= 220) out.push({ symbol: s, d1 });
    }
    return out;
  };
  const [pB, ohB, fhB, recentBtc, freshBtc] = await Promise.all([
    loadSmall(PRIMARY_COINS),
    loadSmall(OLD_HOLDOUT_COINS),
    loadSmall(FRESH_R5_COINS, FRESH_END_MS),
    fetchD1Window('BTCUSDT', 1000),
    fetchD1Window('BTCUSDT', 1000, FRESH_END_MS)
  ]);

  console.log(`[round9] Loading expanded 94-coin universe (2018-01-01 → 2026, NO 2017) for 80+ coin validity check...`);
  const expB: CoinBundle[] = [];
  for (let i = 0; i < s3.classifiedCoins.length; i += 6) {
    await Promise.all(
      s3.classifiedCoins.slice(i, i + 6).map(async (c) => {
        const d1 = await fetchD1From2018(c.symbol);
        if (d1.length >= 220) expB.push({ symbol: c.symbol, tier: c.tier, d1 });
      })
    );
    if (i + 6 < s3.classifiedCoins.length) await sleep(150);
  }
  const btc2018 = expB.find((b) => b.symbol === 'BTCUSDT')!.d1;
  console.log(`[round9] Loaded: Primary=${pB.length}, OldHold=${ohB.length}, Fresh22-24=${fhB.length}, Expanded=${expB.length} coins`);

  const specs: FixSpec[] = [
    { id: 'rs_r9_base', label: 'BASELINE: 1d Top-1, 14d mom, weekly rebal, BTC>200d MA (no stop)' },
    { id: 'rs_r9_fix1_stop15', label: 'FIX 1: + 15% hard stop-loss (daily low check)', hardStopPct: 0.15 },
    { id: 'rs_r9_fix2_voladj', label: 'FIX 2: vol-adjusted momentum (14d ret / 14d ATR%)', volAdjusted: true },
    { id: 'rs_r9_fix3_ema50', label: 'FIX 3: + own-trend filter (coin close > EMA50)', requireAboveEma50: true },
    { id: 'rs_r9_fix4_extcap60', label: 'FIX 4: + anti-blowoff cap (skip 14d ret > +60%)', maxRet14Pct: 0.6 },
    { id: 'rs_r9_fix5_trail25', label: 'FIX 5: + 2.5x ATR(14) daily trailing stop', trailAtrMult: 2.5 },
    { id: 'rs_r9_fix6_top2', label: 'FIX 6: Top-2 split (12.5% each vs Top-1 25%)', topN: 2 },
    { id: 'rs_r9_fix7_beatbtc', label: 'FIX 7: + outperform BTC over 14d (ret14 > btc_ret14)', requireBeatBtc: true }
  ];

  const results = specs.map((spec) => {
    const pT = runRotation(pB, recentBtc, spec);
    const ohT = runRotation(ohB, recentBtc, spec);
    const fhT = runRotation(fhB, freshBtc, spec);
    const eT = runRotation(expB, btc2018, spec);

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
    const eAgg = computeMetrics(toSim(eT), START_EQUITY);
    const eIS = computeMetrics(toSim(eT.filter((t) => t.isInSample)), START_EQUITY);
    const eOOS = computeMetrics(toSim(eT.filter((t) => !t.isInSample)), START_EQUITY);

    const smallFolds = calcFolds([...pT, ...ohT, ...fhT]);
    const smallWf = smallFolds.filter((f) => f.positive).length;
    const expFolds = calcFolds(eT);
    const expWf = expFolds.filter((f) => f.positive).length;

    const primaryPass = gateCheck(pAgg, pIS, pOOS) && ni.trades >= 5 && ni.expectancyPct > 0;
    const oldHoldPass = gateCheck(ohAgg, ohIS, ohOOS);
    const freshPass = gateCheck(fhAgg, fhIS, fhOOS);
    const smallAllPass = primaryPass && oldHoldPass && freshPass && smallWf === 3;

    // Round-validity rule: 80+ coins AND 20+ trades to judge; below that = insufficient_data
    const expValidSample = expB.length >= 80 && eAgg.trades >= 20;
    const expPass = expValidSample && gateCheck(eAgg, eIS, eOOS);
    const expVerdict: 'PASS' | 'FAIL' | 'INSUFFICIENT_DATA' = !expValidSample
      ? 'INSUFFICIENT_DATA'
      : expPass
        ? 'PASS'
        : 'FAIL';

    const expConc = concentrationOf(eT);
    const pConc = concentrationOf(pT);
    const ohConc = concentrationOf(ohT);
    const fhConc = concentrationOf(fhT);

    // Per-tier breakdown on expanded 2018–26 universe (applying 20+ trade validity rule per tier)
    const expByTier: Record<string, any> = {};
    for (const tier of ['major', 'mid', 'low_cap'] as const) {
      const tierSyms = new Set(expB.filter((b) => b.tier === tier).map((b) => b.symbol));
      const tt = eT.filter((t) => tierSyms.has(t.symbol));
      const m = computeMetrics(toSim(tt), START_EQUITY);
      const tIS = computeMetrics(toSim(tt.filter((t) => t.isInSample)), START_EQUITY);
      const tOOS = computeMetrics(toSim(tt.filter((t) => !t.isInSample)), START_EQUITY);
      const v = m.trades < 20 ? 'INSUFFICIENT_DATA' : gateCheck(m, tIS, tOOS) ? 'PASS' : 'FAIL';
      expByTier[tier] = {
        trades: m.trades,
        expPct: m.expectancyPct,
        pf: m.profitFactor,
        isExpPct: tIS.expectancyPct,
        oosExpPct: tOOS.expectancyPct,
        verdict: v
      };
    }

    console.log(
      `[${spec.id}] 3x12: ${smallAllPass ? 'PASS' : 'FAIL'} | P ${pAgg.trades}t ${fmtPct(pAgg.expectancyPct)} (IS ${fmtPct(pIS.expectancyPct)}/OOS ${fmtPct(pOOS.expectancyPct)}) PF ${pAgg.profitFactor.toFixed(2)} | OH ${ohAgg.trades}t ${fmtPct(ohAgg.expectancyPct)} | FH ${fhAgg.trades}t ${fmtPct(fhAgg.expectancyPct)} | WF ${smallWf}/3 || EXP94: ${eAgg.trades}t ${fmtPct(eAgg.expectancyPct)} PF ${eAgg.profitFactor.toFixed(2)} (IS ${fmtPct(eIS.expectancyPct)}/OOS ${fmtPct(eOOS.expectancyPct)}) WF ${expWf}/3 -> ${expVerdict}`
    );

    return {
      id: spec.id,
      label: spec.label,
      smallSets: {
        primary: { agg: pAgg, is: pIS, oos: pOOS, niTrades: ni.trades, niExpPct: ni.expectancyPct, concentration: pConc, pass: primaryPass },
        oldHoldout: { agg: ohAgg, is: ohIS, oos: ohOOS, concentration: ohConc, pass: oldHoldPass },
        fresh22_24: { agg: fhAgg, is: fhIS, oos: fhOOS, concentration: fhConc, pass: freshPass },
        folds: smallFolds,
        wfPassed: smallWf,
        allPassed: smallAllPass
      },
      expanded94: {
        coins: expB.length,
        agg: eAgg,
        is: eIS,
        oos: eOOS,
        folds: expFolds,
        wfPassed: expWf,
        concentration: expConc,
        byTier: expByTier,
        verdict: expVerdict
      }
    };
  });

  const outPath = path.resolve(process.cwd(), 'data/round9_rs_rescue_results.json');
  fs.writeFileSync(
    outPath,
    JSON.stringify(
      {
        runAt: new Date().toISOString(),
        round: 'Round 9 — RS rotation rescue',
        baselineId: 'rs_r5_14d_top1_w_btc200',
        feeRate: FEE_RATE,
        slipRate: SLIP_RATE,
        startEquity: START_EQUITY,
        validityRule: '80+ coins AND 20+ trades per cell to judge; below that verdict is INSUFFICIENT_DATA.',
        universeCounts: {
          primary: pB.length,
          oldHoldout: ohB.length,
          fresh22_24: fhB.length,
          expanded94: expB.length
        },
        survivorshipNote:
          'Expanded 94-coin universe uses CURRENT top-100 liquid Binance pairs pulled back to 2018-01-01 (NO 2017); delisted coins absent.',
        results
      },
      null,
      2
    )
  );
  console.log(`\n[round9] Saved results to ${outPath}`);
}

main().catch((err) => {
  console.error('[round9] Fatal:', err);
  process.exit(1);
});
