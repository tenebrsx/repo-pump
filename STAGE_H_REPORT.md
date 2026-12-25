# Stage H Report — Frozen Restart, Dot Final RS Round, MR Hint Re-Check & Liquidity Flow Guard

> **PAPER ONLY — Measurement only. No wiring/unwiring, no threshold/risk/wallet/Manual/Candles-Line changes.**
> All numbers below are verified directly from [rs_final_round_results.json](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/data/stage_h/rs_final_round_results.json), [mr_and_taker_flow_results.json](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/data/stage_h/mr_and_taker_flow_results.json), live `/api/snapshot` & `/api/manual/snapshot`, [engine.ts](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/engine.ts), and [engine.log](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/logs/engine.log).

---

## 1. Live Server Restart (Frozen Config) & Kill-Switch Code Audit

- **Server:** Restarted via `./start.sh` on `http://localhost:3030` (supervisor PID `9077`).
- **Live state verified via `/api/snapshot` & `/api/manual/snapshot`:**
  - `paperOnly: true`, `running: true`, `paused: false`, `killSwitchTriggered: false`
  - **Bot wallet:** equity `$9,890.95`, cash `$9,890.95`, `0` open positions
  - **Manual wallet (separate):** equity `$9,738.83`, available margin `$9,738.83`, `0` open positions, `0` open orders
  - **Global Krutons threshold:** `50` (`defaultKrutonsThreshold: 50`)
  - **Active live strategies (`3 of 10`):** `scan_squeeze_vol_1d_125`, `rs_r9_fix6_top2`, `vwap_r7_reclaim_trail30_btc_up`
  - **Feeds:** Binance connected (`81` live symbols, `92ms`), MEXC connected (`5` live symbols, `195ms`)
  - **RS rotation log confirmed:** `[rs-rotation] RISK-OFF: BTC 47093.68 <= SMA200 68558.12 — rotating to cash.`
  - **Shadow ledger:** `7` paused strategies at `$25` min (1x), `10` open shadow positions, main wallet untouched.

### 15% MTM Kill Switch — Code Audit (YES: liquidates & blocks until explicit reset)
- **Trigger:** [engine.ts:925–928](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/engine.ts#L925-L928) — `recomputeWallet()` checks `!this.killSwitchTriggered && this.wallet.drawdownPct >= this.risk.maxDrawdownKillPct` (15% of peak marked-to-market equity).
- **Liquidate + persist halt:** [engine.ts:2017–2030](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/engine.ts#L2017-L2030) — `triggerKillSwitch()` closes every open position with reason `'kill_switch'`, sets `paused = true`, `killSwitchTriggered = true`, calls `saveFlags()`.
- **No auto-clear on new UTC day:** [engine.ts:891](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/engine.ts#L891) — auto-resume on daily reset explicitly requires `&& !this.killSwitchTriggered`.
- **Entry block:** [engine.ts:946–949](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/engine.ts#L946-L949) — `runEvaluationLoop()` returns early whenever `paused || killSwitchTriggered || backtestInProgress`.
- **Explicit reset only:** [engine.ts:2007–2015](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/engine.ts#L2007-L2015) — only `resume()` clears `killSwitchTriggered`.

---

## 2. Dot Final Bounded RS Round (`611` Coins, PIT Monthly Tiers, Delisted Incl.)

**Setup:** [research-stage-h-rs.ts](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/research-stage-h-rs.ts) → [rs_final_round_results.json](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/data/stage_h/rs_final_round_results.json) (`12.1s`). Fixed portfolio sim: 5-slot cap, cash check, 30d corr guard, continuous MTM DD, `0.1%` fee + `10 bps` slippage/side, actual perp funding included (`201/201` covered). Validity rule: `80+` coins and `20+` trades.

### KILL SWITCH ON (`15%` MTM) — Every variant killed early
| Variant | Trades | Final Eq | Ret % | Exp % | PF | MTM DD | IS % (n) | OOS % (n) | Fresh 24–26 | WF | Ex-Top1 ($) | Killed Date (DD) | Verdict |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| `rs_orig` | 20 | $12,048.38 | +20.48% | +8.858% | 1.94 | 15.11% | +8.858% (20) | 0% (0) | 0% (0) | 1/3 | +$92.86 (MATIC) | 2019-08-14 (15.08%) | **FAIL** |
| `rs_1` | 26 | $9,485.67 | −5.14% | −1.277% | 0.79 | 16.12% | −1.277% (26) | 0% (0) | 0% (0) | 1/3 | −$923.59 (BTC) | 2020-04-30 (16.08%) | **FAIL** |
| `rs_2` | 13 | $9,399.42 | −6.01% | −3.559% | 0.53 | 15.76% | −3.559% (13) | 0% (0) | 0% (0) | 1/3 | −$843.22 (BTT) | 2019-07-16 (15.75%) | **INSUFFICIENT_DATA** |
| `rs_3` (abs mom) | 16 | $10,195.51 | +1.96% | +1.491% | 1.11 | 16.51% | +1.491% (16) | 0% (0) | 0% (0) | 1/3 | −$1,396.16 (LINK) | 2019-08-09 (16.47%) | **INSUFFICIENT_DATA** |
| `rs_4` | 19 | $11,848.14 | +18.48% | +8.618% | 1.82 | 16.57% | +8.618% (19) | 0% (0) | 0% (0) | 1/3 | −$107.38 (MATIC) | 2019-08-14 (16.53%) | **INSUFFICIENT_DATA** |
| `rs_5` | 19 | $14,337.32 | +43.37% | +16.243% | 5.80 | 16.21% | +16.243% (19) | 0% (0) | 0% (0) | 2/3 | +$2,589.54 (MATIC) | 2020-02-24 (16.16%) | **INSUFFICIENT_DATA** |
| `rs_combo_1_3` | 76 | $14,948.26 | +49.48% | +4.750% | 1.69 | 15.46% | +4.750% (76) | 0% (0) | 0% (0) | 3/3 | +$3,608.44 (MATIC) | 2021-04-19 (15.43%) | **FAIL** |
| `rs_random_top2` | 29 | $9,388.70 | −6.11% | −1.484% | 0.78 | 16.37% | −1.484% (29) | 0% (0) | 0% (0) | 2/3 | −$1,212.32 (BCHABC) | 2019-08-21 (16.34%) | **FAIL** |

### KILL SWITCH OFF (`15%` MTM disabled — full-period view)
| Variant | Trades | Final Eq | Ret % | Exp % | PF | MTM DD | IS % (n) | OOS % (n) | Fresh 24–26 (n) | WF | Ex-Top1 ($) | Funding ($) | Verdict |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `rs_orig` | 346 | $7,865.89 | −21.34% | +1.199% | 0.98 | 76.96% | +5.554% (192) | −4.230% (154) | −4.491% (140) | 1/3 | −$10,647.47 (CHZ) | −$5,234.89 | **FAIL** |
| `rs_1` | 309 | $8,861.69 | −11.38% | +0.364% | 0.98 | 63.01% | +1.824% (162) | −1.244% (147) | −1.741% (136) | 2/3 | −$3,568.30 (1000PEPE) | +$404.22 | **FAIL** |
| `rs_2` | 289 | $16,195.81 | +61.96% | +2.276% | 1.10 | 55.30% | +3.706% (162) | +0.453% (127) | +0.672% (116) | 1/3 | −$1,570.45 (CHZ) | −$901.87 | **PASS (hollow)** |
| `rs_3` (abs mom) | 327 | $5,665.75 | −43.34% | −0.629% | 0.92 | 77.37% | +1.597% (173) | −3.129% (154) | −4.296% (140) | 1/3 | −$10,821.56 (BAND) | −$708.82 | **FAIL** |
| `rs_4` | 247 | $7,326.20 | −26.74% | +0.895% | 0.96 | 70.90% | +3.367% (148) | −2.802% (99) | −6.580% (92) | 1/3 | −$8,730.61 (CHZ) | −$3,339.00 | **FAIL** |
| `rs_5` | 180 | $13,474.42 | +34.74% | +2.759% | 1.06 | 61.32% | +9.401% (113) | −8.444% (67) | −10.245% (53) | 2/3 | −$5,303.49 (CHZ) | −$1,070.72 | **FAIL** |
| `rs_combo_1_3` | 295 | $12,042.46 | +20.42% | +1.174% | 1.04 | 56.58% | +2.395% (150) | −0.089% (145) | −0.462% (134) | 2/3 | −$467.40 (HBAR) | +$463.61 | **FAIL** |
| `rs_random_top2` | 435 | $8,069.08 | −19.31% | −0.088% | 0.95 | 55.97% | +1.192% (255) | −1.901% (180) | −2.408% (162) | 2/3 | −$4,815.93 (ETC) | −$80.91 | **FAIL** |

### Random Top-2 Seed Sensitivity (`KILL=OFF`, 5 extra seeds)
| Seed | Trades | Final Eq | Exp % | PF | MTM DD |
|---:|---:|---:|---:|---:|---:|
| 101 | 435 | $14,908.61 | +1.123% | 1.08 | 45.74% |
| 202 | 434 | $20,401.28 | +1.728% | 1.14 | 38.59% |
| 303 | 439 | $40,495.93 | +3.337% | 1.23 | 52.03% |
| 404 | 432 | $35,343.57 | +2.849% | 1.25 | 42.04% |
| 505 | 446 | $10,499.99 | +0.475% | 1.01 | 57.17% |

> **PLAIN VERDICT: RS ROTATION IS DEAD — RECOMMEND ARCHIVING IT.**
> - Every single variant (`8/8`) tripped the `15%` MTM kill switch (earliest `rs_2` on `2019-07-16`, latest `rs_combo_1_3` on `2021-04-19`).
> - Under `KILL=OFF`, **every single RS variant is net negative excluding its single biggest winning coin (`exTop1 < $0`)**.
> - `rs_2` technically checked the IS/OOS/Fresh boxes, but is hollow: `WF 1/3` (folds 2 and 3 both negative), `exTop1 = −$1,570.45` (carried by `CHZUSDT` `+$7,766.26`), killed after `13` trades, and **beaten on final equity, expectancy, PF, and drawdown by 2 of 5 random Top-2 seeds (`303`, `404`)**.
> - Archiving / unwiring stays the **user's decision** — nothing was touched live.

---

## 3. MR `low_cap` Re-Check with `'mean_reversion'` Krutons Hint

**Universe disclosure:** `Spot 410` pairs scored via `data-api.binance.vision` (`1,684/1,684` candidates cached in [mr_h1_k_mr_hint_cache.ndjson.gz](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/data/stage_h/mr_h1_k_mr_hint_cache.ndjson.gz)). The `201` perp-primary pairs could **not** be scored for `1h` Krutons because `fapi.binance.com` returns HTTP `451` from this host — never bypassed or silently zeroed.

| Run | Trades | Final Eq | Net $ | Exp % | PF | MTM DD | IS % (n) | OOS % (n) | Fresh 24–26 (n) | WF | Ex-Top1 ($) | Skip K | Verdict |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| Stage F ref (`momentum_breakout` hint, KILL=OFF) | 188 | $35,314.19 | +$25,314.19 | +4.229% | 1.91 | 23.82% | +2.697% (87) | +5.549% (101) | +4.540% (93) | — | — | 1,065 | Ref |
| **Stage H (`mean_reversion` hint, KILL=OFF)** | **203** | **$26,561.99** | **+$16,610.67** | **+2.924%** | **1.63** | **26.88%** | **+0.075% (87)** | **+5.060% (116)** | **+4.376% (108)** | **3/3** | **+$12,995.06 (ZEN)** | 1,114 | **PASS** |
| Stage H (`mean_reversion` hint, KILL=ON) | 42 | $9,154.05 | −$845.95 | −0.849% | 0.82 | 15.08% | −0.849% (42) | 0% (0) | 0% (0) | 1/3 | −$1,575.44 (TCT) | 158 | **FAIL** (killed 2022-09-18) |

> **Takeaway:** With the proper `'mean_reversion'` hint on `spot410`, MR `low_cap` **still passes under `KILL=OFF`** (`WF 3/3`, broad `exTop1 +$12,995.06`), though it is weaker than Stage F's accidental `'momentum_breakout'` hint (`+2.924%` vs `+4.229%`, PF `1.63` vs `1.91`, and `IS +0.075%` is razor-thin). Under `KILL=ON`, it hits the `15%` MTM kill switch on `2022-09-18` after `42` trades. Perp `201` gap remains open due to `fapi` HTTP `451`.

---

## 4. Liquidity — Dot Execution Quality Guard (Taker-Flow Imbalance Test)

**No invented historical spread, depth, or OI.** Only real Binance daily candle taker-flow imbalance was tested:
`flow = (2 * takerBuyQuoteAssetVolume - quoteAssetVolume) / quoteAssetVolume > 0`
on `Spot 410` (`0` missing). Every candidate including rejected entries and matched-rate random skips is logged in [taker_flow_candidates.ndjson.gz](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/data/stage_h/taker_flow_candidates.ndjson.gz).

### Portfolio Simulation Comparison (`KILL=OFF` + `KILL=ON`)
| Strategy / Pool | Accept % | Mode | Trades | Final Eq | Exp % | PF | MTM DD | IS % | OOS % | F24–26 % | WF | Ex-Top1 ($) | Verdict |
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `vwap_live_cells` (maj:r, mid:r, low:t, K≥50) | 70.3% | Base KILL=ON | 56 | $15,695.56 | +4.433% | 1.94 | 15.84% | +4.433% | — | — | 3/3 | +$3,651.90 | FAIL (killed 2020-09-21) |
| `vwap_live_cells` | 70.3% | Flow>0 KILL=ON | 83 | $50,788.12 | +28.691% | 5.51 | 15.77% | +28.691% | — | — | 3/3 | +$30,183.23 | FAIL (killed 2021-04-18) |
| `vwap_live_cells` | 70.3% | Base KILL=OFF | 684 | $44,055.78 | +3.549% | 1.12 | 65.48% | +8.523% | −1.007% | −1.099% | 2/3 | +$11,075.32 | FAIL |
| `vwap_live_cells` | 70.3% | **Flow>0 KILL=OFF** | 591 | **$22,542.81** | **+2.780%** | **1.07** | **71.07%** | +9.199% | −2.582% | −2.714% | 1/3 | **−$3,954.92** | **FAIL** |
| `vwap_live_cells` | 70.3% | **Random KILL=OFF** | 595 | **$78,911.26** | **+4.713%** | **1.22** | **54.79%** | +9.896% | +0.012% | −0.484% | 2/3 | **+$45,714.87** | Control |
| `s125_live_cells` (maj:r K≥50, mid:r K≥55) | 70.9% | Base KILL=ON | 145 | $23,329.74 | +6.286% | 1.98 | 15.61% | +6.286% | — | — | 3/3 | +$7,153.86 | FAIL (killed 2021-12-13) |
| `s125_live_cells` | 70.9% | Flow>0 KILL=ON | 90 | $17,617.97 | +5.393% | 2.14 | 15.15% | +5.393% | — | — | 3/3 | +$5,959.84 | FAIL (killed 2021-10-14) |
| `s125_live_cells` | 70.9% | Base KILL=OFF | 556 | $11,094.18 | +0.206% | 1.02 | 69.59% | +2.045% | −2.029% | −1.752% | 2/3 | −$5,115.16 | FAIL |
| `s125_live_cells` | 70.9% | **Flow>0 KILL=OFF** | 461 | **$9,909.24** | **−0.253%** | **1.00** | **67.37%** | +1.431% | −2.146% | −1.839% | 1/3 | **−$5,715.64** | **FAIL** |
| `s125_live_cells` | 70.9% | **Random KILL=OFF** | 474 | **$11,528.06** | **+0.462%** | **1.03** | **57.71%** | +2.551% | −1.969% | −1.814% | 2/3 | **−$3,506.04** | Control |
| `s125_low_cap_trending` (K≥50, 0.5x) | 65.9% | Base KILL=ON | 265 | $30,797.01 | +9.387% | 1.74 | 15.92% | +9.387% | — | — | 1/3 | +$16,421.06 | FAIL (killed 2022-06-12) |
| `s125_low_cap_trending` | 65.9% | Flow>0 KILL=ON | 337 | $34,786.82 | +7.933% | 1.61 | 15.68% | +7.933% | — | — | 3/3 | +$20,916.86 | FAIL (killed 2023-07-09) |
| `s125_low_cap_trending` | 65.9% | Base KILL=OFF | 712 | $56,265.09 | +5.043% | 1.38 | 23.07% | +7.419% | +0.704% | +0.761% | 2/3 | +$36,860.47 | **PASS** |
| `s125_low_cap_trending` | 65.9% | **Flow>0 KILL=OFF** | 736 | **$50,347.29** | **+4.374%** | **1.36** | **26.44%** | +6.888% | +1.460% | +1.594% | 3/3 | **+$30,863.55** | **PASS (worse)** |
| `s125_low_cap_trending` | 65.9% | **Random KILL=OFF** | 714 | **$76,516.23** | **+5.914%** | **1.43** | **25.62%** | +8.970% | +1.933% | +2.150% | 3/3 | **+$53,249.08** | Control |

**Candidate-level accepted vs rejected avg expectancy:**
- `vwap_live_cells`: accepted `+3.739%` vs rejected `+3.097%` (random `+2.637%`)
- `s125_live_cells`: accepted `+0.281%` vs rejected `+0.023%` (random `+1.756%`)
- `s125_low_cap_trending`: accepted `+4.691%` vs rejected `+5.721%` (random `+4.501%`)

> **VERDICT: Taker-flow imbalance (`flow > 0`) DOES NOT HELP.** In the actual portfolio simulation (`KILL=OFF`), the matched-rate **random-skip control beat `flow > 0` on all 3/3 strategies** (higher final equity, higher expectancy, higher PF, lower MTM drawdown, and higher `exTop1`). Do **not** deploy `flow > 0` as a live filter.

### Forward Liquidity Snapshot Collector (Built & Running)
- **Built:** [collect-liquidity-snapshots.ts](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/collect-liquidity-snapshots.ts) — standalone, read-only daemon polling `data-api.binance.vision/api/v3/ticker/bookTicker` + `depth?limit=20` every `60s`.
- **Running:** PID `9798` ([liq-collector.pid](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/logs/liq-collector.pid), [liq-collector.log](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/logs/liq-collector.log)) writing to [liquidity_snapshots.ndjson](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/data/stage_h/liquidity_snapshots.ndjson) (**`60` snapshots captured** at report time; zero writes to SQLite or live trading).
- **Explicitly NOT built:** No synthetic/backfilled historical spread, depth, or OI data.

---

## 5. QA Verification Summary
- `npm run typecheck` — passed
- `npm run build` — passed
- `npm test` — **`28/28` passed across `13` suites** (`0` fail, `0` skipped, `0` cancelled)
- **Live server:** running frozen config on `http://localhost:3030` (PID `9077`), `3 of 10` active, threshold `50`, bot `$9,890.95`, manual `$9,738.83`.
