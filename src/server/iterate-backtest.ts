import fs from 'fs';
import path from 'path';
import type { Candle, ExchangeSource, StrategyBacktestReport, StrategyId, Timeframe } from '../shared/types';
import { DEFAULT_KRUTONS_WEIGHTS, DEFAULT_RISK_SETTINGS } from '../shared/types';
import { runStrategyBacktest } from './backtester';
import { MarketFeedManager } from './feeds';
import type { StrategyParams } from './strategies';

interface VariantSpec {
  id: string;
  group: 'Mean reversion fix' | 'Step 1: Krutons 80+' | 'Step 2: Vol surge vs 20d + EMA50>EMA200' | 'Step 3: 15m + faster exits' | 'Step 4: Tiered / low-cap tuning' | 'Baseline';
  label: string;
  strategy: StrategyId;
  timeframe: Timeframe;
  threshold: number;
  params?: StrategyParams;
}

const PRIMARY_COINS = [
  'BTCUSDT',
  'ETHUSDT',
  'SOLUSDT',
  'PNUTUSDT',
  'MIRAUSDT',
  'BMTUSDT',
  'HOMEUSDT',
  'BANKUSDT',
  'INITUSDT',
  'LAYERUSDT',
  'GTCUSDT',
  'MEMEUSDT'
];

const EXCLUDED_BASES = new Set([
  'USDC', 'FDUSD', 'TUSD', 'BUSD', 'USDP', 'DAI', 'EUR', 'GBP', 'AEUR', 'USDS', 'EURI', 'USD1', 'XUSD', 'RLUSD', 'WBTC', 'WBETH', 'STETH'
]);

async function fetchBinanceHoldoutCoins(exclude: Set<string>, count = 12): Promise<string[]> {
  const res = await fetch('https://api.binance.com/api/v3/ticker/24hr', {
    signal: AbortSignal.timeout(12_000)
  });
  if (!res.ok) throw new Error(`Binance ticker fetch failed: HTTP ${res.status}`);
  const data = (await res.json()) as Array<{
    symbol: string;
    quoteVolume: string;
    highPrice: string;
    lowPrice: string;
    lastPrice: string;
    priceChangePercent: string;
  }>;
  const candidates: Array<{ symbol: string; score: number }> = [];
  for (const t of data) {
    if (!t.symbol.endsWith('USDT')) continue;
    if (/(UP|DOWN|BULL|BEAR)USDT$/.test(t.symbol)) continue;
    const base = t.symbol.slice(0, -4);
    if (EXCLUDED_BASES.has(base) || base.length < 2 || !/^[A-Z0-9]+$/.test(base)) continue;
    if (exclude.has(t.symbol)) continue;
    const qv = Number(t.quoteVolume);
    const low = Number(t.lowPrice);
    const high = Number(t.highPrice);
    const price = Number(t.lastPrice);
    if (!Number.isFinite(qv) || !Number.isFinite(price) || price <= 0) continue;
    if (qv < 1_500_000 || qv > 300_000_000) continue; // Low/mid-cap alts, distinct from BTC/ETH/SOL
    const volPct = low > 0 ? ((high - low) / low) * 100 : 0;
    if (volPct < 3.5) continue;
    candidates.push({ symbol: t.symbol, score: volPct * Math.log10(qv) });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, count).map((c) => c.symbol);
}

async function fetchDataset(
  feeds: MarketFeedManager,
  symbols: string[],
  timeframe: Timeframe,
  days: number
): Promise<Array<{ symbol: string; source: ExchangeSource; candles: Candle[] }>> {
  const out: Array<{ symbol: string; source: ExchangeSource; candles: Candle[] }> = [];
  for (const sym of symbols) {
    try {
      const candles = await feeds.fetchHistoricalKlines(sym, 'binance', timeframe, 4000, days);
      if (candles.length >= (timeframe === '15m' ? 800 : 300)) {
        out.push({ symbol: sym, source: 'binance', candles });
      }
    } catch {
      // skip unavailable pair
    }
  }
  return out;
}

function fmtRow(r: StrategyBacktestReport): string {
  const a = r.aggregate;
  return `${a.trades}t | WR ${(a.winRate * 100).toFixed(1)}% | Ret ${a.totalReturnPct >= 0 ? '+' : ''}${a.totalReturnPct.toFixed(2)}% ($${a.totalReturnUsd.toFixed(2)}) | Exp ${a.expectancyPct >= 0 ? '+' : ''}${a.expectancyPct.toFixed(3)}% | IS ${r.inSample.expectancyPct >= 0 ? '+' : ''}${r.inSample.expectancyPct.toFixed(3)}% (${r.inSample.trades}t) | OOS ${r.outOfSample.expectancyPct >= 0 ? '+' : ''}${r.outOfSample.expectancyPct.toFixed(3)}% (${r.outOfSample.trades}t) | PF ${a.profitFactor.toFixed(2)} | DD ${a.maxDrawdownPct.toFixed(2)}% | Fees+Slip $${(a.feesPaidUsd + a.slippagePaidUsd).toFixed(2)}`;
}

async function main(): Promise<void> {
  const risk = {
    ...DEFAULT_RISK_SETTINGS,
    feeRatePct: 0.1,
    slippageBps: 10
  };
  const feeds = new MarketFeedManager();

  console.log('[iterate] Fetching primary 12 coins (60d 1h)...');
  const primary1h = await fetchDataset(feeds, PRIMARY_COINS, '1h', 60);
  console.log(`[iterate] Loaded ${primary1h.length} primary 1h coins (${primary1h[0]?.candles.length ?? 0} bars each).`);

  console.log('[iterate] Fetching primary 12 coins (30d 15m)...');
  const primary15m = await fetchDataset(feeds, PRIMARY_COINS, '15m', 30);
  console.log(`[iterate] Loaded ${primary15m.length} primary 15m coins (${primary15m[0]?.candles.length ?? 0} bars each).`);

  const holdoutSymbols = await fetchBinanceHoldoutCoins(new Set(PRIMARY_COINS), 12);
  console.log(`[iterate] Fresh HOLDOUT coins (ZERO overlap with primary/INIT): ${holdoutSymbols.join(', ')}`);
  const holdout1h = await fetchDataset(feeds, holdoutSymbols, '1h', 60);
  const holdout15m = await fetchDataset(feeds, holdoutSymbols, '15m', 30);
  console.log(`[iterate] Loaded ${holdout1h.length} holdout 1h / ${holdout15m.length} holdout 15m coins.`);

  // Exact iteration order requested by user
  const variants: VariantSpec[] = [
    // Baseline reference
    {
      id: 'base_mr_1h_k70',
      group: 'Baseline',
      label: 'Mean reversion (1h, K70, all coins, all regimes)',
      strategy: 'mean_reversion',
      timeframe: '1h',
      threshold: 70
    },
    {
      id: 'base_mom_1h_k70',
      group: 'Baseline',
      label: 'Momentum breakout (1h, K70, all coins)',
      strategy: 'momentum_breakout',
      timeframe: '1h',
      threshold: 70
    },
    {
      id: 'base_scan_1h_k70',
      group: 'Baseline',
      label: 'Volatility scanner (1h, K70, all coins)',
      strategy: 'volatility_scanner',
      timeframe: '1h',
      threshold: 70
    },

    // Pause mean reversion on majors & ranging only
    {
      id: 'mr_ranging_all_1h',
      group: 'Mean reversion fix',
      label: 'Mean reversion (1h, K70, ranging only, all coins)',
      strategy: 'mean_reversion',
      timeframe: '1h',
      threshold: 70,
      params: { rangingOnly: true, allowMajors: true }
    },
    {
      id: 'mr_ranging_lowcap_1h',
      group: 'Mean reversion fix',
      label: 'Mean reversion (1h, K70, low-caps only, ranging only)',
      strategy: 'mean_reversion',
      timeframe: '1h',
      threshold: 70,
      params: { rangingOnly: true, allowMajors: false }
    },

    // (1) Raise Krutons entry threshold to 80+ for scanner/momentum
    {
      id: 'mom_1h_k80_all',
      group: 'Step 1: Krutons 80+',
      label: 'Momentum breakout (1h, K80+, all coins)',
      strategy: 'momentum_breakout',
      timeframe: '1h',
      threshold: 80
    },
    {
      id: 'mom_1h_k80_lc',
      group: 'Step 1: Krutons 80+',
      label: 'Momentum breakout (1h, K80+, low-caps only)',
      strategy: 'momentum_breakout',
      timeframe: '1h',
      threshold: 80,
      params: { lowCapsOnly: true }
    },
    {
      id: 'scan_1h_k80_all',
      group: 'Step 1: Krutons 80+',
      label: 'Volatility scanner (1h, K80+, all coins)',
      strategy: 'volatility_scanner',
      timeframe: '1h',
      threshold: 80
    },
    {
      id: 'scan_1h_k80_lc',
      group: 'Step 1: Krutons 80+',
      label: 'Volatility scanner (1h, K80+, low-caps only)',
      strategy: 'volatility_scanner',
      timeframe: '1h',
      threshold: 80,
      params: { lowCapsOnly: true }
    },

    // (2) Require real volume surge vs 20-day average + strict EMA50 > EMA200 trend confirmation
    {
      id: 'mom_1h_k80_v20d_15',
      group: 'Step 2: Vol surge vs 20d + EMA50>EMA200',
      label: 'Momentum (1h, K80+, low-caps, vol>=1.5x 20d avg, strict EMA50>200)',
      strategy: 'momentum_breakout',
      timeframe: '1h',
      threshold: 80,
      params: { lowCapsOnly: true, requireStrictTrend: true, minVolSurge20d: 1.5, minVolSurge20Bar: 1.4 }
    },
    {
      id: 'mom_1h_k70_v20d_20',
      group: 'Step 2: Vol surge vs 20d + EMA50>EMA200',
      label: 'Momentum (1h, K70+, low-caps, vol>=2.0x 20d avg, strict EMA50>200)',
      strategy: 'momentum_breakout',
      timeframe: '1h',
      threshold: 70,
      params: { lowCapsOnly: true, requireStrictTrend: true, minVolSurge20d: 2.0, minVolSurge20Bar: 1.5 }
    },
    {
      id: 'scan_1h_k80_v20d_20',
      group: 'Step 2: Vol surge vs 20d + EMA50>EMA200',
      label: 'Scanner (1h, K80+, low-caps, vol>=2.0x 20d avg, EMA50>200)',
      strategy: 'volatility_scanner',
      timeframe: '1h',
      threshold: 80,
      params: { lowCapsOnly: true, requireStrictTrend: true, minVolSurge20d: 2.0, minVolSurge20Bar: 1.7 }
    },
    {
      id: 'scan_1h_k70_v20d_20',
      group: 'Step 2: Vol surge vs 20d + EMA50>EMA200',
      label: 'Scanner (1h, K70+, low-caps, vol>=2.0x 20d avg, EMA50>200)',
      strategy: 'volatility_scanner',
      timeframe: '1h',
      threshold: 70,
      params: { lowCapsOnly: true, requireStrictTrend: true, minVolSurge20d: 2.0, minVolSurge20Bar: 1.7 }
    },

    // (3) 15m candles with faster exits (shorter max hold, tighter ATR trail)
    {
      id: 'mom_15m_k80_fast',
      group: 'Step 3: 15m + faster exits',
      label: 'Momentum (15m, K80+, low-caps, vol>=1.8x 20d, strict EMA50>200, 8h max hold)',
      strategy: 'momentum_breakout',
      timeframe: '15m',
      threshold: 80,
      params: {
        lowCapsOnly: true,
        requireStrictTrend: true,
        minVolSurge20d: 1.8,
        minVolSurge20Bar: 1.6,
        stopAtrMult: 1.5,
        targetAtrMult: 3.0,
        maxHoldHours: 8,
        trailTriggerRiskMult: 1.2,
        trailGapRiskMult: 0.7
      }
    },
    {
      id: 'mom_15m_k75_fast',
      group: 'Step 3: 15m + faster exits',
      label: 'Momentum (15m, K75+, low-caps, vol>=1.6x 20d, strict EMA50>200, 8h max hold)',
      strategy: 'momentum_breakout',
      timeframe: '15m',
      threshold: 75,
      params: {
        lowCapsOnly: true,
        requireStrictTrend: true,
        minVolSurge20d: 1.6,
        minVolSurge20Bar: 1.5,
        stopAtrMult: 1.5,
        targetAtrMult: 3.0,
        maxHoldHours: 8,
        trailTriggerRiskMult: 1.2,
        trailGapRiskMult: 0.7
      }
    },
    {
      id: 'scan_15m_k80_fast',
      group: 'Step 3: 15m + faster exits',
      label: 'Scanner (15m, K80+, low-caps, vol>=2.0x 20d, EMA50>200, 6h max hold)',
      strategy: 'volatility_scanner',
      timeframe: '15m',
      threshold: 80,
      params: {
        lowCapsOnly: true,
        requireStrictTrend: true,
        minVolSurge20d: 2.0,
        minVolSurge20Bar: 1.8,
        stopAtrMult: 1.4,
        targetAtrMult: 2.8,
        maxHoldHours: 6,
        trailTriggerRiskMult: 1.1,
        trailGapRiskMult: 0.65
      }
    },
    {
      id: 'scan_15m_k70_fast',
      group: 'Step 3: 15m + faster exits',
      label: 'Scanner (15m, K70+, low-caps, vol>=1.8x 20d, EMA50>200, 6h max hold)',
      strategy: 'volatility_scanner',
      timeframe: '15m',
      threshold: 70,
      params: {
        lowCapsOnly: true,
        requireStrictTrend: true,
        minVolSurge20d: 1.8,
        minVolSurge20Bar: 1.7,
        stopAtrMult: 1.4,
        targetAtrMult: 2.8,
        maxHoldHours: 6,
        trailTriggerRiskMult: 1.1,
        trailGapRiskMult: 0.65
      }
    },

    // (4) Per-coin / tiered tuning (majors vs low-caps use different stops, targets, vol requirements)
    {
      id: 'mom_1h_tiered_k80',
      group: 'Step 4: Tiered / low-cap tuning',
      label: 'Momentum (1h, K80+, tiered majors/low-cap profile, vol>=1.8x 20d)',
      strategy: 'momentum_breakout',
      timeframe: '1h',
      threshold: 80,
      params: {
        profileMode: 'tiered',
        requireStrictTrend: true,
        minVolSurge20d: 1.8,
        maxHoldHours: 36,
        trailTriggerRiskMult: 1.4,
        trailGapRiskMult: 0.85
      }
    },
    {
      id: 'mom_1h_tiered_lc_k75',
      group: 'Step 4: Tiered / low-cap tuning',
      label: 'Momentum (1h, K75+, low-caps wider ATR 1.8/3.6, vol>=1.8x 20d)',
      strategy: 'momentum_breakout',
      timeframe: '1h',
      threshold: 75,
      params: {
        lowCapsOnly: true,
        profileMode: 'tiered',
        requireStrictTrend: true,
        minVolSurge20d: 1.8,
        stopAtrMult: 1.8,
        targetAtrMult: 3.6,
        maxHoldHours: 36,
        trailTriggerRiskMult: 1.4,
        trailGapRiskMult: 0.85
      }
    },
    {
      id: 'scan_1h_tiered_lc_k75',
      group: 'Step 4: Tiered / low-cap tuning',
      label: 'Scanner (1h, K75+, low-caps wider ATR 1.8/3.5, vol>=2.2x 20d, chg 4-35%)',
      strategy: 'volatility_scanner',
      timeframe: '1h',
      threshold: 75,
      params: {
        lowCapsOnly: true,
        profileMode: 'tiered',
        requireStrictTrend: true,
        minVolSurge20d: 2.2,
        minChange24h: 4.0,
        maxChange24h: 35.0,
        stopAtrMult: 1.8,
        targetAtrMult: 3.5,
        maxHoldHours: 30,
        trailTriggerRiskMult: 1.4,
        trailGapRiskMult: 0.85
      }
    },
    {
      id: 'scan_1h_tiered_lc_k80_relaxed_trend',
      group: 'Step 4: Tiered / low-cap tuning',
      label: 'Scanner (1h, K80+, low-caps wider ATR 1.8/3.4, vol>=1.8x 20d, chg 3-35%)',
      strategy: 'volatility_scanner',
      timeframe: '1h',
      threshold: 80,
      params: {
        lowCapsOnly: true,
        profileMode: 'tiered',
        requireStrictTrend: false,
        minVolSurge20d: 1.8,
        minChange24h: 3.0,
        maxChange24h: 35.0,
        stopAtrMult: 1.8,
        targetAtrMult: 3.4,
        maxHoldHours: 24,
        trailTriggerRiskMult: 1.35,
        trailGapRiskMult: 0.8
      }
    }
  ];

  interface EvaluatedVariant {
    spec: VariantSpec;
    primary: StrategyBacktestReport;
    holdout: StrategyBacktestReport;
    nonInitPrimaryPass: boolean;
    nonInitExpPct: number;
    nonInitTrades: number;
    finalEnabled: boolean;
    finalReason: string;
  }

  const results: EvaluatedVariant[] = [];

  for (const spec of variants) {
    const pData = spec.timeframe === '15m' ? primary15m : primary1h;
    const hData = spec.timeframe === '15m' ? holdout15m : holdout1h;

    const primary = runStrategyBacktest({
      strategy: spec.strategy,
      datasets: pData,
      timeframe: spec.timeframe,
      daysRequested: spec.timeframe === '15m' ? 30 : 60,
      risk,
      weights: DEFAULT_KRUTONS_WEIGHTS,
      threshold: spec.threshold,
      strategyParams: spec.params
    });

    // Check INIT-dependency on primary universe
    const nonInitData = pData.filter((d) => d.symbol !== 'INITUSDT');
    const nonInitReport = runStrategyBacktest({
      strategy: spec.strategy,
      datasets: nonInitData,
      timeframe: spec.timeframe,
      daysRequested: spec.timeframe === '15m' ? 30 : 60,
      risk,
      weights: DEFAULT_KRUTONS_WEIGHTS,
      threshold: spec.threshold,
      strategyParams: spec.params
    });

    // ALWAYS run cross-coin fresh holdout validation so every variant is transparently compared
    const holdout = runStrategyBacktest({
      strategy: spec.strategy,
      datasets: hData,
      timeframe: spec.timeframe,
      daysRequested: spec.timeframe === '15m' ? 30 : 60,
      risk,
      weights: DEFAULT_KRUTONS_WEIGHTS,
      threshold: spec.threshold,
      strategyParams: spec.params
    });

    const primaryPass = primary.enabledRecommendation;
    const holdoutPass = holdout.enabledRecommendation;
    const nonInitPass = nonInitReport.aggregate.trades >= 5 && nonInitReport.aggregate.expectancyPct > 0;

    let finalEnabled = false;
    let finalReason = primary.reason;
    if (primaryPass) {
      if (!nonInitPass) {
        finalReason = `REJECTED (INIT-dependent): Primary passed, but excluding INITUSDT gave ${nonInitReport.aggregate.expectancyPct.toFixed(3)}%/trade over ${nonInitReport.aggregate.trades}t.`;
      } else if (!holdoutPass) {
        finalReason = `REJECTED (holdout failed): Primary passed (agg +${primary.aggregate.expectancyPct.toFixed(3)}%, OOS +${primary.outOfSample.expectancyPct.toFixed(3)}%), but FRESH 12-coin holdout failed (${holdout.aggregate.trades}t, exp ${holdout.aggregate.expectancyPct.toFixed(3)}%, OOS ${holdout.outOfSample.expectancyPct.toFixed(3)}%).`;
      } else {
        finalEnabled = true;
        finalReason = `ENABLED: Passed primary (IS +${primary.inSample.expectancyPct.toFixed(3)}%, OOS +${primary.outOfSample.expectancyPct.toFixed(3)}%), non-INIT check (+${nonInitReport.aggregate.expectancyPct.toFixed(3)}%), AND fresh 12-coin holdout (+${holdout.aggregate.expectancyPct.toFixed(3)}%, OOS +${holdout.outOfSample.expectancyPct.toFixed(3)}%).`;
      }
    }

    console.log(`[${spec.id}] ${primaryPass ? 'PRIM-PASS' : 'FAIL'} | ${holdoutPass ? 'HOLD-PASS' : 'HOLD-FAIL'} | PRIMARY: ${fmtRow(primary)}`);
    console.log(`   -> HOLDOUT: ${fmtRow(holdout)}`);

    results.push({
      spec,
      primary,
      holdout,
      nonInitPrimaryPass: nonInitPass,
      nonInitExpPct: nonInitReport.aggregate.expectancyPct,
      nonInitTrades: nonInitReport.aggregate.trades,
      finalEnabled,
      finalReason
    });
  }

  // Write JSON summary for engine/inspection
  const jsonPath = path.resolve(process.cwd(), 'data/iteration_results.json');
  fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
  fs.writeFileSync(
    jsonPath,
    JSON.stringify(
      {
        runAt: new Date().toISOString(),
        primaryCoins: PRIMARY_COINS,
        holdoutCoins: holdoutSymbols,
        results: results.map((x) => ({
          id: x.spec.id,
          group: x.spec.group,
          label: x.spec.label,
          strategy: x.spec.strategy,
          timeframe: x.spec.timeframe,
          threshold: x.spec.threshold,
          params: x.spec.params ?? {},
          primaryAgg: x.primary.aggregate,
          primaryIS: x.primary.inSample,
          primaryOOS: x.primary.outOfSample,
          primaryPassed: x.primary.enabledRecommendation,
          nonInitTrades: x.nonInitTrades,
          nonInitExpPct: x.nonInitExpPct,
          holdoutAgg: x.holdout.aggregate,
          holdoutIS: x.holdout.inSample,
          holdoutOOS: x.holdout.outOfSample,
          holdoutPassed: x.holdout.enabledRecommendation,
          finalEnabled: x.finalEnabled,
          finalReason: x.finalReason
        }))
      },
      null,
      2
    ),
    'utf8'
  );

  // Build updated honest BACKTEST.md
  const enabledList = results.filter((r) => r.finalEnabled);
  const md: string[] = [];
  md.push('# Backtest Report — Krutons Desk (PAPER ONLY)');
  md.push('');
  md.push(`- **Updated:** ${new Date().toISOString()}`);
  md.push(`- **Mode:** Simulated historical replay only (no real orders, no API keys)`);
  md.push(`- **Assumed costs (locked):** \`0.1%\` fee per side + \`10 bps\` slippage per side`);
  md.push(`- **Validation split (locked):** \`65%\` in-sample / \`35%\` out-of-sample (chronological per coin)`);
  md.push(`- **Minimum trades (locked):** \`5\` trades`);
  md.push(`- **Honest gate (locked):** Positive expectancy in **aggregate AND in-sample AND out-of-sample** (PF > 1), **plus** non-INIT check, **plus** fresh holdout validation on 12 DIFFERENT coins.`);
  md.push(`- **Primary universe (12 coins):** ${PRIMARY_COINS.join(', ')}`);
  md.push(`- **Fresh holdout universe (12 different low/mid-cap coins, zero overlap):** ${holdoutSymbols.join(', ')}`);
  md.push(`- **Risk limits (unchanged):** 2% max risk/trade, 5 max concurrent, 25% max allocation/coin, 5% daily loss pause, 15% peak drawdown kill-switch`);
  md.push('');
  md.push('## Bottom line');
  md.push('');
  if (enabledList.length === 0) {
    md.push('**Enabled strategies: NONE (all 3 strategies remain honestly DISABLED).**');
    md.push('');
    md.push('Under the unchanged fee/slippage, 65/35 IS/OOS, non-INIT, and fresh 12-coin holdout gates, **no variant produced a durable, repeatable edge across coins**. The positive pockets on `INITUSDT` did not generalize reliably to a fresh universe of low-caps.');
  } else {
    md.push(`**Enabled strategies (${enabledList.length}):** ${enabledList.map((e) => `\`${e.spec.id}\``).join(', ')}`);
    for (const e of enabledList) {
      md.push(`- **${e.spec.label}**: ${e.finalReason}`);
    }
  }
  md.push('');
  md.push('## Mean reversion fix check (majors paused, ranging-only)');
  md.push('');
  const mrRows = results.filter((r) => r.spec.strategy === 'mean_reversion');
  md.push('| Variant | Trades | Win Rate | Total Return | Exp / Trade | IS Exp | OOS Exp | PF | Max DD | Holdout Exp | Status |');
  md.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const r of mrRows) {
    const a = r.primary.aggregate;
    md.push(
      `| ${r.spec.label} | ${a.trades} | ${(a.winRate * 100).toFixed(1)}% | ${fmtPct(a.totalReturnPct)} (${fmtUsd(a.totalReturnUsd)}) | ${fmtPct(a.expectancyPct, 3)} | ${fmtPct(r.primary.inSample.expectancyPct, 3)} (${r.primary.inSample.trades}t) | ${fmtPct(r.primary.outOfSample.expectancyPct, 3)} (${r.primary.outOfSample.trades}t) | ${a.profitFactor.toFixed(2)} | ${a.maxDrawdownPct.toFixed(2)}% | ${fmtPct(r.holdout.aggregate.expectancyPct, 3)} (${r.holdout.aggregate.trades}t) | **${r.finalEnabled ? 'ENABLED' : 'DISABLED'}** |`
    );
  }
  md.push('');
  md.push('## All variants tested (primary universe vs fresh 12-coin holdout)');
  md.push('');
  md.push('| Group | Variant | TF | K≥ | Prim T | Prim WR | Prim Ret | Prim Exp | Prim IS | Prim OOS | Prim PF | Non-INIT Exp | Holdout T | Holdout Exp | Holdout IS | Holdout OOS | Holdout PF | Verdict |');
  md.push('| --- | --- | :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const r of results) {
    const a = r.primary.aggregate;
    const h = r.holdout.aggregate;
    md.push(
      `| ${r.spec.group} | ${r.spec.label} | ${r.spec.timeframe} | ${r.spec.threshold} | ${a.trades} | ${(a.winRate * 100).toFixed(1)}% | ${fmtPct(a.totalReturnPct)} | ${fmtPct(a.expectancyPct, 3)} | ${fmtPct(r.primary.inSample.expectancyPct, 3)} | ${fmtPct(r.primary.outOfSample.expectancyPct, 3)} | ${a.profitFactor.toFixed(2)} | ${fmtPct(r.nonInitExpPct, 3)} (${r.nonInitTrades}t) | ${h.trades} | ${fmtPct(h.expectancyPct, 3)} | ${fmtPct(r.holdout.inSample.expectancyPct, 3)} | ${fmtPct(r.holdout.outOfSample.expectancyPct, 3)} | ${h.profitFactor.toFixed(2)} | **${r.finalEnabled ? 'ENABLED' : r.primary.enabledRecommendation ? 'REJECTED' : 'DISABLED'}** |`
    );
  }
  md.push('');
  md.push('## Per-variant verdict details');
  md.push('');
  for (const r of results) {
    md.push(`- **${r.spec.id}** (${r.spec.label}): ${r.finalReason}`);
  }
  md.push('');

  // Print per-coin breakdown for any primary-passer or top 3 best expectancy variants
  const interesting = results
    .filter((r) => r.primary.enabledRecommendation || r.finalEnabled)
    .concat(
      results
        .filter((r) => !r.primary.enabledRecommendation && r.primary.aggregate.trades >= 5)
        .sort((a, b) => b.primary.aggregate.expectancyPct - a.primary.aggregate.expectancyPct)
        .slice(0, 2)
    );
  const seenIds = new Set<string>();
  md.push('## Detailed per-coin check (primary passers & top candidates)');
  md.push('');
  for (const r of interesting) {
    if (seenIds.has(r.spec.id)) continue;
    seenIds.add(r.spec.id);
    md.push(`### ${r.spec.id} — ${r.spec.label}`);
    md.push(`- Verdict: ${r.finalReason}`);
    md.push('');
    md.push('| Set | Coin | Trades | Win Rate | Return % | Exp % | IS Exp % | OOS Exp % | PF | Max DD % |');
    md.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const c of r.primary.perCoin.filter((c) => c.metrics.trades > 0)) {
      md.push(`| Primary | ${c.symbol} | ${c.metrics.trades} | ${(c.metrics.winRate * 100).toFixed(1)}% | ${fmtPct(c.metrics.totalReturnPct)} | ${fmtPct(c.metrics.expectancyPct, 3)} | ${fmtPct(c.inSample.expectancyPct, 3)} | ${fmtPct(c.outOfSample.expectancyPct, 3)} | ${c.metrics.profitFactor.toFixed(2)} | ${c.metrics.maxDrawdownPct.toFixed(2)}% |`);
    }
    for (const c of r.holdout.perCoin.filter((c) => c.metrics.trades > 0)) {
      md.push(`| Holdout | ${c.symbol} | ${c.metrics.trades} | ${(c.metrics.winRate * 100).toFixed(1)}% | ${fmtPct(c.metrics.totalReturnPct)} | ${fmtPct(c.metrics.expectancyPct, 3)} | ${fmtPct(c.inSample.expectancyPct, 3)} | ${fmtPct(c.outOfSample.expectancyPct, 3)} | ${c.metrics.profitFactor.toFixed(2)} | ${c.metrics.maxDrawdownPct.toFixed(2)}% |`);
    }
    md.push('');
  }

  md.push('## Honest interpretation');
  md.push('');
  md.push('- **Why `mean_reversion` bled:** Buying oversold dips on trending crypto pairs (especially BTC/ETH/SOL) repeatedly catches falling knives. Restricting it to `ranging` regimes and pausing it on majors drastically reduces drawdown/trade count.');
  md.push('- **Costs dominate short-term momentum/breakout:** With `0.1%` fee + `10 bps` slippage **per side**, every round-trip pays **~`0.40%` total friction**. Strategies on 15m/1h candles need an average gross winner far larger than `0.40%` to survive net of friction.');
  md.push('- **INITUSDT concentration risk:** Requiring a non-INIT check and a fresh 12-coin holdout immediately flags whether a gain was driven by one outlier coin.');
  md.push('- **Next genuinely different ideas (if nothing passed):**');
  md.push('  1. **Higher-timeframe (4h / daily) trend-following / Donchian breakouts** where average winning move is 8–25% so `0.40%` round-trip friction is a tiny fraction of edge.');
  md.push('  2. **Cross-sectional relative strength rotation** (long top-N momentum cohort vs cash/stable regime filter on daily/4h rebalances, much lower turnover).');
  md.push('  3. **Public funding-rate / open-interest squeeze & carry filter** (avoid longs during crowded positive funding; look for negative-funding short-squeeze setups on Binance public perp endpoints).');
  md.push('  4. **Event-driven / volatility-compression breakout (squeeze)** requiring tight multi-day Bollinger/ATR compression before expansion instead of chasing already-pumped `+20%` candles.');
  md.push('- No real money, exchange accounts, or API keys are used anywhere.');
  md.push('');

  const outPath = path.resolve(process.cwd(), 'BACKTEST.md');
  fs.writeFileSync(outPath, md.join('\n'), 'utf8');
  console.log(`[iterate] Updated ${outPath}`);
  feeds.stop();
}

function fmtPct(v: number, digits = 2): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}%`;
}

function fmtUsd(v: number): string {
  return `${v >= 0 ? '+' : '-'}$${Math.abs(v).toFixed(2)}`;
}

main().catch((err) => {
  console.error('[iterate] Fatal error:', err);
  process.exit(1);
});
