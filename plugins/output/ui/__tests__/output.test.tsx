// @vitest-environment jsdom
import { dispatchInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { useAccess } from '../../../../renderer/src/platform/access';
import { evidence, recordToolLayout } from '@host/diagnosticEvidence';
import { pricingEvidence } from '@host/pricingEvidence';
import { emitReconnect } from '@host/reconnect';
import { reportSnapshot, reportText } from '../evidence';
import { Dock } from '../../../../renderer/src/components/Dock';
import {
  clearDiagnostics,
  fetchRemoteLogs,
  refreshHubDiagnostics,
  recordUiDiagnostic,
  resetDiagnosticsForTests,
  setSelectedDiagnosticChannel,
  useDiagnostics,
} from '../diagnostics';
import { setHostForTest, type HostPorts, type ShellDiagnosticEntry } from '../../../../renderer/src/host';
import { defaultRedactor } from '@workspace/redaction';
import { DOCK_HEIGHT, panelPlace, useStore } from '../../../../renderer/src/state/store';
import { FileWatchService, OutputService, PluginFaultTracker, serviceRegistry } from '../../../../renderer/src/plugin-host/platform';
import { definePlugins } from '../../../../renderer/src/plugin-host/registry';
import { outputPlugin } from '../index';

function makeDesktopHost(initialShell: ShellDiagnosticEntry[] = []) {
  const listeners = new Set<(entry: ShellDiagnosticEntry) => void>();
  const clearSpy = vi.fn(async () => true);
  const hostStub = {
    diagnostics: {
      available: true,
      canClear: true,
      list: vi.fn(async () => initialShell),
      clear: clearSpy,
      onEntry(fn: (entry: ShellDiagnosticEntry) => void) {
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      },
    },
  } as unknown as HostPorts;
  return {
    hostStub,
    clearSpy,
    emit(entry: ShellDiagnosticEntry) {
      for (const fn of listeners) fn(entry);
    },
  };
}

function pendingResponse() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function resetState() {
  resetDiagnosticsForTests();
  useAccess.setState({ client: 'desktop', user: null, deviceClass: 'desktop' });
  useStore.setState({
    panel: undefined,
    lastPanel: undefined,
    dock: undefined,
    lastDock: undefined,
    dockHeight: DOCK_HEIGHT.def,
    dockMaximized: false,
    panelPlaces: {},
    lastPlace: 'right',
    railOrder: [],
    hiddenRailPanels: [],
    machines: {},
  });
}

describe('output plugin and diagnostics store', () => {
  let hostEl: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetState();
    definePlugins([outputPlugin]);
    hostEl = document.createElement('div');
    document.body.append(hostEl);
    root = createRoot(hostEl);
  });

  it('measures a tool row once and skips layout reads after the recorder stops', () => {
    const row = document.createElement('div');
    const width = vi.spyOn(row, 'clientWidth', 'get').mockReturnValue(240);
    const scroll = vi.spyOn(row, 'scrollWidth', 'get').mockReturnValue(260);
    recordToolLayout(row);
    expect(evidence.snapshot().steps.at(-1)?.geometry).toMatchObject({ width: 240, overflow: 20 });
    definePlugins([]);
    recordToolLayout(row);
    expect(width).toHaveBeenCalledOnce();
    expect(scroll).toHaveBeenCalledOnce();
  });

  it('inspects file read counts without requesting a dormant service', () => {
    const load = vi.fn();
    const hook = serviceRegistry.onServiceRequest(FileWatchService, load);
    try {
      expect(reportSnapshot([], undefined).resources?.fileReads).toBeNull();
      expect(load).not.toHaveBeenCalled();
      const counts = { editor: 1, directory: 0, filter: 2, poll: 1, confirmation: 0, oldestMs: 10, completed: 3, failed: 0, cancelled: 1 };
      const readCounts = vi.fn(() => counts);
      const registration = serviceRegistry.provide(FileWatchService, {
        followFile: () => () => {},
        useFileGone: () => false,
        useFileGoneLabel: () => undefined,
        readCounts,
      });
      try {
        expect(readCounts).not.toHaveBeenCalled();
        expect(reportSnapshot([], undefined).resources?.fileReads).toEqual(counts);
      } finally {
        registration.dispose();
      }
    } finally {
      hook.dispose();
    }
  });

  it('marks absent compilation stages, including a single cancelled or legacy action', () => {
    evidence.setEnabled(true);
    evidence.clear();
    const missing = () => reportSnapshot([], undefined).missing;
    try {
      expect(missing()).toContain('hub-timeline');
      evidence.begin('latex-compile', {})('committed', undefined, { hubMs: 24, node: { prepareMs: 2, compileMs: 12 } });
      expect(missing()).not.toContain('hub-timeline');
      expect(missing()).not.toContain('node-timeline');
      expect(missing()).toContain('shell-timeline');
      evidence.begin('latex-compile', {})('failed', undefined, { hubMs: 42 });
      expect(missing()).toContain('node-timeline');
      expect(missing()).not.toContain('hub-timeline');
      evidence.begin('latex-compile', {})('cancelled');
      expect(missing()).toContain('hub-timeline');
    } finally {
      evidence.clear();
    }
  });

  afterEach(() => {
    act(() => root.unmount());
    hostEl.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setHostForTest(undefined);
    resetState();
  });

  it('drops a pre-clear shell snapshot but keeps newer events in local sequence order without messages', async () => {
    const { hostStub, emit } = makeDesktopHost();
    let clear!: (through: number) => void;
    let reply!: (rows: ShellDiagnosticEntry[]) => void;
    const waiting = new Promise<ShellDiagnosticEntry[]>((resolve) => {
      reply = resolve;
    });
    const onCleared = (fn: typeof clear) => {
      clear = fn;
      return () => {};
    };
    setHostForTest({ ...hostStub, diagnostics: { ...hostStub.diagnostics, onCleared, list: () => waiting } });
    definePlugins([outputPlugin]);
    const row = { at: '2026-01-01T00:00:00Z', seq: 42, tickMs: 10, channel: 'shell:hub', level: 'warn' as const, message: 'private' };
    emit(row);
    emit({ ...row, seq: 43, channel: 'shell:hublink', tickMs: 20, partition: { catalog: 'partial', outcome: 'blocked', count: 2 } });
    clear(42);
    emit(row);
    emit({ ...row, seq: 44, tickMs: 31, channel: 'private', evicted: 3 });
    reply([row]);
    await waiting;
    const entries = useDiagnostics.getState().shellEntries;
    expect(entries.map((e) => e.seq)).toEqual([43, 44]);
    const snapshot = reportSnapshot([...entries].reverse(), undefined);
    expect(snapshot.shell).toEqual({
      omitted: 0,
      evicted: 3,
      steps: [
        { seq: 1, elapsedMs: 0, kind: 'hublink', level: 'warn', partition: { catalog: 'partial', outcome: 'blocked', count: 2 } },
        { seq: 2, elapsedMs: 11, kind: 'other', level: 'warn' },
      ],
    });
    expect(snapshot.missing).not.toContain('shell-timeline');
    expect(reportText(snapshot)).not.toContain('private');
  });

  it('releases subscriptions and pending logs when the output plugin is removed with its dock closed', async () => {
    const { hostStub, emit } = makeDesktopHost();
    setHostForTest(hostStub);
    definePlugins([outputPlugin]);
    expect(hostStub.diagnostics.list).toHaveBeenCalledOnce();
    const pending = pendingResponse();
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        signal = init.signal ?? undefined;
        return pending.promise;
      }),
    );
    const old = fetchRemoteLogs('m1');
    expect(signal?.aborted).toBe(false);
    definePlugins([]);
    expect(signal?.aborted).toBe(true);
    const generation = useDiagnostics.getState().scopeGeneration;
    useAccess.setState({ client: 'remote' });
    emitReconnect();
    expect(useDiagnostics.getState().scopeGeneration).toBe(generation);
    emit({ seq: 5, at: '2026-01-01T00:00:01.000Z', channel: 'shell:hub', level: 'info', message: 'late' });
    pending.resolve(Response.json({ name: 'node.log', text: 'late' }));
    await old;
    expect(useDiagnostics.getState().remoteLogs).toEqual({});
    expect(useDiagnostics.getState().shellEntries).toEqual([]);
  });

  it('forgets logs on an identity change, including responses already in flight', async () => {
    const pending = pendingResponse();
    const fetchMock = vi.fn(async () => pending.promise);
    vi.stubGlobal('fetch', fetchMock);
    setSelectedDiagnosticChannel('logs:m1');
    const old = fetchRemoteLogs('m1');
    useAccess.setState({ client: 'remote', user: 'other' });
    pending.resolve(Response.json({ name: 'node.log', text: 'prior owner' }));
    await old;
    expect(useDiagnostics.getState().remoteLogs).toEqual({});
    expect(useDiagnostics.getState().selectedChannel).toBe('all');
  });

  it('retires pending reads and cancellation keys on reconnect even with the dock closed', async () => {
    const pending = pendingResponse();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => pending.promise),
    );
    const read = fetchRemoteLogs('m1');
    const view = {};
    const first = evidence.task('project-scan', view);
    first.headers();
    first.abort('user');
    const next = evidence.task('project-scan', view);
    expect(next.headers()['X-Task-Trace']).toContain(':');
    const price = pricingEvidence.capture();
    emitReconnect();
    pending.resolve(Response.json({ text: 'old log' }));
    await read;
    next.commit();
    price.status({ version: 'a'.repeat(64) });
    expect(useDiagnostics.getState().remoteLogs).toEqual({});
    expect(evidence.snapshot().steps).toEqual([]);
    expect(pricingEvidence.snapshot().status).toBeNull();
    expect(evidence.task('project-scan', view).headers()['X-Task-Trace']).toMatch(/^[0-9a-f]{32}$/);
  });

  it('does not clear a reconnected hub after waiting for the shell', async () => {
    const { hostStub, clearSpy } = makeDesktopHost();
    setHostForTest(hostStub);
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    const clearing = clearDiagnostics();
    emitReconnect();
    await clearing;
    expect(clearSpy).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
  });

  it('refuses stale hub snapshots and clears visible diagnostics on forbidden', async () => {
    const pending = pendingResponse();
    const entry = { seq: 1, at: '2026-01-01T00:00:01.000Z', source: 'hub', channel: 'hub', level: 'info', message: 'new' };
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce(Response.json({ entries: [entry], channels: ['hub'] }))
        .mockResolvedValueOnce(new Response(null, { status: 403 })),
    );
    const old = refreshHubDiagnostics();
    await refreshHubDiagnostics();
    pending.resolve(Response.json({ entries: [{ ...entry, message: 'stale' }] }));
    await old;
    expect(useDiagnostics.getState().hubEntries[0]?.message).toBe('new');
    await refreshHubDiagnostics();
    expect(useDiagnostics.getState().hubEntries).toEqual([]);
    expect(useDiagnostics.getState().hubChannels).toEqual([]);
  });

  it('a late response cannot replace a newer source or resurrect a forbidden log', async () => {
    const pending = pendingResponse();
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce(Response.json({ name: 'node.log', text: 'new' }))
        .mockResolvedValueOnce(new Response(null, { status: 403 })),
    );
    const old = fetchRemoteLogs('m1', 'chat-host.log');
    await fetchRemoteLogs('m1', 'node.log');
    pending.resolve(Response.json({ name: 'chat-host.log', text: 'stale' }));
    await old;
    expect(useDiagnostics.getState().remoteLogs.m1?.text).toBe('new');
    await fetchRemoteLogs('m1', 'node.log');
    expect(useDiagnostics.getState().remoteLogs.m1?.text).toBeFalsy();
  });

  it('marks a single clipped remote log as truncated and omits its tail', () => {
    const summary = reportSnapshot([], undefined);
    const exported = JSON.parse(
      reportText(summary, {
        entries: [],
        remoteText: '文'.repeat(25000) + 'private-tail',
      }),
    );
    expect(exported.logsTruncated).toBe(true);
    expect(exported.logs).toHaveLength(1);
    expect(exported.logs[0]).not.toContain('private-tail');
    expect(new TextEncoder().encode(exported.logs[0]).length).toBeLessThanOrEqual(65536);
  });

  it('previews a frozen summary and retires it on clear, reconnect or a change of user', async () => {
    const secret = 'registered-probe-value-2345689';
    const off = defaultRedactor.register(secret);
    const clipboard = vi.fn(async (_text: string) => {});
    const previousClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: clipboard } });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ build: 'dev', entries: [] })),
    );
    try {
      useStore.setState({ dock: 'output' });
      recordUiDiagnostic({
        level: 'info',
        message: 'visible text ' + secret,
        detail: 'hidden details',
        machineId: 'private-host',
        channel: 'ui:probe',
      });
      await act(async () => {
        root.render(createElement('div', { className: 'app' }, createElement(Dock)));
      });
      const open = () =>
        act(async () => {
          hostEl.querySelector<HTMLButtonElement>('button[aria-label="Review Diagnostics…"]')!.click();
        });
      await open();
      const pre = () => document.querySelector('.output-preview pre')?.textContent ?? '';
      expect(JSON.parse(pre()).format).toBe(1);
      expect(JSON.parse(pre()).resources.plugins.disposables).toBeGreaterThanOrEqual(0);
      expect(JSON.parse(pre()).resources.services).toMatchObject({ pending: expect.any(Number), waiting: expect.any(Number) });
      const reads = JSON.parse(pre()).resources.reads;
      for (const group of ['lists', 'keyed', 'snapshots']) {
        expect(reads[group]).toMatchObject({ pending: expect.any(Number), queued: expect.any(Number), discarded: expect.any(Number) });
      }
      const subscriptions = JSON.parse(pre()).resources.subscriptions;
      for (const group of ['panes', 'statuses', 'indicators'])
        expect(subscriptions[group]).toMatchObject({
          listeners: expect.any(Number),
          subscriptions: expect.any(Number),
          oldestMs: expect.any(Number),
          released: expect.any(Number),
          discarded: expect.any(Number),
          cleanupFailures: expect.any(Number),
        });
      expect(pre()).not.toContain('private-host');
      expect(pre()).not.toContain('visible text');
      expect(clipboard).not.toHaveBeenCalled();
      const include = () =>
        act(async () => {
          document.querySelector<HTMLButtonElement>('.output-preview [role="switch"]')!.click();
        });
      await include();
      expect(pre()).toContain('visible text');
      expect(pre()).not.toContain('hidden details');
      expect(pre()).not.toContain(secret);
      const captured = pre();
      await act(async () => {
        document.querySelector<HTMLButtonElement>('.output-preview .primary')!.click();
      });
      expect(clipboard).toHaveBeenCalledWith(captured);
      await open();
      await act(async () => emitReconnect());
      expect(pre()).toBe('');
      expect(useDiagnostics.getState().hubBuild).toBe('dev');
      expect(useDiagnostics.getState().uiEntries).toHaveLength(1);
      for (const scope of ['hub', 'ui'] as const) {
        await open();
        await include();
        expect(pre()).toContain('visible text');
        await act(async () => clearDiagnostics(scope));
        expect(pre()).toBe('');
      }
      await open();
      await act(async () => {
        useAccess.setState({ user: 'other', client: 'remote' });
      });
      expect(document.querySelector('.output-preview')).toBeNull();
      expect(clipboard).toHaveBeenCalledTimes(1);
    } finally {
      off();
      if (previousClipboard) Object.defineProperty(navigator, 'clipboard', previousClipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('places output in the bottom dock by default and opens via OutputService', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ entries: [], channels: [] }), { status: 200 })),
    );
    expect(panelPlace('output', {})).toBe('bottom');
    const api = await serviceRegistry.resolve(OutputService);
    expect(api).toBeDefined();
    act(() => {
      api!.log({ channel: 'ui:test', level: 'warn', message: 'disk nearing capacity' });
      api!.open('ui');
    });
    expect(useStore.getState().dock).toBe('output');
    expect(useDiagnostics.getState().selectedChannel).toBe('ui');
    expect(useDiagnostics.getState().uiEntries).toHaveLength(1);
    expect(useDiagnostics.getState().uiEntries[0]!.message).toContain('disk nearing capacity');
  });

  it('filters entries by channel, severity, and search query, and jumps between errors', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            entries: [
              {
                seq: 1,
                at: '2026-01-01T00:00:01.000Z',
                source: 'hub',
                channel: 'hub',
                level: 'info',
                message: 'hub started',
              },
              {
                seq: 2,
                at: '2026-01-01T00:00:02.000Z',
                source: 'machine',
                channel: 'machine:gpu-1',
                machineId: 'gpu-1',
                level: 'error',
                code: 'no_space',
                message: 'terminal core failed: ENOSPC',
              },
              {
                seq: 3,
                at: '2026-01-01T00:00:03.000Z',
                source: 'feature',
                channel: 'feature:terminals',
                level: 'warn',
                message: 'retrying termcore',
              },
              {
                seq: 4,
                at: '2026-01-01T00:00:04.000Z',
                source: 'machine',
                channel: 'machine:gpu-1',
                machineId: 'gpu-1',
                level: 'error',
                code: 'no_space',
                message: 'second disk failure',
              },
            ],
            channels: ['hub', 'machine:gpu-1', 'feature:terminals'],
          }),
          { status: 200 },
        ),
    );
    vi.stubGlobal('fetch', fetchMock);
    useStore.setState({
      dock: 'output',
      machines: {
        'gpu-1': { id: 'gpu-1', label: 'GPU Box', status: 'ready' } as never,
      },
    });

    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;

    await act(async () => {
      root.render(createElement('div', { className: 'app' }, createElement(Dock)));
      await Promise.resolve();
    });

    const rows = () => [...hostEl.querySelectorAll<HTMLLIElement>('.output-row')];
    expect(rows()).toHaveLength(4);

    // Filter to machine:gpu-1 channel
    act(() => setSelectedDiagnosticChannel('machine:gpu-1'));
    expect(rows()).toHaveLength(2);
    expect(rows().every((r) => r.dataset.channel === 'machine:gpu-1')).toBe(true);

    // Back to all channels, test severity filter (Errors)
    act(() => setSelectedDiagnosticChannel('all'));
    const errorRadio = hostEl.querySelector<HTMLButtonElement>('button[role="radio"][data-value="error"]');
    expect(errorRadio).not.toBeNull();
    act(() => errorRadio!.click());
    expect(rows()).toHaveLength(2);
    expect(rows().every((r) => r.dataset.level === 'error')).toBe(true);

    // Test Next Error / Previous Error jump
    const nextBtn = hostEl.querySelector<HTMLButtonElement>('button[aria-label="Next Error"]');
    const prevBtn = hostEl.querySelector<HTMLButtonElement>('button[aria-label="Previous Error"]');
    expect(nextBtn).not.toBeNull();
    expect(prevBtn).not.toBeNull();

    act(() => nextBtn!.click());
    expect(rows()[0]!.dataset.activeError).toBe('true');
    expect(rows()[1]!.dataset.activeError).toBeUndefined();
    expect(scrollSpy).toHaveBeenCalledTimes(1);

    act(() => nextBtn!.click());
    expect(rows()[0]!.dataset.activeError).toBeUndefined();
    expect(rows()[1]!.dataset.activeError).toBe('true');

    act(() => prevBtn!.click());
    expect(rows()[0]!.dataset.activeError).toBe('true');

    // Search filter narrows down to one row
    const filterInput = hostEl.querySelector<HTMLInputElement>('input[aria-label="Filter output"]');
    expect(filterInput).not.toBeNull();
    act(() => {
      dispatchInput(filterInput!, 'second disk');
      filterInput!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(rows()).toHaveLength(1);
    expect(rows()[0]!.textContent).toContain('second disk failure');
  });

  it('keeps Desktop Shell diagnostics visible even when the Hub is unreachable', async () => {
    const { hostStub, emit } = makeDesktopHost([
      {
        seq: 1,
        at: '2026-01-01T00:00:01.000Z',
        channel: 'shell:hub',
        level: 'error',
        code: 'hub_crashed',
        message: 'embedded hub exited with code 1 (ENOSPC)',
      },
    ]);
    setHostForTest(hostStub);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );
    useStore.setState({ dock: 'output' });

    await act(async () => {
      root.render(createElement('div', { className: 'app' }, createElement(Dock)));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Offline notice is shown while Desktop Shell entry remains visible
    expect(hostEl.textContent).toContain('Hub diagnostics unavailable');
    expect(hostEl.textContent).toContain('embedded hub exited with code 1 (ENOSPC)');

    // Live shell events continue streaming in while Hub is down
    act(() => {
      emit({
        seq: 2,
        at: '2026-01-01T00:00:02.000Z',
        channel: 'shell:vscode',
        level: 'error',
        code: 'render_process_gone',
        message: 'VS Code renderer crashed (oom)',
      });
    });
    expect(hostEl.textContent).toContain('VS Code renderer crashed (oom)');

    // Switching to Desktop Shell channel hides the Hub offline banner and keeps shell rows
    act(() => setSelectedDiagnosticChannel('shell'));
    expect(hostEl.textContent).not.toContain('Hub diagnostics unavailable');
    const rows = [...hostEl.querySelectorAll<HTMLLIElement>('.output-row')];
    expect(rows).toHaveLength(2);
  });

  it('loads on-demand remote machine logs and redacts diagnostic bundles on copy', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/diagnostics/logs')) {
        return new Response(
          JSON.stringify({
            sources: ['node.log', 'chat-host.log'],
            name: 'node.log',
            text: 'line1 ok\nAuthorization: Bearer super_secret_token_123456\n',
            truncated: true,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ entries: [], channels: [] }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    useStore.setState({
      dock: 'output',
      machines: {
        m1: { id: 'm1', label: 'Prod Box', status: 'ready' } as never,
      },
    });
    setSelectedDiagnosticChannel('logs:m1');

    await act(async () => {
      root.render(createElement('div', { className: 'app' }, createElement(Dock)));
      await Promise.resolve();
      await Promise.resolve();
    });

    const pre = hostEl.querySelector('[data-testid="output-remote-log"]');
    expect(pre).not.toBeNull();
    expect(pre!.textContent).toContain('line1 ok');
    expect(pre!.textContent).not.toContain('super_secret_token_123456');
    expect(pre!.textContent).toContain('Authorization: [key]');

    // Also verify registered custom secrets are redacted from diagnostic bundles
    const dispose = defaultRedactor.register('my_unprefixed_custom_secret_xyz');
    try {
      let entry!: ReturnType<typeof recordUiDiagnostic>;
      act(() => {
        entry = recordUiDiagnostic({
          channel: 'ui:test',
          level: 'error',
          pluginId: 'my_unprefixed_custom_secret_xyz',
          machineId: 'my_unprefixed_custom_secret_xyz',
          code: 'my_unprefixed_custom_secret_xyz',
          message: 'failed with key my_unprefixed_custom_secret_xyz',
          detail: 'stack trace sk-ant-api03-abcdef1234567890abcdef',
        });
      });
      expect(JSON.stringify(entry)).not.toContain('my_unprefixed_custom_secret_xyz');
      const bundle = reportText(reportSnapshot([entry], undefined), { entries: [entry], remoteText: '' });
      expect(bundle).not.toContain('my_unprefixed_custom_secret_xyz');
      expect(bundle).not.toContain('sk-ant-api03-abcdef1234567890abcdef');
      expect(bundle).toContain('[key]');
    } finally {
      dispose();
    }
  });

  it('PluginFaultTracker preserves op and stack trace and emits into ui:plugins', () => {
    const tracker = new PluginFaultTracker();
    const err = new Error('boom token=sk-proj-secret123456789012345');
    err.stack = 'Error: boom\n    at brokenWidget (plugin.ts:42:7)';
    tracker.recordError('git', err, 'render');

    const uiEntries = useDiagnostics.getState().uiEntries;
    expect(uiEntries).toHaveLength(1);
    expect(uiEntries[0]!.channel).toBe('ui:plugins');
    expect(uiEntries[0]!.pluginId).toBe('git');
    expect(uiEntries[0]!.code).toBe('render');
    expect(uiEntries[0]!.message).not.toContain('sk-proj-secret123456789012345');
    expect(uiEntries[0]!.message).toContain('[key]');
    expect(uiEntries[0]!.detail).toContain('brokenWidget');
  });

  it('reconciles persisted panel/dock state once the placements are registered', async () => {
    const { storage } = await import('@workspace/client-core/brand');
    const { setPanelPlacements } = await import('../../../../renderer/src/state/store');
    const placements = (id: string) => ({
      home: id === 'output' ? ('bottom' as const) : ('right' as const),
      allowed: ['right', 'bottom'] as const,
    });

    // Case 1: stale persisted right-panel='output' and bottom-dock='files' with empty panelPlaces.
    useStore.setState({ panel: 'output', dock: 'files', lastDock: 'files', lastPlace: 'bottom', panelPlaces: {} });
    setPanelPlacements(placements);
    expect(useStore.getState().panel).toBeUndefined();
    expect(useStore.getState().dock).toBeUndefined();
    expect(useStore.getState().lastDock).toBeUndefined();
    expect(useStore.getState().lastPlace).toBe('right');

    // Case 2: valid persisted dock='output' with empty panelPlaces stays intact.
    useStore.setState({ panel: 'files', dock: 'output', lastDock: 'output', lastPlace: 'bottom', panelPlaces: {} });
    setPanelPlacements(placements);
    expect(useStore.getState().panel).toBe('files');
    expect(useStore.getState().dock).toBe('output');

    // Case 3: explicit user override panelPlaces={ output: 'right' } keeps output in right sidebar.
    useStore.setState({ panel: 'output', dock: undefined, panelPlaces: { output: 'right' } });
    setPanelPlacements(placements);
    expect(useStore.getState().panel).toBe('output');

    // Case 4: full module reload with persisted panel='output', dock='files', panelPlaces={}
    // reconciles cleanly as soon as definePlugins registers outputPlugin's defaultPlace='bottom'.
    storage.set('panel', JSON.stringify('output'));
    storage.set('dock', JSON.stringify('files'));
    storage.set('panelPlaces', JSON.stringify({}));
    try {
      vi.resetModules();
      const freshStore = await import('../../../../renderer/src/state/store');
      const freshRegistry = await import('../../../../renderer/src/plugin-host/registry');
      const freshOutput = await import('../index');
      freshRegistry.definePlugins([freshOutput.outputPlugin]);
      expect(freshStore.useStore.getState().panel).toBeUndefined();
      expect(freshStore.useStore.getState().dock).toBeUndefined();
      expect(freshStore.useStore.getState().lastPlace).toBe('right');

      // And valid persisted dock='output' with empty panelPlaces restores cleanly on reload.
      storage.set('panel', JSON.stringify(null));
      storage.set('dock', JSON.stringify('output'));
      vi.resetModules();
      const freshStore2 = await import('../../../../renderer/src/state/store');
      const freshRegistry2 = await import('../../../../renderer/src/plugin-host/registry');
      const freshOutput2 = await import('../index');
      freshRegistry2.definePlugins([freshOutput2.outputPlugin]);
      expect(freshStore2.useStore.getState().dock).toBe('output');
      expect(freshStore2.useStore.getState().lastPlace).toBe('bottom');
    } finally {
      storage.remove('panel');
      storage.remove('dock');
      storage.remove('panelPlaces');
    }
  });
});
