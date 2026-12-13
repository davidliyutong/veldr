// Verifies co-located `plugins/<id>/manifest.ts` contracts: lazy shells in
// `plugins/index.ts` and full plugin modules share a single source of truth,
// preventing stub-vs-implementation drift (Plan 09 Subpackage B).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isHeaderActionEntry } from '../plugins/api';
import { lazyPlugin } from '../plugins/lazy';
import { aiManifest } from '../plugins/ai/manifest';
import { gitManifest } from '../plugins/git/manifest';
import { searchManifest } from '../plugins/search/manifest';
import { vscodeManifest } from '../plugins/vscode/manifest';
import { whiteboardManifest } from '../plugins/whiteboard/manifest';
import { useWhiteboards } from '../plugins/whiteboard/state';
import { WHITEBOARD_VIEW, whiteboardViewFields } from '../plugins/whiteboard/view';
import { useStore } from '../state/store';
import { terms, useTerms } from '../state/terms';
import * as L from '../workbench/layout';
import { useFrames } from '../plugins/vscode/frames';

afterEach(() => {
  vi.restoreAllMocks();
  useStore.setState({ machineId: undefined, machines: {}, viewOnly: false });
  useTerms.setState({ machines: {} });
  useWhiteboards.setState({ boards: {}, order: [], deleted: {} });
  useFrames.setState({ frames: {}, shown: {}, stopped: {}, windows: {}, crashed: {} });
});

describe('co-located plugin manifests eliminate lazy-stub drift', () => {
  it('whiteboard stub returns the real board title and follows board renames before loading', () => {
    const stub = lazyPlugin(whiteboardManifest, async () => {
      throw new Error('should not load');
    });
    useWhiteboards.setState({
      boards: {
        b1: { id: 'b1', title: 'System Architecture', bytes: 0, createdAt: 100, updatedAt: 100, version: 1, workspaces: [] },
      },
      order: ['b1'],
    });
    const view: L.PluginView = { id: 'v1', ...whiteboardViewFields('b1') };
    expect(stub.paneViews?.[WHITEBOARD_VIEW]?.title('m1', view)).toBe('System Architecture');
    expect(stub.paneViews?.[WHITEBOARD_VIEW]?.keepMounted?.(view)).toBe('document');

    let notified = 0;
    const off = stub.paneViews?.[WHITEBOARD_VIEW]?.subscribe?.(() => notified++);
    useWhiteboards.setState({
      boards: {
        b1: { id: 'b1', title: 'Renamed Board', bytes: 0, createdAt: 100, updatedAt: 200, version: 2, workspaces: [] },
      },
    });
    off?.();
    expect(notified).toBe(1);
    expect(stub.paneViews?.[WHITEBOARD_VIEW]?.title('m1', view)).toBe('Renamed Board');
  });

  it('vscode stub disables code.reload on non-VS Code panes and enables it on VS Code panes', () => {
    const stub = lazyPlugin(vscodeManifest, async () => {
      throw new Error('should not load');
    });
    const termLayout: L.Layout = {
      version: 2,
      selected: 0,
      workspaces: [
        {
          id: 'w1',
          name: 'Main',
          cwd: '/tmp',
          selected: 0,
          tabs: [{ root: { terminal: 't1' }, focused: 't1' }],
        },
      ],
    };
    useStore.setState({
      machineId: 'm1',
      machines: { m1: { id: 'm1', label: 'M1', status: 'ready' } as never },
      viewOnly: false,
    });
    useTerms.setState({ machines: { m1: { layout: termLayout, terminals: {} } as never } });

    // Focused terminal pane: code.reload must be false before plugin loads.
    expect(stub.commands?.['code.reload']?.enabled?.()).toBe(false);

    // Focused VS Code pane: code.reload must be true.
    const codeLayout: L.Layout = {
      version: 2,
      selected: 0,
      workspaces: [
        {
          id: 'w1',
          name: 'Main',
          cwd: '/tmp',
          selected: 0,
          tabs: [{ root: { code: { id: 'c1', folder: '/repo' } }, focused: L.codeKey('c1') }],
        },
      ],
    };
    useTerms.setState({ machines: { m1: { layout: codeLayout, terminals: {} } as never } });
    vi.spyOn(terms, 'layout').mockImplementation((m) => (m === 'm1' ? codeLayout : undefined));
    expect(stub.commands?.['code.reload']?.enabled?.()).toBe(true);
    expect(stub.commands?.['code.reload']?.enabled?.([{ kind: 'pane', m: 'm1', pane: L.codeKey('c1') }])).toBe(true);
    expect(stub.commands?.['code.reload']?.enabled?.([{ kind: 'pane', m: 'm1', pane: 't1' }])).toBe(false);
  });

  it('git stub forwards targets into enabled() predicates including git.stage and git.unstage', () => {
    const stub = lazyPlugin(gitManifest, async () => {
      throw new Error('should not load');
    });
    useStore.setState({ viewOnly: false, machineId: undefined });

    expect(stub.commands?.['git.stage']?.enabled?.([{ kind: 'gitChange', m: 'm1', repo: '/r', path: 'a.ts', staged: false }])).toBe(true);
    expect(stub.commands?.['git.stage']?.enabled?.([{ kind: 'gitChange', m: 'm1', repo: '/r', path: 'a.ts', staged: true }])).toBe(false);
    expect(stub.commands?.['git.unstage']?.enabled?.([{ kind: 'gitChange', m: 'm1', repo: '/r', path: 'a.ts', staged: true }])).toBe(true);
    expect(stub.commands?.['git.branch.create']?.enabled?.([{ kind: 'commit', m: 'm1', repo: '/r', hash: 'abc1234' }])).toBe(true);
    expect(stub.commands?.['git.branch.create']?.enabled?.([])).toBe(false);
  });

  it('ai stub declares the ai.dictation terminal header action with priority 35 before loading', () => {
    const stub = lazyPlugin(aiManifest, async () => {
      throw new Error('should not load');
    });
    const entry = stub.headerActions?.find((h) => isHeaderActionEntry(h) && h.id === 'ai.dictation');
    expect(entry && isHeaderActionEntry(entry) ? entry.priority : undefined).toBe(35);
  });

  it('search stub declares settings section and onService:search activation before loading', () => {
    const stub = lazyPlugin(searchManifest, async () => {
      throw new Error('should not load');
    });
    expect(stub.settings?.section).toBe('search');
    expect(stub.activationEvents).toEqual(['onService:search']);
  });
});
