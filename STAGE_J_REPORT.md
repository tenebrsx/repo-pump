# Stage J Report — Dot's Frozen Stressed-Risk Portfolio Budget Experiment

> **PAPER ONLY — Measurement only. NO live engine changes.** Live engine `2%` sizing, VWAP, `_125`, Krutons (`50`), `15%` kill switch, wallets, Manual Trading, and Candles/Line remain untouched.
> All numbers below are verified directly from [stage_j_results.json](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/data/stage_j/stage_j_results.json) (script: [research-stage-j.ts](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/research-stage-j.ts), sim: [portfolio-sim.ts](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/portfolio-sim.ts)).

---

## 1. Frozen Spec (Zero Optimization)
- **Arm A (Control):** existing sizing (`2%` risk/trade, `25%` max alloc/coin).
- **Arm B:** fixed **`0.5%` stressed risk per trade** (no shared portfolio cap).
- **Arm C:** **`0.5%` stressed risk per trade + shared `2.0%` portfolio stressed risk budget** across all open positions.
- **Stressed risk per unit:** `max(0, mark - stop) + 0.5 × daily ATR(14) + round-trip exec costs (0.40%)`.
  - For open positions, measured from the **current mark**, not original entry.
  - `quantity = min(0.005 × equity, remainingPortfolioBudget) / stressedRiskPerUnit`, then capped by `25%` alloc × `sizeMult` and `cash * 0.96`. Exits untouched.
- **Pools:**
  1. **VWAP alone:** `major:ranging`, `mid:ranging`, `low_cap:trending` (`K>=50` on Spot 410).
  2. **`_125` alone:** exact live cells — `major:ranging K>=50 1.0x`, `mid:ranging K>=55 0.75x`, `low_cap:trending K>=50 1.0x`.
  3. **VWAP + `_125` combined.**
- **Universe disclosure:** `611` canonical coins (`410` spot + `201` perp-primary, delisted included, actual perp funding accrued). Because `fapi.binance.com` returns HTTP `451` from this host, real `1h` Krutons `K>=50` gating is available **only** for `Spot 410` (`9,705` cached entries via `data-api.binance.vision`); both `611 (K>=0)` and `Spot 410 (strict real K>=50)` are reported separately below — never conflated.
- **Kill switch:** ON at `15%` MTM drawdown; **never reset** after trigger.

---

## 2. Primary Results — `KILL SWITCH ON (15% MTM)`

### Full `611`-Coin Universe (`K>=0`, delisted + actual perp funding included)
| Pool | Arm | Trades | Final Eq | Ret % | MTM DD | Kill Event | Exp % | PF | Avg Util (Max) | Avg Risk (Max) | Skip Budget | IS % (n) | OOS % (n) | F24–26 % (n) | WF | Ex-Top1 ($) | Verdict |
|---|---|---:|---:|---:|---:|---|---:|---:|---|---|---:|---:|---:|---:|---:|---:|---|
| `vwap` | **A** | 33 | $13,371.11 | +33.71% | 15.56% | **2020-05-24** (15.52%) | +4.964% | 2.18 | 4.70% (61.59%) | 0.79% (12.87%) | 0 | +4.964% (33) | — | — | 2/3 | +$1,633.98 (DOGE) | **FAIL** |
| `vwap` | **B** | 681 | $15,101.01 | +51.01% | 15.33% | **2026-08-07** (15.32%) | +3.356% | 1.32 | 3.99% (24.28%) | 0.81% (5.64%) | 0 | +7.596% (352) | −1.181% (329) | −1.360% (305) | 2/3 | +$3,737.21 (MANA) | **FAIL** |
| `vwap` | **C** | **673** | **$19,854.69** | **+98.55%** | **13.07%** | **NONE** | **+5.678%** | **1.76** | **3.45% (20.92%)** | **0.69% (5.22%)** | **300** | **+6.484% (322)** | **+4.938% (351)** | **+4.963% (336)** | **3/3** | **+$4,670.28 (IRYS)** | **PASS** |
| `s125` | **A** | 41 | $10,101.01 | +1.01% | 15.02% | **2019-11-20** (15.02%) | +0.198% | 1.03 | 6.13% (92.67%) | 0.80% (10.18%) | 0 | +0.198% (41) | — | — | 2/3 | −$848.28 (ADA) | **FAIL** |
| `s125` | **B** | 743 | $21,318.24 | +113.18% | 15.06% | **2025-02-27** (15.05%) | +4.811% | 1.46 | 6.06% (31.03%) | 1.00% (5.65%) | 0 | +7.403% (559) | −3.065% (184) | −3.966% (161) | 2/3 | +$9,401.31 (OG) | **FAIL** |
| `s125` | **C** | 743 | $19,614.70 | +96.15% | 15.02% | **2025-05-30** (15.01%) | +4.324% | 1.48 | 5.34% (27.30%) | 0.91% (4.48%) | 65 | +6.997% (551) | −3.344% (192) | −4.215% (173) | 2/3 | +$7,862.02 (OG) | **FAIL** |
| `combined` | **A** | 45 | $10,448.95 | +4.49% | 15.10% | **2019-11-08** (15.06%) | +0.713% | 1.12 | 7.53% (97.74%) | 1.08% (14.50%) | 0 | +0.713% (45) | — | — | 2/3 | −$739.97 (ADA) | **FAIL** |
| `combined` | **B** | 823 | $20,776.48 | +107.76% | 15.02% | **2025-05-31** (15.01%) | +4.217% | 1.41 | 6.51% (33.46%) | 1.22% (5.40%) | 0 | +6.866% (592) | −2.570% (231) | −3.516% (205) | 2/3 | +$8,936.47 (OG) | **FAIL** |
| `combined` | **C** | 779 | $17,554.43 | +75.54% | 15.07% | **2025-02-24** (15.06%) | +3.275% | 1.39 | 5.38% (26.81%) | 1.01% (4.07%) | 162 | +5.926% (572) | −4.048% (207) | −4.574% (185) | 2/3 | +$5,906.20 (OG) | **FAIL** |

### `Spot 410` (Strict Real `1h` Krutons `K>=50` / `mid:ranging _125 K>=55`)
| Pool | Arm | Trades | Final Eq | Ret % | MTM DD | Kill Event | Exp % | PF | Avg Util (Max) | Avg Risk (Max) | Skip Budget | IS % (n) | OOS % (n) | F24–26 % (n) | WF | Ex-Top1 ($) | Verdict |
|---|---|---:|---:|---:|---:|---|---:|---:|---|---|---:|---:|---:|---:|---:|---:|---|
| `vwap` | **A** | 56 | $15,695.56 | +56.96% | 15.84% | **2020-09-21** (15.84%) | +4.433% | 1.94 | 6.45% (62.91%) | 1.16% (12.87%) | 0 | +4.433% (56) | — | — | 1/3 | +$3,651.90 (VET) | **FAIL** |
| `vwap` | **B** | 552 | $13,813.27 | +38.13% | 15.04% | **2025-06-25** (15.02%) | +3.432% | 1.32 | 3.82% (26.80%) | 0.77% (5.17%) | 0 | +7.467% (340) | −3.039% (212) | −3.497% (186) | 2/3 | +$2,435.41 (MANA) | **FAIL** |
| `vwap` | **C** | 599 | $13,309.75 | +33.10% | 15.30% | **2026-08-11** (15.29%) | +3.270% | 1.29 | 3.24% (22.47%) | 0.63% (4.58%) | 178 | +7.395% (313) | −1.244% (286) | −1.467% (274) | 2/3 | +$2,108.34 (OG) | **FAIL** |
| `s125` | **A** | 30 | $10,079.87 | +0.80% | 15.05% | **2019-08-24** (15.03%) | +0.109% | 1.03 | 5.07% (92.67%) | 0.68% (10.18%) | 0 | +0.109% (30) | — | — | 1/3 | −$869.42 (ADA) | **FAIL** |
| `s125` | **B** | 696 | $20,325.09 | +103.25% | 15.16% | **2025-02-27** (15.16%) | +4.860% | 1.42 | 5.84% (30.02%) | 1.00% (5.32%) | 0 | +7.433% (524) | −2.978% (172) | −3.723% (149) | 2/3 | +$7,847.35 (DOGE) | **FAIL** |
| `s125` | **C** | 780 | $16,023.55 | +60.24% | 15.02% | **2026-07-12** (15.00%) | +3.398% | 1.30 | 5.18% (26.37%) | 1.00% (3.47%) | 78 | +6.340% (513) | −2.256% (267) | −2.603% (244) | 2/3 | +$4,608.23 (MANA) | **FAIL** |
| `combined` | **A** | 47 | $10,371.16 | +3.71% | 15.41% | **2019-11-18** (15.38%) | +0.698% | 1.10 | 7.95% (97.74%) | 1.15% (14.50%) | 0 | +0.698% (47) | — | — | 2/3 | −$813.15 (ADA) | **FAIL** |
| `combined` | **B** | 741 | $25,445.43 | +154.45% | 15.10% | **2024-12-28** (15.09%) | +6.122% | 1.59 | 6.48% (28.94%) | 1.24% (6.96%) | 0 | +8.916% (563) | −2.717% (178) | −2.925% (160) | 2/3 | +$12,508.15 (DOGE) | **FAIL** |
| `combined` | **C** | 747 | $19,088.40 | +90.88% | 15.02% | **2025-04-10** (15.01%) | +4.526% | 1.47 | 5.23% (24.54%) | 1.02% (4.26%) | 159 | +7.018% (549) | −2.383% (198) | −3.298% (177) | 1/3 | +$6,645.19 (DOGE) | **FAIL** |

---

## 3. Supplemental Context — `KILL=OFF` (Full-Period Drawdown Comparison)
| Universe | Pool | Arm A DD / Ret % (OOS %) | Arm B DD / Ret % (OOS %) | Arm C DD / Ret % (OOS %) |
|---|---|---|---|---|
| `611` (`K>=0`) | `vwap` | 54.44% / +1,909.68% (+5.363%) | 15.82% / +151.13% (+5.180%) | **13.07%** / **+98.55%** (**+4.938%**) |
| `611` (`K>=0`) | `s125` | 60.45% / +3,105.18% (−0.910%) | 18.14% / +126.45% (−0.834%) | **15.78%** / +116.27% (−1.089%) |
| `611` (`K>=0`) | `combined` | 60.34% / +2,326.27% (−0.413%) | 15.11% / +132.09% (−0.384%) | **17.15%** / +92.68% (−1.144%) |
| `Spot 410` (`K>=50`) | `vwap` | 65.48% / +340.56% (−1.007%) | 18.49% / +42.88% (−1.041%) | **15.40%** / +36.87% (−1.285%) |
| `Spot 410` (`K>=50`) | `s125` | 60.91% / +1,645.42% (−1.456%) | 18.39% / +103.56% (−1.556%) | **16.27%** / +63.54% (−1.787%) |
| `Spot 410` (`K>=50`) | `combined` | 60.13% / +1,738.23% (−1.645%) | 20.45% / +153.48% (−1.978%) | **16.32%** / +98.58% (−1.141%) |

---

## 4. Honest Verdict (Per Dot's Rule)
- **What stressed-risk sizing genuinely fixes:** Arms B and C slash full-period MTM drawdown from **`54–65%` down to `13.1–20.5%`** and extend survival under the `15%` kill switch by **`5–7` years** (`2019–20` → `2024–26`) **without starving trade count** (`552–823` trades vs `30–56` in Arm A). Arm A's peak open stressed risk reached **`10.2–14.5%`** (killing every run almost immediately in 2019–2020; **`22.5–25.3%`** with `KILL=OFF`), whereas Arm C held average open stressed risk to **`0.63–1.02%`** (max `3.47–5.22%` when already-open positions expanded in ATR/price before exit, blocking `65–300` new entries).
- **What sizing does NOT fix:** **It does NOT rescue a negative 2024–2026 edge.**
  - **`611 VWAP Arm C` is the ONLY full `PASS`:** `673t`, **`+98.55%`**, **`DD 13.07%`**, **zero kill**, **`exp +5.678%`**, `PF 1.76`, `IS +6.484%`, `OOS +4.938%`, `F24–26 +4.963%`, **`WF 3/3`**, **`exTop1 +$4,670.28 (IRYSUSDT)`**.
  - **HOWEVER, on `Spot 410 (strict real K>=50)`**, VWAP Arm C **still failed** (`+33.10%`, killed `2026-08-11` at `15.29%`, `OOS −1.244%`, `F24–26 −1.467%`, `WF 2/3`). The gap is driven by `201` perp-primary pairs (led by `IRYSUSDT`) that could not be `1h` K-gated due to `fapi` HTTP `451`.
  - **Every `_125` and `combined` run** (`611` AND `Spot 410 K>=50`) had **negative `OOS` and negative `F24–26`** and still hit the `15%` kill switch in `2024–2026`.
- **Bottom line:** Arm C (`0.5%` stressed risk + `2.0%` shared budget) is **a real risk-control improvement — NOT a magic profit fix.** It legitimately passes on **`611 VWAP` (`+98.55%`, `13.07% DD`, `WF 3/3`, `673t`)**, fails on `Spot 410 K>=50` VWAP (`2026-08-11` kill) and on `_125` / `combined` because of **negative 2024–2026 OOS expectancy**, not trade starvation.
- **No live changes made.** Adopting Arm B or Arm C into the live engine remains the user's decision.

---

## 5. QA Verification
- `npm run typecheck` — passed
- `npm run build` — passed
- `npm test` — **`36/36` passed across `16` suites** (`0` fail, `0` skipped, `0` cancelled)
- Live engine untouched (`2%` sizing, `2 of 10` active, threshold `50`, bot/manual wallets untouched).
