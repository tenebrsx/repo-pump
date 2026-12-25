import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Candle } from '../../shared/types';
import {
  ALL_STRATEGY_IDS,
  DEFAULT_KRUTONS_WEIGHTS,
  DEFAULT_RISK_SETTINGS,
  HARD_RISK_LIMITS
} from '../../shared/types';
import { ARCHIVED_STRATEGIES, PaperTradingEngine } from '../engine';
import { MarketFeedManager } from '../feeds';
import { computeKrutonsComponents, getKrutonsTier, normalizeWeights, scoreKrutons } from '../krutons';
import { ManualTradingDesk } from '../manual';
import {
  checkDonchianExit,
  evaluateBotDirection,
  evaluateDailySqueezeEntry,
  evaluateDonchianEntry
} from '../strategies';
import { computeSpoofAwareDepth1Pct } from '../whale';
import { compute30dReturnCorrelation, computeEvScore, coordinateCandidates } from '../planner';
import { LearningEngine } from '../learning';
import {
  adxLast,
  classifyCoinTier,
  classifyStage3Regime,
  evaluateCellGate,
  TIER_RISK_RULES
} from '../classification';
import { loadRsRotationConfig, selectRsTop2Targets } from '../rs-rotation';
import {
  buildCalloutLiquiditySnapshot,
  classifyLiquidityBand,
  computeBlockBootstrapCI,
  computeDirectionCostAdjustedReturnPct,
  computeValidationStatus,
  selectMatchedBenchmarkCoins,
  STAGE_O_HORIZON_MS,
  verifyFreezeIntegrity
} from '../validation';
import {
  selectVenuePollSymbols,
  TOTAL_DEPTH_DISCLAIMER,
  updateVenueWallMemoryAndDepth,
  VENUE_CONFIGS,
  VenueLiquidityTracker
} from '../venue-liquidity';
import {
  blockBootstrapDiffCI,
  computeArmRiskPct,
  computeArmStopDist,
  replayEntryOn1m,
  shouldTriggerQ1Exit,
  shouldTriggerQ3DynamicTp
} from '../stage-q1m-exit-engine';
import {
  checkVwapReclaimExit,
  evaluateVwapReclaimEntry,
  loadVwapReclaimConfig
} from '../vwap-reclaim';
import { runParityPortfolioSim, type SimCoinBundle } from '../portfolio-sim';
import {
  computePumpShortLevels,
  evaluatePumpConfirmationE,
  isQualifyingPump15m,
  resolvePumpShortOnBars,
  type Candle15m
} from '../stage-l-strategy';
import { resolveLongContinuation15m } from '../research-stage-n-eval';
import { CalloutTracker, loadCellBacktestLookup } from '../callouts';
import {
  computeDepthBands,
  evaluateCrowdingFlag,
  evaluateExecutionGuard,
  evaluateProtectiveExitGuard,
  EXECUTION_GUARD_CONFIG,
  parseCollectorSnapshotLine,
  walkTheBookVwap,
  type OrderBookSnapshot
} from '../execution-guard';
import { PaperDatabase } from '../db';
import os from 'node:os';

// ---------- Helpers ----------

function makeFakeManualDb() {
  const orders = new Map<string, any>();
  const positions = new Map<string, any>();
  let wallet: any = null;
  const trades: any[] = [];
  return {
    orders,
    positions,
    trades,
    getManualWallet: () => wallet,
    saveManualWallet: (w: any) => { wallet = { ...w }; },
    loadManualPositions: () => Array.from(positions.values()),
    upsertManualPosition: (p: any) => { positions.set(p.id, { ...p }); },
    deleteManualPosition: (id: string) => { positions.delete(id); },
    loadManualOrders: () => Array.from(orders.values()),
    upsertManualOrder: (o: any) => { orders.set(o.id, { ...o }); },
    loadManualTrades: () => [...trades],
    insertManualTrade: (t: any) => { trades.push(t); }
  };
}

function makeFakeManualDesk(markPrice: number) {
  const db = makeFakeManualDb();
  const listeners = new Map<string, Array<(...args: any[]) => void>>();
  const feeds = {
    on: (ev: string, fn: (...args: any[]) => void) => {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
    },
    getTicker: (sym: string) => ({ symbol: sym, source: 'binance', price: markPrice, timestamp: Date.now() }),
    emitTick: (sym: string, price: number) => {
      for (const fn of listeners.get('tick') ?? []) {
        fn({ symbol: sym, source: 'binance', price, prevPrice: price, priceChange24h: 0, quoteVolume24h: 10_000_000, spreadBps: 4, timestamp: Date.now() });
      }
    }
  };
  const desk = new ManualTradingDesk(db as any, feeds as any, () => ({ ...DEFAULT_RISK_SETTINGS }));
  desk.init();
  return { desk, db, feeds };
}

function makeCompressedSqueezeD1(lastClose: number, len = 110): Candle[] {
  const d1: Candle[] = [];
  for (let i = 0; i < len; i++) {
    const amp = i >= len - 10 && i < len - 1 ? 0.1 : (i < len - 30 ? 2.5 : 0.4);
    const close = i === len - 1 ? lastClose : 100 + Math.sin(i * 0.6) * amp;
    d1.push({
      time: 1_700_000_000 + i * 86_400,
      open: 100,
      high: Math.max(100 + amp + 0.3, close + 0.5),
      low: Math.min(100 - amp - 0.3, close - 0.5),
      close,
      volume: i === len - 1 ? 2000 : 1000,
      closed: true
    });
  }
  return d1;
}

function makeDonchianD1(uptrend = true, breakout = true): Candle[] {
  const d1: Candle[] = [];
  for (let i = 0; i < 230; i++) {
    const base = uptrend ? 60 + i * 0.2 : 120 - i * 0.2;
    const amp = i >= 218 && i < 229 ? 0.12 : (i < 200 ? 3.0 : 0.6);
    const close = i === 229 && breakout ? base + 5 : base + Math.sin(i * 0.5) * amp;
    d1.push({
      time: 1_700_000_000 + i * 86_400,
      open: base,
      high: Math.max(base + amp + 0.3, close + 0.4),
      low: Math.min(base - amp - 0.3, close - 0.4),
      close,
      volume: 1000,
      closed: true
    });
  }
  return d1;
}

const sampleInd = {
  price: 105,
  zScore: 1.2,
  rsi: 60,
  volumeSurge: 1.8,
  ema20: 103,
  ema50: 101,
  ema200: 90,
  atr: 1.5,
  atrPct: 1.43,
  bbUpper: 106,
  bbMiddle: 104,
  bbLower: 102,
  bbWidthPct: 3.8,
  vwap: 103.5,
  high20: 105,
  low20: 101,
  spreadBps: 5,
  quoteVolume24h: 25_000_000,
  priceChange24h: 3.2,
  trendSlopePct: 0.9
};

// ---------- 1. Fill-Price Validation (ZEC 8x regression) ----------

describe('1. Fill-price validation (ZEC 8x regression)', () => {
  it('rejects fat-finger ZEC limit order at 5720.8 when live mark is 725', async () => {
    const { desk } = makeFakeManualDesk(725);
    await assert.rejects(
      () =>
        desk.placeOrder({
          symbol: 'ZECUSDT',
          source: 'binance',
          side: 'long',
          orderType: 'limit',
          sizeValue: 100,
          sizeUnit: 'usdt',
          leverage: 10,
          limitPrice: 5720.8
        }),
      /Max allowed deviation is 35%/
    );
  });

  it('rejects marketable limit crossing live mark by >2%', async () => {
    const { desk } = makeFakeManualDesk(725);
    await assert.rejects(
      () =>
        desk.placeOrder({
          symbol: 'ZECUSDT',
          source: 'binance',
          side: 'long',
          orderType: 'limit',
          sizeValue: 100,
          sizeUnit: 'usdt',
          leverage: 5,
          limitPrice: 750 // +3.45% above mark 725
        }),
      /more than 2%/
    );
  });

  it('cancels and refuses to fill an open limit order >2% from live mark on tick', async () => {
    const { desk, db, feeds } = makeFakeManualDesk(725);
    const { order } = await desk.placeOrder({
      symbol: 'ZECUSDT',
      source: 'binance',
      side: 'long',
      orderType: 'limit',
      sizeValue: 100,
      sizeUnit: 'usdt',
      leverage: 5,
      limitPrice: 720
    });
    // Simulate extreme stale/wrong-pair tick dropping >2% away from 720
    feeds.emitTick('ZECUSDT', 680);
    assert.equal(db.positions.size, 0, 'must NOT open a position when live mark drifted >2%');
    assert.equal(db.orders.get(order.id).status, 'cancelled', 'must cancel out-of-band limit order');
  });

  it('fills a valid limit order within 2% at the LIVE mark price (not stale limit price)', async () => {
    const { desk, db, feeds } = makeFakeManualDesk(725);
    await desk.placeOrder({
      symbol: 'ZECUSDT',
      source: 'binance',
      side: 'long',
      orderType: 'limit',
      sizeValue: 100,
      sizeUnit: 'usdt',
      leverage: 5,
      limitPrice: 725
    });
    feeds.emitTick('ZECUSDT', 724.5);
    assert.equal(db.positions.size, 1);
    const pos = Array.from(db.positions.values())[0];
    // Limit order fills at exact live mark 724.5 (no taker slippage), never bogus 5720.8
    assert.equal(pos.entryPrice, 724.5);
  });
});

// ---------- 2. Threshold Gating (40-vs-70 regression) ----------

describe('2. Threshold gating (engine vs UI rule line)', () => {
  it('sets global default and all strategy thresholds consistently to 50', () => {
    assert.equal(DEFAULT_RISK_SETTINGS.defaultKrutonsThreshold, 50);
    const fakeDb = {
      getStrategyStates: () => ({
        squeeze_1d_bb30_atr25: {
          id: 'squeeze_1d_bb30_atr25',
          userEnabled: true,
          backtestPassed: false,
          backtestExpectancyPct: 0,
          backtestOosExpectancyPct: 0,
          autoPaused: true,
          autoPauseReason: null,
          krutonsThreshold: 40, // stale persisted value from earlier bug
          sizeMultiplier: 1,
          avoidedRegimes: [],
          lastBacktestAt: null
        }
      }),
      getRiskSettings: () => ({ ...DEFAULT_RISK_SETTINGS, defaultKrutonsThreshold: 70 }) // stale persisted 70
    };
    const eng = Object.create(PaperTradingEngine.prototype);
    eng.db = fakeDb;
    const meta = (eng as any).loadOrInitStrategyMeta();
    for (const sid of ALL_STRATEGY_IDS) {
      assert.equal(meta[sid].krutonsThreshold, 50, `${sid} must match live threshold 50`);
    }
  });

  it('keeps UI rule lines bound to config with zero hard-coded 40/70/80 threshold mismatches', () => {
    const appPath = path.resolve(process.cwd(), 'src/client/App.tsx');
    const appSrc = fs.readFileSync(appPath, 'utf8');
    assert.match(appSrc, /Krutons ≥ \{snap\.risk\.defaultKrutonsThreshold\}/);
    assert.match(appSrc, /Auto-entry requires Krutons ≥ \{snap\.risk\.defaultKrutonsThreshold\}/);
    assert.match(appSrc, /K ≥ \{s\.krutonsThreshold\}/);
    assert.match(appSrc, /Default: 50/);
    assert.doesNotMatch(appSrc, /Krutons ≥ (40|70|80)\b/);
    assert.doesNotMatch(appSrc, /Default: (40|70|80)\b/);
  });
});

// ---------- 3. Krutons Calculation & Spoof-Aware Depth ----------

describe('3. Krutons calculation, weights, tiers, and spoof-aware depth', () => {
  it('normalizes extreme weights to sum to 1.0 and stay positive/bounded', () => {
    const w = normalizeWeights({
      meanReversion: 10,
      momentumTrend: -5,
      volumeSurge: Number.NaN,
      volatilityRegime: 0.001,
      liquidity: 0.9
    });
    const sum = Object.values(w).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(sum - 1) < 0.001, `weights sum should be 1, got ${sum}`);
    for (const v of Object.values(w)) {
      assert.ok(Number.isFinite(v) && v > 0 && v <= 0.45, `weight ${v} out of bounds`);
    }
  });

  it('maps Krutons tier boundaries accurately', () => {
    assert.equal(getKrutonsTier(0), 'Low');
    assert.equal(getKrutonsTier(39.9), 'Low');
    assert.equal(getKrutonsTier(40), 'Medium');
    assert.equal(getKrutonsTier(69.9), 'Medium');
    assert.equal(getKrutonsTier(70), 'High');
    assert.equal(getKrutonsTier(89.9), 'High');
    assert.equal(getKrutonsTier(90), 'Extreme');
    assert.equal(getKrutonsTier(100), 'Extreme');
  });

  it('rebalances 3-input liquidity score within [0, 100] and increases with depth', () => {
    const thin = computeKrutonsComponents({ ...sampleInd, depth1PctUsd: 5_000 });
    const deep = computeKrutonsComponents({ ...sampleInd, depth1PctUsd: 2_500_000 });
    assert.ok(thin.liquidity >= 0 && thin.liquidity <= 100);
    assert.ok(deep.liquidity >= 0 && deep.liquidity <= 100);
    assert.ok(deep.liquidity > thin.liquidity, `deep (${deep.liquidity}) must beat thin (${thin.liquidity})`);

    const total = scoreKrutons({ ...sampleInd, depth1PctUsd: 500_000 }, DEFAULT_KRUTONS_WEIGHTS);
    assert.ok(total.total >= 0 && total.total <= 100);
  });

  it('excludes unconfirmed/vanishing spoof walls from ±1% depth while keeping persistent walls', () => {
    const bids = [
      { price: 100, qty: 10 }, // $1000 organic
      { price: 99.6, qty: 10 }, // $996 organic (only 0.1% from wall — must NOT be excluded!)
      { price: 99.5, qty: 500 }, // $49,750 wall
      { price: 95, qty: 1000 } // outside ±1% band — ignored
    ];
    const asks = [
      { price: 100.2, qty: 10 }, // $1002 organic
      { price: 100.8, qty: 10 } // $1008 organic
    ];
    // Unconfirmed wall (seenCount = 1) -> ONLY exact wall level excluded
    const spoof = computeSpoofAwareDepth1Pct(bids, asks, [
      { side: 'bid', price: 99.5, multiple: 50, seenCount: 1, lastSeenAt: Date.now() }
    ]);
    assert.equal(spoof.spoofExcludedUsd, 49750);
    assert.ok(spoof.depth1PctUsd > 4000 && spoof.depth1PctUsd < 4010);

    // Persistent/held wall (seenCount = 2) -> MUST be included
    const held = computeSpoofAwareDepth1Pct(bids, asks, [
      { side: 'bid', price: 99.5, multiple: 50, seenCount: 2, lastSeenAt: Date.now() }
    ]);
    assert.equal(held.spoofExcludedUsd, 0);
    assert.ok(held.depth1PctUsd > 53_000);
  });
});

// ---------- 4. Squeeze & Donchian Trigger Detection ----------

describe('4. Squeeze, Donchian, and BotDirection trigger detection', () => {
  it('triggers daily squeeze breakout on compressed BB upper break and rejects flat', () => {
    const fire = evaluateDailySqueezeEntry({
      strategy: 'squeeze_1d_bb30_atr25',
      d1Candles: makeCompressedSqueezeD1(105),
      h4Candles: [],
      livePrice: 105,
      indFallback: sampleInd,
      weights: DEFAULT_KRUTONS_WEIGHTS
    });
    assert.ok(fire, 'expected squeeze entry');
    assert.equal(fire.strategy, 'squeeze_1d_bb30_atr25');
    assert.ok(fire.stopPrice < fire.price && fire.targetPrice > fire.price);

    const noFire = evaluateDailySqueezeEntry({
      strategy: 'squeeze_1d_bb30_atr25',
      d1Candles: makeCompressedSqueezeD1(100),
      h4Candles: [],
      livePrice: 100,
      indFallback: sampleInd,
      weights: DEFAULT_KRUTONS_WEIGHTS
    });
    assert.equal(noFire, null);
  });

  it('triggers Donchian 20/10 from BB compression above EMA200, rejects below EMA200, and trails stop', () => {
    const up = makeDonchianD1(true, true);
    const fire = evaluateDonchianEntry({
      d1Candles: up,
      livePrice: up[up.length - 1].close,
      indFallback: sampleInd,
      weights: DEFAULT_KRUTONS_WEIGHTS
    });
    assert.ok(fire, 'expected Donchian breakout');
    assert.equal(fire.strategy, 'don_r5_1d_20_10_bb_ema200');

    const down = makeDonchianD1(false, true);
    const blocked = evaluateDonchianEntry({
      d1Candles: down,
      livePrice: down[down.length - 1].close,
      indFallback: sampleInd,
      weights: DEFAULT_KRUTONS_WEIGHTS
    });
    assert.equal(blocked, null, 'must reject Donchian when below EMA200');

    const trail = checkDonchianExit({
      livePrice: fire.price + 6,
      stopPrice: fire.stopPrice,
      highestPrice: fire.price + 6,
      d1Candles: up
    });
    assert.ok(trail.nextStopPrice > fire.stopPrice, '2.5x ATR trail stop must ratchet upward');
  });

  it('returns LONG, unvalidated BETA SHORT mirror, and No direction from BotDirection', () => {
    const k = scoreKrutons(sampleInd, DEFAULT_KRUTONS_WEIGHTS);
    const longDir = evaluateBotDirection({ d1Candles: makeCompressedSqueezeD1(105), livePrice: 105, krutons: k });
    assert.equal(longDir.direction, 'LONG');
    const shortDir = evaluateBotDirection({ d1Candles: makeCompressedSqueezeD1(95), livePrice: 95, krutons: k });
    assert.equal(shortDir.direction, 'SHORT');
    assert.equal(shortDir.validated, false);
    assert.match(shortDir.basis, /UNVALIDATED/);
    const noneDir = evaluateBotDirection({ d1Candles: makeCompressedSqueezeD1(100), livePrice: 100, krutons: k });
    assert.equal(noneDir.direction, 'NONE');
    assert.equal(noneDir.entryPrice, null);
  });
});

// ---------- 5. Position Sizing & Hard Risk Limits ----------

describe('5. Position sizing & hard risk limits', () => {
  it('enforces hard ceilings (2% risk, 5 concurrent, 25% alloc, 5% daily loss, 15% drawdown)', () => {
    const eng = Object.create(PaperTradingEngine.prototype);
    const clamped = (eng as any).enforceHardRiskLimits({
      ...DEFAULT_RISK_SETTINGS,
      maxRiskPerTradePct: 99,
      maxConcurrentPositions: 50,
      maxAllocationPerCoinPct: 90,
      maxDailyLossPct: 40,
      maxDrawdownKillPct: 80
    });
    assert.equal(clamped.maxRiskPerTradePct, HARD_RISK_LIMITS.maxRiskPerTradePct);
    assert.equal(clamped.maxConcurrentPositions, HARD_RISK_LIMITS.maxConcurrentPositions);
    assert.equal(clamped.maxAllocationPerCoinPct, HARD_RISK_LIMITS.maxAllocationPerCoinPct);
    assert.equal(clamped.maxDailyLossPct, HARD_RISK_LIMITS.maxDailyLossPct);
    assert.equal(clamped.maxDrawdownKillPct, HARD_RISK_LIMITS.maxDrawdownKillPct);
  });

  it('caps position size at 2% equity risk on wide stops and 25% allocation on tight stops', () => {
    const makeEng = () => {
      const eng = Object.create(PaperTradingEngine.prototype);
      eng.risk = { ...DEFAULT_RISK_SETTINGS };
      eng.wallet = {
        paperOnly: true,
        startingBalance: 10_000,
        cash: 10_000,
        equity: 10_000,
        peakEquity: 10_000,
        drawdownPct: 0,
        dayStartEquity: 10_000,
        dayKey: '2026-12-22',
        dailyPnlUsd: 0,
        dailyPnlPct: 0,
        realizedPnlUsd: 0,
        unrealizedPnlUsd: 0,
        totalFeesUsd: 0,
        totalSlippageUsd: 0,
        usedMarginUsd: 0
      };
      eng.positions = new Map();
      eng.db = { upsertPosition: () => {}, saveWallet: () => {} };
      return eng;
    };

    const k = scoreKrutons(sampleInd, DEFAULT_KRUTONS_WEIGHTS);
    // Wide stop (20%): risk cap = $200 / 0.20 = $1000 notional (< $2500 alloc cap)
    const engWide = makeEng();
    (engWide as any).openPaperPosition(
      'WIDEUSDT',
      'binance',
      { strategy: 'don_r5_1d_20_10_bb_ema200', side: 'long', price: 100, stopPrice: 80, targetPrice: 140, regime: 'trending_up', krutons: k, indicators: sampleInd, reasoning: 'test' },
      1.0
    );
    const widePos = Array.from((engWide as any).positions.values())[0] as any;
    assert.ok(widePos.notional <= 1005 && widePos.notional >= 995, `expected ~$1000 risk-capped, got ${widePos.notional}`);

    // Tight stop (2%): raw risk size = $200 / 0.02 = $10,000, MUST cap at 25% = $2,500
    const engTight = makeEng();
    (engTight as any).openPaperPosition(
      'TIGHTUSDT',
      'binance',
      { strategy: 'don_r5_1d_20_10_bb_ema200', side: 'long', price: 100, stopPrice: 98, targetPrice: 108, regime: 'trending_up', krutons: k, indicators: sampleInd, reasoning: 'test' },
      1.0
    );
    const tightPos = Array.from((engTight as any).positions.values())[0] as any;
    assert.equal(tightPos.notional, 2500, 'tight stop must cap at 25% allocation ($2500)');
  });
});

// ---------- 6. Scanner Fallback (failed universe refresh) ----------

describe('6. Scanner fallback on failed universe refresh', () => {
  it('ranks top 100 qualifying Binance USDT pairs by 24h volume, filters thin/wide/stock pairs, retains list on failure, and recovers', async () => {
    const origFetch = global.fetch;
    let mode: 'ok' | 'fail' | 'recover' = 'ok';
    let reconnects = 0;

    const mkBinance = (prefix: string) => {
      const rows = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'].map((s, i) => ({
        symbol: s, lastPrice: String(1000 + i), priceChangePercent: '2.5', quoteVolume: String(900_000_000 - i * 100_000_000),
        highPrice: String(1050 + i), lowPrice: String(980 + i), bidPrice: String(999.9 + i), askPrice: String(1000.1 + i)
      }));
      // 110 qualifying liquid crypto pairs
      for (let i = 1; i <= 110; i++) {
        rows.push({
          symbol: `${prefix}${i}USDT`, lastPrice: '1', priceChangePercent: '2.0',
          quoteVolume: String(50_000_000 - i * 300_000), highPrice: '1.1', lowPrice: '0.95', bidPrice: '0.9995', askPrice: '1.0005'
        });
      }
      // Excluded: thin volume (<$1M), wide spread (>30 bps), tokenized stock (SOXLBUSDT)
      rows.push(
        { symbol: 'THINUSDT', lastPrice: '1', priceChangePercent: '10', quoteVolume: '500000', highPrice: '1.2', lowPrice: '0.9', bidPrice: '0.999', askPrice: '1.001' },
        { symbol: 'WIDEUSDT', lastPrice: '1', priceChangePercent: '10', quoteVolume: '20000000', highPrice: '1.2', lowPrice: '0.9', bidPrice: '0.995', askPrice: '1.005' },
        { symbol: 'SOXLBUSDT', lastPrice: '10', priceChangePercent: '5', quoteVolume: '80000000', highPrice: '11', lowPrice: '9', bidPrice: '9.999', askPrice: '10.001' }
      );
      return rows;
    };
    const mkMexc = (prefix: string) =>
      Array.from({ length: 6 }, (_, i) => ({
        symbol: `${prefix}${i + 1}USDT`, lastPrice: '0.5', priceChangePercent: '0.12',
        quoteVolume: String(2_000_000 + i * 50_000), highPrice: '0.65', lowPrice: '0.5', bidPrice: '0.499', askPrice: '0.501'
      }));

    global.fetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (mode === 'fail') {
        if (u.includes('binance')) return { ok: false, status: 500, json: async () => ({}) } as any;
        throw new DOMException('timeout', 'TimeoutError');
      }
      const pfxB = mode === 'recover' ? 'REC' : 'ALT';
      const pfxM = mode === 'recover' ? 'MXR' : 'MEX';
      return {
        ok: true,
        status: 200,
        json: async () => (u.includes('binance') ? mkBinance(pfxB) : mkMexc(pfxM))
      } as any;
    }) as typeof fetch;

    try {
      const mgr = new MarketFeedManager();
      (mgr as any).reconnectBinanceNow = () => { reconnects++; };
      (mgr as any).hydrateSymbolKlines = async () => {};

      const initial = await mgr.discoverUniverse();
      const binOnly = initial.filter((w) => w.source === 'binance');
      assert.equal(binOnly.length, 100, 'Binance universe must cap at top 100 qualifying pairs');
      assert.equal(initial.length, 105, '100 Binance + 5 MEXC = 105 pairs');
      assert.equal(binOnly[0].symbol, 'BTCUSDT', 'highest 24h quote volume must rank first');
      assert.ok(binOnly[0].quoteVolume24h >= binOnly[99].quoteVolume24h, 'must be sorted by 24h quote volume descending');
      assert.ok(!binOnly.some((w) => w.symbol === 'THINUSDT'), 'thin (<$1M) pair must be excluded');
      assert.ok(!binOnly.some((w) => w.symbol === 'WIDEUSDT'), 'wide-spread (>30 bps) pair must be excluded');
      assert.ok(!binOnly.some((w) => w.symbol === 'SOXLBUSDT'), 'tokenized stock ticker must be excluded');

      const initialKey = initial.map((w) => `${w.source}:${w.symbol}`).join(',');
      const [b0, m0] = mgr.getHealth();
      assert.ok(b0.lastGoodRefreshAt && m0.lastGoodRefreshAt);

      mode = 'fail';
      const afterFail = await mgr.refreshUniverse();
      assert.equal(afterFail.pairs, 105);
      assert.equal(mgr.getWatchlist().map((w) => `${w.source}:${w.symbol}`).join(','), initialKey);
      assert.equal(reconnects, 0);
      const [bF, mF] = mgr.getHealth();
      assert.equal(bF.refreshFailed, true);
      assert.equal(mF.refreshFailed, true);
      assert.equal(bF.lastGoodRefreshAt, b0.lastGoodRefreshAt);
      assert.equal(mF.lastGoodRefreshAt, m0.lastGoodRefreshAt);

      mode = 'recover';
      const afterRec = await mgr.refreshUniverse();
      assert.equal(afterRec.pairs, 105);
      assert.equal(afterRec.binanceOk, true);
      assert.equal(afterRec.mexcOk, true);
      assert.equal(reconnects, 1);
      const [bR, mR] = mgr.getHealth();
      assert.equal(bR.refreshFailed, false);
      assert.equal(mR.refreshFailed, false);
    } finally {
      global.fetch = origFetch;
    }
  });
});

// ---------- 7. Strategy Planner / Coordinator & Correlation Guard ----------

describe('7. Strategy planner / coordinator & 30d correlation guard', () => {
  const makeCorrelatedSeries = (baseRets: number[], scale = 1, noise = 0): Candle[] => {
    const out: Candle[] = [];
    let p = 100;
    out.push({ time: 1_700_000_000, open: p, high: p, low: p, close: p, volume: 100, closed: true });
    for (let i = 0; i < baseRets.length; i++) {
      const r = baseRets[i] * scale + noise * (i % 2 === 0 ? 1 : -1);
      p = p * Math.exp(r);
      out.push({ time: 1_700_000_000 + (i + 1) * 86_400, open: p, high: p, low: p, close: p, volume: 100, closed: true });
    }
    return out;
  };

  it('picks ONE winner per coin (highest expectancy × Krutons), ranks by EV, and enforces 30d correlation > 0.80', () => {
    const baseRets = Array.from({ length: 30 }, (_, i) => Math.sin(i * 0.7) * 0.03 + 0.002);
    const d1A = makeCorrelatedSeries(baseRets, 1.0, 0.0005);
    const d1B = makeCorrelatedSeries(baseRets, 1.05, 0.0005); // r > 0.99 with A
    const d1C = makeCorrelatedSeries(baseRets.map((r) => -r), 1.0, 0.0005); // negative corr with A

    const corrAB = compute30dReturnCorrelation(d1A, d1B);
    assert.ok(corrAB !== null && corrAB > 0.95, `expected high corr, got ${corrAB}`);

    const res = coordinateCandidates({
      candidates: [
        // Two strategies fire on AAA -> must pick squeeze (higher EV) over donchian
        { symbol: 'AAAUSDT', strategy: 'don_r5_1d_20_10_bb_ema200', side: 'long', backtestExpectancyPct: 2.0, krutonsTotal: 60, estimatedNotionalUsd: 1500, evScore: computeEvScore(2.0, 60) },
        { symbol: 'AAAUSDT', strategy: 'squeeze_1d_bb30_atr25', side: 'long', backtestExpectancyPct: 4.0, krutonsTotal: 65, estimatedNotionalUsd: 1500, evScore: computeEvScore(4.0, 65) },
        // BBB is 0.99 correlated with AAA -> must be blocked by correlation guard
        { symbol: 'BBBUSDT', strategy: 'don_r5_1d_20_10_bb_ema200', side: 'long', backtestExpectancyPct: 3.0, krutonsTotal: 70, estimatedNotionalUsd: 1500, evScore: computeEvScore(3.0, 70) },
        // CCC is negatively correlated -> must be picked
        { symbol: 'CCCUSDT', strategy: 'don_r5_1d_20_10_bb_ema200', side: 'long', backtestExpectancyPct: 2.5, krutonsTotal: 60, estimatedNotionalUsd: 1500, evScore: computeEvScore(2.5, 60) }
      ],
      openPositions: [],
      maxConcurrentPositions: 5,
      equityUsd: 10_000,
      getD1Candles: (sym) => (sym === 'AAAUSDT' ? d1A : sym === 'BBBUSDT' ? d1B : d1C)
    });

    assert.equal(res.selected.length, 2);
    assert.equal(res.selected[0].symbol, 'AAAUSDT');
    assert.equal(res.selected[0].strategy, 'squeeze_1d_bb30_atr25');
    assert.equal(res.selected[1].symbol, 'CCCUSDT');
    assert.ok(res.decisions.some((d) => d.action === 'picked_over' && d.symbol === 'AAAUSDT'));
    assert.ok(res.decisions.some((d) => d.action === 'blocked_correlation' && d.symbol === 'BBBUSDT'));
  });
});

// ---------- 8. Shadow Learning Mode ----------

describe('8. Shadow learning mode', () => {
  function makeShadowTestHarness() {
    const mainPositions = new Map<string, any>();
    const mainTrades: any[] = [];
    const shadowPositions = new Map<string, any>();
    const shadowTrades: any[] = [];
    const signals: any[] = [];
    let savedStrategies: any = null;
    const changelog: any[] = [];
    const weightHistory: any[] = [];
    const learningMeta = {
      enabled: true,
      frozen: false,
      currentWeights: { ...DEFAULT_KRUTONS_WEIGHTS },
      baselineWeights: { ...DEFAULT_KRUTONS_WEIGHTS },
      closedTradesEvaluated: 0,
      lastUpdateAt: null as number | null
    };

    const fakeDb = {
      loadPositions: () => Array.from(mainPositions.values()),
      upsertPosition: (p: any) => mainPositions.set(p.id, { ...p }),
      deletePosition: (id: string) => mainPositions.delete(id),
      loadTrades: () => [...mainTrades].reverse(),
      loadAllTradesAsc: () => [...mainTrades],
      saveTrade: (t: any) => mainTrades.push({ ...t }),
      loadShadowPositions: () => Array.from(shadowPositions.values()),
      upsertShadowPosition: (p: any) => shadowPositions.set(p.id, { ...p, isShadow: true }),
      deleteShadowPosition: (id: string) => shadowPositions.delete(id),
      loadShadowTrades: (lim = 200) => [...shadowTrades].reverse().slice(0, lim),
      loadAllShadowTradesAsc: () => [...shadowTrades],
      loadPendingPostExitShadowTrades: () => shadowTrades.filter((t) => t.postExit?.verdict === 'pending'),
      loadPendingPostExitTrades: () => mainTrades.filter((t) => t.postExit?.verdict === 'pending'),
      saveShadowTrade: (t: any) => {
        const flagged = { ...t, isShadow: true };
        const idx = shadowTrades.findIndex((x) => x.id === flagged.id);
        if (idx >= 0) shadowTrades[idx] = flagged;
        else shadowTrades.push(flagged);
      },
      loadAllJournalForLearningAsc: () =>
        [...mainTrades, ...shadowTrades].sort((a, b) => a.exitTime - b.exitTime),
      saveSignal: (s: any) => signals.push(s),
      saveStrategyStates: (s: any) => { savedStrategies = JSON.parse(JSON.stringify(s)); },
      getStrategyStates: () => ({}),
      saveWallet: () => {},
      recordEquityPoint: () => {},
      getLearningMeta: () => learningMeta,
      saveLearningMeta: (m: any) => Object.assign(learningMeta, m),
      saveChangelog: (e: any) => changelog.push(e),
      loadChangelog: () => [...changelog].reverse(),
      saveWeightHistory: (e: any) => weightHistory.push(e),
      loadWeightHistory: () => [...weightHistory].reverse()
    };

    const stratMeta: Record<string, any> = {};
    for (const sid of ALL_STRATEGY_IDS) {
      stratMeta[sid] = {
        id: sid,
        userEnabled: true,
        backtestPassed: sid === 'scan_squeeze_vol_1d_125',
        backtestExpectancyPct: sid === 'scan_squeeze_vol_1d_125' ? 3.834 : 0,
        backtestOosExpectancyPct: sid === 'scan_squeeze_vol_1d_125' ? 2.751 : 0,
        autoPaused: sid !== 'scan_squeeze_vol_1d_125' && sid.includes('squeeze'),
        autoPauseReason: sid !== 'scan_squeeze_vol_1d_125' && sid.includes('squeeze') ? 'Paused at K>=50' : null,
        krutonsThreshold: 50,
        sizeMultiplier: 1.0,
        avoidedRegimes: [],
        lastBacktestAt: null
      };
    }

    const eng = Object.create(PaperTradingEngine.prototype);
    eng.db = fakeDb;
    eng.learning = new LearningEngine(fakeDb as any);
    eng.risk = { ...DEFAULT_RISK_SETTINGS };
    eng.wallet = {
      paperOnly: true,
      startingBalance: 10_000,
      cash: 10_000,
      equity: 10_000,
      peakEquity: 10_000,
      drawdownPct: 0,
      dayStartEquity: 10_000,
      dayKey: '2026-12-23',
      dailyPnlUsd: 0,
      dailyPnlPct: 0,
      realizedPnlUsd: 0,
      unrealizedPnlUsd: 0,
      totalFeesUsd: 0,
      totalSlippageUsd: 0,
      usedMarginUsd: 0
    };
    eng.positions = new Map();
    eng.shadowPositions = new Map();
    eng.shadowMinNotionalUsd = 25;
    eng.maxShadowPositionsPerStrategy = 2;
    eng.maxTotalShadowPositions = 16;
    eng.lastShadowAttempt = new Map();
    eng.lastEntryAttempt = new Map();
    eng.plannerDecisions = [];
    eng.plannerMode = 'enforce';
    eng.paused = false;
    eng.killSwitchTriggered = false;
    eng.backtestInProgress = false;
    eng.strategyMeta = stratMeta;
    eng.scannerCache = [];
    eng.emit = () => false;
    eng.refreshScanner = () => {};

    return { eng, fakeDb, mainPositions, mainTrades, shadowPositions, shadowTrades, learningMeta, changelog, stratMeta, getSavedStrategies: () => savedStrategies };
  }

  it('keeps shadow positions/trades completely isolated from main wallet, positions, and main trade history', () => {
    const h = makeShadowTestHarness();
    const k = scoreKrutons(sampleInd, DEFAULT_KRUTONS_WEIGHTS);
    const spos = (h.eng as any).openShadowPosition('INITUSDT', 'binance', {
      strategy: 'squeeze_1d_bb30_atr25',
      side: 'long',
      price: 100,
      stopPrice: 92,
      targetPrice: 120,
      regime: 'trending_up',
      krutons: k,
      indicators: sampleInd,
      reasoning: 'shadow test'
    });

    assert.equal(spos.notional, 25, 'shadow size must be fixed minimum $25 (1x)');
    assert.equal(spos.isShadow, true);
    assert.equal(h.eng.positions.size, 0, 'main positions must remain empty');
    assert.equal(h.eng.wallet.cash, 10_000, 'main cash must be untouched');
    assert.equal(h.eng.wallet.equity, 10_000, 'main equity must be untouched');
    assert.equal(h.eng.wallet.totalFeesUsd, 0, 'main fees must be untouched');

    const closed = h.eng.closeShadowPosition(spos.id, 108, 'target');
    assert.ok(closed);
    assert.equal(closed.isShadow, true);
    assert.equal(h.eng.wallet.cash, 10_000, 'main cash must still be untouched after shadow close');
    assert.equal(h.eng.wallet.realizedPnlUsd, 0, 'main realized P&L must remain 0');
    assert.equal(h.eng.wallet.totalFeesUsd, 0, 'main fees must remain 0');
    assert.equal(h.mainTrades.length, 0, 'main trades table must remain empty');
    assert.equal(h.shadowTrades.length, 1, 'shadow trades table must contain the closed shadow trade');
  });

  it('flags closed shadow trades with isShadow: true and exposes them in journal-for-learning only', () => {
    const h = makeShadowTestHarness();
    const k = scoreKrutons(sampleInd, DEFAULT_KRUTONS_WEIGHTS);
    const spos = (h.eng as any).openShadowPosition('BMTUSDT', 'binance', {
      strategy: 'squeeze_conf_1d_4h_uptrend',
      side: 'long',
      price: 100,
      stopPrice: 95,
      targetPrice: 112,
      regime: 'high_volatility',
      krutons: k,
      indicators: sampleInd,
      reasoning: 'flag check'
    });
    h.eng.closeShadowPosition(spos.id, 94, 'stop_loss');

    assert.equal(h.fakeDb.loadTrades().length, 0);
    assert.equal(h.fakeDb.loadShadowTrades().length, 1);
    assert.equal(h.fakeDb.loadShadowTrades()[0].isShadow, true);
    assert.equal(h.fakeDb.loadShadowTrades()[0].notional, 25);
    assert.equal(h.fakeDb.loadAllJournalForLearningAsc().length, 1);
    assert.equal(h.fakeDb.loadAllJournalForLearningAsc()[0].isShadow, true);
  });

  it('feeds shadow trades into regime-blocking and Krutons weight evaluation without ever re-enabling paused strategies', () => {
    const h = makeShadowTestHarness();
    // Close 22 shadow trades: 12 losing in high_volatility, 10 winning in trending_up
    for (let i = 0; i < 22; i++) {
      const isLoss = i < 12;
      const ind = {
        ...sampleInd,
        zScore: isLoss ? 2.5 : -2.0,
        volumeSurge: isLoss ? 0.8 : 2.6,
        priceChange24h: isLoss ? -3 : 6
      };
      const k = scoreKrutons(ind, DEFAULT_KRUTONS_WEIGHTS);
      const spos = (h.eng as any).openShadowPosition(`PAIR${i}USDT`, 'binance', {
        strategy: 'squeeze_1d_bb30_atr25',
        side: 'long',
        price: 100,
        stopPrice: 92,
        targetPrice: 120,
        regime: isLoss ? 'high_volatility' : 'trending_up',
        krutons: k,
        indicators: ind,
        reasoning: 'learning feed test'
      });
      // Bypass per-strategy 2-open cap by closing immediately each iteration
      h.eng.closeShadowPosition(spos.id, isLoss ? 91 : 114, isLoss ? 'stop_loss' : 'target');
    }

    assert.equal(h.mainTrades.length, 0, 'main trades must stay 0');
    assert.equal(h.shadowTrades.length, 22, 'all 22 shadow trades recorded');
    assert.equal(h.learningMeta.closedTradesEvaluated, 22, 'learning loop must evaluate shadow trades');
    assert.ok(
      h.stratMeta.squeeze_1d_bb30_atr25.avoidedRegimes.includes('high_volatility'),
      'losing shadow trades must trigger high_volatility regime blocking'
    );
    const lstate = h.eng.learning.buildLearningState({
      squeeze_1d_bb30_atr25: h.stratMeta.squeeze_1d_bb30_atr25.avoidedRegimes
    } as any);
    assert.ok(lstate.regimeStats.some((r: any) => r.strategy === 'squeeze_1d_bb30_atr25' && r.regime === 'high_volatility'));
    assert.ok(lstate.bandStats.reduce((s: number, b: any) => s + b.trades, 0) === 22);
    // Crucial honesty rule: shadow learning NEVER flips autoPaused or backtestPassed!
    assert.equal(h.stratMeta.squeeze_1d_bb30_atr25.autoPaused, true, 'shadow P&L must never unpause strategy');
    assert.equal(h.stratMeta.squeeze_1d_bb30_atr25.backtestPassed, false, 'shadow P&L must never pass backtest gate');
  });

  it('never fires a paused daily-squeeze strategy in the main engine while opening it in shadow', () => {
    const h = makeShadowTestHarness();
    const d1 = makeCompressedSqueezeD1(105);
    const candles1h = Array.from({ length: 60 }, (_, i) => ({
      time: 1_700_000_000 + i * 3600,
      open: 103,
      high: 106,
      low: 102,
      close: 105,
      volume: 1000,
      closed: true
    }));

    // Verify the test fixture actually triggers squeeze_1d_bb30_atr25 at K >= 50
    const direct = evaluateDailySqueezeEntry({
      strategy: 'squeeze_1d_bb30_atr25',
      d1Candles: d1,
      h4Candles: [],
      livePrice: 105,
      indFallback: sampleInd,
      weights: DEFAULT_KRUTONS_WEIGHTS
    });
    assert.ok(direct && direct.krutons.total >= 50, `fixture must trigger at K>=50, got ${direct?.krutons.total}`);

    h.eng.feeds = {
      isFeedFresh: () => true,
      getCandles: () => candles1h,
      getTicker: () => ({
        symbol: 'SQZUSDT',
        source: 'binance',
        price: 105,
        prevPrice: 104,
        priceChange24h: 3.5,
        quoteVolume24h: 25_000_000,
        spreadBps: 5,
        timestamp: Date.now()
      }),
      getHtfCandles: () => ({ d1, h4: [] })
    };
    h.eng.scannerCache = [{ symbol: 'SQZUSDT', source: 'binance' }];

    (h.eng as any).runEvaluationLoop();

    assert.equal(h.eng.positions.size, 0, 'paused strategy MUST NEVER open a main engine position');
    assert.equal(h.eng.wallet.cash, 10_000, 'main wallet cash MUST remain $10,000');
    assert.ok(h.eng.shadowPositions.size >= 1, 'paused strategy MUST open in the separate shadow ledger');
    for (const sp of h.eng.shadowPositions.values()) {
      assert.equal(sp.isShadow, true);
      assert.equal(sp.notional, 25);
      assert.notEqual(sp.strategy, 'scan_squeeze_vol_1d_125', 'active strategy must NOT enter shadow ledger');
    }
  });
});

// ---------- 9. Stage 3 Token Classification & Per-Cell Gating ----------

describe('9. Stage 3 token classification & per-cell gating', () => {
  it('classifies Majors / Mid / Low-cap strictly using frozen volume, spread, and ATR% rules', () => {
    assert.equal(
      classifyCoinTier({ quoteVolume24h: 800_000_000, spreadBps: 0.5, atrPct1d: 2.5 }),
      'major'
    );
    // High-volume coin with high volatility (>6% ATR) MUST demote from major to mid
    assert.equal(
      classifyCoinTier({ quoteVolume24h: 120_000_000, spreadBps: 3.0, atrPct1d: 8.5 }),
      'mid'
    );
    // Mid-volume coin with wide spread (>20 bps) MUST demote to low_cap
    assert.equal(
      classifyCoinTier({ quoteVolume24h: 12_000_000, spreadBps: 24.0, atrPct1d: 5.0 }),
      'low_cap'
    );
    assert.equal(
      classifyCoinTier({ quoteVolume24h: 2_000_000, spreadBps: 10.0, atrPct1d: 4.0 }),
      'low_cap'
    );
  });

  it('classifies trending vs ranging causally from ADX(14) and EMA(200) separation', () => {
    const uptrend: Candle[] = Array.from({ length: 240 }, (_, i) => {
      const p = 50 + i * 0.5;
      return { time: 1_700_000_000 + i * 86_400, open: p - 0.3, high: p + 0.8, low: p - 0.6, close: p, volume: 1000, closed: true };
    });
    const rUp = classifyStage3Regime(uptrend);
    assert.ok(rUp.adx14 !== null && rUp.adx14 >= 25, `expected strong ADX, got ${rUp.adx14}`);
    assert.equal(rUp.regime, 'trending');
    assert.equal(rUp.aboveEma200, true);

    const flat: Candle[] = Array.from({ length: 240 }, (_, i) => {
      const p = 100 + Math.sin(i * 0.9) * 0.8;
      return { time: 1_700_000_000 + i * 86_400, open: p, high: p + 0.6, low: p - 0.6, close: p, volume: 1000, closed: true };
    });
    const rFlat = classifyStage3Regime(flat);
    assert.equal(rFlat.regime, 'ranging');
    assert.ok((adxLast(flat, 14) ?? 0) < 25 || (rFlat.ema200SepPct ?? 0) < 2.0);
  });

  it('enforces per-cell gating and stricter risk/Krutons rules on mid and low-cap tiers', () => {
    assert.ok(TIER_RISK_RULES.low_cap.sizeMultiplier < TIER_RISK_RULES.mid.sizeMultiplier);
    assert.ok(TIER_RISK_RULES.mid.sizeMultiplier < TIER_RISK_RULES.major.sizeMultiplier);
    assert.ok(TIER_RISK_RULES.low_cap.krutonsThreshold > TIER_RISK_RULES.mid.krutonsThreshold);
    assert.ok(TIER_RISK_RULES.mid.krutonsThreshold > TIER_RISK_RULES.major.krutonsThreshold);

    const table = {
      don_r5_1d_20_10_bb_ema200: {
        'major:trending': { cell: 'major:trending' as const, tier: 'major' as const, regime: 'trending' as const, passed: true, trades: 12, expectancyPct: 2.1, profitFactor: 1.5 },
        'low_cap:trending': { cell: 'low_cap:trending' as const, tier: 'low_cap' as const, regime: 'trending' as const, passed: true, trades: 10, expectancyPct: 1.4, profitFactor: 1.2 },
        'low_cap:ranging': { cell: 'low_cap:ranging' as const, tier: 'low_cap' as const, regime: 'ranging' as const, passed: false, trades: 14, expectancyPct: -3.2, profitFactor: 0.5 }
      }
    };

    // Passing major cell at K=52 -> allowed at 1.0x
    const okMajor = evaluateCellGate({
      strategy: 'don_r5_1d_20_10_bb_ema200', tier: 'major', regime: 'trending',
      krutonsScore: 52, globalKrutonsThreshold: 50, cellTable: table
    });
    assert.equal(okMajor.allowed, true);
    assert.equal(okMajor.riskRule.sizeMultiplier, 1.0);

    // Passing low_cap cell at K=58 -> blocked (low_cap bar is 65)
    const lowK = evaluateCellGate({
      strategy: 'don_r5_1d_20_10_bb_ema200', tier: 'low_cap', regime: 'trending',
      krutonsScore: 58, globalKrutonsThreshold: 50, cellTable: table
    });
    assert.equal(lowK.allowed, false);
    assert.equal(lowK.reason, 'below_tier_krutons');

    // Passing low_cap cell at K=68 -> allowed at 0.5x size
    const okLow = evaluateCellGate({
      strategy: 'don_r5_1d_20_10_bb_ema200', tier: 'low_cap', regime: 'trending',
      krutonsScore: 68, globalKrutonsThreshold: 50, cellTable: table
    });
    assert.equal(okLow.allowed, true);
    assert.equal(okLow.riskRule.sizeMultiplier, 0.5);

    // Failed cell -> blocked even with high Krutons
    const badCell = evaluateCellGate({
      strategy: 'don_r5_1d_20_10_bb_ema200', tier: 'low_cap', regime: 'ranging',
      krutonsScore: 85, globalKrutonsThreshold: 50, cellTable: table
    });
    assert.equal(badCell.allowed, false);
    assert.equal(badCell.reason, 'cell_not_passed');

    // Missing cell -> blocked
    const missCell = evaluateCellGate({
      strategy: 'don_r5_1d_20_10_bb_ema200', tier: 'mid', regime: 'ranging',
      krutonsScore: 85, globalKrutonsThreshold: 50, cellTable: table
    });
    assert.equal(missCell.allowed, false);
    assert.equal(missCell.reason, 'cell_missing');
  });
});

// ---------- 10. Stage 3.5 Live Cell-Gate Wiring ----------

describe('10. Stage 3.5 + Stage F live cell-gate wiring & RS archive', () => {
  it('enables ONLY scan_squeeze_vol_1d_125 and vwap_r7_reclaim_trail30_btc_up (2 of 10), gates _125 to major:ranging (K>=50 1.0x), mid:ranging (K>=55 0.75x), low_cap:trending (K>=50 1.0x), and archives RS in shadow', () => {
    const fakeDb = {
      getStrategyStates: () => ({
        rs_r9_fix6_top2: {
          id: 'rs_r9_fix6_top2',
          userEnabled: true, // even if persisted true, archive MUST override to false/never-live
          backtestPassed: true,
          backtestExpectancyPct: 5,
          backtestOosExpectancyPct: 5,
          autoPaused: false,
          autoPauseReason: null,
          krutonsThreshold: 50,
          sizeMultiplier: 1.0,
          avoidedRegimes: [],
          lastBacktestAt: Date.now()
        }
      }),
      getRiskSettings: () => ({ ...DEFAULT_RISK_SETTINGS })
    };
    const eng = Object.create(PaperTradingEngine.prototype);
    eng.db = fakeDb;
    const loaded = (eng as any).loadStage35CellGateTable();
    const meta = (eng as any).loadOrInitStrategyMeta();
    eng.strategyMeta = meta;
    eng.risk = { ...DEFAULT_RISK_SETTINGS };
    eng.liveCellGateTable = loaded.table;

    // Donchian removed from registry; live active list is strictly [scan_squeeze_vol_1d_125, vwap_r7_reclaim_trail30_btc_up] (2 of 10)
    assert.equal(ALL_STRATEGY_IDS.length, 10);
    assert.ok(!ALL_STRATEGY_IDS.includes('don_r5_1d_20_10_bb_ema200'), 'Donchian must NOT be in ALL_STRATEGY_IDS registry');
    assert.equal(meta.don_r5_1d_20_10_bb_ema200, undefined, 'Donchian must NOT be in strategyMeta');
    const activeIds = ALL_STRATEGY_IDS.filter((sid) => (eng as any).isStrategyActive(meta[sid]));
    assert.deepEqual(
      activeIds.sort(),
      ['scan_squeeze_vol_1d_125', 'vwap_r7_reclaim_trail30_btc_up']
    );

    // RS rotation MUST be archived, never live, even if persisted userEnabled=true
    assert.ok(ARCHIVED_STRATEGIES.has('rs_r9_fix6_top2'));
    assert.equal(meta.rs_r9_fix6_top2.userEnabled, false);
    assert.equal(meta.rs_r9_fix6_top2.backtestPassed, false);
    assert.equal(meta.rs_r9_fix6_top2.autoPaused, true);
    assert.ok((meta.rs_r9_fix6_top2.autoPauseReason ?? '').includes('ARCHIVED'));
    assert.equal((eng as any).isStrategyActive(meta.rs_r9_fix6_top2), false);

    // Strictly major:ranging, mid:ranging, and low_cap:trending ONLY in liveCellGateTable
    assert.deepEqual(loaded.enabledCells.sort(), ['low_cap:trending', 'major:ranging', 'mid:ranging']);
    assert.deepEqual(Object.keys(loaded.table), ['scan_squeeze_vol_1d_125']);

    // major:ranging: K>=50 allowed at 1.0x; K=49 blocked
    const majOk = evaluateCellGate({
      strategy: 'scan_squeeze_vol_1d_125', tier: 'major', regime: 'ranging',
      krutonsScore: 50, globalKrutonsThreshold: 50, cellTable: loaded.table
    });
    assert.equal(majOk.allowed, true);
    assert.equal(majOk.riskRule.sizeMultiplier, 1.0);
    assert.equal(majOk.riskRule.krutonsThreshold, 50);
    assert.equal(
      evaluateCellGate({
        strategy: 'scan_squeeze_vol_1d_125', tier: 'major', regime: 'ranging',
        krutonsScore: 49, globalKrutonsThreshold: 50, cellTable: loaded.table
      }).allowed,
      false
    );

    // mid:ranging: K>=55 allowed at 0.75x; K=54 blocked
    const midOk = evaluateCellGate({
      strategy: 'scan_squeeze_vol_1d_125', tier: 'mid', regime: 'ranging',
      krutonsScore: 55, globalKrutonsThreshold: 50, cellTable: loaded.table
    });
    assert.equal(midOk.allowed, true);
    assert.equal(midOk.riskRule.sizeMultiplier, 0.75);
    assert.equal(midOk.riskRule.krutonsThreshold, 55);
    assert.equal(
      evaluateCellGate({
        strategy: 'scan_squeeze_vol_1d_125', tier: 'mid', regime: 'ranging',
        krutonsScore: 54, globalKrutonsThreshold: 50, cellTable: loaded.table
      }).allowed,
      false
    );

    // low_cap:trending: K>=50 allowed at 1.0x (Stage F delegated wiring); K=49 blocked
    const lowTrendOk = evaluateCellGate({
      strategy: 'scan_squeeze_vol_1d_125', tier: 'low_cap', regime: 'trending',
      krutonsScore: 50, globalKrutonsThreshold: 50, cellTable: loaded.table
    });
    assert.equal(lowTrendOk.allowed, true);
    assert.equal(lowTrendOk.riskRule.sizeMultiplier, 1.0);
    assert.equal(lowTrendOk.riskRule.krutonsThreshold, 50);
    assert.equal(
      evaluateCellGate({
        strategy: 'scan_squeeze_vol_1d_125', tier: 'low_cap', regime: 'trending',
        krutonsScore: 49, globalKrutonsThreshold: 50, cellTable: loaded.table
      }).allowed,
      false
    );

    // Hard-blocked cells even at K=95
    for (const [tier, regime] of [
      ['low_cap', 'ranging'],
      ['major', 'trending'],
      ['mid', 'trending']
    ] as const) {
      assert.equal(
        evaluateCellGate({
          strategy: 'scan_squeeze_vol_1d_125', tier, regime,
          krutonsScore: 95, globalKrutonsThreshold: 50, cellTable: loaded.table
        }).allowed,
        false,
        `${tier}:${regime} must be hard-blocked`
      );
    }

    // Donchian strictly blocked in live table
    assert.equal(
      evaluateCellGate({
        strategy: 'don_r5_1d_20_10_bb_ema200', tier: 'major', regime: 'ranging',
        krutonsScore: 95, globalKrutonsThreshold: 50, cellTable: loaded.table
      }).allowed,
      false
    );
  });

  it('persists SQLite snapshots concurrently with unique temp files (no ENOENT race)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krutons-persist-race-'));
    const db1 = new PaperDatabase(tmpDir);
    const db2 = new PaperDatabase(tmpDir);
    await db1.init();
    await db2.init();
    try {
      db1.setJson('k1', { a: 1 });
      db2.setJson('k2', { b: 2 });
      db1.persistNow();
      db2.persistNow();
      const leftoverTmps = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp'));
      assert.equal(leftoverTmps.length, 0, 'no .tmp files should remain after persistNow()');
    } finally {
      db1.close();
      db2.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------- 11. Round 9 RS Rotation Live Wiring ----------

describe('11. Round 9 RS rotation live wiring (rs_r9_fix6_top2)', () => {
  it('loads exact rs_r9_fix6_top2 from JSON, allows mid/low_cap only, blocks major, and enforces BTC>SMA200', () => {
    const cfg = loadRsRotationConfig();
    assert.equal(cfg.id, 'rs_r9_fix6_top2');
    assert.equal(cfg.overallPassed, true);
    assert.deepEqual(cfg.allowedTiers.sort(), ['low_cap', 'mid']);
    assert.deepEqual(cfg.blockedTiers, ['major']);
    assert.equal(cfg.tierGates.major.allowed, false);
    assert.equal(cfg.tierGates.mid.allowed, true);
    assert.equal(cfg.tierGates.low_cap.allowed, true);

    const mkD1 = (start: number, step: number, len = 210): Candle[] =>
      Array.from({ length: len }, (_, i) => {
        const p = Math.max(1, start + i * step);
        return { time: 1_700_000_000 + i * 86_400, open: p, high: p * 1.02, low: p * 0.98, close: p, volume: 1000, closed: true };
      });

    // BTC <= SMA200 -> risk-off, zero targets
    const bear = selectRsTop2Targets({
      btcD1: mkD1(200, -0.5),
      liveBtcPrice: 80,
      candidates: [
        { symbol: 'MID1USDT', source: 'binance', d1Candles: mkD1(100, 1), livePrice: 340, quoteVolume24h: 20_000_000, spreadBps: 5 }
      ],
      config: cfg
    });
    assert.equal(bear.riskOn, false);
    assert.equal(bear.targets.length, 0);

    // BTC > SMA200 -> skips major even with highest return, selects Top-2 from mid/low_cap at 12.5% each
    const bull = selectRsTop2Targets({
      btcD1: mkD1(100, 0.5),
      liveBtcPrice: 220,
      candidates: [
        // Major tier (qv=$500M, sp=1bp, atr~4%) with huge +50% 14d return -> MUST be blocked
        { symbol: 'ETHUSDT', source: 'binance', d1Candles: mkD1(100, 0.2), livePrice: 210, quoteVolume24h: 500_000_000, spreadBps: 1 },
        // Mid tier (+30% 14d) -> #1 allowed
        { symbol: 'MID1USDT', source: 'binance', d1Candles: mkD1(100, 0), livePrice: 130, quoteVolume24h: 20_000_000, spreadBps: 5 },
        // Low-cap tier (+20% 14d) -> #2 allowed
        { symbol: 'LOW1USDT', source: 'binance', d1Candles: mkD1(100, 0), livePrice: 120, quoteVolume24h: 2_000_000, spreadBps: 12 },
        // Low-cap tier (+10% 14d) -> #3 excluded by Top-2 cap
        { symbol: 'LOW2USDT', source: 'binance', d1Candles: mkD1(100, 0), livePrice: 110, quoteVolume24h: 2_000_000, spreadBps: 12 }
      ],
      config: cfg
    });
    assert.equal(bull.riskOn, true);
    assert.deepEqual(bull.targets.map((t) => t.symbol), ['MID1USDT', 'LOW1USDT']);
    assert.ok(bull.targets.every((t) => t.slotAllocationPct === 12.5));
    assert.ok(bull.skippedByTier.some((s) => s.symbol === 'ETHUSDT' && s.tier === 'major'));
  });
});

// ---------- 12. Stage D VWAP Reclaim Live Wiring ----------

describe('12. Stage D VWAP reclaim live wiring (vwap_r7_reclaim_trail30_btc_up)', () => {
  it('loads strictly major:ranging, mid:ranging, low_cap:trending from Stage C at global K>=50 and blocks other 3 cells', () => {
    const cfg = loadVwapReclaimConfig();
    assert.equal(cfg.id, 'vwap_r7_reclaim_trail30_btc_up');
    assert.equal(cfg.overallPassed, true);
    assert.equal(cfg.krutonsThreshold, 50);
    assert.deepEqual(cfg.enabledCells.sort(), ['low_cap:trending', 'major:ranging', 'mid:ranging']);
    assert.deepEqual(cfg.blockedCells.sort(), ['low_cap:ranging', 'major:trending', 'mid:trending']);
    assert.equal(cfg.cellGates['major:ranging'].allowed, true);
    assert.equal(cfg.cellGates['mid:ranging'].allowed, true);
    assert.equal(cfg.cellGates['low_cap:trending'].allowed, true);
    assert.equal(cfg.cellGates['major:trending'].allowed, false);
    assert.equal(cfg.cellGates['mid:trending'].allowed, false);
    assert.equal(cfg.cellGates['low_cap:ranging'].allowed, false);

    // Exit check: trailing stop update & close < EMA20 exit
    const upD1: Candle[] = Array.from({ length: 40 }, (_, i) => {
      const p = 100 + i * 2;
      return { time: 1_700_000_000 + i * 86_400, open: p - 1, high: p + 2, low: p - 2, close: p, volume: 1000, closed: true };
    });
    const holdCheck = checkVwapReclaimExit({ livePrice: 185, stopPrice: 150, highestPrice: 190, d1Candles: upD1 });
    assert.equal(holdCheck.shouldExit, false);
    assert.ok(holdCheck.nextStopPrice > 150, 'trailing stop must ratchet upward');

    const stopCheck = checkVwapReclaimExit({ livePrice: 149, stopPrice: 150, highestPrice: 190, d1Candles: upD1 });
    assert.equal(stopCheck.shouldExit, true);
    assert.equal(stopCheck.reason, 'stop_loss');

    const emaExit = checkVwapReclaimExit({ livePrice: 120, stopPrice: 100, highestPrice: 180, d1Candles: upD1 });
    assert.equal(emaExit.shouldExit, true);
    assert.equal(emaExit.reason, 'trailing_stop');

    // Macro filter: BTC <= EMA50 blocks VWAP entry
    const bearBtc: Candle[] = Array.from({ length: 65 }, (_, i) => {
      const p = 200 - i * 1.5;
      return { time: 1_700_000_000 + i * 86_400, open: p, high: p + 1, low: p - 1, close: p, volume: 1000, closed: true };
    });
    const coinD1: Candle[] = Array.from({ length: 215 }, (_, i) => {
      const p = 100 + Math.sin(i / 5) * 3;
      return { time: 1_700_000_000 + i * 86_400, open: p, high: p + 2, low: p - 2, close: p, volume: 1000, closed: true };
    });
    const blocked = evaluateVwapReclaimEntry({
      d1Candles: coinD1,
      btcD1Candles: bearBtc,
      livePrice: 110,
      quoteVolume24h: 100_000_000,
      spreadBps: 4,
      indFallback: {
        price: 110, zScore: 0.8, rsi: 58, volumeSurge: 1.8, ema20: 102, ema50: 100, ema200: 99,
        atr: 3, atrPct: 2.7, bbUpper: 108, bbMiddle: 102, bbLower: 96, bbWidthPct: 11, vwap: 101,
        high20: 106, low20: 96, spreadBps: 4, quoteVolume24h: 100_000_000, priceChange24h: 4, trendSlopePct: 1
      },
      weights: DEFAULT_KRUTONS_WEIGHTS,
      config: cfg,
      globalKrutonsThreshold: 50
    });
    assert.equal(blocked.candidate, null);
    assert.equal(blocked.rejectReason, 'BTC daily close <= EMA50');
  });
});

// ---------- 13. Stage E Live-Parity Portfolio Simulator Controls ----------

describe('13. Stage E live-parity portfolio simulator', () => {
  it('enforces 5-concurrent cap, cash check, continuous MTM drawdown, daily loss pause, and 15% kill switch', () => {
    const startSec = 1_600_000_000;
    const mkBars = (prices: number[], vol = 1000): Candle[] =>
      prices.map((p, i) => ({
        time: startSec + i * 86_400,
        open: p,
        high: p * 1.02,
        low: p * 0.98,
        close: p,
        volume: vol,
        quoteVolume: p * vol,
        closed: true
      }));

    // Strong BTC bull so RS & VWAP stay risk-on
    const btcBars = mkBars(Array.from({ length: 280 }, (_, i) => 100 + i * 0.8), 10_000);
    // 8 coins with strong upward momentum -> tests 5-concurrent cap & cash check
    const mkBundle = (symbol: string, prices: number[], tier: 'major' | 'mid' | 'low_cap' = 'mid'): SimCoinBundle => {
      const d1 = mkBars(prices, 10_000);
      const barIdxByTime = new Map<number, number>();
      d1.forEach((b, i) => barIdxByTime.set(b.time, i));
      const tierByYm = new Map<string, 'major' | 'mid' | 'low_cap'>();
      for (const b of d1) tierByYm.set(new Date(b.time * 1000).toISOString().slice(0, 7), tier);
      return {
        symbol,
        venue: 'spot',
        isDelisted: false,
        d1,
        barIdxByTime,
        regimeByIdx: d1.map(() => 'ranging'),
        tierByYm,
        fundingDaily: new Map()
      };
    };

    const bullBundles: SimCoinBundle[] = Array.from({ length: 8 }, (_, k) =>
      mkBundle(`COIN${k}USDT`, Array.from({ length: 280 }, (_, i) => 50 + i * (0.3 + k * 0.05)))
    );

    const bullRes = runParityPortfolioSim({
      bundles: bullBundles,
      btcD1: btcBars,
      strategies: ['rs_r9_fix6_top2'],
      enforceKillSwitch: true
    });
    assert.ok(bullRes.maxConcurrentSeen <= 5, 'must never exceed 5 concurrent positions');
    assert.ok(bullRes.minCashSeen >= 0, 'cash must never go negative');

    // Sharp crash after entry -> MUST trigger 15% MTM drawdown kill switch!
    const crashPrices = Array.from({ length: 280 }, (_, i) => {
      if (i < 220) return 100 + i * 0.4;
      if (i < 235) return 188 + (i - 220) * 4; // surge to top RS
      return Math.max(10, 248 - (i - 235) * 40); // abrupt >80% crash while held
    });
    const crashBundles = [
      mkBundle('CRASH1USDT', crashPrices, 'low_cap'),
      mkBundle('CRASH2USDT', crashPrices, 'mid')
    ];
    const crashRes = runParityPortfolioSim({
      bundles: crashBundles,
      btcD1: btcBars,
      strategies: ['rs_r9_fix6_top2'],
      enforceKillSwitch: true
    });
    assert.equal(crashRes.killSwitchTriggered, true, '15% MTM drawdown kill switch must trigger on crash');
    assert.ok(crashRes.killSwitchDdPct !== null && crashRes.killSwitchDdPct >= 15);
    assert.ok(crashRes.maxMarkToMarketDdPct >= 15);
    assert.ok(crashRes.trades.some((t) => t.exitReason === 'kill_switch'), 'open positions must liquidate on kill switch');
    assert.ok(crashRes.minCashSeen >= 0);

    // Stage F: 30d correlation guard blocks identical twin (>0.80 corr) and K-gating blocks K=40
    const twinA = mkBundle('TWINAUSDT', Array.from({ length: 280 }, (_, i) => 50 + i * 0.4 + Math.sin(i / 2) * 3), 'low_cap');
    const twinB = mkBundle('TWINBUSDT', Array.from({ length: 280 }, (_, i) => 50 + i * 0.4 + Math.sin(i / 2) * 3), 'low_cap');
    const kBlocked = runParityPortfolioSim({
      bundles: [twinA, twinB],
      btcD1: btcBars,
      strategies: ['vwap_r7_reclaim_trail30_btc_up'],
      useCorrelationGuard: true,
      enforceKrutons: true,
      krutonsLookup: () => 40, // below 50 -> must block
      enforceKillSwitch: false
    });
    assert.equal(kBlocked.trades.length, 0, 'K=40 must block all entries when enforceKrutons=true');
  });
});

// =====================================================================
// Suite 14: Stage G — Immutable Callout / Indication Layer
// =====================================================================

describe('Stage G — Immutable callout / indication layer', () => {
  const sampleKrutons = {
    total: 68.5,
    tier: 'High' as const,
    components: {
      meanReversion: 55,
      momentumTrend: 78,
      volumeSurge: 72,
      volatilityRegime: 64,
      liquidity: 75
    },
    weightsUsed: { ...DEFAULT_KRUTONS_WEIGHTS }
  };

  it('loads real cell backtest expectancies from persisted research JSON files', () => {
    const lookup = loadCellBacktestLookup(process.cwd());
    assert.equal(lookup.scan_squeeze_vol_1d_125?.['major:ranging']?.expectancyPct, 2.327);
    assert.equal(lookup.scan_squeeze_vol_1d_125?.['major:ranging']?.source, 'stage35_2018_2026');
    assert.equal(lookup.scan_squeeze_vol_1d_125?.['mid:ranging']?.expectancyPct, 4.271);
    assert.equal(lookup.vwap_r7_reclaim_trail30_btc_up?.['major:ranging']?.expectancyPct, 11.393);
    assert.equal(lookup.vwap_r7_reclaim_trail30_btc_up?.['major:ranging']?.source, 'stage_c_611');
    assert.equal(lookup.vwap_r7_reclaim_trail30_btc_up?.['mid:ranging']?.expectancyPct, 4.883);
    assert.equal(lookup.vwap_r7_reclaim_trail30_btc_up?.['low_cap:trending']?.expectancyPct, 3.686);
    assert.equal(lookup.rs_r9_fix6_top2?.['mid:ranging']?.expectancyPct, 8.144);
    assert.equal(lookup.rs_r9_fix6_top2?.['major:ranging']?.expectancyPct, 1.566);
    assert.equal(lookup.rs_r9_fix6_top2?.['major:ranging']?.verdict, 'FAIL');
  });

  it('enforces SQLite-level immutability on callouts and callout_outcomes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krutons-callouts-test-'));
    const db = new PaperDatabase(tmpDir);
    await db.init();
    try {
      const tracker = new CalloutTracker(db, () => DEFAULT_RISK_SETTINGS, { dedupWindowMs: 0 });
      tracker.init();

      const c = tracker.recordCallout({
        symbol: 'SOLUSDT',
        source: 'binance',
        tier: 'major',
        regime: 'ranging',
        rawRegime: 'ranging',
        strategy: 'vwap_r7_reclaim_trail30_btc_up',
        direction: 'long',
        entryPrice: 100,
        stopPrice: 95,
        targetPrice: 115,
        timestamp: 1_700_000_000_000,
        krutons: sampleKrutons,
        executionStatus: 'fired',
        reasoning: 'test callout'
      });
      assert.ok(c !== null);
      assert.equal(c.cell, 'major:ranging');
      assert.equal(c.cellBacktestExpectancyPct, 11.393);
      assert.equal(c.krutonsComponents.momentumTrend, 78);

      // SQLite triggers must reject UPDATE and DELETE on callouts
      assert.throws(() => db.execRawSqlForTest(`UPDATE callouts SET symbol = 'XRPUSDT' WHERE id = '${c.id}'`), /immutable/);
      assert.throws(() => db.execRawSqlForTest(`DELETE FROM callouts WHERE id = '${c.id}'`), /immutable/);

      // Resolve via target hit
      const resolved = tracker.onPriceTick('SOLUSDT', 'binance', 116, 1_700_000_000_000 + 3_600_000 * 5);
      assert.equal(resolved.length, 1);
      assert.equal(resolved[0].status, 'target_hit');
      assert.equal(resolved[0].grossReturnPct, 16);
      assert.equal(resolved[0].netReturnPct, 15.6); // 16% - 0.40% round-trip friction
      assert.equal(resolved[0].hitR, 3.2);

      // SQLite triggers must reject UPDATE and DELETE on callout_outcomes
      assert.throws(
        () => db.execRawSqlForTest(`UPDATE callout_outcomes SET status = 'stopped' WHERE callout_id = '${c.id}'`),
        /immutable/
      );
      assert.throws(
        () => db.execRawSqlForTest(`DELETE FROM callout_outcomes WHERE callout_id = '${c.id}'`),
        /immutable/
      );

      // Duplicate outcome write is silently ignored
      assert.equal(db.insertCalloutOutcomeImmutable({ ...resolved[0], status: 'stopped' }), false);

      // Bot wallet & trades remain untouched (empty)
      assert.equal(db.loadTrades(10).length, 0);
      assert.equal(db.loadPositions().length, 0);
      assert.equal(db.getWallet(), null);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('tracks fired + blocked callouts, dedups open duplicates, resolves stopped/expired, and computes strategy × cell accuracy', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krutons-callouts-acc-'));
    const db = new PaperDatabase(tmpDir);
    await db.init();
    try {
      const tracker = new CalloutTracker(db, () => DEFAULT_RISK_SETTINGS, { dedupWindowMs: 6 * 3_600_000 });
      tracker.init();
      const t0 = 1_700_000_000_000;

      // 1) Fired VWAP major:ranging -> target_hit (+10% gross, +9.6% net)
      const c1 = tracker.recordCallout({
        symbol: 'BTCUSDT',
        source: 'binance',
        tier: 'major',
        regime: 'ranging',
        rawRegime: 'ranging',
        strategy: 'vwap_r7_reclaim_trail30_btc_up',
        direction: 'long',
        entryPrice: 100,
        stopPrice: 95,
        targetPrice: 110,
        timestamp: t0,
        krutons: sampleKrutons,
        executionStatus: 'fired',
        reasoning: 'fired #1'
      });
      assert.ok(c1);

      // Duplicate while open must be skipped
      const dup = tracker.recordCallout({
        symbol: 'BTCUSDT',
        source: 'binance',
        tier: 'major',
        regime: 'ranging',
        rawRegime: 'ranging',
        strategy: 'vwap_r7_reclaim_trail30_btc_up',
        direction: 'long',
        entryPrice: 101,
        stopPrice: 96,
        targetPrice: 111,
        timestamp: t0 + 60_000,
        krutons: sampleKrutons,
        executionStatus: 'fired',
        reasoning: 'duplicate'
      });
      assert.equal(dup, null);

      // 2) Blocked _125 low_cap:ranging -> stopped (-5% gross, -5.4% net)
      const c2 = tracker.recordCallout({
        symbol: 'PEPEUSDT',
        source: 'binance',
        tier: 'low_cap',
        regime: 'ranging',
        rawRegime: 'ranging',
        strategy: 'scan_squeeze_vol_1d_125',
        direction: 'long',
        entryPrice: 100,
        stopPrice: 95,
        targetPrice: 112,
        timestamp: t0,
        krutons: sampleKrutons,
        executionStatus: 'blocked',
        blockReason: 'Stage 3.5 cell gate: low_cap:ranging HARD-BLOCKED',
        reasoning: 'blocked cell test'
      });
      assert.ok(c2);
      assert.equal(c2.executionStatus, 'blocked');
      assert.equal(c2.cellBacktestExpectancyPct, -0.275);

      // 3) Fired RS mid:ranging (stop=0, target=0) -> expires at 168h
      const c3 = tracker.recordCallout({
        symbol: 'AVAXUSDT',
        source: 'binance',
        tier: 'mid',
        regime: 'ranging',
        rawRegime: 'trending_up',
        strategy: 'rs_r9_fix6_top2',
        direction: 'long',
        entryPrice: 50,
        stopPrice: 0,
        targetPrice: 0,
        timestamp: t0,
        krutons: sampleKrutons,
        executionStatus: 'fired',
        reasoning: 'rs weekly test'
      });
      assert.ok(c3);
      assert.equal(c3.horizonHours, 168);

      // Resolve c1 (target_hit) and c2 (stopped)
      tracker.onPriceTick('BTCUSDT', 'binance', 110, t0 + 4 * 3_600_000);
      tracker.onPriceTick('PEPEUSDT', 'binance', 94, t0 + 2 * 3_600_000);
      // Intra-week tick on RS should NOT hit stop or target
      assert.equal(tracker.onPriceTick('AVAXUSDT', 'binance', 40, t0 + 24 * 3_600_000).length, 0);
      // Expire RS after 168h
      const exp = tracker.resolveExpired(t0 + 169 * 3_600_000, () => 52);
      assert.equal(exp.length, 1);
      assert.equal(exp[0].status, 'expired');
      assert.equal(exp[0].grossReturnPct, 4);
      assert.equal(exp[0].netReturnPct, 3.6);
      assert.equal(exp[0].hitR, null);
      assert.equal(exp[0].maePct, -20);

      // Add one open callout to verify openCount & filtering
      const c4 = tracker.recordCallout({
        symbol: 'ETHUSDT',
        source: 'binance',
        tier: 'major',
        regime: 'ranging',
        rawRegime: 'ranging',
        strategy: 'vwap_r7_reclaim_trail30_btc_up',
        direction: 'long',
        entryPrice: 3000,
        stopPrice: 2850,
        targetPrice: 3300,
        timestamp: t0 + 10 * 3_600_000,
        krutons: sampleKrutons,
        executionStatus: 'blocked',
        blockReason: 'Planner slot capped',
        reasoning: 'open blocked'
      });
      assert.ok(c4);

      const listBlocked = tracker.listCallouts({ executionStatus: 'blocked' });
      assert.equal(listBlocked.total, 2);
      const listOpen = tracker.listCallouts({ status: 'open' });
      assert.equal(listOpen.total, 1);
      assert.equal(listOpen.callouts[0].callout.symbol, 'ETHUSDT');

      const acc = tracker.computeAccuracyReport();
      assert.equal(acc.paperOnly, true);
      assert.equal(acc.totals.totalCallouts, 4);
      assert.equal(acc.totals.firedCount, 2);
      assert.equal(acc.totals.blockedCount, 2);
      assert.equal(acc.totals.openCount, 1);
      assert.equal(acc.totals.resolvedCount, 3);
      assert.equal(acc.totals.targetHitCount, 1);
      assert.equal(acc.totals.stoppedCount, 1);
      assert.equal(acc.totals.expiredCount, 1);
      assert.equal(acc.totals.hitRatePct, 33.33);
      assert.equal(acc.totals.winRatePct, 66.67);
      // mean net = (9.6 - 6.4 + 3.6) / 3 = 6.8 / 3 = 2.267%
      assert.equal(acc.totals.expectancyNetPct, 2.267);

      const vwapBucket = acc.byStrategyCell.find(
        (b) => b.strategy === 'vwap_r7_reclaim_trail30_btc_up' && b.cell === 'major:ranging'
      );
      assert.ok(vwapBucket);
      assert.equal(vwapBucket.totalCallouts, 2);
      assert.equal(vwapBucket.firedCount, 1);
      assert.equal(vwapBucket.blockedCount, 1);
      assert.equal(vwapBucket.openCount, 1);
      assert.equal(vwapBucket.resolvedCount, 1);
      assert.equal(vwapBucket.hitRatePct, 100);
      assert.equal(vwapBucket.expectancyNetPct, 9.6);
      assert.equal(vwapBucket.cellBacktestExpectancyPct, 11.393);

      // Restart tracker against same DB — open callout must reload cleanly
      const tracker2 = new CalloutTracker(db, () => DEFAULT_RISK_SETTINGS, { dedupWindowMs: 6 * 3_600_000 });
      tracker2.init();
      assert.equal(tracker2.getOpenCount(), 1);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// =====================================================================
// Suite 15: Stage I — Execution Quality Guard (LOG-ONLY, separate from Krutons)
// =====================================================================

describe('Stage I — Execution Quality Guard (LOG-ONLY)', () => {
  const mkBook = (params: {
    symbol?: string;
    spreadBps: number;
    askLevels: Array<{ price: number; qty: number }>;
    bidLevels: Array<{ price: number; qty: number }>;
    ts?: number;
  }): OrderBookSnapshot => {
    const mid = 100;
    const half = (params.spreadBps / 10_000) * mid / 2;
    return {
      symbol: params.symbol ?? 'BTCUSDT',
      source: 'binance',
      ts: params.ts ?? 1_700_000_000_000,
      bid: mid - half,
      ask: mid + half,
      mid,
      spreadBps: params.spreadBps,
      bids: params.bidLevels,
      asks: params.askLevels,
      bidDepth: computeDepthBands(params.bidLevels, mid, 'bid'),
      askDepth: computeDepthBands(params.askLevels, mid, 'ask'),
      dataSource: 'live_book'
    };
  };

  it('computes 10/25/50 bps depth bands and multi-level walk-the-book VWAP fill cost', () => {
    const mid = 100;
    const asks = [
      { price: 100.05, qty: 10 }, // +5 bps, $1,000.50
      { price: 100.20, qty: 20 }, // +20 bps, $2,004.00
      { price: 100.40, qty: 30 }, // +40 bps, $3,012.00
      { price: 100.80, qty: 50 }  // +80 bps (outside 50 bps)
    ];
    const bands = computeDepthBands(asks, mid, 'ask');
    assert.equal(bands.bps10, 1000.5);
    assert.equal(bands.bps25, 3004.5);
    assert.equal(bands.bps50, 6016.5);

    const walk = walkTheBookVwap(asks, mid, 'long', 2000.5);
    assert.equal(walk.depthFilledFully, true);
    assert.equal(walk.levelsUsed, 2);
    assert.ok(walk.vwapFillPrice !== null && walk.vwapFillPrice > 100.05 && walk.vwapFillPrice < 100.20);
    assert.ok(walk.estOneWayCostBps !== null && walk.estOneWayCostBps > 5 && walk.estOneWayCostBps < 20);
  });

  it('clears tight deep books, rejects >20 bps spread / <5x depth / high cost, and defers >3x spread shock', () => {
    const now = 1_700_000_000_000;
    const deepAsks = [{ price: 100.02, qty: 100 }]; // $10,002 inside 10 bps
    const deepBids = [{ price: 99.98, qty: 100 }];
    const tightHist = [
      { ts: now - 60_000, spreadBps: 2 },
      { ts: now - 120_000, spreadBps: 2 },
      { ts: now - 180_000, spreadBps: 2 }
    ];

    const clear = evaluateExecutionGuard({
      symbol: 'BTCUSDT',
      side: 'long',
      orderNotionalUsd: 1000,
      snapshot: mkBook({ spreadBps: 4, askLevels: deepAsks, bidLevels: deepBids, ts: now }),
      trailingSpreadHistory: tightHist,
      nowMs: now,
      // Crowded long flag must NOT alter verdict!
      crowdingInput: { funding24hCumPct: 0.12, fundingPercentile90d: 96, oiChange24hPct: 14 }
    });
    assert.equal(clear.verdict, 'clear');
    assert.equal(clear.logOnly, true);
    assert.equal(clear.crowding.crowded, true);
    assert.equal(clear.crowding.status, 'crowded');
    assert.equal(clear.deferWindowMs, EXECUTION_GUARD_CONFIG.deferWindowMs);

    // Wide spread > 20 bps -> rejected
    const wide = evaluateExecutionGuard({
      symbol: 'DIAUSDT',
      side: 'long',
      orderNotionalUsd: 1000,
      snapshot: mkBook({ spreadBps: 24, askLevels: deepAsks, bidLevels: deepBids, ts: now }),
      trailingSpreadHistory: tightHist,
      nowMs: now
    });
    assert.equal(wide.verdict, 'rejected');
    assert.ok(wide.reasons.some((r) => r.includes('Spread 24.0 bps')));

    // Spread shock > 3x trailing 30m median (8 bps vs 2 bps = 4x) -> deferred
    const shock = evaluateExecutionGuard({
      symbol: 'SOLUSDT',
      side: 'long',
      orderNotionalUsd: 1000,
      snapshot: mkBook({ spreadBps: 8, askLevels: deepAsks, bidLevels: deepBids, ts: now }),
      trailingSpreadHistory: tightHist,
      nowMs: now
    });
    assert.equal(shock.verdict, 'deferred');
    assert.equal(shock.spreadShockMult, 4);

    // Thin opposite depth < 5x order ($3,000 < $5,000) -> rejected
    const thin = evaluateExecutionGuard({
      symbol: 'THINUSDT',
      side: 'long',
      orderNotionalUsd: 1000,
      snapshot: mkBook({
        spreadBps: 4,
        askLevels: [{ price: 100.02, qty: 30 }],
        bidLevels: deepBids,
        ts: now
      }),
      trailingSpreadHistory: tightHist,
      nowMs: now
    });
    assert.equal(thin.verdict, 'rejected');
    assert.ok(thin.reasons.some((r) => r.includes('< 5x order')));

    // High one-way walk-the-book cost (> 25 bps) -> rejected even with enough 50 bps depth
    const costly = evaluateExecutionGuard({
      symbol: 'SWEEPUSDT',
      side: 'long',
      orderNotionalUsd: 1000,
      snapshot: mkBook({
        spreadBps: 4,
        askLevels: [
          { price: 100.02, qty: 1 },
          { price: 100.40, qty: 60 } // $6,024 at +40 bps
        ],
        bidLevels: deepBids,
        ts: now
      }),
      trailingSpreadHistory: tightHist,
      nowMs: now
    });
    assert.equal(costly.verdict, 'rejected');
    assert.ok(costly.reasons.some((r) => r.includes('Est one-way cost')));

    // Missing book -> deferred (up to 5 min)
    const miss = evaluateExecutionGuard({
      symbol: 'NEWUSDT',
      side: 'long',
      orderNotionalUsd: 1000,
      snapshot: null,
      trailingSpreadHistory: [],
      nowMs: now
    });
    assert.equal(miss.verdict, 'deferred');
    assert.equal(miss.dataSource, 'missing');

    // Protective exits MUST NEVER be deferred or rejected
    const exitGuard = evaluateProtectiveExitGuard();
    assert.equal(exitGuard.verdict, 'clear');
    assert.equal(exitGuard.neverDeferred, true);

    // Unavailable funding/OI marks crowding unavailable (never invented)
    const unavailCrowd = evaluateCrowdingFlag({ side: 'long', bookImbalance50bps: 0.25 });
    assert.equal(unavailCrowd.status, 'unavailable');
    assert.equal(unavailCrowd.crowded, false);
  });

  it('parses both legacy ±1% and upgraded 10/25/50 bps collector snapshots and persists guard on callouts', async () => {
    const legacy = parseCollectorSnapshotLine(
      JSON.stringify({
        ts: '2026-12-24T02:01:30.728Z',
        symbol: 'DIAUSDT',
        bid: 0.2376,
        ask: 0.2381,
        mid: 0.23785,
        spreadBps: 21.02,
        bidDepth1PctUsd: 2836.47,
        askDepth1PctUsd: 2855.39,
        depth1PctUsd: 5691.87
      })
    );
    assert.ok(legacy);
    assert.equal(legacy.bidDepth, null);
    assert.equal(legacy.legacyAskDepth1PctUsd, 2855.39);

    const upgraded = parseCollectorSnapshotLine(
      JSON.stringify({
        ts: '2026-12-24T02:50:00.000Z',
        symbol: 'BTCUSDT',
        bid: 100,
        ask: 100.02,
        mid: 100.01,
        spreadBps: 2.0,
        bidDepth10BpsUsd: 50000,
        bidDepth25BpsUsd: 120000,
        bidDepth50BpsUsd: 250000,
        askDepth10BpsUsd: 45000,
        askDepth25BpsUsd: 110000,
        askDepth50BpsUsd: 230000,
        bids: [[100, 500]],
        asks: [[100.02, 450]]
      })
    );
    assert.ok(upgraded);
    assert.equal(upgraded.askDepth?.bps50, 230000);
    assert.equal(upgraded.asks.length, 1);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krutons-guard-callout-'));
    const db = new PaperDatabase(tmpDir);
    await db.init();
    try {
      const tracker = new CalloutTracker(db, () => DEFAULT_RISK_SETTINGS, { dedupWindowMs: 0 });
      tracker.init();
      const guard = evaluateExecutionGuard({
        symbol: 'BTCUSDT',
        side: 'long',
        orderNotionalUsd: 1000,
        snapshot: upgraded,
        trailingSpreadHistory: []
      });
      const rec = tracker.recordCallout({
        symbol: 'BTCUSDT',
        source: 'binance',
        tier: 'major',
        regime: 'ranging',
        rawRegime: 'ranging',
        strategy: 'vwap_r7_reclaim_trail30_btc_up',
        direction: 'long',
        entryPrice: 100.01,
        stopPrice: 95,
        targetPrice: 115,
        krutons: {
          total: 66,
          tier: 'High',
          components: { meanReversion: 50, momentumTrend: 70, volumeSurge: 75, volatilityRegime: 60, liquidity: 80 },
          weightsUsed: { ...DEFAULT_KRUTONS_WEIGHTS }
        },
        executionStatus: 'fired',
        reasoning: 'vwap guard test',
        guard
      });
      assert.ok(rec);
      assert.equal(rec.guard?.verdict, 'clear');
      assert.equal(rec.guard?.logOnly, true);
      const reloaded = tracker.getCalloutById(rec.id);
      assert.equal(reloaded?.callout.guard?.spreadBps, 2);
      assert.equal(reloaded?.callout.guard?.oppositeDepth50BpsUsd, 230000);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// =====================================================================
// Suite 16: Stage J — Dot's Frozen Stressed-Risk Portfolio Budget Sizing
// =====================================================================

describe('Stage J — Stressed-risk portfolio budget sizing', () => {
  it('reduces position size under 0.5% stressed risk (Arm B) and enforces shared 2.0% portfolio budget (Arm C)', () => {
    const startSec = 1_600_000_000;
    const mkBars = (prices: number[], vol = 10_000): Candle[] =>
      prices.map((p, i) => ({
        time: startSec + i * 86_400,
        open: p,
        high: p * 1.02,
        low: p * 0.98,
        close: p,
        volume: vol,
        quoteVolume: p * vol,
        closed: true
      }));
    const btcBars = mkBars(Array.from({ length: 280 }, (_, i) => 100 + i * 0.8), 50_000);
    const mkBundle = (symbol: string, seedOffset: number): SimCoinBundle => {
      const prices = Array.from({ length: 280 }, (_, i) => {
        if (i >= 230 && i <= 239) return 100 + 229 * 0.25 - 6; // below 20d VWAP before reclaim
        if (i >= 240 && i <= 255) return 100 + 240 * 0.25 + 6 + (i - 240) * 0.4; // clean reclaim + hold above EMA20/50
        if (i >= 256) return 100 + 240 * 0.25 - 10; // exit cleanly below EMA20 so trade closes
        return 100 + i * 0.25 + Math.sin(i + seedOffset) * 0.5;
      });
      const d1 = mkBars(prices, 10_000);
      // Give entry bar high volume so VWAP reclaim triggers cleanly
      d1[240].volume = 50_000;
      const barIdxByTime = new Map<number, number>();
      d1.forEach((b, i) => barIdxByTime.set(b.time, i));
      const tierByYm = new Map<string, 'major' | 'mid' | 'low_cap'>();
      for (const b of d1) tierByYm.set(new Date(b.time * 1000).toISOString().slice(0, 7), 'mid');
      return {
        symbol,
        venue: 'spot',
        isDelisted: false,
        d1,
        barIdxByTime,
        regimeByIdx: d1.map(() => 'ranging'),
        tierByYm,
        fundingDaily: new Map()
      };
    };

    const bundles = Array.from({ length: 5 }, (_, k) => mkBundle(`SJ${k}USDT`, k * 1.7));

    const armA = runParityPortfolioSim({
      bundles,
      btcD1: btcBars,
      strategies: ['vwap_r7_reclaim_trail30_btc_up'],
      sizingMode: 'existing',
      enforceKillSwitch: false
    });
    const armB = runParityPortfolioSim({
      bundles,
      btcD1: btcBars,
      strategies: ['vwap_r7_reclaim_trail30_btc_up'],
      sizingMode: 'stressed_0_5',
      enforceKillSwitch: false
    });
    const armC = runParityPortfolioSim({
      bundles,
      btcD1: btcBars,
      strategies: ['vwap_r7_reclaim_trail30_btc_up'],
      sizingMode: 'stressed_0_5_budget_2',
      enforceKillSwitch: false
    });

    assert.ok(armA.trades.length > 0, 'fixture should trigger VWAP entries');
    // Arm B stressed risk sizing must take strictly smaller average notional & capital utilization than Arm A
    assert.ok(
      armB.avgCapitalUtilizationPct <= armA.avgCapitalUtilizationPct,
      `Arm B util (${armB.avgCapitalUtilizationPct}%) must be <= Arm A (${armA.avgCapitalUtilizationPct}%)`
    );
    // Arm C shared 2% portfolio stressed risk budget must never exceed ~2.0% + tiny mark drift at open
    assert.ok(
      armC.avgOpenStressedRiskPct <= armB.avgOpenStressedRiskPct + 0.01,
      `Arm C open stressed risk (${armC.avgOpenStressedRiskPct}%) must be <= Arm B (${armB.avgOpenStressedRiskPct}%)`
    );
    assert.equal(typeof armC.skippedByRiskBudget, 'number');
  });
});

// =====================================================================
// Suite 17: Stage L — Pump Exhaustion Short (15m) Locked Spec
// =====================================================================

describe('Stage L — Pump Exhaustion Short (15m)', () => {
  const bar = (t: number, o: number, h: number, l: number, c: number, qv = 1000, tbqv = 400): Candle15m => ({
    time: t, open: o, high: h, low: l, close: c, volume: 100, quoteVolume: qv, takerBuyQuoteVolume: tbqv, closed: true
  });

  it('enforces exact 3-signal locked entry rules (pump >=15%, failed high + >=35% retrace > prevClose, takerBuy <=45%)', () => {
    const prev = bar(0, 100, 101, 99, 100);
    const pumpOk = bar(900, 100, 122, 100, 116); // +16%
    const pumpLow = bar(900, 100, 115, 100, 114); // +14% -> fails
    assert.equal(isQualifyingPump15m(pumpOk, prev), true);
    assert.equal(isQualifyingPump15m(pumpLow, prev), false);

    // Gain = 16; 35% retrace = 116 - 5.6 = 110.4
    const eGood = bar(1800, 116, 121, 109, 110, 1000, 440); // high 121 <= 122, retrace 37.5%, >100, taker 44% <= 45%
    assert.equal(evaluatePumpConfirmationE(pumpOk, prev, eGood).confirmed, true);

    const eNewHigh = bar(1800, 116, 122.1, 109, 110, 1000, 400); // high > pump high -> fail
    assert.equal(evaluatePumpConfirmationE(pumpOk, prev, eNewHigh).confirmed, false);

    const eWeakRetrace = bar(1800, 116, 121, 111, 112, 1000, 400); // 25% retrace < 35% -> fail
    assert.equal(evaluatePumpConfirmationE(pumpOk, prev, eWeakRetrace).confirmed, false);

    const eBelowPrev = bar(1800, 116, 121, 98, 99, 1000, 400); // <= prevClose -> fail
    assert.equal(evaluatePumpConfirmationE(pumpOk, prev, eBelowPrev).confirmed, false);

    const eHighBuyFlow = bar(1800, 116, 121, 109, 110, 1000, 460); // 46% > 45% -> fail
    assert.equal(evaluatePumpConfirmationE(pumpOk, prev, eHighBuyFlow).confirmed, false);
  });

  it('computes stop/target strictly, skips invalid entries, models same-bar stop-first, gap-through stops, and 8-bar time stop', () => {
    const lv = computePumpShortLevels(110, 122, 4); // stop = 122 + 1 = 123, stopDist = 13, target = 110 - 19.5 = 90.5
    assert.equal(lv.valid, true);
    assert.equal(lv.stopPrice, 123);
    assert.equal(lv.targetPrice, 90.5);

    // Invalid entry >= stop -> skipped
    assert.equal(computePumpShortLevels(124, 122, 4).valid, false);

    // Same-bar stop + target => STOP FIRST
    const bothHit = resolvePumpShortOnBars({
      rawEntryPrice: 110,
      stopPrice: 123,
      targetPrice: 90.5,
      forwardBars: [{ time: 2700, open: 110, high: 125, low: 88, close: 100 }],
      maxBars: 8
    });
    assert.equal(bothHit?.exitReason, 'stop_loss');
    assert.equal(bothHit?.sameBarBothHit, true);
    assert.equal(bothHit?.rawExitPrice, 123);

    // Gap-through stop (open > stop) fills at OPEN (worse than stop!)
    const gap = resolvePumpShortOnBars({
      rawEntryPrice: 110,
      stopPrice: 123,
      targetPrice: 90.5,
      forwardBars: [{ time: 2700, open: 130, high: 132, low: 128, close: 129 }],
      maxBars: 8
    });
    assert.equal(gap?.exitReason, 'stop_loss');
    assert.equal(gap?.gapThroughStop, true);
    assert.equal(gap?.rawExitPrice, 130);
    assert.ok((gap?.netReturnPct ?? 0) < (bothHit?.netReturnPct ?? 0));

    // Time stop after 8 bars if neither hits
    const flatBars = Array.from({ length: 10 }, (_, i) => ({
      time: 2700 + i * 900, open: 110, high: 112, low: 108, close: 105
    }));
    const ts = resolvePumpShortOnBars({
      rawEntryPrice: 110,
      stopPrice: 123,
      targetPrice: 90.5,
      forwardBars: flatBars,
      maxBars: 8
    });
    assert.equal(ts?.exitReason, 'time_stop');
    assert.equal(ts?.barsHeld, 8);
    assert.equal(ts?.rawExitPrice, 105);
  });

  it('Stage N long continuation enforces Low(P)-0.25*ATR stop, gap-through worse fill, and 8-bar time stop', () => {
    const gapRes = resolveLongContinuation15m({
      pumpLow: 100,
      atr14BeforeP: 4, // stop = 99
      bars8: [{ time: 900, open: 115, high: 116, low: 114, close: 115 }, { time: 1800, open: 95, high: 96, low: 94, close: 95 }]
    });
    assert.equal(gapRes?.valid, true);
    assert.equal(gapRes?.stopPrice, 99);
    assert.equal(gapRes?.exitReason, 'stop_loss');
    assert.equal(gapRes?.gapThroughStop, true);
    assert.equal(gapRes?.rawExitPrice, 95);

    const flat8 = Array.from({ length: 8 }, (_, i) => ({
      time: 900 + i * 900, open: 115, high: 118, low: 112, close: 120
    }));
    const timeRes = resolveLongContinuation15m({ pumpLow: 100, atr14BeforeP: 4, bars8: flat8 });
    assert.equal(timeRes?.exitReason, 'time_stop');
    assert.equal(timeRes?.barsHeld, 8);
    assert.equal(timeRes?.rawExitPrice, 120);
    assert.ok((timeRes?.netReturnPct ?? 0) > 3.5 && (timeRes?.netReturnPct ?? 0) < 4.5);
  });
});

// =====================================================================
// Suite 18 — Stage O Frozen Forward Validation (24h + Matched Benchmark)
// =====================================================================
describe('18. Stage O frozen forward validation harness', () => {
  const sampleK = {
    total: 76.2,
    tier: 'High' as const,
    components: {
      meanReversion: 55,
      momentumTrend: 80,
      volumeSurge: 72,
      volatilityRegime: 84,
      liquidity: 90
    },
    weightsUsed: { ...DEFAULT_KRUTONS_WEIGHTS }
  };

  it('verifies all 8 frozen SHA-256 hashes match disk verbatim', () => {
    const rep = verifyFreezeIntegrity(process.cwd());
    assert.equal(rep.checkedCount, 8);
    assert.equal(rep.intact, true, `Mismatches: ${rep.mismatches.join(', ')}`);
    assert.equal(rep.mismatches.length, 0);
  });

  it('selects contemporaneous matched benchmark peers by exact tier, liquidity band, and direction with zero lookahead', () => {
    const pubLiq = buildCalloutLiquiditySnapshot({ spreadBps: 4, depth1PctUsd: 250_000, quoteVolume24h: 80_000_000, capturedAt: 1_700_000_000_000 });
    assert.equal(pubLiq.liquidityBand, 'tight');
    assert.equal(classifyLiquidityBand(12, 40_000), 'normal');
    assert.equal(classifyLiquidityBand(25, 10_000), 'wide');
    assert.equal(classifyLiquidityBand(null, null), 'unknown');

    const callout = {
      id: 'co-test-1',
      symbol: 'ETHUSDT',
      source: 'binance' as const,
      tier: 'major' as const,
      regime: 'ranging' as const,
      rawRegime: 'ranging' as const,
      cell: 'major:ranging',
      strategy: 'vwap_r7_reclaim_trail30_btc_up' as const,
      direction: 'long' as const,
      entryPrice: 3000,
      stopPrice: 2900,
      targetPrice: 3300,
      timestamp: 1_700_000_000_000,
      krutonsTotal: 76.2,
      krutonsTier: 'High' as const,
      krutonsComponents: sampleK.components,
      cellBacktestExpectancyPct: 11.393,
      cellBacktestSource: 'stage_c_611',
      cellBacktestTrades: 50,
      cellBacktestVerdict: 'PASS',
      executionStatus: 'fired' as const,
      blockReason: null,
      horizonHours: 720,
      expiresAt: 1_700_000_000_000 + 720 * 3_600_000,
      reasoning: 'test',
      publishedLiquidity: pubLiq
    };

    const bench = selectMatchedBenchmarkCoins(callout, [
      // Self (must be excluded)
      { symbol: 'ETHUSDT', source: 'binance', tier: 'major', direction: 'long', pubPrice: 3000, spreadBps: 4, depth1PctUsd: 250_000, quoteVolume24h: 80_000_000, fresh: true },
      // Exact match #1
      { symbol: 'BTCUSDT', source: 'binance', tier: 'major', direction: 'long', pubPrice: 60000, spreadBps: 1.5, depth1PctUsd: 5_000_000, quoteVolume24h: 1_000_000_000, fresh: true },
      // Exact match #2
      { symbol: 'SOLUSDT', source: 'binance', tier: 'major', direction: 'long', pubPrice: 150, spreadBps: 3.0, depth1PctUsd: 300_000, quoteVolume24h: 200_000_000, fresh: true },
      // Wrong direction
      { symbol: 'BNBUSDT', source: 'binance', tier: 'major', direction: 'short', pubPrice: 500, spreadBps: 2.0, depth1PctUsd: 400_000, quoteVolume24h: 150_000_000, fresh: true },
      // Wrong tier
      { symbol: 'MIDUSDT', source: 'binance', tier: 'mid', direction: 'long', pubPrice: 10, spreadBps: 3.0, depth1PctUsd: 200_000, quoteVolume24h: 15_000_000, fresh: true },
      // Wrong liquidity band
      { symbol: 'WIDEUSDT', source: 'binance', tier: 'major', direction: 'long', pubPrice: 1, spreadBps: 18, depth1PctUsd: 10_000, quoteVolume24h: 60_000_000, fresh: true },
      // Stale (must be excluded)
      { symbol: 'STALEUSDT', source: 'binance', tier: 'major', direction: 'long', pubPrice: 20, spreadBps: 2.0, depth1PctUsd: 500_000, quoteVolume24h: 100_000_000, fresh: false }
    ]);

    assert.equal(bench.matchQuality, 'exact');
    assert.deepEqual(bench.peers.map((p) => p.symbol), ['BTCUSDT', 'SOLUSDT']);

    const noMatch = selectMatchedBenchmarkCoins(callout, []);
    assert.equal(noMatch.matchQuality, 'no_match');
    assert.equal(noMatch.peers.length, 0);
  });

  it('tracks exact +24h maturity independently of Stage G stops, enforces immutability triggers, and never fabricates missing quotes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krutons-stage-o-'));
    const db = new PaperDatabase(tmpDir);
    await db.init();
    try {
      const t0 = 1_700_000_000_000;
      const tracker = new CalloutTracker(db, () => DEFAULT_RISK_SETTINGS, {
        dedupWindowMs: 0,
        getMatchedUniverse: () => [
          { symbol: 'BTCUSDT', source: 'binance', tier: 'major', direction: 'long', pubPrice: 100, spreadBps: 2, depth1PctUsd: 500_000, quoteVolume24h: 1_000_000_000, fresh: true }
        ]
      });
      tracker.init();

      const c = tracker.recordCallout({
        symbol: 'ETHUSDT',
        source: 'binance',
        tier: 'major',
        regime: 'ranging',
        rawRegime: 'ranging',
        strategy: 'vwap_r7_reclaim_trail30_btc_up',
        direction: 'long',
        entryPrice: 100,
        stopPrice: 95,
        targetPrice: 110,
        timestamp: t0,
        krutons: sampleK,
        executionStatus: 'fired',
        reasoning: 'stage O test',
        publishedLiquidity: buildCalloutLiquiditySnapshot({ spreadBps: 3, depth1PctUsd: 300_000, quoteVolume24h: 90_000_000, capturedAt: t0 })
      });
      assert.ok(c);

      // SQLite triggers protect both Stage O tables
      assert.throws(() => db.execRawSqlForTest(`UPDATE callout_matched_benchmarks SET peer_count = 99 WHERE callout_id = '${c.id}'`), /immutable/);
      assert.throws(() => db.execRawSqlForTest(`DELETE FROM callout_matched_benchmarks WHERE callout_id = '${c.id}'`), /immutable/);

      // Early stop hit closes Stage G outcome, but must NOT resolve Stage O 24h tracker early
      const gOut = tracker.onPriceTick('ETHUSDT', 'binance', 94, t0 + 3_600_000);
      assert.equal(gOut.length, 1);
      assert.equal(tracker.getOpen24hCount(), 1);
      assert.equal(tracker.resolveMatured24h(t0 + STAGE_O_HORIZON_MS - 1000, () => 105).length, 0);

      // At exact +24h, resolve ETH at 110 (+10% gross) and BTC peer at 104 (+4% gross)
      const o24 = tracker.resolveMatured24h(t0 + STAGE_O_HORIZON_MS, (sym) => (sym === 'ETHUSDT' ? 110 : sym === 'BTCUSDT' ? 104 : null));
      assert.equal(o24.length, 1);
      const expectedEth = computeDirectionCostAdjustedReturnPct(100, 110, 'long', 0.1, 10);
      const expectedBtc = computeDirectionCostAdjustedReturnPct(100, 104, 'long', 0.1, 10);
      assert.equal(o24[0].calloutPriceMissing, false);
      assert.equal(o24[0].calloutNetReturnPct, expectedEth.netReturnPct);
      assert.equal(o24[0].benchmarkNetReturnPct, expectedBtc.netReturnPct);
      assert.equal(o24[0].excessReturnPct, Number((expectedEth.netReturnPct - expectedBtc.netReturnPct).toFixed(4)));

      assert.throws(() => db.execRawSqlForTest(`UPDATE callout_24h_outcomes SET price_missing = 1 WHERE callout_id = '${c.id}'`), /immutable/);
      assert.throws(() => db.execRawSqlForTest(`DELETE FROM callout_24h_outcomes WHERE callout_id = '${c.id}'`), /immutable/);

      // Missing exit quote must NOT fabricate 0%
      const c2 = tracker.recordCallout({
        symbol: 'SOLUSDT',
        source: 'binance',
        tier: 'major',
        regime: 'ranging',
        rawRegime: 'ranging',
        strategy: 'scan_squeeze_vol_1d_125',
        direction: 'long',
        entryPrice: 100,
        stopPrice: 95,
        targetPrice: 110,
        timestamp: t0 + 1000,
        krutons: sampleK,
        executionStatus: 'blocked',
        blockReason: 'gate',
        reasoning: 'missing exit test',
        publishedLiquidity: buildCalloutLiquiditySnapshot({ spreadBps: 3, depth1PctUsd: 300_000, quoteVolume24h: 90_000_000, capturedAt: t0 + 1000 })
      });
      assert.ok(c2);
      const oMiss = tracker.resolveMatured24h(t0 + 1000 + STAGE_O_HORIZON_MS, () => null);
      assert.equal(oMiss.length, 1);
      assert.equal(oMiss[0].calloutPriceMissing, true);
      assert.equal(oMiss[0].calloutNetReturnPct, null);
      assert.equal(oMiss[0].excessReturnPct, null);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces INCONCLUSIVE <100 / <90d gates, reproducible UTC-day block-bootstrap CIs, and branching diagnoses', () => {
    const baseMs = Date.parse('2026-12-24T00:00:00Z');
    const makeRows = (n: number, netVal: number, excessVal: number) =>
      Array.from({ length: n }, (_, i) => {
        const ts = baseMs + Math.floor(i / 2) * 86_400_000;
        return {
          callout: {
            id: `co-${i}`,
            symbol: `COIN${i}USDT`,
            source: 'binance' as const,
            tier: 'mid' as const,
            regime: 'ranging' as const,
            rawRegime: 'ranging' as const,
            cell: 'mid:ranging',
            strategy: 'vwap_r7_reclaim_trail30_btc_up' as const,
            direction: 'long' as const,
            entryPrice: 100,
            stopPrice: 95,
            targetPrice: 110,
            timestamp: ts,
            krutonsTotal: 65,
            krutonsTier: 'Medium' as const,
            krutonsComponents: sampleK.components,
            cellBacktestExpectancyPct: 4.883,
            cellBacktestSource: 'stage_c_611',
            cellBacktestTrades: 50,
            cellBacktestVerdict: 'PASS',
            executionStatus: 'fired' as const,
            blockReason: null,
            horizonHours: 720,
            expiresAt: ts + 720 * 3_600_000,
            reasoning: 'boot'
          },
          benchmark: null,
          outcome24h: {
            calloutId: `co-${i}`,
            maturesAt: ts + STAGE_O_HORIZON_MS,
            resolvedAt: ts + STAGE_O_HORIZON_MS,
            delayMs: 0,
            feeRatePct: 0.1,
            slippageBps: 10,
            calloutEntryPrice: 100,
            calloutExitPrice: 100 + netVal,
            calloutPriceMissing: false,
            calloutGrossReturnPct: netVal + 0.4,
            calloutNetReturnPct: netVal + (i % 3 === 0 ? -0.2 : 0.2),
            benchmarkPeerCount: 1,
            benchmarkResolvedPeerCount: 1,
            benchmarkNetReturnPct: netVal - excessVal,
            excessReturnPct: excessVal + (i % 3 === 0 ? -0.1 : 0.1),
            peerOutcomes: []
          }
        };
      });

    const wallet = {
      paperOnly: true as const,
      startingBalance: 10_000,
      cash: 9_800,
      equity: 9_800,
      peakEquity: 10_000,
      drawdownPct: 2.0,
      dayStartEquity: 10_000,
      dayKey: '2026-12-24',
      dailyPnlUsd: -200,
      dailyPnlPct: -2.0,
      realizedPnlUsd: -200,
      unrealizedPnlUsd: 0,
      totalFeesUsd: 10,
      totalSlippageUsd: 10,
      usedMarginUsd: 0
    };

    // Reproducibility check on block bootstrap CI
    const obs = makeRows(40, 2.0, 1.0).map((r) => ({ timestamp: r.callout.timestamp, value: r.outcome24h.calloutNetReturnPct! }));
    const ci1 = computeBlockBootstrapCI(obs);
    const ci2 = computeBlockBootstrapCI(obs);
    assert.deepEqual(ci1, ci2);
    assert.ok(ci1.ci95 && ci1.blockCount === 20);

    // Gate 1: <100 callouts -> INCONCLUSIVE even after 95 days
    const inc1 = computeValidationStatus({
      rows: makeRows(99, 2.0, 1.0),
      wallet,
      risk: DEFAULT_RISK_SETTINGS,
      killSwitchTriggered: false,
      paused: false,
      pauseReason: null,
      openPositionsCount: 0,
      closedTradesCount: 0,
      totalSignalsRecorded: 99,
      skippedEntriesCount: 0,
      freezeMs: baseMs,
      nowMs: baseMs + 95 * 86_400_000
    });
    assert.equal(inc1.verdict, 'INCONCLUSIVE');

    // Gate 2: >=100 callouts but <90 days -> INCONCLUSIVE
    const inc2 = computeValidationStatus({
      rows: makeRows(105, 2.0, 1.0),
      wallet,
      risk: DEFAULT_RISK_SETTINGS,
      killSwitchTriggered: false,
      paused: false,
      pauseReason: null,
      openPositionsCount: 0,
      closedTradesCount: 0,
      totalSignalsRecorded: 105,
      skippedEntriesCount: 0,
      freezeMs: baseMs,
      nowMs: baseMs + 45 * 86_400_000
    });
    assert.equal(inc2.verdict, 'INCONCLUSIVE');

    // Branch A: callouts PASS + paper FAIL (kill switch) -> investigate execution/exits
    const passCalloutFailPaper = computeValidationStatus({
      rows: makeRows(100, 2.5, 1.2),
      wallet,
      risk: DEFAULT_RISK_SETTINGS,
      killSwitchTriggered: true,
      paused: true,
      pauseReason: 'kill',
      openPositionsCount: 0,
      closedTradesCount: 10,
      totalSignalsRecorded: 100,
      skippedEntriesCount: 20,
      freezeMs: baseMs,
      nowMs: baseMs + 95 * 86_400_000
    });
    assert.equal(passCalloutFailPaper.verdict, 'PASS');
    assert.equal(passCalloutFailPaper.paperStatus, 'FAIL');
    assert.equal(passCalloutFailPaper.branchingDiagnosis, 'callouts pass + paper fails -> investigate execution/exits');

    // Branch B: both FAIL -> archive the scoring hypothesis too
    const bothFail = computeValidationStatus({
      rows: makeRows(100, -1.5, -0.8),
      wallet,
      risk: DEFAULT_RISK_SETTINGS,
      killSwitchTriggered: false,
      paused: false,
      pauseReason: null,
      openPositionsCount: 0,
      closedTradesCount: 10,
      totalSignalsRecorded: 100,
      skippedEntriesCount: 20,
      freezeMs: baseMs,
      nowMs: baseMs + 95 * 86_400_000
    });
    assert.equal(bothFail.verdict, 'FAIL');
    assert.equal(bothFail.paperStatus, 'FAIL');
    assert.equal(bothFail.branchingDiagnosis, 'both fail -> archive the scoring hypothesis too');

    // Branch C: both PASS -> replicate prospectively before any deployment
    const bothPass = computeValidationStatus({
      rows: makeRows(100, 2.5, 1.2),
      wallet: { ...wallet, equity: 10_500 },
      risk: DEFAULT_RISK_SETTINGS,
      killSwitchTriggered: false,
      paused: false,
      pauseReason: null,
      openPositionsCount: 0,
      closedTradesCount: 10,
      totalSignalsRecorded: 100,
      skippedEntriesCount: 20,
      freezeMs: baseMs,
      nowMs: baseMs + 95 * 86_400_000
    });
    assert.equal(bothPass.verdict, 'PASS');
    assert.equal(bothPass.paperStatus, 'PASS');
    assert.equal(bothPass.branchingDiagnosis, 'both pass -> replicate prospectively before any deployment');
  });
});

// =====================================================================
// Suite 19 — Stage P Multi-Exchange Liquidity Display (DISPLAY-ONLY)
// =====================================================================
describe('19. Stage P multi-exchange liquidity display (display-only)', () => {
  it('defines a data-driven 14-venue config table where every entry has an endpoint template, symbol mapping fn, and book parser', () => {
    assert.equal(VENUE_CONFIGS.length, 14);
    const expectedIds = [
      'binance', 'mexc', 'bybit', 'okx', 'kucoin', 'gateio', 'coinbase',
      'kraken', 'bitget', 'bingx', 'htx', 'lbank', 'bitmart', 'coinex'
    ];
    assert.deepEqual(VENUE_CONFIGS.map((v) => v.id), expectedIds);
    for (const v of VENUE_CONFIGS) {
      assert.ok(v.name.length > 0);
      assert.ok(v.depthUrlTemplate.includes('{SYMBOL}'), `${v.id} missing {SYMBOL}`);
      assert.equal(typeof v.mapSymbol, 'function');
      assert.equal(typeof v.parseBook, 'function');
      assert.ok(v.minIntervalMs >= 18_000);
    }
    const disabled = VENUE_CONFIGS.filter((v) => !v.enabled);
    assert.deepEqual(disabled.map((v) => v.id), ['bitmart', 'coinex']);
    for (const d of disabled) assert.ok(d.skipReason && d.skipReason.includes('ENOTFOUND'));
  });

  it('maps BTCUSDT and DOGEUSDT explicitly per venue and rejects non-USDT pairs', () => {
    const mapOf = (id: string, sym: string) => VENUE_CONFIGS.find((v) => v.id === id)!.mapSymbol(sym);
    assert.equal(mapOf('binance', 'BTCUSDT'), 'BTCUSDT');
    assert.equal(mapOf('mexc', 'BTCUSDT'), 'BTCUSDT');
    assert.equal(mapOf('bybit', 'BTCUSDT'), 'BTCUSDT');
    assert.equal(mapOf('okx', 'BTCUSDT'), 'BTC-USDT');
    assert.equal(mapOf('kucoin', 'BTCUSDT'), 'BTC-USDT');
    assert.equal(mapOf('gateio', 'BTCUSDT'), 'BTC_USDT');
    assert.equal(mapOf('coinbase', 'BTCUSDT'), 'BTC-USDT');
    assert.equal(mapOf('kraken', 'BTCUSDT'), 'XBTUSDT');
    assert.equal(mapOf('kraken', 'DOGEUSDT'), 'XDGUSDT');
    assert.equal(mapOf('kraken', 'ETHUSDT'), 'ETHUSDT');
    assert.equal(mapOf('bitget', 'BTCUSDT'), 'BTCUSDT');
    assert.equal(mapOf('bingx', 'BTCUSDT'), 'BTC-USDT');
    assert.equal(mapOf('htx', 'BTCUSDT'), 'btcusdt');
    assert.equal(mapOf('bitmart', 'BTCUSDT'), 'BTC_USDT');
    assert.equal(mapOf('lbank', 'BTCUSDT'), 'btc_usdt');
    assert.equal(mapOf('coinex', 'BTCUSDT'), 'BTCUSDT');
    assert.equal(mapOf('binance', 'BTCUSD'), null);
  });

  it('parses real depth schemas for all 14 venues accurately', () => {
    const pOf = (id: string, json: unknown) => VENUE_CONFIGS.find((v) => v.id === id)!.parseBook(json);
    const std = { bids: [['100', '2']], asks: [['101', '3']] };
    assert.equal(pOf('binance', std)?.bids[0].price, 100);
    assert.equal(pOf('mexc', std)?.asks[0].qty, 3);
    assert.equal(pOf('gateio', std)?.bids[0].qty, 2);
    assert.equal(pOf('coinbase', { bids: [['100', '2', 1]], asks: [['101', '3', 1]] })?.bids[0].price, 100);
    assert.equal(pOf('bybit', { retCode: 0, result: { b: [['100', '2']], a: [['101', '3']] } })?.asks[0].price, 101);
    assert.equal(pOf('okx', { code: '0', data: [{ bids: [['100', '2', '0', '1']], asks: [['101', '3', '0', '1']] }] })?.bids[0].qty, 2);
    assert.equal(pOf('kucoin', { code: '200000', data: { bids: [['100', '2']], asks: [['101', '3']] } })?.asks[0].qty, 3);
    assert.equal(pOf('kraken', { error: [], result: { XXBTZUSD: { bids: [['100', '2', 1]], asks: [['101', '3', 1]] } } })?.bids[0].price, 100);
    assert.equal(pOf('bitget', { code: '00000', data: { bids: [['100', '2']], asks: [['101', '3']] } })?.bids[0].qty, 2);
    assert.equal(pOf('bingx', { code: 0, data: { bids: [['100', '2']], asks: [['101', '3']] } })?.asks[0].price, 101);
    assert.equal(pOf('htx', { status: 'ok', tick: { bids: [[100, 2]], asks: [[101, 3]] } })?.bids[0].price, 100);
    assert.equal(pOf('bitmart', { code: 1000, data: { bids: [['100', '2']], asks: [['101', '3']] } })?.asks[0].qty, 3);
    assert.equal(pOf('lbank', { result: true, data: { bids: [['100', '2']], asks: [['101', '3']] } })?.bids[0].qty, 2);
    assert.equal(pOf('coinex', { code: 0, data: { depth: { bids: [['100', '2']], asks: [['101', '3']] } } })?.asks[0].price, 101);
    assert.equal(pOf('bybit', { retCode: 10001, result: { b: [['100', '2']], a: [['101', '3']] } }), null);
  });

  it('excludes unconfirmed >=4x median walls from per-venue depth1PctUsd until persisting >=2 consecutive polls', () => {
    const book = {
      bids: [
        { price: 100.0, qty: 1 },
        { price: 99.9, qty: 1 },
        { price: 99.8, qty: 1 },
        { price: 99.7, qty: 10 } // 10x median wall inside ±1%
      ],
      asks: [
        { price: 100.1, qty: 1 },
        { price: 100.2, qty: 1 },
        { price: 100.3, qty: 1 }
      ]
    };
    const poll1 = updateVenueWallMemoryAndDepth(book, [], 1000);
    assert.ok(poll1);
    assert.ok(poll1.spoofExcludedUsd > 900); // 99.7 * 10 = 997 excluded on 1st sighting
    assert.ok(poll1.depth1PctUsd < poll1.rawDepth1PctUsd);

    const poll2 = updateVenueWallMemoryAndDepth(book, poll1.nextWalls, 19_000);
    assert.ok(poll2);
    assert.equal(poll2.spoofExcludedUsd, 0); // persisted >=2 polls -> now counted
    assert.equal(poll2.depth1PctUsd, poll2.rawDepth1PctUsd);
  });

  it('activates MEXC pairs outside top-20, retains previous snapshot on fetch error, and marks total depth NOT executable from Binance', async () => {
    const wl = Array.from({ length: 22 }, (_, i) => ({
      symbol: `PAIR${i}USDT`,
      source: i === 21 ? ('mexc' as const) : ('binance' as const)
    }));
    const { combined, mexcPairs } = selectVenuePollSymbols(wl, 20);
    assert.deepEqual(mexcPairs, ['PAIR21USDT']);
    assert.ok(combined.includes('PAIR21USDT'));
    assert.equal(combined.length, 21);

    let fail = false;
    const mockFetch: typeof fetch = (async () => {
      if (fail) throw new Error('simulated timeout');
      return new Response(
        JSON.stringify({ bids: [['100', '5'], ['99.9', '5']], asks: [['100.1', '5'], ['100.2', '5']] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const tracker = new VenueLiquidityTracker({
      configs: VENUE_CONFIGS.filter((v) => v.id === 'binance' || v.id === 'mexc'),
      fetchImpl: mockFetch
    });
    const bin = VENUE_CONFIGS.find((v) => v.id === 'binance')!;
    const okSnap = await tracker.pollVenuePair(bin, 'BTCUSDT');
    assert.equal(okSnap.status, 'live');
    assert.ok((okSnap.depth1PctUsd ?? 0) > 1000);

    fail = true;
    const staleSnap = await tracker.pollVenuePair(bin, 'BTCUSDT');
    assert.equal(staleSnap.status, 'stale');
    assert.equal(staleSnap.depth1PctUsd, okSnap.depth1PctUsd); // retained!
    assert.equal(staleSnap.lastError, 'simulated timeout');

    const payload = tracker.getApiPayload('BTCUSDT');
    assert.equal(payload.displayOnly, true);
    assert.equal(payload.executableFromBinance, false);
    assert.equal(payload.totalDepthDisclaimer, TOTAL_DEPTH_DISCLAIMER);
    assert.ok(payload.totalDepthDisclaimer.includes('NOT executable from Binance'));
    assert.equal(payload.pairs.BTCUSDT.executableFromBinance, false);
    assert.ok(payload.pairs.BTCUSDT.totalDepthDisclaimer.includes('NOT executable from Binance'));
  });
});

// =====================================================================
// Suite 20 — Stage Q-1M Exit-Rule Engine (per STAGE_Q_SPEC.md)
// =====================================================================
describe('20. Stage Q-1M exit-rule engine (Q1, Q2, Q3, RANDOM)', () => {
  it('Q1 WAIT-vs-listen exits ONLY when both Krutons rollover (<entry & -10 from peak) AND 1h structure break hold', () => {
    // Only Krutons leg holds (price still above entry low & trail) -> WAIT (false)
    assert.equal(shouldTriggerQ1Exit({
      entryKrutons: 65,
      peakKrutons: 72,
      currentKrutons: 60, // -12 from peak AND <65
      entryCandleLow1h: 98,
      highestLow1hSinceEntry: 100,
      currentAtr1h: 2, // trail = 99
      currentClose1h: 101
    }), false);

    // Only structure leg holds (Krutons drop <10) -> WAIT (false)
    assert.equal(shouldTriggerQ1Exit({
      entryKrutons: 65,
      peakKrutons: 70,
      currentKrutons: 62, // -8 from peak (<10)
      entryCandleLow1h: 98,
      highestLow1hSinceEntry: 100,
      currentAtr1h: 2,
      currentClose1h: 97
    }), false);

    // Both hold (Krutons -12 & <entry, close below trail) -> EXIT (true)
    assert.equal(shouldTriggerQ1Exit({
      entryKrutons: 65,
      peakKrutons: 72,
      currentKrutons: 60,
      entryCandleLow1h: 98,
      highestLow1hSinceEntry: 100,
      currentAtr1h: 2, // trail = 99
      currentClose1h: 98.5
    }), true);

    // Krutons fell 10+ from peak BUT still >= entry -> WAIT (false)
    assert.equal(shouldTriggerQ1Exit({
      entryKrutons: 60,
      peakKrutons: 76,
      currentKrutons: 65, // -11 from peak, but NOT below entry 60
      entryCandleLow1h: 98,
      highestLow1hSinceEntry: 100,
      currentAtr1h: 2,
      currentClose1h: 97
    }), false);
  });

  it('Q2 widens stop to max(2x frozen, 1.5x daily ATR14) and drops risk from 2% to 1%', () => {
    assert.equal(computeArmStopDist('FROZEN', 4, 10), 4);
    assert.equal(computeArmStopDist('Q2', 4, 10), 15); // max(8, 15)
    assert.equal(computeArmStopDist('Q-ALL', 10, 8), 20); // max(20, 12)
    assert.equal(computeArmRiskPct('FROZEN'), 2.0);
    assert.equal(computeArmRiskPct('Q1'), 2.0);
    assert.equal(computeArmRiskPct('Q2'), 1.0);
    assert.equal(computeArmRiskPct('Q-ALL'), 1.0);
  });

  it('Q3 triggers dynamic TP on Krutons -10 rollover + exhaustion, takes 50% partial, and runs remainder under Q1', () => {
    assert.equal(shouldTriggerQ3DynamicTp({
      peakKrutons: 80,
      currentKrutons: 69, // -11
      madeNewHighSinceEntry: true,
      currentHigh1h: 112,
      prevHigh1h: 110,
      currentClose1h: 109, // close < prior high after making new high
      currentRsi1h: 62
    }), true);

    assert.equal(shouldTriggerQ3DynamicTp({
      peakKrutons: 80,
      currentKrutons: 69,
      madeNewHighSinceEntry: false,
      currentHigh1h: 108,
      prevHigh1h: 110, // failed new high
      currentClose1h: 107,
      currentRsi1h: 77 // RSI > 75
    }), true);

    assert.equal(shouldTriggerQ3DynamicTp({
      peakKrutons: 80,
      currentKrutons: 73, // -7 only
      madeNewHighSinceEntry: true,
      currentHigh1h: 112,
      prevHigh1h: 110,
      currentClose1h: 109,
      currentRsi1h: 80
    }), false);

    // End-to-end 1m replay: bar hour 1 peaks K=80, hour 2 triggers Q3 partial @ 109, hour 3 triggers Q1 @ 97
    const t0 = 1_767_225_600; // 2026-01-01T00:00:00Z
    const minuteBars = Array.from({ length: 185 }, (_, m) => {
      const px = m < 60 ? 105 : m < 120 ? 110 : 97;
      return { t: t0 + m * 60, o: px, h: px + 1, l: px - 1, c: px };
    });
    const hourlyStates = [
      { closeTime: t0, open: 100, high: 102, low: 98, close: 100, prevHigh: 101, krutons: 65, atr14: 2, rsi14: 55 },
      { closeTime: t0 + 3600, open: 100, high: 112, low: 100, close: 108, prevHigh: 102, krutons: 80, atr14: 2, rsi14: 68 },
      { closeTime: t0 + 7200, open: 108, high: 113, low: 106, close: 109, prevHigh: 112, krutons: 68, atr14: 2, rsi14: 65 },
      { closeTime: t0 + 10800, open: 109, high: 109, low: 96, close: 97, prevHigh: 113, krutons: 60, atr14: 2, rsi14: 40 }
    ];
    const res = replayEntryOn1m({
      entry: {
        id: 'e1',
        symbol: 'BTCUSDT',
        strategy: 'vwap_r7_reclaim_trail30_btc_up',
        cell: 'major:ranging',
        tier: 'major',
        entryTimeSec: t0,
        rawEntryPrice: 105,
        frozenStopDist: 20, // wide enough to not stop out before Q3/Q1
        dailyAtr14: 5,
        entryKrutons: 65,
        sizeMult: 1.0,
        half: 'H1'
      },
      arm: 'Q3',
      minuteBars,
      hourlyStates,
      dailyRefs: []
    });
    assert.ok(res);
    assert.equal(res.partialTaken, true);
    assert.equal(res.exitReason, 'q3_partial_then_q1');
  });

  it('enforces gap-through stop fill, deterministic RANDOM exit within 24h, and reproducible block-bootstrap diff CI', () => {
    const t0 = 1_767_225_600;
    const gapBars = [
      { t: t0, o: 100, h: 101, l: 99, c: 100 },
      { t: t0 + 60, o: 88, h: 89, l: 87, c: 88 } // gapped below stop 95
    ];
    const gapRes = replayEntryOn1m({
      entry: { id: 'g', symbol: 'XUSDT', strategy: 'scan_squeeze_vol_1d_125', cell: 'mid:ranging', tier: 'mid', entryTimeSec: t0, rawEntryPrice: 100, frozenStopDist: 5, dailyAtr14: 3, entryKrutons: 60, sizeMult: 0.75, half: 'H1' },
      arm: 'FROZEN',
      minuteBars: gapBars,
      hourlyStates: [],
      dailyRefs: []
    });
    assert.ok(gapRes);
    assert.equal(gapRes.gapThroughStop, true);
    assert.equal(gapRes.weightedRawExitPrice, 88);

    const dayBars = Array.from({ length: 1500 }, (_, i) => ({ t: t0 + i * 60, o: 100, h: 101, l: 99, c: 100.5 }));
    const r1 = replayEntryOn1m({ entry: { id: 'r', symbol: 'XUSDT', strategy: 'scan_squeeze_vol_1d_125', cell: 'mid:ranging', tier: 'mid', entryTimeSec: t0, rawEntryPrice: 100, frozenStopDist: 10, dailyAtr14: 3, entryKrutons: 60, sizeMult: 1, half: 'H1' }, arm: 'RANDOM', minuteBars: dayBars, hourlyStates: [], dailyRefs: [], randomSeed: 42 });
    const r2 = replayEntryOn1m({ entry: { id: 'r', symbol: 'XUSDT', strategy: 'scan_squeeze_vol_1d_125', cell: 'mid:ranging', tier: 'mid', entryTimeSec: t0, rawEntryPrice: 100, frozenStopDist: 10, dailyAtr14: 3, entryKrutons: 60, sizeMult: 1, half: 'H1' }, arm: 'RANDOM', minuteBars: dayBars, hourlyStates: [], dailyRefs: [], randomSeed: 42 });
    assert.equal(r1?.exitTimeSec, r2?.exitTimeSec);
    assert.equal(r1?.exitReason, 'random_24h');
    assert.ok((r1?.holdingHours ?? 99) <= 24.05);

    const obs = Array.from({ length: 30 }, (_, i) => ({ entryTimeSec: t0 + i * 86_400, diffPct: 1.5 + (i % 3 === 0 ? -0.3 : 0.3) }));
    const b1 = blockBootstrapDiffCI(obs, 1000, 20261225);
    const b2 = blockBootstrapDiffCI(obs, 1000, 20261225);
    assert.deepEqual(b1, b2);
    assert.ok(b1.ci95 && b1.ci95[0] > 0);
  });
});
