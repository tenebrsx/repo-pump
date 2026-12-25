import type { ExchangeSource } from '../shared/types';
import { round } from './indicators';
import { computeSpoofAwareDepth1Pct, type WallMemory } from './whale';

// =====================================================================
// Stage P — Multi-Exchange Order-Book Liquidity Display (DISPLAY-ONLY)
// - Changes NO scoring, NO thresholds, NO execution, NO risk limits,
//   NO Stage O freeze files, NO wallets, NO Manual Trading tab.
// - Reuses WhaleTracker's exact spoof-aware wall-persistence rule:
//   resting wall >=4x median size excluded unless persisted >=2 polls.
// - Binance depth governs execution; other venues are context ONLY.
// =====================================================================

export const VENUE_POLL_CADENCE_MS = 18_000; // Matches WhaleTracker cadence
export const VENUE_TOP_N_PAIRS = 20;
export const TOTAL_DEPTH_DISCLAIMER =
  'NOT executable from Binance — Binance depth governs execution; other venues inform display context only.';

export type VenueId =
  | 'binance'
  | 'mexc'
  | 'bybit'
  | 'okx'
  | 'kucoin'
  | 'gateio'
  | 'coinbase'
  | 'kraken'
  | 'bitget'
  | 'bingx'
  | 'htx'
  | 'bitmart'
  | 'lbank'
  | 'coinex';

export interface ParsedBookLevels {
  bids: Array<{ price: number; qty: number }>;
  asks: Array<{ price: number; qty: number }>;
}

export interface VenueConfig {
  id: VenueId;
  name: string;
  depthUrlTemplate: string;
  mapSymbol: (pair: string) => string | null;
  parseBook: (json: unknown) => ParsedBookLevels | null;
  minIntervalMs: number;
  maxPairsPerCycle: number;
  enabled: boolean;
  verifiedLive: boolean;
  skipReason?: string;
}

export function splitUsdtPair(pair: string): { base: string; quote: string } | null {
  const clean = pair.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!clean.endsWith('USDT') || clean.length <= 4) return null;
  return { base: clean.slice(0, -4), quote: 'USDT' };
}

const KRAKEN_BASE_MAP: Readonly<Record<string, string>> = {
  BTC: 'XBT',
  DOGE: 'XDG'
};

function parseLevelPairs(raw: unknown): Array<{ price: number; qty: number }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ price: number; qty: number }> = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 2) continue;
    const price = Number(row[0]);
    const qty = Number(row[1]);
    if (Number.isFinite(price) && price > 0 && Number.isFinite(qty) && qty > 0) {
      out.push({ price, qty });
    }
  }
  return out;
}

function parseDirectBidsAsks(json: unknown): ParsedBookLevels | null {
  if (!json || typeof json !== 'object') return null;
  const o = json as { bids?: unknown; asks?: unknown };
  const bids = parseLevelPairs(o.bids);
  const asks = parseLevelPairs(o.asks);
  if (bids.length === 0 || asks.length === 0) return null;
  return { bids, asks };
}

function parseNestedDataBidsAsks(json: unknown): ParsedBookLevels | null {
  if (!json || typeof json !== 'object') return null;
  const o = json as { data?: { bids?: unknown; asks?: unknown } };
  if (!o.data || typeof o.data !== 'object') return null;
  return parseDirectBidsAsks(o.data);
}

/**
 * Strictly data-driven 14-venue public REST depth config table.
 * Adding a venue = adding one entry here (no polling code changes).
 */
export const VENUE_CONFIGS: readonly VenueConfig[] = [
  {
    id: 'binance',
    name: 'Binance',
    depthUrlTemplate: 'https://data-api.binance.vision/api/v3/depth?symbol={SYMBOL}&limit=50',
    mapSymbol: (pair) => {
      const sp = splitUsdtPair(pair);
      return sp ? `${sp.base}USDT` : null;
    },
    parseBook: parseDirectBidsAsks,
    minIntervalMs: 18_000,
    maxPairsPerCycle: 20,
    enabled: true,
    verifiedLive: true
  },
  {
    id: 'mexc',
    name: 'MEXC',
    depthUrlTemplate: 'https://api.mexc.com/api/v3/depth?symbol={SYMBOL}&limit=50',
    mapSymbol: (pair) => {
      const sp = splitUsdtPair(pair);
      return sp ? `${sp.base}USDT` : null;
    },
    parseBook: parseDirectBidsAsks,
    minIntervalMs: 18_000,
    maxPairsPerCycle: 20,
    enabled: true,
    verifiedLive: true
  },
  {
    id: 'bybit',
    name: 'Bybit',
    depthUrlTemplate: 'https://api.bybit.com/v5/market/orderbook?category=spot&symbol={SYMBOL}&limit=50',
    mapSymbol: (pair) => {
      const sp = splitUsdtPair(pair);
      return sp ? `${sp.base}USDT` : null;
    },
    parseBook: (json) => {
      if (!json || typeof json !== 'object') return null;
      const o = json as { retCode?: number; result?: { b?: unknown; a?: unknown } };
      if (o.retCode !== undefined && o.retCode !== 0) return null;
      const bids = parseLevelPairs(o.result?.b);
      const asks = parseLevelPairs(o.result?.a);
      return bids.length > 0 && asks.length > 0 ? { bids, asks } : null;
    },
    minIntervalMs: 18_000,
    maxPairsPerCycle: 10,
    enabled: true,
    verifiedLive: true
  },
  {
    id: 'okx',
    name: 'OKX',
    depthUrlTemplate: 'https://www.okx.com/api/v5/market/books?instId={SYMBOL}&sz=50',
    mapSymbol: (pair) => {
      const sp = splitUsdtPair(pair);
      return sp ? `${sp.base}-USDT` : null;
    },
    parseBook: (json) => {
      if (!json || typeof json !== 'object') return null;
      const o = json as { code?: string; data?: Array<{ bids?: unknown; asks?: unknown }> };
      if (o.code !== undefined && o.code !== '0') return null;
      const first = Array.isArray(o.data) ? o.data[0] : null;
      return first ? parseDirectBidsAsks(first) : null;
    },
    minIntervalMs: 18_000,
    maxPairsPerCycle: 10,
    enabled: true,
    verifiedLive: true
  },
  {
    id: 'kucoin',
    name: 'KuCoin',
    depthUrlTemplate: 'https://api.kucoin.com/api/v1/market/orderbook/level2_20?symbol={SYMBOL}',
    mapSymbol: (pair) => {
      const sp = splitUsdtPair(pair);
      return sp ? `${sp.base}-USDT` : null;
    },
    parseBook: (json) => {
      if (!json || typeof json !== 'object') return null;
      const o = json as { code?: string; data?: { bids?: unknown; asks?: unknown } };
      if (o.code !== undefined && o.code !== '200000') return null;
      return parseNestedDataBidsAsks(o);
    },
    minIntervalMs: 20_000,
    maxPairsPerCycle: 8,
    enabled: true,
    verifiedLive: true
  },
  {
    id: 'gateio',
    name: 'Gate.io',
    depthUrlTemplate: 'https://api.gateio.ws/api/v4/spot/order_book?currency_pair={SYMBOL}&limit=50',
    mapSymbol: (pair) => {
      const sp = splitUsdtPair(pair);
      return sp ? `${sp.base}_USDT` : null;
    },
    parseBook: parseDirectBidsAsks,
    minIntervalMs: 20_000,
    maxPairsPerCycle: 8,
    enabled: true,
    verifiedLive: true
  },
  {
    id: 'coinbase',
    name: 'Coinbase Exchange',
    depthUrlTemplate: 'https://api.exchange.coinbase.com/products/{SYMBOL}/book?level=2',
    mapSymbol: (pair) => {
      const sp = splitUsdtPair(pair);
      return sp ? `${sp.base}-USDT` : null;
    },
    parseBook: parseDirectBidsAsks,
    minIntervalMs: 20_000,
    maxPairsPerCycle: 8,
    enabled: true,
    verifiedLive: true
  },
  {
    id: 'kraken',
    name: 'Kraken',
    depthUrlTemplate: 'https://api.kraken.com/0/public/Depth?pair={SYMBOL}&count=50',
    mapSymbol: (pair) => {
      const sp = splitUsdtPair(pair);
      if (!sp) return null;
      const mappedBase = KRAKEN_BASE_MAP[sp.base] ?? sp.base;
      return `${mappedBase}USDT`;
    },
    parseBook: (json) => {
      if (!json || typeof json !== 'object') return null;
      const o = json as { error?: unknown[]; result?: Record<string, { bids?: unknown; asks?: unknown }> };
      if (Array.isArray(o.error) && o.error.length > 0) return null;
      if (!o.result || typeof o.result !== 'object') return null;
      const firstKey = Object.keys(o.result)[0];
      if (!firstKey) return null;
      return parseDirectBidsAsks(o.result[firstKey]);
    },
    minIntervalMs: 25_000,
    maxPairsPerCycle: 5,
    enabled: true,
    verifiedLive: true
  },
  {
    id: 'bitget',
    name: 'Bitget',
    depthUrlTemplate: 'https://api.bitget.com/api/v2/spot/market/orderbook?symbol={SYMBOL}&type=step0&limit=50',
    mapSymbol: (pair) => {
      const sp = splitUsdtPair(pair);
      return sp ? `${sp.base}USDT` : null;
    },
    parseBook: (json) => {
      if (!json || typeof json !== 'object') return null;
      const o = json as { code?: string; data?: { bids?: unknown; asks?: unknown } };
      if (o.code !== undefined && o.code !== '00000') return null;
      return parseNestedDataBidsAsks(o);
    },
    minIntervalMs: 20_000,
    maxPairsPerCycle: 8,
    enabled: true,
    verifiedLive: true
  },
  {
    id: 'bingx',
    name: 'BingX',
    depthUrlTemplate: 'https://open-api.bingx.com/openApi/spot/v1/market/depth?symbol={SYMBOL}&limit=50',
    mapSymbol: (pair) => {
      const sp = splitUsdtPair(pair);
      return sp ? `${sp.base}-USDT` : null;
    },
    parseBook: (json) => {
      if (!json || typeof json !== 'object') return null;
      const o = json as { code?: number; data?: { bids?: unknown; asks?: unknown } };
      if (o.code !== undefined && o.code !== 0) return null;
      return parseNestedDataBidsAsks(o);
    },
    minIntervalMs: 20_000,
    maxPairsPerCycle: 8,
    enabled: true,
    verifiedLive: true
  },
  {
    id: 'htx',
    name: 'HTX',
    depthUrlTemplate: 'https://api.huobi.pro/market/depth?symbol={SYMBOL}&type=step0&depth=20',
    mapSymbol: (pair) => {
      const sp = splitUsdtPair(pair);
      return sp ? `${sp.base.toLowerCase()}usdt` : null;
    },
    parseBook: (json) => {
      if (!json || typeof json !== 'object') return null;
      const o = json as { status?: string; tick?: { bids?: unknown; asks?: unknown } };
      if (o.status !== undefined && o.status !== 'ok') return null;
      return o.tick ? parseDirectBidsAsks(o.tick) : null;
    },
    minIntervalMs: 20_000,
    maxPairsPerCycle: 8,
    enabled: true,
    verifiedLive: true
  },
  {
    id: 'lbank',
    name: 'LBank',
    depthUrlTemplate: 'https://api.lbkex.com/v2/depth.do?symbol={SYMBOL}&size=50',
    mapSymbol: (pair) => {
      const sp = splitUsdtPair(pair);
      return sp ? `${sp.base.toLowerCase()}_usdt` : null;
    },
    parseBook: (json) => {
      if (!json || typeof json !== 'object') return null;
      const o = json as { result?: boolean | string; data?: { bids?: unknown; asks?: unknown } };
      if (o.result === false || o.result === 'false') return null;
      return parseNestedDataBidsAsks(o);
    },
    minIntervalMs: 25_000,
    maxPairsPerCycle: 6,
    enabled: true,
    verifiedLive: true
  },
  {
    id: 'bitmart',
    name: 'BitMart',
    depthUrlTemplate: 'https://api-cloud.bitmart.com/spot/quotation/v3/books?symbol={SYMBOL}&limit=50',
    mapSymbol: (pair) => {
      const sp = splitUsdtPair(pair);
      return sp ? `${sp.base}_USDT` : null;
    },
    parseBook: (json) => {
      if (!json || typeof json !== 'object') return null;
      const o = json as { code?: number; data?: { bids?: unknown; asks?: unknown } };
      if (o.code !== undefined && o.code !== 1000) return null;
      return parseNestedDataBidsAsks(o);
    },
    minIntervalMs: 30_000,
    maxPairsPerCycle: 0,
    enabled: false,
    verifiedLive: false,
    skipReason: 'DNS ENOTFOUND on api-cloud.bitmart.com / api-cloud-v2.bitmart.com from this host (verified 2026-12-25)'
  },
  {
    id: 'coinex',
    name: 'CoinEx',
    depthUrlTemplate: 'https://api.coinex.com/v2/spot/depth?market={SYMBOL}&limit=50&interval=0',
    mapSymbol: (pair) => {
      const sp = splitUsdtPair(pair);
      return sp ? `${sp.base}USDT` : null;
    },
    parseBook: (json) => {
      if (!json || typeof json !== 'object') return null;
      const o = json as { code?: number; data?: { depth?: { bids?: unknown; asks?: unknown } } };
      if (o.code !== undefined && o.code !== 0) return null;
      return o.data?.depth ? parseDirectBidsAsks(o.data.depth) : null;
    },
    minIntervalMs: 30_000,
    maxPairsPerCycle: 0,
    enabled: false,
    verifiedLive: false,
    skipReason: 'DNS ENOTFOUND on api.coinex.com (v1 & v2) from this host (verified 2026-12-25)'
  }
];

export interface VenuePairSnapshot {
  venueId: VenueId;
  venueName: string;
  symbol: string;
  mappedSymbol: string | null;
  status: 'live' | 'stale' | 'skipped' | 'error' | 'unavailable';
  bid: number | null;
  ask: number | null;
  mid: number | null;
  spreadBps: number | null;
  depth1PctUsd: number | null; // spoof-aware (excludes resting walls >=4x median unless seen >=2 polls)
  rawDepth1PctUsd: number | null;
  spoofExcludedUsd: number | null;
  updatedAt: number | null;
  lastError: string | null;
}

export interface PairMultiVenueSummary {
  symbol: string;
  binanceDepth1PctUsd: number | null;
  totalDepthAcrossVenuesUsd: number | null;
  executableFromBinance: false;
  totalDepthDisclaimer: string;
  venuesLiveCount: number;
  updatedAt: number | null;
  venues: VenuePairSnapshot[];
}

export interface MultiVenueLiquidityApiPayload {
  paperOnly: true;
  displayOnly: true;
  executableFromBinance: false;
  totalDepthDisclaimer: string;
  cadenceMs: number;
  updatedAt: number;
  venueStatus: Array<{
    id: VenueId;
    name: string;
    enabled: boolean;
    verifiedLive: boolean;
    depthUrlTemplate: string;
    lastSuccessAt: number | null;
    lastError: string | null;
    skipReason: string | null;
  }>;
  pairs: Record<string, PairMultiVenueSummary>;
}

/**
 * Updates per-(venue, symbol) wall persistence memory using the exact same
 * >=4x median / >=2 consecutive polls anti-spoofing rule as WhaleTracker.
 */
export function updateVenueWallMemoryAndDepth(
  book: ParsedBookLevels,
  prevWalls: WallMemory[],
  nowMs: number
): {
  bid: number;
  ask: number;
  mid: number;
  spreadBps: number;
  depth1PctUsd: number;
  rawDepth1PctUsd: number;
  spoofExcludedUsd: number;
  nextWalls: WallMemory[];
} | null {
  const validBids = book.bids.filter((b) => b.price > 0 && b.qty > 0).sort((a, b) => b.price - a.price);
  const validAsks = book.asks.filter((a) => a.price > 0 && a.qty > 0).sort((a, b) => a.price - b.price);
  if (validBids.length === 0 || validAsks.length === 0) return null;

  const bid = validBids[0].price;
  const ask = validAsks[0].price;
  const mid = (bid + ask) / 2;
  if (!Number.isFinite(mid) || mid <= 0 || ask < bid) return null;

  const allSizes = [...validBids.map((b) => b.qty), ...validAsks.map((a) => a.qty)].sort((a, b) => a - b);
  const medianSize = allSizes.length > 0 ? allSizes[Math.floor(allSizes.length / 2)] : 0;

  const detected: Array<{ side: 'bid' | 'ask'; price: number; multiple: number }> = [];
  if (medianSize > 0) {
    for (const b of validBids) {
      const mult = b.qty / medianSize;
      if (mult >= 4.0) detected.push({ side: 'bid', price: b.price, multiple: mult });
    }
    for (const a of validAsks) {
      const mult = a.qty / medianSize;
      if (mult >= 4.0) detected.push({ side: 'ask', price: a.price, multiple: mult });
    }
  }

  const nextWalls: WallMemory[] = detected.map((w) => {
    const matchedPrev = prevWalls.find(
      (pw) => pw.side === w.side && pw.price > 0 && Math.abs(pw.price - w.price) / w.price <= 0.0025
    );
    return {
      side: w.side,
      price: w.price,
      multiple: w.multiple,
      seenCount: matchedPrev ? matchedPrev.seenCount + 1 : 1,
      lastSeenAt: nowMs
    };
  });

  const depth = computeSpoofAwareDepth1Pct(validBids, validAsks, nextWalls);
  const spreadBps = round(((ask - bid) / mid) * 10_000, 2);

  return {
    bid,
    ask,
    mid,
    spreadBps,
    depth1PctUsd: depth.depth1PctUsd,
    rawDepth1PctUsd: depth.rawDepth1PctUsd,
    spoofExcludedUsd: depth.spoofExcludedUsd,
    nextWalls
  };
}

/**
 * Builds the polling target list:
 * - top 20 watchlist pairs (preserving Binance/major order)
 * - PLUS all MEXC-sourced watchlist pairs separately so MEXC is always active
 */
export function selectVenuePollSymbols(
  watchlist: Array<{ symbol: string; source: ExchangeSource }>,
  topN = VENUE_TOP_N_PAIRS
): { combined: string[]; mexcPairs: string[] } {
  const seen = new Set<string>();
  const combined: string[] = [];
  for (const w of watchlist.slice(0, topN)) {
    const s = w.symbol.toUpperCase();
    if (!seen.has(s)) {
      seen.add(s);
      combined.push(s);
    }
  }
  const mexcPairs: string[] = [];
  for (const w of watchlist) {
    if (w.source !== 'mexc') continue;
    const s = w.symbol.toUpperCase();
    if (!mexcPairs.includes(s)) mexcPairs.push(s);
    if (!seen.has(s)) {
      seen.add(s);
      combined.push(s);
    }
  }
  return { combined, mexcPairs };
}

export class VenueLiquidityTracker {
  private readonly configs: readonly VenueConfig[];
  private readonly fetchImpl: typeof fetch;
  private cache = new Map<string, VenuePairSnapshot>(); // `${venueId}:${symbol}`
  private wallMemory = new Map<string, WallMemory[]>();
  private lastVenuePollAt = new Map<VenueId, number>();
  private lastVenueSuccessAt = new Map<VenueId, number>();
  private lastVenueError = new Map<VenueId, string | null>();
  private cycleCursor = new Map<VenueId, number>();
  private timer: NodeJS.Timeout | null = null;
  private polling = false;

  constructor(options?: { configs?: readonly VenueConfig[]; fetchImpl?: typeof fetch }) {
    this.configs = options?.configs ?? VENUE_CONFIGS;
    this.fetchImpl = options?.fetchImpl ?? fetch;
  }

  start(getPairs: () => Array<{ symbol: string; source: ExchangeSource }>): void {
    if (this.timer) return;
    const skipped = this.configs.filter((v) => !v.enabled);
    if (skipped.length > 0) {
      console.log(
        `[venue-liq] Skipped ${skipped.length} unreachable venue(s): ${skipped.map((v) => `${v.name} (${v.skipReason ?? 'disabled'})`).join(' | ')}`
      );
    }
    const run = async () => {
      if (this.polling) return;
      this.polling = true;
      try {
        await this.pollAll(getPairs());
      } catch (err) {
        console.warn('[venue-liq] poll cycle error:', (err as Error).message);
      } finally {
        this.polling = false;
      }
    };
    void run();
    this.timer = setInterval(() => void run(), VENUE_POLL_CADENCE_MS);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async pollAll(watchlist: Array<{ symbol: string; source: ExchangeSource }>): Promise<void> {
    const nowMs = Date.now();
    const { combined, mexcPairs } = selectVenuePollSymbols(watchlist, VENUE_TOP_N_PAIRS);
    if (combined.length === 0) return;

    await Promise.allSettled(
      this.configs.map(async (venue) => {
        if (!venue.enabled || venue.maxPairsPerCycle <= 0) return;
        const lastPoll = this.lastVenuePollAt.get(venue.id) ?? 0;
        if (lastPoll > 0 && nowMs - lastPoll < venue.minIntervalMs) return;
        this.lastVenuePollAt.set(venue.id, nowMs);

        // MEXC explicitly polls MEXC-listed watchlist pairs + top slice so it's never starved
        const pool = venue.id === 'mexc' ? Array.from(new Set([...mexcPairs, ...combined])) : combined;
        const sliceCount = Math.min(venue.maxPairsPerCycle, pool.length);
        const startIdx = (this.cycleCursor.get(venue.id) ?? 0) % pool.length;
        const targets: string[] = [];
        for (let i = 0; i < sliceCount; i++) {
          targets.push(pool[(startIdx + i) % pool.length]);
        }
        this.cycleCursor.set(venue.id, (startIdx + sliceCount) % pool.length);

        // Gentle per-venue concurrency (max 3 at a time)
        for (let i = 0; i < targets.length; i += 3) {
          const batch = targets.slice(i, i + 3);
          await Promise.allSettled(batch.map((sym) => this.pollVenuePair(venue, sym)));
        }
      })
    );
  }

  async pollVenuePair(venue: VenueConfig, symbol: string): Promise<VenuePairSnapshot> {
    const sym = symbol.toUpperCase();
    const key = `${venue.id}:${sym}`;
    const prev = this.cache.get(key) ?? null;

    if (!venue.enabled) {
      const snap: VenuePairSnapshot = {
        venueId: venue.id,
        venueName: venue.name,
        symbol: sym,
        mappedSymbol: venue.mapSymbol(sym),
        status: 'skipped',
        bid: null,
        ask: null,
        mid: null,
        spreadBps: null,
        depth1PctUsd: null,
        rawDepth1PctUsd: null,
        spoofExcludedUsd: null,
        updatedAt: null,
        lastError: venue.skipReason ?? 'Disabled'
      };
      this.cache.set(key, snap);
      return snap;
    }

    const mapped = venue.mapSymbol(sym);
    if (!mapped) {
      const snap: VenuePairSnapshot = {
        venueId: venue.id,
        venueName: venue.name,
        symbol: sym,
        mappedSymbol: null,
        status: 'unavailable',
        bid: null,
        ask: null,
        mid: null,
        spreadBps: null,
        depth1PctUsd: null,
        rawDepth1PctUsd: null,
        spoofExcludedUsd: null,
        updatedAt: null,
        lastError: `Unmapped symbol ${sym}`
      };
      this.cache.set(key, snap);
      return snap;
    }

    const url = venue.depthUrlTemplate.replace('{SYMBOL}', encodeURIComponent(mapped));
    try {
      const res = await this.fetchImpl(url, {
        signal: AbortSignal.timeout(6_000),
        headers: { 'User-Agent': 'KrutonsDesk/1.0' }
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const json = (await res.json()) as unknown;
      const parsed = venue.parseBook(json);
      if (!parsed) {
        throw new Error('Invalid or empty order-book payload');
      }
      const nowMs = Date.now();
      const prevWalls = this.wallMemory.get(key) ?? [];
      const computed = updateVenueWallMemoryAndDepth(parsed, prevWalls, nowMs);
      if (!computed) {
        throw new Error('Malformed bid/ask levels');
      }
      this.wallMemory.set(key, computed.nextWalls);
      this.lastVenueSuccessAt.set(venue.id, nowMs);
      this.lastVenueError.set(venue.id, null);

      const snap: VenuePairSnapshot = {
        venueId: venue.id,
        venueName: venue.name,
        symbol: sym,
        mappedSymbol: mapped,
        status: 'live',
        bid: computed.bid,
        ask: computed.ask,
        mid: computed.mid,
        spreadBps: computed.spreadBps,
        depth1PctUsd: computed.depth1PctUsd,
        rawDepth1PctUsd: computed.rawDepth1PctUsd,
        spoofExcludedUsd: computed.spoofExcludedUsd,
        updatedAt: nowMs,
        lastError: null
      };
      this.cache.set(key, snap);
      return snap;
    } catch (err) {
      const msg = (err as Error).message || 'Fetch error';
      this.lastVenueError.set(venue.id, `${sym}: ${msg}`);
      // Keep previous good snapshot on transient failure (mark stale) — never crash
      if (prev && prev.depth1PctUsd !== null) {
        const retained: VenuePairSnapshot = { ...prev, status: 'stale', lastError: msg };
        this.cache.set(key, retained);
        return retained;
      }
      const failed: VenuePairSnapshot = {
        venueId: venue.id,
        venueName: venue.name,
        symbol: sym,
        mappedSymbol: mapped,
        status: 'error',
        bid: null,
        ask: null,
        mid: null,
        spreadBps: null,
        depth1PctUsd: null,
        rawDepth1PctUsd: null,
        spoofExcludedUsd: null,
        updatedAt: null,
        lastError: msg
      };
      this.cache.set(key, failed);
      return failed;
    }
  }

  getApiPayload(filterSymbol?: string): MultiVenueLiquidityApiPayload {
    const symFilter = filterSymbol ? filterSymbol.trim().toUpperCase() : null;
    const allSymbols = new Set<string>();
    for (const snap of this.cache.values()) {
      if (!symFilter || snap.symbol === symFilter) allSymbols.add(snap.symbol);
    }
    if (symFilter && allSymbols.size === 0) allSymbols.add(symFilter);

    const pairs: Record<string, PairMultiVenueSummary> = {};
    for (const sym of Array.from(allSymbols).sort()) {
      const venues: VenuePairSnapshot[] = this.configs.map((cfg) => {
        const existing = this.cache.get(`${cfg.id}:${sym}`);
        if (existing) return existing;
        return {
          venueId: cfg.id,
          venueName: cfg.name,
          symbol: sym,
          mappedSymbol: cfg.mapSymbol(sym),
          status: cfg.enabled ? 'unavailable' : 'skipped',
          bid: null,
          ask: null,
          mid: null,
          spreadBps: null,
          depth1PctUsd: null,
          rawDepth1PctUsd: null,
          spoofExcludedUsd: null,
          updatedAt: null,
          lastError: cfg.enabled ? null : (cfg.skipReason ?? 'Disabled')
        };
      });

      const binanceSnap = venues.find((v) => v.venueId === 'binance');
      const liveWithDepth = venues.filter(
        (v) => (v.status === 'live' || v.status === 'stale') && typeof v.depth1PctUsd === 'number'
      );
      const totalDepth =
        liveWithDepth.length > 0
          ? round(liveWithDepth.reduce((s, v) => s + (v.depth1PctUsd ?? 0), 0), 2)
          : null;
      const latestUpdate =
        liveWithDepth.length > 0
          ? Math.max(...liveWithDepth.map((v) => v.updatedAt ?? 0))
          : null;

      pairs[sym] = {
        symbol: sym,
        binanceDepth1PctUsd: binanceSnap?.depth1PctUsd ?? null,
        totalDepthAcrossVenuesUsd: totalDepth,
        executableFromBinance: false,
        totalDepthDisclaimer: TOTAL_DEPTH_DISCLAIMER,
        venuesLiveCount: venues.filter((v) => v.status === 'live').length,
        updatedAt: latestUpdate,
        venues
      };
    }

    return {
      paperOnly: true,
      displayOnly: true,
      executableFromBinance: false,
      totalDepthDisclaimer: TOTAL_DEPTH_DISCLAIMER,
      cadenceMs: VENUE_POLL_CADENCE_MS,
      updatedAt: Date.now(),
      venueStatus: this.configs.map((v) => ({
        id: v.id,
        name: v.name,
        enabled: v.enabled,
        verifiedLive: v.verifiedLive,
        depthUrlTemplate: v.depthUrlTemplate,
        lastSuccessAt: this.lastVenueSuccessAt.get(v.id) ?? null,
        lastError: this.lastVenueError.get(v.id) ?? null,
        skipReason: v.skipReason ?? null
      })),
      pairs
    };
  }
}
