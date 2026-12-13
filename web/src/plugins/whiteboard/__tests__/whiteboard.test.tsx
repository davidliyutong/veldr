// @vitest-environment jsdom
//
// Whiteboard web plugin tests: local Excalidraw asset path, layout storing
// boardId only, the landing of a new whiteboard tab and the boards this
// browser opened, debounced autosave with optimistic version tracking, renames
// in the pane's header apart from scene saves, 409 version conflict reload &
// overwrite flows, 16 MiB cap notice, light/dark theme sync, multi-workspace
// binding selector, and view-only gating.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ExcalidrawCanvasHandle, ExcalidrawCanvasProps } from '../ExcalidrawCanvas';

const canvasSpy: {
  lastProps?: ExcalidrawCanvasProps;
  updateScene: ReturnType<typeof vi.fn>;
  addFiles: ReturnType<typeof vi.fn>;
} = {
  updateScene: vi.fn(),
  addFiles: vi.fn(),
};

vi.mock('../ExcalidrawCanvas', () => ({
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

import { actions } from '../../../actions';
import { useSystemDark } from '../../../appearance';
import { storage } from '../../../brand';
import { useDialog } from '../../../dialog';
import { usePrefs } from '../../../prefs';
import { useStore } from '../../../state/store';
import { unsavedPanes } from '../../../state/panes';
import { whiteboardCopyUri, workingCopies } from '../../../editor/workingCopy';
import { terms, useTerms } from '../../../state/terms';
import * as L from '../../../workbench/layout';
import { EXCALIDRAW_ASSET_PATH, ensureExcalidrawAssetPath } from '../excalidrawAssets';
import { fingerprintStoredScene, sceneWatcher, serializeScene } from '../scene';
import { whiteboardPlugin } from '..';
import { readRecent, rememberOpened, WHITEBOARD_RECENT_KEY, WHITEBOARD_RECENT_MAX } from '../recent';
import {
  applyWhiteboardMessage,
  boardTitleOf,
  loadWhiteboards,
  noteBoardDeleted,
  noteBoardOpened,
  noteBoardSummary,
  openExistingWhiteboard,
  openNewWhiteboard,
  useWhiteboards,
} from '../state';
import { WHITEBOARD_OPEN_COMMAND } from '../view';
import { isItem, useMenu } from '../../../contextMenu';
import { t } from '../../../i18n';
import { WhiteboardPane } from '../WhiteboardPane';
import { useWhiteboardUi, WhiteboardHeader } from '../Header';
import type { WhiteboardRecord, WhiteboardSummary } from '../api';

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

/** Types `value` into a React-controlled input. */
function typeInto(input: HTMLInputElement, value: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('whiteboard plugin', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    canvasSpy.lastProps = undefined;
    canvasSpy.updateScene.mockClear();
    canvasSpy.addFiles.mockClear();
    useWhiteboards.setState({
      boards: {},
      order: [],
      loaded: false,
      loading: false,
      listError: undefined,
      deleted: {},
      lastChange: {},
      opened: {},
    });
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
    workingCopies.reset();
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

  it('opens a new whiteboard tab on its landing from the new-tab menu and whiteboard.open, creating no board', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ boards: [] }));
    vi.stubGlobal('fetch', fetchMock);
    const openView = vi.spyOn(actions, 'openView').mockResolvedValue('view:wb1');
    vi.spyOn(actions, 'focusedContext').mockReturnValue({ m: 'local' });

    const [item] = whiteboardPlugin.newTabItems!('local');
    await item.run('local', 'ws-a');
    await whiteboardPlugin.commands![WHITEBOARD_OPEN_COMMAND].run();
    await flushMicrotasks();

    expect(openView.mock.calls).toEqual([
      ['local', { plugin: 'whiteboard', kind: 'board', boardId: '' }, { tab: true }],
      ['local', { plugin: 'whiteboard', kind: 'board', boardId: '' }, { tab: true }],
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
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
    // A scene save carries no title.
    expect(putBodies[0]).toEqual({
      version: 1,
      data: { elements: [{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }], appState: {}, files: {} },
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

  const pane = (boardId: string, o: { focused?: boolean } = {}) =>
    createElement(WhiteboardPane, {
      m: 'local',
      pane: 'view:v1',
      view: { id: 'v1', plugin: 'whiteboard', kind: 'board', boardId },
      focused: o.focused ?? true,
      debounceMs: 300,
    });

  async function settle(): Promise<void> {
    for (let i = 0; i < 10; i++) await flushMicrotasks();
  }

  /** Opens a dropdown of the pane's header (its action's id) and chooses the option titled title. */
  async function choose(action: string, title: string): Promise<void> {
    await act(async () => {
      host.querySelector<HTMLButtonElement>(`[data-action="${action}"] .picker-button`)!.click();
    });
    await settle();
    const item = [...document.querySelectorAll<HTMLElement>('.picker [role=option]')].find((o) => o.textContent?.includes(title));
    expect(item).toBeDefined();
    await act(async () => {
      item!.click();
    });
    await settle();
  }

  const pickBoard = (title: string) => choose('whiteboard.boards', title);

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

    // The workspaces' dropdown of the header binds a second workspace (GPU Box / Training).
    const wsButton = host.querySelector<HTMLButtonElement>('[data-action="whiteboard.workspaces"] .picker-button');
    expect(wsButton?.textContent).toContain('1 workspace');
    await act(async () => {
      wsButton!.click();
    });
    const options = [...document.querySelectorAll<HTMLElement>('.picker [role=option]')];
    expect(options.map((o) => o.querySelector('.picker-label')?.textContent)).toEqual(['Frontend', 'Backend', 'Training']);
    expect(options[0].getAttribute('aria-selected')).toBe('true');
    await act(async () => {
      options[2].click();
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
    // Nothing that changes the board: no New, Save or Delete, the workspaces shown but not changed.
    expect(host.querySelector('[data-action="whiteboard.new"]')).toBeNull();
    expect(host.querySelector('[data-action="whiteboard.delete"]')).toBeNull();
    expect(host.querySelector('[data-action="whiteboard.workspaces"] .picker-button')?.getAttribute('aria-disabled')).toBe('true');
    expect(host.querySelector('[data-save-state]')?.textContent).toContain('Read-only');

    act(() => {
      canvasSpy.lastProps!.onSceneChange([{ id: 'attempted' }], { viewBackgroundColor: '#ffffff' }, {});
    });
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(putCount).toBe(0);
  });

  /** A hub with `boards`: scene saves (PUT …/id) and renames (PUT …/id/title) as the hub answers them. */
  function hubOf(boards: Record<string, WhiteboardRecord>, o: { titleRoute?: boolean } = {}) {
    const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
    let clock = 10_000;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        calls.push({ method, url, ...(body ? { body } : {}) });
        if (url === '/api/p/whiteboard/boards' && method === 'GET') return jsonResponse({ boards: Object.values(boards).map(toSummary) });
        if (url === '/api/p/whiteboard/boards' && method === 'POST') {
          const rec = makeRecord({
            id: 'created',
            title: '',
            workspaces: (body?.workspaces as WorkspaceRef[]) ?? [],
            data: { elements: [], appState: {}, files: {} },
          });
          boards[rec.id] = rec;
          return jsonResponse(rec, 201);
        }
        const m = /^\/api\/p\/whiteboard\/boards\/([^/]+)(\/title)?$/.exec(url);
        const rec = m && boards[decodeURIComponent(m[1])];
        if (!m || !rec) return jsonResponse({ error: 'not_found' }, 404);
        if (method === 'GET') return jsonResponse(rec);
        // A hub of an earlier release has no title route.
        if (m[2] && o.titleRoute === false) return jsonResponse({ error: 'not_found', message: `no route for PUT ${url}` }, 404);
        if (m[2]) {
          rec.title = String(body?.title ?? '').trim();
          rec.updatedAt = ++clock;
          return jsonResponse(toSummary(rec));
        }
        rec.version = Number(body?.version) + 1;
        rec.data = body?.data as WhiteboardRecord['data'];
        rec.updatedAt = ++clock;
        return jsonResponse(toSummary(rec));
      }),
    );
    return calls;
  }

  it('shows the landing on a tab without a board: New first, then the boards of this workspace and the others, the latest opened or changed first, by keyboard', async () => {
    const now = Date.now();
    const boards = {
      old: makeRecord({ id: 'old', title: 'Old Plan', updatedAt: now - 10 * 86_400_000 }),
      fresh: makeRecord({ id: 'fresh', title: 'Fresh Plan', updatedAt: now - 3_600_000 }),
      away: makeRecord({
        id: 'away',
        title: 'Elsewhere',
        workspaces: [{ machine: 'gpu', workspace: 'ml' }],
        updatedAt: now - 2 * 86_400_000,
      }),
    };
    const calls = hubOf(boards);
    // Opened here a minute ago: before the board changed an hour ago.
    noteBoardOpened('old', now - 60_000);
    const mutate = vi.spyOn(terms, 'mutate').mockReturnValue(true);
    const openView = vi.spyOn(actions, 'openView');

    await act(async () => root.render(pane('', { focused: true })));
    await settle();

    const landing = host.querySelector('[data-whiteboard-landing]')!;
    expect(landing).not.toBeNull();
    // No board actions: the landing has its own list and its own New.
    expect(host.querySelector('[data-action^="whiteboard."]')).toBeNull();
    const sections = [...landing.querySelectorAll('.whiteboard-landing-section')].map((e) => e.textContent);
    expect(sections).toEqual(['In this workspace', 'Other boards']);
    const items = () => [...landing.querySelectorAll<HTMLButtonElement>('[data-landing-item]')];
    expect(items().map((b) => b.dataset.boardId ?? b.textContent)).toEqual(['New Whiteboard', 'old', 'fresh', 'away']);
    expect(items()[1].textContent).toMatch(/Opened .*minute/);
    expect(items()[2].textContent).toMatch(/Edited .*hour/);
    expect(items()[3].textContent).toMatch(/Edited/);

    // The focused pane gives New the keyboard; arrows, End and Home move along.
    expect(document.activeElement).toBe(items()[0]);
    const key = (k: string) =>
      act(() => {
        document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
      });
    key('ArrowDown');
    expect(document.activeElement).toBe(items()[1]);
    key('End');
    expect(document.activeElement).toBe(items()[3]);
    key('ArrowUp');
    expect(document.activeElement).toBe(items()[2]);
    key('Home');
    expect(document.activeElement).toBe(items()[0]);

    // Opening one replaces the landing in this pane: no new tab, no board created.
    await act(async () => items()[2].click());
    await settle();
    expect(mutate).toHaveBeenCalledTimes(1);
    const next = mutate.mock.calls[0][1](useTerms.getState().machines.local!.layout!);
    expect(L.leafOf(next.workspaces[0].tabs[0].root, 'view:v1')).toMatchObject({ view: { id: 'v1', boardId: 'fresh' } });
    expect(openView).not.toHaveBeenCalled();
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('offers Remove from Recent on a board this browser opened, which then lists by when it changed', async () => {
    const now = Date.now();
    hubOf({
      old: makeRecord({ id: 'old', title: 'Old Plan', updatedAt: now - 10 * 86_400_000 }),
      fresh: makeRecord({ id: 'fresh', title: 'Fresh Plan', updatedAt: now - 3_600_000 }),
    });
    noteBoardOpened('old', now - 60_000);
    await act(async () => root.render(pane('', { focused: true })));
    await settle();
    const item = (id: string) => host.querySelector<HTMLElement>(`[data-board-id="${id}"]`)!;
    const menuOf = async (id: string) => {
      await act(async () =>
        item(id).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })),
      );
      return (useMenu.getState().menu?.entries ?? []).filter(isItem);
    };
    // A board only changed elsewhere has nothing of this browser's to forget.
    expect((await menuOf('fresh')).map((e) => e.label)).not.toContain(t('whiteboard.landing.forget'));
    const forget = (await menuOf('old')).find((e) => e.label === t('whiteboard.landing.forget'))!;
    await act(async () => forget.run!());
    expect(useWhiteboards.getState().opened.old).toBeUndefined();
    expect(item('old').textContent).toMatch(/Edited/);
    useMenu.setState({ menu: undefined });
  });

  it('makes a new board bound to the workspace from the landing and shows it in place', async () => {
    const calls = hubOf({});
    const mutate = vi.spyOn(terms, 'mutate').mockReturnValue(true);
    await act(async () => root.render(pane('')));
    await settle();
    expect(host.querySelector('.whiteboard-landing-empty')?.textContent).toBe('No whiteboards yet.');

    await act(async () => host.querySelector<HTMLButtonElement>('.whiteboard-landing-new')!.click());
    await settle();
    expect(calls.filter((c) => c.method === 'POST')).toEqual([
      { method: 'POST', url: '/api/p/whiteboard/boards', body: { workspaces: [{ machine: 'local', workspace: 'ws-a' }] } },
    ]);
    const next = mutate.mock.calls[0][1](useTerms.getState().machines.local!.layout!);
    expect(L.leafOf(next.workspaces[0].tabs[0].root, 'view:v1')).toMatchObject({ view: { boardId: 'created' } });
  });

  it('lists every board for a viewer on the landing, without New', async () => {
    hubOf({ 'board-1': makeRecord() });
    useStore.setState({ viewOnly: true });
    await act(async () => root.render(pane('')));
    await settle();
    expect(host.querySelector('.whiteboard-landing-new')).toBeNull();
    expect([...host.querySelectorAll<HTMLButtonElement>('[data-landing-item]')].map((b) => b.dataset.boardId)).toEqual(['board-1']);
  });

  it('remembers the boards shown in panes, the latest first and at most WHITEBOARD_RECENT_MAX, and forgets deleted ones', async () => {
    hubOf({ 'board-1': makeRecord() });
    await act(async () => root.render(pane('board-1')));
    await settle();
    expect(readRecent().map((r) => r.id)).toEqual(['board-1']);
    expect(useWhiteboards.getState().opened['board-1']).toBeGreaterThan(0);
    expect(storage.get(WHITEBOARD_RECENT_KEY)).toContain('board-1');

    for (let i = 0; i < WHITEBOARD_RECENT_MAX + 10; i++) rememberOpened(`b${i}`, 1000 + i);
    const list = readRecent();
    expect(list).toHaveLength(WHITEBOARD_RECENT_MAX);
    expect(list[0]).toEqual({ id: `b${WHITEBOARD_RECENT_MAX + 9}`, at: 1000 + WHITEBOARD_RECENT_MAX + 9 });

    act(() => noteBoardDeleted(list[0].id));
    expect(readRecent().map((r) => r.id)).not.toContain(list[0].id);
    expect(useWhiteboards.getState().opened[list[0].id]).toBeUndefined();

    // Damaged or unavailable storage: an empty list, and nothing thrown.
    storage.set(WHITEBOARD_RECENT_KEY, '{not json');
    expect(readRecent()).toEqual([]);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(() => act(() => noteBoardOpened('board-1'))).not.toThrow();
  });

  /** The pane with its header, as the app draws them. */
  const withHeader = (boardId: string) =>
    createElement(
      Fragment,
      null,
      createElement(WhiteboardHeader, { m: 'local', pane: 'view:v1', view: { id: 'v1', plugin: 'whiteboard', kind: 'board', boardId } }),
      pane(boardId),
    );
  const headerTitle = () => host.querySelector<HTMLElement>('[data-whiteboard-title]');
  const renameField = () => host.querySelector<HTMLInputElement>('input.pane-title-edit');
  const key = (el: HTMLElement, k: string) =>
    act(async () => void el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })));

  it('renames in the header by the title route, leaving the version alone, and saves the scene without the title', async () => {
    vi.useFakeTimers();
    const boards = { 'board-1': makeRecord() };
    const calls = hubOf(boards);
    await act(async () => root.render(withHeader('board-1')));
    await settle();
    expect(headerTitle()?.textContent).toBe('Design Board');

    await act(async () => headerTitle()!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    typeInto(renameField()!, '  Renamed Board ');
    await key(renameField()!, 'Enter');
    await settle();

    expect(calls.filter((c) => c.method === 'PUT')).toEqual([
      { method: 'PUT', url: '/api/p/whiteboard/boards/board-1/title', body: { title: 'Renamed Board' } },
    ]);
    expect(renameField()).toBeNull();
    expect(headerTitle()?.textContent).toBe('Renamed Board');
    expect(boards['board-1'].version).toBe(1);
    expect(host.querySelector('[data-save-state="saved"]')?.textContent).toContain('v1');
    expect(boardTitleOf('board-1')).toBe('Renamed Board');

    // The next scene save is a scene save only.
    act(() => canvasSpy.lastProps!.onSceneChange([{ id: 'e9' }], { viewBackgroundColor: '#ffffff' }, {}));
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    await settle();
    expect(calls.filter((c) => c.method === 'PUT').map((c) => [c.url, Object.keys(c.body ?? {}).sort()])).toEqual([
      ['/api/p/whiteboard/boards/board-1/title', ['title']],
      ['/api/p/whiteboard/boards/board-1', ['data', 'version']],
    ]);
    expect(boards['board-1']).toMatchObject({ title: 'Renamed Board', version: 2 });
  });

  it('renames from F2 by the pane’s rename and its menu, and never for a viewer', async () => {
    hubOf({ 'board-1': makeRecord() });
    await act(async () => root.render(withHeader('board-1')));
    await settle();
    const def = whiteboardPlugin.paneViews!.board;
    const view = { id: 'v1', plugin: 'whiteboard', kind: 'board', boardId: 'board-1' } as const;
    expect(
      def.menu!('local', view)
        .filter(isItem)
        .map((e) => e.label),
    ).toEqual([t('whiteboard.panel.rename')]);
    await act(async () => def.startRename!('local', view));
    expect(renameField()?.value).toBe('Design Board');
    await key(renameField()!, 'Escape');
    expect(renameField()).toBeNull();

    act(() => useStore.setState({ viewOnly: true }));
    expect(def.menu!('local', view)).toEqual([]);
    expect(headerTitle()?.classList.contains('editable')).toBe(false);
    await act(async () => headerTitle()!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(renameField()).toBeNull();
    act(() => useWhiteboardUi.setState({ renaming: undefined }));
  });

  it('takes a rename made elsewhere while it has unsaved edits: no conflict, and its next save keeps that title', async () => {
    vi.useFakeTimers();
    const boards = { 'board-1': makeRecord() };
    const calls = hubOf(boards);
    await act(async () => root.render(withHeader('board-1')));
    await settle();

    act(() => canvasSpy.lastProps!.onSceneChange([{ id: 'mine' }], { viewBackgroundColor: '#ffffff' }, {}));
    // Another client renames the board meanwhile.
    boards['board-1'].title = 'Their Title';
    boards['board-1'].updatedAt = 5000;
    await act(async () => applyWhiteboardMessage({ t: 'changed', kind: 'renamed', boardId: 'board-1', version: 1, updatedAt: 5000 }));
    await settle();
    expect(headerTitle()?.textContent).toBe('Their Title');
    expect(host.querySelector('[data-whiteboard-conflict]')).toBeNull();
    expect(host.querySelector('[data-save-state]')?.getAttribute('data-save-state')).toBe('dirty');

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    await settle();
    expect(calls.filter((c) => c.method === 'PUT')).toEqual([
      {
        method: 'PUT',
        url: '/api/p/whiteboard/boards/board-1',
        body: { version: 1, data: { elements: [{ id: 'mine' }], appState: {}, files: {} } },
      },
    ]);
    expect(boards['board-1']).toMatchObject({ title: 'Their Title', version: 2 });
    expect(headerTitle()?.textContent).toBe('Their Title');
    expect(host.querySelector('[data-save-state="saved"]')?.textContent).toContain('v2');
    expect(host.querySelector('[data-whiteboard-conflict]')).toBeNull();
  });

  it('keeps a title the user is typing over a rename made elsewhere, and saves the typed one', async () => {
    const boards = { 'board-1': makeRecord() };
    const calls = hubOf(boards);
    await act(async () => root.render(withHeader('board-1')));
    await settle();

    await act(async () => headerTitle()!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    typeInto(renameField()!, 'Mine');
    boards['board-1'].title = 'Theirs';
    boards['board-1'].updatedAt = 5000;
    await act(async () => applyWhiteboardMessage({ t: 'changed', kind: 'renamed', boardId: 'board-1', version: 1, updatedAt: 5000 }));
    await settle();
    expect(renameField()?.value).toBe('Mine');
    await key(renameField()!, 'Enter');
    await settle();
    expect(calls.filter((c) => c.method === 'PUT')).toEqual([
      { method: 'PUT', url: '/api/p/whiteboard/boards/board-1/title', body: { title: 'Mine' } },
    ]);
    expect(headerTitle()?.textContent).toBe('Mine');
  });

  it('keeps the field open with the reason when a rename fails, while the scene saves', async () => {
    vi.useFakeTimers();
    const boards = { 'board-1': makeRecord() };
    const calls = hubOf(boards, { titleRoute: false });
    await act(async () => root.render(withHeader('board-1')));
    await settle();

    act(() => canvasSpy.lastProps!.onSceneChange([{ id: 'drawn' }], { viewBackgroundColor: '#ffffff' }, {}));
    await act(async () => headerTitle()!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    typeInto(renameField()!, 'New Name');
    await key(renameField()!, 'Enter');
    await settle();
    expect(renameField()?.value).toBe('New Name');
    expect(host.querySelector('.inline-edit-error')?.textContent).toContain('could not be found');

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    await settle();
    expect(calls.filter((c) => c.method === 'PUT').map((c) => c.url)).toEqual([
      '/api/p/whiteboard/boards/board-1/title',
      '/api/p/whiteboard/boards/board-1',
    ]);
    expect(boards['board-1']).toMatchObject({ title: 'Design Board', version: 2 });
    expect(host.querySelector('[data-save-state]')?.getAttribute('data-save-state')).toBe('saved');
    act(() => useWhiteboardUi.setState({ renaming: undefined }));
  });

  it('reads the list again on a renamed broadcast, which carries no title, also after a read already in flight', async () => {
    const titles = ['Before', 'Renamed'];
    const fetchMock = vi.fn(async () =>
      jsonResponse({ boards: [toSummary(makeRecord({ title: titles.shift() ?? 'Renamed', updatedAt: 3000 }))] }),
    );
    vi.stubGlobal('fetch', fetchMock);
    noteBoardSummary(toSummary(makeRecord({ updatedAt: 1000 })));
    // A read of the list started before the rename, answered with the old title.
    const inFlight = loadWhiteboards();
    applyWhiteboardMessage({ t: 'changed', kind: 'renamed', boardId: 'board-1', version: 1, title: 'Forged', updatedAt: 3000 });
    await inFlight;
    await vi.waitFor(() => expect(boardTitleOf('board-1')).toBe('Renamed'));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // A save's answer from before the rename does not bring the old title back.
    noteBoardSummary(toSummary(makeRecord({ version: 2, updatedAt: 2000 })));
    expect(boardTitleOf('board-1')).toBe('Renamed');
  });

  it('says why the Boards list is empty when it could not be read, and reads it again when opened', async () => {
    const rec = makeRecord();
    let failList = true;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/p/whiteboard/boards' && method === 'GET') {
        if (failList) return jsonResponse({ error: 'failed', message: 'boom' }, 500);
        return jsonResponse({ boards: [toSummary(rec)] });
      }
      if (url === `/api/p/whiteboard/boards/${rec.id}` && method === 'GET') {
        return jsonResponse(rec);
      }
      return jsonResponse({ error: 'not_found' }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(
        createElement(WhiteboardPane, {
          m: 'local',
          pane: 'view:v1',
          view: { id: 'v1', plugin: 'whiteboard', kind: 'board', boardId: rec.id },
          focused: true,
        }),
      );
    });
    await settle();

    // Clear the summary added by get() so the list is empty and could not be read.
    act(() => useWhiteboards.setState({ boards: {}, order: [], loaded: false, loading: false, listError: 'Could not reach the hub.' }));
    const button = () => host.querySelector<HTMLButtonElement>('[data-action="whiteboard.boards"] .picker-button')!;
    const list = () => document.querySelector<HTMLElement>('.picker');
    // It says why it is empty, not that there are none.
    await act(async () => {
      button().click();
    });
    await settle();
    expect(list()?.textContent).not.toContain(t('whiteboard.boardsEmpty'));
    expect(list()?.textContent).toContain(t('whiteboard.error.failed', { error: 'boom' }).slice(0, 10));
    await act(async () => {
      button().click();
    });
    expect(list()).toBeNull();

    // Opened again, it reads the list again.
    failList = false;
    await act(async () => {
      button().click();
    });
    await settle();
    expect([...document.querySelectorAll('.picker [role=option]')].map((o) => o.textContent)).toEqual([
      expect.stringContaining('Design Board'),
    ]);
  });

  it('flushes unsaved whiteboard edits immediately on unmount within 100ms instead of dropping them', async () => {
    vi.useFakeTimers();
    const rec = makeRecord();
    const saves: Array<{ version: number; data: { elements?: unknown[] } }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/p/whiteboard/boards' && method === 'GET') return jsonResponse({ boards: [toSummary(rec)] });
        if (url === `/api/p/whiteboard/boards/${rec.id}` && method === 'GET') return jsonResponse(rec);
        if (url === `/api/p/whiteboard/boards/${rec.id}` && method === 'PUT') {
          const body = JSON.parse(String(init?.body)) as { version: number; data: { elements?: unknown[] } };
          saves.push(body);
          return jsonResponse(toSummary({ ...rec, version: body.version + 1 }));
        }
        return jsonResponse({ error: 'not_found' }, 404);
      }),
    );

    await act(async () => {
      root.render(
        createElement(WhiteboardPane, {
          m: 'local',
          pane: 'view:v1',
          view: { id: 'v1', plugin: 'whiteboard', kind: 'board', boardId: rec.id },
          focused: true,
          debounceMs: 1000,
        }),
      );
    });
    await flushMicrotasks();

    // Edit the canvas, then switch tabs / unmount 50ms later (well inside the 1000ms debounce window).
    act(() => {
      canvasSpy.lastProps!.onSceneChange(
        [
          { id: 'e1', type: 'rectangle' },
          { id: 'e-quick', type: 'ellipse' },
        ],
        { viewBackgroundColor: '#ffffff' },
        {},
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(50);
    });
    expect(saves).toHaveLength(0);

    // Unmount while the pane remains in the layout: WorkingCopy immediately flushes the save in background.
    act(() => root.unmount());
    root = createRoot(host);
    await flushMicrotasks();

    expect(saves).toHaveLength(1);
    expect(saves[0].version).toBe(1);
    expect(saves[0].data.elements).toEqual([
      { id: 'e1', type: 'rectangle' },
      { id: 'e-quick', type: 'ellipse' },
    ]);
    expect(workingCopies.get(whiteboardCopyUri(rec.id))).toBeUndefined();
    expect(unsavedPanes('local', ['view:v1'])).toHaveLength(0);
  });

  it('retains unsaved whiteboard WorkingCopy and restores edits on remount if unmount flush save fails', async () => {
    vi.useFakeTimers();
    const rec = makeRecord();
    let failSave = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/p/whiteboard/boards' && method === 'GET') return jsonResponse({ boards: [toSummary(rec)] });
        if (url === `/api/p/whiteboard/boards/${rec.id}` && method === 'GET') return jsonResponse(rec);
        if (url === `/api/p/whiteboard/boards/${rec.id}` && method === 'PUT') {
          if (failSave) return jsonResponse({ error: 'failed', message: 'offline' }, 500);
          const body = JSON.parse(String(init?.body)) as { version: number };
          return jsonResponse(toSummary({ ...rec, version: body.version + 1 }));
        }
        return jsonResponse({ error: 'not_found' }, 404);
      }),
    );

    await act(async () => {
      root.render(
        createElement(WhiteboardPane, {
          m: 'local',
          pane: 'view:v1',
          view: { id: 'v1', plugin: 'whiteboard', kind: 'board', boardId: rec.id },
          focused: true,
          debounceMs: 1000,
        }),
      );
    });
    await flushMicrotasks();

    act(() => {
      canvasSpy.lastProps!.onSceneChange(
        [
          { id: 'e1', type: 'rectangle' },
          { id: 'e-kept', type: 'diamond' },
        ],
        { viewBackgroundColor: '#ffffff' },
        {},
      );
    });
    act(() => root.unmount());
    root = createRoot(host);
    await flushMicrotasks();

    // Save failed: WorkingCopy stays dirty and keeps the unsaved guard active.
    expect(workingCopies.isDirty(whiteboardCopyUri(rec.id))).toBe(true);
    expect(unsavedPanes('local', ['view:v1'])).toHaveLength(1);

    // Remounting restores the unsaved scene instead of clobbering it with stale server v1.
    failSave = false;
    await act(async () => {
      root.render(
        createElement(WhiteboardPane, {
          m: 'local',
          pane: 'view:v1',
          view: { id: 'v1', plugin: 'whiteboard', kind: 'board', boardId: rec.id },
          focused: true,
          debounceMs: 1000,
        }),
      );
    });
    await flushMicrotasks();

    expect(canvasSpy.lastProps!.initialData.elements).toEqual([
      { id: 'e1', type: 'rectangle' },
      { id: 'e-kept', type: 'diamond' },
    ]);
    expect(host.querySelector('[data-save-state]')?.getAttribute('data-save-state')).toBe('dirty');
  });
});

interface WorkspaceRef {
  machine: string;
  workspace: string;
}
