// The settings' Performance page, below its settings: what the app uses
// now (perf.ts), read every two seconds while the page is shown, along with
// main-thread long-task and per-frame timing distributions.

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
import { LoadingState } from '../../ui';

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
  return (
    <>
      <h4 className="settings-group">{t('perf.usage')}</h4>
      <table className="perf-table">
        <thead>
          <tr>
            <th scope="col">{t('perf.part')}</th>
            <th scope="col">{t('perf.cpu')}</th>
            <th scope="col">{t('perf.memory')}</th>
          </tr>
        </thead>
        <tbody>
          {processes?.map((p, i) => (
            <tr key={i} data-kind={p.type}>
              <th scope="row">{processName(p)}</th>
              <td>{percent(p.cpu)}</td>
              <td>{megabytes(p.memory)}</td>
            </tr>
          ))}
          {!processes && (
            <tr data-kind="page">
              <th scope="row">{t('perf.process.page')}</th>
              <td>{none}</td>
              <td>{page.heap !== undefined ? megabytes(page.heap) : none}</td>
            </tr>
          )}
          <tr data-kind="hub">
            <th scope="row">{t('perf.process.core')}</th>
            <td>{hubCpu !== undefined ? percent(hubCpu) : none}</td>
            <td>{hub ? megabytes(hub.memory) : none}</td>
          </tr>
          {total && (
            <tr className="perf-total">
              <th scope="row">{t('perf.total')}</th>
              <td>{percent(total.cpu + (hubCpu ?? 0))}</td>
              <td>{megabytes(total.memory + (hub?.memory ?? 0))}</td>
            </tr>
          )}
        </tbody>
      </table>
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
