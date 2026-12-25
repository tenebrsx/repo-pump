# Stage F — Closing the Remaining Parity Gaps (Measurement Only)

**Date:** `2026-12-23`  
**Scope:** Close Stage E's 3 disclosed parity gaps and re-run the candidates under real live rules (`5`-concurrent cap, cash check, dynamic equity, MTM DD, `5%` daily loss pause, `15%` MTM kill switch, `30d` correlation guard, causal `1h` Krutons). **NO live wiring/unwiring, NO threshold, risk-limit, or wallet changes.**  
**Data:** `data/stage_f/stage_f_results.json` (`258.4s`), `data/stage_f/h1_krutons_intraday_cache.ndjson.gz` (`9,705` valid spot `1h` entries, `0` misses).

---

## 1. Honest Status of the 3 Gaps
| Gap | Status | Plain explanation |
|---|---|---|
| **(1) Intraday vs daily-close entry timing** | **PARTIALLY CLOSED** *(honest limit)* | Sub-hour (`1m` / `2.5s` tick) replay back to `2018` across `611` coins (`~960M` `1m` bars) is **not feasible** on free public REST. Measured down to entry-day `1h` bars for Spot `410` pairs. **Critical bias warning:** the `INTRA1H` simulation below is **lookahead-biased** because it only tested days that *already closed* above the trigger at `23:59 UTC` (ignoring intraday wick fakeouts that rolled over before close — explaining why `drift` averaged `-1.2%` to `-3.8%`!). **Use `CLOSE` (`410 FULL CLOSE` & `611 CORR K>=0`) as the true unbiased verdicts.** |
| **(2) `30d` correlation guard** | **CLOSED (all `611` coins)** | Reuses `coordinateCandidates()` from `src/server/planner.ts` verbatim (`corr > 0.80` block, `> 0.70` cluster cap `35%`, same-coin dedup, EV ranking). |
| **(3) Krutons gating (`K ≥ 50/55`)** | **CLOSED for Spot `410` (`9,705/9,705`)** | Fetched via Binance's official public spot mirror **`data-api.binance.vision`** (`0` misses). **`fapi.binance.com` returned HTTP `451` (restricted location)** after the host restart, so the `1,427` perp-primary candidate entries (`201` pairs) could **NOT** be scored — never bypassed, never silently zeroed. Reported side-by-side: **`611` CORR `K ≥ 0`** (full universe) and **`410` FULL `K ≥ 50/55`** (100% K-gated spot). *(Note: Stage F scored `mr_low_cap` with `'momentum_breakout'` hint, matching Stage 3.5/D helper; Krutons ranks setups and does NOT predict wins.)* |

---

## 2. Unbiased Results Side-by-Side (Stage C vs Stage E vs Stage F)

| Case | Stage C / E Baseline (`no corr, K≥0`) | Stage F `611` CORR `K≥0` (`KILL=OFF`) | Stage F `410` FULL `CLOSE` (`corr + K≥50/55, KILL=OFF`) | Stage F `410` `KILL=ON` (`15%` MTM) | Bias-Warned `INTRA1H`* |
|---|---|---|---|---|---|
| **`_125` live cells** (`maj:r K≥50, mid:r K≥55`) | E: `683t`, `$8,329` (`-16.71%`), exp `-0.429%`, DD `83.47%` | `635t`, `$10,180` (`+1.8%`), exp `-0.049%`, PF `1.00`, DD `73.24%`, OOS `-2.05%` → **FAIL** | **`556t`, `$11,094` (`+10.94%`), exp `+0.206%`, PF `1.02`, DD `69.59%`, IS `+2.045%` / OOS `-2.029%` / F24-26 `-1.752%` → FAIL** | `145t`, `$23,330`, killed `2021-12-13` @ `15.61%` | `550t`, `$41,272`, drift `-1.732%` *(biased)* |
| **`_125 low_cap:trending` (`K≥50, 0.5x`)** | C: `2,525t +3.32% PF 1.46` | **`825t`, `$65,705` (`+557.05%`), exp `+4.90%`, PF `1.33`, DD `23.01%`, IS `+7.419%` / OOS `+1.431%` / F24-26 `+1.204%` → PASS** | **`712t`, `$56,265` (`+462.65%`), exp `+5.043%`, PF `1.38`, DD `23.07%`, IS `+7.419%` / OOS `+0.704%` / F24-26 `+0.761%` → PASS** | `265t`, `$30,797`, killed `2022-06-12` @ `15.92%` | `717t`, `$194,847`, drift `-3.163%` *(biased)* |
| **`_125 low_cap:trending` (`K≥65, 0.5x`)** | *(Stage 3 tier bar)* | *(same as K≥0 above)* | `620t`, `$25,095` (`+150.95%`), exp `+2.743%`, PF `1.23`, DD `35.32%`, OOS `-0.602%`, F24-26 `-0.581%` → **FAIL** | `333t`, `$24,168`, killed `2023-08-07` @ `15.38%` | `616t`, `$116,183`, drift `-3.832%` *(biased)* |
| **`RS` Top-2** (`mid/low`, `maj` blocked, no K) | E: `364t`, `$955` (`-90.45%`), exp `-4.252%`, DD `92.51%` | `364t`, `$955` (`-90.45%`), exp `-4.252%`, PF `0.71`, DD `92.51%`, OOS `-7.321%` → **FAIL** | `356t`, `$2,057` (`-79.43%`), exp `-2.627%`, PF `0.75`, DD `84.47%`, OOS `-3.712%` → **FAIL** | `11t`, `$10,586`, killed `2019-05-30` @ `16.93%` | *(no trigger diff)* → **FAIL** |
| **`VWAP` live cells** (`maj:r, mid:r, low:t, K≥50`) | E: `738t`, `$367,874`, exp `+6.777%`, DD `64.9%` | **`715t`, `$200,968` (`+1,909.68%`), exp `+6.407%`, PF `1.60`, DD `54.44%`, IS `+7.534%` / OOS `+5.363%` / F24-26 `+5.658%` → PASS** | `684t`, `$44,056` (`+340.56%`), exp `+3.549%`, PF `1.12`, DD `65.48%`, IS `+8.523%` / **OOS `-1.007%` / F24-26 `-1.099%` → FAIL** | `56t`, `$15,696`, killed `2020-09-21` @ `15.84%` | `688t`, `$123,715`, drift `-1.217%` *(biased)* |
| **`MR rel-BTC z≤-2.5 low_cap` (`K≥50`)** | C: `low_cap 1,721t +3.36% PF 1.70` | `287t`, `$10,804` (`+8.04%`), exp `-0.89%`, PF `1.04`, DD `47.26%`, OOS `-3.021%` → **FAIL** | **`188t`, `$35,314` (`+253.14%`), exp `+4.229%`, PF `1.91`, DD `23.82%`, IS `+2.697%` / OOS `+5.549%` / F24-26 `+4.540%` → PASS** | `51t`, `$11,156`, killed `2022-11-08` @ `15.16%` | `186t`, `$40,397`, drift `-0.523%` *(biased)* |
| **Combined 3 Live** (`_125 + RS + VWAP`) | E: `1,099t`, `$15,750`, exp `+0.94%`, DD `90.88%` | `1,071t`, `$11,082` (`+10.82%`), exp `+0.754%`, PF `1.00`, DD `90.11%`, OOS `-2.915%` → **FAIL** | `987t`, `$18,259` (`+82.59%`), exp `+1.139%`, PF `1.02`, DD `82.89%`, OOS `-2.600%` → **FAIL** | `34t`, `$12,144`, killed `2019-06-06` @ `15.06%` | `992t`, `$76,742`, OOS `-0.777%` → **FAIL** |

\* *`INTRA1H` is **lookahead-biased** (only entered days that already closed confirming at `23:59 UTC`) — included solely for transparency, NOT used for verdicts.*

---

## 3. Key Takeaways for the User's Call *(Zero Live Changes Made)*
1. **No change to live wiring this stage (measurement only).**
2. **All 7 cases hit the `15%` MTM kill switch** when `KILL=ON` (earliest `2019-05-30` on `RS`, latest `2022-11-08` on `MR low_cap`).
3. **`_125 low_cap:trending` (`K ≥ 50, 0.5x`)** is the strongest unbiased survivor under **both** `611` (`+$65,705`, `DD 23.01%`, **`PASS`**) and `410` full K-gated (`+$56,265`, `DD 23.07%`, **`PASS`**). Raising its bar to `K ≥ 65` flips it to **`FAIL`**.
4. **`VWAP`** remains strongly profitable on `611` with corr guard (`+$200,968`, `DD 54.44%`, **`PASS`**), cutting DD by `10.5pp` vs Stage E (`64.9%`). On **spot-only `410`** it slipped to **`FAIL`** (`OOS -1.007%`), confirming perp-primary pairs drove part of its recent OOS gain (Stage C showed perp `+5.27%` vs spot `+2.84%`).
5. **`MR low_cap` (`K ≥ 50`)** flipped dramatically from `FAIL` at `K ≥ 0` (`-$0.89%/t`) to **`PASS`** at `K ≥ 50` on Spot `410` (`188t`, `+$35,314`, `PF 1.91`, `DD 23.82%`, `OOS +5.549%`) — worth double-checking with `MR`-specific Krutons hint before any live decision, since `momentum_breakout` hint was used here.
6. **`RS` Top-2**, **`_125` live cells**, and **Combined 3 Live** all **`FAIL`** under unbiased full-parity rules.
