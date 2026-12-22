import { useEffect, useRef } from 'react';
import {
  ColorType,
  createChart,
  CrosshairMode,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type UTCTimestamp
} from 'lightweight-charts';
import type { Candle, Position } from '../shared/types';

export type ChartMode = 'candles' | 'line';

export interface ChartPriceLineSpec {
  price: number;
  color: string;
  title: string;
  lineStyle?: number;
}

interface LiveChartProps {
  candles: Candle[];
  liveCandle: Candle | null;
  livePrice: number | null;
  position?: Position;
  extraLines?: ChartPriceLineSpec[];
  height?: number;
  symbol: string;
  chartMode?: ChartMode;
  bgColor?: string;
  gridColor?: string;
  upColor?: string;
  downColor?: string;
  lineColor?: string;
}

export function LiveChart({
  candles,
  liveCandle,
  livePrice,
  position,
  extraLines,
  height = 390,
  symbol,
  chartMode = 'candles',
  bgColor = '#0E1114',
  gridColor = '#1B2026',
  upColor = '#2FA687',
  downColor = '#D15B66',
  lineColor = '#2FA687'
}: LiveChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const lineSeriesRef = useRef<ISeriesApi<'Area'> | null>(null);
  const volSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const lastCandleTimeRef = useRef<number>(0);

  // Initialize chart once
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const chart = createChart(el, {
      width: el.clientWidth,
      height,
      layout: {
        background: { type: ColorType.Solid, color: bgColor },
        textColor: '#848E9C',
        fontFamily: 'IBM Plex Mono, monospace',
        fontSize: 11
      },
      grid: {
        vertLines: { color: gridColor },
        horzLines: { color: gridColor }
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: '#37404A', labelBackgroundColor: '#262C33' },
        horzLine: { color: '#37404A', labelBackgroundColor: '#262C33' }
      },
      rightPriceScale: {
        borderColor: '#232933',
        scaleMargins: { top: 0.08, bottom: 0.24 }
      },
      timeScale: {
        borderColor: '#232933',
        timeVisible: true,
        secondsVisible: false
      }
    });

    const candleSeries = chart.addCandlestickSeries({
      upColor,
      downColor,
      borderVisible: false,
      wickUpColor: upColor,
      wickDownColor: downColor,
      priceLineVisible: true,
      lastValueVisible: true,
      visible: chartMode === 'candles'
    });

    const lineSeries = chart.addAreaSeries({
      lineColor,
      topColor: 'rgba(14, 203, 129, 0.20)',
      bottomColor: 'rgba(14, 203, 129, 0.00)',
      lineWidth: 2,
      priceLineVisible: true,
      lastValueVisible: true,
      priceLineColor: lineColor,
      priceLineStyle: 2,
      visible: chartMode === 'line'
    });

    const volSeries = chart.addHistogramSeries({
      priceFormat: { type: 'volume' },
      priceScaleId: '',
      color: 'rgba(132, 142, 156, 0.28)'
    });
    volSeries.priceScale().applyOptions({
      scaleMargins: { top: 0.8, bottom: 0 }
    });

    chartRef.current = chart;
    candleSeriesRef.current = candleSeries;
    lineSeriesRef.current = lineSeries;
    volSeriesRef.current = volSeries;

    const observer = new ResizeObserver(() => {
      if (containerRef.current) {
        chart.applyOptions({ width: containerRef.current.clientWidth });
      }
    });
    observer.observe(el);

    return () => {
      observer.disconnect();
      chart.remove();
      chartRef.current = null;
      candleSeriesRef.current = null;
      lineSeriesRef.current = null;
      volSeriesRef.current = null;
      priceLinesRef.current = [];
    };
  }, [height, bgColor, gridColor, upColor, downColor, lineColor]);

  // Toggle visibility between Candles and Line without losing series data or volume bars
  useEffect(() => {
    candleSeriesRef.current?.applyOptions({ visible: chartMode === 'candles' });
    lineSeriesRef.current?.applyOptions({ visible: chartMode === 'line' });
  }, [chartMode]);

  // Load full series on symbol/timeframe change
  useEffect(() => {
    const cs = candleSeriesRef.current;
    const ls = lineSeriesRef.current;
    const vs = volSeriesRef.current;
    if (!cs || !ls || !vs || candles.length === 0) return;

    const first = candles[0].close;
    const precision = first >= 1000 ? 2 : first >= 10 ? 3 : first >= 1 ? 4 : first >= 0.01 ? 5 : first >= 0.0001 ? 6 : 8;
    const minMove = 10 ** -precision;
    cs.applyOptions({ priceFormat: { type: 'price', precision, minMove } });
    ls.applyOptions({ priceFormat: { type: 'price', precision, minMove } });

    cs.setData(
      candles.map((c) => ({
        time: c.time as UTCTimestamp,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close
      }))
    );
    ls.setData(
      candles.map((c) => ({
        time: c.time as UTCTimestamp,
        value: c.close
      }))
    );
    vs.setData(
      candles.map((c) => ({
        time: c.time as UTCTimestamp,
        value: c.volume,
        color: c.close >= c.open ? 'rgba(14, 203, 129, 0.30)' : 'rgba(246, 70, 93, 0.30)'
      }))
    );
    lastCandleTimeRef.current = candles[candles.length - 1].time;
    chartRef.current?.timeScale().fitContent();
  }, [candles, symbol]);

  // Apply live tick-by-tick kline updates directly to BOTH series + volume
  useEffect(() => {
    const cs = candleSeriesRef.current;
    const ls = lineSeriesRef.current;
    const vs = volSeriesRef.current;
    if (!cs || !ls || !vs || !liveCandle) return;
    if (lastCandleTimeRef.current > 0 && liveCandle.time < lastCandleTimeRef.current) return;

    try {
      cs.update({
        time: liveCandle.time as UTCTimestamp,
        open: liveCandle.open,
        high: liveCandle.high,
        low: liveCandle.low,
        close: liveCandle.close
      });
      ls.update({
        time: liveCandle.time as UTCTimestamp,
        value: liveCandle.close
      });
      vs.update({
        time: liveCandle.time as UTCTimestamp,
        value: liveCandle.volume,
        color: liveCandle.close >= liveCandle.open ? 'rgba(14, 203, 129, 0.36)' : 'rgba(246, 70, 93, 0.36)'
      });
      lastCandleTimeRef.current = liveCandle.time;
    } catch {
      // ignore out-of-order edge frame
    }
  }, [liveCandle]);

  // Instant price-tick move on the very latest point in BOTH Candles & Line modes
  useEffect(() => {
    const cs = candleSeriesRef.current;
    const ls = lineSeriesRef.current;
    if (!cs || !ls || !livePrice || candles.length === 0) return;
    const base = liveCandle ?? candles[candles.length - 1];
    if (!base || (lastCandleTimeRef.current > 0 && base.time < lastCandleTimeRef.current)) return;
    try {
      cs.update({
        time: base.time as UTCTimestamp,
        open: base.open,
        high: Math.max(base.high, livePrice),
        low: Math.min(base.low, livePrice),
        close: livePrice
      });
      ls.update({
        time: base.time as UTCTimestamp,
        value: livePrice
      });
    } catch {
      // ignore
    }
  }, [livePrice, liveCandle, candles]);

  // Draw position entry / stop / target price lines on whichever series is active
  const extraLinesKey = JSON.stringify(extraLines ?? []);
  useEffect(() => {
    const cs = candleSeriesRef.current;
    const ls = lineSeriesRef.current;
    if (!cs || !ls) return;
    const activeSeries: ISeriesApi<'Candlestick'> | ISeriesApi<'Area'> = chartMode === 'line' ? ls : cs;

    for (const pl of priceLinesRef.current) {
      try { cs.removePriceLine(pl); } catch { /* ignore */ }
      try { ls.removePriceLine(pl); } catch { /* ignore */ }
    }
    priceLinesRef.current = [];

    if (position) {
      priceLinesRef.current.push(
        activeSeries.createPriceLine({
          price: position.entryPrice,
          color: '#F0B90B',
          lineWidth: 1,
          lineStyle: 0,
          axisLabelVisible: true,
          title: 'Entry'
        }),
        activeSeries.createPriceLine({
          price: position.stopPrice,
          color: '#F6465D',
          lineWidth: 1,
          lineStyle: 2,
          axisLabelVisible: true,
          title: 'Stop'
        }),
        activeSeries.createPriceLine({
          price: position.targetPrice,
          color: '#0ECB81',
          lineWidth: 1,
          lineStyle: 2,
          axisLabelVisible: true,
          title: 'Target'
        })
      );
    }
    if (extraLines && extraLines.length > 0) {
      for (const l of extraLines) {
        if (!Number.isFinite(l.price) || l.price <= 0) continue;
        priceLinesRef.current.push(
          activeSeries.createPriceLine({
            price: l.price,
            color: l.color,
            lineWidth: 1,
            lineStyle: l.lineStyle ?? 2,
            axisLabelVisible: true,
            title: l.title
          })
        );
      }
    }
  }, [position?.id, position?.entryPrice, position?.stopPrice, position?.targetPrice, extraLinesKey, chartMode]);

  return <div ref={containerRef} style={{ width: '100%', height }} />;
}
