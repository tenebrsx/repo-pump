# Stage K Report — Binance Vision Archive Perp `K >= 50` Isolation Study

> **PAPER ONLY — Measurement only. NO live changes.** No wiring, no threshold/risk/wallet changes, **do NOT enable perp trading live** (the Vision archive closes the research gap, not the live `fapi` HTTP `451` restriction).
> Every number below is verified directly from [stage_k_results.json](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/data/stage_k/stage_k_results.json) and [archive_audit.json](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/data/stage_k/archive_audit.json) (script: [research-stage-k.ts](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/src/server/research-stage-k.ts)).

---

## 1. Archive Verification & Mandatory Spot Reproduction Gate

### Step 2 — Spot Reproduction (Passed 100% Exact Match)
- Sample: **`40` candidates** (`20` pre-2025 millisecond timestamps + `20` post-2025 microsecond timestamps) reconstructed from `data.binance.vision/data/spot/monthly/klines/...` ZIPs and compared against frozen [h1_krutons_intraday_cache.ndjson.gz](file:///Users/tenebrisx/Downloads/paper%20trading%20pump.fun/data/stage_f/h1_krutons_intraday_cache.ndjson.gz).
- ZIPs fetched OK: **`74/74`** | SHA-256 verified: **`74/74`**
- Exact matches within `±0.1`: **`40/40 (100%)`** | **`maxAbsDiff = 0`** | Mismatches: **`0`**

### Step 3 — Perp `1h` Monthly Archive (`data.binance.vision/data/futures/um/monthly/klines/...`)
- Unique perp symbols with candidates: **`192`**
- Total perp candidate `(symbol, entryDay)` scored: **`1,099 / 1,101`** (`2` unscored → strictly **no entry**, never auto-pass)
- ZIPs requested: **`960`** | OK: **`950`** | SHA-256 verified: **`950/950`** | Checksum failures: **`0`** | Errors: **`0`**
- Gap hours inside verified ZIPs: **`0`**
- `404` missing ZIPs: **`10`** — all `10` are the unreleased current month **`2026-12`** (`TRADOORUSDT`, `POWERUSDT`, `ZETAUSDT`, `ARCUSDT`, `EDENUSDT`, `ICNTUSDT`, `CYSUSDT`, `CCUSDT`, `DIAUSDT`, `TOWNSUSDT`).
- **Explicit limitation:** Historical candles cannot reproduce live order-book spread/depth. The Krutons liquidity component uses the **identical historical fallback (`spreadBps = 8`)** and hint (`'momentum_breakout'`) as the validated Stage F spot run — **not full live parity.**

---

## 2. Primary Comparison — `VWAP Arm C` (Stage J vs Stage K)

| Run | Universe | K Gate | Trades (S / P) | Final Eq | Ret % | MTM DD | Kill Event | Exp % | PF | IS % (n) | OOS % (n) | F24–26 % (n) | WF | Ex-Top1 ($) | Verdict |
|---|---|---|---:|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---|
| Stage J ref | 611 | `K>=0` (un-gated perps) | 673 | $19,854.69 | +98.55% | 13.07% | NONE | +5.678% | 1.76 | +6.484% (322) | +4.938% (351) | +4.963% (336) | 3/3 | +$4,670.28 (IRYS) | **PASS** |
| Stage J ref | Spot 410 | `K>=50` | 599 | $13,309.75 | +33.10% | 15.30% | 2026-08-11 | +3.270% | 1.29 | +7.395% (313) | −1.244% (286) | −1.467% (274) | 2/3 | +$2,108.34 (OG) | **FAIL** |
| **Stage K** | **611** | **Consistent `K>=50`** | **530 (512 / 18)** | **$12,268.84** | **+22.69%** | **15.07%** | **2025-08-24** (15.05%) | **+2.491%** | **1.25** | **+6.513% (312)** | **−3.266% (218)** | **−3.680% (206)** | **2/3** | **+$1,256.60 (MANA)** | **FAIL** |
| **Stage K** | **610 ex-IRYS** | **Consistent `K>=50`** | **530 (512 / 18)** | **$12,268.84** | **+22.69%** | **15.07%** | **2025-08-24** (15.05%) | **+2.491%** | **1.25** | **+6.513% (312)** | **−3.266% (218)** | **−3.680% (206)** | **2/3** | **+$1,256.60 (MANA)** | **FAIL** |

---

## 3. All 3 Pools — Arm C, Consistent `K >= 50`, `KILL=ON (15%)`

| Pool | Universe | Trades (S / P) | Final Eq | Ret % | MTM DD | Kill Event | Exp % | PF | Util % | Avg Risk % | Skip Bud | Skip K | Miss K | IS % (n) | OOS % (n) | F24–26 % (n) | WF | Ex-Top1 ($) | Verdict |
|---|---|---:|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `vwap` | 611 | 530 (512/18) | $12,268.84 | +22.69% | 15.07% | 2025-08-24 (15.05%) | +2.491% | 1.25 | 3.27% | 0.65% | 173 | 71 | 9 | +6.513% (312) | −3.266% (218) | −3.680% (206) | 2/3 | +$1,256.60 (MANA) | **FAIL** |
| `s125` | 611 | 712 (685/27) | $16,299.26 | +62.99% | 15.04% | 2025-05-31 (15.04%) | +3.594% | 1.35 | 5.21% | 0.90% | 85 | 213 | 180 | +6.333% (514) | −3.516% (198) | −4.056% (174) | 2/3 | +$4,838.87 (MANA) | **FAIL** |
| `combined` | 611 | 765 (739/26) | $19,076.30 | +90.76% | 15.07% | 2025-05-31 (15.06%) | +4.306% | 1.45 | 5.40% | 1.04% | 150 | 282 | 222 | +6.992% (552) | −2.656% (213) | −3.529% (192) | 1/3 | +$6,633.09 (DOGE) | **FAIL** |

*(All three `610 ex-IRYSUSDT` `KILL=ON` runs are **identical to the exact penny** to the `611` runs above.)*

### Supplemental Context — `KILL=OFF` (`611` Consistent `K >= 50`)
| Pool | Trades (S / P) | Final Eq | Ret % | MTM DD | Exp % | PF | OOS % (n) | F24–26 % (n) | WF | Ex-Top1 ($) | Verdict |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `vwap` | 654 (596/58) | $12,405.84 | +24.06% | 17.48% | +2.556% | 1.21 | −1.054% (342) | −1.232% (330) | 1/3 | +$1,393.60 (MANA) | **FAIL** |
| `s125` | 876 (775/101) | $17,204.96 | +72.05% | 15.48% | +2.999% | 1.31 | −1.724% (363) | −1.874% (339) | 2/3 | +$5,717.52 (MANA) | **FAIL** |
| `combined` | 926 (829/97) | $19,167.21 | +91.67% | 18.01% | +3.562% | 1.36 | −1.489% (375) | −1.893% (354) | 2/3 | +$6,638.60 (DOGE) | **FAIL** |

*(Again, all three `610 ex-IRYSUSDT` `KILL=OFF` runs match `611` **to the exact penny**. `IRYSUSDT`'s two candidate dates scored `2026-08-01: K=50.1` and `2026-10-21: K=59.6`, so under `K>=50` + Arm C budget/slot contention, it did not enter either way.)*

---

## 4. Plain Verdict
- **Dot's hypothesis is CONFIRMED — the Stage J `611 VWAP Arm C` `PASS` (`+98.55%`, `DD 13.07%`, `WF 3/3`) was a perp K-gate artifact, NOT a real 2024–2026 edge.**
- Once `K >= 50` is applied consistently across all `611` instruments using SHA-256-verified Binance Vision archive `1h` candles (`40/40` exact spot repro, `0` checksum fails, `0` gap hours):
  - **`VWAP Arm C` collapses to `+22.69%`, hits the `15%` kill switch on `2025-08-24`, with `OOS −3.266%`, `F24–26 −3.680%`, `WF 2/3` → `FAIL`.**
  - **`_125 Arm C` and `combined Arm C` both `FAIL`** (`OOS −3.516% / −2.656%`, `F24–26 −4.056% / −3.529%`, both killed `2025-05-31`).
  - **Even with `KILL=OFF`, ALL THREE pools have negative `OOS` and negative `Fresh 2024–2026` expectancy.**
- **No live changes made.** Do **not** enable perp trading live, and do **not** assume either `VWAP` or `_125` has a verified `2024–2026` OOS edge at `K >= 50` — all live wiring / risk-sizing decisions remain the user's call.

---

## 5. QA Verification
- `npm run typecheck` — passed
- `npm run build` — passed
- `npm test` — **`36/36` passed across `16` suites** (`0` fail, `0` skipped, `0` cancelled)
- Live engine untouched (`PAPER ONLY`, `2 of 10` active, `2%` sizing, threshold `50`, bot/manual wallets untouched).
