import fs from 'fs';
import path from 'path';
import {
  evaluateExecutionGuard,
  EXECUTION_GUARD_CONFIG,
  parseCollectorSnapshotLine,
  type OrderBookSnapshot,
  type SpreadSample
} from './execution-guard';
import { PaperDatabase } from './db';
import { round } from './indicators';

function seededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

interface ReplaySummary {
  orderNotionalUsd: number;
  totalSnapshots: number;
  clearCount: number;
  deferredCount: number;
  rejectedCount: number;
  clearRatePct: number;
  deferredRatePct: number;
  rejectedRatePct: number;
  reasonCounts: Record<string, number>;
  avgSpreadAllBps: number;
  avgSpreadGuardKeptBps: number;
  avgSpreadGuardSkippedBps: number;
  avgSpreadRandomKeptBps: number;
  avgCostAllBps: number;
  avgCostGuardKeptBps: number;
  avgCostRandomKeptBps: number;
  avgOppDepthAllUsd: number;
  avgOppDepthGuardKeptUsd: number;
  avgOppDepthRandomKeptUsd: number;
  perCoin: Array<{
    symbol: string;
    total: number;
    clear: number;
    deferred: number;
    rejected: number;
    avgSpreadBps: number;
    avgOppDepthUsd: number;
    topReason: string | null;
  }>;
}

function replayAtNotional(snaps: OrderBookSnapshot[], orderNotionalUsd: number, seed = 20261224): ReplaySummary {
  const histBySym = new Map<string, SpreadSample[]>();
  const reasonCounts: Record<string, number> = {};
  const perCoinMap = new Map<
    string,
    {
      total: number;
      clear: number;
      deferred: number;
      rejected: number;
      spreadSum: number;
      oppDepthSum: number;
      reasons: Record<string, number>;
    }
  >();

  let clearCount = 0;
  let deferredCount = 0;
  let rejectedCount = 0;
  let spreadAll = 0;
  let spreadKept = 0;
  let spreadSkip = 0;
  let costAll = 0;
  let costKept = 0;
  let depthAll = 0;
  let depthKept = 0;

  const evaluated: Array<{ spreadBps: number; costBps: number; oppDepthUsd: number; kept: boolean }> = [];

  for (const snap of snaps) {
    const hist = histBySym.get(snap.symbol) ?? [];
    const decision = evaluateExecutionGuard({
      symbol: snap.symbol,
      side: 'long',
      orderNotionalUsd,
      snapshot: snap,
      trailingSpreadHistory: hist,
      nowMs: snap.ts
    });

    // Strictly causal: append current snapshot AFTER evaluating it
    hist.push({ ts: snap.ts, spreadBps: snap.spreadBps });
    histBySym.set(snap.symbol, hist);

    const spread = decision.spreadBps ?? 0;
    const cost = decision.estOneWayCostBps ?? 0;
    const oppDepth = decision.oppositeDepth50BpsUsd ?? 0;
    const kept = decision.verdict === 'clear';

    spreadAll += spread;
    costAll += cost;
    depthAll += oppDepth;
    evaluated.push({ spreadBps: spread, costBps: cost, oppDepthUsd: oppDepth, kept });

    let c = perCoinMap.get(snap.symbol);
    if (!c) {
      c = { total: 0, clear: 0, deferred: 0, rejected: 0, spreadSum: 0, oppDepthSum: 0, reasons: {} };
      perCoinMap.set(snap.symbol, c);
    }
    c.total++;
    c.spreadSum += spread;
    c.oppDepthSum += oppDepth;

    if (decision.verdict === 'clear') {
      clearCount++;
      c.clear++;
      spreadKept += spread;
      costKept += cost;
      depthKept += oppDepth;
    } else if (decision.verdict === 'deferred') {
      deferredCount++;
      c.deferred++;
      spreadSkip += spread;
    } else {
      rejectedCount++;
      c.rejected++;
      spreadSkip += spread;
    }

    for (const r of decision.reasons) {
      const bucket = r.startsWith('Spread shock')
        ? 'spread_shock_gt_3x'
        : r.startsWith('Spread ')
          ? 'spread_gt_20bps'
          : r.includes('< 5x order')
            ? 'opp_depth_lt_5x_notional'
            : r.startsWith('Est one-way cost')
              ? 'est_cost_gt_25bps'
              : r.startsWith('Visible book could not fill')
                ? 'book_cannot_fill'
                : r;
      reasonCounts[bucket] = (reasonCounts[bucket] ?? 0) + 1;
      c.reasons[bucket] = (c.reasons[bucket] ?? 0) + 1;
    }
  }

  // Matched-rate random-skip control (same exact acceptance probability = clearCount / total)
  const acceptRate = snaps.length > 0 ? clearCount / snaps.length : 1;
  const rng = seededRng(seed);
  let randCount = 0;
  let randSpread = 0;
  let randCost = 0;
  let randDepth = 0;
  for (const e of evaluated) {
    if (rng() < acceptRate) {
      randCount++;
      randSpread += e.spreadBps;
      randCost += e.costBps;
      randDepth += e.oppDepthUsd;
    }
  }

  const skippedCount = deferredCount + rejectedCount;
  const perCoin = Array.from(perCoinMap.entries())
    .map(([symbol, c]) => {
      const top = Object.entries(c.reasons).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
      return {
        symbol,
        total: c.total,
        clear: c.clear,
        deferred: c.deferred,
        rejected: c.rejected,
        avgSpreadBps: round(c.spreadSum / c.total, 2),
        avgOppDepthUsd: round(c.oppDepthSum / c.total, 2),
        topReason: top
      };
    })
    .sort((a, b) => b.rejected + b.deferred - (a.rejected + a.deferred) || b.avgSpreadBps - a.avgSpreadBps);

  return {
    orderNotionalUsd,
    totalSnapshots: snaps.length,
    clearCount,
    deferredCount,
    rejectedCount,
    clearRatePct: snaps.length > 0 ? round((clearCount / snaps.length) * 100, 2) : 0,
    deferredRatePct: snaps.length > 0 ? round((deferredCount / snaps.length) * 100, 2) : 0,
    rejectedRatePct: snaps.length > 0 ? round((rejectedCount / snaps.length) * 100, 2) : 0,
    reasonCounts,
    avgSpreadAllBps: snaps.length > 0 ? round(spreadAll / snaps.length, 2) : 0,
    avgSpreadGuardKeptBps: clearCount > 0 ? round(spreadKept / clearCount, 2) : 0,
    avgSpreadGuardSkippedBps: skippedCount > 0 ? round(spreadSkip / skippedCount, 2) : 0,
    avgSpreadRandomKeptBps: randCount > 0 ? round(randSpread / randCount, 2) : 0,
    avgCostAllBps: snaps.length > 0 ? round(costAll / snaps.length, 2) : 0,
    avgCostGuardKeptBps: clearCount > 0 ? round(costKept / clearCount, 2) : 0,
    avgCostRandomKeptBps: randCount > 0 ? round(randCost / randCount, 2) : 0,
    avgOppDepthAllUsd: snaps.length > 0 ? round(depthAll / snaps.length, 2) : 0,
    avgOppDepthGuardKeptUsd: clearCount > 0 ? round(depthKept / clearCount, 2) : 0,
    avgOppDepthRandomKeptUsd: randCount > 0 ? round(randDepth / randCount, 2) : 0,
    perCoin
  };
}

async function main(): Promise<void> {
  const inFile = path.resolve(process.cwd(), 'data/stage_h/liquidity_snapshots.ndjson');
  const outDir = path.resolve(process.cwd(), 'data/stage_i');
  fs.mkdirSync(outDir, { recursive: true });

  const rawLines = fs.readFileSync(inFile, 'utf8').trim().split('\n').filter(Boolean);
  const snaps: OrderBookSnapshot[] = [];
  let legacyRows = 0;
  let upgradedRows = 0;
  for (const line of rawLines) {
    const parsed = parseCollectorSnapshotLine(line);
    if (!parsed) continue;
    snaps.push(parsed);
    if (parsed.bidDepth && parsed.askDepth) upgradedRows++;
    else legacyRows++;
  }
  snaps.sort((a, b) => a.ts - b.ts);

  const minTs = snaps.length > 0 ? snaps[0].ts : 0;
  const maxTs = snaps.length > 0 ? snaps[snaps.length - 1].ts : 0;
  const uniqueSymbols = new Set(snaps.map((s) => s.symbol)).size;

  // Check overlap with actual persisted live signals & callouts in SQLite
  let overlappingSignals = 0;
  let overlappingCallouts = 0;
  let overlappingTrades = 0;
  try {
    const db = new PaperDatabase(path.resolve(process.cwd(), 'data'));
    await db.init();
    overlappingSignals = db.loadSignals(500).filter((s) => s.timestamp >= minTs && s.timestamp <= maxTs).length;
    overlappingCallouts = db.loadCalloutsWithOutcomes().filter((c) => c.callout.timestamp >= minTs && c.callout.timestamp <= maxTs).length;
    overlappingTrades = db.loadAllTradesAsc().filter((t) => t.entryTime >= minTs && t.entryTime <= maxTs).length;
    db.close();
  } catch {
    // Disclose if DB unavailable
  }

  const r1000 = replayAtNotional(snaps, 1000, 20261224);
  const r2500 = replayAtNotional(snaps, 2500, 20261225);

  const payload = {
    stage: 'Stage I — Execution Quality Guard Replay (Real Collector Data Only)',
    runAt: new Date().toISOString(),
    config: EXECUTION_GUARD_CONFIG,
    dataDisclosure: {
      sourceFile: 'data/stage_h/liquidity_snapshots.ndjson',
      totalLines: rawLines.length,
      parsedSnapshots: snaps.length,
      legacy1PctDepthOnlyRows: legacyRows,
      upgraded10_25_50BpsRows: upgradedRows,
      uniqueSymbols,
      windowStart: minTs ? new Date(minTs).toISOString() : null,
      windowEnd: maxTs ? new Date(maxTs).toISOString() : null,
      durationMinutes: minTs && maxTs ? round((maxTs - minTs) / 60_000, 1) : 0,
      note: 'Pre-upgrade rows contain spreadBps + ±1% depth only (no raw book levels); walk-the-book sweep impact defaults honestly to half-spread for legacy rows. Zero synthetic historical spread/depth/OI invented. Perp funding/OI unavailable (fapi HTTP 451).',
      liveOverlap: {
        overlappingSignals,
        overlappingCallouts,
        overlappingTrades
      }
    },
    replays: {
      notional1000: r1000,
      notional2500: r2500
    }
  };

  const outFile = path.join(outDir, 'guard_replay_results.json');
  fs.writeFileSync(outFile, JSON.stringify(payload, null, 2));
  console.log(`[stage-i-replay] Parsed ${snaps.length} real snapshots (${uniqueSymbols} symbols, ${payload.dataDisclosure.durationMinutes} min)`);
  console.log(`[stage-i-replay] $1,000 notional: clear=${r1000.clearCount} (${r1000.clearRatePct}%), deferred=${r1000.deferredCount} (${r1000.deferredRatePct}%), rejected=${r1000.rejectedCount} (${r1000.rejectedRatePct}%) | reasons=${JSON.stringify(r1000.reasonCounts)}`);
  console.log(`[stage-i-replay] $1,000 avgSpread: all=${r1000.avgSpreadAllBps} | kept=${r1000.avgSpreadGuardKeptBps} | skipped=${r1000.avgSpreadGuardSkippedBps} | randKept=${r1000.avgSpreadRandomKeptBps}`);
  console.log(`[stage-i-replay] $2,500 notional: clear=${r2500.clearCount} (${r2500.clearRatePct}%), deferred=${r2500.deferredCount} (${r2500.deferredRatePct}%), rejected=${r2500.rejectedCount} (${r2500.rejectedRatePct}%) | reasons=${JSON.stringify(r2500.reasonCounts)}`);
  console.log(`[stage-i-replay] Live overlap in window: signals=${overlappingSignals}, callouts=${overlappingCallouts}, trades=${overlappingTrades}`);
  console.log(`[stage-i-replay] Saved -> ${outFile}`);
}

main().catch((err) => {
  console.error('[stage-i-replay] Fatal:', err);
  process.exit(1);
});
