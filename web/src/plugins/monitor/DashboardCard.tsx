// The resource dashboard of a machine, the content of two hover cards
// (StatusItem.tsx): the status bar's, of the machine shown, and the one
// beside a sidebar machine row held with ⌘ (Ctrl elsewhere). The card's
// head (the kit's HoverCard) has the title (DashboardTitle: the machine,
// its system and uptime, Refresh), Pin as Panel (the Task Manager of the
// machine) and Open in Pane.
import { Activity, ArrowDown, ArrowUp, Cpu, HardDrive, MemoryStick, Network, RefreshCw, Fan, Thermometer } from 'lucide-react';
import { t, type MessageKey } from '../../i18n';
import { MachineScope } from '../../components/MachineScope';
import type { PanelScope } from '../../state/panelScope';
import { useStore } from '../../state/store';
import type { DiskMetric, GPUMetric, Metrics, Sensors, TempSensor } from './api';
import { formatBytes, formatPct, formatRate, formatTemp, formatUptime, groupByChip, hottestTemp, metricLevel, tempLevel } from './model';
import { fetchMetrics, useMonitor, type HistoryPoint } from './state';
import { Badge, ErrorState, IconButton, LoadingState, Spinner, Tooltip, Truncate } from '../../ui';

/** A dashboard card's title: the machine's state, name, system and uptime,
 * and Refresh while it is connected. */
export function DashboardTitle({ machineId }: { machineId: string }) {
  const machine = useStore((s) => s.machines[machineId]);
  const st = useMonitor((s) => s.machines[machineId]);
  const metrics = st?.metrics;
  if (!machine) return <span className="monitor-card-name">{t('monitor.noMachine')}</span>;
  return (
    <span className="monitor-card-head">
      <span className={`mstatus ms-${machine.status}`} />
      <span className="monitor-card-title">
        <span className="monitor-card-name ellipsis">{machine.label}</span>
        <span className="monitor-card-sub muted ellipsis">
          {[
            metrics ? `${metrics.os}/${metrics.arch}` : machine.platform,
            metrics?.uptimeSec ? t('monitor.uptime', { time: formatUptime(metrics.uptimeSec) }) : '',
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </span>
      {machine.status === 'ready' && (
        <IconButton
          icon={st?.metricsLoading ? <Spinner /> : RefreshCw}
          label={t('monitor.refresh')}
          data-monitor-refresh=""
          onPress={() => void fetchMetrics(machineId)}
        />
      )}
    </span>
  );
}

/** A machine's dashboard (see the header); `where` names the card for the
 * page's tests and styles. */
export function DashboardCard({ machineId, where, scope }: { machineId: string; where: 'status' | 'machine'; scope?: PanelScope }) {
  const machine = useStore((s) => s.machines[machineId]);
  const st = useMonitor((s) => s.machines[machineId]);
  const metrics = st?.metrics;
  const history = st?.history ?? [];

  if (!machine) {
    return (
      <div className="monitor-card" data-machine={machineId} data-monitor-card={where}>
        {scope && (
          <div className="monitor-card-scope" data-monitor-status-scope="">
            <MachineScope scope={scope} />
          </div>
        )}
        <div className="muted small">{t('monitor.noMachine')}</div>
      </div>
    );
  }

  return (
    <div className="monitor-card" data-machine={machineId} data-monitor-card={where}>
      {scope && (
        <div className="monitor-card-scope" data-monitor-status-scope="">
          <MachineScope scope={scope} />
        </div>
      )}
      {machine.status !== 'ready' ? (
        <div className="monitor-card-empty muted">{t('monitor.offline', { status: t(`machine.${machine.status}` as MessageKey) })}</div>
      ) : !metrics ? (
        st?.metricsError ? (
          <ErrorState onRetry={() => void fetchMetrics(machineId)}>{st.metricsError}</ErrorState>
        ) : (
          <LoadingState>{t('monitor.loading')}</LoadingState>
        )
      ) : (
        <MetricsBody metrics={metrics} history={history} error={st?.metricsError} onRetry={() => void fetchMetrics(machineId)} />
      )}
    </div>
  );
}

function MetricsBody({
  metrics,
  history,
  error,
  onRetry,
}: {
  metrics: Metrics;
  history: readonly HistoryPoint[];
  error?: string;
  onRetry(): void;
}) {
  const cpuLevel = metricLevel(metrics.cpu.usagePct);
  const memLevel = metricLevel(metrics.memory.usedPct);
  const hasSwap = metrics.memory.swapTotalBytes > 0;
  const swapPct = hasSwap ? (metrics.memory.swapUsedBytes / metrics.memory.swapTotalBytes) * 100 : 0;
  const netHistory = history.filter((h) => h.rx !== undefined && h.tx !== undefined);
  const ioHistory = history.filter((h) => h.diskRead !== undefined && h.diskWrite !== undefined);

  return (
    <div className="monitor-sections">
      {error && <ErrorState onRetry={onRetry}>{error}</ErrorState>}

      {/* CPU */}
      <section className="monitor-sec">
        <div className="monitor-sec-head">
          <span className="monitor-sec-label">
            <Cpu />
            <span>{t('monitor.cpu')}</span>
          </span>
          <span className="muted monitor-sec-meta">{t('monitor.cores', { n: metrics.cpu.cores })}</span>
          <span className={`monitor-sec-val level-${cpuLevel}`}>{formatPct(metrics.cpu.usagePct)}</span>
        </div>
        <div className="monitor-bar-row">
          <Meter pct={metrics.cpu.usagePct} color="var(--ds-chart-blue)" level={cpuLevel} />
          {history.length >= 2 && <Sparkline values={history.map((h) => h.cpu)} color="var(--ds-chart-blue)" />}
        </div>
        <div className="monitor-subline muted">
          {t('monitor.load', {
            l1: metrics.cpu.load1.toFixed(1),
            l5: metrics.cpu.load5.toFixed(1),
            l15: metrics.cpu.load15.toFixed(1),
          })}
        </div>
      </section>

      {/* Memory */}
      <section className="monitor-sec">
        <div className="monitor-sec-head">
          <span className="monitor-sec-label">
            <MemoryStick />
            <span>{t('monitor.memory')}</span>
          </span>
          <span className="muted monitor-sec-meta">
            {formatBytes(metrics.memory.usedBytes)} / {formatBytes(metrics.memory.totalBytes)}
          </span>
          <span className={`monitor-sec-val level-${memLevel}`}>{formatPct(metrics.memory.usedPct)}</span>
        </div>
        <div className="monitor-bar-row">
          <Meter pct={metrics.memory.usedPct} color="var(--ds-chart-purple)" level={memLevel} />
          {history.length >= 2 && <Sparkline values={history.map((h) => h.mem)} color="var(--ds-chart-purple)" />}
        </div>
        <div className="monitor-subline muted">
          <span>{t('monitor.avail', { size: formatBytes(metrics.memory.availableBytes) })}</span>
          {hasSwap && (
            <span data-swap="">
              {t('monitor.swap')} {formatBytes(metrics.memory.swapUsedBytes)} / {formatBytes(metrics.memory.swapTotalBytes)} (
              {formatPct(swapPct)})
            </span>
          )}
        </div>
      </section>

      {/* GPU (per item) */}
      <section className="monitor-sec">
        <div className="monitor-sec-head">
          <span className="monitor-sec-label">
            <Activity />
            <span>{metrics.gpus.length > 0 ? t('monitor.gpuCount', { n: metrics.gpus.length }) : t('monitor.gpu')}</span>
          </span>
          {metrics.gpus.length === 0 && <span className="muted monitor-sec-meta">{t('monitor.gpuNone')}</span>}
        </div>
        {metrics.gpus.length > 0 && (
          <div className="monitor-gpu-list">
            {metrics.gpus.map((g) => (
              <GpuRow key={g.index} gpu={g} />
            ))}
          </div>
        )}
      </section>

      {/* Network */}
      <section className="monitor-sec">
        <div className="monitor-sec-head">
          <span className="monitor-sec-label">
            <Network />
            <span>{t('monitor.network')}</span>
          </span>
          <span className="monitor-net-rates">
            <Tooltip content={t('monitor.netRx')}>
              <span className="monitor-net-rx">
                <ArrowDown aria-label={t('monitor.netRx')} />
                {formatRate(metrics.network.rxBytesPerSec)}
              </span>
            </Tooltip>
            <Tooltip content={t('monitor.netTx')}>
              <span className="monitor-net-tx">
                <ArrowUp aria-label={t('monitor.netTx')} />
                {formatRate(metrics.network.txBytesPerSec)}
              </span>
            </Tooltip>
          </span>
        </div>
        <div className="monitor-subline muted">
          <span>
            {t('monitor.netTotal', {
              rx: formatBytes(metrics.network.rxBytes),
              tx: formatBytes(metrics.network.txBytes),
            })}
          </span>
          {netHistory.length >= 2 && (
            <RateSparkline
              primary={netHistory.map((h) => h.rx!)}
              secondary={netHistory.map((h) => h.tx!)}
              primaryColor="var(--ds-chart-green)"
              secondaryColor="var(--ds-chart-blue)"
            />
          )}
        </div>
        {metrics.network.interfaces && metrics.network.interfaces.length > 1 && (
          <div className="monitor-ifaces">
            {metrics.network.interfaces.slice(0, 3).map((ni) => (
              <div key={ni.name} className="monitor-iface muted">
                <span className="ellipsis">{ni.name}</span>
                <span className="monitor-nums">
                  ↓ {formatRate(ni.rxBytesPerSec)} · ↑ {formatRate(ni.txBytesPerSec)}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Disk */}
      <section className="monitor-sec">
        <div className="monitor-sec-head">
          <span className="monitor-sec-label">
            <HardDrive />
            <span>{t('monitor.disk')}</span>
          </span>
          <span className="muted monitor-sec-meta monitor-nums">
            {t('monitor.diskIO', {
              r: formatRate(metrics.diskIO.readBytesPerSec),
              w: formatRate(metrics.diskIO.writeBytesPerSec),
            })}
          </span>
        </div>
        <div className="monitor-subline muted">
          <span>
            {t('monitor.diskIOTotal', {
              r: formatBytes(metrics.diskIO.readBytes),
              w: formatBytes(metrics.diskIO.writeBytes),
            })}
          </span>
          {ioHistory.length >= 2 && (
            <RateSparkline
              primary={ioHistory.map((h) => h.diskRead!)}
              secondary={ioHistory.map((h) => h.diskWrite!)}
              primaryColor="var(--ds-chart-cyan)"
              secondaryColor="var(--ds-chart-orange)"
            />
          )}
        </div>
        {metrics.disks.length > 0 && (
          <div className="monitor-disk-list">
            {metrics.disks.slice(0, 5).map((d) => (
              <DiskRow key={d.mount} disk={d} />
            ))}
          </div>
        )}
      </section>

      {metrics.sensors && <SensorsSection sensors={metrics.sensors} />}
    </div>
  );
}

function SensorsSection({ sensors }: { sensors: Sensors }) {
  const hottest = hottestTemp(sensors);
  const temps = groupByChip(sensors.temps);
  const fans = groupByChip(sensors.fans);
  if (temps.length === 0 && fans.length === 0) return null;
  return (
    <section className="monitor-sec" data-sensors="">
      <div className="monitor-sec-head">
        <span className="monitor-sec-label">
          <Thermometer />
          <span>{t('monitor.sensors')}</span>
        </span>
        {hottest && (
          <Tooltip content={t('monitor.sensorHottest', { label: hottest.label, chip: hottest.chip })}>
            <span className={`monitor-sec-val level-${tempLevel(hottest)}`}>{formatTemp(hottest.tempC)}</span>
          </Tooltip>
        )}
      </div>
      <div className="monitor-sensor-list">
        {temps.map((g) => (
          <div key={`t:${g.chip}`} data-sensor-group="">
            <div className="monitor-sensor-chip muted ellipsis">{g.chip}</div>
            <div className="monitor-sensor-grid">
              {g.items.map((s, i) => (
                <Tooltip key={i} content={tempTitle(s)}>
                  <div className="monitor-sensor">
                    <span className="ellipsis">{s.label}</span>
                    <span className={`monitor-nums level-${tempLevel(s)}`}>{formatTemp(s.tempC)}</span>
                  </div>
                </Tooltip>
              ))}
            </div>
          </div>
        ))}
        {fans.map((g) => (
          <div key={`f:${g.chip}`} data-sensor-group="">
            <div className="monitor-sensor-chip muted ellipsis">
              <Fan />
              {t('monitor.fans', { chip: g.chip })}
            </div>
            <div className="monitor-sensor-grid">
              {g.items.map((f, i) => (
                <div key={i} className="monitor-sensor">
                  <span className="ellipsis">{f.label}</span>
                  <span className="monitor-nums">{t('monitor.fanRpm', { n: Math.round(f.rpm) })}</span>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function tempTitle(s: TempSensor): string {
  return [
    s.label,
    s.highC !== undefined ? t('monitor.sensorHigh', { t: formatTemp(s.highC) }) : '',
    s.critC !== undefined ? t('monitor.sensorCrit', { t: formatTemp(s.critC) }) : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

function GpuRow({ gpu }: { gpu: GPUMetric }) {
  const utilLevel = gpu.utilPct !== undefined ? metricLevel(gpu.utilPct) : 'ok';
  const memLevel = gpu.memPct !== undefined ? metricLevel(gpu.memPct) : 'ok';
  return (
    <div className="monitor-gpu-item" data-gpu={gpu.index}>
      <div className="monitor-gpu-head">
        <span className="monitor-gpu-idx">#{gpu.index}</span>
        <Truncate text={gpu.name} className="monitor-gpu-name" />
        {gpu.tempC !== undefined && <Badge>{Math.round(gpu.tempC)}°C</Badge>}
        {gpu.powerW !== undefined && (
          <Badge>
            {Math.round(gpu.powerW)}W{gpu.powerLimitW ? `/${Math.round(gpu.powerLimitW)}W` : ''}
          </Badge>
        )}
      </div>
      {gpu.utilPct !== undefined && (
        <div className="monitor-gpu-metric">
          <span className="muted">{t('monitor.gpuUtil')}</span>
          <Meter pct={gpu.utilPct} color="var(--ds-chart-green)" level={utilLevel} small />
          <span className={`monitor-nums level-${utilLevel}`}>{formatPct(gpu.utilPct)}</span>
        </div>
      )}
      {gpu.memTotalBytes ? (
        <div className="monitor-gpu-metric">
          <span className="muted">{t('monitor.gpuVram')}</span>
          <Meter pct={gpu.memPct ?? 0} color="var(--ds-chart-teal)" level={memLevel} small />
          <span className={`monitor-nums level-${memLevel}`}>
            {formatBytes(gpu.memUsedBytes ?? 0)} / {formatBytes(gpu.memTotalBytes)}
          </span>
        </div>
      ) : null}
    </div>
  );
}

function DiskRow({ disk }: { disk: DiskMetric }) {
  const level = metricLevel(disk.usedPct);
  return (
    <div className="monitor-disk-item">
      <div className="monitor-disk-line">
        <Tooltip content={`${disk.mount} (${disk.device})`}>
          <span className="monitor-disk-mount ellipsis">{disk.mount}</span>
        </Tooltip>
        <span className="muted monitor-nums">
          {formatBytes(disk.usedBytes)} / {formatBytes(disk.totalBytes)}
        </span>
        <span className={`monitor-nums monitor-disk-pct level-${level}`}>{formatPct(disk.usedPct)}</span>
      </div>
      <Meter pct={disk.usedPct} color="var(--ds-chart-cyan)" level={level} small />
    </div>
  );
}

function Meter({ pct, color, level, small }: { pct: number; color: string; level: string; small?: boolean }) {
  const clamped = Math.max(0, Math.min(100, pct));
  const fillColor = level === 'hot' ? 'var(--error)' : level === 'warn' ? 'var(--warning)' : color;
  return (
    <div className={`monitor-meter ${small ? 'small' : ''}`}>
      <i style={{ width: `${clamped}%`, background: fillColor }} />
    </div>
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
  const toPoints = (vals: readonly number[]) =>
    vals
      .slice(0, n)
      .map((v, i) => {
        const x = (i / (n - 1)) * w;
        const clamped = Math.max(0, Math.min(ceiling, Number.isFinite(v) ? v : 0));
        const y = h - (clamped / ceiling) * (h - 2) - 1;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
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

function Sparkline({ values, color }: { values: readonly number[]; color: string }) {
  const w = 52;
  const h = 14;
  const n = values.length;
  const pts = values
    .map((v, i) => {
      const x = n === 1 ? w : (i / (n - 1)) * w;
      const y = h - (Math.max(0, Math.min(100, v)) / 100) * (h - 2) - 1;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return (
    <svg className="monitor-spark" viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      <polyline fill="none" stroke={color} strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round" points={pts} />
    </svg>
  );
}
