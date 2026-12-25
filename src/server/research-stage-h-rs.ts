import fs from 'fs';
import path from 'path';
import readline from 'readline';
import zlib from 'zlib';
import type { Candle } from '../shared/types';
import {
  classifyStage3Regime,
  makeCellKey,
  REGIME_THRESHOLDS,
  type CellKey,
  type CoinTier,
  type Stage3Regime
} from './classification';
import { round, smaLast } from './indicators';
import { coordinateCandidates, PLANNER_DEFAULTS, type PlannerCandidate } from './planner';
import type { SimCoinBundle } from './portfolio-sim';

// =====================================================================
// STAGE H — DOT'S FINAL BOUNDED RS ROTATION ROUND (ONE PASS, NO TUNING)
// Pre-registered variants (611 coins, PIT monthly tiers, delisted incl,
// 201/201 actual perp funding, 5-slot, cash check, 30d corr guard,
// continuous daily MTM DD, 0.1% fee + 10 bps slip/side):
//   - rs_orig       : original rs_r9_fix6_top2 baseline
//   - rs_1          : >=180 completed days + trailing 30d med QV top quartile
//   - rs_2          : (ln(P[t-1]/P[t-29]) - ln(BTC[t-1]/BTC[t-29])) / 28d vol
//   - rs_3          : absolute momentum (close>SMA100 && 28d ret>0; 1->1, 0->cash)
//   - rs_4          : hold hysteresis (keep while top 10% eligible, fill vacancies)
//   - rs_5          : breadth (>55% eligible > SMA50 && BTC>SMA200 else block new)
//   - rs_combo_1_3  : single pre-registered combo RS-1 + RS-3
//   - rs_random_top2: seeded random eligible Top-2 control (same timing/risk)
// =====================================================================

const FEE_RATE = 0.001;
const SLIP_RATE = 0.001;
const START_EQUITY = 10_000;
const SLOT_ALLOC_PCT = 12.5;
const MAX_CONCURRENT = 5;
const MAX_DAILY_LOSS_PCT = 5;
const MAX_DD_KILL_PCT = 15;
const FRESH_2426_SEC = Math.floor(Date.parse('2024-01-01T00:00:00Z') / 1000);

const STAGE_A_DIR = path.resolve(process.cwd(), 'data/stage_a');
const STAGE_B_DIR = path.resolve(process.cwd(), 'data/stage_b');
const STAGE_H_DIR = path.resolve(process.cwd(), 'data/stage_h');
const OUT_JSON = path.join(STAGE_H_DIR, 'rs_final_round_results.json');

type BarTuple = [number, number, number, number, number, number, number];
type RsVariantId =
  | 'rs_orig'
  | 'rs_1'
  | 'rs_2'
  | 'rs_3'
  | 'rs_4'
  | 'rs_5'
  | 'rs_combo_1_3'
  | 'rs_random_top2';

interface RsTrade {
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
  isInSample: boolean;
}

function isoDate(tSec: number): string {
  return new Date(tSec * 1000).toISOString().slice(0, 10);
}

function median(vals: number[]): number {
  if (!vals.length) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// Deterministic Mulberry32 PRNG for random control
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function realizedVol28(closes: number[], endIdx: number): number {
  // Completed log returns ending at endIdx (uses endIdx-28 .. endIdx)
  if (endIdx < 28) return 0;
  const rets: number[] = [];
  for (let k = endIdx - 27; k <= endIdx; k++) {
    const prev = closes[k - 1];
    const cur = closes[k];
    if (prev > 0 && cur > 0) rets.push(Math.log(cur / prev));
  }
  if (rets.length < 20) return 0;
  const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
  const variance = rets.reduce((s, x) => s + (x - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(variance);
}

async function readNdjsonGz<T>(filePath: string, onLine: (obj: T) => void): Promise<void> {
  const rs = fs.createReadStream(filePath);
  const gz = zlib.createGunzip();
  const rl = readline.createInterface({ input: rs.pipe(gz), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    onLine(JSON.parse(line) as T);
  }
}

function runVariant(params: {
  id: RsVariantId;
  bundles: SimCoinBundle[];
  btcD1: Candle[];
  enforceKillSwitch: boolean;
  seed?: number;
}) {
  const { id, bundles, btcD1, enforceKillSwitch } = params;
  const rng = mulberry32(params.seed ?? 20261223);
  const allowedTiers = new Set<CoinTier>(['mid', 'low_cap']);

  const bundleBySym = new Map<string, SimCoinBundle>();
  const closesBySym = new Map<string, number[]>();
  const qvBySym = new Map<string, number[]>();
  const timeSet = new Set<number>();

  for (const b of bundles) {
    bundleBySym.set(b.symbol, b);
    closesBySym.set(b.symbol, b.d1.map((c) => c.close));
    qvBySym.set(b.symbol, b.d1.map((c) => c.quoteVolume ?? 0));
    for (const c of b.d1) timeSet.add(c.time);
  }
  const timeline = Array.from(timeSet).sort((a, b) => a - b);
  const splitIdx = Math.floor(timeline.length * 0.65);

  const btcCl = btcD1.map((c) => c.close);
  const btcIdxByTime = new Map<number, number>();
  const btcAboveSma200 = new Map<number, boolean>();
  for (let i = 0; i < btcD1.length; i++) {
    btcIdxByTime.set(btcD1[i].time, i);
    if (i >= 199) btcAboveSma200.set(btcD1[i].time, btcCl[i] > smaLast(btcCl.slice(i - 199, i + 1), 200));
  }

  interface OpenPos {
    symbol: string;
    bundle: SimCoinBundle;
    cell: CellKey;
    entryTime: number;
    entryPrice: number;
    qty: number;
    notional: number;
    entryFee: number;
    lastClose: number;
    fundingAccruedUsd: number;
    isInSample: boolean;
  }

  const open = new Map<string, OpenPos>();
  const trades: RsTrade[] = [];
  let cash = START_EQUITY;
  let equity = START_EQUITY;
  let peakEquity = START_EQUITY;
  let maxMtmDd = 0;
  let closedEq = START_EQUITY;
  let closedPeak = START_EQUITY;
  let maxClosedDd = 0;
  let killTriggered = false;
  let killDate: string | null = null;
  let killDdPct: number | null = null;
  let lastRebIdx = -999;
  let skippedByCorr = 0;
  let skippedByClus = 0;
  let skippedByBreadth = 0;
  let singleQualDays = 0;
  let zeroQualDays = 0;

  const markEquity = (t: number): number => {
    let pv = 0;
    for (const p of open.values()) {
      const idx = p.bundle.barIdxByTime.get(t);
      if (idx !== undefined) p.lastClose = p.bundle.d1[idx].close;
      pv += p.qty * p.lastClose - p.fundingAccruedUsd;
    }
    return cash + pv;
  };

  const closePos = (p: OpenPos, t: number, rawExit: number, reason: string) => {
    const fx = rawExit * (1 - SLIP_RATE);
    const exNot = fx * p.qty;
    const exFee = exNot * FEE_RATE;
    const net = (fx - p.entryPrice) * p.qty - p.entryFee - exFee - p.fundingAccruedUsd;
    cash += exNot - exFee - p.fundingAccruedUsd;
    trades.push({
      symbol: p.symbol,
      venue: p.bundle.venue,
      cell: p.cell,
      entryTime: p.entryTime,
      exitTime: t,
      exitReason: reason,
      notional: p.notional,
      fundingUsd: p.fundingAccruedUsd,
      netPnlUsd: net,
      netPnlPct: p.notional > 0 ? (net / p.notional) * 100 : 0,
      isInSample: p.isInSample
    });
    closedEq += net;
    if (closedEq > closedPeak) closedPeak = closedEq;
    const cDd = closedPeak > 0 ? ((closedPeak - closedEq) / closedPeak) * 100 : 0;
    if (cDd > maxClosedDd) maxClosedDd = cDd;
    open.delete(p.symbol);
  };

  for (let ti = 0; ti < timeline.length; ti++) {
    const t = timeline[ti];
    const dateStr = isoDate(t);
    const ym = dateStr.slice(0, 7);
    const dayStartEq = equity;

    // Daily perp funding accrual
    for (const p of open.values()) {
      if (p.bundle.venue === 'perp' && p.entryTime < t) {
        const rate = p.bundle.fundingDaily.get(dateStr);
        if (rate !== undefined) p.fundingAccruedUsd += p.notional * rate;
      }
      const idx = p.bundle.barIdxByTime.get(t);
      if (idx !== undefined) p.lastClose = p.bundle.d1[idx].close;
    }

    // Continuous daily MTM equity & DD
    equity = markEquity(t);
    if (equity > peakEquity) peakEquity = equity;
    const ddPct = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0;
    if (ddPct > maxMtmDd) maxMtmDd = ddPct;
    const dailyPct = dayStartEq > 0 ? ((equity - dayStartEq) / dayStartEq) * 100 : 0;
    const pausedToday = dailyPct <= -MAX_DAILY_LOSS_PCT;

    if (enforceKillSwitch && !killTriggered && ddPct >= MAX_DD_KILL_PCT) {
      killTriggered = true;
      killDate = dateStr;
      killDdPct = round(ddPct, 2);
      for (const p of Array.from(open.values())) closePos(p, t, p.lastClose, 'kill_switch');
      equity = cash;
    }
    if (killTriggered || pausedToday) continue;

    if (ti - lastRebIdx < 7 || ti < 30) continue;
    lastRebIdx = ti;

    const btcRiskOn = btcAboveSma200.get(t) === true;
    const tp14 = timeline[ti - 14];
    const btcIdx = btcIdxByTime.get(t);

    // Step A: Build base eligible pool (mid/low_cap, has bar on t)
    interface Elig {
      bundle: SimCoinBundle;
      idx: number;
      close: number;
      tier: CoinTier;
      cell: CellKey;
      medQv30: number;
      ret14: number;
      ret28: number;
      score: number;
      aboveSma50: boolean;
      aboveSma100: boolean;
    }
    const basePool: Elig[] = [];
    for (const b of bundles) {
      const zIdx = b.barIdxByTime.get(t);
      if (zIdx === undefined) continue;
      const tier = b.tierByYm.get(ym) ?? 'low_cap';
      if (!allowedTiers.has(tier)) continue;
      const cl = closesBySym.get(b.symbol)!;
      const qv = qvBySym.get(b.symbol)!;
      const zClose = cl[zIdx];
      if (zClose <= 0) continue;

      const a14Idx = b.barIdxByTime.get(tp14);
      const ret14 = a14Idx !== undefined && cl[a14Idx] > 0 ? (zClose - cl[a14Idx]) / cl[a14Idx] : -1;
      const ret28 = zIdx >= 28 && cl[zIdx - 28] > 0 ? (zClose - cl[zIdx - 28]) / cl[zIdx - 28] : -1;
      const medQv30 = zIdx >= 30 ? median(qv.slice(zIdx - 30, zIdx)) : 0;
      const aboveSma50 = zIdx >= 49 && zClose > smaLast(cl.slice(zIdx - 49, zIdx + 1), 50);
      const aboveSma100 = zIdx >= 99 && zClose > smaLast(cl.slice(zIdx - 99, zIdx + 1), 100);

      // RS-2 completed-bar risk-adjusted excess log return (strictly excl. latest day t)
      let rs2Score = -Infinity;
      if (zIdx >= 29 && btcIdx !== undefined && btcIdx >= 29) {
        const p1 = cl[zIdx - 1];
        const p29 = cl[zIdx - 29];
        const b1 = btcCl[btcIdx - 1];
        const b29 = btcCl[btcIdx - 29];
        const rvol = realizedVol28(cl, zIdx - 1);
        if (p1 > 0 && p29 > 0 && b1 > 0 && b29 > 0 && rvol > 0) {
          rs2Score = (Math.log(p1 / p29) - Math.log(b1 / b29)) / rvol;
        }
      }

      const regime = b.regimeByIdx[zIdx] ?? 'ranging';
      basePool.push({
        bundle: b,
        idx: zIdx,
        close: zClose,
        tier,
        cell: makeCellKey(tier, regime),
        medQv30,
        ret14,
        ret28,
        score: id === 'rs_2' ? rs2Score : ret14,
        aboveSma50,
        aboveSma100
      });
    }

    // Apply RS-1 liquidity/age filter if applicable
    let eligible = basePool;
    if (id === 'rs_1' || id === 'rs_combo_1_3') {
      const aged = basePool.filter((e) => e.idx >= 180);
      if (aged.length >= 4) {
        const qvs = aged.map((e) => e.medQv30).sort((a, b) => a - b);
        const q75 = qvs[Math.floor(qvs.length * 0.75)] ?? 0;
        eligible = aged.filter((e) => e.medQv30 >= q75 && q75 > 0);
      } else {
        eligible = [];
      }
    }

    // RS-5 breadth calculation across eligible pool
    const breadthPct =
      eligible.length > 0 ? eligible.filter((e) => e.aboveSma50).length / eligible.length : 0;
    const blockNewByBreadth = id === 'rs_5' && (!btcRiskOn || breadthPct <= 0.55);

    // Filter qualifiers per variant
    let ranked: Elig[] = [];
    if (btcRiskOn) {
      if (id === 'rs_3' || id === 'rs_combo_1_3') {
        ranked = eligible.filter((e) => e.aboveSma100 && e.ret28 > 0 && e.ret14 > 0);
        ranked.sort((a, b) => b.ret14 - a.ret14);
        if (ranked.length === 1) singleQualDays++;
        else if (ranked.length === 0) zeroQualDays++;
      } else if (id === 'rs_2') {
        ranked = eligible.filter((e) => Number.isFinite(e.score) && e.score > 0);
        ranked.sort((a, b) => b.score - a.score);
      } else if (id === 'rs_random_top2') {
        ranked = eligible.filter((e) => e.ret14 > 0);
        // Fisher-Yates deterministic shuffle
        for (let k = ranked.length - 1; k > 0; k--) {
          const j = Math.floor(rng() * (k + 1));
          const tmp = ranked[k];
          ranked[k] = ranked[j];
          ranked[j] = tmp;
        }
      } else {
        ranked = eligible.filter((e) => e.ret14 > 0);
        ranked.sort((a, b) => b.ret14 - a.ret14);
      }
    }

    // Determine target holdings (RS-4 keeps existing holdings in top 10% eligible!)
    let targetList: Elig[] = [];
    if (!btcRiskOn) {
      targetList = [];
    } else if (id === 'rs_4') {
      const top10Cut = Math.max(1, Math.ceil(eligible.length * 0.1));
      const top10Syms = new Set(ranked.slice(0, top10Cut).map((e) => e.bundle.symbol));
      const keptSyms = new Set<string>();
      for (const sym of open.keys()) {
        if (top10Syms.has(sym)) {
          const found = ranked.find((e) => e.bundle.symbol === sym);
          if (found) {
            targetList.push(found);
            keptSyms.add(sym);
          }
        }
      }
      for (const e of ranked) {
        if (targetList.length >= 2) break;
        if (keptSyms.has(e.bundle.symbol)) continue;
        targetList.push(e);
      }
    } else {
      targetList = ranked.slice(0, 2);
    }

    const targetSyms = new Set(targetList.map((e) => e.bundle.symbol));
    for (const p of Array.from(open.values())) {
      if (!targetSyms.has(p.symbol)) closePos(p, t, p.lastClose, 'time_stop');
    }

    if (blockNewByBreadth) {
      if (targetList.some((e) => !open.has(e.bundle.symbol))) skippedByBreadth++;
      continue;
    }

    // Coordinate new entries via planner.ts verbatim (30d corr guard >0.80 + 35% cluster cap)
    const newCands = targetList.filter((e) => !open.has(e.bundle.symbol));
    if (newCands.length === 0) continue;

    const eqNow = markEquity(t);
    const estSlot = Math.min(eqNow * (SLOT_ALLOC_PCT / 100), cash * 0.96);
    const plannerCands: Array<PlannerCandidate & { payload: Elig }> = newCands.map((e) => ({
      symbol: e.bundle.symbol,
      strategy: 'rs_r9_fix6_top2',
      side: 'long',
      backtestExpectancyPct: 5.0,
      krutonsTotal: Number.isFinite(e.score) ? Math.max(1, e.score * 100) : 50,
      estimatedNotionalUsd: estSlot,
      evScore: Number.isFinite(e.score) ? e.score : 0,
      payload: e
    }));

    const coord = coordinateCandidates({
      candidates: plannerCands,
      openPositions: Array.from(open.values()).map((p) => ({ symbol: p.symbol, side: 'long', notionalUsd: p.notional })),
      maxConcurrentPositions: MAX_CONCURRENT,
      equityUsd: eqNow,
      getD1Candles: (sym) => {
        const b = bundleBySym.get(sym);
        const iEnd = b?.barIdxByTime.get(t);
        if (!b || iEnd === undefined) return [];
        return b.d1.slice(Math.max(0, iEnd - 35), iEnd + 1);
      },
      correlationLimit: PLANNER_DEFAULTS.correlationLimit,
      clusterCorrelationThreshold: PLANNER_DEFAULTS.clusterCorrelationThreshold,
      maxClusterExposurePct: PLANNER_DEFAULTS.maxClusterExposurePct,
      now: t * 1000
    });

    for (const d of coord.decisions) {
      if (d.action === 'blocked_correlation') skippedByCorr++;
      else if (d.action === 'blocked_cluster_cap') skippedByClus++;
    }

    for (const pick of coord.selected) {
      const e = pick.payload;
      if (open.size >= MAX_CONCURRENT) break;
      const curEq = markEquity(t);
      const notional = Math.min(curEq * (SLOT_ALLOC_PCT / 100), cash * 0.96);
      if (notional < 25) continue;
      const fee = notional * FEE_RATE;
      if (cash < notional + fee) continue;
      const fe = e.close * (1 + SLIP_RATE);
      const qty = notional / fe;
      cash -= notional + fee;
      open.set(e.bundle.symbol, {
        symbol: e.bundle.symbol,
        bundle: e.bundle,
        cell: e.cell,
        entryTime: t,
        entryPrice: fe,
        qty,
        notional,
        entryFee: fee,
        lastClose: e.close,
        fundingAccruedUsd: 0,
        isInSample: ti < splitIdx
      });
    }
  }

  if (timeline.length > 0) equity = markEquity(timeline[timeline.length - 1]);

  // Concentration & metrics
  const byCoin = new Map<string, number>();
  for (const tr of trades) byCoin.set(tr.symbol, (byCoin.get(tr.symbol) ?? 0) + tr.netPnlUsd);
  const topCoin = Array.from(byCoin.entries()).sort((a, b) => b[1] - a[1])[0] ?? null;
  const totalNetUsd = round(trades.reduce((s, x) => s + x.netPnlUsd, 0), 2);
  const exTop1NetUsd = topCoin ? round(totalNetUsd - topCoin[1], 2) : totalNetUsd;

  const wins = trades.filter((x) => x.netPnlUsd > 0);
  const losses = trades.filter((x) => x.netPnlUsd < 0);
  const gw = wins.reduce((s, x) => s + x.netPnlUsd, 0);
  const gl = Math.abs(losses.reduce((s, x) => s + x.netPnlUsd, 0));
  const avgExp = (arr: RsTrade[]) => (arr.length ? round(arr.reduce((s, x) => s + x.netPnlPct, 0) / arr.length, 3) : 0);

  const isArr = trades.filter((x) => x.isInSample);
  const oosArr = trades.filter((x) => !x.isInSample);
  const fArr = trades.filter((x) => x.entryTime >= FRESH_2426_SEC);

  // 3 chronological WF folds
  let wfPassed = 0;
  const folds: Array<{ fold: number; trades: number; expPct: number; positive: boolean }> = [];
  if (trades.length >= 3) {
    const sorted = [...trades].sort((a, b) => a.exitTime - b.exitTime);
    const minT = sorted[0].exitTime;
    const span = Math.max(1, sorted[sorted.length - 1].exitTime - minT);
    for (let f = 0; f < 3; f++) {
      const s = minT + (span * f) / 3;
      const e = minT + (span * (f + 1)) / 3;
      const sl = sorted.filter((x) => (f === 2 ? x.exitTime >= s && x.exitTime <= e : x.exitTime >= s && x.exitTime < e));
      const ep = avgExp(sl);
      const pos = sl.length > 0 && ep > 0;
      if (pos) wfPassed++;
      folds.push({ fold: f + 1, trades: sl.length, expPct: ep, positive: pos });
    }
  }

  const expPct = avgExp(trades);
  const pf = gl > 0 ? round(gw / gl, 2) : gw > 0 ? 99 : 0;
  const isExpPct = avgExp(isArr);
  const oosExpPct = avgExp(oosArr);
  const fresh2426ExpPct = avgExp(fArr);

  const valid = trades.length >= 20;
  const passed =
    valid &&
    expPct > 0 &&
    pf > 1 &&
    isArr.length > 0 &&
    isExpPct > 0 &&
    oosArr.length > 0 &&
    oosExpPct > 0 &&
    fArr.length > 0 &&
    fresh2426ExpPct > 0;
  const verdict: 'PASS' | 'FAIL' | 'INSUFFICIENT_DATA' = !valid ? 'INSUFFICIENT_DATA' : passed ? 'PASS' : 'FAIL';

  return {
    id,
    trades: trades.length,
    winRatePct: trades.length ? round((wins.length / trades.length) * 100, 1) : 0,
    finalEquity: round(equity, 2),
    totalReturnPct: round(((equity - START_EQUITY) / START_EQUITY) * 100, 2),
    totalNetUsd,
    top1Symbol: topCoin?.[0] ?? null,
    top1NetUsd: topCoin ? round(topCoin[1], 2) : 0,
    exTop1NetUsd,
    fundingUsd: round(trades.reduce((s, x) => s + x.fundingUsd, 0), 2),
    expPct,
    pf,
    maxMtmDdPct: round(maxMtmDd, 2),
    maxClosedDdPct: round(maxClosedDd, 2),
    isTrades: isArr.length,
    isExpPct,
    oosTrades: oosArr.length,
    oosExpPct,
    fresh2426Trades: fArr.length,
    fresh2426ExpPct,
    wfPassed,
    folds,
    killSwitchTriggered: killTriggered,
    killSwitchDate: killDate,
    killSwitchDdPct: killDdPct,
    skippedByCorr,
    skippedByClus,
    skippedByBreadth,
    singleQualDays,
    zeroQualDays,
    verdict
  };
}

async function main(): Promise<void> {
  fs.mkdirSync(STAGE_H_DIR, { recursive: true });
  const t0 = Date.now();

  const manifest = JSON.parse(fs.readFileSync(path.join(STAGE_A_DIR, 'manifest.json'), 'utf8')) as {
    pairs: Array<{ symbol: string; canonicalVenue: 'spot' | 'perp' | null; passedFilter: boolean; isDelistedOnCanonical: boolean }>;
  };
  const survivors = manifest.pairs.filter((p) => p.passedFilter && p.canonicalVenue);
  const wantSpot = new Set(survivors.filter((p) => p.canonicalVenue === 'spot').map((p) => p.symbol));
  const wantPerp = new Set(survivors.filter((p) => p.canonicalVenue === 'perp').map((p) => p.symbol));

  const candleMap = new Map<string, Candle[]>();
  const toCandle = (t: BarTuple): Candle => ({
    time: t[0], open: t[1], high: t[2], low: t[3], close: t[4], volume: t[5], quoteVolume: t[6], closed: true
  });
  await readNdjsonGz<{ symbol: string; candles: BarTuple[] }>(path.join(STAGE_A_DIR, 'spot_d1.ndjson.gz'), (r) => {
    if (wantSpot.has(r.symbol)) candleMap.set(r.symbol, r.candles.map(toCandle));
  });
  await readNdjsonGz<{ symbol: string; candles: BarTuple[] }>(path.join(STAGE_A_DIR, 'perp_d1.ndjson.gz'), (r) => {
    if (wantPerp.has(r.symbol)) candleMap.set(r.symbol, r.candles.map(toCandle));
  });

  const pitMap = new Map<string, Map<string, CoinTier>>();
  await readNdjsonGz<{ symbol: string; months: Array<{ ym: string; tier: CoinTier }> }>(
    path.join(STAGE_B_DIR, 'pit_tiers_monthly.ndjson.gz'),
    (r) => {
      const m = new Map<string, CoinTier>();
      for (const x of r.months) m.set(x.ym, x.tier);
      pitMap.set(r.symbol, m);
    }
  );

  const fundingMap = new Map<string, Map<string, number>>();
  await readNdjsonGz<{ symbol: string; daily: Record<string, { sumRate: number }> }>(
    path.join(STAGE_A_DIR, 'perp_only_funding_daily.ndjson.gz'),
    (r) => {
      const dm = new Map<string, number>();
      for (const [day, agg] of Object.entries(r.daily)) dm.set(day, agg.sumRate);
      fundingMap.set(r.symbol, dm);
    }
  );

  const bundles: SimCoinBundle[] = [];
  for (const p of survivors) {
    const d1 = candleMap.get(p.symbol) ?? [];
    if (d1.length === 0) continue;
    const barIdxByTime = new Map<number, number>();
    const regimeByIdx = new Array<Stage3Regime>(d1.length);
    for (let i = 0; i < d1.length; i++) {
      barIdxByTime.set(d1[i].time, i);
      regimeByIdx[i] = i < REGIME_THRESHOLDS.emaPeriod ? 'ranging' : classifyStage3Regime(d1.slice(Math.max(0, i - 260), i + 1)).regime;
    }
    bundles.push({
      symbol: p.symbol,
      venue: p.canonicalVenue!,
      isDelisted: p.isDelistedOnCanonical,
      d1,
      barIdxByTime,
      regimeByIdx,
      tierByYm: pitMap.get(p.symbol) ?? new Map(),
      fundingDaily: fundingMap.get(p.symbol) ?? new Map()
    });
  }
  const btcD1 = bundles.find((b) => b.symbol === 'BTCUSDT')!.d1;

  const variants: Array<{ id: RsVariantId; desc: string }> = [
    { id: 'rs_orig', desc: 'Original rs_r9_fix6_top2 (14d raw ret, Top-2, weekly, BTC>SMA200, mid/low)' },
    { id: 'rs_1', desc: 'RS-1: >=180 completed days + trailing 30d median USDT vol top quartile' },
    { id: 'rs_2', desc: 'RS-2: (ln(P[t-1]/P[t-29])-ln(BTC[t-1]/BTC[t-29]))/28d realized vol (excl. day t)' },
    { id: 'rs_3', desc: 'RS-3: Absolute momentum (close>SMA100 && 28d ret>0; 1->1, 0->cash)' },
    { id: 'rs_4', desc: 'RS-4: Hold hysteresis (keep while top 10% eligible, fill vacancies weekly)' },
    { id: 'rs_5', desc: 'RS-5: Breadth >55% eligible >SMA50 + BTC>SMA200 else block new entries' },
    { id: 'rs_combo_1_3', desc: 'Combo: RS-1 + RS-3 (pre-registered)' },
    { id: 'rs_random_top2', desc: 'Control: Random eligible Top-2 (seed 20261223, same timing/risk)' }
  ];

  const results: Record<string, any> = {};
  console.log('=== STAGE H: DOT FINAL BOUNDED RS ROUND (611 COINS, PIT, FUNDING, 5-SLOT, CORR GUARD, MTM DD) ===');
  for (const v of variants) {
    const killOn = runVariant({ id: v.id, bundles, btcD1, enforceKillSwitch: true });
    const killOff = runVariant({ id: v.id, bundles, btcD1, enforceKillSwitch: false });
    results[v.id] = { desc: v.desc, killOn, killOff };
    console.log(
      `\n[${v.id}] ${v.desc}\n  KILL=ON  | ${killOn.trades}t | eq $${killOn.finalEquity} | exp ${killOn.expPct}% | PF ${killOn.pf} | MTM-DD ${killOn.maxMtmDdPct}% (closed ${killOn.maxClosedDdPct}%) | kill=${killOn.killSwitchTriggered}${killOn.killSwitchDate ? ` (${killOn.killSwitchDate} @ ${killOn.killSwitchDdPct}%)` : ''} | ${killOn.verdict}\n  KILL=OFF | ${killOff.trades}t | eq $${killOff.finalEquity} (${killOff.totalReturnPct >= 0 ? '+' : ''}${killOff.totalReturnPct}%) | exp ${killOff.expPct}% | PF ${killOff.pf} | MTM-DD ${killOff.maxMtmDdPct}% | IS ${killOff.isExpPct}% / OOS ${killOff.oosExpPct}% / F24-26 ${killOff.fresh2426ExpPct}% | WF ${killOff.wfPassed}/3 | exTop1 $${killOff.exTop1NetUsd} (${killOff.top1Symbol}) | fund $${killOff.fundingUsd} | ${killOff.verdict}`
    );
  }

  // Extra 5-seed robustness check on random control (KILL=OFF)
  const randSeeds = [101, 202, 303, 404, 505].map((seed) => {
    const r = runVariant({ id: 'rs_random_top2', bundles, btcD1, enforceKillSwitch: false, seed });
    return { seed, trades: r.trades, finalEquity: r.finalEquity, expPct: r.expPct, pf: r.pf, maxMtmDdPct: r.maxMtmDdPct };
  });
  console.log('\nRandom Top-2 5-seed context (KILL=OFF):', JSON.stringify(randSeeds));

  const elapsedSec = round((Date.now() - t0) / 1000, 1);
  fs.writeFileSync(
    OUT_JSON,
    JSON.stringify(
      {
        stage: 'Stage H — Dot Final Bounded RS Round',
        runAt: new Date().toISOString(),
        elapsedSeconds: elapsedSec,
        researchOnly: true,
        universeCount: bundles.length,
        validityRule: '80+ coins AND 20+ trades per variant to judge; below that INSUFFICIENT_DATA.',
        results,
        random5SeedContext: randSeeds
      },
      null,
      2
    )
  );
  console.log(`\n[stage-h-rs] Saved to ${OUT_JSON} in ${elapsedSec}s`);
}

main().catch((err) => {
  console.error('[stage-h-rs] Fatal:', err);
  process.exit(1);
});
