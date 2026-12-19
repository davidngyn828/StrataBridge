/** Tiny dependency-free SVG charts. */

export function Sparkline({ values, min, max, height = 48, stroke = '#34d399' }: { values: number[]; min?: number; max?: number; height?: number; stroke?: string }) {
  if (values.length < 2) return <div style={{ height }} className="text-xs text-slate-600">collecting…</div>;
  const lo = min ?? Math.min(...values);
  const hi = max ?? Math.max(...values);
  const span = hi - lo || 1;
  const w = 300;
  const pts = values.map((v, i) => `${(i / (values.length - 1)) * w},${height - 3 - ((v - lo) / span) * (height - 6)}`).join(' ');
  return (
    <svg viewBox={`0 0 ${w} ${height}`} preserveAspectRatio="none" className="w-full" style={{ height }}>
      <polyline points={pts} fill="none" stroke={stroke} strokeWidth="1.8" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
    </svg>
  );
}

export interface Bar { ok: number; rejected: number; failed: number }

/** Stacked per-second bars: ok (green), business-rejected (amber), failed (red). */
export function StackedBars({ bars, height = 64 }: { bars: Bar[]; height?: number }) {
  const max = Math.max(1, ...bars.map((b) => b.ok + b.rejected + b.failed));
  const w = 300;
  const bw = w / bars.length;
  return (
    <svg viewBox={`0 0 ${w} ${height}`} preserveAspectRatio="none" className="w-full" style={{ height }}>
      {bars.map((b, i) => {
        const x = i * bw + 0.5;
        let y = height;
        const seg = (v: number, color: string) => {
          if (!v) return null;
          const h = (v / max) * (height - 2);
          y -= h;
          return <rect key={color} x={x} y={y} width={Math.max(1, bw - 1)} height={h} fill={color} />;
        };
        return <g key={i}>{seg(b.ok, '#34d399')}{seg(b.rejected, '#fbbf24')}{seg(b.failed, '#fb7185')}</g>;
      })}
    </svg>
  );
}
