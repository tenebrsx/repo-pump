import fs from 'fs';
import path from 'path';
import initSqlJs, { type Database } from 'sql.js';
import type {
  Callout24hOutcome,
  CalloutMatchedBenchmark,
  CalloutOutcome,
  CalloutRecord,
  ClosedTrade,
  LearningChangeLog,
  Position,
  RiskSettings,
  ShadowPosition,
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

      -- SEPARATE SHADOW LEARNING LEDGER (paused strategies at min size — never touches main wallet/stats)
      CREATE TABLE IF NOT EXISTS shadow_positions (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        strategy TEXT NOT NULL,
        entry_time INTEGER NOT NULL,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS shadow_trades (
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
      CREATE INDEX IF NOT EXISTS idx_shadow_trades_exit ON shadow_trades(exit_time DESC);
      CREATE INDEX IF NOT EXISTS idx_shadow_trades_strategy ON shadow_trades(strategy, exit_time DESC);

      -- STAGE G: IMMUTABLE CALLOUT / INDICATION TABLES (strictly append-only, enforced by SQLite triggers)
      CREATE TABLE IF NOT EXISTS callouts (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        source TEXT NOT NULL,
        tier TEXT NOT NULL,
        regime TEXT NOT NULL,
        cell TEXT NOT NULL,
        strategy TEXT NOT NULL,
        direction TEXT NOT NULL,
        execution_status TEXT NOT NULL,
        krutons_total REAL NOT NULL,
        expires_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_callouts_ts ON callouts(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_callouts_strat_cell ON callouts(strategy, cell, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_callouts_sym ON callouts(symbol, timestamp DESC);

      CREATE TRIGGER IF NOT EXISTS trg_callouts_no_update
      BEFORE UPDATE ON callouts
      BEGIN
        SELECT RAISE(ABORT, 'callouts table is immutable');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_callouts_no_delete
      BEFORE DELETE ON callouts
      BEGIN
        SELECT RAISE(ABORT, 'callouts table is immutable');
      END;

      CREATE TABLE IF NOT EXISTS callout_outcomes (
        callout_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        resolved_at INTEGER NOT NULL,
        gross_return_pct REAL NOT NULL,
        net_return_pct REAL NOT NULL,
        data TEXT NOT NULL,
        FOREIGN KEY (callout_id) REFERENCES callouts(id)
      );
      CREATE INDEX IF NOT EXISTS idx_callout_outcomes_resolved ON callout_outcomes(resolved_at DESC);

      CREATE TRIGGER IF NOT EXISTS trg_callout_outcomes_no_update
      BEFORE UPDATE ON callout_outcomes
      BEGIN
        SELECT RAISE(ABORT, 'callout_outcomes table is immutable');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_callout_outcomes_no_delete
      BEFORE DELETE ON callout_outcomes
      BEGIN
        SELECT RAISE(ABORT, 'callout_outcomes table is immutable');
      END;

      -- Mutable running MFE/MAE cache for open callouts only (never touches immutable callouts/outcomes)
      CREATE TABLE IF NOT EXISTS callout_extremes (
        callout_id TEXT PRIMARY KEY,
        mfe_pct REAL NOT NULL,
        mae_pct REAL NOT NULL,
        updated_at INTEGER NOT NULL
      );

      -- STAGE O: IMMUTABLE PUBLICATION-TIME MATCHED BENCHMARK SETS & EXACT +24H OUTCOMES
      CREATE TABLE IF NOT EXISTS callout_matched_benchmarks (
        callout_id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        match_quality TEXT NOT NULL,
        peer_count INTEGER NOT NULL,
        data TEXT NOT NULL,
        FOREIGN KEY (callout_id) REFERENCES callouts(id)
      );
      CREATE INDEX IF NOT EXISTS idx_co_bench_created ON callout_matched_benchmarks(created_at DESC);

      CREATE TRIGGER IF NOT EXISTS trg_co_bench_no_update
      BEFORE UPDATE ON callout_matched_benchmarks
      BEGIN
        SELECT RAISE(ABORT, 'callout_matched_benchmarks table is immutable');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_co_bench_no_delete
      BEFORE DELETE ON callout_matched_benchmarks
      BEGIN
        SELECT RAISE(ABORT, 'callout_matched_benchmarks table is immutable');
      END;

      CREATE TABLE IF NOT EXISTS callout_24h_outcomes (
        callout_id TEXT PRIMARY KEY,
        matures_at INTEGER NOT NULL,
        resolved_at INTEGER NOT NULL,
        price_missing INTEGER NOT NULL,
        callout_net_return_pct REAL,
        excess_return_pct REAL,
        data TEXT NOT NULL,
        FOREIGN KEY (callout_id) REFERENCES callouts(id)
      );
      CREATE INDEX IF NOT EXISTS idx_co_24h_resolved ON callout_24h_outcomes(resolved_at DESC);

      CREATE TRIGGER IF NOT EXISTS trg_co_24h_no_update
      BEFORE UPDATE ON callout_24h_outcomes
      BEGIN
        SELECT RAISE(ABORT, 'callout_24h_outcomes table is immutable');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_co_24h_no_delete
      BEFORE DELETE ON callout_24h_outcomes
      BEGIN
        SELECT RAISE(ABORT, 'callout_24h_outcomes table is immutable');
      END;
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
    // Unique per-call temp path prevents ENOENT races if two processes or overlapping shutdown signals persist simultaneously.
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      const data = this.db.export();
      fs.writeFileSync(tmp, Buffer.from(data));
      fs.renameSync(tmp, this.filePath);
      this.dirty = false;
    } catch (err) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // ignore cleanup errors
      }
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

  // ---- Separate Shadow Learning Ledger (never mixed into main positions/trades/wallet) ----
  loadShadowPositions(): ShadowPosition[] {
    const stmt = this.conn.prepare('SELECT data FROM shadow_positions ORDER BY entry_time ASC');
    const out: ShadowPosition[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      if (typeof row.data === 'string') out.push({ ...(JSON.parse(row.data) as ShadowPosition), isShadow: true });
    }
    stmt.free();
    return out;
  }

  upsertShadowPosition(pos: ShadowPosition): void {
    this.conn.run(
      'INSERT OR REPLACE INTO shadow_positions (id, symbol, strategy, entry_time, data) VALUES (?, ?, ?, ?, ?)',
      [pos.id, pos.symbol, pos.strategy, pos.entryTime, JSON.stringify({ ...pos, isShadow: true })]
    );
    this.scheduleSave();
  }

  deleteShadowPosition(id: string): void {
    this.conn.run('DELETE FROM shadow_positions WHERE id = ?', [id]);
    this.scheduleSave();
  }

  saveShadowTrade(trade: ClosedTrade): void {
    const flagged: ClosedTrade = { ...trade, isShadow: true };
    this.conn.run(
      `INSERT OR REPLACE INTO shadow_trades
       (id, symbol, strategy, entry_time, exit_time, net_pnl, outcome, regime, krutons_total, post_exit_verdict, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        flagged.id,
        flagged.symbol,
        flagged.strategy,
        flagged.entryTime,
        flagged.exitTime,
        flagged.netPnl,
        flagged.outcome,
        flagged.regime,
        flagged.krutons.total,
        flagged.postExit.verdict,
        JSON.stringify(flagged)
      ]
    );
    this.scheduleSave();
  }

  loadShadowTrades(limit = 200): ClosedTrade[] {
    const stmt = this.conn.prepare('SELECT data FROM shadow_trades ORDER BY exit_time DESC LIMIT ?');
    stmt.bind([limit]);
    const out: ClosedTrade[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      if (typeof row.data === 'string') out.push({ ...(JSON.parse(row.data) as ClosedTrade), isShadow: true });
    }
    stmt.free();
    return out;
  }

  loadAllShadowTradesAsc(): ClosedTrade[] {
    const stmt = this.conn.prepare('SELECT data FROM shadow_trades ORDER BY exit_time ASC');
    const out: ClosedTrade[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      if (typeof row.data === 'string') out.push({ ...(JSON.parse(row.data) as ClosedTrade), isShadow: true });
    }
    stmt.free();
    return out;
  }

  loadPendingPostExitShadowTrades(): ClosedTrade[] {
    const stmt = this.conn.prepare(
      "SELECT data FROM shadow_trades WHERE post_exit_verdict = 'pending' ORDER BY exit_time ASC LIMIT 200"
    );
    const out: ClosedTrade[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      if (typeof row.data === 'string') out.push({ ...(JSON.parse(row.data) as ClosedTrade), isShadow: true });
    }
    stmt.free();
    return out;
  }

  /**
   * Combined journal stream for LearningEngine (regime-blocking & Krutons weight updates).
   * Main trades and shadow trades stay in separate tables; shadow entries carry isShadow: true.
   */
  loadAllJournalForLearningAsc(): ClosedTrade[] {
    const live = this.loadAllTradesAsc();
    const shadow = this.loadAllShadowTradesAsc();
    return [...live, ...shadow].sort((a, b) => a.exitTime - b.exitTime);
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

  // ---- STAGE G: IMMUTABLE CALLOUT / INDICATION PERSISTENCE ----
  private getLastChanges(): number {
    const stmt = this.conn.prepare('SELECT changes() AS c');
    let changes = 0;
    if (stmt.step()) {
      const row = stmt.getAsObject();
      changes = Number(row.c ?? 0);
    }
    stmt.free();
    return changes;
  }

  insertCalloutImmutable(record: CalloutRecord): boolean {
    this.conn.run(
      `INSERT OR IGNORE INTO callouts
        (id, timestamp, symbol, source, tier, regime, cell, strategy, direction, execution_status, krutons_total, expires_at, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.id,
        record.timestamp,
        record.symbol,
        record.source,
        record.tier,
        record.regime,
        record.cell,
        record.strategy,
        record.direction,
        record.executionStatus,
        record.krutonsTotal,
        record.expiresAt,
        JSON.stringify(record)
      ]
    );
    const changes = this.getLastChanges();
    if (changes > 0) this.scheduleSave();
    return changes > 0;
  }

  insertCalloutOutcomeImmutable(outcome: CalloutOutcome): boolean {
    this.conn.run(
      `INSERT OR IGNORE INTO callout_outcomes
        (callout_id, status, resolved_at, gross_return_pct, net_return_pct, data)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        outcome.calloutId,
        outcome.status,
        outcome.resolvedAt,
        outcome.grossReturnPct,
        outcome.netReturnPct,
        JSON.stringify(outcome)
      ]
    );
    const changes = this.getLastChanges();
    if (changes > 0) {
      this.conn.run('DELETE FROM callout_extremes WHERE callout_id = ?', [outcome.calloutId]);
      this.scheduleSave();
    }
    return changes > 0;
  }

  upsertCalloutExtremes(calloutId: string, mfePct: number, maePct: number, updatedAt: number): void {
    this.conn.run(
      'INSERT OR REPLACE INTO callout_extremes (callout_id, mfe_pct, mae_pct, updated_at) VALUES (?, ?, ?, ?)',
      [calloutId, mfePct, maePct, updatedAt]
    );
    this.scheduleSave();
  }

  loadCalloutExtremes(): Map<string, { mfePct: number; maePct: number }> {
    const stmt = this.conn.prepare('SELECT callout_id, mfe_pct, mae_pct FROM callout_extremes');
    const out = new Map<string, { mfePct: number; maePct: number }>();
    while (stmt.step()) {
      const row = stmt.getAsObject();
      if (typeof row.callout_id === 'string') {
        out.set(row.callout_id, {
          mfePct: Number(row.mfe_pct ?? 0),
          maePct: Number(row.mae_pct ?? 0)
        });
      }
    }
    stmt.free();
    return out;
  }

  loadCalloutsWithOutcomes(): Array<{ callout: CalloutRecord; outcome: CalloutOutcome | null }> {
    const stmt = this.conn.prepare(`
      SELECT c.data AS callout_data, o.data AS outcome_data
      FROM callouts c
      LEFT JOIN callout_outcomes o ON o.callout_id = c.id
      ORDER BY c.timestamp DESC
    `);
    const out: Array<{ callout: CalloutRecord; outcome: CalloutOutcome | null }> = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      if (typeof row.callout_data !== 'string') continue;
      const callout = JSON.parse(row.callout_data) as CalloutRecord;
      const outcome =
        typeof row.outcome_data === 'string'
          ? (JSON.parse(row.outcome_data) as CalloutOutcome)
          : null;
      out.push({ callout, outcome });
    }
    stmt.free();
    return out;
  }

  execRawSqlForTest(sql: string): void {
    this.conn.run(sql);
  }

  // ---- STAGE O: IMMUTABLE MATCHED BENCHMARK & 24H MATURITY PERSISTENCE ----
  insertCalloutMatchedBenchmarkImmutable(bench: CalloutMatchedBenchmark): boolean {
    this.conn.run(
      `INSERT OR IGNORE INTO callout_matched_benchmarks
        (callout_id, created_at, match_quality, peer_count, data)
       VALUES (?, ?, ?, ?, ?)`,
      [bench.calloutId, bench.createdAt, bench.matchQuality, bench.peers.length, JSON.stringify(bench)]
    );
    const changes = this.getLastChanges();
    if (changes > 0) this.scheduleSave();
    return changes > 0;
  }

  insertCallout24hOutcomeImmutable(outcome: Callout24hOutcome): boolean {
    this.conn.run(
      `INSERT OR IGNORE INTO callout_24h_outcomes
        (callout_id, matures_at, resolved_at, price_missing, callout_net_return_pct, excess_return_pct, data)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        outcome.calloutId,
        outcome.maturesAt,
        outcome.resolvedAt,
        outcome.calloutPriceMissing ? 1 : 0,
        outcome.calloutNetReturnPct,
        outcome.excessReturnPct,
        JSON.stringify(outcome)
      ]
    );
    const changes = this.getLastChanges();
    if (changes > 0) this.scheduleSave();
    return changes > 0;
  }

  loadStageOValidationRows(): Array<{
    callout: CalloutRecord;
    benchmark: CalloutMatchedBenchmark | null;
    outcome24h: Callout24hOutcome | null;
  }> {
    const stmt = this.conn.prepare(`
      SELECT c.data AS callout_data, b.data AS bench_data, o.data AS out24_data
      FROM callouts c
      LEFT JOIN callout_matched_benchmarks b ON b.callout_id = c.id
      LEFT JOIN callout_24h_outcomes o ON o.callout_id = c.id
      ORDER BY c.timestamp DESC
    `);
    const out: Array<{
      callout: CalloutRecord;
      benchmark: CalloutMatchedBenchmark | null;
      outcome24h: Callout24hOutcome | null;
    }> = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      if (typeof row.callout_data !== 'string') continue;
      out.push({
        callout: JSON.parse(row.callout_data) as CalloutRecord,
        benchmark:
          typeof row.bench_data === 'string'
            ? (JSON.parse(row.bench_data) as CalloutMatchedBenchmark)
            : null,
        outcome24h:
          typeof row.out24_data === 'string'
            ? (JSON.parse(row.out24_data) as Callout24hOutcome)
            : null
      });
    }
    stmt.free();
    return out;
  }

  countSignalsAndTrades(): {
    closedTradesCount: number;
    totalSignalsRecorded: number;
    skippedEntriesCount: number;
  } {
    const scalar = (sql: string): number => {
      const stmt = this.conn.prepare(sql);
      let v = 0;
      if (stmt.step()) v = Number(stmt.getAsObject().c ?? 0);
      stmt.free();
      return v;
    };
    return {
      closedTradesCount: scalar('SELECT COUNT(*) AS c FROM trades'),
      totalSignalsRecorded: scalar('SELECT COUNT(*) AS c FROM signals'),
      skippedEntriesCount: scalar('SELECT COUNT(*) AS c FROM signals WHERE accepted = 0')
    };
  }
}
