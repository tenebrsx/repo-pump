import express from 'express';
import http from 'http';
import path from 'path';
import WebSocket, { WebSocketServer } from 'ws';
import type {
  CalloutExecutionStatus,
  CalloutOutcomeStatus,
  ExchangeSource,
  RiskSettings,
  StrategyId,
  Timeframe
} from '../shared/types';
import { ALL_STRATEGY_IDS, PAPER_ONLY } from '../shared/types';
import { PaperDatabase } from './db';
import { PaperTradingEngine } from './engine';
import { MarketFeedManager } from './feeds';
import { ManualTradingDesk } from './manual';

const PORT = Number(process.env.PORT ?? 3030);
const DATA_DIR = path.resolve(process.cwd(), 'data');
const CLIENT_DIR = path.resolve(process.cwd(), 'dist/client');

async function main(): Promise<void> {
  if (PAPER_ONLY !== true) {
    throw new Error('PAPER_ONLY guard tripped. Refusing to start.');
  }

  const db = new PaperDatabase(DATA_DIR);
  await db.init();

  const feeds = new MarketFeedManager();
  const engine = new PaperTradingEngine(db, feeds);
  await engine.init();

  // Separate MANUAL TRADING desk — own $10,000 paper wallet, NEVER touches bot wallet/trades
  const manual = new ManualTradingDesk(db, feeds, () => engine.getSnapshot().risk);
  manual.init();

  const app = express();
  app.use(express.json({ limit: '1mb' }));

  // CORS only for local dev Vite proxy
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      paperOnly: true,
      dbPath: db.getDbPath(),
      status: engine.getEngineStatus()
    });
  });

  app.get('/api/snapshot', (_req, res) => {
    res.json(engine.getSnapshot());
  });

  app.get('/api/token/inspect', async (req, res) => {
    try {
      const symbol = String(req.query.symbol ?? '').trim();
      if (!symbol) {
        res.status(400).json({ error: 'Enter a token symbol (e.g. PEPE, STRK, ONDO).' });
        return;
      }
      const result = await engine.inspectToken(symbol);
      if (!result) {
        const cleaned = symbol.toUpperCase().replace(/[^A-Z0-9]/g, '');
        const pair = cleaned.endsWith('USDT') && cleaned.length > 4 ? cleaned : `${cleaned}USDT`;
        res.status(404).json({ error: `No active USDT spot pair found for ${pair} on Binance or MEXC.` });
        return;
      }
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/candles', async (req, res) => {
    try {
      const symbol = String(req.query.symbol ?? 'BTCUSDT').toUpperCase();
      const tfRaw = String(req.query.timeframe ?? '1m');
      const timeframe: Timeframe =
        tfRaw === '5m' || tfRaw === '15m' || tfRaw === '1h' ? tfRaw : '1m';
      const sourceParam = req.query.source ? (String(req.query.source) as ExchangeSource) : undefined;
      const source = sourceParam === 'mexc' || sourceParam === 'binance'
        ? sourceParam
        : feeds.resolveSource(symbol);

      await feeds.setActiveChartSymbol(symbol, source);
      let candles = feeds.getCandles(symbol, timeframe, source);
      if (candles.length < 40) {
        candles = await feeds.fetchHistoricalKlines(symbol, source, timeframe, 220);
      }
      res.json({ symbol, source, timeframe, candles });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/engine/pause', (req, res) => {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : 'Paused manually by user.';
    engine.pause(reason);
    res.json(engine.getSnapshot());
  });

  app.post('/api/engine/resume', (_req, res) => {
    engine.resume();
    res.json(engine.getSnapshot());
  });

  app.post('/api/engine/kill', (_req, res) => {
    const closed = engine.triggerKillSwitch('Manual kill switch triggered by user.');
    res.json({ closedCount: closed.length, snapshot: engine.getSnapshot() });
  });

  app.post('/api/positions/:id/close', (req, res) => {
    const posId = req.params.id;
    const snap = engine.getSnapshot();
    const pos = snap.positions.find((p) => p.id === posId);
    if (!pos) {
      res.status(404).json({ error: 'Position not found' });
      return;
    }
    const px = feeds.getTicker(pos.symbol, pos.source)?.price ?? pos.currentPrice;
    const closed = engine.closePosition(posId, px, 'manual_close');
    res.json({ trade: closed, snapshot: engine.getSnapshot() });
  });

  app.post('/api/strategies/:id/toggle', (req, res) => {
    const id = req.params.id as StrategyId;
    if (!ALL_STRATEGY_IDS.includes(id)) {
      res.status(400).json({ error: 'Invalid strategy id' });
      return;
    }
    const enabled = Boolean(req.body?.enabled);
    const updated = engine.toggleStrategy(id, enabled);
    res.json({ strategy: updated, snapshot: engine.getSnapshot() });
  });

  app.post('/api/backtest/run', async (req, res) => {
    try {
      const days = Math.max(14, Math.min(90, Number(req.body?.days ?? 45)));
      const reports = await engine.runAllBacktests(days);
      res.json({ reports, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.put('/api/risk', (req, res) => {
    const patch = (req.body ?? {}) as Partial<RiskSettings>;
    const updated = engine.updateRiskSettings(patch);
    res.json({ risk: updated, snapshot: engine.getSnapshot() });
  });

  app.post('/api/wallet/reset', (req, res) => {
    const balance = req.body?.balance ? Number(req.body.balance) : undefined;
    const wallet = engine.resetPaperWallet(balance);
    res.json({ wallet, snapshot: engine.getSnapshot() });
  });

  app.post('/api/learning/enabled', (req, res) => {
    engine.setLearningEnabled(Boolean(req.body?.enabled));
    res.json(engine.getSnapshot());
  });

  app.post('/api/learning/frozen', (req, res) => {
    engine.setLearningFrozen(Boolean(req.body?.frozen));
    res.json(engine.getSnapshot());
  });

  app.post('/api/learning/reset', (_req, res) => {
    engine.resetLearning();
    res.json(engine.getSnapshot());
  });

  // ---- ISOLATED MANUAL TRADING API (separate $10,000 DEMO wallet) ----
  app.get('/api/manual/snapshot', (_req, res) => {
    res.json(manual.getSnapshot());
  });

  app.get('/api/manual/hint', (req, res) => {
    const symbol = String(req.query.symbol ?? 'BTCUSDT').toUpperCase();
    const source = req.query.source === 'binance' ? 'binance' : 'mexc';
    const hint = manual.buildHint(symbol, source, engine.getSnapshot().scanner);
    res.json(hint);
  });

  app.get('/api/manual/book', async (req, res) => {
    try {
      const symbol = String(req.query.symbol ?? 'BTCUSDT').toUpperCase();
      const source = req.query.source === 'binance' ? 'binance' : 'mexc';
      const [book, recent] = await Promise.all([
        feeds.fetchPublicOrderBook(symbol, source, 12),
        feeds.fetchPublicRecentTrades(symbol, source, 20)
      ]);
      res.json({ book, recentTrades: recent.trades, source: book.source });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/manual/order', async (req, res) => {
    try {
      const result = await manual.placeOrder(req.body ?? {});
      res.json({ ...result, snapshot: manual.getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/manual/orders/:id/cancel', (req, res) => {
    const ord = manual.cancelOrder(req.params.id);
    if (!ord) {
      res.status(404).json({ error: 'Open order not found' });
      return;
    }
    res.json({ order: ord, snapshot: manual.getSnapshot() });
  });

  app.post('/api/manual/positions/:id/close', (req, res) => {
    const trade = manual.closePosition(req.params.id, undefined, 'manual_close');
    if (!trade) {
      res.status(404).json({ error: 'Manual position not found' });
      return;
    }
    res.json({ trade, snapshot: manual.getSnapshot() });
  });

  app.post('/api/manual/positions/close-all', (_req, res) => {
    const closed = manual.closeAllPositions();
    res.json({ closedCount: closed.length, trades: closed, snapshot: manual.getSnapshot() });
  });

  app.post('/api/manual/wallet/reset', (req, res) => {
    const balance = req.body?.balance ? Number(req.body.balance) : 10_000;
    const wallet = manual.resetManualWallet(balance);
    res.json({ wallet, snapshot: manual.getSnapshot() });
  });

  // ---- STAGE G: READ-ONLY IMMUTABLE CALLOUT / INDICATION API (Android indicator surface) ----
  app.get('/api/callouts/accuracy', (req, res) => {
    const strategyRaw = typeof req.query.strategy === 'string' ? req.query.strategy : undefined;
    const strategy = strategyRaw && ALL_STRATEGY_IDS.includes(strategyRaw as StrategyId)
      ? (strategyRaw as StrategyId)
      : undefined;
    const tierRaw = typeof req.query.tier === 'string' ? req.query.tier : undefined;
    const tier = tierRaw === 'major' || tierRaw === 'mid' || tierRaw === 'low_cap' ? tierRaw : undefined;
    const regimeRaw = typeof req.query.regime === 'string' ? req.query.regime : undefined;
    const regime = regimeRaw === 'trending' || regimeRaw === 'ranging' ? regimeRaw : undefined;
    const cell = typeof req.query.cell === 'string' && req.query.cell.trim() ? req.query.cell.trim() : undefined;
    const execRaw = typeof req.query.executionStatus === 'string' ? req.query.executionStatus : undefined;
    const executionStatus = execRaw === 'fired' || execRaw === 'blocked' ? (execRaw as CalloutExecutionStatus) : undefined;
    res.json(engine.callouts.computeAccuracyReport({ strategy, tier, regime, cell, executionStatus }));
  });

  app.get('/api/callouts', (req, res) => {
    const strategyRaw = typeof req.query.strategy === 'string' ? req.query.strategy : undefined;
    const strategy = strategyRaw && ALL_STRATEGY_IDS.includes(strategyRaw as StrategyId)
      ? (strategyRaw as StrategyId)
      : undefined;
    const symbol = typeof req.query.symbol === 'string' && req.query.symbol.trim() ? req.query.symbol.trim() : undefined;
    const tierRaw = typeof req.query.tier === 'string' ? req.query.tier : undefined;
    const tier = tierRaw === 'major' || tierRaw === 'mid' || tierRaw === 'low_cap' ? tierRaw : undefined;
    const regimeRaw = typeof req.query.regime === 'string' ? req.query.regime : undefined;
    const regime = regimeRaw === 'trending' || regimeRaw === 'ranging' ? regimeRaw : undefined;
    const cell = typeof req.query.cell === 'string' && req.query.cell.trim() ? req.query.cell.trim() : undefined;
    const statusRaw = typeof req.query.status === 'string' ? req.query.status : undefined;
    const status =
      statusRaw === 'open' || statusRaw === 'target_hit' || statusRaw === 'stopped' || statusRaw === 'expired'
        ? (statusRaw as CalloutOutcomeStatus)
        : undefined;
    const execRaw = typeof req.query.executionStatus === 'string' ? req.query.executionStatus : undefined;
    const executionStatus = execRaw === 'fired' || execRaw === 'blocked' ? (execRaw as CalloutExecutionStatus) : undefined;
    const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
    const offset = req.query.offset !== undefined ? Number(req.query.offset) : undefined;

    res.json(
      engine.callouts.listCallouts({
        strategy,
        symbol,
        tier,
        regime,
        cell,
        status,
        executionStatus,
        limit: Number.isFinite(limit) ? limit : undefined,
        offset: Number.isFinite(offset) ? offset : undefined
      })
    );
  });

  app.get('/api/callouts/:id', (req, res) => {
    const found = engine.callouts.getCalloutById(req.params.id);
    if (!found) {
      res.status(404).json({ error: 'Callout not found' });
      return;
    }
    res.json({ paperOnly: true, ...found });
  });

  // ---- STAGE I: READ-ONLY LOG-ONLY EXECUTION QUALITY GUARD API ----
  app.get('/api/guard', (_req, res) => {
    res.json(engine.executionGuard.getApiStatus());
  });

  // ---- STAGE P: READ-ONLY MULTI-EXCHANGE LIQUIDITY DISPLAY API (DISPLAY-ONLY) ----
  app.get('/api/liquidity/venues', (req, res) => {
    const symbol = typeof req.query.symbol === 'string' && req.query.symbol.trim() ? req.query.symbol.trim() : undefined;
    res.json(engine.venueLiquidity.getApiPayload(symbol));
  });

  // ---- STAGE O: READ-ONLY FROZEN FORWARD VALIDATION API (24h maturity + matched benchmark) ----
  app.get('/api/validation/status', (_req, res) => {
    res.json(engine.getValidationStatus());
  });

  app.get('/api/validation/freeze', (_req, res) => {
    res.json({ paperOnly: true, ...engine.getFreezeIntegrity() });
  });

  app.get('/api/validation/callouts', (req, res) => {
    const statusRaw = typeof req.query.status === 'string' ? req.query.status : undefined;
    const status =
      statusRaw === 'pending' || statusRaw === 'matured' || statusRaw === 'missing_price'
        ? statusRaw
        : undefined;
    const strategyRaw = typeof req.query.strategy === 'string' ? req.query.strategy : undefined;
    const strategy =
      strategyRaw && ALL_STRATEGY_IDS.includes(strategyRaw as StrategyId)
        ? (strategyRaw as StrategyId)
        : undefined;
    const tierRaw = typeof req.query.tier === 'string' ? req.query.tier : undefined;
    const tier =
      tierRaw === 'major' || tierRaw === 'mid' || tierRaw === 'low_cap' ? tierRaw : undefined;
    const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
    const offset = req.query.offset !== undefined ? Number(req.query.offset) : undefined;
    res.json(
      engine.callouts.listValidationCallouts({
        status,
        strategy,
        tier,
        limit: Number.isFinite(limit) ? limit : undefined,
        offset: Number.isFinite(offset) ? offset : undefined
      })
    );
  });

  // Serve built React UI
  app.use(express.static(CLIENT_DIR));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/ws')) {
      next();
      return;
    }
    res.sendFile(path.join(CLIENT_DIR, 'index.html'));
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  const broadcast = (payload: unknown) => {
    const json = JSON.stringify(payload);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(json);
      }
    }
  };

  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'snapshot', data: engine.getSnapshot() }));
    ws.send(JSON.stringify({ type: 'manual_snapshot', data: manual.getSnapshot() }));
    ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as { type?: string; symbol?: string; source?: ExchangeSource };
        if (msg.type === 'subscribe_chart' && msg.symbol) {
          await feeds.setActiveChartSymbol(msg.symbol.toUpperCase(), msg.source);
        }
      } catch {
        // ignore
      }
    });
  });

  let manualSnapScheduled = false;
  manual.on('snapshot', () => {
    if (manualSnapScheduled) return;
    manualSnapScheduled = true;
    setTimeout(() => {
      manualSnapScheduled = false;
      broadcast({ type: 'manual_snapshot', data: manual.getSnapshot() });
    }, 120);
  });

  engine.on('tick', (tick) => {
    broadcast({ type: 'tick', data: tick });
  });

  engine.on('kline', (kt) => {
    broadcast({ type: 'kline', data: kt });
  });

  let snapScheduled = false;
  engine.on('snapshot', () => {
    if (snapScheduled) return;
    snapScheduled = true;
    setTimeout(() => {
      snapScheduled = false;
      broadcast({ type: 'snapshot', data: engine.getSnapshot() });
    }, 150);
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] Received ${signal}, saving state and shutting down cleanly...`);
    engine.stop();
    db.close();
    wss.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('uncaughtException', (err) => {
    console.error('[server] Uncaught exception:', err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[server] Unhandled rejection:', reason);
  });

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`[server] Krutons Desk (PAPER ONLY) listening on http://localhost:${PORT}`);
    console.log(`[server] Database persisted at ${db.getDbPath()}`);
  });
}

main().catch((err) => {
  console.error('[server] Fatal startup error:', err);
  process.exit(1);
});
