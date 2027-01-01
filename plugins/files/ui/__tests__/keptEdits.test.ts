// @vitest-environment jsdom
//
// Unsaved EditorPane text outlives its pane's component while the pane stays
// in the layout (another tab, workspace, machine, or zoomed pane), prompts on
// close, saves without the component, and stays editable if the shared pane disappears.

import { saveCopy } from '../writeReceipt';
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
  createEditor: vi.fn(async () => ({ monaco, editor })),
}));

import { anyUnsaved, unsavedPanes } from '../../../../renderer/src/state/panes';
import { useStore } from '../../../../renderer/src/state/store';
import { t } from '@host/i18n';
import { workingCopies } from '../../../../renderer/src/editor/workingCopy';
import { confirmUnsaved } from '../../../../renderer/src/workbench/unsaved';
import { useDialog } from '@workspace/ui/dialogState';
import { FileExplorerService } from '../../../../renderer/src/plugin-host/platform';
import { withPlugins, withService } from '@test/plugins';
import { filesPlugin } from '../index';
import { layoutOf, workspaceOf, viewTab } from '@test/layout';
withPlugins([filesPlugin]);
import { FakeHub, readyMachine, seedMachines, settle } from '@test/hub';
import { EditorPane } from '../EditorPane';
import { fileExplorerApi } from '../ops';

withService(FileExplorerService, fileExplorerApi);

let file: { text: string; size: number; mtime: number };
const writes: Array<{ q: URLSearchParams; body: string }> = [];

describe('EditorPane kept edits', () => {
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
  const editorPane = (shown?: boolean) =>
    createElement(EditorPane, {
      m: 'm',
      pane: 'view:v1',
      view: { id: 'v1', plugin: 'files', kind: 'editor', path: '/home/u/notes.txt', preview: false },
      focused: true,
      ...(shown !== undefined ? { shown } : {}),
    });

  let hub: FakeHub;
  beforeEach(() => workingCopies.registerSave('file', (copy, force) => saveCopy(copy, copy.path, force)));
  beforeEach(async () => {
    file = { text: 'hello', size: 5, mtime: 7000 };
    writes.length = 0;
    editor.model = undefined;
    hub = new FakeHub();
    hub.machine(
      'm',
      [],
      layoutOf(
        workspaceOf([viewTab(editorPane().props.view), viewTab({ id: 'd1', plugin: 'files', kind: 'editor', path: '/other' })], {
          id: 'w',
        }),
      ),
    );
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
      return new Response('{}');
    });
    seedMachines([readyMachine('m')]);
  });
  afterEach(() => {
    workingCopies.reset();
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

  it('frees a clean editor but preserves a draft across refusal and reconnect', async () => {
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
    expect(workingCopies.detachedForPane('m', 'view:v1')?.model).toBe(model);
    expect(model.disposed).toBe(false);
    expect(anyUnsaved()).toBe(true);
    expect(hub.model.presentationKey('m', 'view:v1')).toMatch(/^held:/);
  });

  it('retains a dirty editor when its shared pane disappears', async () => {
    await mount(editorPane());
    const model = editor.model!;
    await act(async () => model.setValue('edited'));
    expect(anyUnsaved()).toBe(true);
    await act(async () => {
      hub.model.mutate('m', () => FakeHub.editorLayout('d1'));
      await settle();
    });
    await unmount();
    expect(workingCopies.detachedForPane('m', 'view:v1')?.model).toBe(model);
    expect(model.disposed).toBe(false);
    expect(anyUnsaved()).toBe(true);
    expect(hub.model.presentationKey('m', 'view:v1')).toMatch(/^held:/);
  });

  it('keeps the edit of a pane in another tab', async () => {
    hub.model.mutate('m', () => FakeHub.editorLayout('d1', 'v1'));
    await settle();
    await mount(editorPane());
    await act(async () => editor.model!.setValue('edited'));
    await unmount();
    expect(workingCopies.detachedForPane('m', 'view:v1')).toBeDefined();
    expect(anyUnsaved()).toBe(true);
    workingCopies.reset();
  });

  it('surfaces save errors and conflicts globally when EditorPane unmounts or is hidden while saving', async () => {
    let finishWrite: ((r: Response) => void) | undefined;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      if (url.pathname === '/api/m/m/file') {
        const headers = { ETag: `W/"${file.size.toString(16)}-${file.mtime.toString(16)}"`, 'Content-Length': String(file.size) };
        return new Response(init?.method === 'HEAD' ? null : file.text, { status: 200, headers });
      }
      if (url.pathname === '/api/m/m/p/files/write') {
        return new Promise<Response>((resolve) => (finishWrite = resolve));
      }
      return new Response('{}');
    });

    // 1. Unmount while saveCopy is in flight, then reject with denied -> global error toast fires.
    useStore.setState({ toasts: [] });
    await mount(editorPane());
    await act(async () => editor.model!.setValue('unsaved-1'));
    const saveBtn = () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('files.save')}"]`)!;
    finishWrite = undefined;
    await act(async () => saveBtn().click());
    await vi.waitFor(() => expect(finishWrite).toBeDefined());
    await unmount();
    await act(async () => finishWrite!(new Response(JSON.stringify({ error: 'denied' }), { status: 403 })));
    await flush();
    expect(useStore.getState().toasts.at(-1)).toMatchObject({
      kind: 'error',
      msg: t('files.saveFailed', { error: t('files.error.denied') }),
    });

    // 2. Unmount while saveCopy is in flight, then reject with 409 conflict -> global conflict toast fires.
    useStore.setState({ toasts: [] });
    await mount(editorPane());
    finishWrite = undefined;
    await act(async () => saveBtn().click());
    await vi.waitFor(() => expect(finishWrite).toBeDefined());
    await unmount();
    await act(async () =>
      finishWrite!(new Response(JSON.stringify({ error: 'conflict', current: { exists: true, size: 9, mtime: 8888 } }), { status: 409 })),
    );
    await flush();
    expect(useStore.getState().toasts.at(-1)).toMatchObject({
      kind: 'error',
      msg: t('files.conflict.changed', { name: 'notes.txt' }),
    });

    // 3. Hidden kept EditorPane (shown={false}) hitting 409 conflict also surfaces a global conflict toast.
    useStore.setState({ toasts: [] });
    await mount(editorPane(true));
    finishWrite = undefined;
    await act(async () => saveBtn().click());
    await vi.waitFor(() => expect(finishWrite).toBeDefined());
    await act(async () => root.render(editorPane(false)));
    await act(async () =>
      finishWrite!(new Response(JSON.stringify({ error: 'conflict', current: { exists: true, size: 10, mtime: 9999 } }), { status: 409 })),
    );
    await flush();
    expect(useStore.getState().toasts.at(-1)).toMatchObject({
      kind: 'error',
      msg: t('files.conflict.changed', { name: 'notes.txt' }),
    });
    await unmount();
  });
});
