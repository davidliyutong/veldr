import { useWindow } from '../window';
import type { CSSProperties } from 'react';

export function tipPosition(index: number, count: number): CSSProperties {
  const pct = ((index + 0.5) / Math.max(count, 1)) * 100;
  if (pct <= 28) return { left: 0 };
  if (pct >= 72) return { right: 0 };
  return { left: `${pct}%`, transform: 'translateX(-50%)' };
}

const fraction = (v: number, max: number) => (max > 0 && Number.isFinite(v) ? Math.min(1, Math.max(0, v / max)) : 0);

export function linePoints(values: readonly number[], w: number, h: number, max: number) {
  return values
    .map((v, i) => {
      const x = values.length === 1 ? w : (i / (values.length - 1)) * w;
      const y = h - fraction(v, max) * (h - 2) - 1;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
}

interface Bars {
  label: string;
  labels: string[];
  layers: { key: string; color: string; values: number[] }[];
  className: string;
  max: number;
  active?: number;
  select: (index: number | undefined) => void;
  attributes?: (index: number) => Record<string, string>;
}

/** A single tab stop. Arrow keys expose the same labels as the pointer. */
export function BarChart({ label, labels, layers, className, max, active, select, attributes }: Bars) {
  const document = useWindow()?.document;

  const count = labels.length;
  if (!count) return null;
  const w = 300,
    h = 72,
    bw = w / count;
  const index = active ?? 0;
  return (
    <svg
      className={className}
      width="100%"
      height="72"
      viewBox={`0 0 ${w} ${h}`}
      preserveAspectRatio="none"
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={1}
      aria-valuemax={count}
      aria-valuenow={index + 1}
      aria-valuetext={labels[index]}
      onFocus={() => select(index)}
      onBlur={() => select(undefined)}
      onKeyDown={(e) => {
        const next = (
          { Home: 0, End: count - 1, ArrowLeft: index - 1, ArrowDown: index - 1, ArrowUp: index + 1, ArrowRight: index + 1 } as Record<
            string,
            number
          >
        )[e.key];
        if (typeof next !== 'number') return;
        e.preventDefault();
        e.stopPropagation();
        select(Math.min(count - 1, Math.max(0, next)));
      }}
      onMouseMove={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        if (rect.width <= 0) return;
        const i = Math.min(count - 1, Math.max(0, Math.floor(((e.clientX - rect.left) / rect.width) * count)));
        if (i !== active) select(i);
      }}
      onMouseLeave={(e) => {
        if (e.currentTarget !== document.activeElement) select(undefined);
      }}
    >
      <line x1={0} x2={w} y1={h - 0.5} y2={h - 0.5} stroke="var(--line-2)" vectorEffect="non-scaling-stroke" />
      {active !== undefined && <rect fill="var(--accent-soft)" pointerEvents="none" x={active * bw} y={0} width={bw} height={h} />}
      {labels.map((_, i) => {
        let y = h;
        return (
          <g key={i} {...attributes?.(i)} onMouseEnter={() => select(i)}>
            {layers.map((layer) => {
              const height = Math.min(y, fraction(layer.values[i], max) * (h - 2));
              y -= height;
              return height > 0 ? (
                <rect key={layer.key} x={(i + 0.15) * bw} y={y} width={bw * 0.7} height={height} fill={layer.color} />
              ) : null;
            })}
          </g>
        );
      })}
    </svg>
  );
}
