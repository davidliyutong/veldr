// @vitest-environment jsdom
//
// Unsaved DiffPane working-tree edits outlive their component while the pane
// stays in the layout and are discarded once the pane closes.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));

class FakeModel {
  version = 1;
  disposed = false;
  private listeners: Array<() => void> = [];
  constructor(public value = '') {}
  getValue() {
    return this.value;
  }
  setValue(v: string) {
    this.value = v;
    this.version++;
    this.listeners.forEach((l) => l());
  }
  getAlternativeVersionId() {
    return this.version;
  }
  getEOL() {
    return '\n';
  }
  onDidChangeContent(l: () => void) {
    this.listeners.push(l);
    return { dispose: () => (this.listeners = this.listeners.filter((x) => x !== l)) };
  }
  dispose() {
    this.disposed = true;
  }
}

const side = () => ({
  onKeyDown: () => ({ dispose() {} }),
  onDidFocusEditorText() {},
  getSelections: () => [],
  updateOptions() {},
  focus() {},
});
const diffEditor = {
  model: undefined as { original: FakeModel; modified: FakeModel } | undefined,
  modifiedSide: side(),
  originalSide: side(),
  setModel(m: { original: FakeModel; modified: FakeModel }) {
    this.model = m;
  },
  getModel() {
    return this.model;
  },
  getModifiedEditor() {
    return this.modifiedSide;
  },
  getOriginalEditor() {
    return this.originalSide;
  },
  onDidUpdateDiff() {},
  getLineChanges: () => [],
  updateOptions() {},
  dispose() {},
};
const monaco = {
  Uri: { from: (o: object) => ({ ...o, toString: () => JSON.stringify(o) }) },
  KeyMod: { CtrlCmd: 2048 },
  KeyCode: { KeyS: 49 },
  Range: class {},
  editor: {
    getModel: () => null,
    createModel: (v: string, _l?: unknown, uri?: object) => Object.assign(new FakeModel(v), { uri }),
    OverviewRulerLane: { Left: 1 },
  },
};
vi.mock('../../../../renderer/src/editor/monaco', () => ({
  setLanguage: vi.fn(),
  createDiffEditor: vi.fn(async () => ({ monaco, editor: diffEditor })),
  addDiffGutterActions: vi.fn(async () => {}),
}));

import { anyUnsaved, unsavedPanes } from '../../../../renderer/src/state/panes';
import { workingCopies } from '../../../../renderer/src/editor/workingCopy';
import { FileExplorerService, type FileExplorerApi } from '../../../../renderer/src/plugin-host/platform';
import { withPlugins, withService } from '@test/plugins';
import { gitPlugin } from '../index';
import { layoutOf, workspaceOf, viewTab } from '@test/layout';
withPlugins([gitPlugin]);
import { FakeHub, readyMachine, seedMachines, settle } from '@test/hub';
import { DiffPane } from '../DiffPane';
import { useGit } from '../state';

const writes: Array<{ path: string; body: string; mtime?: number }> = [];

// Provide a minimal FileExplorerService double for diff saveCopy calls without
// importing the files plugin implementation.
const fileExplorerDouble: Partial<FileExplorerApi> = {
  saveCopy: async (copy, path) => {
    const body = copy.model?.getValue() ?? '';
    writes.push({ path, body, mtime: copy.fileVersion?.mtime });
    copy.updateContent({ dirty: false, hydrated: true });
    return true;
  },
};
withService(FileExplorerService, fileExplorerDouble as FileExplorerApi);

describe('DiffPane kept edits', () => {
  let host: HTMLDivElement;
  let root: Root;
  const flush = async () => {
    for (let i = 0; i < 4; i++) await act(async () => settle());
  };
  const mount = async (el: ReturnType<typeof createElement>) => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(el));
    await flush();
  };
  const unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  const diffPane = (pane = 'view:d1') =>
    createElement(DiffPane, {
      m: 'm',
      pane,
      view: { id: 'd1', plugin: 'git', kind: 'diff', repo: '/r', path: 'f.txt', mode: 'worktree' },
      focused: true,
    });

  let hub: FakeHub;
  beforeEach(() => workingCopies.registerSave('file', (copy, force) => fileExplorerDouble.saveCopy!(copy, copy.path, force)));
  beforeEach(async () => {
    writes.length = 0;
    diffEditor.model = undefined;
    useGit.setState({ repos: {} });
    hub = new FakeHub();
    hub.machine('m', [], layoutOf(workspaceOf([viewTab(diffPane().props.view)], { id: 'w' })));
    hub.install().subscribe('m');
    await settle();
    vi.stubGlobal('fetch', async (input: string) => {
      const url = new URL(input, 'http://x');
      if (url.pathname.endsWith('/blob')) {
        const source = url.searchParams.get('source');
        const text = source === 'worktree' ? 'a\nB\n' : 'a\nb\n';
        return new Response(JSON.stringify({ exists: true, text, size: text.length, mtime: 5000 }));
      }
      return new Response('{}');
    });
    seedMachines([readyMachine('m')]);
  });
  afterEach(() => {
    workingCopies.reset();
    hub.model.forget('m');
    vi.unstubAllGlobals();
  });

  it('retains a dirty diff when its shared pane disappears', async () => {
    await mount(diffPane());
    const { modified } = diffEditor.model!;
    await act(async () => modified.setValue('a\nB\nmine\n'));
    await act(async () => {
      hub.model.mutate('m', () => FakeHub.editorLayout());
      await settle();
    });
    await unmount();
    expect(workingCopies.detachedForPane('m', 'view:d1')?.model).toBe(modified);
    expect(modified.disposed).toBe(false);
    expect(anyUnsaved()).toBe(true);
    const key = hub.model.presentationKey('m', 'view:d1');
    expect(key).toMatch(/^held:/);
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('offline');
    });
    await mount(diffPane(key));
    try {
      expect(host.querySelector('.git-diff-host')?.hasAttribute('hidden')).toBe(false);
      expect(diffEditor.model?.original.getValue()).toBe('a\nb\n');
      expect(diffEditor.model?.modified).toBe(modified);
      await act(async () => modified.setValue('still editing'));
      expect(unsavedPanes('m', [key])[0].content?.()).toBe('still editing');
    } finally {
      await unmount();
    }
  });

  it("keeps a diff's unsaved working tree while its pane is away", async () => {
    await mount(diffPane());
    const { original, modified } = diffEditor.model!;
    expect(modified.getValue()).toBe('a\nB\n');
    await act(async () => modified.setValue('a\nB\nmine\n'));
    await unmount();
    expect(modified.disposed).toBe(false);
    expect(unsavedPanes('m', ['view:d1']).map((u) => u.name)).toEqual(['f.txt']);
    await mount(diffPane());
    expect(diffEditor.model).toEqual({ original, modified });
    expect(modified.getValue()).toBe('a\nB\nmine\n');
    expect(host.querySelector('.git-dirty')).not.toBeNull();
    await unmount();
    // Saved without the component, from the version it was edited from.
    expect(await unsavedPanes('m', ['view:d1'])[0].save()).toBe(true);
    expect(writes.at(-1)).toEqual({ path: '/r/f.txt', body: 'a\nB\nmine\n', mtime: 5000 });
    expect(unsavedPanes('m', ['view:d1'])).toEqual([]);
    expect(modified.disposed).toBe(true);
  });
});
