import fs from 'fs';
import path from 'path';
import type { Candle, ExchangeSource, StrategyId } from '../shared/types';
import { DEFAULT_KRUTONS_WEIGHTS, DEFAULT_RISK_SETTINGS, STRATEGY_META } from '../shared/types';
import { runStrategyBacktest } from './backtester';
import { PaperDatabase } from './db';
import { MarketFeedManager } from './feeds';

const STRATEGY_IDS: StrategyId[] = ['mean_reversion', 'momentum_breakout', 'volatility_scanner'];

async function main(): Promise<void> {
  const days = Number(process.argv[2] ?? 60);
  const feePct = Number(process.env.FEE_PCT ?? DEFAULT_RISK_SETTINGS.feeRatePct);
  const slipBps = Number(process.env.SLIP_BPS ?? DEFAULT_RISK_SETTINGS.slippageBps);

  const risk = {
    ...DEFAULT_RISK_SETTINGS,
    feeRatePct: feePct,
    slippageBps: slipBps
  };

  const feeds = new MarketFeedManager();
  console.log(`[cli-backtest] Discovering public Binance + MEXC universe...`);
  const universe = await feeds.discoverUniverse();
  const targets = universe.slice(0, 12);

  console.log(`[cli-backtest] Fetching ${days} days of 1h public klines for ${targets.length} coins...`);
  const datasets: Array<{ symbol: string; source: ExchangeSource; candles: Candle[] }> = [];
  for (const w of targets) {
    try {
      const candles = await feeds.fetchHistoricalKlines(w.symbol, w.source, '1h', 1500, days);
      if (candles.length >= 100) {
        datasets.push({ symbol: w.symbol, source: w.source, candles });
        console.log(`  - ${w.symbol} (${w.source}): ${candles.length} candles`);
      } else {
        console.log(`  - ${w.symbol} (${w.source}): skipped (${candles.length} candles)`);
      }
    } catch (err) {
      console.log(`  - ${w.symbol} (${w.source}): failed (${(err as Error).message})`);
    }
  }

  const db = new PaperDatabase(path.resolve(process.cwd(), 'data'));
  await db.init();
  const stratStates = db.getStrategyStates();

  const reports = STRATEGY_IDS.map((sid) => {
    const r = runStrategyBacktest({
      strategy: sid,
      datasets,
      timeframe: '1h',
      daysRequested: days,
      risk,
      weights: DEFAULT_KRUTONS_WEIGHTS,
      threshold: risk.defaultKrutonsThreshold
    });
    db.saveBacktest(r);
    stratStates[sid] = {
      id: sid,
      userEnabled: stratStates[sid]?.userEnabled ?? true,
      backtestPassed: r.enabledRecommendation,
      backtestExpectancyPct: r.aggregate.expectancyPct,
      backtestOosExpectancyPct: r.outOfSample.expectancyPct,
      autoPaused: stratStates[sid]?.autoPaused ?? false,
      autoPauseReason: stratStates[sid]?.autoPauseReason ?? null,
      krutonsThreshold: stratStates[sid]?.krutonsThreshold ?? risk.defaultKrutonsThreshold,
      sizeMultiplier: stratStates[sid]?.sizeMultiplier ?? 1.0,
      avoidedRegimes: stratStates[sid]?.avoidedRegimes ?? [],
      lastBacktestAt: r.runAt
    };
    return r;
  });

  db.saveStrategyStates(stratStates);
  db.close();

  // Generate honest BACKTEST.md report
  const lines: string[] = [];
  lines.push('# Backtest Report — Krutons Desk (PAPER ONLY)');
  lines.push('');
  lines.push(`- **Generated:** ${new Date().toISOString()}`);
  lines.push(`- **Mode:** Simulated historical replay only (no real orders, no API keys)`);
  lines.push(`- **Window:** Up to ${days} days of public 1h candles (Binance primary, MEXC secondary)`);
  lines.push(`- **Pairs tested:** ${datasets.map((d) => `${d.symbol} (${d.source})`).join(', ')}`);
  lines.push(`- **Assumed costs:** ${risk.feeRatePct}% fee per side + ${risk.slippageBps} bps slippage per side`);
  lines.push(`- **Krutons entry threshold:** ${risk.defaultKrutonsThreshold}+`);
  lines.push(`- **Validation split:** 65% in-sample / 35% out-of-sample (chronological per coin)`);
  lines.push(`- **Hard risk limits:** 2% max risk/trade, 25% max allocation/coin, 5 max concurrent, 5% daily loss pause, 15% peak drawdown kill-switch`);
  lines.push('');
  lines.push('## Summary by strategy');
  lines.push('');
  lines.push('| Strategy | Trades | Win Rate | Total Return | Expectancy / Trade | In-Sample Exp | Out-of-Sample Exp | Profit Factor | Max DD | Sharpe | Fees+Slip | Live Paper Status |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const r of reports) {
    const a = r.aggregate;
    lines.push(
      `| ${r.strategyName} | ${a.trades} | ${(a.winRate * 100).toFixed(1)}% | ${a.totalReturnPct >= 0 ? '+' : ''}${a.totalReturnPct.toFixed(2)}% ($${a.totalReturnUsd.toFixed(2)}) | ${a.expectancyPct >= 0 ? '+' : ''}${a.expectancyPct.toFixed(3)}% | ${r.inSample.expectancyPct >= 0 ? '+' : ''}${r.inSample.expectancyPct.toFixed(3)}% | ${r.outOfSample.expectancyPct >= 0 ? '+' : ''}${r.outOfSample.expectancyPct.toFixed(3)}% | ${a.profitFactor.toFixed(2)} | ${a.maxDrawdownPct.toFixed(2)}% | ${a.sharpe.toFixed(2)} | $${(a.feesPaidUsd + a.slippagePaidUsd).toFixed(2)} | **${r.enabledRecommendation ? 'ENABLED' : 'DISABLED'}** |`
    );
  }
  lines.push('');
  lines.push('## Enable / disable decisions (honest gate)');
  lines.push('');
  for (const r of reports) {
    lines.push(`### ${r.strategyName}`);
    lines.push(`- **Decision:** ${r.enabledRecommendation ? 'ENABLED for live paper trading' : 'DISABLED (will not auto-enter live paper trades)'}`);
    lines.push(`- **Why:** ${r.reason}`);
    lines.push(`- **Description:** ${STRATEGY_META[r.strategy].description}`);
    lines.push('');
    lines.push('| Coin | Feed | Candles | Days | Trades | Win Rate | Return % | Expectancy % | IS Exp % | OOS Exp % | PF | Max DD % |');
    lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const c of r.perCoin) {
      const m = c.metrics;
      lines.push(
        `| ${c.symbol} | ${c.source} | ${c.candles} | ${c.daysCovered} | ${m.trades} | ${(m.winRate * 100).toFixed(1)}% | ${m.totalReturnPct >= 0 ? '+' : ''}${m.totalReturnPct.toFixed(2)}% | ${m.expectancyPct >= 0 ? '+' : ''}${m.expectancyPct.toFixed(3)}% | ${c.inSample.expectancyPct >= 0 ? '+' : ''}${c.inSample.expectancyPct.toFixed(3)}% | ${c.outOfSample.expectancyPct >= 0 ? '+' : ''}${c.outOfSample.expectancyPct.toFixed(3)}% | ${m.profitFactor.toFixed(2)} | ${m.maxDrawdownPct.toFixed(2)}% |`
      );
    }
    lines.push('');
  }

  lines.push('## Honest notes on profitability & limitations');
  lines.push('');
  lines.push('- Strategies are **only** enabled automatically when net-of-fees/slippage aggregate expectancy is positive **and** out-of-sample expectancy is positive (with minimum 5 historical trades).');
  lines.push('- If none of the strategies pass on the tested window, the engine honestly reports all three as disabled rather than loosening filters or hiding fees/slippage.');
  lines.push('- Simulated fills use conservative intrabar stop-first logic: if both stop and target are touched inside the same 1h bar, the trade is counted as a stop-loss.');
  lines.push('- No real money, exchange accounts, or API keys are used anywhere.');
  lines.push('');

  const outPath = path.resolve(process.cwd(), 'BACKTEST.md');
  fs.writeFileSync(outPath, lines.join('\n'), 'utf8');
  console.log(`[cli-backtest] Wrote ${outPath}`);
  feeds.stop();
}

main().catch((err) => {
  console.error('[cli-backtest] Error:', err);
  process.exit(1);
});
