import type { ExchangeSource } from '../shared/types';
import { clamp, round } from './indicators';

export interface WhaleSnapshot {
  symbol: string;
  source: ExchangeSource;
  wallSide: 'bid' | 'ask' | 'none';
  wallPrice: number | null;
  wallMultiple: number; // e.g. 5.2x median resting size
  wallPersistent: boolean; // true ONLY if wall survived >= 2 consecutive polls (filters spoofing)
  spoofCount: number; // walls seen once that vanished on next snapshot
  takerImbalance1h: number; // -1 to +1 (positive = aggressive buying)
  takerImbalance4h: number; // -1 to +1
  bigTradeCount: number; // recent trades >= 5x median notional
  bigBuyCount: number;
  bigSellCount: number;
  score: number; // Soft 0-100 signal (50 = neutral). Never a hard veto.
  depth1PctUsd?: number; // Spoof-aware bid+ask notional within ±1% of mid-price
  rawDepth1PctUsd?: number;
  spoofExcludedUsd?: number;
  updatedAt: number;
}

export interface WallMemory {
  side: 'bid' | 'ask';
  price: number;
  multiple: number;
  seenCount: number;
  lastSeenAt: number;
}

/**
 * Computes total bid+ask notional within ±1% of mid-price, excluding any
 * resting wall (>=4x median size) that has NOT persisted across >=2 polls.
 */
export function computeSpoofAwareDepth1Pct(
  bids: Array<{ price: number; qty: number }>,
  asks: Array<{ price: number; qty: number }>,
  wallMemory: WallMemory[]
): { depth1PctUsd: number; rawDepth1PctUsd: number; spoofExcludedUsd: number } {
  const validBids = bids.filter((b) => b.price > 0 && b.qty > 0).sort((a, b) => b.price - a.price);
  const validAsks = asks.filter((a) => a.price > 0 && a.qty > 0).sort((a, b) => a.price - b.price);
  if (validBids.length === 0 || validAsks.length === 0) {
    return { depth1PctUsd: 0, rawDepth1PctUsd: 0, spoofExcludedUsd: 0 };
  }
  const mid = (validBids[0].price + validAsks[0].price) / 2;
  if (!Number.isFinite(mid) || mid <= 0) {
    return { depth1PctUsd: 0, rawDepth1PctUsd: 0, spoofExcludedUsd: 0 };
  }
  const lowBand = mid * 0.99;
  const highBand = mid * 1.01;

  let rawDepth = 0;
  let excluded = 0;
  const isUnconfirmedWall = (side: 'bid' | 'ask', price: number): boolean => {
    // Match exact price level (within 1e-6 relative) so neighboring organic levels are NEVER excluded
    const match = wallMemory.find(
      (w) => w.side === side && w.price > 0 && Math.abs(w.price - price) / w.price <= 1e-6
    );
    return Boolean(match && match.seenCount < 2);
  };

  for (const b of validBids) {
    if (b.price < lowBand || b.price > mid * 1.001) continue;
    const notional = b.price * b.qty;
    rawDepth += notional;
    if (isUnconfirmedWall('bid', b.price)) excluded += notional;
  }
  for (const a of validAsks) {
    if (a.price > highBand || a.price < mid * 0.999) continue;
    const notional = a.price * a.qty;
    rawDepth += notional;
    if (isUnconfirmedWall('ask', a.price)) excluded += notional;
  }

  return {
    depth1PctUsd: round(Math.max(0, rawDepth - excluded), 2),
    rawDepth1PctUsd: round(rawDepth, 2),
    spoofExcludedUsd: round(excluded, 2)
  };
}

/**
 * Public-feed Whale Activity Tracker (Binance + MEXC no-key REST only).
 * Measures:
 *  - Persistent resting order-book walls (anti-spoofing: must persist >=2 snapshots)
 *  - Aggressive taker buy/sell imbalance (1h / 4h)
 *  - Large single trades (>=5x median trade notional)
 *
 * Soft informational signal ONLY — never blocks a trade by itself.
 */
export class WhaleTracker {
  private cache = new Map<string, WhaleSnapshot>(); // `${source}:${symbol}`
  private wallMemory = new Map<string, WallMemory[]>();
  private spoofCounts = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private polling = false;

  get(symbol: string, source?: ExchangeSource): WhaleSnapshot | null {
    if (source) {
      const exact = this.cache.get(`${source}:${symbol.toUpperCase()}`);
      if (exact) return exact;
    }
    return (
      this.cache.get(`binance:${symbol.toUpperCase()}`) ??
      this.cache.get(`mexc:${symbol.toUpperCase()}`) ??
      null
    );
  }

  getAll(): WhaleSnapshot[] {
    return Array.from(this.cache.values());
  }

  start(getPairs: () => Array<{ symbol: string; source: ExchangeSource }>): void {
    const run = async () => {
      if (this.polling) return;
      this.polling = true;
      try {
        const pairs = getPairs().slice(0, 20);
        // Poll sequentially in gentle batches of 4 to stay well below public rate limits
        for (let i = 0; i < pairs.length; i += 4) {
          const batch = pairs.slice(i, i + 4);
          await Promise.allSettled(batch.map((p) => this.pollPair(p.symbol, p.source)));
        }
      } finally {
        this.polling = false;
      }
    };
    void run();
    this.timer = setInterval(() => void run(), 18_000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async pollPair(symbol: string, source: ExchangeSource): Promise<WhaleSnapshot | null> {
    return this.fetchPairSnapshot(symbol, source, { persist: true });
  }

  /**
   * Read-only whale inspection for on-demand token searches.
   * Never mutates the bot's cache, wallMemory, or spoofCounts.
   */
  async inspectPairReadOnly(
    symbol: string,
    source: ExchangeSource,
    prefetched?: {
      bids?: Array<[string, string]>;
      asks?: Array<[string, string]>;
      trades?: Array<{ price: string; qty: string; isBuyerMaker?: boolean }>;
      klines1h?: Array<Array<string | number>>;
    }
  ): Promise<WhaleSnapshot | null> {
    return this.fetchPairSnapshot(symbol, source, { persist: false, prefetched });
  }

  private async fetchPairSnapshot(
    symbol: string,
    source: ExchangeSource,
    opts: {
      persist: boolean;
      prefetched?: {
        bids?: Array<[string, string]>;
        asks?: Array<[string, string]>;
        trades?: Array<{ price: string; qty: string; isBuyerMaker?: boolean }>;
        klines1h?: Array<Array<string | number>>;
      };
    }
  ): Promise<WhaleSnapshot | null> {
    const sym = symbol.toUpperCase();
    const key = `${source}:${sym}`;
    const base = source === 'mexc' ? 'https://api.mexc.com' : 'https://api.binance.com';

    try {
      const [depthData, tradesData, klinesData] = await Promise.all([
        opts.prefetched?.bids && opts.prefetched?.asks
          ? Promise.resolve({ bids: opts.prefetched.bids, asks: opts.prefetched.asks })
          : fetch(`${base}/api/v3/depth?symbol=${sym}&limit=100`, { signal: AbortSignal.timeout(5_000) })
              .then((r) => (r.ok ? (r.json() as Promise<{ bids?: Array<[string, string]>; asks?: Array<[string, string]> }>) : null))
              .catch(() => null),
        opts.prefetched?.trades
          ? Promise.resolve(opts.prefetched.trades)
          : fetch(`${base}/api/v3/trades?symbol=${sym}&limit=60`, { signal: AbortSignal.timeout(5_000) })
              .then((r) => (r.ok ? (r.json() as Promise<Array<{ price: string; qty: string; isBuyerMaker?: boolean }>>) : null))
              .catch(() => null),
        opts.prefetched?.klines1h
          ? Promise.resolve(opts.prefetched.klines1h)
          : source === 'binance'
            ? fetch(`${base}/api/v3/klines?symbol=${sym}&interval=1h&limit=5`, { signal: AbortSignal.timeout(5_000) })
                .then((r) => (r.ok ? (r.json() as Promise<Array<Array<string | number>>>) : null))
                .catch(() => null)
            : Promise.resolve(null)
      ]);

      // 1. Order-book wall detection with anti-spoofing persistence check
      let bestWallSide: 'bid' | 'ask' | 'none' = 'none';
      let bestWallPrice: number | null = null;
      let bestWallMult = 0;
      let wallPersistent = false;
      const now = Date.now();
      let spoofCount = opts.persist ? (this.spoofCounts.get(key) ?? 0) : 0;
      let depth1PctUsd = 0;
      let rawDepth1PctUsd = 0;
      let spoofExcludedUsd = 0;

      if (depthData) {
        const d = depthData;
        const bids = (d.bids ?? []).map(([p, q]) => ({ price: Number(p), qty: Number(q) })).filter((x) => x.qty > 0);
        const asks = (d.asks ?? []).map(([p, q]) => ({ price: Number(p), qty: Number(q) })).filter((x) => x.qty > 0);
        const allSizes = [...bids.map((b) => b.qty), ...asks.map((a) => a.qty)].sort((a, b) => a - b);
        const medianSize = allSizes.length > 0 ? allSizes[Math.floor(allSizes.length / 2)] : 0;

        const detectedWalls: Array<{ side: 'bid' | 'ask'; price: number; multiple: number }> = [];
        if (medianSize > 0) {
          for (const b of bids) {
            const mult = b.qty / medianSize;
            if (mult >= 4.0) detectedWalls.push({ side: 'bid', price: b.price, multiple: mult });
          }
          for (const a of asks) {
            const mult = a.qty / medianSize;
            if (mult >= 4.0) detectedWalls.push({ side: 'ask', price: a.price, multiple: mult });
          }
        }

        // Compare against previous snapshot's walls to filter spoofing (only persisted mode has history)
        const prevWalls = opts.persist ? (this.wallMemory.get(key) ?? []) : [];
        const nextMemory: WallMemory[] = [];

        for (const w of detectedWalls) {
          const matchedPrev = prevWalls.find(
            (pw) => pw.side === w.side && pw.price > 0 && Math.abs(pw.price - w.price) / pw.price <= 0.0025
          );
          if (matchedPrev) {
            nextMemory.push({
              side: w.side,
              price: w.price,
              multiple: w.multiple,
              seenCount: matchedPrev.seenCount + 1,
              lastSeenAt: now
            });
          } else {
            nextMemory.push({
              side: w.side,
              price: w.price,
              multiple: w.multiple,
              seenCount: 1,
              lastSeenAt: now
            });
          }
        }

        if (opts.persist) {
          // Any wall seen previously that VANISHED quickly counts as a spoof/canceled wall
          for (const pw of prevWalls) {
            const stillThere = nextMemory.some(
              (nw) => nw.side === pw.side && nw.price > 0 && Math.abs(nw.price - pw.price) / pw.price <= 0.0025
            );
            if (!stillThere && pw.seenCount === 1) {
              spoofCount++;
            }
          }
          this.spoofCounts.set(key, spoofCount);
          this.wallMemory.set(key, nextMemory);
        }

        // Compute spoof-aware ±1% mid-price depth (ignores unconfirmed/vanishing walls)
        const depthStats = computeSpoofAwareDepth1Pct(bids, asks, nextMemory);
        depth1PctUsd = depthStats.depth1PctUsd;
        rawDepth1PctUsd = depthStats.rawDepth1PctUsd;
        spoofExcludedUsd = depthStats.spoofExcludedUsd;

        // Pick strongest wall — ONLY persistent walls count toward score!
        const persistentWalls = nextMemory.filter((w) => w.seenCount >= 2).sort((a, b) => b.multiple - a.multiple);
        if (persistentWalls.length > 0) {
          bestWallSide = persistentWalls[0].side;
          bestWallPrice = persistentWalls[0].price;
          bestWallMult = round(persistentWalls[0].multiple, 1);
          wallPersistent = true;
        } else if (nextMemory.length > 0) {
          const top = [...nextMemory].sort((a, b) => b.multiple - a.multiple)[0];
          bestWallSide = top.side;
          bestWallPrice = top.price;
          bestWallMult = round(top.multiple, 1);
          wallPersistent = false;
        }
      }

      // 2. Large single trades & MEXC taker imbalance fallback
      let bigTradeCount = 0;
      let bigBuyCount = 0;
      let bigSellCount = 0;
      let tapeBuyVol = 0;
      let tapeSellVol = 0;

      if (Array.isArray(tradesData) && tradesData.length > 0) {
        const parsed = tradesData.map((t) => {
          const p = Number(t.price);
          const q = Number(t.qty);
          return { notional: p * q, isTakerBuy: !t.isBuyerMaker };
        });
        const sortedN = parsed.map((x) => x.notional).sort((a, b) => a - b);
        const medianN = sortedN[Math.floor(sortedN.length / 2)] || 0;
        for (const x of parsed) {
          if (x.isTakerBuy) tapeBuyVol += x.notional;
          else tapeSellVol += x.notional;
          if (medianN > 0 && x.notional >= medianN * 5) {
            bigTradeCount++;
            if (x.isTakerBuy) bigBuyCount++;
            else bigSellCount++;
          }
        }
      }

      // 3. Aggressive taker buy/sell imbalance over trailing 1h and 4h
      let takerImbalance1h = 0;
      let takerImbalance4h = 0;
      if (Array.isArray(klinesData) && klinesData.length > 0) {
        const last = klinesData[klinesData.length - 1];
        const tot1 = Number(last[5]);
        const buy1 = Number(last[9]);
        if (tot1 > 0) takerImbalance1h = round(clamp((2 * buy1 - tot1) / tot1, -1, 1), 3);

        const slice4 = klinesData.slice(-4);
        let tot4 = 0;
        let buy4 = 0;
        for (const r of slice4) {
          tot4 += Number(r[5]);
          buy4 += Number(r[9]);
        }
        if (tot4 > 0) takerImbalance4h = round(clamp((2 * buy4 - tot4) / tot4, -1, 1), 3);
      } else if (tapeBuyVol + tapeSellVol > 0) {
        const imb = (tapeBuyVol - tapeSellVol) / (tapeBuyVol + tapeSellVol);
        takerImbalance1h = round(clamp(imb, -1, 1), 3);
        takerImbalance4h = takerImbalance1h;
      }

      // 4. Soft Whale Score (0-100, neutral = 50). Spoofed walls contribute 0!
      let score = 50;
      if (wallPersistent) {
        score += bestWallSide === 'bid' ? clamp(8 + bestWallMult * 0.8, 8, 16) : -clamp(8 + bestWallMult * 0.8, 8, 16);
      }
      score += takerImbalance1h * 14 + takerImbalance4h * 12;
      if (bigTradeCount > 0) {
        const bigBias = (bigBuyCount - bigSellCount) / bigTradeCount;
        score += bigBias * 10;
      }
      score = round(clamp(score, 0, 100), 1);

      const snap: WhaleSnapshot = {
        symbol: sym,
        source,
        wallSide: bestWallSide,
        wallPrice: bestWallPrice,
        wallMultiple: bestWallMult,
        wallPersistent,
        spoofCount,
        takerImbalance1h,
        takerImbalance4h,
        bigTradeCount,
        bigBuyCount,
        bigSellCount,
        score,
        depth1PctUsd,
        rawDepth1PctUsd,
        spoofExcludedUsd,
        updatedAt: now
      };
      if (opts.persist) {
        this.cache.set(key, snap);
      }
      return snap;
    } catch {
      return null;
    }
  }
}
