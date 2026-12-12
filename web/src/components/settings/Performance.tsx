// The settings' Performance page, below its settings: what the app uses
// now (perf.ts), read every two seconds while the page is shown, as the
// kit's Table of its parts, along with main-thread long-task and per-frame
// timing distributions.

import { useCallback, useEffect, useState } from 'react';
import {
  formatMs,
  gpuName,
  megabytes,
  percent,
  renderMetrics,
  resetPerfMetrics,
  sample,
  startFrameCollector,
  type Usage,
} from '../../perf';
import { t, type MessageKey } from '../../i18n';
import type { ProcessUsage } from '../../host';
import { isPageVisible, onVisibilityChange, startVisiblePolling } from '../../lib/scheduler';
import { LoadingState, Table, type TableColumn } from '../../ui';

const EVERY_MS = 2000;
const FIRST_FRAME_READ_MS = 500;

/** Electron's kinds of process in words; another kind goes by its own name. */
const kinds: Record<string, MessageKey> = {
  Browser: 'perf.process.shell',
  Tab: 'perf.process.page',
  GPU: 'perf.process.gpu',
  Utility: 'perf.process.helper',
};

const processName = (p: ProcessUsage) => {
  const kind = kinds[p.type] ? t(kinds[p.type]) : p.type;
  return p.name && p.type === 'Utility' ? `${kind} · ${p.name}` : kind;
};

/** A row of the usage table: a process (the page's, without processes),
 * the hub's, and the sum. */
interface UsageRow {
  key: string;
  name: string;
  cpu: string;
  memory: string;
  total?: boolean;
}

/** The usage table's columns; the sum's row is drawn strong. */
const usageColumns = (): TableColumn<UsageRow>[] => {
  const text = (r: UsageRow, v: string) => (r.total ? <strong className="ellipsis">{v}</strong> : <span className="ellipsis">{v}</span>);
  return [
    { key: 'part', header: t('perf.part'), width: 'minmax(10rem, 2fr)', cell: (r) => text(r, r.name) },
    { key: 'cpu', header: t('perf.cpu'), width: 'minmax(5rem, 1fr)', align: 'end', cell: (r) => text(r, r.cpu) },
    { key: 'memory', header: t('perf.memory'), width: 'minmax(6rem, 1fr)', align: 'end', cell: (r) => text(r, r.memory) },
  ];
};

export function Performance() {
  const [usage, setUsage] = useState<Usage>();
  useEffect(() => {
    let live = true;
    let last: Usage | undefined;
    let stopFrames: (() => void) | undefined;
    let firstTick: number | undefined;
    const clearFirstTick = () => {
      if (firstTick !== undefined) {
        window.clearTimeout(firstTick);
        firstTick = undefined;
      }
    };
    const read = () =>
      sample(last).then((u) => {
        last = u;
        if (live) setUsage(u);
      });
    const armVisible = () => {
      if (!stopFrames) stopFrames = startFrameCollector();
      if (firstTick === undefined && !last) {
        firstTick = window.setTimeout(() => {
          firstTick = undefined;
          if (live && isPageVisible()) void read();
        }, FIRST_FRAME_READ_MS);
      }
    };
    if (isPageVisible()) {
      armVisible();
      void read();
    }
    const unsubVis = onVisibilityChange((vis) => {
      if (!live) return;
      if (vis) {
        armVisible();
      } else {
        clearFirstTick();
        stopFrames?.();
        stopFrames = undefined;
      }
    });
    const stopPoll = startVisiblePolling(EVERY_MS, read, {
      maxBackoffMs: EVERY_MS,
      immediate: false,
      runOnShow: true,
    });
    return () => {
      live = false;
      stopPoll();
      unsubVis();
      clearFirstTick();
      stopFrames?.();
      stopFrames = undefined;
    };
  }, []);
  const onReset = useCallback(() => {
    resetPerfMetrics();
    setUsage((prev) => (prev ? { ...prev, render: renderMetrics() } : prev));
  }, []);
  if (!usage) return <LoadingState />;
  const { page, hub, hubCpu, processes, render } = usage;
  const { longTasks, frames } = render;
  const gpu = gpuName();
  const none = '–';
  // Electron counts the processes together; the GPU's is the app's use of it.
  const total = processes?.reduce((a, p) => ({ cpu: a.cpu + p.cpu, memory: a.memory + p.memory }), { cpu: 0, memory: 0 });
  const droppedPct = frames.count > 0 ? (frames.dropped / frames.count) * 100 : 0;
  const rows: UsageRow[] = [
    ...(processes
      ? processes.map((p, i) => ({ key: `${p.type}:${i}`, name: processName(p), cpu: percent(p.cpu), memory: megabytes(p.memory) }))
      : [{ key: 'page', name: t('perf.process.page'), cpu: none, memory: page.heap !== undefined ? megabytes(page.heap) : none }]),
    {
      key: 'hub',
      name: t('perf.process.core'),
      cpu: hubCpu !== undefined ? percent(hubCpu) : none,
      memory: hub ? megabytes(hub.memory) : none,
    },
    ...(total
      ? [
          {
            key: 'total',
            name: t('perf.total'),
            cpu: percent(total.cpu + (hubCpu ?? 0)),
            memory: megabytes(total.memory + (hub?.memory ?? 0)),
            total: true,
          },
        ]
      : []),
  ];
  return (
    <>
      <h4 className="settings-group">{t('perf.usage')}</h4>
      <div className="perf-usage" data-perf-usage="">
        <Table<UsageRow> label={t('perf.usage')} items={rows} getKey={(r) => r.key} textValue={(r) => r.name} columns={usageColumns()} />
      </div>
      <p className="setting-desc">{t(processes ? 'perf.note.desktop' : 'perf.note.window')}</p>
      <h4 className="settings-group">{t('perf.terminals')}</h4>
      <dl className="perf-facts">
        <dt>{t('perf.terminals.shown')}</dt>
        <dd>{page.shown}</dd>
        <dt>{t('perf.terminals.kept')}</dt>
        <dd>{page.kept}</dd>
        <dt>{t('perf.gpu')}</dt>
        <dd>{gpu || none}</dd>
        <dt>{t('perf.gpu.contexts')}</dt>
        <dd>{page.canvas ? t('perf.gpu.withCanvas', { webgl: page.webgl, canvas: page.canvas }) : page.webgl}</dd>
        {processes && page.heap !== undefined && (
          <>
            <dt>{t('perf.heap')}</dt>
            <dd>{megabytes(page.heap)}</dd>
          </>
        )}
      </dl>
      <div className="perf-heading">
        <h4 className="settings-group">{t('perf.rendering')}</h4>
        <button type="button" className="ghost sm" onClick={onReset}>
          {t('perf.reset')}
        </button>
      </div>
      <dl className="perf-facts" data-perf-rendering>
        <dt>{t('perf.longTasks')}</dt>
        <dd data-perf-longtasks>
          {longTasks.count > 0
            ? t('perf.longTasks.summary', {
                count: longTasks.count,
                total: formatMs(longTasks.totalMs),
                max: formatMs(longTasks.maxMs),
              })
            : longTasks.supported
              ? t('perf.longTasks.none')
              : none}
        </dd>
        <dt>{t('perf.frames.timing')}</dt>
        <dd data-perf-frames>
          {frames.count > 0
            ? t('perf.frames.percentiles', {
                p50: formatMs(frames.p50Ms),
                p95: formatMs(frames.p95Ms),
                p99: formatMs(frames.p99Ms),
                max: formatMs(frames.maxMs),
              })
            : none}
        </dd>
        <dt>{t('perf.frames.dropped')}</dt>
        <dd data-perf-dropped>
          {frames.count > 0
            ? t('perf.frames.droppedSummary', { dropped: frames.dropped, total: frames.count, pct: percent(droppedPct) })
            : none}
        </dd>
        <dt>{t('perf.frames.distribution')}</dt>
        <dd data-perf-buckets>
          {frames.count > 0
            ? t('perf.frames.buckets', {
                fast: frames.buckets.fast,
                ok: frames.buckets.ok,
                slow: frames.buckets.slow,
                jank: frames.buckets.jank,
              })
            : none}
        </dd>
      </dl>
    </>
  );
}
