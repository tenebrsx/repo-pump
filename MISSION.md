# Paper Trading Bot — Profit Test Engine (PAPER ONLY)

## Mission
Build a local paper-trading test engine whose philosophy is profit: find, test, and paper-trade crypto (especially low-cap / "shitcoin" USDT pairs) with real live market data, real maths, and strict risk controls — and prove it with numbers before it trades a single simulated dollar.

**This is a TEST. PAPER TRADING ONLY. No real money, no real broker, no real exchange account, no API keys, no real orders — ever.**
The engine must be hard-coded to refuse real trading. If any code path could place a real order, remove it. There is no `.env` with exchange secrets. Simulated wallet only.

## What to build (v1)
A local app with two parts:
1. **Engine** — a background process that runs 24/7 while this Mac is on. It must keep running even if the UI/browser is closed, auto-restart on crash, and persist all state (wallet, positions, trades, strategy stats) to local disk (SQLite or JSON files in this project). A start script (`./start.sh`) starts engine + UI together.
2. **UI** — a web app interface (local, e.g. http://localhost:3000) with:
   - Live charts — real tick-by-tick data, NOT a static chart refreshing every 5 minutes. Use a live WebSocket feed and update candles/ticks as they arrive.
   - Live wallet — simulated balance, equity, available cash, unrealised + realised P&L.
   - Live positions — open paper positions with entry, size, current price, P&L.
   - Trade history — every paper trade with time, pair, side, size, entry, exit, fee, slippage, P&L, strategy, and Krutons Level.
   - Strategy dashboard — per-strategy win rate, expectancy, profit factor, max drawdown, Sharpe-ish stats, all computed from actual paper trades + backtests.
   - Controls — PAUSE / RESUME engine, KILL SWITCH (close all paper positions, stop trading), per-strategy on/off, risk settings.

## Live data — this is non-negotiable
- Use **public, no-key** market data feeds only. Research and pick the most reliable free public WebSocket for the job, e.g. Binance public streams (`wss://stream.binance.com:9443`) for USDT spot/perp tickers and klines, and MEXC public WebSocket as a second source for low-cap listings Binance does not have. No API key, no login, no paid feed.
- Subscribe to live trades / mini-tickers for a watchlist of coins, plus live 1m/5m/15m klines. The UI chart must move on every tick.
- Fetch **historical data** via public REST klines (no key) for backtesting: at least 30-90 days of 15m/1h candles per coin, more where available.
- Show feed health in the UI: connected / reconnecting, last tick time, latency, symbols live. Auto-reconnect with backoff. If a feed dies, show it clearly and pause new entries until data is fresh — never trade on stale data.
- Universe: start with BTC/ETH/SOL majors for calibration, plus a rotating shitcoin watchlist (top USDT pairs by 24h volume + volatility + new listings). The scanner must rank coins by opportunity, not a fixed list.

## How it tries to make a profit — maths, not vibes
Build a modular strategy engine. v1 must include at least these, each backtested before it is allowed to paper-trade:
1. **Mean reversion** — z-score of price vs rolling mean (e.g. 20-period, 1h), Bollinger Bands, RSI. Enter on extreme stretched moves, exit on reversion to mean / take-profit / stop-loss.
2. **Momentum breakout** — volume spike + price breaking a recent range / VWAP, with trend filter (only long when above 50/200 EMA, etc.).
3. **Volatility / volume scanner** — rank coins by 24h change, volume surge vs 20-day average, and funding / open-interest moves where the public feed provides them.
- For every signal compute a **Krutons Level** (see below) — no trade without one.
- Backtest every strategy on the fetched historical data FIRST, with realistic fees (e.g. 0.1% per side, configurable) and slippage. Report: total return, win rate, expectancy per trade, profit factor, max drawdown, number of trades. **Only enable a strategy for live paper trading if its backtest shows positive expectancy net of fees/slippage.** If none do, say so honestly in the UI and in your report — do not fake a profitable strategy.
- Risk controls (hard limits, configurable in UI): max 2% of equity risked per trade, max 5 concurrent positions, max 25% of equity in one coin, max daily paper loss 5% of equity (then engine pauses for the day), max drawdown kill-switch at 15% from peak equity.
- Position sizing from volatility (ATR-based), not fixed size. Every trade must record its reasoning: indicators, z-score, Krutons Level, stop, target.

## Krutons Level
Add a **Krutons Level** to every signal and trade. It is a 0-100 conviction score combining: mean-reversion stretch (z-score), momentum/trend alignment, volume surge vs average, volatility regime, and liquidity (24h volume / spread). Display it prominently in the UI on signals, positions, and trade history, with tiers: 0-39 Low, 40-69 Medium, 70-89 High, 90+ Extreme. Default rule: only auto-enter on Krutons Level 70+. Make the threshold configurable. Log the Krutons Level breakdown (each component score) for every trade so we can see what actually worked.

## Learning from mistakes
The bot must LEARN from its own trades, not just repeat the same strategy forever. Add a learning loop:
1. **Trade journal, automatic** — every closed paper trade records: pair, strategy, entry/exit, Krutons Level + its component scores, indicators at entry (z-score, RSI, volume surge, trend, volatility), market regime, size, stop/target, fees/slippage, P&L, holding time, and what actually happened after exit (did price keep going? did it reverse?). Store this in the local DB, never in memory only.
2. **Post-trade review** — after every trade, classify it: win/loss, and WHY (e.g. stopped out then reversed, exit too early, entry too late, Krutons Level overconfident on low volume, mean reversion failed in a strong trend, breakout was a fakeout). Tag losing patterns automatically from the recorded features.
3. **Adaptive Krutons Level** — the Krutons weights must NOT be fixed. Recompute them from recent trade history (e.g. last 100 trades, or last 14 days, whichever is larger): components that predicted wins get more weight, components that predicted losses get less. Show the current weights in the UI and log every weight change with the reason. Guardrails: weights move slowly (max +/-10% per update), never go below 0 or above a cap, and updates only run after at least 20 closed trades so one lucky/unlucky streak cannot flip the system.
4. **Adaptive thresholds and sizing** — if a strategy's recent expectancy turns negative, automatically: raise its Krutons entry threshold, cut its position size in half, and if it stays negative for 20+ trades, auto-pause that strategy and flag it in the UI. If a strategy is winning, do NOT keep raising size without limit — cap size at the existing risk limits. Re-enable a paused strategy only after a fresh backtest on recent data shows positive expectancy again.
5. **Regime detection** — track which market regime each strategy wins/loses in (trending up, trending down, ranging, high volatility, low volume). The engine must avoid a strategy in regimes where its own history says it loses, and say so in the UI.
6. **Learning dashboard** — in the UI, add a Lessons page: top losing patterns, best/worst strategies, Krutons Level accuracy (win rate by Krutons band), weight history over time, and a plain-language list of what the bot changed about itself and why, with dates.
7. **No overfitting** — always split data: learn on one window, validate on a later out-of-sample window before applying a change. Report in-sample vs out-of-sample expectancy in BACKTEST.md / the UI. If a learned change does not improve out-of-sample results, discard it and log that.
8. **Human override** — the user can reset learning, freeze weights, or turn learning off from the UI. Learning never touches real money (there is none — paper only) and never changes the hard risk limits.

## Simulated wallet
- Starting virtual balance: **$10,000**, configurable in settings. No real funds.
- Fees + slippage applied to every paper fill, shown per trade.
- Persist everything locally so a restart does not lose the wallet, positions, or history.

## Verification / what to report back
- `npm run build` (or equivalent) passes, no TypeScript errors.
- A backtest report file (e.g. `BACKTEST.md`) with the numbers above per strategy, per coin, and which strategies you enabled for paper trading and why.
- A short runbook in `README.md`: how to start (`./start.sh`), how to open the UI, how to pause / kill-switch, where data is stored, how to change the watchlist and risk limits.
- Then start the engine + UI and confirm: live ticks arriving, chart moving, wallet showing $10,000 virtual, scanner ranking coins, and at least one strategy either paper-trading or honestly reporting why it is paused.
- Do NOT deploy anything, do NOT spend money, do NOT create any exchange account, do NOT ask for any API key or password.

## Tech (your choice, justify it briefly)
Prefer a simple, reliable local stack, e.g. TypeScript + Node for the engine, and a Vite/Next.js UI with Lightweight Charts. Use public Binance/MEXC WebSocket + REST only. Keep dependencies minimal and the code in this folder.
