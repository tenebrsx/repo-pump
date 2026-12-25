import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  Callout24hOutcome,
  CalloutDirection,
  CalloutLiquiditySnapshot,
  CalloutMatchedBenchmark,
  CalloutRecord,
  ExchangeSource,
  FreezeIntegrityFileResult,
  FreezeIntegrityReport,
  LiquidityBand,
  MatchedBenchmarkPeer,
  MatchedPeerOutcome24h,
  PaperValidationStatus,
  RiskSettings,
  ValidationBucketSummary,
  ValidationStatusReport,
  ValidationVerdict,
  WalletState
} from '../shared/types';
import type { CoinTier } from './classification';
import { round } from './indicators';

// =====================================================================
// Stage O — Frozen Forward Validation Harness (Measurement Only)
// PAPER ONLY. Zero live trading changes, zero tuning, zero lookahead.
// See STAGE_O_FREEZE.md for verbatim frozen rules and SHA-256 hashes.
// =====================================================================

export const STAGE_O_FREEZE_ID = 'STAGE_O_FREEZE_2026_12_24_V1';
export const STAGE_O_FREEZE_ISO = '2026-12-24T07:03:00Z';
export const STAGE_O_FREEZE_MS = Date.parse(STAGE_O_FREEZE_ISO);
export const STAGE_O_HORIZON_HOURS = 24 as const;
export const STAGE_O_HORIZON_MS = STAGE_O_HORIZON_HOURS * 3_600_000;
export const STAGE_O_MIN_MATURED_CALLOUTS = 100;
export const STAGE_O_MIN_DAYS_ELAPSED = 90;
export const STAGE_O_BOOTSTRAP_RESAMPLES = 2000;
export const STAGE_O_BOOTSTRAP_SEED = 20261224;
export const STAGE_O_BOOTSTRAP_METHOD = 'utc_day_block_bootstrap_2000';

/**
 * SHA-256 hashes of the frozen scorer, classification, strategy, planner,
 * execution guard, and cell-gate data files (see STAGE_O_FREEZE.md).
 * Any later modification is surfaced immediately in /api/validation/status.
 */
export const STAGE_O_FREEZE_HASHES: ReadonlyArray<{ file: string; sha256: string }> = [
  { file: 'src/server/krutons.ts', sha256: 'df480ae994542a1eae0a97ef1c62b3d5a550ed903dfc259b3d86726e8024b18c' },
  { file: 'src/server/classification.ts', sha256: '829c9a87e988b5c73bb51a5e6a25fdb514591b024d3585471e1e0a29cf3d5241' },
  { file: 'src/server/vwap-reclaim.ts', sha256: 'd9e42897d143cea7a6e274d1a3d51bdbe702eac622d4914a6a9b355ff96b4c5b' },
  { file: 'src/server/planner.ts', sha256: '458b60da44f5d6b41995c992ccb59f8b59a654a04666b38c29358675aa9beeca' },
  { file: 'src/server/strategies.ts', sha256: '5d74c23b659414bd5f56bebad63fcc1fb963f2e0a720fbc8c9b28ee8da6efc84' },
  { file: 'src/server/execution-guard.ts', sha256: '73d18f318089aa8a62280bc03d8cf98aebc8a2d4ed96f19aafaa3b3c856d744c' },
  { file: 'data/stage35_2018_2026_results.json', sha256: '4bcc6df4e9bce029423a618594eea2125641fcf9d826332d2ada5939f5511de4' },
  { file: 'data/stage_c/stage_c_611_results.json', sha256: '4b438630907707743462a11f41d94aadbad34df8eb886366009ca9542f79a34c' }
];

export interface MatchedUniverseCandidate {
  symbol: string;
  source: ExchangeSource;
  tier: CoinTier;
  direction: CalloutDirection;
  pubPrice: number;
  spreadBps: number | null;
  depth1PctUsd: number | null;
  quoteVolume24h: number | null;
  fresh: boolean;
}

/**
 * Deterministic liquidity band from publication-time spread & optional ±1% depth.
 * Never looks ahead; missing spread yields 'unknown'.
 */
export function classifyLiquidityBand(
  spreadBps: number | null | undefined,
  depth1PctUsd?: number | null
): LiquidityBand {
  if (typeof spreadBps !== 'number' || !Number.isFinite(spreadBps) || spreadBps < 0) {
    return 'unknown';
  }
  const hasDepth = typeof depth1PctUsd === 'number' && Number.isFinite(depth1PctUsd) && depth1PctUsd >= 0;
  if (spreadBps <= 5 && (!hasDepth || depth1PctUsd >= 100_000)) return 'tight';
  if (spreadBps <= 15 && (!hasDepth || depth1PctUsd >= 25_000)) return 'normal';
  return 'wide';
}

export function buildCalloutLiquiditySnapshot(params: {
  spreadBps?: number | null;
  depth1PctUsd?: number | null;
  quoteVolume24h?: number | null;
  oppositeDepth50BpsUsd?: number | null;
  capturedAt?: number;
}): CalloutLiquiditySnapshot {
  const spreadBps =
    typeof params.spreadBps === 'number' && Number.isFinite(params.spreadBps) && params.spreadBps >= 0
      ? round(params.spreadBps, 2)
      : null;
  const depth1PctUsd =
    typeof params.depth1PctUsd === 'number' && Number.isFinite(params.depth1PctUsd) && params.depth1PctUsd >= 0
      ? round(params.depth1PctUsd, 2)
      : null;
  const quoteVolume24h =
    typeof params.quoteVolume24h === 'number' && Number.isFinite(params.quoteVolume24h) && params.quoteVolume24h >= 0
      ? round(params.quoteVolume24h, 2)
      : null;
  const oppositeDepth50BpsUsd =
    typeof params.oppositeDepth50BpsUsd === 'number' &&
    Number.isFinite(params.oppositeDepth50BpsUsd) &&
    params.oppositeDepth50BpsUsd >= 0
      ? round(params.oppositeDepth50BpsUsd, 2)
      : null;
  return {
    spreadBps,
    depth1PctUsd,
    quoteVolume24h,
    oppositeDepth50BpsUsd,
    liquidityBand: classifyLiquidityBand(spreadBps, depth1PctUsd),
    capturedAt: params.capturedAt ?? Date.now()
  };
}

/**
 * Selects contemporaneous eligible benchmark peers fixed strictly at publication time.
 * Matches exact SAME tier, liquidityBand, and direction; excludes callout symbol itself.
 * Zero future data. If zero peers match, records matchQuality='no_match' honestly.
 */
export function selectMatchedBenchmarkCoins(
  callout: CalloutRecord,
  universe: MatchedUniverseCandidate[]
): CalloutMatchedBenchmark {
  const targetLiquidityBand: LiquidityBand =
    callout.publishedLiquidity?.liquidityBand ??
    classifyLiquidityBand(callout.guard?.spreadBps ?? null, null);

  const eligible = universe.filter(
    (u) => u.fresh && Number.isFinite(u.pubPrice) && u.pubPrice > 0 && u.symbol !== callout.symbol
  );

  const peers: MatchedBenchmarkPeer[] = [];
  const seen = new Set<string>();
  for (const u of eligible) {
    if (seen.has(u.symbol)) continue;
    const band = classifyLiquidityBand(u.spreadBps, u.depth1PctUsd);
    if (u.tier === callout.tier && band === targetLiquidityBand && u.direction === callout.direction) {
      seen.add(u.symbol);
      peers.push({
        symbol: u.symbol,
        source: u.source,
        tier: u.tier,
        liquidityBand: band,
        direction: u.direction,
        pubPrice: u.pubPrice,
        spreadBps: u.spreadBps !== null && Number.isFinite(u.spreadBps) ? round(u.spreadBps, 2) : null,
        depth1PctUsd:
          u.depth1PctUsd !== null && Number.isFinite(u.depth1PctUsd) ? round(u.depth1PctUsd, 2) : null
      });
    }
  }

  peers.sort((a, b) => a.symbol.localeCompare(b.symbol));

  return {
    calloutId: callout.id,
    createdAt: callout.timestamp,
    targetTier: callout.tier,
    targetLiquidityBand,
    targetDirection: callout.direction,
    matchQuality: peers.length > 0 ? 'exact' : 'no_match',
    universeSizeAtPub: eligible.length,
    peers
  };
}

/**
 * Exact multiplicative direction-adjusted, cost-adjusted return net of fee + slippage per side.
 * Matches portfolio-sim.ts & research-stage-n-eval.ts.
 */
export function computeDirectionCostAdjustedReturnPct(
  entryPrice: number,
  exitPrice: number,
  direction: CalloutDirection,
  feeRatePct: number,
  slippageBps: number
): { grossReturnPct: number; netReturnPct: number } {
  const feeRate = feeRatePct / 100;
  const slipRate = slippageBps / 10_000;
  const grossFrac =
    direction === 'long' ? (exitPrice - entryPrice) / entryPrice : (entryPrice - exitPrice) / entryPrice;

  if (direction === 'long') {
    const fillEntry = entryPrice * (1 + slipRate);
    const fillExit = exitPrice * (1 - slipRate);
    const pricePnlFrac = (fillExit - fillEntry) / fillEntry;
    const feeFrac = feeRate + feeRate * (fillExit / fillEntry);
    return {
      grossReturnPct: round(grossFrac * 100, 4),
      netReturnPct: round((pricePnlFrac - feeFrac) * 100, 4)
    };
  }
  const fillEntry = entryPrice * (1 - slipRate);
  const fillExit = exitPrice * (1 + slipRate);
  const pricePnlFrac = (fillEntry - fillExit) / fillEntry;
  const feeFrac = feeRate + feeRate * (fillExit / fillEntry);
  return {
    grossReturnPct: round(grossFrac * 100, 4),
    netReturnPct: round((pricePnlFrac - feeFrac) * 100, 4)
  };
}

/**
 * Resolves a callout and its publication-time matched benchmark peers at exactly +24h.
 * Never fabricates 0% when a live exit quote is missing — sets priceMissing=true instead.
 */
export function resolveCallout24hOutcome(params: {
  callout: CalloutRecord;
  benchmark: CalloutMatchedBenchmark | null;
  nowMs: number;
  getPrice: (symbol: string, source: ExchangeSource) => number | null;
  feeRatePct: number;
  slippageBps: number;
}): Callout24hOutcome | null {
  const { callout, benchmark, nowMs, getPrice, feeRatePct, slippageBps } = params;
  const maturesAt = callout.timestamp + STAGE_O_HORIZON_MS;
  if (nowMs < maturesAt) return null;

  const rawExit = getPrice(callout.symbol, callout.source);
  const hasExit = rawExit !== null && Number.isFinite(rawExit) && rawExit > 0;
  let calloutGrossReturnPct: number | null = null;
  let calloutNetReturnPct: number | null = null;
  if (hasExit) {
    const r = computeDirectionCostAdjustedReturnPct(
      callout.entryPrice,
      rawExit,
      callout.direction,
      feeRatePct,
      slippageBps
    );
    calloutGrossReturnPct = r.grossReturnPct;
    calloutNetReturnPct = r.netReturnPct;
  }

  const peerOutcomes: MatchedPeerOutcome24h[] = [];
  const validPeerNets: number[] = [];
  for (const peer of benchmark?.peers ?? []) {
    const pExit = getPrice(peer.symbol, peer.source);
    if (pExit !== null && Number.isFinite(pExit) && pExit > 0 && peer.pubPrice > 0) {
      const pr = computeDirectionCostAdjustedReturnPct(
        peer.pubPrice,
        pExit,
        peer.direction,
        feeRatePct,
        slippageBps
      );
      validPeerNets.push(pr.netReturnPct);
      peerOutcomes.push({
        symbol: peer.symbol,
        source: peer.source,
        pubPrice: peer.pubPrice,
        exitPrice: pExit,
        grossReturnPct: pr.grossReturnPct,
        netReturnPct: pr.netReturnPct,
        priceMissing: false
      });
    } else {
      peerOutcomes.push({
        symbol: peer.symbol,
        source: peer.source,
        pubPrice: peer.pubPrice,
        exitPrice: null,
        grossReturnPct: null,
        netReturnPct: null,
        priceMissing: true
      });
    }
  }

  const benchmarkNetReturnPct =
    validPeerNets.length > 0
      ? round(validPeerNets.reduce((s, v) => s + v, 0) / validPeerNets.length, 4)
      : null;

  const excessReturnPct =
    calloutNetReturnPct !== null && benchmarkNetReturnPct !== null
      ? round(calloutNetReturnPct - benchmarkNetReturnPct, 4)
      : null;

  return {
    calloutId: callout.id,
    maturesAt,
    resolvedAt: nowMs,
    delayMs: Math.max(0, nowMs - maturesAt),
    feeRatePct,
    slippageBps,
    calloutEntryPrice: callout.entryPrice,
    calloutExitPrice: hasExit ? rawExit : null,
    calloutPriceMissing: !hasExit,
    calloutGrossReturnPct,
    calloutNetReturnPct,
    benchmarkPeerCount: benchmark?.peers.length ?? 0,
    benchmarkResolvedPeerCount: validPeerNets.length,
    benchmarkNetReturnPct,
    excessReturnPct,
    peerOutcomes
  };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function medianOf(vals: number[]): number | null {
  if (vals.length === 0) return null;
  const s = [...vals].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return round(s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2, 4);
}

function meanOf(vals: number[]): number | null {
  if (vals.length === 0) return null;
  return round(vals.reduce((a, b) => a + b, 0) / vals.length, 4);
}

function quantile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

/**
 * Deterministic UTC-day block bootstrap 95% confidence interval.
 * Clusters observations by UTC publication date so overlapping 24h callouts
 * from the same day are resampled together rather than treated as IID.
 */
export function computeBlockBootstrapCI(
  obs: Array<{ timestamp: number; value: number }>,
  resamples = STAGE_O_BOOTSTRAP_RESAMPLES,
  seed = STAGE_O_BOOTSTRAP_SEED
): { ci95: [number, number] | null; blockCount: number } {
  if (obs.length === 0) return { ci95: null, blockCount: 0 };

  const blocks = new Map<string, { sum: number; count: number }>();
  for (const o of obs) {
    const day = new Date(o.timestamp).toISOString().slice(0, 10);
    const prev = blocks.get(day) ?? { sum: 0, count: 0 };
    prev.sum += o.value;
    prev.count += 1;
    blocks.set(day, prev);
  }
  const blockList = Array.from(blocks.values());
  if (blockList.length < 2) {
    // Cannot form a meaningful block bootstrap CI from a single day block
    return { ci95: null, blockCount: blockList.length };
  }

  const rng = mulberry32(seed);
  const nBlocks = blockList.length;
  const means: number[] = new Array(resamples);
  for (let b = 0; b < resamples; b++) {
    let sum = 0;
    let count = 0;
    for (let i = 0; i < nBlocks; i++) {
      const blk = blockList[Math.floor(rng() * nBlocks)];
      sum += blk.sum;
      count += blk.count;
    }
    means[b] = count > 0 ? sum / count : 0;
  }
  means.sort((a, b) => a - b);
  return {
    ci95: [round(quantile(means, 0.025), 4), round(quantile(means, 0.975), 4)],
    blockCount: nBlocks
  };
}

export function verifyFreezeIntegrity(baseDir = process.cwd()): FreezeIntegrityReport {
  const files: FreezeIntegrityFileResult[] = [];
  const mismatches: string[] = [];
  for (const entry of STAGE_O_FREEZE_HASHES) {
    const full = path.resolve(baseDir, entry.file);
    if (!fs.existsSync(full)) {
      files.push({ file: entry.file, expectedSha256: entry.sha256, actualSha256: null, ok: false });
      mismatches.push(`${entry.file}: missing`);
      continue;
    }
    const buf = fs.readFileSync(full);
    const actual = crypto.createHash('sha256').update(buf).digest('hex');
    const ok = actual === entry.sha256;
    files.push({ file: entry.file, expectedSha256: entry.sha256, actualSha256: actual, ok });
    if (!ok) mismatches.push(`${entry.file}: sha256 mismatch`);
  }
  return {
    freezeId: STAGE_O_FREEZE_ID,
    frozenAtIso: STAGE_O_FREEZE_ISO,
    intact: mismatches.length === 0,
    checkedCount: files.length,
    mismatches,
    files
  };
}

function buildBucketSummaries(
  rows: Array<{
    key: string;
    netRet: number;
    excessRet: number | null;
  }>
): ValidationBucketSummary[] {
  const map = new Map<string, { nets: number[]; excess: number[] }>();
  for (const r of rows) {
    const cur = map.get(r.key) ?? { nets: [], excess: [] };
    cur.nets.push(r.netRet);
    if (r.excessRet !== null) cur.excess.push(r.excessRet);
    map.set(r.key, cur);
  }
  return Array.from(map.entries())
    .map(([key, v]) => ({
      key,
      maturedCount: v.nets.length,
      matchedMaturedCount: v.excess.length,
      meanNetReturnPct: meanOf(v.nets),
      meanExcessReturnPct: meanOf(v.excess),
      winRatePct:
        v.nets.length > 0 ? round((v.nets.filter((x) => x > 0).length / v.nets.length) * 100, 2) : null
    }))
    .sort((a, b) => b.maturedCount - a.maturedCount || a.key.localeCompare(b.key));
}

export function computeValidationStatus(params: {
  rows: Array<{
    callout: CalloutRecord;
    benchmark: CalloutMatchedBenchmark | null;
    outcome24h: Callout24hOutcome | null;
  }>;
  wallet: WalletState;
  risk: RiskSettings;
  killSwitchTriggered: boolean;
  paused: boolean;
  pauseReason: string | null;
  openPositionsCount: number;
  closedTradesCount: number;
  totalSignalsRecorded: number;
  skippedEntriesCount: number;
  nowMs?: number;
  baseDir?: string;
  freezeMs?: number;
}): ValidationStatusReport {
  const nowMs = params.nowMs ?? Date.now();
  const freezeMs = params.freezeMs ?? STAGE_O_FREEZE_MS;
  const daysElapsed = round(Math.max(0, (nowMs - freezeMs) / 86_400_000), 2);
  const feeRatePct = params.risk.feeRatePct;
  const slippageBps = params.risk.slippageBps;

  let pending24hCount = 0;
  let missingPriceCount = 0;
  const netObs: Array<{ timestamp: number; value: number }> = [];
  const grossVals: number[] = [];
  const benchVals: number[] = [];
  const excessObs: Array<{ timestamp: number; value: number }> = [];

  const tierRows: Array<{ key: string; netRet: number; excessRet: number | null }> = [];
  const stratRows: Array<{ key: string; netRet: number; excessRet: number | null }> = [];
  const execRows: Array<{ key: string; netRet: number; excessRet: number | null }> = [];

  for (const { callout, outcome24h } of params.rows) {
    if (!outcome24h) {
      pending24hCount += 1;
      continue;
    }
    if (outcome24h.calloutPriceMissing || outcome24h.calloutNetReturnPct === null) {
      missingPriceCount += 1;
      continue;
    }
    const netRet = outcome24h.calloutNetReturnPct;
    const grossRet = outcome24h.calloutGrossReturnPct ?? netRet;
    const exRet = outcome24h.excessReturnPct;
    netObs.push({ timestamp: callout.timestamp, value: netRet });
    grossVals.push(grossRet);
    if (outcome24h.benchmarkNetReturnPct !== null) benchVals.push(outcome24h.benchmarkNetReturnPct);
    if (exRet !== null) excessObs.push({ timestamp: callout.timestamp, value: exRet });

    tierRows.push({ key: callout.tier, netRet, excessRet: exRet });
    stratRows.push({ key: callout.strategy, netRet, excessRet: exRet });
    execRows.push({ key: callout.executionStatus, netRet, excessRet: exRet });
  }

  const maturedCount = netObs.length;
  const matchedMaturedCount = excessObs.length;
  const unmatchedMaturedCount = maturedCount - matchedMaturedCount;

  const meanGrossReturnPct = meanOf(grossVals);
  const netVals = netObs.map((o) => o.value);
  const meanNetReturnPct = meanOf(netVals);
  const medianNetReturnPct = medianOf(netVals);
  const winRatePct =
    maturedCount > 0 ? round((netVals.filter((v) => v > 0).length / maturedCount) * 100, 2) : null;

  const netBoot = computeBlockBootstrapCI(netObs);
  const exVals = excessObs.map((o) => o.value);
  const meanBenchmarkNetReturnPct = meanOf(benchVals);
  const meanExcessReturnPct = meanOf(exVals);
  const medianExcessReturnPct = medianOf(exVals);
  const exBoot = computeBlockBootstrapCI(excessObs);

  const hasEnoughSample = maturedCount >= STAGE_O_MIN_MATURED_CALLOUTS;
  const hasEnoughDays = daysElapsed >= STAGE_O_MIN_DAYS_ELAPSED;

  let verdict: ValidationVerdict;
  let verdictReason: string;
  let calloutsPass: boolean | null = null;
  if (!hasEnoughSample || !hasEnoughDays) {
    verdict = 'INCONCLUSIVE';
    const missing: string[] = [];
    if (!hasEnoughSample) missing.push(`${maturedCount}/${STAGE_O_MIN_MATURED_CALLOUTS} matured callouts`);
    if (!hasEnoughDays) missing.push(`${daysElapsed}/${STAGE_O_MIN_DAYS_ELAPSED} days elapsed`);
    verdictReason = `INCONCLUSIVE — sample gates not yet met (${missing.join(', ')}).`;
  } else {
    const netPositiveCi =
      meanNetReturnPct !== null &&
      meanNetReturnPct > 0 &&
      netBoot.ci95 !== null &&
      netBoot.ci95[0] > 0;
    const excessPositiveCi =
      meanExcessReturnPct !== null &&
      meanExcessReturnPct > 0 &&
      exBoot.ci95 !== null &&
      exBoot.ci95[0] > 0;
    calloutsPass = netPositiveCi && excessPositiveCi;
    verdict = calloutsPass ? 'PASS' : 'FAIL';
    verdictReason = calloutsPass
      ? `PASS — net expectancy (${meanNetReturnPct}%) and excess return (${meanExcessReturnPct}%) both > 0 with 95% block-bootstrap CIs excluding zero.`
      : `FAIL — requires positive net expectancy AND positive matched excess return with 95% block-bootstrap CIs excluding zero (net=${meanNetReturnPct}%, netCI=${JSON.stringify(netBoot.ci95)}, excess=${meanExcessReturnPct}%, excessCI=${JSON.stringify(exBoot.ci95)}).`;
  }

  let paperStatus: PaperValidationStatus = 'PENDING';
  if (params.killSwitchTriggered) {
    paperStatus = 'FAIL';
  } else if (hasEnoughSample && hasEnoughDays) {
    paperStatus = params.wallet.equity > params.wallet.startingBalance ? 'PASS' : 'FAIL';
  }

  let branchingDiagnosis: string;
  if (verdict === 'INCONCLUSIVE') {
    branchingDiagnosis =
      'INCONCLUSIVE — continue frozen forward collection until 100+ matured 24h callouts AND 90 days elapsed.';
  } else if (verdict === 'PASS' && paperStatus === 'FAIL') {
    branchingDiagnosis = 'callouts pass + paper fails -> investigate execution/exits';
  } else if (verdict === 'FAIL' && paperStatus === 'FAIL') {
    branchingDiagnosis = 'both fail -> archive the scoring hypothesis too';
  } else if (verdict === 'PASS' && paperStatus === 'PASS') {
    branchingDiagnosis = 'both pass -> replicate prospectively before any deployment';
  } else {
    branchingDiagnosis =
      'callouts fail + paper positive -> likely luck or execution artifact; do not scale';
  }

  const freezeIntegrity = verifyFreezeIntegrity(params.baseDir);

  return {
    paperOnly: true,
    generatedAt: nowMs,
    freezeId: STAGE_O_FREEZE_ID,
    frozenAtIso: STAGE_O_FREEZE_ISO,
    horizonHours: STAGE_O_HORIZON_HOURS,
    costModel: {
      feeRatePctPerSide: feeRatePct,
      slippageBpsPerSide: slippageBps,
      roundTripNominalPct: round((2 * feeRatePct + (2 * slippageBps) / 100), 4)
    },
    gates: {
      minMaturedCallouts: STAGE_O_MIN_MATURED_CALLOUTS,
      minDaysElapsed: STAGE_O_MIN_DAYS_ELAPSED,
      bootstrapResamples: STAGE_O_BOOTSTRAP_RESAMPLES,
      bootstrapMethod: STAGE_O_BOOTSTRAP_METHOD,
      bootstrapSeed: STAGE_O_BOOTSTRAP_SEED
    },
    verdict,
    verdictReason,
    calloutsPass,
    paperStatus,
    branchingDiagnosis,
    daysElapsed,
    totalCallouts: params.rows.length,
    pending24hCount,
    maturedCount,
    matchedMaturedCount,
    unmatchedMaturedCount,
    missingPriceCount,
    blockCount: Math.max(netBoot.blockCount, exBoot.blockCount),
    meanGrossReturnPct,
    meanNetReturnPct,
    medianNetReturnPct,
    winRatePct,
    netReturnCi95: netBoot.ci95,
    meanBenchmarkNetReturnPct,
    meanExcessReturnPct,
    medianExcessReturnPct,
    excessReturnCi95: exBoot.ci95,
    byTier: buildBucketSummaries(tierRows),
    byStrategy: buildBucketSummaries(stratRows),
    byExecutionStatus: buildBucketSummaries(execRows),
    paperPortfolio: {
      startingBalance: params.wallet.startingBalance,
      equity: params.wallet.equity,
      cash: params.wallet.cash,
      drawdownPct: params.wallet.drawdownPct,
      peakEquity: params.wallet.peakEquity,
      killSwitchTriggered: params.killSwitchTriggered,
      killSwitchLimitPct: params.risk.maxDrawdownKillPct,
      paused: params.paused,
      pauseReason: params.pauseReason,
      realizedPnlUsd: params.wallet.realizedPnlUsd,
      unrealizedPnlUsd: params.wallet.unrealizedPnlUsd,
      totalFeesUsd: params.wallet.totalFeesUsd,
      totalSlippageUsd: params.wallet.totalSlippageUsd,
      openPositionsCount: params.openPositionsCount,
      closedTradesCount: params.closedTradesCount,
      fillsRecorded: params.closedTradesCount + params.openPositionsCount,
      skippedEntriesCount: params.skippedEntriesCount,
      totalSignalsRecorded: params.totalSignalsRecorded
    },
    freezeIntegrity
  };
}
