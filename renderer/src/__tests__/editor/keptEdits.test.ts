// @vitest-environment jsdom
//
// Unsaved text outlives its pane's component: a pane
// unmounts while it stays in the layout when another tab, workspace or
// machine is shown or another pane is zoomed. Its text, dirty state and the
// version it was edited from come back with the pane; closing still asks,
// and Save saves it without the component; it goes once the layout no
// longer has the pane.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../../lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));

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

const editor = {
  model: undefined as FakeModel | undefined,
  setModel(m: FakeModel) {
    this.model = m;
  },
  getModel() {
    return this.model;
  },
  getValue() {
    return this.model!.getValue();
  },
  onKeyDown: () => ({ dispose() {} }),
  updateOptions() {},
  focus() {},
  dispose() {},
  onDidChangeCursorSelection() {
    return { dispose() {} };
  },
  onDidChangeModelContent() {
    return { dispose() {} };
  },
  createDecorationsCollection() {
    return { clear() {} };
  },
};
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
vi.mock('../../editor/monaco', () => ({
  setLanguage: vi.fn(),
  createEditor: vi.fn(async () => ({ monaco, editor })),
  createDiffEditor: vi.fn(async () => ({ monaco, editor: diffEditor })),
  addDiffGutterActions: vi.fn(async () => {}),
}));

import { useStore } from '../../state/store';
import type { MachineState } from '../../lib/machine';
import { anyUnsaved, unsavedPanes } from '../../state/panes';
import { fileCopyUri, workingCopies, WorkingCopyRegistry } from '../../editor/workingCopy';
import { confirmUnsaved, dropEdit } from '../../workbench/unsaved';
import { useDialog } from '@workspace/ui/dialogState';
import { EditorPane } from '../../../../plugins/files/ui/EditorPane';
import { fileExplorerApi } from '../../../../plugins/files/ui/ops';
import { FileExplorerService } from '../../plugin-host/platform';
import { withService } from '../fixtures';
import { DiffPane } from '../../../../plugins/git/ui/DiffPane';
import { useGit } from '../../../../plugins/git/ui/state';
import { FakeHub, settle } from '../fakeTerms';

withService(FileExplorerService, fileExplorerApi);

/** The file on the machine, and what was written. */
let file: { text: string; size: number; mtime: number };
const writes: Array<{ q: URLSearchParams; body: string }> = [];

it('only the latest mount of a pane can detach a shared document after a move', async () => {
  const registry = new WorkingCopyRegistry();
  const spec = { m: 'm', uri: fileCopyUri('m', '/old'), path: '/old', name: 'old' };
  const pane = 'view:one';
  const cleanup = vi.fn();
  const save = vi.fn(async () => true);
  try {
    const old = registry.acquire(spec, pane, async () => false);
    registry.moveFilePrefix('m', '/old', '/new');
    const live = registry.acquire({ ...spec, path: '/new', uri: fileCopyUri('m', '/new') }, pane, save);
    expect(old.copy).toBe(live.copy);
    live.copy.updateContent({ dirty: true, hydrated: true });
    old.release({ keepIfDirty: false, detachedCleanup: cleanup });
    old.release({ detachedCleanup: cleanup });
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(live.copy.holderCount).toBe(1);
    expect(unsavedPanes('m', [pane])).toHaveLength(1);
    expect(await live.copy.save()).toBe(true);
    expect(save).toHaveBeenCalledOnce();
    live.release({ keepIfDirty: false });
    expect(live.copy.disposed).toBe(true);
    expect(unsavedPanes('m', [pane])).toEqual([]);
  } finally {
    registry.reset();
  }
});

describe('kept edits', () => {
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
  const editorPane = () =>
    createElement(EditorPane, {
      m: 'm',
      pane: 'view:v1',
      view: { id: 'v1', plugin: 'files', kind: 'editor', path: '/home/u/notes.txt', preview: false },
      focused: true,
    });

  let hub: FakeHub;
  beforeEach(async () => {
    file = { text: 'hello', size: 5, mtime: 7000 };
    writes.length = 0;
    editor.model = undefined;
    diffEditor.model = undefined;
    useGit.setState({ repos: {} });
    hub = new FakeHub();
    hub.machine('m', [], FakeHub.editorLayout('v1', 'd1'));
    hub.install().subscribe('m');
    await settle();
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      if (url.pathname === '/api/m/m/file') {
        const headers = { ETag: `W/"${file.size.toString(16)}-${file.mtime.toString(16)}"`, 'Content-Length': String(file.size) };
        return new Response(init?.method === 'HEAD' ? null : file.text, { status: 200, headers });
      }
      if (url.pathname === '/api/m/m/p/files/write') {
        const body = new TextDecoder().decode(init!.body as Uint8Array);
        writes.push({ q: url.searchParams, body });
        file = { text: body, size: body.length, mtime: file.mtime + 1000 };
        return new Response(
          JSON.stringify({ entry: { path: url.searchParams.get('path'), exists: true, size: file.size, mtime: file.mtime } }),
        );
      }
      if (url.pathname.endsWith('/blob')) {
        const source = url.searchParams.get('source');
        const text = source === 'worktree' ? 'a\nB\n' : 'a\nb\n';
        return new Response(JSON.stringify({ exists: true, text, size: text.length, mtime: 5000 }));
      }
      return new Response('{}');
    });
    const s = useStore.getState();
    s.setMachines([{ id: 'm', label: 'm', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
  });
  afterEach(() => {
    dropEdit('m', 'view:v1');
    dropEdit('m', 'view:d1');
    hub.model.forget('m');
    vi.unstubAllGlobals();
  });

  it("keeps an editor's unsaved text while its pane is away, and closing still asks", async () => {
    await mount(editorPane());
    const model = editor.model!;
    await act(async () => model.setValue('hello world'));
    expect(host.querySelector('.files-dirty')).not.toBeNull();
    // Another pane zoomed, another tab shown: the component goes.
    await unmount();
    expect(model.disposed).toBe(false);
    expect(unsavedPanes('m', ['view:v1']).map((u) => u.name)).toEqual(['notes.txt']);
    expect(anyUnsaved()).toBe(true);
    // Closing its tab asks; Cancel keeps it.
    const closing = confirmUnsaved('m', ['view:v1']);
    await vi.waitFor(() => expect(useDialog.getState().current).toBeDefined());
    const req = useDialog.getState().current!;
    if (req.kind !== 'confirm') throw new Error(req.kind);
    expect(req.message).toContain('notes.txt');
    useDialog.setState({ current: undefined });
    req.resolve(false, undefined, false);
    expect(await closing).toBe(false);
    // Back: the text, its unsaved mark and the version it was edited from.
    file = { text: 'changed on disk', size: 15, mtime: 9000 };
    await mount(editorPane());
    expect(editor.model).toBe(model);
    expect(model.getValue()).toBe('hello world');
    expect(host.querySelector('.files-dirty')).not.toBeNull();
    expect(workingCopies.detachedForPane('m', 'view:v1')).toBeUndefined();
    expect(unsavedPanes('m', ['view:v1']).length).toBe(1);
    await unmount();
    // Saved without its component (Save in the question before closing),
    // with the version it was loaded in.
    file = { text: 'hello', size: 5, mtime: 7000 };
    expect(await unsavedPanes('m', ['view:v1'])[0].save()).toBe(true);
    expect(writes.at(-1)).toMatchObject({ body: 'hello world' });
    expect(writes.at(-1)!.q.get('mtime')).toBe('7000');
    expect(anyUnsaved()).toBe(false);
    expect(model.disposed).toBe(true);
  });

  it('frees a clean editor at once, and a kept edit once the layout no longer has its pane', async () => {
    await mount(editorPane());
    const clean = editor.model!;
    expect(workingCopies.mountedTextDirty('m', 'view:v1')).toBe(false);
    await unmount();
    expect(clean.disposed).toBe(true);
    expect(anyUnsaved()).toBe(false);

    await mount(editorPane());
    const model = editor.model!;
    await act(async () => model.setValue('edited'));
    expect(workingCopies.mountedTextDirty('m', 'view:v1')).toBe(true);
    await unmount();
    expect(workingCopies.mountedTextDirty('m', 'view:v1')).toBeUndefined();
    const closed = () => FakeHub.editorLayout('d1');
    hub.refuse.add('doc.set');
    hub.model.mutate('m', closed);
    await settle();
    expect(workingCopies.detachedForPane('m', 'view:v1')).toBeDefined();
    hub.push({ t: 'backend', m: 'm', state: 'error', code: 'machine_offline' });
    expect(model.disposed).toBe(false);
    hub.refuse.clear();
    hub.handle({ t: 'sub', m: 'm' });
    await settle();
    hub.model.mutate('m', closed);
    expect(model.disposed).toBe(false);
    await settle();
    expect(workingCopies.detachedForPane('m', 'view:v1')).toBeUndefined();
    expect(model.disposed).toBe(true);
    expect(anyUnsaved()).toBe(false);
  });

  // Closing a pane with unsaved text asks first; the layout loses the
  // pane, then its component unmounts: nothing is kept for it.
  it('keeps nothing for a pane closed with unsaved text', async () => {
    await mount(editorPane());
    const model = editor.model!;
    await act(async () => model.setValue('edited'));
    expect(anyUnsaved()).toBe(true);
    await act(async () => {
      hub.model.mutate('m', () => FakeHub.editorLayout('d1'));
      await settle();
    });
    await unmount();
    expect(workingCopies.detachedForPane('m', 'view:v1')).toBeUndefined();
    expect(model.disposed).toBe(true);
    expect(anyUnsaved()).toBe(false);
  });

  it('keeps the edit of a pane in another tab, and a closed diff’s none', async () => {
    // The pane's tab is not the one shown: still in the layout.
    hub.model.mutate('m', () => FakeHub.editorLayout('d1', 'v1'));
    await settle();
    await mount(editorPane());
    await act(async () => editor.model!.setValue('edited'));
    await unmount();
    expect(workingCopies.detachedForPane('m', 'view:v1')).toBeDefined();
    expect(anyUnsaved()).toBe(true);
    dropEdit('m', 'view:v1');
    // A diff closed with unsaved text: neither kept nor marked dirty.
    hub.model.mutate('m', () => FakeHub.editorLayout('d1'));
    await settle();
    await mount(
      createElement(DiffPane, {
        m: 'm',
        pane: 'view:d1',
        view: { id: 'd1', plugin: 'git', kind: 'diff', repo: '/r', path: 'f.txt', mode: 'worktree' },
        focused: true,
      }),
    );
    const { modified } = diffEditor.model!;
    await act(async () => modified.setValue('a\nB\nmine\n'));
    await act(async () => {
      hub.model.mutate('m', () => FakeHub.editorLayout());
      await settle();
    });
    await unmount();
    expect(workingCopies.detachedForPane('m', 'view:d1')).toBeUndefined();
    expect(modified.disposed).toBe(true);
    expect(anyUnsaved()).toBe(false);
  });

  it("keeps a diff's unsaved working tree while its pane is away", async () => {
    const diff = () =>
      createElement(DiffPane, {
        m: 'm',
        pane: 'view:d1',
        view: { id: 'd1', plugin: 'git', kind: 'diff', repo: '/r', path: 'f.txt', mode: 'worktree' },
        focused: true,
      });
    await mount(diff());
    const { original, modified } = diffEditor.model!;
    expect(modified.getValue()).toBe('a\nB\n');
    await act(async () => modified.setValue('a\nB\nmine\n'));
    await unmount();
    expect(modified.disposed).toBe(false);
    expect(unsavedPanes('m', ['view:d1']).map((u) => u.name)).toEqual(['f.txt']);
    await mount(diff());
    expect(diffEditor.model).toEqual({ original, modified });
    expect(modified.getValue()).toBe('a\nB\nmine\n');
    expect(host.querySelector('.git-dirty')).not.toBeNull();
    await unmount();
    // Saved without the component, from the version it was edited from.
    expect(await unsavedPanes('m', ['view:d1'])[0].save()).toBe(true);
    expect(writes.at(-1)).toMatchObject({ body: 'a\nB\nmine\n' });
    expect(writes.at(-1)!.q.get('mtime')).toBe('5000');
    expect(unsavedPanes('m', ['view:d1'])).toEqual([]);
    expect(modified.disposed).toBe(true);
  });
});
