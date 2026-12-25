import fs from 'fs';
import path from 'path';

// =====================================================================
// STANDALONE FORWARD LIQUIDITY SNAPSHOT COLLECTOR (READ-ONLY)
// - Polls Binance official public Spot market-data mirror (data-api.binance.vision)
// - Logs synchronized bid/ask spread (bps) + ±1% order-book depth (USD)
//   for forward validation WITHOUT touching live engine, SQLite, or trades.
// =====================================================================

const OUT_FILE = path.resolve(process.cwd(), 'data/stage_h/liquidity_snapshots.ndjson');
const INTERVAL_MS = 60_000;
const SYMBOLS_DEFAULT = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'BNBUSDT', 'ADAUSDT', 'DOGEUSDT', 'LINKUSDT', 'AVAXUSDT', 'ZECUSDT'];

async function getTargetSymbols(): Promise<string[]> {
  try {
    const r = await fetch('http://127.0.0.1:3030/api/snapshot', { signal: AbortSignal.timeout(4_000) });
    if (r.ok) {
      const s = (await r.json()) as { scanner?: Array<{ symbol: string; source: string }> };
      const syms = (s.scanner ?? [])
        .filter((x) => x.source === 'binance')
        .slice(0, 20)
        .map((x) => x.symbol);
      if (syms.length >= 5) return syms;
    }
  } catch {
    // Fallback to static major/mid list if local UI not reachable
  }
  return SYMBOLS_DEFAULT;
}

async function captureOnce(): Promise<number> {
  const syms = await getTargetSymbols();
  const ts = new Date().toISOString();
  let written = 0;

  // Bulk bookTicker (weight 2)
  const btRes = await fetch('https://data-api.binance.vision/api/v3/ticker/bookTicker', {
    signal: AbortSignal.timeout(10_000)
  });
  if (!btRes.ok) return 0;
  const btAll = (await btRes.json()) as Array<{ symbol: string; bidPrice: string; askPrice: string }>;
  const btMap = new Map(btAll.map((b) => [b.symbol, b]));

  const lines: string[] = [];
  for (const sym of syms) {
    const bt = btMap.get(sym);
    if (!bt) continue;
    const bid = Number(bt.bidPrice);
    const ask = Number(bt.askPrice);
    const mid = (bid + ask) / 2;
    if (!(mid > 0) || !(ask >= bid)) continue;
    const spreadBps = ((ask - bid) / mid) * 10_000;

    let bidDepth1PctUsd = 0;
    let askDepth1PctUsd = 0;
    let bidDepth10BpsUsd = 0;
    let bidDepth25BpsUsd = 0;
    let bidDepth50BpsUsd = 0;
    let askDepth10BpsUsd = 0;
    let askDepth25BpsUsd = 0;
    let askDepth50BpsUsd = 0;
    let topBids: Array<[number, number]> = [];
    let topAsks: Array<[number, number]> = [];
    try {
      const dRes = await fetch(
        `https://data-api.binance.vision/api/v3/depth?symbol=${encodeURIComponent(sym)}&limit=50`,
        { signal: AbortSignal.timeout(8_000) }
      );
      if (dRes.ok) {
        const d = (await dRes.json()) as { bids: Array<[string, string]>; asks: Array<[string, string]> };
        const parsedBids = (d.bids ?? [])
          .map(([pStr, qStr]) => [Number(pStr), Number(qStr)] as [number, number])
          .filter(([p, q]) => p > 0 && q > 0);
        const parsedAsks = (d.asks ?? [])
          .map(([pStr, qStr]) => [Number(pStr), Number(qStr)] as [number, number])
          .filter(([p, q]) => p > 0 && q > 0);
        topBids = parsedBids.slice(0, 20);
        topAsks = parsedAsks.slice(0, 20);
        for (const [p, q] of parsedBids) {
          const distBps = ((mid - p) / mid) * 10_000;
          if (distBps < -1) continue;
          const usd = p * q;
          if (distBps <= 10) bidDepth10BpsUsd += usd;
          if (distBps <= 25) bidDepth25BpsUsd += usd;
          if (distBps <= 50) bidDepth50BpsUsd += usd;
          if (distBps <= 100) bidDepth1PctUsd += usd;
        }
        for (const [p, q] of parsedAsks) {
          const distBps = ((p - mid) / mid) * 10_000;
          if (distBps < -1) continue;
          const usd = p * q;
          if (distBps <= 10) askDepth10BpsUsd += usd;
          if (distBps <= 25) askDepth25BpsUsd += usd;
          if (distBps <= 50) askDepth50BpsUsd += usd;
          if (distBps <= 100) askDepth1PctUsd += usd;
        }
      }
    } catch {
      // Leave depth 0 on transient error
    }

    lines.push(
      JSON.stringify({
        ts,
        symbol: sym,
        bid,
        ask,
        mid: Number(mid.toFixed(6)),
        spreadBps: Number(spreadBps.toFixed(2)),
        bidDepth10BpsUsd: Number(bidDepth10BpsUsd.toFixed(2)),
        bidDepth25BpsUsd: Number(bidDepth25BpsUsd.toFixed(2)),
        bidDepth50BpsUsd: Number(bidDepth50BpsUsd.toFixed(2)),
        askDepth10BpsUsd: Number(askDepth10BpsUsd.toFixed(2)),
        askDepth25BpsUsd: Number(askDepth25BpsUsd.toFixed(2)),
        askDepth50BpsUsd: Number(askDepth50BpsUsd.toFixed(2)),
        bidDepth1PctUsd: Number(bidDepth1PctUsd.toFixed(2)),
        askDepth1PctUsd: Number(askDepth1PctUsd.toFixed(2)),
        depth1PctUsd: Number((bidDepth1PctUsd + askDepth1PctUsd).toFixed(2)),
        bids: topBids,
        asks: topAsks,
        funding: null,
        oi: null,
        perpDataUnavailableReason: 'fapi HTTP 451'
      })
    );
    written++;
  }

  if (lines.length > 0) {
    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.appendFileSync(OUT_FILE, `${lines.join('\n')}\n`);
  }
  return written;
}

async function main(): Promise<void> {
  const once = process.argv.includes('--once');
  const first = await captureOnce();
  console.log(`[liq-collector] Captured ${first} synchronized spread/depth snapshots -> ${OUT_FILE}`);
  if (once) return;
  setInterval(async () => {
    try {
      const n = await captureOnce();
      console.log(`[liq-collector] ${new Date().toISOString()} captured ${n} snapshots`);
    } catch (err) {
      console.warn('[liq-collector] capture error:', (err as Error).message);
    }
  }, INTERVAL_MS);
}

main().catch((err) => {
  console.error('[liq-collector] Fatal:', err);
  process.exit(1);
});
