# Stage N Report — Long-Side `15m` Post-Pump Continuation Test

**Run timestamp:** `2026-12-24T06:17:18.599Z`  
**Mode:** PAPER ONLY · Measurement only · **Zero downloads / zero re-fetch** · No live changes · No wiring  
**Source JSON:** [stage_n_results.json](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/data/stage_n/stage_n_results.json)  
**Evaluator:** [research-stage-n-eval.ts](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/research-stage-n-eval.ts)

---

## Verdict: `ARCHIVE`

**Every arm (A, B, and C) FAILS both the locked honest gate AND the Stage M diagnostic base-rate benchmark** — under `K >= 50` with the `15%` kill switch **ON**, under `K >= 50` with kill switch **OFF**, and under ungated `K >= 0` (both `KILL=ON` and `KILL=OFF`).

**Action per locked rule:** Archive the long-side `15m` post-pump continuation family immediately and move to forward validation. Do not wire it into the live engine.

---

## Data & Methodology Disclosures (Unverified Items Stated Plainly)

1. **Zero-download constraint honored** (`zeroDownloads: true`): used only local files on disk:
   - `data/stage_l/pump_candidates_15m.ndjson.gz` (`2,718` qualifying pumps, `0` invalid skipped; valid events: Arm A `2,718`, Arm B `1,502`, Arm C `251`)
   - `data/stage_l/stage_l_results.json`
   - `data/stage_b/pit_tiers_monthly.ndjson.gz`
   - `data/stage_a/perp_d1.ndjson.gz`
   - `data/stage_a/perp_only_funding_daily.ndjson.gz`
2. **Intrabar `1m` resolution NOT verified:** Temp `1m` daily ZIPs from Stage L were deleted after evaluation. Under strict `NO re-fetch`, fills and exits use completed `15m` OHLC bars (`Open(E)` entry, conservative stop-first, gap-through fills at `bar.open` when `bar.open <= stopPrice`). Exact `1m` intrabar fill/exit resolution and `1m` gap-through stops (`gapThroughStops: 0` on `15m` opens) are **NOT verified** in this zero-download run.
3. **Exact `8h` funding on `336` spot-primary-with-perp pairs NOT verified:** Exact `8h` funding ZIPs from Stage L were not retained on disk. Local pro-rated daily perp funding covers **`1,324 / 2,718` events** (`201` perp-primary pairs). The remaining `336` spot-primary-with-perp pairs use `0` funding; both net and price-only P&L are reported below. (Note: negative `totalFundingCostUsd` indicates net funding **received** by the long — `netPnlUsd = priceOnlyNet - fundingCostUsd`.)
4. **Equity marking nuance:** In `research-stage-n-eval.ts`, `eqNow` is evaluated on realized equity plus open entry notional inside the event loop (`closeLong` at `exitTime <= ev.entryTime`), rather than continuous `15m` intrabar MTM. Even without intrabar MTM adverse excursion, Arm A trips the `15%` kill switch and all arms fail.

### Locked Spec & Benchmark

- **Trigger:** Completed `15m` pump `Close(P) / Close(P-1) - 1 >= 15%`
- **Entry:** `Open(E)` (next bar after `P` closes)
- **Arms:** **A** = all qualifying pumps (`2,718`) · **B** = `ranging` regime only (`1,502`) · **C** = `mid` + `ranging` only (`251`)
- **Exits:** Time stop `8 × 15m` (`2h`) + protective stop `Low(P) - 0.25 × ATR(14)` before `P` (stop-first; gap-through fills at open)
- **Costs:** `0.1%` fee + `10 bps` slippage per side
- **Sizing / Risk:** Arm C stressed-risk budget (`0.5%` per trade / `2.0%` shared portfolio budget, `5` max concurrent, `25%` max alloc), `15%` kill switch **ON** (never reset)
- **Stage M Diagnostic Base Rate (`next_2h`):** mean **`+3.061%`**, median **`+0.848%`**, **`47.8%` negative** (must beat all three after stops/costs/kill switch)

---

## Primary Results — `K >= 50`, Kill Switch `ON (15%)`

| Arm | Trades | WR % | Neg % | Final Eq | Net Return | Price-Only $ | Funding Cost $ | Max DD | Kill Switch | Mean Exp % | Median % | PF | exTop1 $ | exTop10 $ (Exp %) | IS % (n) | OOS % (n) | Fresh 24–26 % (n) | WF | Gate | Beats Base | Verdict |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|---:|---|---:|---:|---:|---:|---|---|---|
| **A (All)** | 777 | 40.2% | 59.8% | \$9,058.01 | −9.42% (-\$942.08) | -\$1,003.85 | -\$61.78 | 15.17% | **YES** (`2025-11-19`) | −0.135% | −3.701% | 0.92 | -\$1,903.19 | -\$3,830.10 (−1.889%) | +0.133% (247) | −0.259% (530) | −0.217% (562) | 2/3 | FAIL | FAIL | **ARCHIVE** |
| **B (Ranging)** | 807 | 42.4% | 57.6% | \$9,578.90 | −4.21% (-\$421.17) | -\$493.26 | -\$72.11 | 13.02% | No | +0.078% | −2.680% | 0.96 | -\$707.57 | -\$2,598.79 (−1.216%) | −1.141% (147) | +0.350% (660) | +0.325% (681) | 2/3 | FAIL | FAIL | **ARCHIVE** |
| **C (Mid+Rang)** | 136 | 44.1% | 55.9% | \$9,224.80 | −7.75% (-\$775.19) | -\$780.15 | -\$4.96 | 9.35% | No | −1.697% | −3.078% | 0.59 | -\$963.66 | -\$1,341.90 (−4.539%) | −2.771% (44) | −1.183% (92) | −1.603% (103) | 1/3 | FAIL | FAIL | **ARCHIVE** |

- **Top-1 trades (`K >= 50, KILL=ON`):** Arm A `UNFIUSDT(2022-06-07):$961.11` · Arm B `MOVRUSDT(2026-04-17):$286.4` · Arm C `ZEREBROUSDT(2025-10-11):$188.47`
- **Exits / skips (`K >= 50, KILL=ON`):**
  - Arm A: `120` stop_loss, `657` time_stop, `0` kill_switch · skipped: `574` K<50, `73` missingK, `66` budget, `0` slot, `0` cash
  - Arm B: `138` stop_loss, `669` time_stop, `0` kill_switch · skipped: `473` K<50, `76` missingK, `43` budget, `0` slot, `0` cash
  - Arm C: `17` stop_loss, `119` time_stop, `0` kill_switch · skipped: `94` K<50, `0` missingK, `15` budget, `0` slot, `0` cash

### Walk-Forward Folds (`K >= 50, KILL=ON`)

- **Arm A (`2/3`):** F1 `+0.002%` (259t, PASS) · F2 `+0.136%` (259t, PASS) · F3 `−0.542%` (259t, FAIL)
- **Arm B (`2/3`):** F1 `−0.980%` (269t, FAIL) · F2 `+0.315%` (269t, PASS) · F3 `+0.900%` (269t, PASS)
- **Arm C (`1/3`):** F1 `−2.814%` (45t, FAIL) · F2 `−3.334%` (45t, FAIL) · F3 `+0.997%` (46t, PASS)

### Per Tier × Regime Breakdown — `K >= 50, KILL=ON` (Arm A)

| Cell | Trades | Mean Exp % | Median % | Neg % | PF | Net $ | Validity (≥20t) |
|---|---:|---:|---:|---:|---:|---:|---|
| `major:trending` | 2 | −12.496% | −12.496% | 100.0% | 0.00 | -\$51.30 | Insufficient data |
| `major:ranging` | 1 | +9.647% | +9.647% | 0.0% | 99.00 | +\$15.62 | Insufficient data |
| `mid:trending` | 60 | −1.297% | −3.368% | 56.7% | 0.81 | -\$161.80 | Valid — FAIL |
| `mid:ranging` | 95 | −2.368% | −4.619% | 61.1% | 0.44 | -\$829.30 | Valid — FAIL |
| `low_cap:trending` | 200 | +1.087% | −4.825% | 62.5% | 1.08 | +\$247.22 | Valid — skewed (62.5% neg, med −4.825%) |
| `low_cap:ranging` | 419 | −0.009% | −2.725% | 58.7% | 0.97 | -\$162.52 | Valid — FAIL |

*(Arm B `mid:ranging`: 132t, −1.912%, med −4.03%, 56.8% neg, PF 0.58, −\$790.35; `low_cap:ranging`: 674t, +0.454%, med −2.651%, 57.9% neg, PF 1.04, +\$354.09; `major:ranging`: 1t, +9.647%, +\$15.09.)*

---

## Context & Ungated Runs

### `K >= 50`, Kill Switch `OFF` (Context Only)

| Arm | Trades | Neg % | Final Eq | Return | Price-Only $ | Funding $ | Max DD | Mean % | Med % | PF | exTop1 $ | exTop10 $ (Exp %) | IS % (n) | OOS % (n) | F24–26 % (n) | WF | Gate / Base |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|---:|---|
| **A** | 1,614 | 57.9% | \$9,382.46 | −6.18% (-\$617.60) | -\$733.88 | -\$116.34 | 19.03% | +0.142% | −3.009% | 0.97 | -\$1,578.71 | -\$3,681.99 (−0.744%) | +0.133% (247) | +0.143% (1,367) | +0.151% (1,399) | 2/3 | FAIL / FAIL |
| **B** | 807 | 57.6% | \$9,578.90 | −4.21% (-\$421.17) | -\$493.26 | -\$72.11 | 13.02% | +0.078% | −2.680% | 0.96 | -\$707.57 | -\$2,598.79 (−1.216%) | −1.141% (147) | +0.350% (660) | +0.325% (681) | 2/3 | FAIL / FAIL |
| **C** | 136 | 55.9% | \$9,224.80 | −7.75% (-\$775.19) | -\$780.15 | -\$4.96 | 9.35% | −1.697% | −3.078% | 0.59 | -\$963.66 | -\$1,341.90 (−4.539%) | −2.771% (44) | −1.183% (92) | −1.603% (103) | 1/3 | FAIL / FAIL |

### Ungated (`K >= 0`), Kill Switch `ON (15%)`

| Arm | Trades | Neg % | Final Eq | Return | Price-Only $ | Funding $ | Max DD | Kill Switch | Mean % | Med % | PF | exTop1 $ | exTop10 $ (Exp %) | IS % (n) | OOS % (n) | F24–26 % (n) | WF | Gate / Base |
|---|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|---:|---|---:|---:|---:|---:|---|
| **A** | 734 | 58.6% | \$9,139.23 | −8.61% (-\$860.79) | -\$899.70 | -\$38.93 | 15.10% | **YES** (`2025-10-02`) | −0.364% | −2.673% | 0.91 | -\$1,829.72 | -\$3,350.05 (−1.894%) | +0.530% (288) | −0.941% (446) | −0.513% (486) | 2/3 | FAIL / FAIL |
| **B** | 985 | 56.8% | \$10,013.00 | +0.13% (+\$13.17) | -\$69.60 | -\$82.77 | 13.34% | No | +0.194% | −2.445% | 1.00 | -\$283.73 | -\$2,228.34 (−0.880%) | −0.491% (177) | +0.344% (808) | +0.469% (837) | 2/3 | FAIL / FAIL |
| **C** | 161 | 55.9% | \$9,222.70 | −7.77% (-\$777.31) | -\$784.87 | -\$7.57 | 9.08% | No | −1.590% | −3.164% | 0.64 | -\$967.10 | -\$1,425.58 (−4.122%) | −2.456% (56) | −1.128% (105) | −0.895% (120) | 1/3 | FAIL / FAIL |

### Ungated (`K >= 0`), Kill Switch `OFF` (Context Only)

| Arm | Trades | Neg % | Final Eq | Return | Price-Only $ | Funding $ | Max DD | Mean % | Med % | PF | exTop1 $ | exTop10 $ (Exp %) | IS % (n) | OOS % (n) | F24–26 % (n) | WF | Gate / Base |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|---:|---|
| **A** | 1,898 | 57.1% | \$9,973.73 | −0.26% (-\$26.37) | -\$154.69 | -\$128.48 | 17.12% | +0.236% | −2.675% | 1.00 | -\$995.30 | -\$3,161.00 (−0.499%) | +0.530% (288) | +0.184% (1,610) | +0.283% (1,650) | 2/3 | FAIL / FAIL |
| **B** | 985 | 56.8% | \$10,013.00 | +0.13% (+\$13.17) | -\$69.60 | -\$82.77 | 13.34% | +0.194% | −2.445% | 1.00 | -\$283.73 | -\$2,228.34 (−0.880%) | −0.491% (177) | +0.344% (808) | +0.469% (837) | 2/3 | FAIL / FAIL |
| **C** | 161 | 55.9% | \$9,222.70 | −7.77% (-\$777.31) | -\$784.87 | -\$7.57 | 9.08% | −1.590% | −3.164% | 0.64 | -\$967.10 | -\$1,425.58 (−4.122%) | −2.456% (56) | −1.128% (105) | −0.895% (120) | 1/3 | FAIL / FAIL |

---

## Why It Failed

1. **The apparent Stage M edge collapses under real execution:** Stage M measured raw `P → P+8` close-to-close returns with zero stop-out and zero fees (`mean +3.061%`, `med +0.848%`, `47.8%` neg). Entering at `Open(E)` with a `Low(P) - 0.25×ATR(14)` stop and `0.1%` fee + `10 bps` slippage/side shifts every arm to **`55.9%–59.8%` losing trades** and **deeply negative medians (`−2.445%` to `−3.701%`)**.
2. **Severe right-tail dependence:** Removing just the top 10 trades turns every arm heavily negative — Arm A `K>=50` drops from `-\$942.08` to **`-\$3,830.10` (`−1.889%` exp)**, Arm B to **`-\$2,598.79` (`−1.216%` exp)**, Arm C to **`-\$1,341.90` (`−4.539%` exp)**. Even `low_cap:trending` (only positive-expectancy valid cell in Arm A) is **`62.5%` negative** with median **`−4.825%`**.
3. **`mid:ranging` (Arm C) is the worst valid cell:** Despite looking promising in Stage M's marginal slices, its live-style intersection lost `−7.75%` (`PF 0.59`, `WF 1/3`) with `K>=50` and `−7.77%` (`PF 0.64`, `WF 1/3`) ungated.
4. **Funding actually *helped* longs slightly** (negative `totalFundingCostUsd` = net received from shorts during squeezes), so the losses are purely adverse price action + stops + trading friction.

---

## QA & Live State

- **Typecheck / Build / Tests:** `npm run typecheck && npm run build && npm test` exited `0` — **`39/39` passed across `17` suites (`0` fail)**.
- **Live engine untouched:** No live strategy wiring, threshold, risk-limit, wallet, Manual Trading, or Candles/Line changes made.
