// @vitest-environment jsdom
import { fillInput } from '@workspace/ui/testing/input';
import { afterEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { evidence } from '@host/diagnosticEvidence';
import * as api from '@host/http';
import { Target, Scan, Results, type Summary } from '../index';

const host = document.createElement('div');
const skipped = { unreadable: 0, ignored: 1, generated: 0, vendored: 0, link: 0, binary: 0, large: 0 };
const result: Summary = { status: 'limit', languages: [{ id: 'typescript', files: 1, code: 2, blank: 1, comments: 1, lines: 4 }], skipped };
afterEach(() => vi.restoreAllMocks());

it('switching machine or cancelling aborts the scan and drops replies that arrive out of order', async () => {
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
    await show('second');
    expect(signals[0].aborted).toBe(true);
    await click();
    await act(async () => releases[0]());
    expect(host.textContent).not.toContain('typescript');
    await click();
    expect(signals[1].aborted).toBe(true);
    await act(async () => releases[1]());
    expect(host.textContent).toContain('cancelled');
    await click();
    await act(async () => releases[2]());
    expect(host.textContent).toContain('Partial results');
    expect(host.textContent).toContain('typescript');
    expect(traces[0]).toMatch(/^[a-f0-9]{32}$/);
    expect(traces[1]).toMatch(/^[a-f0-9]{32}$/);
    expect(traces[2].split(':')[1]).toBe(traces[1]);
    const scans = evidence.snapshot().steps.filter((s) => s.scenario === 'project-scan');
    expect(scans).toMatchObject([
      { phase: 'start' },
      { phase: 'cancelled', stage: 'request', reason: 'view-closed' },
      { phase: 'start' },
      { phase: 'cancelled', stage: 'request', reason: 'user' },
      { phase: 'start' },
      { phase: 'committed', stage: 'decode' },
    ]);
  } finally {
    evidence.setEnabled(false);
    await act(async () => root.unmount());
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
