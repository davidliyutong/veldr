// @vitest-environment jsdom
//
// Whiteboard web plugin tests: local Excalidraw asset path, layout storing
// boardId only, debounced autosave with optimistic version tracking, 409
// version conflict reload & overwrite flows, 16 MiB cap notice, light/dark
// theme sync, multi-workspace binding selector, and view-only gating.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ExcalidrawCanvasHandle, ExcalidrawCanvasProps } from '../plugins/whiteboard/ExcalidrawCanvas';

const canvasSpy: {
  lastProps?: ExcalidrawCanvasProps;
  updateScene: ReturnType<typeof vi.fn>;
  addFiles: ReturnType<typeof vi.fn>;
} = {
  updateScene: vi.fn(),
  addFiles: vi.fn(),
};

vi.mock('../plugins/whiteboard/ExcalidrawCanvas', () => ({
  ExcalidrawCanvas: (props: ExcalidrawCanvasProps) => {
    canvasSpy.lastProps = props;
    props.onApiReady?.({
      updateScene: canvasSpy.updateScene as ExcalidrawCanvasHandle['updateScene'],
      addFiles: canvasSpy.addFiles as ExcalidrawCanvasHandle['addFiles'],
    });
    return createElement('div', {
      className: 'mock-excalidraw',
      'data-theme': props.theme,
      'data-readonly': String(props.readOnly),
      'data-board-key': props.boardKey,
    });
  },
}));

import { actions } from '../actions';
import { useSystemDark } from '../appearance';
import { useDialog } from '../dialog';
import { usePrefs } from '../prefs';
import { useStore } from '../state/store';
import { terms, useTerms } from '../state/terms';
import * as L from '../term/layout';
import { EXCALIDRAW_ASSET_PATH, ensureExcalidrawAssetPath } from '../plugins/whiteboard/excalidrawAssets';
import { fingerprintStoredScene, sceneWatcher, serializeScene } from '../plugins/whiteboard/scene';
import { openExistingWhiteboard, openNewWhiteboard, useWhiteboards } from '../plugins/whiteboard/state';
import { WhiteboardPane } from '../plugins/whiteboard/WhiteboardPane';
import type { WhiteboardRecord, WhiteboardSummary } from '../plugins/whiteboard/api';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeRecord(overrides: Partial<WhiteboardRecord> = {}): WhiteboardRecord {
  return {
    id: 'board-1',
    title: 'Design Board',
    version: 1,
    bytes: 64,
    createdAt: 1000,
    updatedAt: 1000,
    workspaces: [{ machine: 'local', workspace: 'ws-a' }],
    data: { elements: [{ id: 'e1', type: 'rectangle' }], appState: { viewBackgroundColor: '#ffffff' }, files: {} },
    ...overrides,
  };
}

function toSummary(r: WhiteboardRecord): WhiteboardSummary {
  const { data: _data, ...summary } = r;
  return summary;
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('whiteboard plugin', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    canvasSpy.lastProps = undefined;
    canvasSpy.updateScene.mockClear();
    canvasSpy.addFiles.mockClear();
    useWhiteboards.setState({ boards: {}, order: [], loaded: false, deleted: {}, lastChange: {} });
    useStore.setState({
      viewOnly: false,
      machines: {
        local: { id: 'local', label: 'Local', kind: 'local', state: 'connected' } as never,
        gpu: { id: 'gpu', label: 'GPU Box', kind: 'ssh', state: 'connected' } as never,
      },
    });
    const localLayout: L.Layout = {
      version: 2,
      selected: 0,
      workspaces: [
        {
          id: 'ws-a',
          name: 'Frontend',
          cwd: '/repo/a',
          selected: 0,
          tabs: [{ root: { view: { id: 'v1', plugin: 'whiteboard', kind: 'board', boardId: 'board-1' } }, focused: 'view:v1' }],
        },
        {
          id: 'ws-b',
          name: 'Backend',
          cwd: '/repo/b',
          selected: 0,
          tabs: [],
        },
      ],
    };
    const gpuLayout: L.Layout = {
      version: 2,
      selected: 0,
      workspaces: [{ id: 'ml', name: 'Training', cwd: '/ml', selected: 0, tabs: [] }],
    };
    useTerms.setState({
      machines: {
        local: { layout: localLayout } as never,
        gpu: { layout: gpuLayout } as never,
      },
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('configures local bundled EXCALIDRAW_ASSET_PATH with zero CDN URL', () => {
    delete window.EXCALIDRAW_ASSET_PATH;
    const configured = ensureExcalidrawAssetPath();
    expect(configured).toBe(EXCALIDRAW_ASSET_PATH);
    expect(window.EXCALIDRAW_ASSET_PATH).toBe('/assets/excalidraw/');
    expect(String(window.EXCALIDRAW_ASSET_PATH)).not.toMatch(/^https?:\/\//);
  });

  it('stores boardId ONLY in the layout view when opening new or existing whiteboards', async () => {
    const rec = makeRecord({ id: 'abc123', title: 'Secret Title', data: { elements: [{ id: 'big' }], appState: {}, files: {} } });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(rec, 201)),
    );
    const openView = vi.spyOn(actions, 'openView').mockResolvedValue('view:wb1');

    await openNewWhiteboard('local', 'ws-a');
    expect(openView).toHaveBeenCalledTimes(1);
    const [, createdView, createdOpts] = openView.mock.calls[0];
    expect(createdView).toEqual({ plugin: 'whiteboard', kind: 'board', boardId: 'abc123' });
    expect(Object.keys(createdView).sort()).toEqual(['boardId', 'kind', 'plugin']);
    expect(createdOpts).toEqual({ tab: true });

    openView.mockClear();
    await openExistingWhiteboard('local', 'xyz789');
    expect(openView).toHaveBeenCalledTimes(1);
    const [, existingView] = openView.mock.calls[0];
    expect(existingView).toEqual({ plugin: 'whiteboard', kind: 'board', boardId: 'xyz789' });
    expect(Object.keys(existingView).sort()).toEqual(['boardId', 'kind', 'plugin']);
  });

  it('serializes only persistent scene state and strips deleted elements and unreferenced files', () => {
    const s1 = serializeScene(
      [
        { id: 'r1', type: 'rectangle', isDeleted: false },
        { id: 'r2', type: 'rectangle', isDeleted: true },
        { id: 'img1', type: 'image', fileId: 'f1', isDeleted: false },
      ],
      { viewBackgroundColor: '#fff', selectedElementIds: { r1: true }, scrollX: 42 },
      { f1: { id: 'f1', dataURL: 'data:image/png;base64,AA==' }, fUnused: { id: 'fUnused', dataURL: 'data:image/png;base64,BB==' } },
    );
    const s2 = serializeScene(
      [
        { id: 'r1', type: 'rectangle', isDeleted: false },
        { id: 'img1', type: 'image', fileId: 'f1', isDeleted: false },
      ],
      { viewBackgroundColor: '#fff', selectedElementIds: {}, scrollX: 999 },
      { f1: { id: 'f1', dataURL: 'data:image/png;base64,AA==' } },
    );
    expect(s1.fingerprint).toBe(s2.fingerprint);
    expect(s1.data.elements).toHaveLength(2);
    expect(Object.keys(s1.data.files ?? {})).toEqual(['f1']);
    expect(s1.data.appState).toEqual({ viewBackgroundColor: '#fff' });
  });

  it("leaves Excalidraw's defaults out of the scene, so a board stored without appState is the scene the editor reports", () => {
    const defaults = { viewBackgroundColor: '#ffffff', gridSize: 20, gridStep: 5, gridModeEnabled: false, objectsSnapModeEnabled: false };
    const reported = serializeScene([], { ...defaults, theme: 'dark', scrollX: 3 }, {});
    expect(reported.data.appState).toEqual({});
    expect(reported.fingerprint).toBe(fingerprintStoredScene({ elements: [], appState: {}, files: {} }));
    // A board saved before with every key spelled out compares the same.
    expect(fingerprintStoredScene({ elements: [], appState: { ...defaults }, files: {} })).toBe(reported.fingerprint);
    // A changed one is kept.
    expect(serializeScene([], { ...defaults, gridModeEnabled: true }, {}).data.appState).toEqual({ gridModeEnabled: true });
  });

  it('tells a change of what is saved from an update of the editor that changes nothing saved', () => {
    const watch = sceneWatcher();
    const el: Record<string, unknown> = { id: 'r1', version: 1, versionNonce: 11 };
    const elements = [el];
    const files = {};
    expect(watch.changed(elements, { viewBackgroundColor: '#ffffff' }, files)).toBe(true);
    // A pointer move: a new appState object, nothing persistent changed.
    expect(watch.changed(elements, { viewBackgroundColor: '#ffffff', cursorX: 4, selectedElementIds: { r1: true } }, files)).toBe(false);
    // Excalidraw changes an element in place, bumping its version.
    el.x = 10;
    el.version = 2;
    el.versionNonce = 12;
    expect(watch.changed(elements, { viewBackgroundColor: '#ffffff' }, files)).toBe(true);
    expect(watch.changed(elements, { viewBackgroundColor: '#ffffff' }, files)).toBe(false);
    // An element replaced, added, a file added, a persistent setting changed.
    expect(watch.changed([{ ...el }], { viewBackgroundColor: '#ffffff' }, files)).toBe(true);
    const next = [elements[0], { id: 'r2', version: 1, versionNonce: 5 }];
    expect(watch.changed(next, { viewBackgroundColor: '#ffffff' }, files)).toBe(true);
    const withFile = { f1: {} };
    expect(watch.changed(next, { viewBackgroundColor: '#ffffff' }, withFile)).toBe(true);
    expect(watch.changed(next, { viewBackgroundColor: '#000000' }, withFile)).toBe(true);
    expect(watch.changed(next, { viewBackgroundColor: '#000000' }, withFile)).toBe(false);
    // Another scene loaded.
    watch.reset();
    expect(watch.changed(next, { viewBackgroundColor: '#000000' }, withFile)).toBe(true);
  });

  it('debounces autosave and increments optimistic version across saves', async () => {
    vi.useFakeTimers();
    let current = makeRecord();
    const putBodies: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/p/whiteboard/boards' && method === 'GET') {
        return jsonResponse({ boards: [toSummary(current)] });
      }
      if (url === `/api/p/whiteboard/boards/${current.id}` && method === 'GET') {
        return jsonResponse(current);
      }
      if (url === `/api/p/whiteboard/boards/${current.id}` && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { version: number; title?: string; data?: WhiteboardRecord['data'] };
        putBodies.push(body);
        current = {
          ...current,
          version: body.version + 1,
          title: body.title ?? current.title,
          data: body.data ?? current.data,
          updatedAt: current.updatedAt + 100,
        };
        return jsonResponse(toSummary(current));
      }
      return jsonResponse({ error: 'not_found' }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(
        createElement(WhiteboardPane, {
          m: 'local',
          pane: 'view:v1',
          view: { id: 'v1', plugin: 'whiteboard', kind: 'board', boardId: 'board-1' },
          focused: true,
          debounceMs: 300,
        }),
      );
    });
    await flushMicrotasks();

    expect(canvasSpy.lastProps).toBeDefined();
    expect(host.querySelector('[data-save-state="saved"]')?.textContent).toContain('v1');

    // Transient selection/viewport change alone must NOT trigger a save.
    act(() => {
      canvasSpy.lastProps!.onSceneChange(current.data.elements, { viewBackgroundColor: '#ffffff', selectedElementIds: { e1: true } }, {});
    });
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(putBodies).toHaveLength(0);

    // Rapid edits coalesce into a single debounced PUT after 300ms.
    act(() => {
      canvasSpy.lastProps!.onSceneChange([{ id: 'e1' }, { id: 'e2' }], { viewBackgroundColor: '#ffffff' }, {});
    });
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    act(() => {
      canvasSpy.lastProps!.onSceneChange([{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }], { viewBackgroundColor: '#ffffff' }, {});
    });
    expect(putBodies).toHaveLength(0);

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    await flushMicrotasks();

    expect(putBodies).toHaveLength(1);
    expect(putBodies[0]).toMatchObject({
      version: 1,
      title: 'Design Board',
      data: { elements: [{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }] },
    });
    expect(host.querySelector('[data-save-state="saved"]')?.textContent).toContain('v2');

    // Next edit uses updated base version 2.
    act(() => {
      canvasSpy.lastProps!.onSceneChange([{ id: 'e4' }], { viewBackgroundColor: '#ffffff' }, {});
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    await flushMicrotasks();

    expect(putBodies).toHaveLength(2);
    expect(putBodies[1]).toMatchObject({ version: 2 });
    expect(host.querySelector('[data-save-state="saved"]')?.textContent).toContain('v3');
  });

  it('surfaces 409 version_conflict banner and supports both reload-latest and overwrite flows', async () => {
    vi.useFakeTimers();
    let serverRecord = makeRecord({ version: 1 });
    let nextPutConflictVersion: number | null = 4;
    const putVersions: number[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/p/whiteboard/boards' && method === 'GET') {
        return jsonResponse({ boards: [toSummary(serverRecord)] });
      }
      if (url === `/api/p/whiteboard/boards/${serverRecord.id}` && method === 'GET') {
        return jsonResponse(serverRecord);
      }
      if (url === `/api/p/whiteboard/boards/${serverRecord.id}` && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { version: number; title?: string; data?: WhiteboardRecord['data'] };
        putVersions.push(body.version);
        if (nextPutConflictVersion !== null && body.version !== nextPutConflictVersion) {
          return jsonResponse(
            { error: 'version_conflict', message: 'version mismatch', version: nextPutConflictVersion, updatedAt: 9999 },
            409,
          );
        }
        nextPutConflictVersion = null;
        serverRecord = {
          ...serverRecord,
          version: body.version + 1,
          title: body.title ?? serverRecord.title,
          data: body.data ?? serverRecord.data,
        };
        return jsonResponse(toSummary(serverRecord));
      }
      return jsonResponse({ error: 'not_found' }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(
        createElement(WhiteboardPane, {
          m: 'local',
          pane: 'view:v1',
          view: { id: 'v1', plugin: 'whiteboard', kind: 'board', boardId: 'board-1' },
          focused: true,
          debounceMs: 200,
        }),
      );
    });
    await flushMicrotasks();

    // Edit triggers debounced save with v1 -> server replies 409 (server at v4).
    act(() => {
      canvasSpy.lastProps!.onSceneChange([{ id: 'local-edit' }], { viewBackgroundColor: '#ffffff' }, {});
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    await flushMicrotasks();

    const banner = host.querySelector('[data-whiteboard-conflict]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('v4');
    expect(banner?.textContent).toContain('v1');

    // Further edits while in conflict do not spam PUT requests.
    act(() => {
      canvasSpy.lastProps!.onSceneChange([{ id: 'local-edit-2' }], { viewBackgroundColor: '#ffffff' }, {});
    });
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(putVersions).toEqual([1]);

    // Click "Reload latest": fetches fresh server v4 and updates Excalidraw scene.
    serverRecord = makeRecord({
      version: 4,
      title: 'Remote Title',
      data: { elements: [{ id: 'remote-v4' }], appState: { viewBackgroundColor: '#eeeeee' }, files: {} },
    });
    const reloadBtn = banner!.querySelectorAll('button')[0];
    await act(async () => {
      reloadBtn.click();
    });
    await flushMicrotasks();

    expect(host.querySelector('[data-whiteboard-conflict]')).toBeNull();
    // The scene's appState with the defaults it leaves out, so the editor drops local grid or snap changes too.
    expect(canvasSpy.updateScene).toHaveBeenCalledWith({
      elements: [{ id: 'remote-v4' }],
      appState: { viewBackgroundColor: '#eeeeee', gridSize: 20, gridStep: 5, gridModeEnabled: false, objectsSnapModeEnabled: false },
    });
    expect(host.querySelector('[data-save-state="saved"]')?.textContent).toContain('v4');

    // Trigger another conflict (server at v7) and resolve with "Keep mine & overwrite".
    nextPutConflictVersion = 7;
    act(() => {
      canvasSpy.lastProps!.onSceneChange([{ id: 'overwrite-me' }], { viewBackgroundColor: '#eeeeee' }, {});
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    await flushMicrotasks();

    const banner2 = host.querySelector('[data-whiteboard-conflict]');
    expect(banner2).not.toBeNull();
    const overwriteBtn = banner2!.querySelectorAll('button')[1];
    await act(async () => {
      overwriteBtn.click();
    });
    await flushMicrotasks();

    expect(putVersions).toEqual([1, 4, 7]);
    expect(host.querySelector('[data-whiteboard-conflict]')).toBeNull();
    expect(host.querySelector('[data-save-state="saved"]')?.textContent).toContain('v8');
  });

  /** Two boards behind a fake hub; `conflict` makes every save of board-1 answer 409. */
  function twoBoards(opts: { conflict?: boolean } = {}) {
    const boards: Record<string, WhiteboardRecord> = {
      'board-1': makeRecord(),
      'board-2': makeRecord({
        id: 'board-2',
        title: 'Board Two',
        version: 3,
        workspaces: [],
        data: { elements: [{ id: 'b2' }], appState: { viewBackgroundColor: '#000000' }, files: {} },
      }),
    };
    const board2 = structuredClone(boards['board-2']);
    const log: string[] = [];
    const puts: Array<{ id: string; version: number; data?: WhiteboardRecord['data'] }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/p/whiteboard/boards' && method === 'GET') return jsonResponse({ boards: Object.values(boards).map(toSummary) });
        const id = decodeURIComponent(url.slice('/api/p/whiteboard/boards/'.length));
        const rec = boards[id];
        if (!rec) return jsonResponse({ error: 'not_found' }, 404);
        log.push(`${method} ${id}`);
        if (method === 'GET') return jsonResponse(rec);
        const body = JSON.parse(String(init?.body ?? '{}')) as { version: number; title?: string; data?: WhiteboardRecord['data'] };
        puts.push({ id, version: body.version, data: body.data });
        if (opts.conflict && id === 'board-1') {
          return jsonResponse({ error: 'version_conflict', message: 'version mismatch', version: 5, updatedAt: 9999 }, 409);
        }
        boards[id] = { ...rec, version: body.version + 1, title: body.title ?? rec.title, data: body.data ?? rec.data };
        return jsonResponse(toSummary(boards[id]));
      }),
    );
    // The layout change the pane asks for; the test renders the pane again with the board it names.
    const switches: string[] = [];
    vi.spyOn(terms, 'mutate').mockImplementation((_m, change) => {
      const next = JSON.stringify(change(useTerms.getState().machines.local!.layout!));
      const target = /"boardId":"([^"]+)"/.exec(next)?.[1] ?? '';
      log.push(`switch ${target}`);
      switches.push(target);
      return true;
    });
    return { boards, board2, log, puts, switches };
  }

  const pane = (boardId: string) =>
    createElement(WhiteboardPane, {
      m: 'local',
      pane: 'view:v1',
      view: { id: 'v1', plugin: 'whiteboard', kind: 'board', boardId },
      focused: true,
      debounceMs: 300,
    });

  async function settle(): Promise<void> {
    for (let i = 0; i < 10; i++) await flushMicrotasks();
  }

  async function pickBoard(title: string): Promise<void> {
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click();
    });
    await settle();
    const item = [...host.querySelectorAll<HTMLButtonElement>('.whiteboard-popover-item')].find((b) => b.textContent?.includes(title));
    expect(item).toBeDefined();
    await act(async () => {
      item!.click();
    });
    await settle();
  }

  it('saves the pending edit of the board it leaves before switching boards, and loads the next board intact', async () => {
    vi.useFakeTimers();
    const { boards, board2, log, puts, switches } = twoBoards();
    await act(async () => root.render(pane('board-1')));
    await settle();

    // Draw, then pick another board within the autosave's debounce window.
    act(() => {
      canvasSpy.lastProps!.onSceneChange([{ id: 'e1' }, { id: 'drawn' }], { viewBackgroundColor: '#ffffff' }, {});
    });
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    expect(puts).toHaveLength(0);
    await pickBoard('Board Two');

    // The edit is saved to board-1 (its version) before the pane switches.
    expect(log).toEqual(['GET board-1', 'PUT board-1', 'switch board-2']);
    expect(puts).toEqual([
      {
        id: 'board-1',
        version: 1,
        // Excalidraw's default background is left out.
        data: { elements: [{ id: 'e1' }, { id: 'drawn' }], appState: {}, files: {} },
      },
    ]);
    expect(boards['board-1'].version).toBe(2);

    await act(async () => root.render(pane('board-2')));
    await settle();
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    await settle();

    // board-2 loads as stored, and nothing is written to it.
    expect(log).toEqual(['GET board-1', 'PUT board-1', 'switch board-2', 'GET board-2']);
    expect(canvasSpy.lastProps?.initialData).toEqual(board2.data);
    expect(boards['board-2']).toEqual(board2);
    expect(host.querySelector('[data-save-state="saved"]')?.textContent).toContain('v3');
    expect(switches).toEqual(['board-2']);
  });

  it('asks before switching boards when the pending edit cannot be saved: Cancel keeps the board, Don’t Save switches', async () => {
    vi.useFakeTimers();
    const { log, switches } = twoBoards({ conflict: true });
    await act(async () => root.render(pane('board-1')));
    await settle();

    act(() => {
      canvasSpy.lastProps!.onSceneChange([{ id: 'mine' }], { viewBackgroundColor: '#ffffff' }, {});
    });
    await pickBoard('Board Two');

    // The save met a conflict: the switch waits for an answer.
    let req = useDialog.getState().current;
    expect(req?.kind).toBe('confirm');
    expect((req as { message: string }).message).toContain('Design Board');
    expect(switches).toEqual([]);
    await act(async () => {
      useDialog.setState({ current: undefined });
      (req as { resolve: (ok: boolean, checked?: boolean, alt?: boolean) => void }).resolve(false, undefined, false);
    });
    await settle();
    expect(switches).toEqual([]);
    expect(host.querySelector('[data-whiteboard-conflict]')).not.toBeNull();

    await pickBoard('Board Two');
    req = useDialog.getState().current;
    expect(req?.kind).toBe('confirm');
    await act(async () => {
      useDialog.setState({ current: undefined });
      (req as { resolve: (ok: boolean, checked?: boolean, alt?: boolean) => void }).resolve(false, undefined, true);
    });
    await settle();
    expect(switches).toEqual(['board-2']);
    expect(log.filter((l) => l.startsWith('PUT'))).toEqual(['PUT board-1']);
  });

  it('synchronizes light/dark theme and updates multi-workspace bindings without polluting layout', async () => {
    const rec = makeRecord({ workspaces: [{ machine: 'local', workspace: 'ws-a' }] });
    let lastBoundWorkspaces: unknown = null;
    const mutateSpy = vi.spyOn(terms, 'mutate');

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/p/whiteboard/boards' && method === 'GET') return jsonResponse({ boards: [toSummary(rec)] });
        if (url === `/api/p/whiteboard/boards/${rec.id}` && method === 'GET') return jsonResponse(rec);
        if (url === `/api/p/whiteboard/boards/${rec.id}/workspaces` && method === 'PUT') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { workspaces: WorkspaceRef[] };
          lastBoundWorkspaces = body.workspaces;
          return jsonResponse({ id: rec.id, version: rec.version, workspaces: body.workspaces, updatedAt: 2000 });
        }
        return jsonResponse({ error: 'not_found' }, 404);
      }),
    );

    usePrefs.setState((s) => ({ prefs: { ...s.prefs, theme: 'dark' } }));
    useSystemDark.setState({ dark: true });

    await act(async () => {
      root.render(
        createElement(WhiteboardPane, {
          m: 'local',
          pane: 'view:v1',
          view: { id: 'v1', plugin: 'whiteboard', kind: 'board', boardId: 'board-1' },
          focused: true,
        }),
      );
    });
    await flushMicrotasks();

    expect(host.querySelector('.mock-excalidraw')?.getAttribute('data-theme')).toBe('dark');

    // Switch app theme to light -> Excalidraw updates immediately.
    await act(async () => {
      usePrefs.setState((s) => ({ prefs: { ...s.prefs, theme: 'light' } }));
    });
    expect(host.querySelector('.mock-excalidraw')?.getAttribute('data-theme')).toBe('light');

    // Open workspace bindings selector and bind a second workspace (gpu / ml).
    const wsButton = host.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]');
    expect(wsButton).not.toBeNull();
    await act(async () => {
      wsButton!.click();
    });
    const checkboxes = [...host.querySelectorAll<HTMLInputElement>('.whiteboard-popover input[type="checkbox"]')];
    expect(checkboxes.length).toBeGreaterThanOrEqual(3);
    // Toggle GPU Box / Training (third workspace option).
    await act(async () => {
      checkboxes[2].click();
    });
    await flushMicrotasks();

    expect(lastBoundWorkspaces).toEqual([
      { machine: 'local', workspace: 'ws-a' },
      { machine: 'gpu', workspace: 'ml' },
    ]);
    // Binding workspaces must never mutate the layout document.
    expect(mutateSpy).not.toHaveBeenCalled();
  });

  it('respects viewOnly mode by setting readOnly and blocking saves', async () => {
    vi.useFakeTimers();
    const rec = makeRecord();
    let putCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'PUT') putCount++;
        if (url === '/api/p/whiteboard/boards') return jsonResponse({ boards: [toSummary(rec)] });
        if (url === `/api/p/whiteboard/boards/${rec.id}`) return jsonResponse(rec);
        return jsonResponse({ error: 'not_found' }, 404);
      }),
    );

    useStore.setState({ viewOnly: true });
    await act(async () => {
      root.render(
        createElement(WhiteboardPane, {
          m: 'local',
          pane: 'view:v1',
          view: { id: 'v1', plugin: 'whiteboard', kind: 'board', boardId: 'board-1' },
          focused: true,
          debounceMs: 100,
        }),
      );
    });
    await flushMicrotasks();

    expect(host.querySelector('.mock-excalidraw')?.getAttribute('data-readonly')).toBe('true');
    expect(host.querySelector<HTMLInputElement>('.whiteboard-title-input')?.disabled).toBe(true);

    act(() => {
      canvasSpy.lastProps!.onSceneChange([{ id: 'attempted' }], { viewBackgroundColor: '#ffffff' }, {});
    });
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(putCount).toBe(0);
  });
});

interface WorkspaceRef {
  machine: string;
  workspace: string;
}
