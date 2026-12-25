# Stage L Report — Pump Exhaustion Short (`15m`) Controlled Study

> **PAPER ONLY — Measurement only. NO live changes, NO wiring.**
> **VERDICT: `ARCHIVE`.** Every arm fails the locked honest gate, and Arm C hits **0 take-profit exits (`0/19` at `K>=50`, `0/30` ungated)** with **`PF 0.26`** (`K>=50`) / **`PF 0.15`** (ungated), **`WF 0/3`**, and loses to both A and B per original pump candidate.
> Every number below is verified directly from [archive_audit_15m.json](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/data/stage_l/archive_audit_15m.json) and [stage_l_results.json](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/data/stage_l/stage_l_results.json) (code: [stage-l-strategy.ts](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/stage-l-strategy.ts), [research-stage-l-fetch.ts](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/research-stage-l-fetch.ts), [research-stage-l-eval.ts](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/research-stage-l-eval.ts)).

---

## 1. Archive Verification Audit (`data.binance.vision`)
- **Shortable universe:** **`537` USDT-margined perps** (`201` perp-primary + `336` spot-primary-with-perp). **`74` spot-only survivors excluded** (no borrow invented).
- **`15m` monthly klines:** `18,113` symbol-months requested via lossless `2`-day `H/L >= 14.5%` bound (out of `20,311` total) → **`17,643` OK**, **`17,643/17,643` SHA-256 verified (`0` checksum fails)**, `470` missing/unreleased (current month `2026-12`), **`50,720,399` `15m` bars scanned**, `336` intra-day gap bars.
- **`1m` daily klines (execution precision):** **`2,577/2,577` OK (`0` misses)**, **`2,577/2,577` SHA-256 verified**. **100% of executed trades** in all 3 arms resolved on real `1m` bars.
- **Exact `8h` fundingRate monthly ZIPs:** **`1,632/1,632` OK (`0` misses)** (short receives `+funding`, pays `−funding`).
- **Krutons historical caveat:** `15m` Krutons uses the identical historical fallback (`spreadBps = 8`, hint `'momentum_breakout'`) as Stages F/K — not full live order-book parity.

---

## 2. Unconditional Base Rate (ALL `2,718` Qualifying `>=15%` `15m` Pumps, Before Any Entry)
- **Sample:** **`2,718` pumps** across **`515` symbols** (`2020-03-13` → `2026-11-30`).
- **Pump candle `Close(P)/Close(P-1) - 1`:** median **`+20.150%`**, mean **`+25.465%`**, p10 `+15.663%`, p90 `+39.860%`.

| Horizon from `Close(P)` | Mean % | Median % | p10 % | p25 % | p75 % | p90 % | % Negative |
|---|---:|---:|---:|---:|---:|---:|---:|
| `+1` bar (`15m`) | +1.482% | +0.685% | −9.370% | −4.477% | +6.171% | +12.800% | 46.0% |
| `+4` bars (`1h`) | +1.263% | +0.023% | −15.057% | −7.574% | +7.858% | +17.947% | 49.8% |
| `+8` bars (`2h`) | **+3.061%** | **+0.848%** | −17.679% | −8.933% | +11.887% | +25.290% | 47.8% |

**Signal hit rates:**
- `High(E) <= High(P)`: **`29.2%`**
- Retrace `>= 35%` of pump gain: **`18.7%`**
- `Close(E) > Close(P-1)`: **`97.9%`**
- Signal 2 (all 3 above): **`8.9%`**
- Signal 3 (`takerBuyQuoteVol / totalQuoteVol <= 45%`): **`8.5%`**
- **All 3 locked signals confirmed:** **`35 / 2,718` (`1.3%`)**

---

## 3. Controlled Test — Arms A / B / C (Identical Stop/Target/2h Time Stop, Costs, Arm C Stressed-Risk Sizing `0.5% / 2.0%`)

### Primary: `K >= 50`, `KILL=ON (15%)`
| Arm | Trades (`1m`) | WR % | Final Eq | Ret % | Funding $ | DD % | Kill Event | Exp % | PF | $/Orig Pump | %/Orig Pump | IS % (n) | OOS % (n) | F24–26 % (n) | WF | Exits (SL/TP/TS/KS) | Gate |
|---|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| **A** (immediate) | 59 (59) | 42.4% | $9,867.83 | −1.32% | −$4.92 | 22.58% | 2021-04-18 | +0.010% | 0.87 | −$0.049 | +0.0002% | +0.010% (59) | — | — | 2/3 | 28/18/10/3 | **FAIL** |
| **B** (wait 1 bar) | 56 (56) | 51.8% | $10,156.89 | +1.57% | +$2.05 | 19.23% | 2021-04-18 | +0.264% | 1.25 | +$0.058 | +0.0054% | +0.264% (56) | — | — | 2/3 | 16/11/27/2 | **FAIL** |
| **C** (3-signal) | **19 (19)** | **42.1%** | **$9,736.91** | **−2.63%** | −$2.40 | 2.71% | NONE | **−4.836%** | **0.26** | **−$0.097** | **−0.0338%** | **−4.082% (5)** | **−5.106% (14)** | **−5.496% (15)** | **0/3** | **7 / 0 / 12 / 0** | **FAIL** |

*(Invalid entry skipped: `A: 5`, `B: 868`, `C: 0`. `sameBarStopFirst`: `A: 3`, `B: 1`, `C: 0`. `gapThroughStops`: `0` on all 3 with `1m` resolution.)*

### Ungated `K >= 0`, `KILL=ON (15%)`
| Arm | Trades (`1m`) | WR % | Final Eq | Ret % | DD % | Kill Event | Exp % | PF | $/Orig Pump | IS % (n) | OOS % (n) | F24–26 % (n) | WF | Exits (SL/TP/TS/KS) | Gate |
|---|---:|---:|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---|---|
| **A** | 79 (79) | 46.8% | $10,041.21 | +0.41% | 23.50% | 2021-04-18 | +0.544% | 1.03 | +$0.015 | +0.544% (79) | — | — | 2/3 | 36/30/10/3 | **FAIL** |
| **B** | 61 (61) | 49.2% | $10,061.53 | +0.62% | 19.23% | 2021-04-18 | −0.544% | 1.08 | +$0.023 | −0.544% (61) | — | — | 1/3 | 19/11/29/2 | **FAIL** |
| **C** | **30 (30)** | **30.0%** | **$9,446.44** | **−5.54%** | 8.91% | NONE | **−7.261%** | **0.15** | **−$0.204** | **−7.738% (10)** | **−7.023% (20)** | **−7.210% (21)** | **0/3** | **12 / 0 / 18 / 0** | **FAIL** |

### Full-Period Context — `KILL=OFF`
| Gate | Arm | Trades (`1m`) | Final Eq | Ret % | DD % | Exp % | PF | $/Orig Pump | IS % (n) | OOS % (n) | F24–26 % (n) | WF |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `K>=50` | **A** | 1,843 (1,843) | $1,796.81 | −82.03% | 83.49% | −0.931% | 0.60 | −$3.018 | −0.453% (269) | −1.013% (1,574) | −1.023% (1,609) | 0/3 |
| `K>=50` | **B** | 1,441 (1,441) | $6,828.49 | −31.72% | 39.34% | −0.154% | 0.84 | −$1.167 | +0.018% (229) | −0.187% (1,212) | −0.187% (1,238) | 1/3 |
| `K>=50` | **C** | 19 (19) | $9,736.91 | −2.63% | 2.71% | −4.836% | 0.26 | −$0.097 | −4.082% (5) | −5.106% (14) | −5.496% (15) | 0/3 |
| `K>=0` | **A** | 2,189 (2,189) | $1,347.57 | −86.52% | 87.75% | −0.997% | 0.61 | −$3.183 | −0.331% (329) | −1.115% (1,860) | −1.129% (1,905) | 0/3 |
| `K>=0` | **B** | 1,558 (1,558) | $6,101.30 | −38.99% | 44.88% | −0.399% | 0.81 | −$1.434 | −0.470% (248) | −0.385% (1,310) | −0.384% (1,337) | 1/3 |
| `K>=0` | **C** | 30 (30) | $9,446.44 | −5.54% | 8.91% | −7.261% | 0.15 | −$0.204 | −7.738% (10) | −7.023% (20) | −7.210% (21) | 0/3 |

---

## 4. Per-Tier & Per-Regime Breakdown — Arm C (`K >= 50` & Ungated)
| Group | `K>=50` Trades | `K>=50` Exp % | `K>=50` PF | `K>=50` Net $ | Ungated Trades | Ungated Exp % | Ungated PF | Ungated Net $ |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `low_cap` | 17 | −4.741% | 0.28 | −$219.70 | 25 | −6.503% | 0.18 | −$421.27 |
| `mid` | 2 | −5.646% | 0.11 | −$43.41 | 5 | −11.049% | 0.04 | −$132.27 |
| `major` | 0 | — | — | $0 | 0 | — | — | $0 |
| `trending` | 9 | −3.364% | 0.24 | −$114.40 | 11 | −5.849% | 0.16 | −$183.52 |
| `ranging` | 10 | −6.161% | 0.27 | −$148.71 | 19 | −8.078% | 0.15 | −$370.02 |

*(Note: in full-period `KILL=OFF` Arm A and Arm B too, every single tier `low_cap`/`mid`/`major` and both regimes `trending`/`ranging` are net negative — zero profitable pocket exists.)*

---

## 5. Final Verdict: **`ARCHIVE`**
- **`cGatePassedK50KillOn: false`** | **`cBeatsAandBPerOriginalPump: false`** | **`finalDecision: ARCHIVE`**
- **Why it fails:** A `+15%` `15m` perp pump has **positive** unconditional drift over the next `2h` (`+0.848%` median, `+3.061%` mean). Waiting for a single red retracement candle `E` with `takerBuy <= 45%` only cuts entry count to `1.3%` (`35/2,718`) — and the ones that DO pass enter **right into the next leg up or chop out at `2h`**, producing **`0` take-profit hits** and **`−4.8%` to `−7.3%` average loss per trade**.
- **Do NOT tune thresholds, do NOT wire live.**

---

## 6. QA Verification
- `npm run typecheck` — passed
- `npm run build` — passed
- `npm test` — **`38/38` passed across `17` suites** (`0` fail, `0` skipped, `0` cancelled; includes Suite 17 for locked Stage L entry/exit rules, same-bar stop-first, gap-through stops, and 8-bar time stop)
- Live engine completely untouched (`PAPER ONLY`, no live changes, no wiring).
