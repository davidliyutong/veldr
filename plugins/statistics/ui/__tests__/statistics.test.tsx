// @vitest-environment jsdom
import { fillInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { resetTasks, tasks } from '@workspace/ui/tasks';
import { evidence } from '@host/diagnosticEvidence';
import * as api from '@host/http';
import { useStore } from '../../../../renderer/src/state/store';
import type { MachineState } from '../../../../renderer/src/lib/machine';
import { Target, Scan, Results, type Summary } from '../index';
import { resetScanWork } from '../work';

const host = document.createElement('div');
const skipped = {
  unreadable: 0,
  ignored: 1,
  generated: 0,
  vendored: 0,
  link: 0,
  binary: 0,
  large: 0,
};
const result: Summary = {
  status: 'limit',
  languages: [{ id: 'typescript', files: 1, code: 2, blank: 1, comments: 1, lines: 4 }],
  skipped,
};

function machine(id: string): MachineState {
  return {
    id,
    label: id,
    kind: 'ssh',
    target: id,
    status: 'ready',
    enabled: true,
    updated_at: 0,
  };
}

beforeEach(() => {
  resetScanWork();
  resetTasks();
  useStore.setState({
    connected: true,
    machines: { first: machine('first'), second: machine('second') },
    toasts: [],
  });
});

afterEach(() => {
  resetScanWork();
  resetTasks();
  useStore.setState({ toasts: [] });
  vi.restoreAllMocks();
});

it('keeps background scans isolated by (machine, dir) on switch and aborts only on explicit cancel', async () => {
  const root = createRoot(host);
  const releases: Array<() => void> = [];
  const signals: AbortSignal[] = [];
  const traces: string[] = [];
  vi.spyOn(api, 'request').mockImplementation(async (_, init) => {
    signals.push(init!.signal!);
    traces.push(new Headers(init?.headers).get('X-Task-Trace')!);
    await new Promise<void>((resolve) => releases.push(resolve));
    return Response.json(result);
  });
  evidence.setEnabled(true);
  evidence.clear();
  const show = async (m: string) => act(async () => root.render(<Scan m={m} dir="/project" />));
  const click = async () => act(async () => host.querySelector('button')!.click());
  try {
    await show('first');
    expect(signals).toHaveLength(0);
    await click();
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0]!.background).toBe(false);

    // Switching to another machine does NOT abort the first scan; it moves to background.
    await show('second');
    expect(signals[0]!.aborted).toBe(false);
    expect(tasks()[0]!.background).toBe(true);

    // Start scan on second, then resolve first -> second does NOT show first's results.
    await click();
    await act(async () => {
      releases[0]!();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(host.textContent).not.toContain('typescript');

    // Explicit Cancel aborts second's scan with reason 'user' and preserves the trace link.
    await click();
    expect(signals[1]!.aborted).toBe(true);
    await act(async () => {
      releases[1]!();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(host.textContent).toContain('cancelled');

    // Next scan on second links back to the cancelled trace and commits.
    await click();
    await act(async () => {
      releases[2]!();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(host.textContent).toContain('Partial results');
    expect(host.textContent).toContain('typescript');
    expect(traces[0]).toMatch(/^[a-f0-9]{32}$/);
    expect(traces[1]).toMatch(/^[a-f0-9]{32}$/);
    expect(traces[2]!.split(':')[1]).toBe(traces[1]);

    // Returning to first shows its completed results immediately without rescanning.
    await show('first');
    expect(host.textContent).toContain('Partial results');
    expect(host.textContent).toContain('typescript');

    const scans = evidence.snapshot().steps.filter((s) => s.scenario === 'project-scan');
    expect(scans.some((s) => s.reason === 'view-closed')).toBe(false);
    expect(scans).toContainEqual(
      expect.objectContaining({
        phase: 'cancelled',
        stage: 'request',
        reason: 'user',
      }),
    );
    expect(scans.filter((s) => s.phase === 'committed' && s.stage === 'decode')).toHaveLength(2);
  } finally {
    evidence.setEnabled(false);
    await act(async () => root.unmount());
  }
});

it('keeps active scan running across sidebar unmount, shows settled results on remount, and toasts failures when hidden', async () => {
  const root = createRoot(host);
  let resolveReq!: (r: Response) => void;
  let rejectReq!: (e: unknown) => void;
  let scanSignal: AbortSignal | undefined;

  vi.spyOn(api, 'request')
    .mockImplementationOnce((_, init) => {
      scanSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveReq = resolve;
      });
    })
    .mockImplementationOnce((_, init) => {
      scanSignal = init?.signal ?? undefined;
      return new Promise<Response>((_, reject) => {
        rejectReq = reject;
      });
    });

  try {
    await act(async () => root.render(<Scan m="first" dir="/app" />));
    await act(async () => host.querySelector('button')!.click());
    expect(scanSignal?.aborted).toBe(false);
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0]!.background).toBe(false);

    // Unmount sidebar -> scan continues in background.
    await act(async () => root.unmount());
    expect(scanSignal?.aborted).toBe(false);
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0]!.background).toBe(true);

    // Resolve while hidden -> remounting immediately displays results.
    await act(async () => {
      resolveReq(Response.json(result));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(tasks()).toHaveLength(0);

    const root2 = createRoot(host);
    try {
      await act(async () => root2.render(<Scan m="first" dir="/app" />));
      expect(host.textContent).toContain('typescript');

      // Start second scan, unmount, then fail -> global error toast fires + error shown on remount.
      await act(async () => host.querySelector('button')!.click());
      expect(scanSignal?.aborted).toBe(false);
      await act(async () => root2.unmount());
      expect(scanSignal?.aborted).toBe(false);

      await act(async () => {
        rejectReq(new Error('node unreachable'));
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(useStore.getState().toasts).toContainEqual(expect.objectContaining({ msg: 'node unreachable', kind: 'error' }));

      const root3 = createRoot(host);
      try {
        await act(async () => root3.render(<Scan m="first" dir="/app" />));
        expect(host.textContent).toContain('node unreachable');
      } finally {
        await act(async () => root3.unmount());
      }
    } finally {
      await act(async () => root2.unmount());
    }
  } catch (err) {
    await act(async () => root.unmount());
    throw err;
  }
});

it('distinguishes an empty completed directory from a scan with no readable files', async () => {
  const root = createRoot(host);
  try {
    for (const status of ['partial', 'timeout', 'complete'] as const) {
      await act(async () => root.render(<Results result={{ status, languages: [], skipped }} />));
      expect(host.textContent?.includes('No matching text files')).toBe(status === 'complete');
    }
  } finally {
    await act(async () => root.unmount());
  }
});

it('keeps an explicit path and its results when initial workspace details arrive', async () => {
  const root = createRoot(host);
  const render = async (initial: string) => act(async () => root.render(<Target m="first" initial={initial} />));
  vi.spyOn(api, 'request').mockResolvedValue(Response.json(result));
  try {
    await render('');
    const input = host.querySelector('input')!;
    await fillInput(input, '/explicit');
    const scan = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Scan folder')!;
    await act(async () => scan.click());
    await render('/home');
    expect(input.value).toBe('/explicit');
    expect(host.textContent).toContain('typescript');
  } finally {
    await act(async () => root.unmount());
  }
});
