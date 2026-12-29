// @vitest-environment jsdom
//
// Pure draft-merge, layout-retarget, conflict, and close-race state-machine
// edge cases migrated out of plugins/files/tests/windows.spec.ts so multi-window
// Electron E2E focuses on real OS windowing/CDP/IME/multi-device flows while
// state-machine invariants run deterministically in Vitest.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { saveCopy } from '../writeReceipt';

vi.mock('../../../../renderer/src/lib/conn', () => ({
  conn: { setTheme: () => {}, send: () => {}, connected: true },
}));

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
    return {
      dispose: () => (this.listeners = this.listeners.filter((x) => x !== l)),
    };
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

import { allUnsaved, anyUnsaved } from '../../../../renderer/src/state/panes';
import { workingCopies } from '../../../../renderer/src/editor/workingCopy';
import { FileExplorerService } from '../../../../renderer/src/plugin-host/platform';
import { withPlugins, withService } from '@test/plugins';
import { filesPlugin } from '../index';
import { layoutOf, workspaceOf, viewTab } from '@test/layout';
import { FakeHub, readyMachine, seedMachines, settle } from '@test/hub';
import { EditorPane } from '../EditorPane';
import { fileExplorerApi } from '../ops';
import { followMove } from '../followMove';

withPlugins([filesPlugin]);
withService(FileExplorerService, fileExplorerApi);

describe('editor draft merge, retarget and close-race state machine', () => {
  let host: HTMLDivElement;
  let root: Root;
  let hub: FakeHub;
  const files = new Map<string, { text: string; size: number; mtime: number }>();
  const writes: Array<{ path: string; body: string; q: URLSearchParams }> = [];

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

  beforeEach(() => workingCopies.registerSave('file', (copy, force) => saveCopy(copy, copy.path, force)));
  beforeEach(async () => {
    files.clear();
    writes.length = 0;
    editor.model = undefined;
    files.set('/work/original.txt', { text: 'original', size: 8, mtime: 1000 });
    files.set('/work/next.txt', { text: 'replacement', size: 11, mtime: 2000 });
    files.set('/work/before.txt', { text: 'start', size: 5, mtime: 3000 });
    hub = new FakeHub();
    hub.machine(
      'm',
      [],
      layoutOf(
        workspaceOf(
          [
            viewTab({
              id: 'v1',
              plugin: 'files',
              kind: 'editor',
              path: '/work/original.txt',
              preview: false,
            }),
            viewTab({
              id: 'v2',
              plugin: 'files',
              kind: 'editor',
              path: '/work/before.txt',
              preview: false,
            }),
          ],
          { id: 'w' },
        ),
      ),
    );
    hub.install().subscribe('m');
    await settle();
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      if (url.pathname === '/api/m/m/file') {
        const p = url.searchParams.get('path') ?? '';
        const f = files.get(p);
        if (!f)
          return new Response(JSON.stringify({ error: 'not_found' }), {
            status: 404,
          });
        const headers = {
          ETag: `W/"${f.size.toString(16)}-${f.mtime.toString(16)}"`,
          'Content-Length': String(f.size),
        };
        return new Response(init?.method === 'HEAD' ? null : f.text, {
          status: 200,
          headers,
        });
      }
      if (url.pathname === '/api/m/m/p/files/write') {
        const p = url.searchParams.get('path') ?? '';
        const body = new TextDecoder().decode(init!.body as Uint8Array);
        writes.push({ path: p, body, q: url.searchParams });
        const next = {
          text: body,
          size: body.length,
          mtime: (files.get(p)?.mtime ?? 5000) + 1000,
        };
        files.set(p, next);
        return new Response(
          JSON.stringify({
            entry: {
              path: p,
              exists: true,
              size: next.size,
              mtime: next.mtime,
            },
          }),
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

  it('retargeted view id stays held behind local draft until dismissed, leaving replacement intact', async () => {
    const view = {
      id: 'v1',
      plugin: 'files',
      kind: 'editor',
      path: '/work/original.txt',
      preview: false,
    };
    await mount(
      createElement(EditorPane, {
        m: 'm',
        pane: 'view:v1',
        view,
        focused: true,
      }),
    );
    const draftModel = editor.model!;
    await act(async () => draftModel.setValue('originaldraft'));
    expect(anyUnsaved()).toBe(true);

    // Remote layout reuses view id `v1` for `/work/next.txt`.
    await act(async () => {
      hub.model.mutate('m', () =>
        layoutOf(
          workspaceOf(
            [
              viewTab({
                id: 'v1',
                plugin: 'files',
                kind: 'editor',
                path: '/work/next.txt',
                preview: false,
              }),
            ],
            { id: 'w' },
          ),
        ),
      );
      await settle();
    });
    await unmount();

    // The local draft stays held under a `held:` presentation key and is NOT overwritten.
    expect(hub.model.presentationKey('m', 'view:v1')).toMatch(/^held:/);
    expect(workingCopies.detachedForPane('m', 'view:v1')?.model!.getValue()).toBe('originaldraft');
    expect(draftModel.disposed).toBe(false);
    expect(files.get('/work/original.txt')?.text).toBe('original');
  });

  it('empty remote layout and offline hub leave local draft held, editable, and savable', async () => {
    const view = {
      id: 'v1',
      plugin: 'files',
      kind: 'editor',
      path: '/work/original.txt',
      preview: false,
    };
    await mount(
      createElement(EditorPane, {
        m: 'm',
        pane: 'view:v1',
        view,
        focused: true,
      }),
    );
    const draftModel = editor.model!;
    await act(async () => draftModel.setValue('original-before'));

    // Remote empties all workspaces, then backend disconnects.
    await act(async () => {
      hub.model.mutate('m', () => ({ workspaces: [], selected: 0 }));
      await settle();
    });
    hub.push({ t: 'backend', m: 'm', state: 'error', code: 'machine_offline' });
    await act(async () => draftModel.setValue('original-before-offline'));
    expect(draftModel.disposed).toBe(false);
    expect(hub.model.presentationKey('m', 'view:v1')).toMatch(/^held:/);
    await unmount();

    // Draft remains preserved and can be saved cleanly once backend accepts writes.
    const heldKey = hub.model.presentationKey('m', 'view:v1');
    expect(heldKey).toMatch(/^held:/);
    const heldUnsaved = allUnsaved().filter((u) => u.m === 'm');
    expect(heldUnsaved.map((u) => u.guard.name)).toEqual(['original.txt']);
    expect(await heldUnsaved[0]!.guard.save()).toBe(true);
    expect(files.get('/work/original.txt')?.text).toBe('original-before-offline');
    expect(anyUnsaved()).toBe(false);
  });

  it('rejected layout write after local rename still saves the draft to the renamed path', async () => {
    const view = {
      id: 'v2',
      plugin: 'files',
      kind: 'editor',
      path: '/work/before.txt',
      preview: false,
    };
    await mount(
      createElement(EditorPane, {
        m: 'm',
        pane: 'view:v2',
        view,
        focused: true,
      }),
    );
    const model = editor.model!;
    await act(async () => model.setValue('startdraft'));

    // Refuse layout doc.set so shared layout retains old path, while local followMove retargets the working copy.
    const before = hub.model.presented('m');
    hub.refuse.add('doc.set');
    files.delete('/work/before.txt');
    files.set('/work/after.txt', { text: 'start', size: 5, mtime: 3000 });
    await act(async () => {
      followMove('m', [['/work/before.txt', '/work/after.txt']], before);
      await settle();
    });
    await unmount();

    const unsaved = allUnsaved().filter((u) => u.m === 'm');
    expect(unsaved).toHaveLength(1);
    expect(unsaved[0]!.guard.name).toBe('after.txt');
    expect(await unsaved[0]!.guard.save()).toBe(true);
    expect(writes.at(-1)?.path).toBe('/work/after.txt');
    expect(files.get('/work/after.txt')?.text).toBe('startdraft');
    expect(files.has('/work/before.txt')).toBe(false);
  });

  it('retains a reviewed draft when layout write is rejected or fails with unknown outcome', async () => {
    const view = {
      id: 'v1',
      plugin: 'files',
      kind: 'editor',
      path: '/work/original.txt',
      preview: false,
    };
    await mount(
      createElement(EditorPane, {
        m: 'm',
        pane: 'view:v1',
        view,
        focused: true,
      }),
    );
    const model = editor.model!;
    await act(async () => model.setValue('saveddraft'));
    await unmount();

    hub.refuse.add('doc.set');
    hub.model.mutate('m', () => FakeHub.editorLayout('v2'));
    await settle();
    expect(workingCopies.detachedForPane('m', 'view:v1')?.model!.getValue()).toBe('saveddraft');
    expect(model.disposed).toBe(false);
    expect(anyUnsaved()).toBe(true);

    // Further edits on the held copy save cleanly.
    model.setValue('saveddraftagain');
    const heldUnsaved = allUnsaved().filter((u) => u.m === 'm');
    expect(heldUnsaved.map((u) => u.guard.name)).toEqual(['original.txt']);
    expect(await heldUnsaved[0]!.guard.save()).toBe(true);
    expect(files.get('/work/original.txt')?.text).toBe('saveddraftagain');
  });

  it('moving onto a reviewed or re-edited destination keeps the source draft isolated on the destination path', async () => {
    files.set('/work/source/notes.txt', {
      text: 'source',
      size: 6,
      mtime: 1100,
    });
    files.set('/work/destination/notes.txt', {
      text: 'target',
      size: 6,
      mtime: 1200,
    });
    hub.model.mutate('m', () =>
      layoutOf(
        workspaceOf(
          [
            viewTab({
              id: 'src',
              plugin: 'files',
              kind: 'editor',
              path: '/work/source/notes.txt',
              preview: false,
            }),
            viewTab({
              id: 'dst',
              plugin: 'files',
              kind: 'editor',
              path: '/work/destination/notes.txt',
              preview: false,
            }),
          ],
          { id: 'w' },
        ),
      ),
    );
    await settle();

    const srcView = {
      id: 'src',
      plugin: 'files',
      kind: 'editor',
      path: '/work/source/notes.txt',
      preview: false,
    };
    await mount(
      createElement(EditorPane, {
        m: 'm',
        pane: 'view:src',
        view: srcView,
        focused: true,
      }),
    );
    const srcModel = editor.model!;
    await act(async () => srcModel.setValue('sourcedraft'));
    await unmount();

    // Move source -> destination replaces destination on disk; followMove retargets the source draft to destination.
    const before = hub.model.presented('m');
    files.delete('/work/source/notes.txt');
    files.set('/work/destination/notes.txt', {
      text: 'source',
      size: 6,
      mtime: 1500,
    });
    followMove('m', [['/work/source/notes.txt', '/work/destination/notes.txt']], before);
    const unsaved = allUnsaved().filter((u) => u.m === 'm');
    expect(unsaved.map((u) => u.guard.name)).toEqual(['notes.txt']);
    const saved = await unsaved[0]!.guard.save();
    expect(saved).toBe(true);
    expect(files.get('/work/destination/notes.txt')?.text).toBe('sourcedraft');
    expect(files.has('/work/source/notes.txt')).toBe(false);
  });
});
