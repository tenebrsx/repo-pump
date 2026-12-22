import { useEffect, useRef } from 'react';
import { ColorType, createChart, type UTCTimestamp } from 'lightweight-charts';

interface EquityChartProps {
  points: Array<{ time: number; equity: number }>;
  height?: number;
  color?: string;
}

export function EquityChart({ points, height = 220, color = '#2FA687' }: EquityChartProps) {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || points.length === 0) return;

    const chart = createChart(el, {
      width: el.clientWidth,
      height,
      layout: {
        background: { type: ColorType.Solid, color: '#0E1114' },
        textColor: '#8893A0',
        fontFamily: 'IBM Plex Mono, monospace',
        fontSize: 11
      },
      grid: {
        vertLines: { color: '#1B2026' },
        horzLines: { color: '#1B2026' }
      },
      rightPriceScale: { borderColor: '#262C33' },
      timeScale: { borderColor: '#262C33', timeVisible: true }
    });

    const area = chart.addAreaSeries({
      lineColor: color,
      topColor: color === '#D15B66' ? 'rgba(209,91,102,0.22)' : 'rgba(47,166,135,0.22)',
      bottomColor: 'rgba(14,17,20,0)',
      lineWidth: 2
    });

    // Deduplicate ascending timestamps
    const map = new Map<number, number>();
    for (const p of points) {
      map.set(Math.floor(p.time), p.equity);
    }
    const clean = Array.from(map.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([time, value]) => ({ time: time as UTCTimestamp, value }));

    area.setData(clean);
    chart.timeScale().fitContent();

    const obs = new ResizeObserver(() => {
      if (ref.current) chart.applyOptions({ width: ref.current.clientWidth });
    });
    obs.observe(el);

    return () => {
      obs.disconnect();
      chart.remove();
    };
  }, [points, height, color]);

  if (points.length === 0) {
    return <div className="empty-state">No equity points yet.</div>;
  }

  return <div ref={ref} style={{ width: '100%', height }} />;
}
