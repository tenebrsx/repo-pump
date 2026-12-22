# Krutons Desk — Local Paper Trading Test Engine (PAPER ONLY)

> **PAPER TRADING ONLY.** There is no real money, no broker, no exchange account, no API key, no `.env` secret, and no real order execution path anywhere in this repository. Simulated wallet defaults to **$10,000 virtual**.

## Tech stack (and why)
- **Engine (`src/server/`)**: TypeScript + Node.js (`express`, `ws`, `sql.js` WASM SQLite). Zero native build tool failures, runs cleanly as a single background process with automatic crash-restart supervision in `start.sh`.
- **Live data (`src/server/feeds.ts`)**: Public, no-key market feeds only — **Binance** primary (`wss://stream.binance.com:9443` + REST klines) and **MEXC** secondary (`wss://wbs.mexc.com/ws` + REST ticker fallback) for rotating low-cap USDT pairs not listed on Binance.
- **UI (`src/client/`)**: React 18 + Vite + **Lightweight Charts** with live WebSocket streaming so candlesticks update on every tick (no 5-minute polling).

## Runbook

### Start (background engine + UI)
```bash
./start.sh
```
This builds if needed, launches the background supervisor with auto-restart on crash, waits for health confirmation, and prints the local URL:
- **Web UI & API:** http://localhost:3030 *(dedicated port so it does not collide with anything on port 3000)*
- **Logs:** `logs/engine.log`
- **Supervisor PID:** `logs/engine.pid`

### Stop
```bash
./stop.sh
```

### Run a fresh historical backtest & regenerate `BACKTEST.md`
```bash
npm run backtest
# Optional custom day window / costs:
FEE_PCT=0.1 SLIP_BPS=10 node dist/server/cli-backtest.js 60
```

### Pause, resume, or kill-switch
- **From the UI:** Use **Pause** / **Resume engine** or **Kill switch** in the top telemetry bar (Kill switch opens a confirmation dialog, closes all open paper positions with simulated fees/slippage, and halts new entries).
- **From CLI:**
  ```bash
  curl -X POST http://localhost:3030/api/engine/pause
  curl -X POST http://localhost:3030/api/engine/resume
  curl -X POST http://localhost:3030/api/engine/kill
  ```

### Where data is persisted
- **SQLite database:** `data/paper_trader.sqlite` (atomic temp-file + rename writes). Persists wallet balance, equity curve, open positions, complete closed trade journal, signal log, backtest reports, Krutons weight history, and self-learning changelog.
- **Logs:** `logs/engine.log`

### How to change watchlist & risk limits
Open the **Settings & risk** tab in the UI:
- **Pinned watchlist:** Add comma-separated USDT pairs (e.g. `PEPEUSDT, WIFUSDT, BONKUSDT`). The scanner always tracks `BTCUSDT`, `ETHUSDT`, and `SOLUSDT` majors plus rotating high-volume volatile USDT pairs from Binance & MEXC.
- **Risk limits (hard ceilings enforced server-side — learning never changes them):**
  - Max risk per trade: **2%** of equity (default 2%)
  - Max concurrent positions: **5** (default 5)
  - Max allocation per coin: **25%** of equity (default 25%)
  - Max daily paper loss pause: **5%** of equity (default 5%)
  - Max drawdown kill-switch: **15%** from peak equity (default 15%)
- **Fee & slippage simulation:** Default `0.1%` fee per side and `10 bps` slippage per side.
- **Default Krutons entry threshold:** `70` (High conviction tier).

### Self-learning & human override
Open the **Lessons** tab to inspect:
- Top losing patterns automatically tagged from closed trades and post-exit price follow-ups (5m / 15m / 1h after exit).
- Krutons accuracy by conviction band (`0-39`, `40-69`, `70-89`, `90-100`).
- Adaptive Krutons weights (requires **20+ closed trades**, moves max **±10%** per update, validated out-of-sample before applying — overfit proposals are discarded and logged).
- Strategy × regime performance matrix (avoids regimes where a strategy's own history loses).
- Auto-tightening / half-sizing / auto-pausing strategies whose recent expectancy turns negative (re-enabled only after a fresh backtest passes).
- **Human overrides:** Turn learning **ON/OFF**, **Freeze weights**, or **Reset learning** to baseline.

### Backtest honesty report
See [BACKTEST.md](./BACKTEST.md) for full per-strategy and per-coin numbers, in-sample vs out-of-sample splits, and which strategies passed or failed the net-of-fees/slippage gate.
