import fs from 'fs';
import path from 'path';
import type { BacktestMetrics, Candle, StrategyId } from '../shared/types';
import { DEFAULT_KRUTONS_WEIGHTS } from '../shared/types';
import { computeMetrics } from './backtester';
import { atrLast, computeIndicators, ema, smaLast, stdDevLast } from './indicators';
import { scoreKrutons } from './krutons';
import { computeEvScore, coordinateCandidates, type PlannerCandidate } from './planner';

const FEE_RATE = 0.001;
const SLIP_RATE = 0.001;
const START_EQUITY = 10_000;
const MAX_RISK_PCT = 0.02;
const MAX_ALLOC_PCT = 0.25;
const MAX_CONCURRENT = 5;

const PRIMARY_COINS = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'PNUTUSDT', 'MIRAUSDT', 'BMTUSDT',
  'HOMEUSDT', 'BANKUSDT', 'INITUSDT', 'LAYERUSDT', 'GTCUSDT', 'MEMEUSDT'
];
const OLD_HOLDOUT_COINS = [
  'ZKCUSDT', 'STOUSDT', 'KATUSDT', 'ZECUSDT', 'RESOLVUSDT', 'GALAUSDT',
  'WLDUSDT', 'EULUSDT', 'SUIUSDT', 'NEARUSDT', 'DOGEUSDT', 'AVAXUSDT'
];
const FRESH_COINS = [
  'ADAUSDT', 'LINKUSDT', 'ATOMUSDT', 'DOTUSDT', 'LTCUSDT', 'BCHUSDT',
  'XRPUSDT', 'UNIUSDT', 'AAVEUSDT', 'OPUSDT', 'FETUSDT', 'INJUSDT'
];
const FRESH_END_MS = Date.parse('2024-12-20T00:00:00Z');

interface CoinBundle { symbol: string; d1: Candle[]; h4: Candle[]; }
interface StratDef {
  id: StrategyId;
  expectancyPct: number; // prior known backtested expectancy
  check: (b: CoinBundle, i: number, cl: number[], e200: number[]) => { enter: boolean; stopDist: number };
  exit: (b: CoinBundle, i: number, cl: number[]) => boolean;
}

function isBbCompressed(closes: number[], i: number, pct: number, lb: number): boolean {
  if (i < 85) return false;
  const ws: number[] = [];
  for (let k = i - 65; k < i; k++) {
    const sl = closes.slice(k - 19, k + 1);
    const m = smaLast(sl, 20), s = stdDevLast(sl, 20, m);
    ws.push(m > 0 ? (4 * s) / m : 0);
  }
  const sorted = [...ws].sort((a, b) => a - b);
  const thr = sorted[Math.floor(sorted.length * pct)] ?? 0;
  return ws.slice(-lb).some((w) => w <= thr);
}

const STRATEGIES: StratDef[] = [
  {
    id: 'don_r5_1d_20_10_bb_ema200',
    expectancyPct: 2.621,
    check: (b, i, cl, e200) => {
      if (i < 205 || cl[i] <= e200[i] || !isBbCompressed(cl, i, 0.30, 5)) return { enter: false, stopDist: 0 };
      let hh = -Infinity;
      for (let j = i - 20; j < i; j++) hh = Math.max(hh, b.d1[j].high);
      if (cl[i] <= hh) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    exit: (b, i) => {
      let ll = Infinity;
      for (let j = i - 10; j < i; j++) ll = Math.min(ll, b.d1[j].low);
      return b.d1[i].close < ll;
    }
  },
  {
    id: 'squeeze_1d_bb30_atr25',
    expectancyPct: 3.135,
    check: (b, i, cl) => {
      if (i < 85) return { enter: false, stopDist: 0 };
      const m = smaLast(cl.slice(i - 19, i + 1), 20), sd = stdDevLast(cl.slice(i - 19, i + 1), 20, m);
      if (!(cl[i] > m + 2 * sd && cl[i - 1] <= m + 2 * sd) || !isBbCompressed(cl, i, 0.30, 5)) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    exit: (_b, i, cl) => cl[i] < smaLast(cl.slice(i - 19, i + 1), 20)
  },
  {
    id: 'scan_squeeze_vol_1d_125',
    expectancyPct: 1.256,
    check: (b, i, cl) => {
      if (i < 85) return { enter: false, stopDist: 0 };
      const m = smaLast(cl.slice(i - 19, i + 1), 20), sd = stdDevLast(cl.slice(i - 19, i + 1), 20, m);
      if (!(cl[i] > m + 2 * sd && cl[i - 1] <= m + 2 * sd) || !isBbCompressed(cl, i, 0.35, 5)) return { enter: false, stopDist: 0 };
      const av = smaLast(b.d1.slice(i - 20, i).map((x) => x.volume), 20);
      if (av > 0 && b.d1[i].volume < av * 1.25) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    exit: (_b, i, cl) => cl[i] < smaLast(cl.slice(i - 19, i + 1), 20)
  },
  {
    id: 'scan_squeeze_vol_1d_150',
    expectancyPct: 1.181,
    check: (b, i, cl) => {
      if (i < 85) return { enter: false, stopDist: 0 };
      const m = smaLast(cl.slice(i - 19, i + 1), 20), sd = stdDevLast(cl.slice(i - 19, i + 1), 20, m);
      if (!(cl[i] > m + 2 * sd && cl[i - 1] <= m + 2 * sd) || !isBbCompressed(cl, i, 0.30, 5)) return { enter: false, stopDist: 0 };
      const av = smaLast(b.d1.slice(i - 20, i).map((x) => x.volume), 20);
      if (av > 0 && b.d1[i].volume < av * 1.5) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    exit: (_b, i, cl) => cl[i] < smaLast(cl.slice(i - 19, i + 1), 20)
  },
  {
    id: 'squeeze_conf_1d_4h_uptrend',
    expectancyPct: 9.463,
    check: (b, i, cl) => {
      if (i < 85) return { enter: false, stopDist: 0 };
      const m = smaLast(cl.slice(i - 19, i + 1), 20), sd = stdDevLast(cl.slice(i - 19, i + 1), 20, m);
      if (!(cl[i] > m + 2 * sd && cl[i - 1] <= m + 2 * sd) || !isBbCompressed(cl, i, 0.30, 5)) return { enter: false, stopDist: 0 };
      const tEnd = b.d1[i].time + 86_399;
      let hi = -1;
      for (let k = 0; k < b.h4.length; k++) if (b.h4[k].time <= tEnd) hi = k; else break;
      if (hi < 205) return { enter: false, stopDist: 0 };
      const hc = b.h4.slice(0, hi + 1).map((x) => x.close);
      const e50 = ema(hc, 50), e200 = ema(hc, 200);
      if (!(hc[hi] > e50[hi] && e50[hi] > e200[hi])) return { enter: false, stopDist: 0 };
      return { enter: true, stopDist: Math.max(atrLast(b.d1.slice(Math.max(0, i - 20), i + 1), 14) * 2.0, cl[i] * 0.02) };
    },
    exit: (_b, i, cl) => cl[i] < smaLast(cl.slice(i - 19, i + 1), 20)
  }
];

async function fetchKlines(symbol: string, interval: '4h' | '1d', maxBars: number, endTimeMs?: number): Promise<Candle[]> {
  const out: Candle[] = [];
  let endTime = endTimeMs, rem = maxBars, g = 0;
  while (rem > 0 && g < 4) {
    g++;
    const lim = Math.min(1000, rem);
    const url = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${lim}${endTime ? `&endTime=${endTime}` : ''}`;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(12_000) });
      if (!r.ok) break;
      const rows = (await r.json()) as Array<Array<string | number>>;
      if (!Array.isArray(rows) || rows.length === 0) break;
      out.unshift(...rows.map((x) => ({
        time: Math.floor(Number(x[0]) / 1000),
        open: Number(x[1]), high: Number(x[2]), low: Number(x[3]), close: Number(x[4]),
        volume: Number(x[5]), quoteVolume: Number(x[7]), closed: true
      })));
      rem -= rows.length;
      endTime = Number(rows[0][0]) - 1;
      if (rows.length < lim) break;
    } catch { break; }
  }
  const m = new Map<number, Candle>();
  for (const c of out) if (Number.isFinite(c.time) && c.close > 0) m.set(c.time, c);
  return Array.from(m.values()).sort((a, b) => a.time - b.time);
}

async function loadBundles(symbols: string[], endTimeMs?: number): Promise<CoinBundle[]> {
  const out: CoinBundle[] = [];
  for (const s of symbols) {
    const [d1, h4] = await Promise.all([fetchKlines(s, '1d', 730, endTimeMs), fetchKlines(s, '4h', 2200, endTimeMs)]);
    if (d1.length >= 120) out.push({ symbol: s, d1, h4 });
  }
  return out;
}

type SimMode = 'uncoordinated' | 'dedup_ev_only' | 'coordinated';

function simulatePortfolio(bundles: CoinBundle[], mode: SimMode): {
  metrics: BacktestMetrics;
  counts: { pickedOver: number; blockedCorr: number; blockedCluster: number; slotCapped: number; dupOpened: number };
} {
  const bundleBySym = new Map<string, CoinBundle>();
  const closesBySym = new Map<string, number[]>();
  const e200BySym = new Map<string, number[]>();
  const idxBySymTime = new Map<string, Map<number, number>>();
  const timeSet = new Set<number>();

  for (const b of bundles) {
    bundleBySym.set(b.symbol, b);
    const cl = b.d1.map((x) => x.close);
    closesBySym.set(b.symbol, cl);
    e200BySym.set(b.symbol, ema(cl, 200));
    const mp = new Map<number, number>();
    b.d1.forEach((c, i) => { mp.set(c.time, i); timeSet.add(c.time); });
    idxBySymTime.set(b.symbol, mp);
  }
  const timeline = Array.from(timeSet).sort((a, b) => a - b);

  interface OpenPos {
    symbol: string;
    strategy: StratDef;
    entryTime: number;
    entryPrice: number;
    qty: number;
    notional: number;
    entryFee: number;
    entrySlip: number;
    stopPrice: number;
    high: number;
  }

  let cash = START_EQUITY;
  const open: OpenPos[] = [];
  const closed: Array<{ entryTime: number; exitTime: number; netPnlUsd: number; netPnlPct: number; feesUsd: number; slippageUsd: number; holdingHours: number }> = [];
  const counts = { pickedOver: 0, blockedCorr: 0, blockedCluster: 0, slotCapped: 0, dupOpened: 0 };

  for (const t of timeline) {
    // 1. Update & exit open positions
    for (let k = open.length - 1; k >= 0; k--) {
      const p = open[k];
      const idx = idxBySymTime.get(p.symbol)?.get(t);
      if (idx === undefined) continue;
      const b = bundleBySym.get(p.symbol)!;
      const cl = closesBySym.get(p.symbol)!;
      const bar = b.d1[idx];

      let rawExit: number | null = null;
      if (bar.low <= p.stopPrice) rawExit = p.stopPrice;
      else {
        if (bar.high > p.high) p.high = bar.high;
        const a = atrLast(b.d1.slice(Math.max(0, idx - 20), idx + 1), 14);
        const tr = p.high - a * 2.5;
        if (tr > p.stopPrice) p.stopPrice = tr;
        if (p.strategy.exit(b, idx, cl)) rawExit = bar.close;
      }

      if (rawExit !== null) {
        const fx = rawExit * (1 - SLIP_RATE);
        const ef = fx * p.qty * FEE_RATE;
        const net = (fx - p.entryPrice) * p.qty - p.entryFee - ef;
        cash += p.notional + (fx - p.entryPrice) * p.qty - ef;
        closed.push({
          entryTime: p.entryTime, exitTime: t, netPnlUsd: net, netPnlPct: (net / p.notional) * 100,
          feesUsd: p.entryFee + ef, slippageUsd: p.entrySlip + Math.abs(rawExit - fx) * p.qty,
          holdingHours: (t - p.entryTime) / 3600
        });
        open.splice(k, 1);
      }
    }

    // 2. Gather all day's candidate signals across all enabled strategies & coins
    const equity = cash + open.reduce((s, p) => {
      const idx = idxBySymTime.get(p.symbol)?.get(t);
      const px = idx !== undefined ? bundleBySym.get(p.symbol)!.d1[idx].close : p.entryPrice;
      return s + p.notional + (px - p.entryPrice) * p.qty;
    }, 0);

    type RichCand = PlannerCandidate & { strat: StratDef; bar: Candle; stopDist: number };
    const cands: RichCand[] = [];
    for (const b of bundles) {
      const idx = idxBySymTime.get(b.symbol)?.get(t);
      if (idx === undefined || idx < 85) continue;
      const cl = closesBySym.get(b.symbol)!;
      const e200 = e200BySym.get(b.symbol)!;
      const bar = b.d1[idx];
      const ind = computeIndicators(b.d1.slice(Math.max(0, idx - 120), idx + 1), {
        quoteVolume24h: bar.quoteVolume ?? bar.volume * bar.close,
        priceChange24h: idx > 0 ? ((bar.close - b.d1[idx - 1].close) / b.d1[idx - 1].close) * 100 : 0,
        spreadBps: 8
      });
      const kScore = ind ? scoreKrutons(ind, DEFAULT_KRUTONS_WEIGHTS, 'momentum_breakout').total : 55;
      for (const strat of STRATEGIES) {
        // In uncoordinated mode, each strategy only blocks duplicate (same symbol + same strategy)
        if (mode === 'uncoordinated' && open.some((p) => p.symbol === b.symbol && p.strategy.id === strat.id)) continue;
        // In coordinated mode, skip symbols already held by any strategy
        if (mode !== 'uncoordinated' && open.some((p) => p.symbol === b.symbol)) continue;
        const sig = strat.check(b, idx, cl, e200);
        if (!sig.enter || !Number.isFinite(sig.stopDist) || sig.stopDist <= 0) continue;
        const estNotional = Math.min(((equity * MAX_RISK_PCT) / sig.stopDist) * bar.close, equity * MAX_ALLOC_PCT);
        if (estNotional < 25) continue;
        cands.push({
          symbol: b.symbol,
          strategy: strat.id,
          side: 'long',
          backtestExpectancyPct: strat.expectancyPct,
          krutonsTotal: kScore,
          estimatedNotionalUsd: estNotional,
          evScore: computeEvScore(strat.expectancyPct, kScore),
          strat,
          bar,
          stopDist: sig.stopDist
        });
      }
    }
    if (cands.length === 0) continue;

    let toOpen: RichCand[] = [];
    if (mode === 'uncoordinated') {
      // First-come first-served up to 5 slots, allowing multiple strategies on the SAME coin!
      const slots = Math.max(0, MAX_CONCURRENT - open.length);
      toOpen = cands.slice(0, slots);
      const seenSyms = new Set(open.map((p) => p.symbol));
      for (const c of toOpen) {
        if (seenSyms.has(c.symbol)) counts.dupOpened++;
        seenSyms.add(c.symbol);
      }
      counts.slotCapped += Math.max(0, cands.length - toOpen.length);
    } else {
      const res = coordinateCandidates({
        candidates: cands,
        openPositions: open.map((p) => ({ symbol: p.symbol, side: 'long' as const, notionalUsd: p.notional })),
        maxConcurrentPositions: MAX_CONCURRENT,
        equityUsd: equity,
        getD1Candles: (sym) => {
          const b = bundleBySym.get(sym);
          const idx = idxBySymTime.get(sym)?.get(t);
          if (!b || idx === undefined) return [];
          return b.d1.slice(0, idx + 1);
        },
        correlationLimit: mode === 'coordinated' ? 0.8 : 99,
        clusterCorrelationThreshold: mode === 'coordinated' ? 0.7 : 99,
        maxClusterExposurePct: mode === 'coordinated' ? 35 : 999
      });
      toOpen = res.selected;
      for (const d of res.decisions) {
        if (d.action === 'picked_over') counts.pickedOver++;
        else if (d.action === 'blocked_correlation') counts.blockedCorr++;
        else if (d.action === 'blocked_cluster_cap') counts.blockedCluster++;
        else if (d.action === 'slot_capped') counts.slotCapped++;
      }
    }

    for (const c of toOpen) {
      const notional = Math.min(c.estimatedNotionalUsd, cash * 0.96);
      if (notional < 25) continue;
      const fe = c.bar.close * (1 + SLIP_RATE);
      const qty = notional / fe;
      const entryFee = notional * FEE_RATE;
      if (cash < notional + entryFee) continue;
      cash -= notional + entryFee;
      open.push({
        symbol: c.symbol, strategy: c.strat, entryTime: t, entryPrice: fe, qty, notional,
        entryFee, entrySlip: Math.abs(fe - c.bar.close) * qty, stopPrice: fe - c.stopDist, high: c.bar.high
      });
    }
  }

  return { metrics: computeMetrics(closed, START_EQUITY), counts };
}

async function main(): Promise<void> {
  console.log('[planner-bt] Loading 36 coin bundles...');
  const [pB, ohB, fhB] = await Promise.all([
    loadBundles(PRIMARY_COINS),
    loadBundles(OLD_HOLDOUT_COINS),
    loadBundles(FRESH_COINS, FRESH_END_MS)
  ]);

  const universes = [
    { name: 'Primary 12', bundles: pB },
    { name: 'Old Holdout 12', bundles: ohB },
    { name: 'Fresh 2022-24 12', bundles: fhB }
  ];

  const out: Record<string, Record<SimMode, ReturnType<typeof simulatePortfolio>>> = {};
  for (const u of universes) {
    console.log(`\n=== ${u.name} ===`);
    out[u.name] = {
      uncoordinated: simulatePortfolio(u.bundles, 'uncoordinated'),
      dedup_ev_only: simulatePortfolio(u.bundles, 'dedup_ev_only'),
      coordinated: simulatePortfolio(u.bundles, 'coordinated')
    };
    for (const mode of ['uncoordinated', 'dedup_ev_only', 'coordinated'] as SimMode[]) {
      const r = out[u.name][mode];
      const m = r.metrics;
      console.log(`  ${mode.padEnd(14)}: ${m.trades}t | Ret ${m.totalReturnPct >= 0 ? '+' : ''}${m.totalReturnPct.toFixed(2)}% ($${m.totalReturnUsd.toFixed(0)}) | Exp ${m.expectancyPct >= 0 ? '+' : ''}${m.expectancyPct.toFixed(2)}% | PF ${m.profitFactor.toFixed(2)} | DD ${m.maxDrawdownPct.toFixed(2)}% | counts=${JSON.stringify(r.counts)}`);
    }
  }

  const outPath = path.resolve(process.cwd(), 'data/planner_bt_results.json');
  fs.writeFileSync(outPath, JSON.stringify({ runAt: new Date().toISOString(), results: out }, null, 2));
  console.log(`\n[planner-bt] Saved ${outPath}`);
}

main().catch((e) => { console.error('[planner-bt] Fatal:', e); process.exit(1); });
