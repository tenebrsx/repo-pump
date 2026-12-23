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
import { PaperTradingEngine } from '../engine';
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
  it('retains the full 20-pair rotating list on timeout / HTTP 500 and clears error on recovery', async () => {
    const origFetch = global.fetch;
    let mode: 'ok' | 'fail' | 'recover' = 'ok';
    let reconnects = 0;

    const mkBinance = (prefix: string) => {
      const rows = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'].map((s, i) => ({
        symbol: s, lastPrice: String(1000 + i), priceChangePercent: '2.5', quoteVolume: '500000000',
        highPrice: String(1050 + i), lowPrice: String(980 + i), bidPrice: String(999 + i), askPrice: String(1001 + i)
      }));
      for (let i = 1; i <= 14; i++) {
        rows.push({
          symbol: `${prefix}${i}USDT`, lastPrice: '1', priceChangePercent: String(5 + i),
          quoteVolume: String(10_000_000 + i * 100_000), highPrice: '1.2', lowPrice: '1', bidPrice: '0.999', askPrice: '1.001'
        });
      }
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
      assert.equal(initial.length, 20);
      const initialKey = initial.map((w) => `${w.source}:${w.symbol}`).join(',');
      const [b0, m0] = mgr.getHealth();
      assert.ok(b0.lastGoodRefreshAt && m0.lastGoodRefreshAt);

      mode = 'fail';
      const afterFail = await mgr.refreshUniverse();
      assert.equal(afterFail.pairs, 20);
      assert.equal(mgr.getWatchlist().map((w) => `${w.source}:${w.symbol}`).join(','), initialKey);
      assert.equal(reconnects, 0);
      const [bF, mF] = mgr.getHealth();
      assert.equal(bF.refreshFailed, true);
      assert.equal(mF.refreshFailed, true);
      assert.equal(bF.lastGoodRefreshAt, b0.lastGoodRefreshAt);
      assert.equal(mF.lastGoodRefreshAt, m0.lastGoodRefreshAt);

      mode = 'recover';
      const afterRec = await mgr.refreshUniverse();
      assert.equal(afterRec.pairs, 20);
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
