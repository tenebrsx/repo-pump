# Stage B Specification — Point-in-Time Classification (611-Coin Universe)

**Status:** FROZEN **BEFORE** Stage B computation and **BEFORE** any Stage C backtesting  
**Frozen at:** `2026-12-23T14:44:00-04:00` (local)  
**Rule:** Do **NOT** modify tier thresholds, trailing window length, rebalance schedule, regime thresholds, or the 80-coin validity floor after viewing tier counts or any Stage C result.

## 1. Universe Scope
- Canonical `611`-coin dataset from Stage A (`data/stage_a/manifest.json`):
  - `410` spot-primary (`336` dual-listed using Spot `1d` + `74` spot-only)
  - `201` perp-primary (`131` perp-only + `70` `spot_fallback_to_perp`)
  - Includes `148` delisted (`BREAK`/`SETTLING`) pairs retained in Binance `exchangeInfo`.
- Strict date floor: `2018-01-01T00:00:00Z` (**NO 2017**).
- Stage B performs **classification + Stage A funding top-up ONLY** — zero backtests, zero live gating changes.

## 2. Point-in-Time Coin Tier Definitions (Monthly, Strictly Trailing)
- **Schedule:** Reassigned on the **1st UTC day of every calendar month** (`YYYY-MM-01`) for each coin that has completed daily bars strictly prior to `YYYY-MM-01` (`bar.time < monthStartUtcSec`) and is still active in that month (has at least one bar with `YYYY-MM-01 <= barDate < nextMonthStart`).
- **Zero lookahead guarantee:** A coin's tier for calendar month `YYYY-MM` uses **only** daily bars with timestamp `< YYYY-MM-01T00:00:00Z`. A coin's tier in 2020 uses only data available in 2020 (or earlier).
- **Trailing window:**
  - Volume metric: **median daily `quoteVolume` (USD)** over the trailing `90` completed daily bars strictly prior to `YYYY-MM-01` (`30–89` bars if newly listed).
  - Volatility metric: **daily Wilder `ATR(14)` as % of the last completed close** strictly prior to `YYYY-MM-01` (computed on up to the trailing `90` bars).
  - Warmup rule: If fewer than `30` completed trailing daily bars exist prior to `YYYY-MM-01`, assign **`low_cap`** with `warmup: true` (conservative default — prevents newly listed spikes from promoting to `major`/`mid`).
- **Historical spread omission (explicit):** Binance historical daily klines do **not** include historical bid-ask spreads. Therefore `spreadBps` (`≤ 10` / `≤ 20` bps in Stage 3) is **omitted** from historical point-in-time tiering and retained only for live runtime classification (`src/server/classification.ts`).
- **Frozen thresholds (identical to `STAGE3_SPEC.md` §2 volume & ATR% rules — zero tuning):**

| Tier | Trailing 90d Median Daily Quote Volume | Trailing Daily Wilder ATR(14) % |
| --- | ---: | ---: |
| **`major`** | `≥ $50,000,000` | `≤ 6.0%` |
| **`mid`** (if not `major`) | `≥ $5,000,000` | `≤ 12.0%` |
| **`low_cap`** | Everything else (incl. `< 30` trailing bars) | Any |

A coin must satisfy **both** criteria to qualify for `major` or `mid`. High volatility automatically demotes a coin even when volume is high.

## 3. Frozen Regime Definitions (Unchanged from Stage 3)
Unchanged verbatim from `STAGE3_SPEC.md` §3 (`classifyStage3Regime()` in `src/server/classification.ts`), evaluated causally on daily bars ending at bar `t`:

- **`trending`**: `ADX(14) ≥ 25` **AND** `|close - EMA(200)| / EMA(200) ≥ 2.0%`
- **`ranging`**: `ADX(14) < 25` **OR** `|close - EMA(200)| / EMA(200) < 2.0%` (also `ranging` when `< 200` daily bars exist)

Why unchanged: Stage B is a universe/tier-classification upgrade, not a regime-definition tweak. Keeping the regime formula identical preserves apples-to-apples comparison against Stage 3.5 and keeps Stage C honest. *(Diagnostic metadata `aboveEma200: close > EMA(200)` may still be logged alongside without splitting the 6 primary cells.)*

## 4. Primary Matrix & Round-Validity Floor
- **6 primary cells:** `major:trending`, `major:ranging`, `mid:trending`, `mid:ranging`, `low_cap:trending`, `low_cap:ranging`.
- **80-coin round-validity floor:** Any calendar year with **`< 80` active coins** is flagged **`insufficient_data`** by rule — Stage C verdicts for those years are `"insufficient data"`, **not** pass/fail. Based on Stage A coverage, `2018` (`17` coins) and `2019` (`63` coins) are below `80` and flagged accordingly.
- Stage B reports **contemporaneous counts** (coins active per year, coins per tier per year using each coin's monthly snapshots within that year — reporting both year-end/peak unique and coin-month distribution), and **which year first clears `80` coins overall and per tier**.

## 5. Sanity Check vs Old 94-Coin Static Tiers
- Compare each overlapping coin from `data/stage3_cell_results.json` (`94` coins) against its monthly point-in-time tier history:
  - How many of the `94` coins (and of all `611` coins) ever change tier over time.
  - How many individual monthly transitions occur (`major↔mid`, `mid↔low_cap`, `major↔low_cap`).
  - Concrete examples with exact dates (`YYYY-MM-01`) showing real promotions/demotions.
  - Honest flag if almost nothing changes tier (would indicate a flawed window or threshold).

## 6. Stage A Funding Top-Up
- Fetch the `100` `missing` + `1` `partial` (`RIFUSDT`) perp-only funding histories identified in `data/stage_a/manifest.json`.
- Throttle strictly to remain under Binance's `500 req / 5 min` IP cap (**zero `429`s**).
- Update `data/stage_a/perp_only_funding_daily.ndjson.gz` and `data/stage_a/manifest.json` in place.
- List any pair that still cannot be fetched explicitly — never silently treat missing funding as zero.
