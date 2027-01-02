// Reusable metric rendering primitives shared between the DashboardCard hover
// cards and the TaskManagerPanel (meters, sparklines, adaptive bidirectional
// throughput sparklines, live network rates and per-interface lists).
import { linePoints } from '@workspace/ui/Chart';
import { Tooltip } from '@workspace/ui';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { t } from '@host/i18n';
import type { NetInterface, NetMetric } from './api';
import { formatBytes, formatRate, type MetricLevel } from './model';
import type { HistoryPoint } from './state';

/** Clamped percentage gauge bar whose fill shifts to warning/error at high levels. */
export function Meter({ pct, color, level, small }: { pct: number; color: string; level: MetricLevel; small?: boolean }) {
  const clamped = Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
  const fillColor = level === 'hot' ? 'var(--error)' : level === 'warn' ? 'var(--warning)' : color;
  return (
    <div className={`monitor-meter${small ? ' small' : ''}`}>
      <i style={{ transform: `scaleX(${clamped / 100})`, background: fillColor }} />
    </div>
  );
}

/** Single-series 0–100% sparkline (CPU, Memory). */
export function Sparkline({ values, color }: { values: readonly number[]; color: string }) {
  if (values.length < 2) return null;
  const w = 52;
  const h = 14;
  const pts = linePoints(values, w, h, 100);
  return (
    <svg className="monitor-spark" viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      <polyline fill="none" stroke={color} strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round" points={pts} />
    </svg>
  );
}

/** Adaptive scale ceiling (at least 1 KiB/s) and its human unit for a
 * bidirectional throughput sparkline (KB/s · MB/s · GB/s). */
export function rateScale(peakBytesPerSec: number): { ceiling: number; unit: string } {
  const peak = Number.isFinite(peakBytesPerSec) && peakBytesPerSec > 0 ? peakBytesPerSec : 0;
  if (peak >= 1024 ** 3) return { ceiling: peak, unit: 'GB/s' };
  if (peak >= 1024 ** 2) return { ceiling: peak, unit: 'MB/s' };
  return { ceiling: Math.max(1024, peak), unit: 'KB/s' };
}

/** Bidirectional adaptive throughput sparkline (e.g. Disk Read/Write or
 * Network Down/Up) that scales automatically across KB/s, MB/s and GB/s. */
export function RateSparkline({
  primary,
  secondary,
  primaryColor,
  secondaryColor,
  showScale = false,
}: {
  primary: readonly number[];
  secondary: readonly number[];
  primaryColor: string;
  secondaryColor: string;
  showScale?: boolean;
}) {
  const n = Math.min(primary.length, secondary.length);
  if (n < 2) return null;
  const w = 56;
  const h = 16;
  let peak = 0;
  for (let i = 0; i < n; i++) {
    if (primary[i]! > peak) peak = primary[i]!;
    if (secondary[i]! > peak) peak = secondary[i]!;
  }
  const { ceiling, unit } = rateScale(peak);
  const toPoints = (vals: readonly number[]) => linePoints(vals.slice(0, n), w, h, ceiling);
  return (
    <span className="monitor-rate-spark" data-rate-spark="" data-rate-unit={unit}>
      <svg className="monitor-spark" viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
        <polyline
          fill="none"
          stroke={secondaryColor}
          strokeWidth="1.2"
          strokeOpacity="0.85"
          strokeLinejoin="round"
          strokeLinecap="round"
          points={toPoints(secondary)}
        />
        <polyline
          fill="none"
          stroke={primaryColor}
          strokeWidth="1.4"
          strokeLinejoin="round"
          strokeLinecap="round"
          points={toPoints(primary)}
        />
      </svg>
      {showScale && <span className="monitor-rate-scale muted">{peak >= 1024 ? formatRate(peak) : unit}</span>}
    </span>
  );
}

/** Disk I/O or Network bidirectional throughput sparkline over full-metric
 * history points, applying each metric's canonical chart colors. */
export function ThroughputSparkline({
  kind,
  history,
  showScale = false,
}: {
  kind: 'diskIO' | 'network';
  history: readonly HistoryPoint[];
  showScale?: boolean;
}) {
  if (kind === 'diskIO') {
    const pts = history.filter((h) => h.diskRead !== undefined && h.diskWrite !== undefined);
    if (pts.length < 2) return null;
    return (
      <RateSparkline
        primary={pts.map((h) => h.diskRead!)}
        secondary={pts.map((h) => h.diskWrite!)}
        primaryColor="var(--ds-chart-cyan)"
        secondaryColor="var(--ds-chart-orange)"
        showScale={showScale}
      />
    );
  }
  const pts = history.filter((h) => h.rx !== undefined && h.tx !== undefined);
  if (pts.length < 2) return null;
  return (
    <RateSparkline
      primary={pts.map((h) => h.rx!)}
      secondary={pts.map((h) => h.tx!)}
      primaryColor="var(--ds-chart-green)"
      secondaryColor="var(--ds-chart-blue)"
      showScale={showScale}
    />
  );
}

/** Live network Rx/Tx rates with directional arrows and kit Tooltips. */
export function NetworkRates({
  network,
  className = 'monitor-net-rates',
}: {
  network: Pick<NetMetric, 'rxBytesPerSec' | 'txBytesPerSec'>;
  className?: string;
}) {
  return (
    <span className={className}>
      <Tooltip content={t('monitor.netRx')}>
        <span className="monitor-net-rx" data-net-rx="">
          <ArrowDown aria-label={t('monitor.netRx')} />
          {formatRate(network.rxBytesPerSec)}
        </span>
      </Tooltip>
      <Tooltip content={t('monitor.netTx')}>
        <span className="monitor-net-tx" data-net-tx="">
          <ArrowUp aria-label={t('monitor.netTx')} />
          {formatRate(network.txBytesPerSec)}
        </span>
      </Tooltip>
    </span>
  );
}

/** Per-interface throughput rows, optionally capped and optionally including
 * cumulative byte totals. */
export function NetworkInterfaceList({
  interfaces,
  limit,
  showTotals = false,
  className = 'monitor-ifaces',
  dataAttr,
}: {
  interfaces: readonly NetInterface[];
  limit?: number;
  showTotals?: boolean;
  className?: string;
  dataAttr?: 'list' | 'popover';
}) {
  const shown = limit !== undefined ? interfaces.slice(0, limit) : interfaces;
  if (shown.length === 0) return null;
  return (
    <div
      className={className}
      data-monitor-ifaces-list={dataAttr === 'list' ? '' : undefined}
      data-monitor-ifaces-popover={dataAttr === 'popover' ? '' : undefined}
    >
      {shown.map((ni) => (
        <div key={ni.name} className={`monitor-iface${showTotals ? '' : ' muted'}`}>
          <span className="ellipsis">{ni.name}</span>
          <span className={`monitor-nums${showTotals ? ' muted' : ''}`}>
            ↓ {formatRate(ni.rxBytesPerSec)} · ↑ {formatRate(ni.txBytesPerSec)}
            {showTotals ? ` (${formatBytes(ni.rxBytes)} / ${formatBytes(ni.txBytes)})` : ''}
          </span>
        </div>
      ))}
    </div>
  );
}
