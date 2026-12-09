// @vitest-environment jsdom
//
// A machine's GPUs for program windows (gui/GuiGpus.tsx): what overrides
// its settings for now (pause, no GPU, a GPU blocked) is changed through
// the hub and shown as Temporary until restored; a display that waits for
// programs says how many and switches now only after a confirmation; the
// machine's GPU is chosen among its own GPUs.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, type FunctionComponent } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { api: () => Promise.resolve({}), setTheme: () => {} } }));
vi.mock('../dialog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dialog')>()),
  confirmDialog: vi.fn(async () => true),
}));

import { confirmDialog } from '../dialog';
import { GuiGpuChoice, GuiOverridesPanel, GuiPendingNote } from '../gui/GuiGpus';
import { GuiMachineStatus } from '../gui/GuiMenus';
import { useGui, type GuiState } from '../gui/state';
import { setLocale } from '../i18n';
import { useSettings } from '../settings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  useGui.setState({ machines: {}, dismissed: {} });
  vi.unstubAllGlobals();
});

const gpus = [
  { index: 0, uuid: 'GPU-aaaaaaaa', minor: 0, model: 'RTX A' },
  { index: 1, uuid: 'GPU-bbbbbbbb', minor: 1, model: 'RTX B' },
];

function render(el: FunctionComponent<{ m: string }>, props: { m: string }, st: Partial<GuiState>) {
  if (root) {
    act(() => root!.unmount());
    root = undefined;
  }
  setLocale('en');
  useGui.setState({ machines: { m1: { m: 'm1', phase: 'ready', windows: [], gpus, ...st } } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(createElement(el, props)));
  return host;
}

/** Fetches the hub is asked for, answered with state. */
function hub(answer: Partial<GuiState> = {}) {
  const calls: Array<{ url: string; body: unknown }> = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify({ m: 'm1', phase: 'ready', windows: [], gpus, ...answer }), { status: 200 });
  });
  return calls;
}

const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

describe('overrides for now', () => {
  it('turns them on and off through the hub, Temporary until restored', async () => {
    const calls = hub({ overrides: { no_gpu: true } });
    const host = render(GuiOverridesPanel, { m: 'm1' }, {});
    expect(host.textContent).not.toContain('Temporary');
    const sw = (key: string) => host.querySelector<HTMLButtonElement>(`[data-override="${key}"] [role="switch"]`)!;
    act(() => sw('no_gpu').click());
    await flush();
    expect(calls[0]).toEqual({ url: '/api/m/m1/gui/override', body: { noGPU: true } });
    expect(useGui.getState().machines.m1.overrides).toEqual({ no_gpu: true });
    expect(host.textContent).toContain('Temporary');
    act(() => sw('GPU-bbbbbbbb').click());
    await flush();
    expect(calls[1].body).toEqual({ blockedGPUs: ['GPU-bbbbbbbb'] });
    const restore = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Restore all')!;
    act(() => restore.click());
    await flush();
    expect(calls[2].body).toEqual({ paused: false, noGPU: false, blockedGPUs: [] });
  });

  it('marks the machine’s state Temporary', () => {
    expect(render(GuiMachineStatus, { m: 'm1' }, { display: 'xvfb', overrides: { paused: true } }).textContent).toContain('Temporary');
    expect(render(GuiMachineStatus, { m: 'm1' }, { phase: 'paused' }).textContent).toBe('Paused for now');
  });
});

describe('a display that waits for programs', () => {
  it('says how many, and switches now once confirmed', async () => {
    const calls = hub();
    const host = render(
      GuiPendingNote,
      { m: 'm1' },
      { pending: { kind: 'xwayland', gpu: 'GPU-bbbbbbbb', procs: [{ pid: 7, comm: 'isaac-sim' }] } },
    );
    expect(host.textContent).toContain('Switches to GPU 1 · RTX B when no program uses the display (1 programs now)');
    act(() => host.querySelector('button')!.click());
    await flush();
    expect(vi.mocked(confirmDialog).mock.calls[0][0].message).toContain('isaac-sim (7)');
    expect(calls).toEqual([{ url: '/api/m/m1/gui/restart', body: {} }]);
  });
});

describe('the machine’s GPU', () => {
  it('is chosen among its GPUs', () => {
    useSettings.setState({ values: { 'gui.gpuChoice': { value: 'auto', source: 'default', machines: { m1: 'GPU-bbbbbbbb' } } } });
    const host = render(GuiGpuChoice, { m: 'm1' }, { choice_blocked: 'GPU-bbbbbbbb' });
    expect(host.textContent).toContain('GPU 1 · RTX B');
    expect(host.textContent).toContain('Blocked for now');
    // A machine with one GPU has nothing to choose.
    expect(render(GuiGpuChoice, { m: 'm1' }, { gpus: gpus.slice(0, 1) }).textContent).toBe('');
  });
});
