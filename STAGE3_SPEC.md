# Stage 3 Specification — Frozen Token Classification & Per-Cell Gating

**Status:** FROZEN **BEFORE** Stage 3 backtesting  
**Frozen at:** `2026-12-23T00:51:00-04:00` (local)  
**Rule:** Do **NOT** modify tier thresholds, ADX/EMA200 regime thresholds, or per-tier risk rules after viewing any backtest result.

## 1. Universe Scope
- Top `100` qualifying Binance USDT spot-crypto pairs ranked by 24h quote volume descending (`quoteVolume24h >= $1,000,000`, `spreadBps <= 30 bps`, excluding stablecoins, wrapped/gold tokens, leveraged tokens, and tokenized equities/ETFs via `isValidSpotPair()` in `src/server/feeds.ts`).
- Note: Ranking uses current 24h quote volume (survivorship caveat: delisted coins from the prior 2 years are absent).

## 2. Frozen Coin Tier Definitions (Top-Down)
Every coin is assigned exactly one tier using **24h quote volume**, **bid-ask spread (bps)**, and **daily Wilder ATR(14) as % of price**:

| Tier | 24h Quote Volume | Bid-Ask Spread | Daily ATR(14) % of Price |
| --- | ---: | ---: | ---: |
| **`major`** | `≥ $50,000,000` | `≤ 10.0 bps` | `≤ 6.0%` |
| **`mid`** (if not `major`) | `≥ $5,000,000` | `≤ 20.0 bps` | `≤ 12.0%` |
| **`low_cap`** | Everything else in the qualifying universe (`≥ $1M`, `≤ 30 bps`) | `≤ 30.0 bps` | Any |

A coin must satisfy **all three** criteria to qualify for `major` or `mid`. High volatility or wide spread automatically demotes a coin to a lower tier.

## 3. Frozen Regime Definitions (Causal Daily Bar)
Evaluated causally at the entry bar (daily `1d` candles for daily strategies; most recent closed daily bar at/before the entry timestamp for `1h` strategies) using **Wilder ADX(14)** and **close vs EMA(200)**:

- **`trending`**: `ADX(14) ≥ 25` **AND** `|close - EMA(200)| / EMA(200) ≥ 2.0%`
- **`ranging`**: `ADX(14) < 25` **OR** `|close - EMA(200)| / EMA(200) < 2.0%`

*(Diagnostic metadata recorded alongside every trade without splitting the 6 primary cells: `aboveEma200: close > EMA(200)`.)*

## 4. Primary Matrix (6 Cells)
`major:trending`, `major:ranging`, `mid:trending`, `mid:ranging`, `low_cap:trending`, `low_cap:ranging`.

## 5. Frozen Per-Tier Risk Rules
Strictly bounded by global hard limits (`2%` max risk/trade, `25%` max allocation/coin, `5` max concurrent, global `Krutons ≥ 50`):

| Tier | Size Multiplier | Effective Max Risk / Trade | Effective Max Alloc / Coin | Krutons Bar |
| --- | ---: | ---: | ---: | ---: |
| `major` | `1.00x` | `2.00%` | `25.00%` | `≥ 50` |
| `mid` | `0.75x` | `1.50%` | `18.75%` | `≥ 55` |
| `low_cap` | `0.50x` | `1.00%` | `12.50%` | `≥ 65` |

## 6. Locked Per-Cell Honest Gate
- Fees: `0.1%` per side (`0.001`)
- Slippage: `10 bps` per side (`0.001`)
- Chronological split: `65%` in-sample / `35%` out-of-sample (per coin)
- Cell **PASS** requires **all** of:
  1. `aggregate.trades ≥ 5`
  2. `aggregate.expectancyPct > 0`
  3. `aggregate.profitFactor > 1.0`
  4. `inSample.trades > 0 && inSample.expectancyPct > 0`
  5. `outOfSample.trades > 0 && outOfSample.expectancyPct > 0`
- Diagnostic only (reported alongside, never overrides the boolean gate): 3-fold walk-forward `WF X/3`, max drawdown %, and ex-`ZECUSDT` P&L.

## 7. Per-Cell Gating Rule (Built Only — NOT Wired Live Yet)
- `evaluateCellGate()` allows a `(strategy, symbol)` entry **only** when `${tier}:${regime}` is explicitly marked `passed: true` in that strategy's cell-gate table AND `krutonsScore >= TIER_RISK_RULES[tier].krutonsThreshold`.
- Everything else is skipped (`cell_not_passed`, `cell_missing`, or `below_tier_krutons`).
- **Live engine gating is NOT modified in Stage 3** — live changes wait for the user's decision on Donchian.
