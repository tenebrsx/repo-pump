# STAGE Q — Exit-Rule Specification (`STAGE_Q_SPEC.md`)

**Status:** LOCKED, pre-registered (`2026-12-25`) before any Stage Q-1M run.  
**Scope:** Measurement only (`PAPER ONLY`). Does **not** modify Stage O frozen scorer, thresholds, cell gates, risk limits, live wiring, wallets, or Manual Trading (`STAGE_O_FREEZE_2026_12_24_V1` stays `8/8` intact).

---

## 1. Dataset & Pre-Registered Split

- **Universe:** `410` spot-primary coins from Stage A (`data/stage_a/manifest.json`, `canonicalVenue === "spot"`, `passedFilter === true`).
- **1m Source:** Binance Vision public spot archives:
  - Monthly ZIPs: `2026-01` through `2026-11` (`data/spot/monthly/klines/{SYMBOL}/1m/{SYMBOL}-1m-{YYYY-MM}.zip` + `.CHECKSUM`)
  - Daily ZIPs: `2026-12-01` through latest released day in December 2026 (`data/spot/daily/klines/{SYMBOL}/1m/{SYMBOL}-1m-{YYYY-MM-DD}.zip` + `.CHECKSUM`) — **do NOT shrink H2 to Jul–Nov**.
  - Verify SHA-256 checksums for every fetched ZIP. Log every missing/failed coin-month/day honestly; never invent bars.
- **Storage:** `data/stage_q1m/` (dataset + `manifest.json` with total candles & coverage per coin).
- **Split (LOCKED):**
  - **H1 2026 (train / explore):** `2026-01-01T00:00:00Z` to `2026-06-30T23:59:59Z`
  - **H2 2026 (untouched validation):** `2026-07-01T00:00:00Z` to `2026-12-31T23:59:59Z`
  - Do **not** read H2 for any tuning decision. No re-tuning after seeing H2.

---

## 2. Frozen Entries (Identical to Live Engine)

- Strategies: **`scan_squeeze_vol_1d_125`** and **`vwap_r7_reclaim_trail30_btc_up`**.
- Entry rules: exact frozen Stage 3.5 + Stage F + Stage D rules:
  - `_125`: `major:ranging` (`K >= 50`, `1.0x`), `mid:ranging` (`K >= 55`, `0.75x`), `low_cap:trending` (`K >= 50`, `1.0x`). Other 3 cells hard-blocked.
  - `vwap`: `major:ranging`, `mid:ranging`, `low_cap:trending` (`K >= 50`, `BTC > EMA50`). Other 3 cells hard-blocked.
  - Planner caps: `5` max concurrent, `25%` max per coin, `30d` correlation guard `> 0.80`, cluster cap `35%` (`> 0.70`), available cash check.
  - Krutons computed on the **1h series** using exact live `computeIndicators` (`>= 25` 1h candles) and frozen `DEFAULT_KRUTONS_WEIGHTS`.
- **1m bars are used ONLY for the post-entry price path / exit timing** — never to generate entries or recompute Krutons.

---

## 3. Exit Rules (Q1, Q2, Q3)

### Q1 — WAIT-vs-Listen Early Exit
While a trade is open, **EXIT EARLY only when BOTH (a) AND (b) hold**:
- **(a)** 1h Krutons has fallen **`>= 10` points** from its peak since entry **AND** is **below the entry Krutons score**; **AND**
- **(b)** 1h close is **below the entry-candle low (`1h`)** **OR** **below the trailing structure level** (`highest 1h low since entry - 0.5 × ATR(14)` on `1h`).
- If only one condition holds: **WAIT**.
- Hard safety never overridden: the hard stop (frozen or Q2 widened) and the `15%` MTM kill switch still exit.

### Q2 — Wider Stops + Smaller Risk
- Hard stop distance = **`max(2 × frozen stop distance, 1.5 × daily ATR(14))`**.
- Risk per trade: **`2%` → `1%`** of equity.
- Unchanged hard limits: `5` max concurrent, `25%` max per coin, `5%` daily-loss pause, `15%` MTM kill switch (never auto-reset).
- **No new time stop**; Stage N's `2h` time stop is NOT carried into Q.

### Q3 — Dynamic TP (50% Partial + Q1 Remainder)
- Replace the fixed target.
- Trigger when **BOTH hold**:
  - 1h Krutons has peaked and rolled over (**fallen `>= 10` points** from its peak since entry); **AND**
  - 1h price shows exhaustion:
    - **1h close below prior 1h high after making a new high** (`high > prevHigh` and `close < prevHigh`, or `highestHighSinceEntry > prevHighAtNewHigh` and `close < prior1hHigh`), **OR**
    - **1h RSI(14) > 75 with a failed new high** (`rsi > 75 && high <= prevHigh`).
- **Partial:** take **`50%`** off at the first dynamic-TP signal; the remaining **`50%`** runs under **Q1** until exit (hard stop, Q1 exit, or kill switch).

---

## 4. Exact Arms (Identical Entries per Half)

1. **`FROZEN`** (control): live exits — frozen hard stop, trailing stop / EMA20 / BB-mid / fixed target, time expiry (`30d`), `2%` risk/trade.
2. **`Q-ALL`**: `Q1 + Q2 + Q3` together (`1%` risk/trade, widened stop, dynamic TP 50% partial + Q1 remainder).
3. **`Q1`**: Q1 early exit added on top of frozen hard stop / target / `30d` expiry / `2%` risk.
4. **`Q2`**: Q2 widened stop + `1%` risk/trade with frozen target / expiry exits.
5. **`Q3`**: Q3 dynamic TP (`50%` partial + Q1 remainder) replacing fixed target, with frozen hard stop & `2%` risk.
6. **`RANDOM`**: random exit timing within the `24h` window (`1,440` 1m bars), same entry count (deterministic seeded PRNG — Q must beat random timing, not just frozen exits).

---

## 5. Fill, Cost & Pass Bar (Pre-Registered)

- **Trigger:** exit triggers on the first `1m` bar close satisfying the condition (Q1 structure/Krutons checks use completed `1h` closes evaluated causally; stops check `1m` bar low/open).
- **Stop execution:** executes at `stopPrice` (or `bar.open` if `bar.open < stopPrice` gap-through) plus frozen slippage.
- **Costs:** `0.1%` fee + `10 bps` slippage **per side** (multiplicative `fillEntry` / `fillExit`).
- **Kill switch:** `15%` MTM drawdown, never reset after trigger.
- **Metrics per arm (H1 & H2 separately):** net expectancy per entry, win rate, max drawdown, kill-switch trips, R-multiples, plus total net return, PF, trade count, and random-control comparison.
- **Pass bar (H2):** an arm passes **only** if on **H2**:
  1. It **beats `FROZEN`** on net expectancy per entry; **AND**
  2. Does **not worsen max drawdown** vs `FROZEN`; **AND**
  3. Does **not worsen kill-switch trips** vs `FROZEN`; **AND**
  4. The **95% UTC-day block-bootstrap CI** on `(arm - FROZEN)` net expectancy difference **excludes zero** (`lower > 0`).
  *(And must be compared against `RANDOM` as a sanity control.)*
