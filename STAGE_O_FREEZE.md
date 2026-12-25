# STAGE O — Frozen Forward Validation Spec

**Freeze ID:** `STAGE_O_FREEZE_2026_12_24_V1`  
**Frozen at:** `2026-12-24T07:03:00Z`  
**Mode:** `PAPER ONLY` — measurement only, no new indicators, no parameter changes, no promotion of failed strategies, no wiring/unwiring.

> Any subsequent change to any file listed under **Freeze Integrity Hashes** below is detected automatically by `verifyFreezeIntegrity()` and surfaced on `GET /api/validation/status` and `GET /api/validation/freeze`.

---

## 1. Frozen Krutons Scorer (`src/server/krutons.ts`)

- **Default Weights (`DEFAULT_KRUTONS_WEIGHTS`):**
  - `meanReversion`: `0.24`
  - `momentumTrend`: `0.22`
  - `volumeSurge`: `0.22`
  - `volatilityRegime`: `0.16`
  - `liquidity`: `0.16`
- **Weight Normalization Bounds:** `[0.04, 0.45]`, renormalized to `1.0` (rounding drift applied to `liquidity`).
- **Tier Boundaries (`getKrutonsTier`):**
  - `>= 90`: `Extreme`
  - `>= 70`: `High`
  - `>= 40`: `Medium`
  - `< 40`: `Low`
- **Liquidity Component:**
  - Auto-entry gating (2-input legacy fallback, no `depth1PctUsd`): `volScore = clamp((log10(volUsd) - 4.5) * 24, 5, 95)`, `spreadPenalty = clamp((spreadBps - 5) * 1.4, 0, 35)`, `liquidity = clamp(volScore - spreadPenalty + 5, 5, 100)`.
  - Display-only (when `depth1PctUsd` provided): `0.45 * volScore + 0.25 * spreadScore + 0.30 * depthScore`.
- **Global Live Auto-Entry Threshold:** `defaultKrutonsThreshold = 50` (`K >= 50`).

---

## 2. Frozen Classification & Tier Risk Rules (`src/server/classification.ts`)

- **Stage 3 Freeze Timestamp:** `2026-12-23T00:51:00-04:00`
- **Coin Tier Thresholds (`TIER_THRESHOLDS`):**
  - `major`: `minQuoteVol24h = 50_000_000`, `maxSpreadBps = 10`, `maxAtrPct1d = 6.0`
  - `mid`: `minQuoteVol24h = 5_000_000`, `maxSpreadBps = 20`, `maxAtrPct1d = 12.0`
  - `low_cap`: all remaining coins
- **Regime Thresholds (`REGIME_THRESHOLDS`):**
  - `adxPeriod = 14`, `emaPeriod = 200`, `minAdxTrending = 25`, `minEma200SeparationPct = 2.0`
- **Per-Tier Risk Rules (`TIER_RISK_RULES`):**
  - `major`: `sizeMultiplier = 1.0`, `maxRiskPerTradePct = 2.0`, `maxAllocationPerCoinPct = 25.0`, `krutonsThreshold = 50`
  - `mid`: `sizeMultiplier = 0.75`, `maxRiskPerTradePct = 1.5`, `maxAllocationPerCoinPct = 18.75`, `krutonsThreshold = 55`
  - `low_cap`: `sizeMultiplier = 0.5`, `maxRiskPerTradePct = 1.0`, `maxAllocationPerCoinPct = 12.5`, `krutonsThreshold = 65`

---

## 3. Frozen Live Strategies & Cell Gates (2 of 10 Enabled)

1. **`scan_squeeze_vol_1d_125`** (Stage 3.5 + Stage F override):
   - `major:ranging`: **LIVE**, `K >= 50`, `sizeMultiplier = 1.0x`
   - `mid:ranging`: **LIVE**, `K >= 55`, `sizeMultiplier = 0.75x`
   - `low_cap:trending`: **LIVE**, `K >= 50`, `sizeMultiplier = 1.0x` (Stage F override)
   - `low_cap:ranging`, `major:trending`, `mid:trending`: **HARD-BLOCKED**
2. **`vwap_r7_reclaim_trail30_btc_up`** (`VWAP_RECLAIM_SPEC`):
   - `vwapLen = 20`, `emaFastExitLen = 20`, `emaTrendLen = 50`, `volAvgLen = 20`, `minVolRatio = 1.25`, `initAtrMult = 2.0`, `minStopPct = 0.02`, `trailAtrMult = 3.0`, `btcEmaLen = 50`, `globalKrutonsThreshold = 50`
   - `major:ranging`, `mid:ranging`, `low_cap:trending`: **LIVE**, global `K >= 50`
   - `major:trending`, `mid:trending`, `low_cap:ranging`: **HARD-BLOCKED**
3. **Archived (NEVER live):** `rs_r9_fix6_top2` (`ARCHIVED_STRATEGIES`) — isolated shadow ledger only (`$25` min, `1x`).
4. **Paused / Shadow (7 others):** `squeeze_1d_bb30_atr25`, `scan_squeeze_vol_1d_150`, `squeeze_conf_1d_4h_uptrend`, `squeeze_conf_1d_4h_up_vol`, `mean_reversion`, `momentum_breakout`, `volatility_scanner`.

---

## 4. Frozen Paper Risk Limits, Kill Switch & Cost Model (`src/shared/types.ts`)

- `PAPER_ONLY = true`
- `startingBalance`: `$10,000` (bot wallet; separate manual wallet untouched)
- `maxRiskPerTradePct`: `2%` (hard limit)
- `maxConcurrentPositions`: `5` (hard limit)
- `maxAllocationPerCoinPct`: `25%` (hard limit)
- `maxDailyLossPct`: `5%` (daily pause; never overrides kill switch)
- `maxDrawdownKillPct`: `15%` (liquidates all open positions, sets `paused = true`, `killSwitchTriggered = true`; **never auto-resets**)
- `feeRatePct`: `0.1%` per side
- `slippageBps`: `10 bps` (`0.10%`) per side
- `defaultKrutonsThreshold`: `50`
- `maxHoldHours`: `24`
- **Planner (`src/server/planner.ts`):** `correlationLimit = 0.8`, `clusterCorrelationThreshold = 0.7`, `maxClusterExposurePct = 35%`, `lookbackDays = 30`, `minOverlapPoints = 15`.
- **Execution Quality Guard (`src/server/execution-guard.ts`, LOG-ONLY):** `maxSpreadBps = 20`, `maxSpreadShockMult = 3.0`, `minTrailingSamples = 3`, `trailingWindowMs = 30 min`, `maxEstOneWayCostBps = 25`, `minOppositeDepth50BpsMult = 5.0`, `deferWindowMs = 5 min`, `logOnly = true`.

---

## 5. Frozen Stage O Forward Validation Protocol (`src/server/validation.ts`)

- **Horizon:** Exact **`+24h`** (`callout.timestamp + 86_400_000 ms`), independent of Stage G stop/target exits.
- **Cost & direction adjustment:** Multiplicative `fillEntry` / `fillExit` with `0.1%` fee + `10 bps` slippage per side. Missing exit prices are marked `calloutPriceMissing = true` (never fabricated as `0%`).
- **Immutability:** SQLite `BEFORE UPDATE` and `BEFORE DELETE` triggers protect `callouts`, `callout_outcomes`, `callout_matched_benchmarks`, and `callout_24h_outcomes`. Losing and rejected/blocked callouts are never deleted.
- **Matched benchmark (zero lookahead):** Fixed strictly at publication time from fresh contemporaneous watchlist peers matching **exact same `tier`**, **`liquidityBand`**, and **`direction`**, excluding the callout symbol.
  - `liquidityBand`: `tight` (`spread <= 5 bps` and `depth >= $100k` when present), `normal` (`spread <= 15 bps` and `depth >= $25k` when present), `wide` (otherwise), `unknown` (missing spread).
  - Peer `direction`: `botDirection` (`LONG`/`SHORT`) when active; otherwise `trending_up` or `priceChange24h >= 0` → `long`, else `short`.
  - If zero peers match, recorded honestly as `matchQuality = 'no_match'` and excluded from paired excess-return averages.
- **Bootstrap CI:** Deterministic UTC-day block bootstrap (`B = 2,000`, seed `20261224`), clustering callouts published on the same UTC date.
- **Pass / Fail / Inconclusive Gate:**
  - `INCONCLUSIVE` if `maturedCount < 100` **OR** `daysElapsed < 90`.
  - `PASS` requires `meanNetReturnPct > 0` (95% CI lower bound `> 0`) **AND** `meanExcessReturnPct > 0` (95% CI lower bound `> 0`) on `100+` matured callouts after `90+` days.
  - Otherwise `FAIL`.
- **Branching Rule (recorded, never executed automatically):**
  - `callouts pass + paper fails` -> investigate execution/exits
  - `both fail` -> archive the scoring hypothesis too
  - `both pass` -> replicate prospectively before any deployment

---

## 6. Freeze Integrity SHA-256 Hashes

| File | SHA-256 |
|---|---|
| `src/server/krutons.ts` | `df480ae994542a1eae0a97ef1c62b3d5a550ed903dfc259b3d86726e8024b18c` |
| `src/server/classification.ts` | `829c9a87e988b5c73bb51a5e6a25fdb514591b024d3585471e1e0a29cf3d5241` |
| `src/server/vwap-reclaim.ts` | `d9e42897d143cea7a6e274d1a3d51bdbe702eac622d4914a6a9b355ff96b4c5b` |
| `src/server/planner.ts` | `458b60da44f5d6b41995c992ccb59f8b59a654a04666b38c29358675aa9beeca` |
| `src/server/strategies.ts` | `5d74c23b659414bd5f56bebad63fcc1fb963f2e0a720fbc8c9b28ee8da6efc84` |
| `src/server/execution-guard.ts` | `73d18f318089aa8a62280bc03d8cf98aebc8a2d4ed96f19aafaa3b3c856d744c` |
| `data/stage35_2018_2026_results.json` | `4bcc6df4e9bce029423a618594eea2125641fcf9d826332d2ada5939f5511de4` |
| `data/stage_c/stage_c_611_results.json` | `4b438630907707743462a11f41d94aadbad34df8eb886366009ca9542f79a34c` |
