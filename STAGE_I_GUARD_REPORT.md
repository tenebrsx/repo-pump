# Stage I Report — Execution Quality Guard (LOG-ONLY, VWAP First)

> **PAPER ONLY — LOG-ONLY on live entries.** Records verdicts and metrics without blocking, deferring, or rejecting any live entry. Protective exits (stops/trailing stops/kill-switch) bypass the guard unconditionally.
> **Zero taker-flow filter** (Stage H proved it does not help). **Zero invented historical spread/depth/OI** from OHLCV.

---

## 1. What Was Built
1. **Guard module** — [execution-guard.ts](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/execution-guard.ts):
   - Exported Dot hypotheses (never silently tuned): `maxSpreadBps = 20`, `maxSpreadShockMult = 3.0` (vs trailing `30m` median, min `3` samples), `minOppositeDepth50BpsMult = 5.0` (`opp 50 bps depth >= 5x order notional`), `maxEstOneWayCostBps = 25` (walk-the-book VWAP fill cost vs mid), `deferWindowMs = 300_000` (`5 min`).
   - `computeDepthBands()` — exact USD depth within `10 / 25 / 50 bps` of mid on both sides.
   - `walkTheBookVwap()` — level-by-level opposite-side book sweep returning VWAP fill price, one-way cost in bps, `levelsUsed`, and `depthFilledFully`.
   - `evaluateProtectiveExitGuard()` — hard contract always returning `{ verdict: 'clear', neverDeferred: true }`.
   - `evaluateCrowdingFlag()` — **experimental, flag-only** (book imbalance `50 bps` + `24h` funding percentile vs `90d` + `24h` OI change; longs flagged if funding `> 90th pct` + OI `> +10%`). Never alters `verdict`; never folded into Krutons conviction. Marks `status: 'unavailable'` when `fapi` returns HTTP `451`.
   - `ExecutionGuardMonitor` — seeds real history from [liquidity_snapshots.ndjson](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/data/stage_h/liquidity_snapshots.ndjson) and polls live `data-api.binance.vision/api/v3/depth?limit=50` (MEXC fallback for MEXC pairs) every `30s`.
2. **Upgraded standalone collector** — [collect-liquidity-snapshots.ts](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/collect-liquidity-snapshots.ts) (restarted as PID `18004`):
   - Now fetches `limit=50` and writes `bidDepth10BpsUsd`, `bidDepth25BpsUsd`, `bidDepth50BpsUsd`, `askDepth10BpsUsd`, `askDepth25BpsUsd`, `askDepth50BpsUsd`, and top-20 `bids`/`asks` levels while keeping all legacy `±1%` fields. Records `funding: null, oi: null, perpDataUnavailableReason: 'fapi HTTP 451'`.
3. **Integration (LOG-ONLY):**
   - [callouts.ts](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/callouts.ts): every Stage G callout immutably stores `guard` (`verdict`, `reason`, `spreadBps`, `spreadShockMult`, `oppositeDepth50BpsUsd`, `estOneWayCostBps`, `crowding`).
   - [engine.ts](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/engine.ts): attaches `guard` to `ScannerEntry`, `SignalEvent`, and `CalloutRecord`; logs `[exec-guard] LOG-ONLY ...` for VWAP and non-clear signals without blocking/deferring any trade.
   - [manual.ts](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/manual.ts): exposes read-only `guard` on `ManualBotHint`.
   - [index.ts](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/index.ts): exposes `GET /api/guard` (read-only).
4. **UI guard badge** — [ExecutionGuardBadge.tsx](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/client/ExecutionGuardBadge.tsx), mounted on Terminal coin panel & Recent Signals in [App.tsx](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/client/App.tsx) and the read-only Bot hint bar in [ManualTrading.tsx](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/client/ManualTrading.tsx).

---

## 2. Real-Snapshot Replay Results

Verified directly from [guard_replay_results.json](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/data/stage_i/guard_replay_results.json) (script: [research-stage-i-guard-replay.ts](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/research-stage-i-guard-replay.ts)).

- **Window:** `2026-12-24T02:01:30.728Z` → `2026-12-24T02:50:07.902Z` (`48.6 min`, `990` real snapshots across `36` symbols).
- **Data disclosure:** All `990` replay rows pre-date the `10/25/50 bps + raw levels` collector upgrade (`legacy1PctDepthOnlyRows: 990`, `upgraded10_25_50BpsRows: 0`), so replay depth used `±1%` opposite depth and one-way cost defaulted to `spreadBps / 2` (upgraded rows started immediately at `02:51:15Z`).
- **Live entry overlap in this 48.6-min window:** `overlappingSignals = 0`, `overlappingCallouts = 0`, `overlappingTrades = 0` (no live entries occurred during this window yet — so replay measures execution-quality filtering across all live market snapshots, **not** realized strategy P&L delta).

### Comparison vs Matched-Rate Random-Skip Control
| Notional | Clear % (n) | Deferred % (n) | Rejected % (n) | Reasons | Avg Spread (All / Kept / Skipped / Rand) | Avg 1-Way Cost (All / Kept / Rand) | Avg Opp Depth (All / Kept / Rand) |
|---|---:|---:|---:|---|---|---|---|
| **$1,000** | 90.81% (899) | 0% (0) | 9.19% (91) | `spread_gt_20bps: 63`, `opp_depth_lt_5x_notional: 54` | 8.29 / **6.81** / 22.97 / 8.33 bps | 4.15 / **3.41** / 4.17 bps | $159,669 / **$175,082** / $155,057 |
| **$2,500** | 77.78% (770) | 0% (0) | 22.22% (220) | `opp_depth_lt_5x_notional: 213`, `spread_gt_20bps: 63` | 8.29 / **5.69** / 17.40 / 8.33 bps | 4.15 / **2.85** / 4.17 bps | $159,669 / **$203,232** / $159,612 |

**Most rejected symbols at `$1,000`:** `TLMUSDT` (`38/48`, `24.35 bps`), `DIAUSDT` (`25/40`, `20.01 bps`), `ZILUSDT` (`17/49`, thin depth `$5,469`), `SOMIUSDT` (`6/49`), `RVNUSDT` (`2/35`), `HOMEUSDT` (`1/1`), `PLUMEUSDT` (`1/4`), `ARKUSDT` (`1/5`).

**Takeaway:**
- On execution cost/liquidity metrics alone, the guard clearly beats matched-rate random skipping: avg spread dropped from `8.29` → `6.81 bps` (`$1k`) / `5.69 bps` (`$2.5k`) vs `8.33 bps` random, and avg opposite depth rose from `$159,669` → `$175,082` (`$1k`) / `$203,232` (`$2.5k`).
- **Real-world note on `$2,500` sizing:** at a full 25% slot (`$2,500`), `5x` opposite depth (`$12,500`) rejected `100%` of `SOMIUSDT`, `ZILUSDT`, `TLMUSDT`, and `ARKUSDT` snapshots, and `37/40` of `DIAUSDT`.
- **Not yet verified:** P&L impact on actual VWAP/Squeeze live entries (`0` live entries overlapped the first 48.6-min window) and crowding flag (perp funding/OI blocked by `fapi` HTTP `451`). Keep guard **LOG-ONLY** until real live entries accumulate!

---

## 3. QA & Live Verification
- `npm run typecheck` — passed
- `npm run build` — passed
- `npm test` — **`35/35` passed across `15` suites** (`0` fail, `0` skipped, `0` cancelled)
- **Live server:** `http://localhost:3030` (`node` PID `18025`, supervisor PID `18020`), `2 of 10` active (`scan_squeeze_vol_1d_125`, `vwap_r7_reclaim_trail30_btc_up`), RS archived in shadow, threshold `50`, bot wallet `$9,890.95` (`0` open), manual wallet `$9,738.83` (`0` open, `0` orders).
- **`GET /api/guard`:** `logOnly: true`, `strategyScope: 'vwap_first'`, `trackedSymbols: 36` (`clear: 31`, `rejected: 5` initially, updating live from `data-api.binance.vision`).
- **Upgraded collector:** PID `18004` actively appending real `10/25/50 bps` + top-20 `bids`/`asks` snapshots to [liquidity_snapshots.ndjson](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/data/stage_h/liquidity_snapshots.ndjson).
