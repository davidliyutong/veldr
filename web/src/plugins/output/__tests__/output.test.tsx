// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../../../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { useAccess } from '../../../access';
import { Dock } from '../../../components/Dock';
import {
  formatDiagnosticBundle,
  recordUiDiagnostic,
  resetDiagnosticsForTests,
  setSelectedDiagnosticChannel,
  useDiagnostics,
} from '../../../diagnostics';
import { setHostForTest, type HostPorts, type ShellDiagnosticEntry } from '../../../host';
import { defaultRedactor } from '../../../lib/redact';
import { DOCK_HEIGHT, panelPlace, useStore } from '../../../state/store';
import { OutputService, PluginFaultTracker, serviceRegistry } from '../../platform';
import { definePlugins } from '../../registry';
import { outputPlugin } from '../index';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeDesktopHost(initialShell: ShellDiagnosticEntry[] = []) {
  const listeners = new Set<(entry: ShellDiagnosticEntry) => void>();
  const clearSpy = vi.fn(async () => {});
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

function resetState() {
  resetDiagnosticsForTests();
  useAccess.setState({ capabilities: null });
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
    viewOnly: false,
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

  afterEach(() => {
    act(() => root.unmount());
    hostEl.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setHostForTest(undefined);
    resetState();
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
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(filterInput!, 'second disk');
      filterInput!.dispatchEvent(new Event('input', { bubbles: true }));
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
          message: 'failed with key my_unprefixed_custom_secret_xyz',
          detail: 'stack trace sk-ant-api03-abcdef1234567890abcdef',
        });
      });
      const bundle = formatDiagnosticBundle([entry], { channel: 'ui:test' });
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

    expect(tracker.lastOp('git')).toBe('render');
    const history = tracker.faultHistory('git');
    expect(history).toHaveLength(1);
    expect(history[0]!.op).toBe('render');
    expect(history[0]!.stack).toContain('brokenWidget');

    const uiEntries = useDiagnostics.getState().uiEntries;
    expect(uiEntries).toHaveLength(1);
    expect(uiEntries[0]!.channel).toBe('ui:plugins');
    expect(uiEntries[0]!.pluginId).toBe('git');
    expect(uiEntries[0]!.code).toBe('render');
    expect(uiEntries[0]!.message).not.toContain('sk-proj-secret123456789012345');
    expect(uiEntries[0]!.message).toContain('[key]');
    expect(uiEntries[0]!.detail).toContain('brokenWidget');
  });

  it('reconciles persisted panel/dock state once defaultPlace is registered', async () => {
    const { storage } = await import('../../../brand');
    const { setPanelDefaultPlace } = await import('../../../state/store');

    // Case 1: stale persisted right-panel='output' and bottom-dock='files' with empty panelPlaces.
    useStore.setState({ panel: 'output', dock: 'files', lastDock: 'files', lastPlace: 'bottom', panelPlaces: {} });
    setPanelDefaultPlace((id) => (id === 'output' ? 'bottom' : 'right'));
    expect(useStore.getState().panel).toBeUndefined();
    expect(useStore.getState().dock).toBeUndefined();
    expect(useStore.getState().lastDock).toBeUndefined();
    expect(useStore.getState().lastPlace).toBe('right');

    // Case 2: valid persisted dock='output' with empty panelPlaces stays intact.
    useStore.setState({ panel: 'files', dock: 'output', lastDock: 'output', lastPlace: 'bottom', panelPlaces: {} });
    setPanelDefaultPlace((id) => (id === 'output' ? 'bottom' : 'right'));
    expect(useStore.getState().panel).toBe('files');
    expect(useStore.getState().dock).toBe('output');

    // Case 3: explicit user override panelPlaces={ output: 'right' } keeps output in right sidebar.
    useStore.setState({ panel: 'output', dock: undefined, panelPlaces: { output: 'right' } });
    setPanelDefaultPlace((id) => (id === 'output' ? 'bottom' : 'right'));
    expect(useStore.getState().panel).toBe('output');

    // Case 4: full module reload with persisted panel='output', dock='files', panelPlaces={}
    // reconciles cleanly as soon as definePlugins registers outputPlugin's defaultPlace='bottom'.
    storage.set('panel', JSON.stringify('output'));
    storage.set('dock', JSON.stringify('files'));
    storage.set('panelPlaces', JSON.stringify({}));
    try {
      vi.resetModules();
      const freshStore = await import('../../../state/store');
      const freshRegistry = await import('../../registry');
      const freshOutput = await import('../index');
      freshRegistry.definePlugins([freshOutput.outputPlugin]);
      expect(freshStore.useStore.getState().panel).toBeUndefined();
      expect(freshStore.useStore.getState().dock).toBeUndefined();
      expect(freshStore.useStore.getState().lastPlace).toBe('right');

      // And valid persisted dock='output' with empty panelPlaces restores cleanly on reload.
      storage.set('panel', JSON.stringify(null));
      storage.set('dock', JSON.stringify('output'));
      vi.resetModules();
      const freshStore2 = await import('../../../state/store');
      const freshRegistry2 = await import('../../registry');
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

  it('re-fetches hub/machine diagnostics when useAccess capabilities hydrate or update without re-initializing desktop diagnostics', async () => {
    const { hostStub } = makeDesktopHost([
      {
        seq: 1,
        at: '2026-01-01T00:00:01.000Z',
        channel: 'shell:hub',
        level: 'info',
        message: 'desktop shell ready',
      },
    ]);
    setHostForTest(hostStub);

    const fetchedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.startsWith('/api/diagnostics')) {
        return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 });
      }
      if (url.startsWith('/api/m/m1/diagnostics')) {
        return new Response(
          JSON.stringify({
            entries: [
              {
                seq: 10,
                at: '2026-01-01T00:00:10.000Z',
                source: 'machine',
                channel: 'machine:m1',
                machineId: 'm1',
                level: 'warn',
                message: 'm1 scoped diagnostic',
              },
            ],
            channels: ['machine:m1'],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ entries: [], channels: [] }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    useStore.setState({
      dock: 'output',
      machines: { m1: { id: 'm1', label: 'Node M1', status: 'ready' } as never },
    });

    // 1. Mount before capabilities hydrate: falls back to global /api/diagnostics -> 403 forbidden.
    await act(async () => {
      root.render(createElement('div', { className: 'app' }, createElement(Dock)));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchedUrls).toEqual(['/api/diagnostics?limit=1000']);
    expect(useDiagnostics.getState().hubError).toBe('forbidden');
    expect(useDiagnostics.getState().hubEntries).toEqual([]);
    expect(hostStub.diagnostics.list).toHaveBeenCalledTimes(1);

    // 2. Capabilities hydrate for a tag-scoped operate user on m1 -> automatically fetches /api/m/m1/diagnostics.
    await act(async () => {
      useAccess.setState({
        loaded: true,
        rev: 1,
        capabilities: {
          rev: 1,
          user: 'alice',
          client: 'remote',
          deviceClass: 'desktop',
          level: null,
          canAdmin: false,
          operations: { machines: true },
          machines: {
            m1: { level: 'operate', tags: ['gpu'], canView: true, canOperate: true, canAdmin: false },
          },
          workspaces: {},
          plugins: {},
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchedUrls).toEqual(['/api/diagnostics?limit=1000', '/api/m/m1/diagnostics?limit=500']);
    expect(useDiagnostics.getState().hubError).toBeUndefined();
    expect(useDiagnostics.getState().hubEntries).toHaveLength(1);
    expect(useDiagnostics.getState().hubEntries[0]!.message).toContain('m1 scoped diagnostic');
    expect(hostEl.textContent).toContain('m1 scoped diagnostic');
    expect(hostStub.diagnostics.list).toHaveBeenCalledTimes(1);

    // 3. Live grant revocation updates capabilities (rev: 2) -> clears revoked machine entries without fetching.
    await act(async () => {
      useAccess.setState({
        loaded: true,
        rev: 2,
        capabilities: {
          rev: 2,
          user: 'alice',
          client: 'remote',
          deviceClass: 'desktop',
          level: null,
          canAdmin: false,
          operations: { machines: true },
          machines: {},
          workspaces: {},
          plugins: {},
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchedUrls).toEqual(['/api/diagnostics?limit=1000', '/api/m/m1/diagnostics?limit=500']);
    expect(useDiagnostics.getState().hubEntries).toEqual([]);
    expect(hostEl.textContent).not.toContain('m1 scoped diagnostic');
    expect(hostStub.diagnostics.list).toHaveBeenCalledTimes(1);
  });
});
