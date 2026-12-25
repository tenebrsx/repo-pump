# Stage M Report — Post-Pump Continuation Diagnostic (`15m`)

> **DIAGNOSTIC ONLY — Zero downloads, zero re-fetch, zero strategy built, zero live changes.**
> Source: [pump_candidates_15m.ndjson.gz](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/data/stage_l/pump_candidates_15m.ndjson.gz) + [stage_l_results.json](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/data/stage_l/stage_l_results.json) (`2,718` qualifying `>=15%` `15m` pumps).
> Every number below is verified directly from [post_pump_diagnostic.json](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/data/stage_m/post_pump_diagnostic.json) (script: [research-stage-m-diagnostic.ts](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/research-stage-m-diagnostic.ts)).

---

## 1. Horizon Verification for Stage L's `+0.848%` Median
- **Verified exact match:** Stage L's **`+0.848%`** median belongs strictly to **`next_2h` (`+8 × 15m` bars = `P+8` close vs `P` close)**.
  - `next_15m` (`+1` bar): Stage L `+0.685%` | Recomputed `+0.685%`
  - `next_1h` (`+4` bars): Stage L `+0.023%` | Recomputed `+0.023%`
  - **`next_2h` (`+8` bars): Stage L `+0.848%` | Recomputed `+0.848%`**

---

## 2. Overall Post-Pump Return Distribution (`n = 2,718`)
| Horizon | Mean % | Median % | % Neg | % > +5% | Top-1 Share | Top-5 Share | Top-10 Share | Ex-Top10 Mean % | Ex-Top10 Med % | Net Mean (`−0.40%`) | Net Med (`−0.40%`) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **`next_15m`** | +1.482% | +0.685% | 46.0% | 29.7% | 2.4% | 9.1% | 16.4% | +1.244% | +0.645% | +1.082% | +0.285% |
| **`next_1h`** | +1.263% | +0.023% | 49.8% | 32.6% | 5.6% | 20.6% | 35.0% | +0.824% | −0.017% | +0.863% | **−0.377%** |
| **`next_2h`** | **+3.061%** | **+0.848%** | 47.8% | **39.4%** | **6.0%** | **12.9%** | **19.9%** | **+2.463%** | **+0.807%** | **+2.661%** | **+0.448%** |

**Executable-entry sanity check (`Open(E) → Close(P+8)`, `n = 2,718`):** mean **`+3.034%`**, median **`+0.811%`**, `% neg 47.9%`, `top10Share 20.0%`, `exTop10 mean +2.435% / med +0.777%`, net after `0.40%` cost: mean **`+2.634%`**, median **`+0.411%`**.

**Time-period stability (`next_2h`):**
- `pre-2024` (`n = 394`): mean `+5.624%`, median `+0.735%`, `% neg 48.0%`, `top10Share 52.1%`
- **`2024–2026` (`n = 2,324`)**: mean **`+2.627%`**, median **`+0.866%`**, `% neg 47.8%`, **`top10Share 20.3%`**

**Top-5 pumps at `next_2h`:** `UNFIUSDT (2022-06-07): +502.37%`, `COAIUSDT (2025-10-06): +150.55%`, `UAIUSDT (2025-11-06): +150.42%`, `BLESSUSDT (2025-10-15): +139.90%`, `IRYSUSDT (2026-10-23): +133.67%`.

---

## 3. Median vs Mean by Tier (`major / mid / low_cap`) & Regime (`trending / ranging`)

### `next_15m`
| Group | `n` | Mean % | Median % | % Neg | % > +5% | Top-1 Share | Top-5 Share | Top-10 Share |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `major` | 11 | +2.625% | +4.061% | 18.2% | 36.4% | 44.3% | 139.2% | 149.1% |
| `mid` | 377 | +1.071% | +0.735% | 45.1% | 28.9% | 10.1% | 46.1% | 79.7% |
| `low_cap` | 2,330 | +1.544% | +0.647% | 46.3% | 29.7% | 2.7% | 10.2% | 18.4% |
| `trending` | 1,216 | +1.115% | +0.393% | 48.0% | 27.8% | 5.6% | 22.7% | 40.2% |
| `ranging` | 1,502 | +1.779% | +0.959% | 44.4% | 31.2% | 3.6% | 13.2% | 21.3% |

### `next_1h`
| Group | `n` | Mean % | Median % | % Neg | % > +5% | Top-1 Share | Top-5 Share | Top-10 Share |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `major` | 11 | +0.756% | +0.839% | 45.5% | 18.2% | 140.0% | 359.4% | 296.3% |
| `mid` | 377 | +0.722% | +0.901% | 46.2% | 32.1% | 22.9% | 93.9% | 157.1% |
| `low_cap` | 2,330 | +1.353% | −0.168% | 50.4% | 32.7% | 6.1% | 22.4% | 38.1% |
| `trending` | 1,216 | +0.632% | −0.711% | 51.6% | 32.0% | 25.1% | 87.9% | 132.5% |
| `ranging` | 1,502 | +1.774% | +0.418% | 48.3% | 33.1% | 4.6% | 19.7% | 35.1% |

### `next_2h`
| Group | `n` | Mean % | Median % | % Neg | % > +5% | Top-1 Share | Top-5 Share | Top-10 Share |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `major` | 11 | +5.825% | +9.111% | 27.3% | 63.6% | 29.6% | 108.3% | 120.2% |
| **`mid`** | **377** | **+3.366%** | **+2.598%** | **42.2%** | **43.2%** | 9.1% | 28.9% | 43.3% |
| `low_cap` | 2,330 | +2.999% | +0.478% | 48.8% | 38.6% | 7.2% | 15.4% | 23.5% |
| `trending` | 1,216 | +1.925% | **−0.356%** | 50.7% | 37.7% | 21.5% | 40.9% | 58.7% |
| **`ranging`** | **1,502** | **+3.981%** | **+1.488%** | **45.4%** | **40.7%** | **2.5%** | **11.2%** | **20.2%** |

*(Shares > 100% occur when the sum of remaining trades is negative, making the top winners exceed the group's net sum.)*

---

## 4. Verdict: **`worth a long-side continuation test`** (ONE bounded test — NOT live-ready)

**Why it is NOT merely a top-10 artifact:**
- At **`next_2h`**, the top 10 pumps account for only **`19.9%`** of total return — **`exTop10` (`2,708` pumps) still averages `+2.463%` gross (`+2.063%` net of `0.40%`), median `+0.807%`**.
- The pattern **persists and becomes less concentrated in `2024–2026`** (`n = 2,324`, mean `+2.627%`, median `+0.866%`, `top10Share = 20.3%` vs `52.1%` pre-2024).
- Clear regime/tier structure: **`ranging` (`n=1,502`, med `+1.488%`, `top10Share 20.2%`)** and **`mid` (`n=377`, med `+2.598%`)** carry the continuation, whereas **`trending` (`med −0.356%`)** and `next_1h` (`med +0.023%`, net `−0.377%`) do not.

**Honest risks / caveats:**
- `47.8%` of pumps are still negative at `2h` — tight stops could easily whip out winners before the `2h` drift pays off.
- No live claim yet: diagnostic excludes stops, `1m` intrabar dips, Arm C stressed-risk sizing, and `K >= 50` gating.

### Pre-Registered Next Spec (if approved for Stage N)
- **Long-side `15m` post-pump continuation** on the existing Stage L `537`-perp dataset (`1m` fill/exit resolution, exact `8h` funding, `0.1%` fee + `10 bps` slip/side):
  - **Trigger:** completed `15m` pump `Close(P)/Close(P-1) - 1 >= 15%`.
  - **Entry:** next executable `1m` open after `P` closes (compare Arm A: all qualifying pumps vs Arm B: `ranging` regime only vs Arm C: `mid` + `ranging` only — **no threshold tuning**).
  - **Exits:** time stop at `8 × 15m` (`2h`) + protective stop `Low(P) - 0.25 × ATR(14)` before `P` (same-bar stop+target = stop first, gap-through modeled worse).
  - **Sizing & Gate:** Arm C stressed-risk sizing (`0.5%` / `2.0%` shared), `15%` MTM kill switch ON, `K >= 50` applied equally + ungated logged, `IS / OOS / Fresh 2024–26`, `WF 3/3`, `exTop1` & `exTop10` check. If it fails after stops/costs/kill switch, **archive immediately and move to forward validation.**
