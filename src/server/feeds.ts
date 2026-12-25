import EventEmitter from 'events';
import WebSocket from 'ws';
import type { Candle, ExchangeSource, FeedHealth, Timeframe } from '../shared/types';
import { clamp } from './indicators';

export interface TickerTick {
  symbol: string;
  source: ExchangeSource;
  price: number;
  prevPrice: number;
  priceChange24h: number;
  quoteVolume24h: number;
  high24h?: number;
  low24h?: number;
  bid?: number;
  ask?: number;
  spreadBps: number;
  timestamp: number;
}

export interface KlineTick {
  symbol: string;
  source: ExchangeSource;
  timeframe: Timeframe;
  candle: Candle;
  closed: boolean;
  timestamp: number;
}

export interface WatchSymbol {
  symbol: string;
  source: ExchangeSource;
  isMajor: boolean;
  quoteVolume24h: number;
  priceChange24h: number;
  volatilityPct: number;
}

const MAJORS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
export const BINANCE_UNIVERSE_MAX_PAIRS = 100;
export const BINANCE_MIN_QUOTE_VOL_24H = 1_000_000; // $1M minimum 24h quote volume
export const BINANCE_MAX_SPREAD_BPS = 30; // 30 bps maximum bid-ask spread

const EXCLUDED_BASES = new Set([
  'USDC',
  'FDUSD',
  'TUSD',
  'BUSD',
  'USDP',
  'DAI',
  'EUR',
  'GBP',
  'AEUR',
  'USDS',
  'EURI',
  'USD1',
  'XUSD',
  'RLUSD',
  'BFUSD',
  'USD0',
  'RWUSD',
  'USDE',
  'U',
  'WBTC',
  'WBETH',
  'STETH',
  'PAXG',
  'XAUT'
]);
// Tokenized equity / ETF / index tickers listed on Binance Spot (spot-crypto universe only)
const EXCLUDED_STOCK_BASES = new Set([
  'SOXLB', 'SOXSB', 'SNXXB', 'NVDAB', 'SNDKB', 'ANTB', 'MSTRB', 'MUB', 'CRCLB',
  'GOOGLB', 'SPCXB', 'BNCB', 'BNCD', 'INTCB', 'TQQQB', 'QQQB', 'KORUB', 'TSLAB',
  'NBISB', 'BMNRB', 'EWYB', 'COINB', 'SKHYB', 'MINIMAXB', 'LITEB', 'TSMB', 'MRVLB',
  'BABAB', 'SKDDB', 'IRENB', 'DRAMB', 'MUUB', 'CRWVB', 'AVGOB', 'MRNAB', 'AXTIB',
  'AAPLB', 'MSFTB', 'AMZNB', 'METAB', 'PLTRB', 'AMDB', 'NFLXB', 'HOODB', 'GLDB',
  'SLVB', 'SPYB'
]);
const EXCLUDED_SUFFIX_RE = /(UP|DOWN|BULL|BEAR)USDT$/;

export function isValidSpotPair(symbol: string): boolean {
  if (!symbol.endsWith('USDT')) return false;
  if (EXCLUDED_SUFFIX_RE.test(symbol)) return false;
  const base = symbol.slice(0, -4);
  if (EXCLUDED_BASES.has(base) || EXCLUDED_STOCK_BASES.has(base)) return false;
  if (base.length < 2 || !/^[A-Z0-9]+$/.test(base)) return false;
  return true;
}

export class MarketFeedManager extends EventEmitter {
  private binanceWs: WebSocket | null = null;
  private mexcWs: WebSocket | null = null;
  private binanceReconnectTimer: NodeJS.Timeout | null = null;
  private mexcReconnectTimer: NodeJS.Timeout | null = null;
  private mexcPollTimer: NodeJS.Timeout | null = null;
  private healthTimer: NodeJS.Timeout | null = null;
  private discoveryTimer: NodeJS.Timeout | null = null;
  private binanceBackoff = 1500;
  private mexcBackoff = 2000;
  private stopped = false;

  private watchlist: WatchSymbol[] = [];
  private activeChartSymbol = 'BTCUSDT';
  private activeChartSource: ExchangeSource = 'binance';
  private tickers = new Map<string, TickerTick>(); // key `${source}:${symbol}`
  private klines = new Map<string, Candle[]>(); // key `${source}:${symbol}:${tf}`
  private htfCandles = new Map<string, { d1: Candle[]; h4: Candle[]; updatedAt: number }>(); // `${source}:${symbol}`
  private htfTimer: NodeJS.Timeout | null = null;
  private lastMexcWsMsgAt = 0;

  private binanceHealth: FeedHealth = {
    source: 'binance',
    status: 'disconnected',
    lastTickAt: null,
    latencyMs: null,
    symbolsLive: 0,
    reconnectCount: 0,
    lastError: null,
    lastGoodRefreshAt: null,
    refreshFailed: false,
    lastRefreshError: null
  };

  private mexcHealth: FeedHealth = {
    source: 'mexc',
    status: 'disconnected',
    lastTickAt: null,
    latencyMs: null,
    symbolsLive: 0,
    reconnectCount: 0,
    lastError: null,
    lastGoodRefreshAt: null,
    refreshFailed: false,
    lastRefreshError: null
  };

  private refreshInFlight = false;
  private binanceSubscribedStreams = new Set<string>();
  private binanceSubId = 1;

  private customWatchlist: string[] = [];

  setCustomWatchlist(symbols: string[]): void {
    this.customWatchlist = symbols
      .map((s) => s.trim().toUpperCase())
      .filter((s) => s.endsWith('USDT') && s.length >= 5);
  }

  getWatchlist(): WatchSymbol[] {
    return this.watchlist;
  }

  getHealth(): FeedHealth[] {
    return [{ ...this.binanceHealth }, { ...this.mexcHealth }];
  }

  isFeedFresh(source: ExchangeSource, maxAgeMs = 18_000): boolean {
    const h = source === 'binance' ? this.binanceHealth : this.mexcHealth;
    if (!h.lastTickAt) return false;
    return Date.now() - h.lastTickAt <= maxAgeMs;
  }

  getTicker(symbol: string, source?: ExchangeSource): TickerTick | undefined {
    if (source) return this.tickers.get(`${source}:${symbol}`);
    return this.tickers.get(`binance:${symbol}`) ?? this.tickers.get(`mexc:${symbol}`);
  }

  getAllTickers(): TickerTick[] {
    return Array.from(this.tickers.values());
  }

  getCandles(symbol: string, timeframe: Timeframe, source?: ExchangeSource): Candle[] {
    const s = source ?? this.resolveSource(symbol);
    return this.klines.get(`${s}:${symbol}:${timeframe}`) ?? [];
  }

  getHtfCandles(symbol: string, source?: ExchangeSource): { d1: Candle[]; h4: Candle[]; updatedAt: number } {
    const s = source ?? this.resolveSource(symbol);
    return this.htfCandles.get(`${s}:${symbol}`) ?? { d1: [], h4: [], updatedAt: 0 };
  }

  async hydrateHtfCandles(symbols: Array<{ symbol: string; source: ExchangeSource }>): Promise<void> {
    const fetchRaw = async (sym: string, src: ExchangeSource, interval: '4h' | '1d', limit: number): Promise<Candle[]> => {
      try {
        const mexcInterval = interval === '4h' ? '4h' : '1d';
        const url =
          src === 'mexc'
            ? `https://api.mexc.com/api/v3/klines?symbol=${sym}&interval=${mexcInterval}&limit=${Math.min(500, limit)}`
            : `https://api.binance.com/api/v3/klines?symbol=${sym}&interval=${interval}&limit=${limit}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) return [];
        const rows = (await res.json()) as Array<Array<string | number>>;
        if (!Array.isArray(rows)) return [];
        return rows
          .map((r) => ({
            time: Math.floor(Number(r[0]) / 1000),
            open: Number(r[1]),
            high: Number(r[2]),
            low: Number(r[3]),
            close: Number(r[4]),
            volume: Number(r[5]),
            quoteVolume: Number(r[7] ?? Number(r[5]) * Number(r[4])),
            closed: true
          }))
          .filter((c) => Number.isFinite(c.time) && c.close > 0)
          .sort((a, b) => a.time - b.time);
      } catch {
        return [];
      }
    };

    for (let i = 0; i < symbols.length; i += 6) {
      if (this.stopped) break;
      const batch = symbols.slice(i, i + 6);
      await Promise.allSettled(
        batch.map(async (w) => {
          const [d1, h4] = await Promise.all([
            fetchRaw(w.symbol, w.source, '1d', 260),
            fetchRaw(w.symbol, w.source, '4h', 250)
          ]);
          if (d1.length > 0 || h4.length > 0) {
            this.htfCandles.set(`${w.source}:${w.symbol}`, { d1, h4, updatedAt: Date.now() });
          }
        })
      );
      if (i + 6 < symbols.length) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
  }

  resolveSource(symbol: string): ExchangeSource {
    const match = this.watchlist.find((w) => w.symbol === symbol);
    if (match) return match.source;
    if (this.tickers.has(`binance:${symbol}`)) return 'binance';
    if (this.tickers.has(`mexc:${symbol}`)) return 'mexc';
    return 'binance';
  }

  async discoverUniverse(): Promise<WatchSymbol[]> {
    const { merged } = await this.discoverUniverseWithStatus();
    return merged;
  }

  private async discoverUniverseWithStatus(): Promise<{
    merged: WatchSymbol[];
    binanceOk: boolean;
    mexcOk: boolean;
  }> {
    const prevBinancePairs = this.watchlist.filter((w) => w.source === 'binance');
    const prevMexcPairs = this.watchlist.filter((w) => w.source === 'mexc');

    const binancePairs: WatchSymbol[] = [];
    const binanceSet = new Set<string>();
    let binanceOk = false;
    let binanceError: string | null = null;

    // 1. Binance 24hr tickers (public, no key)
    try {
      const res = await fetch('https://api.binance.com/api/v3/ticker/24hr', {
        signal: AbortSignal.timeout(10_000)
      });
      if (!res.ok) {
        binanceError = `HTTP ${res.status}`;
      } else {
        const data = (await res.json()) as Array<{
          symbol: string;
          lastPrice: string;
          priceChangePercent: string;
          quoteVolume: string;
          highPrice: string;
          lowPrice: string;
          bidPrice: string;
          askPrice: string;
        }>;
        if (!Array.isArray(data) || data.length === 0) {
          binanceError = 'Empty or invalid ticker payload';
        } else {
          const candidates: WatchSymbol[] = [];
          for (const t of data) {
            if (!isValidSpotPair(t.symbol)) continue;
            const qv = Number(t.quoteVolume);
            const price = Number(t.lastPrice);
            const high = Number(t.highPrice);
            const low = Number(t.lowPrice);
            const chg = Number(t.priceChangePercent);
            if (!Number.isFinite(qv) || !Number.isFinite(price) || price <= 0) continue;
            binanceSet.add(t.symbol);

            const bid = Number(t.bidPrice);
            const ask = Number(t.askPrice);
            const spreadBps =
              Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask >= bid
                ? ((ask - bid) / ((ask + bid) / 2)) * 10_000
                : Infinity;
            const volPct = low > 0 ? ((high - low) / low) * 100 : Math.abs(chg);
            const isPinned = MAJORS.includes(t.symbol) || this.customWatchlist.includes(t.symbol);
            if (isPinned) {
              binancePairs.push({
                symbol: t.symbol,
                source: 'binance',
                isMajor: MAJORS.includes(t.symbol),
                quoteVolume24h: qv,
                priceChange24h: chg,
                volatilityPct: volPct
              });
              this.seedTicker('binance', t.symbol, price, chg, qv, bid, ask, high, low);
            } else if (qv >= BINANCE_MIN_QUOTE_VOL_24H && spreadBps <= BINANCE_MAX_SPREAD_BPS) {
              candidates.push({
                symbol: t.symbol,
                source: 'binance',
                isMajor: false,
                quoteVolume24h: qv,
                priceChange24h: chg,
                volatilityPct: volPct
              });
              this.seedTicker('binance', t.symbol, price, chg, qv, bid, ask, high, low);
            }
          }
          // Stage 2: Rank ALL qualifying Binance USDT pairs by 24h quote volume descending
          candidates.sort((a, b) => b.quoteVolume24h - a.quoteVolume24h);
          for (const c of candidates) {
            if (binancePairs.length >= BINANCE_UNIVERSE_MAX_PAIRS) break;
            if (!binancePairs.some((p) => p.symbol === c.symbol)) {
              binancePairs.push(c);
            }
          }
          binancePairs.sort((a, b) => b.quoteVolume24h - a.quoteVolume24h);
          if (binanceSet.size > 0 && binancePairs.length > 0) {
            binanceOk = true;
          } else {
            binanceError = 'No valid spot pairs returned';
          }
        }
      }
    } catch (err) {
      binanceError = (err as Error).message;
    }

    let finalBinancePairs: WatchSymbol[];
    if (binanceOk) {
      finalBinancePairs = binancePairs;
      // Fallback majors only if the valid dataset somehow omitted BTCUSDT
      if (!finalBinancePairs.some((p) => p.symbol === 'BTCUSDT')) {
        for (const m of MAJORS) {
          finalBinancePairs.push({
            symbol: m,
            source: 'binance',
            isMajor: true,
            quoteVolume24h: 100_000_000,
            priceChange24h: 0,
            volatilityPct: 3
          });
        }
      }
      this.binanceHealth.lastGoodRefreshAt = Date.now();
      this.binanceHealth.refreshFailed = false;
      this.binanceHealth.lastRefreshError = null;
    } else {
      const errMsg = binanceError ?? 'Unknown refresh error';
      this.binanceHealth.refreshFailed = true;
      this.binanceHealth.lastRefreshError = errMsg;
      this.binanceHealth.lastError = `Universe refresh failed: ${errMsg}`;
      if (prevBinancePairs.length > 0) {
        finalBinancePairs = prevBinancePairs;
        for (const p of prevBinancePairs) {
          binanceSet.add(p.symbol);
        }
        console.warn(
          `[feeds] Binance universe refresh failed (${errMsg}); keeping previous ${prevBinancePairs.length} pairs, will retry next cycle.`
        );
      } else {
        // Cold initial start only: seed majors so engine can boot and retry next cycle
        finalBinancePairs = MAJORS.map((m) => ({
          symbol: m,
          source: 'binance' as const,
          isMajor: true,
          quoteVolume24h: 100_000_000,
          priceChange24h: 0,
          volatilityPct: 3
        }));
        console.warn(
          `[feeds] Binance initial universe discovery failed (${errMsg}); seeding ${finalBinancePairs.length} majors until next retry.`
        );
      }
    }

    // 2. MEXC secondary low-cap pairs NOT on Binance
    const mexcPairs: WatchSymbol[] = [];
    let mexcOk = false;
    let mexcError: string | null = null;
    try {
      const res = await fetch('https://api.mexc.com/api/v3/ticker/24hr', {
        signal: AbortSignal.timeout(10_000)
      });
      if (!res.ok) {
        mexcError = `HTTP ${res.status}`;
      } else {
        const data = (await res.json()) as Array<{
          symbol: string;
          lastPrice: string;
          priceChangePercent: string;
          quoteVolume: string;
          highPrice: string;
          lowPrice: string;
          bidPrice: string;
          askPrice: string;
        }>;
        if (!Array.isArray(data) || data.length === 0) {
          mexcError = 'Empty or invalid ticker payload';
        } else {
          const candidates: WatchSymbol[] = [];
          for (const t of data) {
            if (!isValidSpotPair(t.symbol)) continue;
            if (binanceSet.has(t.symbol) && !this.customWatchlist.includes(t.symbol)) continue;
            const qv = Number(t.quoteVolume);
            const price = Number(t.lastPrice);
            const high = Number(t.highPrice);
            const low = Number(t.lowPrice);
            // MEXC returns priceChangePercent as decimal (e.g. 0.0163 = 1.63%)
            let chg = Number(t.priceChangePercent);
            if (Math.abs(chg) < 3) chg = chg * 100;
            if (!Number.isFinite(qv) || !Number.isFinite(price) || price <= 0) continue;
            if (qv < 400_000) continue;
            const volPct = low > 0 ? ((high - low) / low) * 100 : Math.abs(chg);
            if (volPct < 4 && !this.customWatchlist.includes(t.symbol)) continue;
            candidates.push({
              symbol: t.symbol,
              source: 'mexc',
              isMajor: false,
              quoteVolume24h: qv,
              priceChange24h: chg,
              volatilityPct: volPct
            });
            this.seedTicker('mexc', t.symbol, price, chg, qv, Number(t.bidPrice), Number(t.askPrice), high, low);
          }
          candidates.sort((a, b) => {
            const sa = a.volatilityPct * Math.log10(Math.max(10, a.quoteVolume24h));
            const sb = b.volatilityPct * Math.log10(Math.max(10, b.quoteVolume24h));
            return sb - sa;
          });
          for (const c of candidates.slice(0, 5)) {
            mexcPairs.push(c);
          }
          if (mexcPairs.length > 0) {
            mexcOk = true;
          } else {
            mexcError = 'No qualifying MEXC pairs returned';
          }
        }
      }
    } catch (err) {
      mexcError = (err as Error).message;
    }

    let finalMexcPairs: WatchSymbol[];
    if (mexcOk) {
      finalMexcPairs = mexcPairs;
      this.mexcHealth.lastGoodRefreshAt = Date.now();
      this.mexcHealth.refreshFailed = false;
      this.mexcHealth.lastRefreshError = null;
    } else {
      const errMsg = mexcError ?? 'Unknown refresh error';
      this.mexcHealth.refreshFailed = true;
      this.mexcHealth.lastRefreshError = errMsg;
      this.mexcHealth.lastError = `Universe refresh failed: ${errMsg}`;
      if (prevMexcPairs.length > 0) {
        finalMexcPairs = prevMexcPairs;
        console.warn(
          `[feeds] MEXC universe refresh failed (${errMsg}); keeping previous ${prevMexcPairs.length} pairs, will retry next cycle.`
        );
      } else {
        finalMexcPairs = [];
        console.warn(`[feeds] MEXC initial universe discovery failed (${errMsg}); will retry next cycle.`);
      }
    }

    const merged = [...finalBinancePairs, ...finalMexcPairs];
    this.watchlist = merged;
    this.binanceHealth.symbolsLive = finalBinancePairs.length;
    this.mexcHealth.symbolsLive = finalMexcPairs.length;
    return { merged, binanceOk, mexcOk };
  }

  private seedTicker(
    source: ExchangeSource,
    symbol: string,
    price: number,
    chg: number,
    qv: number,
    bid: number,
    ask: number,
    high?: number,
    low?: number
  ): void {
    const key = `${source}:${symbol}`;
    const existing = this.tickers.get(key);
    const spreadBps =
      Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask >= bid
        ? ((ask - bid) / ((ask + bid) / 2)) * 10_000
        : 8;
    const tick: TickerTick = {
      symbol,
      source,
      price,
      prevPrice: existing?.price ?? price,
      priceChange24h: Number.isFinite(chg) ? chg : 0,
      quoteVolume24h: Number.isFinite(qv) ? qv : 0,
      high24h: high,
      low24h: low,
      bid: Number.isFinite(bid) && bid > 0 ? bid : undefined,
      ask: Number.isFinite(ask) && ask > 0 ? ask : undefined,
      spreadBps: clamp(spreadBps, 0.5, 250),
      timestamp: Date.now()
    };
    this.tickers.set(key, tick);
  }

  async fetchHistoricalKlines(
    symbol: string,
    source: ExchangeSource,
    timeframe: Timeframe,
    limit = 1000,
    days?: number
  ): Promise<Candle[]> {
    const intervalMapBinance: Record<Timeframe, string> = {
      '1m': '1m',
      '5m': '5m',
      '15m': '15m',
      '1h': '1h'
    };
    const intervalMapMexc: Record<Timeframe, string> = {
      '1m': '1m',
      '5m': '5m',
      '15m': '15m',
      '1h': '60m'
    };

    const tfSeconds: Record<Timeframe, number> = {
      '1m': 60,
      '5m': 300,
      '15m': 900,
      '1h': 3600
    };

    const targetBars = days ? Math.ceil((days * 86400) / tfSeconds[timeframe]) : limit;
    const collected: Candle[] = [];

    if (source === 'binance') {
      let endTime: number | undefined;
      let remaining = targetBars;
      let guard = 0;
      while (remaining > 0 && guard < 4) {
        guard++;
        const batchSize = Math.min(1000, remaining);
        const url =
          `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${intervalMapBinance[timeframe]}&limit=${batchSize}` +
          (endTime ? `&endTime=${endTime}` : '');
        const res = await fetch(url, { signal: AbortSignal.timeout(12_000) });
        if (!res.ok) break;
        const rows = (await res.json()) as Array<Array<string | number>>;
        if (!Array.isArray(rows) || rows.length === 0) break;
        const parsed = rows.map((r) => ({
          time: Math.floor(Number(r[0]) / 1000),
          open: Number(r[1]),
          high: Number(r[2]),
          low: Number(r[3]),
          close: Number(r[4]),
          volume: Number(r[5]),
          quoteVolume: Number(r[7]),
          closed: true
        }));
        collected.unshift(...parsed);
        remaining -= parsed.length;
        const oldestMs = Number(rows[0][0]);
        endTime = oldestMs - 1;
        if (parsed.length < batchSize) break;
      }
    } else {
      const batchSize = Math.min(500, targetBars);
      const url = `https://api.mexc.com/api/v3/klines?symbol=${symbol}&interval=${intervalMapMexc[timeframe]}&limit=${batchSize}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(12_000) });
      if (res.ok) {
        const rows = (await res.json()) as Array<Array<string | number>>;
        if (Array.isArray(rows)) {
          for (const r of rows) {
            collected.push({
              time: Math.floor(Number(r[0]) / 1000),
              open: Number(r[1]),
              high: Number(r[2]),
              low: Number(r[3]),
              close: Number(r[4]),
              volume: Number(r[5]),
              quoteVolume: Number(r[7] ?? Number(r[5]) * Number(r[4])),
              closed: true
            });
          }
        }
      }
    }

    // Deduplicate and sort ascending
    const map = new Map<number, Candle>();
    for (const c of collected) {
      if (Number.isFinite(c.time) && Number.isFinite(c.close) && c.close > 0) {
        map.set(c.time, c);
      }
    }
    const sorted = Array.from(map.values()).sort((a, b) => a.time - b.time);
    return sorted;
  }

  async hydrateSymbolKlines(symbol: string, source: ExchangeSource, timeframes: Timeframe[] = ['1m', '5m', '15m', '1h']): Promise<void> {
    await Promise.all(
      timeframes.map(async (tf) => {
        try {
          const limit = tf === '1h' ? 280 : 180;
          const candles = await this.fetchHistoricalKlines(symbol, source, tf, limit);
          if (candles.length > 0) {
            this.klines.set(`${source}:${symbol}:${tf}`, candles);
          }
        } catch {
          // Non-fatal; live WS will still fill ticks
        }
      })
    );
  }

  async setActiveChartSymbol(symbol: string, source?: ExchangeSource): Promise<void> {
    const s = source ?? this.resolveSource(symbol);
    this.activeChartSymbol = symbol;
    this.activeChartSource = s;
    if (s === 'binance') {
      this.subscribeBinanceChartStreams(symbol);
    }
    if (this.getCandles(symbol, '1m', s).length < 50) {
      await this.hydrateSymbolKlines(symbol, s, ['1m', '5m', '15m', '1h']);
    }
  }

  private subscribeBinanceStreams(streams: string[]): void {
    const ws = this.binanceWs;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const fresh = streams.filter((st) => !this.binanceSubscribedStreams.has(st));
    if (fresh.length === 0) return;
    for (let i = 0; i < fresh.length; i += 50) {
      const chunk = fresh.slice(i, i + 50);
      for (const st of chunk) this.binanceSubscribedStreams.add(st);
      try {
        ws.send(JSON.stringify({ method: 'SUBSCRIBE', params: chunk, id: this.binanceSubId++ }));
      } catch {
        // non-fatal
      }
    }
  }

  private subscribeBinanceChartStreams(symbol: string): void {
    const sym = symbol.toLowerCase();
    this.subscribeBinanceStreams([
      `${sym}@miniTicker`,
      `${sym}@bookTicker`,
      `${sym}@kline_1m`,
      `${sym}@kline_5m`,
      `${sym}@kline_15m`
    ]);
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.discoverUniverse();
    console.log(
      `[feeds] Stage 2 universe ready: ${this.watchlist.length} pairs (${this.binanceHealth.symbolsLive} Binance USDT [qv>=$${BINANCE_MIN_QUOTE_VOL_24H / 1e6}M, spread<=${BINANCE_MAX_SPREAD_BPS}bps, max ${BINANCE_UNIVERSE_MAX_PAIRS}], ${this.mexcHealth.symbolsLive} MEXC)`
    );

    // Connect live WebSockets immediately so tick-by-tick prices flow right away
    this.connectBinanceWs();
    this.connectMexcWs();

    // Hydrate majors synchronously (fast startup), then batch-hydrate the rest throttled
    const majors = this.watchlist.filter((w) => w.isMajor);
    const rest = this.watchlist.filter((w) => !w.isMajor);
    await Promise.allSettled(
      majors.map((w) => this.hydrateSymbolKlines(w.symbol, w.source, ['1m', '5m', '15m', '1h']))
    );
    void (async () => {
      for (let i = 0; i < rest.length; i += 8) {
        if (this.stopped) break;
        const batch = rest.slice(i, i + 8);
        await Promise.allSettled(
          batch.map((w) =>
            this.hydrateSymbolKlines(w.symbol, w.source, w.source === 'mexc' ? ['15m', '1h'] : ['1h'])
          )
        );
        if (i + 8 < rest.length) {
          await new Promise((r) => setTimeout(r, 120));
        }
      }
    })();

    // Health watchdog checks staleness every 3s
    this.healthTimer = setInterval(() => {
      const now = Date.now();
      for (const h of [this.binanceHealth, this.mexcHealth]) {
        if (h.lastTickAt && now - h.lastTickAt > 20_000 && h.status === 'connected') {
          h.status = 'stale';
        }
      }
      // If MEXC WS is silent for >6s, poll public REST tickers so low-cap prices stay fresh
      if (this.mexcHealth.symbolsLive > 0 && now - this.lastMexcWsMsgAt > 6_000) {
        void this.pollMexcTickers();
      }
    }, 3_000);

    // Refresh universe rotation every 15 minutes
    this.discoveryTimer = setInterval(() => {
      void this.refreshUniverse();
    }, 15 * 60_000);

    // Hydrate 1d + 4h candles for validated live daily-squeeze strategies (refresh every 15 min)
    void this.hydrateHtfCandles(this.watchlist.map((w) => ({ symbol: w.symbol, source: w.source })));
    this.htfTimer = setInterval(() => {
      void this.hydrateHtfCandles(this.watchlist.map((w) => ({ symbol: w.symbol, source: w.source })));
    }, 15 * 60_000);
  }

  async refreshUniverse(): Promise<{ binanceOk: boolean; mexcOk: boolean; pairs: number }> {
    if (this.stopped || this.refreshInFlight) {
      return { binanceOk: false, mexcOk: false, pairs: this.watchlist.length };
    }
    this.refreshInFlight = true;
    try {
      const prevBinanceKey = this.watchlist
        .filter((w) => w.source === 'binance')
        .map((w) => w.symbol)
        .sort()
        .join(',');
      const prevAllKey = this.watchlist.map((w) => `${w.source}:${w.symbol}`).sort().join(',');

      const { merged, binanceOk, mexcOk } = await this.discoverUniverseWithStatus();

      const nextBinanceKey = merged
        .filter((w) => w.source === 'binance')
        .map((w) => w.symbol)
        .sort()
        .join(',');
      const nextAllKey = merged.map((w) => `${w.source}:${w.symbol}`).sort().join(',');

      if ((binanceOk || mexcOk) && prevAllKey !== nextAllKey) {
        const added = merged.filter((w) => !this.klines.has(`${w.source}:${w.symbol}:1h`));
        if (added.length > 0) {
          void (async () => {
            for (let i = 0; i < added.length; i += 6) {
              if (this.stopped) break;
              await Promise.allSettled(
                added.slice(i, i + 6).map((w) =>
                  this.hydrateSymbolKlines(w.symbol, w.source, w.source === 'mexc' ? ['15m', '1h'] : ['1h'])
                )
              );
              if (i + 6 < added.length) await new Promise((r) => setTimeout(r, 120));
            }
          })();
          void this.hydrateHtfCandles(added.map((w) => ({ symbol: w.symbol, source: w.source })));
        }
      }
      // Only reconnect Binance WS when a succeeding Binance refresh changed its symbol set
      if (binanceOk && prevBinanceKey !== nextBinanceKey) {
        this.reconnectBinanceNow();
      }
      return { binanceOk, mexcOk, pairs: merged.length };
    } finally {
      this.refreshInFlight = false;
    }
  }

  private reconnectBinanceNow(): void {
    if (this.binanceWs) {
      try {
        this.binanceWs.removeAllListeners();
        this.binanceWs.close();
      } catch {
        // ignore
      }
      this.binanceWs = null;
    }
    this.connectBinanceWs();
  }

  private connectBinanceWs(): void {
    if (this.stopped) return;
    const binanceSymbols = this.watchlist.filter((w) => w.source === 'binance').map((w) => w.symbol.toLowerCase());
    if (binanceSymbols.length === 0) return;

    // Subscribe via SUBSCRIBE JSON frames after open (avoids giant URL limits at 100 pairs)
    const streams: string[] = [];
    for (const sym of binanceSymbols) {
      streams.push(`${sym}@miniTicker`);
    }
    // Real-time bid/ask spread for top 20 by 24h quote volume
    for (const sym of binanceSymbols.slice(0, 20)) {
      streams.push(`${sym}@bookTicker`);
    }
    // Live 1m/5m/15m klines for top 15 + active chart symbol (all 100 also update active candles per tick)
    const klineSet = new Set<string>(binanceSymbols.slice(0, 15));
    if (this.activeChartSource === 'binance') {
      klineSet.add(this.activeChartSymbol.toLowerCase());
    }
    for (const sym of klineSet) {
      streams.push(`${sym}@kline_1m`);
      streams.push(`${sym}@kline_5m`);
      streams.push(`${sym}@kline_15m`);
    }

    const url = 'wss://stream.binance.com:9443/stream';
    this.binanceHealth.status = this.binanceHealth.reconnectCount > 0 ? 'reconnecting' : 'disconnected';

    try {
      const ws = new WebSocket(url);
      this.binanceWs = ws;

      ws.on('open', () => {
        this.binanceBackoff = 1500;
        this.binanceSubscribedStreams.clear();
        this.binanceHealth.status = 'connected';
        this.binanceHealth.lastError = null;
        this.subscribeBinanceStreams(streams);
      });

      ws.on('message', (raw) => {
        const now = Date.now();
        try {
          const msg = JSON.parse(raw.toString()) as { stream?: string; data?: Record<string, unknown> };
          const d = msg.data;
          if (!d) return;
          const ev = String(d.e ?? '');

          if (ev === '24hrMiniTicker') {
            const symbol = String(d.s);
            const price = Number(d.c);
            const open24 = Number(d.o);
            const qv = Number(d.q);
            const eventTime = Number(d.E);
            if (!Number.isFinite(price) || price <= 0) return;

            this.binanceHealth.lastTickAt = now;
            this.binanceHealth.status = 'connected';
            if (Number.isFinite(eventTime)) {
              this.binanceHealth.latencyMs = clamp(now - eventTime, 0, 15_000);
            }

            const key = `binance:${symbol}`;
            const prev = this.tickers.get(key);
            const chg = open24 > 0 ? ((price - open24) / open24) * 100 : (prev?.priceChange24h ?? 0);
            const tick: TickerTick = {
              symbol,
              source: 'binance',
              price,
              prevPrice: prev?.price ?? price,
              priceChange24h: chg,
              quoteVolume24h: Number.isFinite(qv) ? qv : (prev?.quoteVolume24h ?? 0),
              high24h: Number(d.h) || prev?.high24h,
              low24h: Number(d.l) || prev?.low24h,
              bid: prev?.bid,
              ask: prev?.ask,
              spreadBps: prev?.spreadBps ?? 6,
              timestamp: now
            };
            this.tickers.set(key, tick);
            this.updateActiveCandleFromTick('binance', symbol, price, now);
            this.emit('tick', tick);
          } else if (ev === 'kline') {
            const symbol = String(d.s);
            const k = d.k as Record<string, unknown>;
            if (!k) return;
            const tf = String(k.i) as Timeframe;
            if (tf !== '1m' && tf !== '5m' && tf !== '15m') return;
            const candle: Candle = {
              time: Math.floor(Number(k.t) / 1000),
              open: Number(k.o),
              high: Number(k.h),
              low: Number(k.l),
              close: Number(k.c),
              volume: Number(k.v),
              quoteVolume: Number(k.q),
              closed: Boolean(k.x)
            };
            if (!Number.isFinite(candle.close) || candle.close <= 0) return;

            this.binanceHealth.lastTickAt = now;
            this.binanceHealth.status = 'connected';
            this.upsertCandle(`binance:${symbol}:${tf}`, candle);

            // Also synthesize live price update into ticker for instant chart responsiveness
            const key = `binance:${symbol}`;
            const prev = this.tickers.get(key);
            if (prev && candle.close !== prev.price) {
              const tick: TickerTick = {
                ...prev,
                prevPrice: prev.price,
                price: candle.close,
                timestamp: now
              };
              this.tickers.set(key, tick);
              this.emit('tick', tick);
            }

            this.emit('kline', {
              symbol,
              source: 'binance',
              timeframe: tf,
              candle,
              closed: Boolean(k.x),
              timestamp: now
            } satisfies KlineTick);

            if (tf === '15m' && Boolean(k.x)) {
              this.update1hCandleFromTick('binance', symbol, candle.close, now, candle.volume);
            }
          } else if (msg.stream?.endsWith('@bookTicker')) {
            const symbol = String(d.s);
            const bid = Number(d.b);
            const ask = Number(d.a);
            if (Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask >= bid) {
              const key = `binance:${symbol}`;
              const prev = this.tickers.get(key);
              if (prev) {
                prev.bid = bid;
                prev.ask = ask;
                prev.spreadBps = clamp(((ask - bid) / ((ask + bid) / 2)) * 10_000, 0.2, 200);
              }
            }
          }
        } catch {
          // ignore malformed frame
        }
      });

      ws.on('error', (err) => {
        this.binanceHealth.lastError = err.message;
      });

      ws.on('close', () => {
        if (this.stopped) return;
        this.binanceHealth.status = 'reconnecting';
        this.binanceHealth.reconnectCount++;
        const delay = Math.min(30_000, this.binanceBackoff);
        this.binanceBackoff = Math.min(30_000, this.binanceBackoff * 1.7);
        this.binanceReconnectTimer = setTimeout(() => this.connectBinanceWs(), delay);
      });
    } catch (err) {
      this.binanceHealth.lastError = (err as Error).message;
      this.binanceHealth.status = 'reconnecting';
      this.binanceReconnectTimer = setTimeout(() => this.connectBinanceWs(), 5_000);
    }
  }

  private connectMexcWs(): void {
    if (this.stopped) return;
    const mexcSymbols = this.watchlist.filter((w) => w.source === 'mexc').map((w) => w.symbol);
    if (mexcSymbols.length === 0) return;

    this.mexcHealth.status = this.mexcHealth.reconnectCount > 0 ? 'reconnecting' : 'disconnected';
    try {
      const ws = new WebSocket('wss://wbs.mexc.com/ws');
      this.mexcWs = ws;

      ws.on('open', () => {
        this.mexcBackoff = 2000;
        this.mexcHealth.status = 'connected';
        this.mexcHealth.lastError = null;
        // Subscribe to public JSON klines/deals where available
        const params = mexcSymbols.slice(0, 6).flatMap((s) => [
          `spot@public.kline.v3.api@${s}@Min1`,
          `spot@public.kline.v3.api@${s}@Min5`,
          `spot@public.kline.v3.api@${s}@Min15`
        ]);
        ws.send(JSON.stringify({ method: 'SUBSCRIPTION', params }));
      });

      ws.on('message', (raw) => {
        const now = Date.now();
        try {
          const text = raw.toString();
          if (!text.startsWith('{')) return; // Ignore binary protobuf frames gracefully; REST fallback handles them
          const msg = JSON.parse(text) as Record<string, unknown>;
          const d = msg.d as Record<string, unknown> | undefined;
          const k = d?.k as Record<string, unknown> | undefined;
          const sym = String(msg.s ?? '');
          if (k && sym) {
            this.lastMexcWsMsgAt = now;
            this.mexcHealth.lastTickAt = now;
            this.mexcHealth.status = 'connected';
            const rawTf = String(k.i ?? 'Min1');
            const tf: Timeframe = rawTf.includes('15') ? '15m' : rawTf.includes('5') ? '5m' : '1m';
            const candle: Candle = {
              time: Math.floor(Number(k.t)),
              open: Number(k.o),
              high: Number(k.h),
              low: Number(k.l),
              close: Number(k.c),
              volume: Number(k.v),
              quoteVolume: Number(k.a ?? 0),
              closed: false
            };
            if (!Number.isFinite(candle.close) || candle.close <= 0) return;
            this.upsertCandle(`mexc:${sym}:${tf}`, candle);
            const key = `mexc:${sym}`;
            const prev = this.tickers.get(key);
            const tick: TickerTick = {
              symbol: sym,
              source: 'mexc',
              price: candle.close,
              prevPrice: prev?.price ?? candle.close,
              priceChange24h: prev?.priceChange24h ?? 0,
              quoteVolume24h: prev?.quoteVolume24h ?? 0,
              spreadBps: prev?.spreadBps ?? 18,
              timestamp: now
            };
            this.tickers.set(key, tick);
            this.updateActiveCandleFromTick('mexc', sym, candle.close, now);
            this.emit('tick', tick);
            this.emit('kline', {
              symbol: sym,
              source: 'mexc',
              timeframe: tf,
              candle,
              closed: false,
              timestamp: now
            } satisfies KlineTick);
          }
        } catch {
          // ignore
        }
      });

      ws.on('error', (err) => {
        this.mexcHealth.lastError = err.message;
      });

      ws.on('close', () => {
        if (this.stopped) return;
        this.mexcHealth.reconnectCount++;
        const delay = Math.min(30_000, this.mexcBackoff);
        this.mexcBackoff = Math.min(30_000, this.mexcBackoff * 1.7);
        this.mexcReconnectTimer = setTimeout(() => this.connectMexcWs(), delay);
      });
    } catch (err) {
      this.mexcHealth.lastError = (err as Error).message;
    }

    // Immediate initial REST snapshot for MEXC pairs
    void this.pollMexcTickers();
  }

  private async pollMexcTickers(): Promise<void> {
    const mexcSymbols = this.watchlist.filter((w) => w.source === 'mexc');
    if (mexcSymbols.length === 0) return;
    const t0 = Date.now();
    await Promise.allSettled(
      mexcSymbols.map(async (w) => {
        try {
          const res = await fetch(`https://api.mexc.com/api/v3/ticker/24hr?symbol=${w.symbol}`, {
            signal: AbortSignal.timeout(6_000)
          });
          if (!res.ok) return;
          const d = (await res.json()) as {
            lastPrice: string;
            priceChangePercent: string;
            quoteVolume: string;
            bidPrice: string;
            askPrice: string;
          };
          const price = Number(d.lastPrice);
          if (!Number.isFinite(price) || price <= 0) return;
          let chg = Number(d.priceChangePercent);
          if (Math.abs(chg) < 3) chg *= 100;
          const qv = Number(d.quoteVolume);
          const bid = Number(d.bidPrice);
          const ask = Number(d.askPrice);
          const now = Date.now();

          this.mexcHealth.lastTickAt = now;
          this.mexcHealth.latencyMs = now - t0;
          this.mexcHealth.status = 'connected';
          this.mexcHealth.lastError = null;

          this.seedTicker('mexc', w.symbol, price, chg, qv, bid, ask);
          const tick = this.tickers.get(`mexc:${w.symbol}`);
          if (tick) {
            this.updateActiveCandleFromTick('mexc', w.symbol, price, now);
            this.emit('tick', tick);
          }
        } catch {
          // leave status watchdog to mark stale if persistent
        }
      })
    );
  }

  private upsertCandle(key: string, candle: Candle): void {
    let arr = this.klines.get(key);
    if (!arr) {
      arr = [candle];
      this.klines.set(key, arr);
      return;
    }
    const last = arr[arr.length - 1];
    if (!last || candle.time > last.time) {
      arr.push(candle);
      if (arr.length > 420) arr.shift();
    } else if (candle.time === last.time) {
      arr[arr.length - 1] = candle;
    }
  }

  private updateActiveCandleFromTick(source: ExchangeSource, symbol: string, price: number, nowMs: number): void {
    this.update1hCandleFromTick(source, symbol, price, nowMs, 0);
    // For active chart symbol on MEXC REST poll, also synthesize 1m candle ticks
    if (source === 'mexc' || (symbol === this.activeChartSymbol && source === this.activeChartSource)) {
      const tfSec: Array<[Timeframe, number]> = [
        ['1m', 60],
        ['5m', 300],
        ['15m', 900]
      ];
      for (const [tf, sec] of tfSec) {
        const key = `${source}:${symbol}:${tf}`;
        const arr = this.klines.get(key);
        if (!arr || arr.length === 0) continue;
        const bucket = Math.floor(nowMs / 1000 / sec) * sec;
        const last = arr[arr.length - 1];
        if (bucket > last.time) {
          const next: Candle = {
            time: bucket,
            open: last.close,
            high: Math.max(last.close, price),
            low: Math.min(last.close, price),
            close: price,
            volume: 0,
            closed: false
          };
          arr.push(next);
          if (arr.length > 420) arr.shift();
          this.emit('kline', { symbol, source, timeframe: tf, candle: next, closed: false, timestamp: nowMs } satisfies KlineTick);
        } else if (bucket === last.time && last.close !== price) {
          last.close = price;
          if (price > last.high) last.high = price;
          if (price < last.low) last.low = price;
          this.emit('kline', { symbol, source, timeframe: tf, candle: { ...last }, closed: false, timestamp: nowMs } satisfies KlineTick);
        }
      }
    }
  }

  private update1hCandleFromTick(source: ExchangeSource, symbol: string, price: number, nowMs: number, addVol: number): void {
    const key = `${source}:${symbol}:1h`;
    const arr = this.klines.get(key);
    if (!arr || arr.length === 0) return;
    const bucket = Math.floor(nowMs / 1000 / 3600) * 3600;
    const last = arr[arr.length - 1];
    if (bucket > last.time) {
      arr.push({
        time: bucket,
        open: last.close,
        high: Math.max(last.close, price),
        low: Math.min(last.close, price),
        close: price,
        volume: addVol,
        closed: false
      });
      if (arr.length > 420) arr.shift();
    } else if (bucket === last.time) {
      last.close = price;
      if (price > last.high) last.high = price;
      if (price < last.low) last.low = price;
      if (addVol > 0) last.volume += addVol;
    }
  }

  stop(): void {
    this.stopped = true;
    for (const t of [
      this.binanceReconnectTimer,
      this.mexcReconnectTimer,
      this.mexcPollTimer,
      this.healthTimer,
      this.discoveryTimer,
      this.htfTimer
    ]) {
      if (t) clearTimeout(t);
    }
    try {
      this.binanceWs?.removeAllListeners();
      this.binanceWs?.close();
    } catch {
      // ignore
    }
    try {
      this.mexcWs?.removeAllListeners();
      this.mexcWs?.close();
    } catch {
      // ignore
    }
  }

  /**
   * Read-only on-demand public REST fetch for any token outside the watchlist.
   * Resolves Binance first, MEXC if Binance lacks the USDT spot pair.
   * Never mutates watchlist, tickers, klines, or htfCandles.
   */
  async fetchTokenOnDemand(rawSymbol: string): Promise<{
    symbol: string;
    source: ExchangeSource;
    price: number;
    priceChange24h: number;
    quoteVolume24h: number;
    spreadBps: number;
    candles1h: Candle[];
    candles4h: Candle[];
    candles1d: Candle[];
    rawDepth: { bids?: Array<[string, string]>; asks?: Array<[string, string]> } | null;
    rawTrades: Array<{ price: string; qty: string; isBuyerMaker?: boolean }> | null;
    rawKlines1h: Array<Array<string | number>> | null;
  } | null> {
    const cleaned = rawSymbol.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!cleaned) return null;
    const symbol = cleaned.endsWith('USDT') && cleaned.length > 4 ? cleaned : `${cleaned}USDT`;

    type RawTicker = {
      symbol?: string;
      lastPrice?: string;
      priceChangePercent?: string;
      quoteVolume?: string;
      bidPrice?: string;
      askPrice?: string;
    };

    const probeTicker = async (src: ExchangeSource): Promise<RawTicker | null> => {
      try {
        const base = src === 'mexc' ? 'https://api.mexc.com' : 'https://api.binance.com';
        const res = await fetch(`${base}/api/v3/ticker/24hr?symbol=${symbol}`, {
          signal: AbortSignal.timeout(5_000)
        });
        if (!res.ok) return null;
        const data = (await res.json()) as RawTicker;
        const price = Number(data?.lastPrice);
        if (!Number.isFinite(price) || price <= 0) return null;
        return data;
      } catch {
        return null;
      }
    };

    // Resolve Binance first, MEXC second
    let source: ExchangeSource | null = null;
    let ticker: RawTicker | null = await probeTicker('binance');
    if (ticker) {
      source = 'binance';
    } else {
      ticker = await probeTicker('mexc');
      if (ticker) source = 'mexc';
    }
    if (!source || !ticker) return null;

    const base = source === 'mexc' ? 'https://api.mexc.com' : 'https://api.binance.com';
    const interval1h = source === 'mexc' ? '60m' : '1h';

    const parseKlines = (rows: unknown): Candle[] => {
      if (!Array.isArray(rows)) return [];
      return rows
        .map((r: Array<string | number>) => ({
          time: Math.floor(Number(r[0]) / 1000),
          open: Number(r[1]),
          high: Number(r[2]),
          low: Number(r[3]),
          close: Number(r[4]),
          volume: Number(r[5]),
          quoteVolume: Number(r[7] ?? Number(r[5]) * Number(r[4])),
          closed: true
        }))
        .filter((c) => Number.isFinite(c.time) && c.close > 0)
        .sort((a, b) => a.time - b.time);
    };

    const [rawDepth, rawTrades, rawKlines1h, rawKlines4h, rawKlines1d] = await Promise.all([
      fetch(`${base}/api/v3/depth?symbol=${symbol}&limit=100`, { signal: AbortSignal.timeout(6_000) })
        .then((r) => (r.ok ? (r.json() as Promise<{ bids?: Array<[string, string]>; asks?: Array<[string, string]> }>) : null))
        .catch(() => null),
      fetch(`${base}/api/v3/trades?symbol=${symbol}&limit=60`, { signal: AbortSignal.timeout(6_000) })
        .then((r) => (r.ok ? (r.json() as Promise<Array<{ price: string; qty: string; isBuyerMaker?: boolean }>>) : null))
        .catch(() => null),
      fetch(`${base}/api/v3/klines?symbol=${symbol}&interval=${interval1h}&limit=280`, {
        signal: AbortSignal.timeout(8_000)
      })
        .then((r) => (r.ok ? (r.json() as Promise<Array<Array<string | number>>>) : null))
        .catch(() => null),
      fetch(`${base}/api/v3/klines?symbol=${symbol}&interval=4h&limit=250`, {
        signal: AbortSignal.timeout(8_000)
      })
        .then((r) => (r.ok ? (r.json() as Promise<Array<Array<string | number>>>) : null))
        .catch(() => null),
      fetch(`${base}/api/v3/klines?symbol=${symbol}&interval=1d&limit=260`, {
        signal: AbortSignal.timeout(8_000)
      })
        .then((r) => (r.ok ? (r.json() as Promise<Array<Array<string | number>>>) : null))
        .catch(() => null)
    ]);

    const price = Number(ticker.lastPrice);
    let chg = Number(ticker.priceChangePercent);
    if (!Number.isFinite(chg)) chg = 0;
    if (source === 'mexc' && Math.abs(chg) < 3) chg *= 100;
    const quoteVolume24h = Number(ticker.quoteVolume);

    // Prefer real order-book top-of-book spread, falling back to ticker bid/ask
    const bookBid = Number(rawDepth?.bids?.[0]?.[0]);
    const bookAsk = Number(rawDepth?.asks?.[0]?.[0]);
    const bid = Number.isFinite(bookBid) && bookBid > 0 ? bookBid : Number(ticker.bidPrice);
    const ask = Number.isFinite(bookAsk) && bookAsk > 0 ? bookAsk : Number(ticker.askPrice);
    const spreadBps =
      Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask >= bid
        ? clamp(((ask - bid) / ((ask + bid) / 2)) * 10_000, 0.2, 5000)
        : 0;

    return {
      symbol,
      source,
      price,
      priceChange24h: chg,
      quoteVolume24h: Number.isFinite(quoteVolume24h) ? quoteVolume24h : 0,
      spreadBps,
      candles1h: parseKlines(rawKlines1h),
      candles4h: parseKlines(rawKlines4h),
      candles1d: parseKlines(rawKlines1d),
      rawDepth,
      rawTrades,
      rawKlines1h
    };
  }

  /**
   * Read-only public order book lookup for Manual Trading.
   * Tries MEXC first when preferred (or listed on MEXC), falls back to Binance.
   */
  async fetchPublicOrderBook(
    symbol: string,
    preferredSource: ExchangeSource = 'mexc',
    limit = 14
  ): Promise<{
    symbol: string;
    source: ExchangeSource;
    bids: Array<{ price: number; qty: number; total: number }>;
    asks: Array<{ price: number; qty: number; total: number }>;
    timestamp: number;
  }> {
    const sym = symbol.toUpperCase();
    const order: ExchangeSource[] = preferredSource === 'binance' ? ['binance', 'mexc'] : ['mexc', 'binance'];
    for (const src of order) {
      try {
        const url =
          src === 'mexc'
            ? `https://api.mexc.com/api/v3/depth?symbol=${sym}&limit=${limit}`
            : `https://api.binance.com/api/v3/depth?symbol=${sym}&limit=${limit}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(4_500) });
        if (!res.ok) continue;
        const d = (await res.json()) as { bids?: Array<[string, string]>; asks?: Array<[string, string]> };
        if (!Array.isArray(d.bids) || !Array.isArray(d.asks) || (d.bids.length === 0 && d.asks.length === 0)) continue;

        let bidCum = 0;
        const bids = d.bids.slice(0, limit).map(([p, q]) => {
          const price = Number(p);
          const qty = Number(q);
          bidCum += qty;
          return { price, qty, total: bidCum };
        });

        let askCum = 0;
        const asksAsc = d.asks.slice(0, limit).map(([p, q]) => {
          const price = Number(p);
          const qty = Number(q);
          askCum += qty;
          return { price, qty, total: askCum };
        });
        return { symbol: sym, source: src, bids, asks: asksAsc.reverse(), timestamp: Date.now() };
      } catch {
        // try fallback
      }
    }
    return { symbol: sym, source: preferredSource, bids: [], asks: [], timestamp: Date.now() };
  }

  /**
   * Read-only public recent trades lookup for Manual Trading.
   * Tries MEXC first when preferred, falls back to Binance.
   */
  async fetchPublicRecentTrades(
    symbol: string,
    preferredSource: ExchangeSource = 'mexc',
    limit = 22
  ): Promise<{
    symbol: string;
    source: ExchangeSource;
    trades: Array<{ id: string; price: number; qty: number; side: 'buy' | 'sell'; time: number }>;
    timestamp: number;
  }> {
    const sym = symbol.toUpperCase();
    const order: ExchangeSource[] = preferredSource === 'binance' ? ['binance', 'mexc'] : ['mexc', 'binance'];
    for (const src of order) {
      try {
        const url =
          src === 'mexc'
            ? `https://api.mexc.com/api/v3/trades?symbol=${sym}&limit=${limit}`
            : `https://api.binance.com/api/v3/trades?symbol=${sym}&limit=${limit}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(4_500) });
        if (!res.ok) continue;
        const rows = (await res.json()) as Array<{
          id?: number | string | null;
          price: string;
          qty: string;
          time: number;
          isBuyerMaker?: boolean;
        }>;
        if (!Array.isArray(rows) || rows.length === 0) continue;
        const trades = rows
          .slice(0, limit)
          .map((r, i) => ({
            id: String(r.id ?? `${r.time}-${i}`),
            price: Number(r.price),
            qty: Number(r.qty),
            side: (r.isBuyerMaker ? 'sell' : 'buy') as 'buy' | 'sell',
            time: Number(r.time)
          }))
          .sort((a, b) => b.time - a.time);
        return { symbol: sym, source: src, trades, timestamp: Date.now() };
      } catch {
        // try fallback
      }
    }
    return { symbol: sym, source: preferredSource, trades: [], timestamp: Date.now() };
  }
}
