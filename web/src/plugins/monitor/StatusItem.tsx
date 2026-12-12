// The monitor's two hover cards (the kit's HoverCard), both drawing a
// machine's DashboardCard live: the status bar's item, of the machine
// shown (its resting pointer shows the card, a click pins it, Pin as Panel
// shows the Task Manager), and the card beside a sidebar machine row that
// the pointer rests on holding ⌘ (Ctrl elsewhere). The sidebar marks its
// machine rows (data-machine-head, in data-machine); the card watches the
// page for them, keeps the pointer's way to it across other rows (the kit's
// corridor) and opens only while the key is held.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, Lock } from 'lucide-react';
import { useSettings } from '../../settings';
import { SIDEBAR, usePanelScope } from '../../state/panelScope';
import { useStore } from '../../state/store';
import { HoverCard, type HoverTriggers } from '../../ui';
import { t } from '../../i18n';
import { DashboardCard, DashboardTitle } from './DashboardCard';
import { formatPct, metricLevel, peakGpuPct } from './model';
import { openTaskManagerFor, openTaskManagerTab, subscribeMetrics, useMonitor } from './state';

/** Closed status-bar polling floor (summary mode). */
export const STATUS_BAR_SUMMARY_MIN_MS = 10_000;
/** Unfocused window grace duration before background status-bar polling pauses. */
export const STATUS_BAR_UNFOCUSED_PAUSE_MS = 30_000;

function refreshMs(val: unknown): number {
  const sec = typeof val === 'number' && Number.isFinite(val) ? val : 2;
  return Math.max(1, Math.min(30, sec)) * 1000;
}

export function MonitorStatusItem() {
  const shown = useSettings((s) => s.values['monitor.statusBar']?.value !== false);
  const intervalMs = useSettings((s) => refreshMs(s.values['monitor.refreshSeconds']?.value));
  const scope = usePanelScope('monitor.status', SIDEBAR);
  const machineId = scope.m;
  const machine = useStore((s) => (machineId ? s.machines[machineId] : undefined));
  const metrics = useMonitor((s) => (machineId ? s.machines[machineId]?.metrics : undefined));

  const viewOnly = useStore((s) => s.viewOnly);
  // Whether its card shows: it polls the whole metrics meanwhile.
  const [open, setOpen] = useState(false);

  // Track window focus/blur so background status-bar summary polling pauses
  // once the window has been unfocused for >= 30s, resuming immediately on
  // window focus or pointer hover over the status-bar indicator.
  const [blurPaused, setBlurPaused] = useState(false);
  const blurPausedRef = useRef(false);
  blurPausedRef.current = blurPaused;
  const focusedRef = useRef(typeof document !== 'undefined' ? document.hasFocus() : true);
  const pointerOverRef = useRef(false);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const clearBlurTimer = useCallback(() => {
    if (blurTimerRef.current !== undefined) {
      clearTimeout(blurTimerRef.current);
      blurTimerRef.current = undefined;
    }
  }, []);

  const armBlurTimer = useCallback(() => {
    if (typeof document !== 'undefined' && document.hidden) {
      clearBlurTimer();
      return;
    }
    if (focusedRef.current || pointerOverRef.current || blurPausedRef.current || blurTimerRef.current !== undefined) return;
    blurTimerRef.current = setTimeout(() => {
      blurTimerRef.current = undefined;
      if (!focusedRef.current && !pointerOverRef.current) {
        setBlurPaused(true);
      }
    }, STATUS_BAR_UNFOCUSED_PAUSE_MS);
  }, [clearBlurTimer]);

  useEffect(() => {
    if (!shown) {
      clearBlurTimer();
      setBlurPaused(false);
      return;
    }
    focusedRef.current = typeof document !== 'undefined' ? document.hasFocus() : true;
    if (!focusedRef.current) armBlurTimer();

    const onFocus = () => {
      focusedRef.current = true;
      clearBlurTimer();
      setBlurPaused(false);
    };
    const onBlur = () => {
      focusedRef.current = false;
      armBlurTimer();
    };
    const onVisibility = () => {
      if (document.hidden) {
        clearBlurTimer();
      } else if (!focusedRef.current || !document.hasFocus()) {
        focusedRef.current = false;
        armBlurTimer();
      }
    };

    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearBlurTimer();
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [shown, armBlurTimer, clearBlurTimer]);

  // Poll full metrics at intervalMs while the popup is open; while closed and
  // shown, poll summary metrics at >= 10s unless paused after 30s unfocused.
  useEffect(() => {
    if (!machineId || machine?.status !== 'ready') return;
    if (open) return subscribeMetrics(machineId, intervalMs);
    if (!shown || blurPaused) return;
    return subscribeMetrics(machineId, Math.max(intervalMs, STATUS_BAR_SUMMARY_MIN_MS), { summary: true });
  }, [machineId, machine?.status, open, shown, blurPaused, intervalMs]);

  const gpuPeak = peakGpuPct(metrics?.gpus);
  const topPct = Math.max(metrics?.cpu.usagePct ?? 0, metrics?.memory.usedPct ?? 0, gpuPeak ?? 0);
  const level = metrics ? metricLevel(topPct) : 'ok';

  if (!shown || !machineId || !machine) return null;

  const label = t('monitor.statusTitle', { machine: machine.label });
  const pointerOver = () => {
    pointerOverRef.current = true;
    clearBlurTimer();
    setBlurPaused(false);
  };
  const pointerOut = () => {
    pointerOverRef.current = false;
    if (!focusedRef.current || (typeof document !== 'undefined' && !document.hasFocus())) {
      focusedRef.current = false;
      armBlurTimer();
    }
  };

  return (
    <HoverCard
      label={label}
      title={<DashboardTitle machineId={machineId} />}
      content={<DashboardCard machineId={machineId} where="status" scope={scope} />}
      placement="top end"
      className="monitor-popover"
      onOpenChange={setOpen}
      onPinAsPanel={() => openTaskManagerFor(machineId)}
      onOpenInPane={machine.status === 'ready' && !viewOnly ? () => void openTaskManagerTab(machineId) : undefined}
    >
      <button
        type="button"
        className={`monitor-status-item level-${level}${scope.following ? '' : ' locked'}`}
        data-monitor-anchor=""
        data-monitor-locked={scope.following ? undefined : ''}
        aria-label={label}
        onPointerEnter={pointerOver}
        onPointerLeave={pointerOut}
      >
        {scope.following ? <Activity /> : <Lock />}
        {metrics ? (
          <span className="monitor-status-nums">
            <span className="monitor-status-metric">
              <span>{t('monitor.cpu')}</span>
              <span className="monitor-status-val">{formatPct(metrics.cpu.usagePct)}</span>
            </span>
            <span className="monitor-dot">·</span>
            <span className="monitor-status-metric">
              <span>{t('monitor.memory')}</span>
              <span className="monitor-status-val">{formatPct(metrics.memory.usedPct)}</span>
            </span>
            {gpuPeak !== undefined && (
              <>
                <span className="monitor-dot">·</span>
                <span className="monitor-status-metric">
                  <span>{t('monitor.gpu')}</span>
                  <span className="monitor-status-val">{formatPct(gpuPeak)}</span>
                </span>
              </>
            )}
          </span>
        ) : (
          <span>{t('monitor.statusLabel')}</span>
        )}
      </button>
    </HoverCard>
  );
}

/** The sidebar's machine rows (Sidebar.tsx marks each head). */
export const MACHINE_ROWS: HoverTriggers = {
  selector: '[data-machine-head]',
  key: (el) => el.closest<HTMLElement>('[data-machine]')?.dataset.machine || undefined,
};

/** The card of a sidebar machine row the pointer rests on holding ⌘ (Ctrl
 * on Windows and Linux): one card for every row, beside it. */
export function MachineHoverMonitor() {
  const viewOnly = useStore((s) => s.viewOnly);
  return (
    <HoverCard
      triggers={MACHINE_ROWS}
      modifier
      corridor
      placement="end top"
      label={t('monitor.title')}
      className="monitor-popover"
      title={({ trigger }) => (trigger ? <DashboardTitle machineId={trigger} /> : null)}
      content={({ trigger }) => (trigger ? <LiveDashboard machineId={trigger} /> : null)}
      onPinAsPanel={(m) => m && openTaskManagerFor(m)}
      onOpenInPane={viewOnly ? undefined : (m) => m && void openTaskManagerTab(m)}
    />
  );
}

/** A sidebar machine's dashboard, polling its metrics while it shows. */
function LiveDashboard({ machineId }: { machineId: string }) {
  const intervalMs = useSettings((s) => refreshMs(s.values['monitor.refreshSeconds']?.value));
  const status = useStore((s) => s.machines[machineId]?.status);
  useEffect(() => {
    if (status !== 'ready') return;
    return subscribeMetrics(machineId, intervalMs);
  }, [machineId, status, intervalMs]);
  return <DashboardCard machineId={machineId} where="machine" />;
}
