import fs from 'fs';
import path from 'path';
import type { BacktestMetrics, Candle } from '../shared/types';
import { computeMetrics } from './backtester';
import { round, smaLast } from './indicators';

const FEE_RATE = 0.001; // 0.1% per side (LOCKED)
const SLIP_RATE = 0.001; // 10 bps per side (LOCKED)
const START_EQUITY = 10_000;
const MAX_ALLOC_PCT = 0.25;
const TOP_N = 2;
const LB_DAYS = 14;
const REB_DAYS = 7;

// Trade evaluation strictly starts 2024-01-01T00:00:00Z.
// BTC warmup starts 2023-06-01 purely so SMA200 is defined on 2024-01-01 (no pre-2024 trades ever).
const BTC_WARMUP_MS = Date.parse('2023-06-01T00:00:00Z');
const EVAL_START_MS = Date.parse('2024-01-01T00:00:00Z');
const EVAL_START_SEC = Math.floor(EVAL_START_MS / 1000);

type CoinTier = 'major' | 'mid' | 'low_cap';

interface CoinMeta {
  symbol: string;
  tier: CoinTier;
}

interface CoinBundle {
  meta: CoinMeta;
  d1: Candle[];
}

interface TradeRec {
  symbol: string;
  tier: CoinTier;
  entryTime: number;
  exitTime: number;
  entryYear: number;
  netPnlUsd: number;
  netPnlPct: number;
  feesUsd: number;
  slippageUsd: number;
  holdingHours: number;
  isInSample: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchD1Since(symbol: string, startMs: number): Promise<Candle[]> {
  const out: Candle[] = [];
  let startTime = startMs;
  let guard = 0;
  while (guard < 3) {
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
        out.push({
          time: Math.floor(Number(x[0]) / 1000),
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
  for (const c of out) if (Number.isFinite(c.time) && c.close > 0) m.set(c.time, c);
  return Array.from(m.values()).sort((a, b) => a.time - b.time);
}

function runTop2Rotation(
  bundles: CoinBundle[],
  btcD1: Candle[],
  allowedTiers: Set<CoinTier>
): TradeRec[] {
  const btcCl = btcD1.map((c) => c.close);
  const btc200 = new Map<number, boolean>();
  for (let i = 200; i < btcD1.length; i++) {
    btc200.set(btcD1[i].time, btcCl[i] > smaLast(btcCl.slice(i - 199, i + 1), 200));
  }

  const timeSet = new Set<number>();
  const tierMap = new Map<string, CoinTier>();
  const closeMap = new Map<string, Map<number, number>>();
  for (const b of bundles) {
    tierMap.set(b.meta.symbol, b.meta.tier);
    const mp = new Map<number, number>();
    for (const c of b.d1) {
      mp.set(c.time, c.close);
      if (c.time >= EVAL_START_SEC && btc200.has(c.time)) timeSet.add(c.time);
    }
    closeMap.set(b.meta.symbol, mp);
  }

  const tl = Array.from(timeSet).sort((a, b) => a - b);
  const warmup = LB_DAYS; // pre-2024 warmup bars in closeMap allow trading immediately on/after day 14 of 2024
  const splitIdx = warmup + Math.floor((tl.length - warmup) * 0.65);
  const slot = (START_EQUITY * MAX_ALLOC_PCT) / TOP_N; // 12.5% each

  interface OpenPos {
    sym: string;
    tier: CoinTier;
    entryTime: number;
    entryPrice: number;
    qty: number;
    fee: number;
    slip: number;
    isIS: boolean;
  }
  const open = new Map<string, OpenPos>();
  const trades: TradeRec[] = [];

  for (let i = warmup; i < tl.length; i += REB_DAYS) {
    const t = tl[i];
    const tp = tl[i - LB_DAYS];
    if (t < EVAL_START_SEC) continue;

    const targetSyms: string[] = [];
    if (btc200.get(t) === true) {
      const ranked: Array<{ sym: string; ret: number }> = [];
      for (const b of bundles) {
        if (!allowedTiers.has(b.meta.tier)) continue;
        const mp = closeMap.get(b.meta.symbol)!;
        const a = mp.get(tp);
        const z = mp.get(t);
        if (a && z && a > 0) {
          const ret = (z - a) / a;
          if (ret > 0) ranked.push({ sym: b.meta.symbol, ret });
        }
      }
      ranked.sort((a, b) => b.ret - a.ret);
      for (const r of ranked.slice(0, TOP_N)) targetSyms.push(r.sym);
    }

    const targetSet = new Set(targetSyms);
    for (const [sym, cur] of Array.from(open.entries())) {
      if (!targetSet.has(sym)) {
        const rx = closeMap.get(sym)?.get(t) ?? cur.entryPrice;
        const fx = rx * (1 - SLIP_RATE);
        const ef = fx * cur.qty * FEE_RATE;
        const net = (fx - cur.entryPrice) * cur.qty - cur.fee - ef;
        trades.push({
          symbol: sym,
          tier: cur.tier,
          entryTime: cur.entryTime,
          exitTime: t,
          entryYear: new Date(cur.entryTime * 1000).getUTCFullYear(),
          netPnlUsd: net,
          netPnlPct: (net / slot) * 100,
          feesUsd: cur.fee + ef,
          slippageUsd: cur.slip + Math.abs(rx - fx) * cur.qty,
          holdingHours: (t - cur.entryTime) / 3600,
          isInSample: cur.isIS
        });
        open.delete(sym);
      }
    }

    for (const sym of targetSyms) {
      if (open.has(sym)) continue;
      const re = closeMap.get(sym)?.get(t);
      if (re && re > 0) {
        const fe = re * (1 + SLIP_RATE);
        const qty = slot / fe;
        open.set(sym, {
          sym,
          tier: tierMap.get(sym)!,
          entryTime: t,
          entryPrice: fe,
          qty,
          fee: slot * FEE_RATE,
          slip: Math.abs(fe - re) * qty,
          isIS: i < splitIdx
        });
      }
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

function summarize(trades: TradeRec[], universeCoins: number) {
  const agg = computeMetrics(toSim(trades), START_EQUITY);
  const is = computeMetrics(toSim(trades.filter((t) => t.isInSample)), START_EQUITY);
  const oos = computeMetrics(toSim(trades.filter((t) => !t.isInSample)), START_EQUITY);
  const folds = calcFolds(trades);
  const wfPassed = folds.filter((f) => f.positive).length;
  const validSample = universeCoins >= 80 && agg.trades >= 20;
  const verdict: 'PASS' | 'FAIL' | 'INSUFFICIENT_DATA' = !validSample
    ? 'INSUFFICIENT_DATA'
    : gateCheck(agg, is, oos)
      ? 'PASS'
      : 'FAIL';

  const byCoin = new Map<string, { trades: number; netPnlUsd: number; tier: CoinTier }>();
  for (const t of trades) {
    const cur = byCoin.get(t.symbol) ?? { trades: 0, netPnlUsd: 0, tier: t.tier };
    cur.trades++;
    cur.netPnlUsd += t.netPnlUsd;
    byCoin.set(t.symbol, cur);
  }
  const ranked = Array.from(byCoin.entries())
    .map(([symbol, v]) => ({ symbol, tier: v.tier, trades: v.trades, netPnlUsd: round(v.netPnlUsd, 2) }))
    .sort((a, b) => b.netPnlUsd - a.netPnlUsd);
  const totalNet = round(trades.reduce((s, t) => s + t.netPnlUsd, 0), 2);
  const top1 = ranked[0] ?? null;

  const byYear: Record<string, { trades: number; expPct: number; netPnlUsd: number }> = {};
  for (const t of trades) {
    const yk = String(t.entryYear);
    if (!byYear[yk]) byYear[yk] = { trades: 0, expPct: 0, netPnlUsd: 0 };
    byYear[yk].trades++;
    byYear[yk].netPnlUsd = round(byYear[yk].netPnlUsd + t.netPnlUsd, 2);
  }
  for (const yk of Object.keys(byYear)) {
    const yt = trades.filter((t) => String(t.entryYear) === yk);
    byYear[yk].expPct = round(yt.reduce((s, x) => s + x.netPnlPct, 0) / yt.length, 2);
  }

  return {
    agg,
    is,
    oos,
    folds,
    wfPassed,
    verdict,
    byYear,
    concentration: {
      uniqueCoins: ranked.length,
      profitableCoins: ranked.filter((c) => c.netPnlUsd > 0).length,
      losingCoins: ranked.filter((c) => c.netPnlUsd < 0).length,
      top1Symbol: top1?.symbol ?? null,
      top1NetUsd: top1?.netPnlUsd ?? 0,
      top1SharePct: top1 && totalNet > 0 ? round((top1.netPnlUsd / totalNet) * 100, 1) : null,
      exTop1NetUsd: top1 ? round(totalNet - top1.netPnlUsd, 2) : totalNet,
      top3: ranked.slice(0, 3),
      bottom3: ranked.slice(-3).reverse()
    }
  };
}

function fmtPct(n: number, d = 2): string {
  return `${n >= 0 ? '+' : ''}${n.toFixed(d)}%`;
}

async function main(): Promise<void> {
  const s3 = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'data/stage3_cell_results.json'), 'utf8')) as {
    classifiedCoins: CoinMeta[];
  };
  const r9 = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'data/round9_rs_rescue_results.json'), 'utf8')) as {
    results: Array<{ id: string; expanded94: any }>;
  };
  const ref2018_26 = r9.results.find((r) => r.id === 'rs_r9_fix6_top2')!.expanded94;

  console.log(`[rs-2426] Loading 2024–2026 daily bars for exact ${s3.classifiedCoins.length} coins (BTC SMA200 warmup from 2023-06-01; ZERO pre-2024 trades)...`);
  const btcD1 = await fetchD1Since('BTCUSDT', BTC_WARMUP_MS);
  const bundles: CoinBundle[] = [];
  let anyPre2024Trade = false;
  for (let i = 0; i < s3.classifiedCoins.length; i += 8) {
    await Promise.all(
      s3.classifiedCoins.slice(i, i + 8).map(async (meta) => {
        const d1 = await fetchD1Since(meta.symbol, meta.symbol === 'BTCUSDT' ? BTC_WARMUP_MS : EVAL_START_MS);
        if (d1.length > 0) bundles.push({ meta, d1 });
      })
    );
    if (i + 8 < s3.classifiedCoins.length) await sleep(120);
  }
  const coinsWith2024 = bundles.filter((b) => b.d1.some((c) => new Date(c.time * 1000).getUTCFullYear() === 2024)).length;
  const coinsWith2025 = bundles.filter((b) => b.d1.some((c) => new Date(c.time * 1000).getUTCFullYear() === 2025)).length;
  const coinsWith2026 = bundles.filter((b) => b.d1.some((c) => new Date(c.time * 1000).getUTCFullYear() === 2026)).length;
  console.log(`[rs-2426] Loaded ${bundles.length}/${s3.classifiedCoins.length} coins | active by year: 2024=${coinsWith2024}, 2025=${coinsWith2025}, 2026=${coinsWith2026}`);

  // 1. All 3 tiers (exact apples-to-apples vs Round 9 expanded94)
  const allTrades = runTop2Rotation(bundles, btcD1, new Set<CoinTier>(['major', 'mid', 'low_cap']));
  anyPre2024Trade = allTrades.some((t) => t.entryYear < 2024);
  const allSummary = summarize(allTrades, bundles.length);

  // Per-tier breakdown (20+ trades rule applied per tier)
  const byTier: Record<CoinTier, any> = {} as Record<CoinTier, any>;
  for (const tier of ['major', 'mid', 'low_cap'] as CoinTier[]) {
    const tt = allTrades.filter((t) => t.tier === tier);
    const tierSum = summarize(tt, bundles.length); // universe is 94 (>=80), checks tt.length >= 20
    byTier[tier] = tierSum;
  }

  // 2. Live-gated config only: mid + low_cap (major blocked!)
  const liveConfigTrades = runTop2Rotation(bundles, btcD1, new Set<CoinTier>(['mid', 'low_cap']));
  const liveConfigSummary = summarize(liveConfigTrades, bundles.length);

  console.log(`\n=== rs_r9_fix6_top2 — 2024–2026 FRESH-ONLY (all 3 tiers, ${bundles.length} coins, pre2024=${anyPre2024Trade}) ===`);
  console.log(
    `  OVERALL  | ${allSummary.agg.trades}t | exp ${fmtPct(allSummary.agg.expectancyPct, 3)} | PF ${allSummary.agg.profitFactor.toFixed(2)} | DD ${allSummary.agg.maxDrawdownPct.toFixed(1)}% | ret $${allSummary.agg.totalReturnUsd.toFixed(2)} | IS ${fmtPct(allSummary.is.expectancyPct)}/${allSummary.is.trades}t | OOS ${fmtPct(allSummary.oos.expectancyPct)}/${allSummary.oos.trades}t | WF ${allSummary.wfPassed}/3 | ${allSummary.verdict}`
  );
  for (const tier of ['major', 'mid', 'low_cap'] as CoinTier[]) {
    const ts = byTier[tier];
    console.log(
      `  ${tier.padEnd(8)} | ${ts.agg.trades}t | exp ${fmtPct(ts.agg.expectancyPct, 3)} | PF ${ts.agg.profitFactor.toFixed(2)} | IS ${fmtPct(ts.is.expectancyPct)}/${ts.is.trades}t | OOS ${fmtPct(ts.oos.expectancyPct)}/${ts.oos.trades}t | WF ${ts.wfPassed}/3 | ${ts.verdict}`
    );
  }
  console.log(`\n=== rs_r9_fix6_top2 — 2024–2026 LIVE CONFIG ONLY (mid + low_cap, major blocked) ===`);
  console.log(
    `  MID+LOW  | ${liveConfigSummary.agg.trades}t | exp ${fmtPct(liveConfigSummary.agg.expectancyPct, 3)} | PF ${liveConfigSummary.agg.profitFactor.toFixed(2)} | DD ${liveConfigSummary.agg.maxDrawdownPct.toFixed(1)}% | ret $${liveConfigSummary.agg.totalReturnUsd.toFixed(2)} | IS ${fmtPct(liveConfigSummary.is.expectancyPct)}/${liveConfigSummary.is.trades}t | OOS ${fmtPct(liveConfigSummary.oos.expectancyPct)}/${liveConfigSummary.oos.trades}t | WF ${liveConfigSummary.wfPassed}/3 | ${liveConfigSummary.verdict}`
  );
  console.log('  By year (all tiers):', allSummary.byYear);
  console.log('  By year (live mid+low):', liveConfigSummary.byYear);
  console.log(`\n=== COMPARE vs 2018–2026 (from round9_rs_rescue_results.json) ===`);
  console.log(
    `  2018–26  | ${ref2018_26.agg.trades}t | exp ${fmtPct(ref2018_26.agg.expectancyPct, 3)} | PF ${ref2018_26.agg.profitFactor.toFixed(2)} | DD ${ref2018_26.agg.maxDrawdownPct.toFixed(1)}% | IS ${fmtPct(ref2018_26.is.expectancyPct)}/${ref2018_26.is.trades}t | OOS ${fmtPct(ref2018_26.oos.expectancyPct)}/${ref2018_26.oos.trades}t | WF ${ref2018_26.wfPassed}/3 | ${ref2018_26.verdict}`
  );

  const outPath = path.resolve(process.cwd(), 'data/round9_exp94_2024_2026_results.json');
  fs.writeFileSync(
    outPath,
    JSON.stringify(
      {
        runAt: new Date().toISOString(),
        strategyId: 'rs_r9_fix6_top2',
        window: '2024-01-01 → 2026 (BTC SMA200 warmup from 2023-06-01; ZERO pre-2024 trades)',
        anyPre2024Trade,
        feeRate: FEE_RATE,
        slipRate: SLIP_RATE,
        validityRule: '80+ coins AND 20+ trades per cell to judge; below that verdict is INSUFFICIENT_DATA.',
        universeCoverage: {
          totalLoaded: bundles.length,
          coinsWith2024,
          coinsWith2025,
          coinsWith2026
        },
        allTiers2024_2026: allSummary,
        byTier2024_2026: byTier,
        liveConfigMidLow2024_2026: liveConfigSummary,
        comparison2018_2026: {
          agg: ref2018_26.agg,
          is: ref2018_26.is,
          oos: ref2018_26.oos,
          wfPassed: ref2018_26.wfPassed,
          byTier: ref2018_26.byTier,
          verdict: ref2018_26.verdict
        }
      },
      null,
      2
    )
  );
  console.log(`\n[rs-2426] Saved results to ${outPath}`);
}

main().catch((err) => {
  console.error('[rs-2426] Fatal:', err);
  process.exit(1);
});
