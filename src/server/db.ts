import fs from 'fs';
import path from 'path';
import initSqlJs, { type Database } from 'sql.js';
import type {
  ClosedTrade,
  LearningChangeLog,
  Position,
  RiskSettings,
  SignalEvent,
  StrategyBacktestReport,
  StrategyId,
  WalletState,
  WeightChangeEntry
} from '../shared/types';
import type {
  ManualClosedTrade,
  ManualOrder,
  ManualPosition,
  ManualWalletState
} from '../shared/manual-types';
import { DEFAULT_KRUTONS_WEIGHTS, DEFAULT_RISK_SETTINGS } from '../shared/types';

export interface PersistedStrategyMeta {
  id: StrategyId;
  userEnabled: boolean;
  backtestPassed: boolean;
  backtestExpectancyPct: number;
  backtestOosExpectancyPct: number;
  autoPaused: boolean;
  autoPauseReason: string | null;
  krutonsThreshold: number;
  sizeMultiplier: number;
  avoidedRegimes: string[];
  lastBacktestAt: number | null;
}

export interface PersistedLearningMeta {
  enabled: boolean;
  frozen: boolean;
  lastUpdateAt: number | null;
  baselineWeights: Record<string, number>;
  currentWeights: Record<string, number>;
  closedTradesEvaluated: number;
}

export class PaperDatabase {
  private db: Database | null = null;
  private filePath: string;
  private saveTimer: NodeJS.Timeout | null = null;
  private dirty = false;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.filePath = path.join(dataDir, 'paper_trader.sqlite');
  }

  async init(): Promise<void> {
    const SQL = await initSqlJs({
      locateFile: (file) => path.join(process.cwd(), 'node_modules', 'sql.js', 'dist', file)
    });
    if (fs.existsSync(this.filePath)) {
      const buf = fs.readFileSync(this.filePath);
      this.db = new SQL.Database(buf);
    } else {
      this.db = new SQL.Database();
    }
    this.createTables();
    this.persistNow();
  }

  private get conn(): Database {
    if (!this.db) throw new Error('Database not initialized');
    return this.db;
  }

  private createTables(): void {
    this.conn.run(`
      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS positions (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        strategy TEXT NOT NULL,
        entry_time INTEGER NOT NULL,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS trades (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        strategy TEXT NOT NULL,
        entry_time INTEGER NOT NULL,
        exit_time INTEGER NOT NULL,
        net_pnl REAL NOT NULL,
        outcome TEXT NOT NULL,
        regime TEXT NOT NULL,
        krutons_total REAL NOT NULL,
        post_exit_verdict TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_trades_exit ON trades(exit_time DESC);
      CREATE INDEX IF NOT EXISTS idx_trades_strategy ON trades(strategy, exit_time DESC);

      CREATE TABLE IF NOT EXISTS signals (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        strategy TEXT NOT NULL,
        accepted INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_signals_ts ON signals(timestamp DESC);

      CREATE TABLE IF NOT EXISTS equity_curve (
        time INTEGER PRIMARY KEY,
        equity REAL NOT NULL
      );

      CREATE TABLE IF NOT EXISTS backtests (
        strategy TEXT PRIMARY KEY,
        run_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS weight_history (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        applied INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_weight_hist_ts ON weight_history(timestamp DESC);

      CREATE TABLE IF NOT EXISTS learning_changelog (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        category TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_changelog_ts ON learning_changelog(timestamp DESC);

      -- COMPLETELY SEPARATE MANUAL TRADING TABLES (never mixed with bot wallet/trades)
      CREATE TABLE IF NOT EXISTS manual_positions (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        opened_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS manual_orders (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS manual_trades (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        closed_at INTEGER NOT NULL,
        net_pnl REAL NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_manual_trades_closed ON manual_trades(closed_at DESC);
    `);
  }

  private scheduleSave(): void {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      if (this.dirty) this.persistNow();
    }, 300);
  }

  persistNow(): void {
    if (!this.db) return;
    try {
      const data = this.db.export();
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, Buffer.from(data));
      fs.renameSync(tmp, this.filePath);
      this.dirty = false;
    } catch (err) {
      console.error('[db] Failed to persist SQLite file:', err);
    }
  }

  close(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.persistNow();
    this.db?.close();
    this.db = null;
  }

  // Generic KV
  getJson<T>(key: string): T | null {
    const stmt = this.conn.prepare('SELECT value FROM kv WHERE key = ?');
    stmt.bind([key]);
    let out: T | null = null;
    if (stmt.step()) {
      const row = stmt.getAsObject();
      if (typeof row.value === 'string') {
        out = JSON.parse(row.value) as T;
      }
    }
    stmt.free();
    return out;
  }

  setJson<T>(key: string, value: T): void {
    this.conn.run(
      'INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, ?, ?)',
      [key, JSON.stringify(value), Date.now()]
    );
    this.scheduleSave();
  }

  getRiskSettings(): RiskSettings {
    const saved = this.getJson<Partial<RiskSettings>>('risk_settings');
    return { ...DEFAULT_RISK_SETTINGS, ...(saved ?? {}) };
  }

  saveRiskSettings(risk: RiskSettings): void {
    this.setJson('risk_settings', risk);
  }

  getWallet(): WalletState | null {
    return this.getJson<WalletState>('wallet');
  }

  saveWallet(wallet: WalletState): void {
    this.setJson('wallet', wallet);
  }

  getEngineFlags(): { paused: boolean; pauseReason: string | null; killSwitchTriggered: boolean } {
    return (
      this.getJson('engine_flags') ?? {
        paused: false,
        pauseReason: null,
        killSwitchTriggered: false
      }
    );
  }

  saveEngineFlags(flags: { paused: boolean; pauseReason: string | null; killSwitchTriggered: boolean }): void {
    this.setJson('engine_flags', flags);
  }

  getStrategyStates(): Record<string, PersistedStrategyMeta> {
    return this.getJson<Record<string, PersistedStrategyMeta>>('strategy_states') ?? {};
  }

  saveStrategyStates(states: Record<string, PersistedStrategyMeta>): void {
    this.setJson('strategy_states', states);
  }

  getLearningMeta(): PersistedLearningMeta {
    const saved = this.getJson<PersistedLearningMeta>('learning_meta');
    if (saved) return saved;
    return {
      enabled: true,
      frozen: false,
      lastUpdateAt: null,
      baselineWeights: { ...DEFAULT_KRUTONS_WEIGHTS },
      currentWeights: { ...DEFAULT_KRUTONS_WEIGHTS },
      closedTradesEvaluated: 0
    };
  }

  saveLearningMeta(meta: PersistedLearningMeta): void {
    this.setJson('learning_meta', meta);
  }

  // Positions
  loadPositions(): Position[] {
    const stmt = this.conn.prepare('SELECT data FROM positions ORDER BY entry_time ASC');
    const out: Position[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      if (typeof row.data === 'string') out.push(JSON.parse(row.data) as Position);
    }
    stmt.free();
    return out;
  }

  upsertPosition(pos: Position): void {
    this.conn.run(
      'INSERT OR REPLACE INTO positions (id, symbol, strategy, entry_time, data) VALUES (?, ?, ?, ?, ?)',
      [pos.id, pos.symbol, pos.strategy, pos.entryTime, JSON.stringify(pos)]
    );
    this.scheduleSave();
  }

  deletePosition(id: string): void {
    this.conn.run('DELETE FROM positions WHERE id = ?', [id]);
    this.scheduleSave();
  }

  clearPositions(): void {
    this.conn.run('DELETE FROM positions');
    this.scheduleSave();
  }

  // Trades (complete automatic trade journal)
  saveTrade(trade: ClosedTrade): void {
    this.conn.run(
      `INSERT OR REPLACE INTO trades
       (id, symbol, strategy, entry_time, exit_time, net_pnl, outcome, regime, krutons_total, post_exit_verdict, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        trade.id,
        trade.symbol,
        trade.strategy,
        trade.entryTime,
        trade.exitTime,
        trade.netPnl,
        trade.outcome,
        trade.regime,
        trade.krutons.total,
        trade.postExit.verdict,
        JSON.stringify(trade)
      ]
    );
    this.scheduleSave();
  }

  loadTrades(limit = 500): ClosedTrade[] {
    const stmt = this.conn.prepare('SELECT data FROM trades ORDER BY exit_time DESC LIMIT ?');
    stmt.bind([limit]);
    const out: ClosedTrade[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      if (typeof row.data === 'string') out.push(JSON.parse(row.data) as ClosedTrade);
    }
    stmt.free();
    return out;
  }

  loadAllTradesAsc(): ClosedTrade[] {
    const stmt = this.conn.prepare('SELECT data FROM trades ORDER BY exit_time ASC');
    const out: ClosedTrade[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      if (typeof row.data === 'string') out.push(JSON.parse(row.data) as ClosedTrade);
    }
    stmt.free();
    return out;
  }

  loadPendingPostExitTrades(): ClosedTrade[] {
    const stmt = this.conn.prepare(
      "SELECT data FROM trades WHERE post_exit_verdict = 'pending' ORDER BY exit_time ASC LIMIT 200"
    );
    const out: ClosedTrade[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      if (typeof row.data === 'string') out.push(JSON.parse(row.data) as ClosedTrade);
    }
    stmt.free();
    return out;
  }

  // Signals
  saveSignal(sig: SignalEvent): void {
    this.conn.run(
      'INSERT OR REPLACE INTO signals (id, timestamp, symbol, strategy, accepted, data) VALUES (?, ?, ?, ?, ?, ?)',
      [sig.id, sig.timestamp, sig.symbol, sig.strategy, sig.accepted ? 1 : 0, JSON.stringify(sig)]
    );
    // Keep last 400 signals
    this.conn.run(
      'DELETE FROM signals WHERE id NOT IN (SELECT id FROM signals ORDER BY timestamp DESC LIMIT 400)'
    );
    this.scheduleSave();
  }

  loadSignals(limit = 100): SignalEvent[] {
    const stmt = this.conn.prepare('SELECT data FROM signals ORDER BY timestamp DESC LIMIT ?');
    stmt.bind([limit]);
    const out: SignalEvent[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      if (typeof row.data === 'string') out.push(JSON.parse(row.data) as SignalEvent);
    }
    stmt.free();
    return out;
  }

  // Equity curve
  recordEquityPoint(timeSec: number, equity: number): void {
    this.conn.run('INSERT OR REPLACE INTO equity_curve (time, equity) VALUES (?, ?)', [
      Math.floor(timeSec),
      equity
    ]);
    // Keep up to 4000 points
    this.conn.run(
      'DELETE FROM equity_curve WHERE time NOT IN (SELECT time FROM equity_curve ORDER BY time DESC LIMIT 4000)'
    );
    this.scheduleSave();
  }

  loadEquityCurve(limit = 1000): Array<{ time: number; equity: number }> {
    const stmt = this.conn.prepare(
      'SELECT time, equity FROM (SELECT time, equity FROM equity_curve ORDER BY time DESC LIMIT ?) ORDER BY time ASC'
    );
    stmt.bind([limit]);
    const out: Array<{ time: number; equity: number }> = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      out.push({ time: Number(row.time), equity: Number(row.equity) });
    }
    stmt.free();
    return out;
  }

  clearEquityCurve(): void {
    this.conn.run('DELETE FROM equity_curve');
    this.scheduleSave();
  }

  // Backtests
  saveBacktest(report: StrategyBacktestReport): void {
    this.conn.run(
      'INSERT OR REPLACE INTO backtests (strategy, run_at, data) VALUES (?, ?, ?)',
      [report.strategy, report.runAt, JSON.stringify(report)]
    );
    this.scheduleSave();
  }

  loadBacktests(): StrategyBacktestReport[] {
    const stmt = this.conn.prepare('SELECT data FROM backtests ORDER BY strategy ASC');
    const out: StrategyBacktestReport[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      if (typeof row.data === 'string') out.push(JSON.parse(row.data) as StrategyBacktestReport);
    }
    stmt.free();
    return out;
  }

  // Weight history
  saveWeightHistory(entry: WeightChangeEntry): void {
    this.conn.run(
      'INSERT OR REPLACE INTO weight_history (id, timestamp, applied, data) VALUES (?, ?, ?, ?)',
      [entry.id, entry.timestamp, entry.applied ? 1 : 0, JSON.stringify(entry)]
    );
    this.scheduleSave();
  }

  loadWeightHistory(limit = 100): WeightChangeEntry[] {
    const stmt = this.conn.prepare(
      'SELECT data FROM weight_history ORDER BY timestamp DESC LIMIT ?'
    );
    stmt.bind([limit]);
    const out: WeightChangeEntry[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      if (typeof row.data === 'string') out.push(JSON.parse(row.data) as WeightChangeEntry);
    }
    stmt.free();
    return out;
  }

  // Changelog
  saveChangelog(entry: LearningChangeLog): void {
    this.conn.run(
      'INSERT OR REPLACE INTO learning_changelog (id, timestamp, category, data) VALUES (?, ?, ?, ?)',
      [entry.id, entry.timestamp, entry.category, JSON.stringify(entry)]
    );
    this.scheduleSave();
  }

  loadChangelog(limit = 150): LearningChangeLog[] {
    const stmt = this.conn.prepare(
      'SELECT data FROM learning_changelog ORDER BY timestamp DESC LIMIT ?'
    );
    stmt.bind([limit]);
    const out: LearningChangeLog[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      if (typeof row.data === 'string') out.push(JSON.parse(row.data) as LearningChangeLog);
    }
    stmt.free();
    return out;
  }

  resetLearningTables(): void {
    this.conn.run('DELETE FROM weight_history');
    this.conn.run('DELETE FROM learning_changelog');
    this.scheduleSave();
  }

  getDbPath(): string {
    return this.filePath;
  }

  // ---- ISOLATED MANUAL TRADING PERSISTENCE ----
  getManualWallet(): ManualWalletState | null {
    return this.getJson<ManualWalletState>('manual_wallet');
  }

  saveManualWallet(wallet: ManualWalletState): void {
    this.setJson('manual_wallet', wallet);
  }

  loadManualPositions(): ManualPosition[] {
    const stmt = this.conn.prepare('SELECT data FROM manual_positions ORDER BY opened_at ASC');
    const out: ManualPosition[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      if (typeof row.data === 'string') out.push(JSON.parse(row.data) as ManualPosition);
    }
    stmt.free();
    return out;
  }

  upsertManualPosition(pos: ManualPosition): void {
    this.conn.run(
      'INSERT OR REPLACE INTO manual_positions (id, symbol, opened_at, data) VALUES (?, ?, ?, ?)',
      [pos.id, pos.symbol, pos.openedAt, JSON.stringify(pos)]
    );
    this.scheduleSave();
  }

  deleteManualPosition(id: string): void {
    this.conn.run('DELETE FROM manual_positions WHERE id = ?', [id]);
    this.scheduleSave();
  }

  clearManualPositions(): void {
    this.conn.run('DELETE FROM manual_positions');
    this.scheduleSave();
  }

  loadManualOrders(limit = 200): ManualOrder[] {
    const stmt = this.conn.prepare('SELECT data FROM manual_orders ORDER BY created_at DESC LIMIT ?');
    stmt.bind([limit]);
    const out: ManualOrder[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      if (typeof row.data === 'string') out.push(JSON.parse(row.data) as ManualOrder);
    }
    stmt.free();
    return out;
  }

  upsertManualOrder(order: ManualOrder): void {
    this.conn.run(
      'INSERT OR REPLACE INTO manual_orders (id, symbol, status, created_at, data) VALUES (?, ?, ?, ?, ?)',
      [order.id, order.symbol, order.status, order.createdAt, JSON.stringify(order)]
    );
    this.scheduleSave();
  }

  clearManualOpenOrders(): void {
    this.conn.run("DELETE FROM manual_orders WHERE status = 'open'");
    this.scheduleSave();
  }

  saveManualTrade(trade: ManualClosedTrade): void {
    this.conn.run(
      'INSERT OR REPLACE INTO manual_trades (id, symbol, closed_at, net_pnl, data) VALUES (?, ?, ?, ?, ?)',
      [trade.id, trade.symbol, trade.closedAt, trade.netPnl, JSON.stringify(trade)]
    );
    this.scheduleSave();
  }

  loadManualTrades(limit = 300): ManualClosedTrade[] {
    const stmt = this.conn.prepare('SELECT data FROM manual_trades ORDER BY closed_at DESC LIMIT ?');
    stmt.bind([limit]);
    const out: ManualClosedTrade[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      if (typeof row.data === 'string') out.push(JSON.parse(row.data) as ManualClosedTrade);
    }
    stmt.free();
    return out;
  }
}
