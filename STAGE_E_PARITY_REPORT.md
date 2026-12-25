# Stage E — Backtest-vs-Live Parity Audit & Re-Run

**Date:** `2026-12-23`  
**Scope:** Audit of the **3 currently LIVE strategies** (`scan_squeeze_vol_1d_125`, `rs_r9_fix6_top2`, `vwap_r7_reclaim_trail30_btc_up`). *(Note: Donchian `don_r5_1d_20_10_bb_ema200` was removed earlier and is excluded.)*  
**Status:** Research & backtester fix only — **NO live engine, threshold, risk-limit, wallet, or gating changes**.  
**Config Status:** **FROZEN** — run forward on paper without tuning against results.  
**Data:** `data/stage_e/stage_e_parity_results.json` (`28.1s`, `611` coins, Stage B PIT monthly tiers, `201/201` actual perp funding histories, `0.1%` fee + `10 bps` slippage/side).

> **Krutons disclaimer:** Krutons **ranks setups**; it does **not** predict win probability (in the 2022 failure analysis, live-cell losers averaged `73.1` vs `2023–26` winners `72.7`). Never interpret Krutons as a probability of success.

---

## 1. Parity Mismatch Matrix (Exact File & Line Evidence)

### (a) Entry & Exit Timing — Daily Close vs Intraday Live Prices
| Strategy | Backtest (`research-stage-c.ts`) | Live Engine | Verdict |
|---|---|---|---|
| **`scan_squeeze_vol_1d_125`** | Completed daily close (`bar.close`, full-day `bar.volume`), lines `253–285` | Intraday tick/2.5s loop patches `livePrice` onto forming daily bar (`closes[i] = livePrice`) and substitutes `max(formingVol, prevBarVol * 0.9)` — `src/server/strategies.ts:381–396` | **MISMATCH** (intraday wick entries + 0.9× prev-day volume proxy) |
| **`rs_r9_fix6_top2`** | Exact `reb = 7` UTC bar grid on daily close; `BTC > SMA200` on daily close, lines `359–408` | Wall-clock 7-day timer (`now - lastRsRebalanceAt >= 7 * 86_400_000`) using `livePrice` & `liveBtcPrice` — `src/server/engine.ts:1202–1236`, `src/server/rs-rotation.ts:193,264` | **MISMATCH** (phase/intraday drift) |
| **`vwap_r7_reclaim_trail30_btc_up`** | Completed daily close (`bar.close`, full-day `bar.volume`, completed `BTC > EMA50`), lines `536–549` | Intraday tick/2.5s loop patches `livePrice` onto forming daily bar, uses partial forming-day volume (no 0.9× proxy), and unclosed `BTC` daily bar — `src/server/vwap-reclaim.ts:295–315` | **MISMATCH** (intraday wick entries + partial-day volume) |
| **Exits (`_125` & `VWAP`)** | Daily `bar.low <= stopPrice`, `bbMid`/`EMA20` checked on daily close only — `research-stage-c.ts:225–238,513–524` | Every live tick checks `livePrice <= stopPrice` and intraday `livePrice < bbMid` / `livePrice < EMA20` — `src/server/strategies.ts:444–459`, `src/server/vwap-reclaim.ts:371–389` | **MISMATCH** (intraday shakeouts) |
| **RS Pre-Rank Tier Gate** | Ranked **all 611 coins first**, labeled `pitTier` post-hoc — `research-stage-c.ts:370–387` | Blocks `major` **before** selecting Top-2 — `src/server/rs-rotation.ts:273–282` | **MISMATCH** |

### (b) Drawdown Measurement
- **Old backtester (`src/server/backtester.ts:57–82`):** `computeMetrics()` updates `eq += t.netPnlUsd` **only when trades close**. Never sees unrealized open-position drawdowns, and sums unlimited parallel notional (producing impossible closed DD like `113.34%` on `rs_r9_fix6_top2`).
- **Live engine (`src/server/engine.ts:898–915`):** `recomputeWallet()` continuously marks every open position to market on every tick (`equity = cash + usedMargin + unrealized`).

### (c) Risk Enforcement (Old Sim vs Live Engine)
| Control | Live Engine (`src/server/engine.ts`) | Old Stage C/D Sim | New `src/server/portfolio-sim.ts` |
|---|---|---|---|
| **15% Max DD Kill Switch** | YES (`lines 925–928`) | **MISSING** | **FIXED** (reported both `KILL=ON` & diagnostic `KILL=OFF`) |
| **5% Daily Loss Pause** | YES (`lines 929–933`) | **MISSING** | **FIXED** (MTM daily return `≤ -5%` pauses new entries for day) |
| **5-Concurrent Cap** | YES (`lines 957, 1165, 1260`) | **MISSING** | **FIXED** (`maxConcurrent = 5`, ranked on ties) |
| **Available-Cash Check** | YES (`lines 1274, 1281, 1367, 1376`) | **MISSING** | **FIXED** (`cash * 0.96`, skip `< $25` or `< notional + fee`) |
| **2% Risk / 25% Alloc Cap** | YES, dynamic `wallet.equity` (`lines 1362–1367`) | PARTIAL (fixed `$10,000`) | **FIXED** (dynamic MTM `equity`) |
| **RS `major` Pre-Rank Block** | YES (`rs-rotation.ts:274`) | **MISSING** | **FIXED** |
| **30d Correlation Guard** | YES (`plannerMode = 'enforce'`, `engine.ts:1050–1163`) | **MISSING** | *Not yet modeled in daily sim (noted as residual gap)* |

### (d) Krutons Gating Parity
- **Live:** `_125` requires `major:ranging K ≥ 50`, `mid:ranging K ≥ 55`; `VWAP` requires global `K ≥ 50`; `RS` has **no** Krutons gate.
- **Stage C:** `_125` & `VWAP` ran **unfiltered (`K ≥ 0`)**; `RS` ran `K ≥ 0` (matches live).
- **Stage D:** Resolved `VWAP` (`2,597/2,597` scored at `K ≥ 50`: `95.7%` kept, `+4.426%` vs `+4.405%`).
- **Stage E portfolio sim:** Runs `K ≥ 0` on `_125` and `VWAP` because per-trade historical `1h` K scores were not persisted in Stage C/D JSON (explicitly disclosed; **not** silently assumed identical).

---

## 2. Old Un-Capped vs Live-Parity Portfolio Re-Run (`data/stage_e/stage_e_parity_results.json`)

| Case | Old Un-Capped (`Stage C`/`D`) | Live-Parity `KILL=OFF` (`5`-slot, cash, dynamic eq, MTM DD, `5%` daily pause) | Live-Parity `KILL=ON` (`15%` MTM Kill Switch) |
|---|---|---|---|
| **`_125` live cells** (`maj:r, mid:r`) | `1,864t`, `+$49,728.75` (`maj:r +7.44%`, `mid:r +1.07%`, closedDD `7.19%/39.44%`) | **`683t`, `$8,329.37` (`-16.71%`)**, exp `-0.429%`, PF `0.98`, **MTM-DD `83.47%`**, `IS +1.415% / OOS -2.472% / F24-26 -2.141%`, `skipSlot=2,309` | **`86t`, `$15,114.54` (`+51.15%`)**, killed **`2020-10-30`** @ **`16.04%` MTM-DD** *(closedDD only `7.69%`!)* |
| **`RS` Top-2** (`mid/low`, `major` blocked pre-rank) | `368t`, `-$12,369.10` (`-2.689%`), PF `0.79`, closedDD `113.34%` | **`364t`, `$954.53` (`-90.45%`)**, exp `-4.252%`, PF `0.71`, **MTM-DD `92.51%`**, `IS -1.791% / OOS -7.321% / F24-26 -8.143%` | **`11t`, `$10,585.82` (`+5.86%`)**, killed **`2019-05-30`** @ **`16.87%` MTM-DD** *(closedDD only `7.5%`!)* |
| **`VWAP` live cells** (`maj:r, mid:r, low:t`) | `C: 2,597t +4.405% $153,781` (closedDD `25.87%`) / `D K≥50: 2,485t +4.426% $149,998` (closedDD `29.53%`) | **`738t`, `$367,874.06` (`+3,578.74%`)**, exp **`+6.777%`**, PF **`1.51`**, **MTM-DD `64.9%`**, `IS +8.971% / OOS +4.798% / F24-26 +5.042%`, `skipSlot=1,745`, `fund=-$3,981.73` | **`35t`, `$15,466.09` (`+54.66%`)**, killed **`2020-05-10`** @ **`17.92%` MTM-DD** *(closedDD only `9.56%`!)* |
| **Combined 3 Live (`2018–26`)** | *(Never tested previously)* | **`1,099t`, `$15,749.99` (`+57.5%`)**, exp `+0.94%`, PF `1.01`, **MTM-DD `90.88%`**, `IS +4.221% / OOS -2.726% / F24-26 -3.335%` | **`45t`, `$13,281.28` (`+32.81%`)**, killed **`2019-06-12`** @ **`15.3%` MTM-DD** *(closedDD only `10.0%`!)* |
| **Combined 3 Live (`2020–26` valid)** | *(Never tested previously)* | **`1,024t`, `$12,987.49` (`+29.87%`)**, exp `+0.857%`, PF `1.00`, **MTM-DD `90.88%`**, `IS +3.711% / OOS -3.706% / F24-26 -3.335%` | **`16t`, `$14,248.89` (`+42.49%`)**, killed **`2020-02-24`** @ **`16.45%` MTM-DD** *(closedDD only `1.63%`!)* |

**Combined 3 Live (`KILL=OFF`) Strategy Attribution (`2018–26` / `2020–26`):**
- `vwap_r7_reclaim_trail30_btc_up`: `414t, +3.143%, PF 1.35, +$80,072.11` (`2020–26`: `395t, +2.746%, PF 1.34, +$62,939.71`)
- `scan_squeeze_vol_1d_125`: `378t, -0.918%, PF 0.80, -$39,729.45` (`2020–26`: `353t, -1.044%, PF 0.80, -$32,972.38`)
- `rs_r9_fix6_top2`: `307t, +0.257%, PF 0.90, -$34,569.76` (`2020–26`: `276t, +0.585%, PF 0.90, -$26,960.94`)

---

## 3. Residual Gaps (Unfixed / Honest Notes)
1. **Intraday tick timing vs daily close:** Live evaluates daily strategies on forming intraday bars every 2.5s; parity sim runs on daily closes.
2. **30-day correlation guard** (`engine.ts:1050–1163`) is live-only and not yet modeled in `portfolio-sim.ts`.
3. **Historical `1h` Krutons** (`K ≥ 50/55` on `_125`, `K ≥ 50` on `VWAP`) are **not** applied in `portfolio-sim.ts` (`K ≥ 0`).

## 4. Config Frozen Declaration
No live engine, threshold (`50`), risk-limit, wallet, or live-gating changes were made during Stage E. **The live configuration is frozen** for forward paper observation without curve-fitting against these historical results.
