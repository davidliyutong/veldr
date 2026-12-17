import { emitReconnect } from '@host/reconnect';
import { dispatchInput } from '@workspace/ui/testing/input';
import { whiteboardManifest } from '../manifest';
import { unloadedPlugin } from '@test/plugins';
import { boardDraft, whiteboardCopyUri } from '../draft';
// @vitest-environment jsdom
//
// Whiteboard web plugin tests: local Excalidraw asset path, layout storing
// boardId only, the landing of a new whiteboard tab and the boards this
// browser opened, debounced autosave with optimistic version tracking, renames
// in the pane's header apart from scene saves, 409 version conflict reload &
// overwrite flows, 16 MiB cap notice, light/dark theme sync, multi-workspace
// binding selector.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ExcalidrawCanvasHandle, ExcalidrawCanvasProps } from '../ExcalidrawCanvas';

const canvasSpy: {
  lastProps?: ExcalidrawCanvasProps;
  byHost: Map<Element, ExcalidrawCanvasProps>;
  updateScene: ReturnType<typeof vi.fn>;
  addFiles: ReturnType<typeof vi.fn>;
} = {
  byHost: new Map(),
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
      ref: (el: HTMLDivElement | null) => {
        const container = el?.closest('.whiteboard-pane')?.parentElement;
        if (container) canvasSpy.byHost.set(container, props);
      },
      className: 'mock-excalidraw',
      'data-theme': props.theme,
      'data-board-key': props.boardKey,
      'data-elements': JSON.stringify(props.initialData.elements ?? []),
    });
  },
}));

import { actions } from '../../../../renderer/src/actions';
import { useSystemAppearance } from '@host/appearance';
import { storage } from '@workspace/client-core/brand';
import { useDialog } from '@workspace/ui/dialogState';
import { usePrefs } from '@host/preferences';
import { useStore } from '../../../../renderer/src/state/store';
import { unsavedPanes } from '../../../../renderer/src/state/panes';
import { workingCopies } from '../../../../renderer/src/editor/workingCopy';
import { terms, useTerms } from '../../../../renderer/src/state/terms';
import * as L from '@host/layout';
import { EXCALIDRAW_ASSET_PATH, ensureExcalidrawAssetPath } from '../excalidrawAssets';
import { fingerprintStoredScene, sceneWatcher, serializeScene } from '../scene';
import { whiteboardPlugin } from '..';
import { readRecent, rememberOpened, WHITEBOARD_RECENT_KEY, WHITEBOARD_RECENT_MAX } from '../recent';
import {
  applyWhiteboardMessage,
  bindBoard,
  boardTitleOf,
  loadWhiteboards,
  noteBoardDeleted,
  noteBoardOpened,
  noteBoardSummary,
  openExistingWhiteboard,
  openNewWhiteboard,
  useWhiteboards,
} from '../state';
import { WHITEBOARD_OPEN_COMMAND, WHITEBOARD_VIEW, whiteboardViewFields } from '../view';
import { isItem, useMenu } from '@workspace/ui/contextMenu';
import { t } from '@host/i18n';
import { WhiteboardPane } from '../paneBody';
import { useWhiteboardUi, WhiteboardHeader } from '../Header';
import { whiteboardApi } from '../api';
import type { WhiteboardRecord, WhiteboardSummary, WorkspaceRef } from '../api';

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
    revision: overrides.version ?? 1,
    bindingsVersion: 1,
    bytes: 64,
    createdAt: 1000,
    updatedAt: 1000,
    workspaces: [{ machine: 'local', workspace: 'ws-a' }],
    data: {
      elements: [{ id: 'e1', type: 'rectangle' }],
      appState: { viewBackgroundColor: '#ffffff' },
      files: {},
    },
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
    dispatchInput(input, value);
  });
}

describe('whiteboard plugin', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    canvasSpy.lastProps = undefined;
    canvasSpy.byHost.clear();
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
      machines: {
        local: {
          id: 'local',
          label: 'Local',
          kind: 'local',
          state: 'connected',
        } as never,
        gpu: {
          id: 'gpu',
          label: 'GPU Box',
          kind: 'ssh',
          state: 'connected',
        } as never,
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
          tabs: [
            {
              root: {
                view: {
                  id: 'v1',
                  plugin: 'whiteboard',
                  kind: 'board',
                  boardId: 'board-1',
                },
              },
              focused: 'view:v1',
            },
          ],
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

  it('restores and follows titles without loading the canvas', async () => {
    const board = toSummary(makeRecord({ title: 'Diagram' }));
    const list = vi.spyOn(whiteboardApi, 'list').mockResolvedValue([board]);
    const pane = unloadedPlugin(whiteboardManifest).paneViews![WHITEBOARD_VIEW]!;
    const view = { id: 'v1', ...whiteboardViewFields(board.id) };
    const changed = vi.fn();
    const off = pane.subscribe!(changed);
    try {
      await vi.waitFor(() => expect(pane.title('local', view)).toBe('Diagram'));
      expect(list).toHaveBeenCalledOnce();
      expect(pane.keepMounted?.(view)).toBe('document');
      changed.mockClear();
      useWhiteboards.setState({
        boards: { [board.id]: { ...board, title: 'Renamed', revision: 2 } },
      });
      expect(changed).toHaveBeenCalledOnce();
      expect(pane.title('local', view)).toBe('Renamed');
      // A reconnect starts a new ordering even before the canvas activates.
      emitReconnect();
      expect(list).toHaveBeenCalledTimes(2);
      await loadWhiteboards();
      expect(pane.title('local', view)).toBe('Diagram');
    } finally {
      off();
    }
  });

  it('configures local bundled EXCALIDRAW_ASSET_PATH with zero CDN URL', () => {
    delete window.EXCALIDRAW_ASSET_PATH;
    const configured = ensureExcalidrawAssetPath();
    expect(configured).toBe(EXCALIDRAW_ASSET_PATH);
    expect(window.EXCALIDRAW_ASSET_PATH).toBe('/assets/excalidraw/');
    expect(String(window.EXCALIDRAW_ASSET_PATH)).not.toMatch(/^https?:\/\//);
  });

  it('stores boardId ONLY in the layout view when opening new or existing whiteboards', async () => {
    const rec = makeRecord({
      id: 'abc123',
      title: 'Secret Title',
      data: { elements: [{ id: 'big' }], appState: {}, files: {} },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(rec, 201)),
    );
    const openView = vi.spyOn(actions, 'openView').mockResolvedValue('view:wb1');

    await openNewWhiteboard('local', 'ws-a');
    expect(openView).toHaveBeenCalledTimes(1);
    const [, createdView, createdOpts] = openView.mock.calls[0];
    expect(createdView).toEqual({
      plugin: 'whiteboard',
      kind: 'board',
      boardId: 'abc123',
    });
    expect(Object.keys(createdView).sort()).toEqual(['boardId', 'kind', 'plugin']);
    expect(createdOpts).toEqual({ tab: true });

    openView.mockClear();
    await openExistingWhiteboard('local', 'xyz789');
    expect(openView).toHaveBeenCalledTimes(1);
    const [, existingView] = openView.mock.calls[0];
    expect(existingView).toEqual({
      plugin: 'whiteboard',
      kind: 'board',
      boardId: 'xyz789',
    });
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
      {
        viewBackgroundColor: '#fff',
        selectedElementIds: { r1: true },
        scrollX: 42,
      },
      {
        f1: { id: 'f1', dataURL: 'data:image/png;base64,AA==' },
        fUnused: { id: 'fUnused', dataURL: 'data:image/png;base64,BB==' },
      },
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
    const defaults = {
      viewBackgroundColor: '#ffffff',
      gridSize: 20,
      gridStep: 5,
      gridModeEnabled: false,
      objectsSnapModeEnabled: false,
    };
    const reported = serializeScene([], { ...defaults, theme: 'dark', scrollX: 3 }, {});
    expect(reported.data.appState).toEqual({});
    expect(reported.fingerprint).toBe(fingerprintStoredScene({ elements: [], appState: {}, files: {} }));
    // A board saved before with every key spelled out compares the same.
    expect(
      fingerprintStoredScene({
        elements: [],
        appState: { ...defaults },
        files: {},
      }),
    ).toBe(reported.fingerprint);
    // A changed one is kept.
    expect(serializeScene([], { ...defaults, gridModeEnabled: true }, {}).data.appState).toEqual({ gridModeEnabled: true });
  });

  it('tells a change of what is saved from an update of the editor that changes nothing saved', () => {
    const watch = sceneWatcher();
    const el: Record<string, unknown> = {
      id: 'r1',
      version: 1,
      versionNonce: 11,
    };
    const elements = [el];
    const files = {};
    expect(watch.changed(elements, { viewBackgroundColor: '#ffffff' }, files)).toBe(true);
    // A pointer move: a new appState object, nothing persistent changed.
    expect(
      watch.changed(
        elements,
        {
          viewBackgroundColor: '#ffffff',
          cursorX: 4,
          selectedElementIds: { r1: true },
        },
        files,
      ),
    ).toBe(false);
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
    const current = makeRecord();
    const putBodies: SceneWrite[] = [];
    hubOf({ [current.id]: current }, { beforeSave: (_, body) => void putBodies.push(body) });
    await mountBoard(current.id, 300);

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
      data: {
        elements: [{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }],
        appState: {},
        files: {},
      },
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

  it.each(['lost', 'truncated', 'other edit'] as const)(
    'reconciles a %s save reply by reading without repeating the write',
    async (outcome) => {
      vi.useFakeTimers();
      let current = makeRecord();
      let disconnected = outcome === 'lost';
      let writes = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input).endsWith('/boards')) return jsonResponse({ boards: [toSummary(current)] });
          if (init?.method === 'PUT') {
            writes++;
            const body = JSON.parse(String(init.body));
            current = {
              ...current,
              version: 2,
              revision: 2,
              data: outcome === 'other edit' ? { elements: [{ id: 'other' }], appState: {}, files: {} } : body.data,
            };
            if (outcome === 'truncated') return new Response('{', { status: 200 });
            throw new TypeError('lost response');
          }
          if (writes && disconnected) throw new TypeError('disconnected');
          return jsonResponse(current);
        }),
      );
      await mountBoard(current.id, 500);
      const draw = (id: string) =>
        act(() => {
          canvasSpy.lastProps!.onSceneChange([{ id, type: 'rectangle' }], {}, {});
        });
      draw('submitted');
      await act(async () => vi.advanceTimersByTimeAsync(600));
      const copy = workingCopies.get(whiteboardCopyUri(current.id))!;
      if (outcome === 'lost') {
        expect(host.querySelector('[data-whiteboard-unconfirmed]')).not.toBeNull();
        draw('later');
        await act(async () => vi.advanceTimersByTimeAsync(1000));
        disconnected = false;
        await act(async () => host.querySelector<HTMLButtonElement>('[data-whiteboard-unconfirmed] button')!.click());
        await flushMicrotasks();
        expect(boardDraft(copy)?.version).toBe(2);
        expect(JSON.parse(boardDraft(copy)!.fingerprint)).toMatchObject({
          elements: [{ id: 'later' }],
        });
        expect(copy.dirty).toBe(true);
        expect(host.querySelector('[data-whiteboard-conflict]')).toBeNull();
      } else if (outcome === 'truncated') {
        expect(copy.dirty).toBe(false);
        expect(host.querySelector('[data-save-state="saved"]')?.textContent).toContain('v2');
      } else {
        expect(boardDraft(copy)?.conflict?.serverVersion).toBe(2);
        expect(copy.dirty).toBe(true);
      }
      expect(writes).toBe(1);
    },
  );

  it('keeps strokes drawn after an automatic scene refresh started', async () => {
    vi.useFakeTimers();
    const rec = makeRecord();
    const remote = makeRecord({ version: 2, updatedAt: 2000 });
    let finish!: (board: WhiteboardRecord) => void;
    const pending = new Promise<WhiteboardRecord>((r) => {
      finish = r;
    });
    const read = vi.spyOn(whiteboardApi, 'get').mockResolvedValueOnce(rec).mockReturnValue(pending);
    vi.spyOn(whiteboardApi, 'list')
      .mockResolvedValueOnce([toSummary(rec)])
      .mockResolvedValue([toSummary(remote)]);
    const save = vi.spyOn(whiteboardApi, 'save');
    await act(async () => root.render(pane(rec.id, { debounceMs: 500 })));
    await act(async () =>
      applyWhiteboardMessage({
        t: 'changed',
        kind: 'updated',
        boardId: rec.id,
        version: 2,
      }),
    );
    expect(read.mock.calls.length).toBeGreaterThan(1);
    act(() => canvasSpy.lastProps!.onSceneChange([{ id: 'local-stroke' }], {}, {}));
    await act(async () => {
      finish(remote);
      await pending;
    });
    const copy = workingCopies.get(whiteboardCopyUri(rec.id));
    expect(copy?.dirty).toBe(true);
    expect(JSON.parse(boardDraft(copy)!.fingerprint)).toMatchObject({
      elements: [{ id: 'local-stroke' }],
    });
    expect(boardDraft(copy)?.conflict?.serverVersion).toBe(2);
    expect(canvasSpy.updateScene).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(save).not.toHaveBeenCalled();
  });

  it('surfaces 409 version_conflict banner and supports both reload-latest and overwrite flows', async () => {
    vi.useFakeTimers();
    const server = makeRecord();
    const putVersions: number[] = [];
    hubOf({ [server.id]: server }, { beforeSave: (_, body) => void putVersions.push(body.version) });
    await mountBoard(server.id, 200);
    Object.assign(server, {
      version: 4,
      revision: 4,
      title: 'Remote Title',
      data: {
        elements: [{ id: 'remote-v4' }],
        appState: { viewBackgroundColor: '#eeeeee' },
        files: {},
      },
    });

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
    const reloadBtn = banner!.querySelectorAll('button')[0];
    await act(async () => {
      reloadBtn.click();
    });
    await flushMicrotasks();

    expect(host.querySelector('[data-whiteboard-conflict]')).toBeNull();
    // The scene's appState with the defaults it leaves out, so the editor drops local grid or snap changes too.
    expect(canvasSpy.updateScene).toHaveBeenCalledWith({
      elements: [{ id: 'remote-v4' }],
      appState: {
        viewBackgroundColor: '#eeeeee',
        gridSize: 20,
        gridStep: 5,
        gridModeEnabled: false,
        objectsSnapModeEnabled: false,
      },
    });
    expect(host.querySelector('[data-save-state="saved"]')?.textContent).toContain('v4');

    // Trigger another conflict (server at v7) and resolve with "Keep mine & overwrite".
    server.version = server.revision = 7;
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

  it('keeps the conflict phase on a failed reload GET without sending PUT, and applies remote on retry', async () => {
    vi.useFakeTimers();
    const server = makeRecord();
    const putVersions: number[] = [];
    hubOf({ [server.id]: server }, { beforeSave: (_, body) => void putVersions.push(body.version) });
    await mountBoard(server.id, 200);
    Object.assign(server, {
      version: 4,
      revision: 4,
      data: {
        elements: [{ id: 'remote-v4' }],
        appState: { viewBackgroundColor: '#eeeeee' },
        files: {},
      },
    });

    act(() => {
      canvasSpy.lastProps!.onSceneChange([{ id: 'local-edit' }], { viewBackgroundColor: '#ffffff' }, {});
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    await flushMicrotasks();

    expect(host.querySelector('[data-whiteboard-conflict]')).not.toBeNull();
    expect(putVersions).toEqual([1]);

    const toast = vi.spyOn(useStore.getState(), 'toast').mockReturnValue(1);
    const getSpy = vi.spyOn(whiteboardApi, 'get').mockRejectedValueOnce(new TypeError('offline'));

    const reloadBtn = () => host.querySelector<HTMLButtonElement>('[data-whiteboard-conflict] button')!;
    await act(async () => {
      reloadBtn().click();
    });
    await settle();

    // Read failure must not overwrite conflict with save error or send a PUT.
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-whiteboard-conflict]')).not.toBeNull();
    expect(host.querySelector('[data-whiteboard-error]')).toBeNull();
    expect(host.querySelector('[data-save-state]')?.getAttribute('data-save-state')).toBe('conflict');
    expect(toast).toHaveBeenCalledWith(expect.any(String), undefined, undefined, 'error');
    expect(putVersions).toEqual([1]);

    // Reloading again succeeds and applies the remote version.
    getSpy.mockRestore();
    await act(async () => {
      reloadBtn().click();
    });
    await settle();

    expect(host.querySelector('[data-whiteboard-conflict]')).toBeNull();
    expect(canvasSpy.updateScene).toHaveBeenCalledWith(expect.objectContaining({ elements: [{ id: 'remote-v4' }] }));
    expect(host.querySelector('[data-save-state="saved"]')?.textContent).toContain('v4');
    expect(putVersions).toEqual([1]);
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
        data: {
          elements: [{ id: 'b2' }],
          appState: { viewBackgroundColor: '#000000' },
          files: {},
        },
      }),
    };
    const board2 = structuredClone(boards['board-2']);
    const log: string[] = [];
    const puts: Array<SceneWrite & { id: string }> = [];
    hubOf(boards, {
      log,
      beforeSave(rec, body) {
        puts.push({ id: rec.id, ...body });
        if (opts.conflict && rec.id === 'board-1') rec.version = rec.revision = 5;
      },
    });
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

  const pane = (boardId: string, options: { debounceMs?: number } = { debounceMs: 300 }) =>
    createElement(WhiteboardPane, {
      m: 'local',
      pane: 'view:v1',
      view: { id: 'v1', plugin: 'whiteboard', kind: 'board', boardId },
      focused: true,
      ...options,
    });

  async function mountBoard(boardId: string, debounceMs?: number) {
    await act(async () => root.render(pane(boardId, { debounceMs })));
    await flushMicrotasks();
  }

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
        data: {
          elements: [{ id: 'e1' }, { id: 'drawn' }],
          appState: {},
          files: {},
        },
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

  it('keeps the later edit when a discard confirmation outlives the scene it described', async () => {
    vi.useFakeTimers();
    const { switches } = twoBoards({ conflict: true });
    await act(async () => root.render(pane('board-1')));
    await settle();
    const edit = (id: string) => act(() => canvasSpy.lastProps!.onSceneChange([{ id }], { viewBackgroundColor: '#ffffff' }, {}));
    edit('mine');
    await pickBoard('Board Two');
    const req = useDialog.getState().current;
    if (req?.kind !== 'confirm') throw new Error('expected confirmation');
    edit('later');
    await act(async () => {
      useDialog.setState({ current: undefined });
      req.resolve(false, undefined, true);
    });
    await settle();
    expect(switches).toEqual([]);
    expect(JSON.parse(boardDraft(workingCopies.get(whiteboardCopyUri('board-1')))!.fingerprint)).toMatchObject({
      elements: [{ id: 'later' }],
    });
  });

  it('settles an in-flight save when unmounted during a board switch without hanging or mutating layout', async () => {
    vi.useFakeTimers();
    const { boards, switches } = twoBoards();
    let resolveSave!: (summary: WhiteboardSummary) => void;
    const pendingSave = new Promise<WhiteboardSummary>((resolve) => {
      resolveSave = resolve;
    });
    const save = vi.spyOn(whiteboardApi, 'save').mockReturnValueOnce(pendingSave);

    await act(async () => root.render(pane('board-1')));
    await settle();

    act(() => {
      canvasSpy.lastProps!.onSceneChange([{ id: 'e1' }, { id: 'pending-stroke' }], { viewBackgroundColor: '#ffffff' }, {});
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-save-state]')?.getAttribute('data-save-state')).toBe('saving');

    // Start switching to Board Two while PUT is pending, then unmount before PUT resolves.
    await pickBoard('Board Two');
    act(() => root.unmount());
    root = createRoot(host);

    await act(async () => {
      resolveSave(toSummary({ ...boards['board-1'], version: 2, revision: 2 }));
      await pendingSave;
    });
    await settle();

    expect(switches).toEqual([]);
  });

  it('keeps draft and reload working when a confirmed discard switch is cancelled or board creation fails', async () => {
    vi.useFakeTimers();
    const { boards, switches } = twoBoards({ conflict: true });
    boards['board-1'].data = { elements: [{ id: 'remote-v5' }], appState: { viewBackgroundColor: '#ffffff' }, files: {} };
    const uri = whiteboardCopyUri('board-1');
    await act(async () => root.render(pane('board-1')));
    await settle();

    const edit = (id: string) => act(() => canvasSpy.lastProps!.onSceneChange([{ id }], { viewBackgroundColor: '#ffffff' }, {}));
    const triggerCreateHere = async () => {
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-action="whiteboard.new"]')!.click();
      });
      const createItem = (useMenu.getState().menu?.entries ?? []).filter(isItem).find((e) => e.label === t('whiteboard.newBoard'));
      expect(createItem).toBeDefined();
      await act(async () => {
        useMenu.setState({ menu: undefined });
        createItem!.run!();
      });
      await settle();
    };
    const confirmDontSave = async () => {
      const req = useDialog.getState().current;
      if (req?.kind !== 'confirm') throw new Error('expected confirmation');
      await act(async () => {
        useDialog.setState({ current: undefined });
        req.resolve(false, undefined, true);
      });
      await flushMicrotasks();
    };

    // Enter conflict on board-1.
    edit('mine');
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    await settle();
    expect(host.querySelector('[data-whiteboard-conflict]')).not.toBeNull();

    // 1. Creation fails after Don't Save -> switch does not happen and draft stays intact.
    vi.spyOn(useStore.getState(), 'toast').mockReturnValue(1);
    const createSpy = vi.spyOn(whiteboardApi, 'create').mockRejectedValueOnce(new TypeError('create failed'));
    await triggerCreateHere();
    await confirmDontSave();
    await settle();
    expect(switches).toEqual([]);
    expect(workingCopies.get(uri)?.dirty).toBe(true);
    expect(JSON.parse(boardDraft(workingCopies.get(uri))!.fingerprint)).toMatchObject({ elements: [{ id: 'mine' }] });

    // 2. Draw another stroke while creation is pending -> switch cancelled, conflict Reload still works.
    let resolveCreate1!: (rec: WhiteboardRecord) => void;
    const pendingCreate1 = new Promise<WhiteboardRecord>((resolve) => {
      resolveCreate1 = resolve;
    });
    createSpy.mockReturnValueOnce(pendingCreate1);
    await triggerCreateHere();
    await confirmDontSave();
    edit('after-confirm');
    await act(async () => {
      resolveCreate1(makeRecord({ id: 'created-1', title: '' }));
      await pendingCreate1;
    });
    await settle();
    expect(switches).toEqual([]);
    expect(JSON.parse(boardDraft(workingCopies.get(uri))!.fingerprint)).toMatchObject({ elements: [{ id: 'after-confirm' }] });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-whiteboard-conflict] button')!.click();
    });
    await settle();
    expect(host.querySelector('[data-whiteboard-conflict]')).toBeNull();
    expect(canvasSpy.updateScene).toHaveBeenCalledWith(expect.objectContaining({ elements: [{ id: 'remote-v5' }] }));
    expect(host.querySelector('[data-save-state="saved"]')?.textContent).toContain('v5');

    // 3. Repeat conflict -> Don't Save -> draw while creation pending -> unmount preserves the new stroke.
    edit('second-conflict');
    await act(async () =>
      applyWhiteboardMessage({
        t: 'changed',
        kind: 'updated',
        boardId: 'board-1',
        version: 6,
        updatedAt: 6000,
      }),
    );
    await settle();
    expect(host.querySelector('[data-whiteboard-conflict]')).not.toBeNull();

    let resolveCreate2!: (rec: WhiteboardRecord) => void;
    const pendingCreate2 = new Promise<WhiteboardRecord>((resolve) => {
      resolveCreate2 = resolve;
    });
    createSpy.mockReturnValueOnce(pendingCreate2);
    await triggerCreateHere();
    await confirmDontSave();
    edit('kept-on-unmount');
    await act(async () => {
      resolveCreate2(makeRecord({ id: 'created-2', title: '' }));
      await pendingCreate2;
    });
    await settle();
    expect(switches).toEqual([]);

    act(() => root.unmount());
    root = createRoot(host);
    const retained = workingCopies.get(uri);
    expect(retained).toBeDefined();
    expect(retained?.dirty).toBe(true);
    expect(JSON.parse(boardDraft(retained)!.fingerprint)).toMatchObject({ elements: [{ id: 'kept-on-unmount' }] });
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
      (
        req as {
          resolve: (ok: boolean, checked?: boolean, alt?: boolean) => void;
        }
      ).resolve(false, undefined, false);
    });
    await settle();
    expect(switches).toEqual([]);
    expect(host.querySelector('[data-whiteboard-conflict]')).not.toBeNull();

    await pickBoard('Board Two');
    req = useDialog.getState().current;
    expect(req?.kind).toBe('confirm');
    await act(async () => {
      useDialog.setState({ current: undefined });
      (
        req as {
          resolve: (ok: boolean, checked?: boolean, alt?: boolean) => void;
        }
      ).resolve(false, undefined, true);
    });
    await settle();
    expect(switches).toEqual(['board-2']);
    expect(log.filter((l) => l.startsWith('PUT'))).toEqual(['PUT board-1']);
    await act(async () => root.render(pane('board-2')));
    await settle();
    expect(workingCopies.get(whiteboardCopyUri('board-1'))).toBeUndefined();
  });

  it('keeps the newest committed summary across a delayed binding receipt and a clock rollback', async () => {
    const board = toSummary(makeRecord({ revision: 4, bindingsVersion: 1 }));
    noteBoardSummary(board);
    let finish!: (v: WhiteboardSummary) => void;
    const reply = new Promise<WhiteboardSummary>((resolve) => {
      finish = resolve;
    });
    const put = vi.spyOn(whiteboardApi, 'setWorkspaces').mockReturnValueOnce(reply);
    const links = [{ machine: 'local', workspace: 'ws-b' }];
    const first = bindBoard(board, links, null);
    await bindBoard(board, [], null);
    expect(put).toHaveBeenCalledTimes(1);
    const newer = {
      ...board,
      title: 'remote',
      revision: 6,
      bindingsVersion: 3,
      workspaces: [],
      updatedAt: board.updatedAt - 1,
    };
    noteBoardSummary(newer);
    finish({ ...board, revision: 5, bindingsVersion: 2, workspaces: links });
    await first;
    vi.spyOn(whiteboardApi, 'list').mockResolvedValueOnce([board]);
    await loadWhiteboards({ fresh: true });
    expect(useWhiteboards.getState().boards[board.id]).toEqual(newer);
    expect(useWhiteboards.getState().bindingWrites).toEqual({});

    // A competing change before the next selection must be reread, never retried.
    const remote = makeRecord({
      ...newer,
      revision: 7,
      bindingsVersion: 4,
      workspaces: links,
    });
    const calls = hubOf({ [board.id]: remote });
    const toast = vi.spyOn(useStore.getState(), 'toast').mockReturnValue(1);
    await bindBoard(newer, board.workspaces, null);
    expect(toast.mock.calls[0]?.[0]).toBe(t('whiteboard.error.bindings_conflict'));
    expect(calls.map((c) => c.method)).toEqual(['PUT', 'GET']);
    expect(useWhiteboards.getState().boards[board.id]).toEqual(toSummary(remote));

    // A partial acknowledgement cannot establish the next binding version.
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        id: board.id,
        version: 1,
        workspaces: [],
        updatedAt: 2000,
      }),
    );
    await bindBoard(useWhiteboards.getState().boards[board.id], [], null);
    expect(calls.map((c) => c.method)).toEqual(['PUT', 'GET', 'GET']);
    expect(useWhiteboards.getState().boards[board.id]).toEqual(toSummary(remote));
  });

  it('synchronizes light/dark theme and updates multi-workspace bindings without polluting layout', async () => {
    const rec = makeRecord({ revision: 5, bindingsVersion: 3 });
    const calls = hubOf({ [rec.id]: rec });
    const mutateSpy = vi.spyOn(terms, 'mutate');

    usePrefs.setState((s) => ({ prefs: { ...s.prefs, theme: 'dark' } }));
    useSystemAppearance.setState({ dark: true });

    await mountBoard(rec.id);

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

    const workspaces = [
      { machine: 'local', workspace: 'ws-a' },
      { machine: 'gpu', workspace: 'ml' },
    ];
    expect(calls.filter((c) => c.method === 'PUT')).toEqual([
      {
        method: 'PUT',
        url: `/api/p/whiteboard/boards/${rec.id}/workspaces`,
        body: { workspaces, expectedBindingsVersion: 3 },
      },
    ]);
    expect(useWhiteboards.getState().boards[rec.id]).toMatchObject({
      version: 1,
      revision: 6,
      bindingsVersion: 4,
      workspaces,
    });
    // Binding workspaces must never mutate the layout document.
    expect(mutateSpy).not.toHaveBeenCalled();
  });

  type SceneWrite = Pick<WhiteboardRecord, 'version' | 'data'>;

  /** A hub with `boards`: scene saves check their base version, renames leave it alone. */
  function hubOf(
    boards: Record<string, WhiteboardRecord>,
    o: {
      titleRoute?: boolean;
      log?: string[];
      beforeSave?(rec: WhiteboardRecord, body: SceneWrite): Response | void;
    } = {},
  ) {
    const calls: Array<{
      method: string;
      url: string;
      body?: Record<string, unknown>;
    }> = [];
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
        const m = /^\/api\/p\/whiteboard\/boards\/([^/]+)(\/title|\/workspaces)?$/.exec(url);
        const rec = m && boards[decodeURIComponent(m[1])];
        if (!m || !rec) return jsonResponse({ error: 'not_found' }, 404);
        o.log?.push(`${method} ${rec.id}`);
        if (method === 'GET') return jsonResponse(rec);
        if (method !== 'PUT') return jsonResponse({ error: 'not_found' }, 404);
        if (m[2] === '/workspaces') {
          if (body?.expectedBindingsVersion !== rec.bindingsVersion) return jsonResponse({ error: 'bindings_conflict' }, 409);
          rec.bindingsVersion++;
          rec.workspaces = body.workspaces as WorkspaceRef[];
        } else if (m[2] === '/title') {
          if (o.titleRoute === false) return jsonResponse({ error: 'not_found', message: `no route for PUT ${url}` }, 404);
          rec.title = String(body?.title ?? '').trim();
        } else {
          const write = body as SceneWrite;
          const error = o.beforeSave?.(rec, write);
          if (error) return error;
          if (write.version !== rec.version)
            return jsonResponse(
              {
                error: 'version_conflict',
                message: 'version mismatch',
                version: rec.version,
                updatedAt: rec.updatedAt,
              },
              409,
            );
          rec.version++;
          rec.data = write.data;
        }
        rec.revision++;
        rec.updatedAt = ++clock;
        return jsonResponse(toSummary(rec));
      }),
    );
    return calls;
  }

  it('shows the landing on a tab without a board: New first, then the boards of this workspace and the others, the latest opened or changed first, by keyboard', async () => {
    const now = Date.now();
    const boards = {
      old: makeRecord({
        id: 'old',
        title: 'Old Plan',
        updatedAt: now - 10 * 86_400_000,
      }),
      fresh: makeRecord({
        id: 'fresh',
        title: 'Fresh Plan',
        updatedAt: now - 3_600_000,
      }),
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

    await act(async () => root.render(pane('')));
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
        document.activeElement!.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: k,
            bubbles: true,
            cancelable: true,
          }),
        );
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
    const apply = mutate.mock.calls[0][1];
    const occupied = useTerms.getState().machines.local!.layout!;
    expect(apply(occupied)).toBe(occupied);
    const next = apply(L.setViewFields(occupied, 'view:v1', { boardId: '' }));
    expect(L.leafOf(next.workspaces[0].tabs[0].root, 'view:v1')).toMatchObject({
      view: { id: 'v1', boardId: 'fresh' },
    });
    expect(openView).not.toHaveBeenCalled();
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('offers Remove from Recent on a board this browser opened, which then lists by when it changed', async () => {
    const now = Date.now();
    hubOf({
      old: makeRecord({
        id: 'old',
        title: 'Old Plan',
        updatedAt: now - 10 * 86_400_000,
      }),
      fresh: makeRecord({
        id: 'fresh',
        title: 'Fresh Plan',
        updatedAt: now - 3_600_000,
      }),
    });
    noteBoardOpened('old', now - 60_000);
    await act(async () => root.render(pane('')));
    await settle();
    const item = (id: string) => host.querySelector<HTMLElement>(`[data-board-id="${id}"]`)!;
    const menuOf = async (id: string) => {
      await act(async () =>
        item(id).dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            clientX: 1,
            clientY: 1,
          }),
        ),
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
      {
        method: 'POST',
        url: '/api/p/whiteboard/boards',
        body: { workspaces: [{ machine: 'local', workspace: 'ws-a' }] },
      },
    ]);
    const apply = mutate.mock.calls[0][1];
    const occupied = useTerms.getState().machines.local!.layout!;
    expect(apply(occupied)).toBe(occupied);
    const next = apply(L.setViewFields(occupied, 'view:v1', { boardId: '' }));
    expect(L.leafOf(next.workspaces[0].tabs[0].root, 'view:v1')).toMatchObject({
      view: { boardId: 'created' },
    });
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
    expect(list[0]).toEqual({
      id: `b${WHITEBOARD_RECENT_MAX + 9}`,
      at: 1000 + WHITEBOARD_RECENT_MAX + 9,
    });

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
      createElement(WhiteboardHeader, {
        m: 'local',
        pane: 'view:v1',
        view: { id: 'v1', plugin: 'whiteboard', kind: 'board', boardId },
      }),
      pane(boardId),
    );
  const headerTitle = () => host.querySelector<HTMLElement>('[data-whiteboard-title]');
  const renameField = () => host.querySelector<HTMLInputElement>('input.pane-title-edit');
  const key = (el: HTMLElement, k: string) =>
    act(
      async () =>
        void el.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: k,
            bubbles: true,
            cancelable: true,
          }),
        ),
    );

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
      {
        method: 'PUT',
        url: '/api/p/whiteboard/boards/board-1/title',
        body: { title: 'Renamed Board' },
      },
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
    expect(boards['board-1']).toMatchObject({
      title: 'Renamed Board',
      version: 2,
    });
  });

  it('renames from F2 by the pane’s rename and its menu', async () => {
    hubOf({ 'board-1': makeRecord() });
    await act(async () => root.render(withHeader('board-1')));
    await settle();
    const def = whiteboardPlugin.paneViews!.board;
    const view = {
      id: 'v1',
      plugin: 'whiteboard',
      kind: 'board',
      boardId: 'board-1',
    } as const;
    expect(
      def.menu!('local', view)
        .filter(isItem)
        .map((e) => e.label),
    ).toEqual([t('whiteboard.panel.rename')]);
    await act(async () => def.startRename!('local', view));
    expect(renameField()?.value).toBe('Design Board');
    await key(renameField()!, 'Escape');
    expect(renameField()).toBeNull();
  });

  async function renameElsewhere(board: WhiteboardRecord, title: string) {
    board.title = title;
    board.revision++;
    board.updatedAt = 5000;
    await act(async () =>
      applyWhiteboardMessage({
        t: 'changed',
        kind: 'renamed',
        boardId: board.id,
        version: board.version,
        updatedAt: board.updatedAt,
      }),
    );
    await settle();
  }

  it('takes a rename made elsewhere while it has unsaved edits: no conflict, and its next save keeps that title', async () => {
    vi.useFakeTimers();
    const boards = { 'board-1': makeRecord() };
    const calls = hubOf(boards);
    await act(async () => root.render(withHeader('board-1')));
    await settle();

    act(() => canvasSpy.lastProps!.onSceneChange([{ id: 'mine' }], { viewBackgroundColor: '#ffffff' }, {}));
    // Another client renames the board meanwhile.
    await renameElsewhere(boards['board-1'], 'Their Title');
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
        body: {
          version: 1,
          data: { elements: [{ id: 'mine' }], appState: {}, files: {} },
        },
      },
    ]);
    expect(boards['board-1']).toMatchObject({
      title: 'Their Title',
      version: 2,
    });
    expect(headerTitle()?.textContent).toBe('Their Title');
    expect(host.querySelector('[data-save-state="saved"]')?.textContent).toContain('v2');
    expect(host.querySelector('[data-whiteboard-conflict]')).toBeNull();
  });

  it('does not replay a stale title after a remote rename', async () => {
    const boards = { 'board-1': makeRecord() };
    const calls = hubOf(boards);
    await act(async () => root.render(withHeader('board-1')));
    await settle();
    await act(async () => headerTitle()!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    const field = renameField()!;
    await renameElsewhere(boards['board-1'], 'Theirs');
    await key(field, 'Enter');
    await settle();
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
    expect(headerTitle()?.textContent).toBe('Theirs');
  });

  it('keeps a title the user is typing over a rename made elsewhere, and saves the typed one', async () => {
    const boards = { 'board-1': makeRecord() };
    const calls = hubOf(boards);
    await act(async () => root.render(withHeader('board-1')));
    await settle();

    await act(async () => headerTitle()!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    typeInto(renameField()!, 'Mine');
    await renameElsewhere(boards['board-1'], 'Theirs');
    expect(renameField()?.value).toBe('Mine');
    await key(renameField()!, 'Enter');
    await settle();
    expect(calls.filter((c) => c.method === 'PUT')).toEqual([
      {
        method: 'PUT',
        url: '/api/p/whiteboard/boards/board-1/title',
        body: { title: 'Mine' },
      },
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
    expect(boards['board-1']).toMatchObject({
      title: 'Design Board',
      version: 2,
    });
    expect(host.querySelector('[data-save-state]')?.getAttribute('data-save-state')).toBe('saved');
    act(() => useWhiteboardUi.setState({ renaming: undefined }));
  });

  it('keeps a local rename that overtakes a list read', async () => {
    const board = toSummary(makeRecord({ title: 'old' }));
    let finish!: (boards: WhiteboardSummary[]) => void;
    vi.spyOn(whiteboardApi, 'list').mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const pending = loadWhiteboards();
    noteBoardSummary({ ...board, title: 'new', revision: board.revision + 1 });
    expect(boardTitleOf(board.id)).toBe('new');
    finish([board]);
    await pending;
    expect(boardTitleOf(board.id)).toBe('new');
  });

  it('reads the list again on a renamed broadcast, which carries no title, also after a read already in flight', async () => {
    const before = toSummary(makeRecord({ title: 'Before', version: 2, updatedAt: 2000 }));
    const renamed = {
      ...before,
      title: 'Renamed',
      revision: 3,
      updatedAt: 3000,
    };
    const list = vi.spyOn(whiteboardApi, 'list').mockResolvedValueOnce([before]).mockResolvedValue([renamed]);
    noteBoardSummary(toSummary(makeRecord()));
    // A read of the list started before the rename, answered with the old title.
    const inFlight = loadWhiteboards();
    applyWhiteboardMessage({
      t: 'changed',
      kind: 'renamed',
      boardId: 'board-1',
      version: 2,
      title: 'Forged',
      updatedAt: 3000,
    });
    await inFlight;
    expect(boardTitleOf('board-1')).toBe('Renamed');
    expect(list).toHaveBeenCalledTimes(2);
    // A save's answer from before the rename does not bring the old title back.
    noteBoardSummary(before);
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

    await act(async () => root.render(pane(rec.id, {})));
    await settle();

    // Clear the summary added by get() so the list is empty and could not be read.
    act(() =>
      useWhiteboards.setState({
        boards: {},
        order: [],
        loaded: false,
        loading: false,
        listError: 'Could not reach the hub.',
      }),
    );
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

  it('waits for a detached save before restoring the same working copy', async () => {
    vi.useFakeTimers();
    const rec = makeRecord();
    let acknowledge!: (r: WhiteboardSummary) => void;
    const pending = new Promise<WhiteboardSummary>((resolve) => {
      acknowledge = resolve;
    });
    const read = vi.spyOn(whiteboardApi, 'get').mockResolvedValueOnce(rec);
    vi.spyOn(whiteboardApi, 'list').mockResolvedValue([toSummary(rec)]);
    const save = vi.spyOn(whiteboardApi, 'save').mockReturnValue(pending);
    await mountBoard(rec.id);
    act(() => {
      canvasSpy.lastProps!.onSceneChange([{ id: 'submitted', type: 'rectangle' }], {}, {});
    });
    act(() => root.unmount());
    expect(save).toHaveBeenCalledOnce();
    const saved = {
      ...rec,
      version: 2,
      revision: 2,
      data: JSON.parse(save.mock.calls[0][2]),
    };
    read.mockResolvedValue(saved);
    root = createRoot(host);
    await mountBoard(rec.id);
    expect(read).toHaveBeenCalledOnce();
    await act(async () => acknowledge(toSummary(saved)));
    await flushMicrotasks();
    expect(read).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[data-save-state="saved"]')?.textContent).toContain('v2');
    expect(canvasSpy.lastProps?.initialData.elements).toEqual(saved.data.elements);
    expect(save).toHaveBeenCalledOnce();
    expect(workingCopies.isDirty(whiteboardCopyUri(rec.id))).toBe(false);
  });

  it.each(['saved', 'offline'] as const)('flushes an unmounted edit before the debounce expires (%s)', async (outcome) => {
    vi.useFakeTimers();
    const rec = makeRecord();
    const saves: SceneWrite[] = [];
    hubOf(
      { [rec.id]: rec },
      {
        beforeSave(_, body) {
          saves.push(body);
          if (outcome === 'offline' && saves.length === 1) return jsonResponse({ error: 'failed', message: 'offline' }, 500);
        },
      },
    );
    await mountBoard(rec.id, 1000);
    const elements = [
      { id: 'e1', type: 'rectangle' },
      outcome === 'saved' ? { id: 'e-quick', type: 'ellipse' } : { id: 'e-kept', type: 'diamond' },
    ];
    act(() => canvasSpy.lastProps!.onSceneChange(elements, { viewBackgroundColor: '#ffffff' }, {}));
    if (outcome === 'saved') await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(saves).toHaveLength(0);

    // The pane stays in the layout while its editor is unmounted.
    act(() => root.unmount());
    root = createRoot(host);
    await flushMicrotasks();
    expect(saves).toEqual([{ version: 1, data: { elements, appState: {}, files: {} } }]);
    if (outcome === 'saved') {
      expect(workingCopies.get(whiteboardCopyUri(rec.id))).toBeUndefined();
      expect(unsavedPanes('local', ['view:v1'])).toHaveLength(0);
      return;
    }

    // A failed save still guards the pane. Reopening must neither replace the
    // draft with server v1 nor repeat the write now that it could succeed.
    expect(workingCopies.isDirty(whiteboardCopyUri(rec.id))).toBe(true);
    expect(unsavedPanes('local', ['view:v1'])).toHaveLength(1);
    await mountBoard(rec.id, 1000);
    expect(canvasSpy.lastProps!.initialData.elements).toEqual(elements);
    expect(host.querySelector('[data-save-state]')?.getAttribute('data-save-state')).toBe('dirty');
    expect(saves).toHaveLength(1);
  });

  it('continues saving edits made while a save is in flight without losing them', async () => {
    vi.useFakeTimers();
    const rec = makeRecord();
    let resolveFirst!: (summary: WhiteboardSummary) => void;
    const firstReply = new Promise<WhiteboardSummary>((r) => {
      resolveFirst = r;
    });
    vi.spyOn(whiteboardApi, 'get').mockResolvedValue(rec);
    vi.spyOn(whiteboardApi, 'list').mockResolvedValue([toSummary(rec)]);
    const save = vi
      .spyOn(whiteboardApi, 'save')
      .mockReturnValueOnce(firstReply)
      .mockImplementationOnce(async (_id, base) => toSummary({ ...rec, version: base + 1, revision: base + 1 }));

    await mountBoard(rec.id, 200);
    act(() => canvasSpy.lastProps!.onSceneChange([{ id: 'stroke-1' }], {}, {}));
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(save).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-save-state]')?.getAttribute('data-save-state')).toBe('saving');

    // Keep drawing while save #1 is in flight: stays in saving and preserves the edit in the draft.
    act(() => canvasSpy.lastProps!.onSceneChange([{ id: 'stroke-1' }, { id: 'stroke-2' }], {}, {}));
    expect(host.querySelector('[data-save-state]')?.getAttribute('data-save-state')).toBe('saving');
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(save).toHaveBeenCalledTimes(1);

    // Save #1 finishes -> settles to dirty and schedules follow-up save for stroke-2 on v2.
    await act(async () => {
      resolveFirst(toSummary({ ...rec, version: 2, revision: 2 }));
      await firstReply;
    });
    await flushMicrotasks();
    expect(host.querySelector('[data-save-state]')?.getAttribute('data-save-state')).toBe('dirty');

    await act(async () => vi.advanceTimersByTimeAsync(200));
    await flushMicrotasks();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][1]).toBe(2);
    expect(JSON.parse(save.mock.calls[1][2])).toMatchObject({
      elements: [{ id: 'stroke-1' }, { id: 'stroke-2' }],
    });
    expect(host.querySelector('[data-save-state="saved"]')?.textContent).toContain('v3');
  });

  it('enters conflict preserving uncommitted edits when a remote version arrives during flight', async () => {
    vi.useFakeTimers();
    const rec = makeRecord();
    const remoteV3 = makeRecord({
      version: 3,
      revision: 3,
      updatedAt: 3000,
      data: { elements: [{ id: 'remote-v3' }], appState: {}, files: {} },
    });
    let resolveFirst!: (summary: WhiteboardSummary) => void;
    const firstReply = new Promise<WhiteboardSummary>((r) => {
      resolveFirst = r;
    });
    vi.spyOn(whiteboardApi, 'get').mockResolvedValueOnce(rec).mockResolvedValue(remoteV3);
    vi.spyOn(whiteboardApi, 'list').mockResolvedValue([toSummary(rec)]);
    vi.spyOn(whiteboardApi, 'save').mockReturnValueOnce(firstReply);

    await mountBoard(rec.id, 200);
    act(() => canvasSpy.lastProps!.onSceneChange([{ id: 'first' }], {}, {}));
    await act(async () => vi.advanceTimersByTimeAsync(200));

    // Remote v3 arrives AND the user keeps editing while save #1 (v1 -> v2) is in flight.
    act(() => canvasSpy.lastProps!.onSceneChange([{ id: 'first' }, { id: 'uncommitted' }], {}, {}));
    await act(async () =>
      applyWhiteboardMessage({
        t: 'changed',
        kind: 'updated',
        boardId: rec.id,
        version: 3,
        updatedAt: 3000,
      }),
    );

    await act(async () => {
      resolveFirst(toSummary({ ...rec, version: 2, revision: 2 }));
      await firstReply;
    });
    await flushMicrotasks();

    // Must enter conflict preserving uncommitted edits instead of reloading over them.
    const banner = host.querySelector('[data-whiteboard-conflict]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('v3');
    expect(banner?.textContent).toContain('v2');
    expect(canvasSpy.updateScene).not.toHaveBeenCalled();
    const copy = workingCopies.get(whiteboardCopyUri(rec.id))!;
    expect(JSON.parse(boardDraft(copy)!.fingerprint)).toMatchObject({
      elements: [{ id: 'first' }, { id: 'uncommitted' }],
    });
  });

  it('reloads the newer remote scene on settlement when clean and a remote version arrived during flight', async () => {
    vi.useFakeTimers();
    const rec = makeRecord();
    const remoteV3 = makeRecord({
      version: 3,
      revision: 3,
      updatedAt: 3000,
      data: { elements: [{ id: 'remote-v3' }], appState: {}, files: {} },
    });
    let resolveSave!: (summary: WhiteboardSummary) => void;
    const saveReply = new Promise<WhiteboardSummary>((r) => {
      resolveSave = r;
    });
    vi.spyOn(whiteboardApi, 'get').mockResolvedValueOnce(rec).mockResolvedValue(remoteV3);
    vi.spyOn(whiteboardApi, 'list').mockResolvedValue([toSummary(rec)]);
    vi.spyOn(whiteboardApi, 'save').mockReturnValueOnce(saveReply);

    await mountBoard(rec.id, 200);
    act(() => canvasSpy.lastProps!.onSceneChange([{ id: 'only-submitted' }], {}, {}));
    await act(async () => vi.advanceTimersByTimeAsync(200));
    await act(async () =>
      applyWhiteboardMessage({
        t: 'changed',
        kind: 'updated',
        boardId: rec.id,
        version: 3,
        updatedAt: 3000,
      }),
    );
    await act(async () => {
      resolveSave(toSummary({ ...rec, version: 2, revision: 2 }));
      await saveReply;
    });
    await settle();

    expect(host.querySelector('[data-whiteboard-conflict]')).toBeNull();
    expect(canvasSpy.updateScene).toHaveBeenCalledWith(expect.objectContaining({ elements: [{ id: 'remote-v3' }] }));
    expect(host.querySelector('[data-save-state="saved"]')?.textContent).toContain('v3');
  });

  it('reconciles an unconfirmed save on reconnect during flight and saves later uncommitted strokes', async () => {
    vi.useFakeTimers();
    let current = makeRecord();
    let online = false;
    let rejectPut!: (err: unknown) => void;
    const putBlocked = new Promise<Response>((_, rej) => {
      rejectPut = rej;
    });
    const puts: SceneWrite[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/boards')) return jsonResponse({ boards: [toSummary(current)] });
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as SceneWrite;
          puts.push(body);
          current = {
            ...current,
            version: body.version + 1,
            revision: current.revision + 1,
            data: body.data,
          };
          if (puts.length === 1) return putBlocked;
          return jsonResponse(toSummary(current));
        }
        if (puts.length === 1 && !online) throw new TypeError('offline');
        return jsonResponse(current);
      }),
    );

    await mountBoard(current.id, 200);
    act(() => canvasSpy.lastProps!.onSceneChange([{ id: 'submitted' }], {}, {}));
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(puts).toHaveLength(1);

    // Draw another stroke and reconnect while the first PUT is still hanging.
    act(() => canvasSpy.lastProps!.onSceneChange([{ id: 'submitted' }, { id: 'during-flight' }], {}, {}));
    await act(async () => emitReconnect());

    // First PUT fails (and submitScene's verification GET fails while still offline), then connection is back.
    await act(async () => {
      rejectPut(new TypeError('lost reply'));
      await Promise.resolve();
      await Promise.resolve();
      online = true;
    });
    await settle();

    // Settlement saw reconnected during flight -> reconciled v2 and scheduled follow-up save for 'during-flight'.
    await act(async () => vi.advanceTimersByTimeAsync(200));
    await settle();

    expect(puts).toHaveLength(2);
    expect(puts[1]).toEqual({
      version: 2,
      data: {
        elements: [{ id: 'submitted' }, { id: 'during-flight' }],
        appState: {},
        files: {},
      },
    });
    expect(host.querySelector('[data-save-state="saved"]')?.textContent).toContain('v3');
    expect(host.querySelector('[data-whiteboard-unconfirmed]')).toBeNull();
  });

  it('reloads latest after a clean save settles if a reconnect occurred during flight', async () => {
    vi.useFakeTimers();
    const rec = makeRecord();
    const missedRemote = makeRecord({
      version: 3,
      revision: 3,
      data: {
        elements: [{ id: 'missed-while-offline' }],
        appState: {},
        files: {},
      },
    });
    let resolveSave!: (summary: WhiteboardSummary) => void;
    const saveReply = new Promise<WhiteboardSummary>((r) => {
      resolveSave = r;
    });
    vi.spyOn(whiteboardApi, 'get').mockResolvedValueOnce(rec).mockResolvedValue(missedRemote);
    vi.spyOn(whiteboardApi, 'list').mockResolvedValue([toSummary(rec)]);
    vi.spyOn(whiteboardApi, 'save').mockReturnValueOnce(saveReply);

    await mountBoard(rec.id, 200);
    act(() => canvasSpy.lastProps!.onSceneChange([{ id: 'mine' }], {}, {}));
    await act(async () => vi.advanceTimersByTimeAsync(200));

    await act(async () => emitReconnect());
    await act(async () => {
      resolveSave(toSummary({ ...rec, version: 2, revision: 2 }));
      await saveReply;
    });
    await settle();

    expect(canvasSpy.updateScene).toHaveBeenCalledWith(expect.objectContaining({ elements: [{ id: 'missed-while-offline' }] }));
    expect(host.querySelector('[data-save-state="saved"]')?.textContent).toContain('v3');
  });

  function setTwoPaneLayout(boardId: string) {
    const layout: L.Layout = {
      version: 2,
      selected: 0,
      workspaces: [
        {
          id: 'ws-a',
          name: 'Frontend',
          cwd: '/repo/a',
          selected: 0,
          tabs: [
            {
              root: {
                split: 'horizontal',
                ratio: 0.5,
                children: [
                  { view: { id: 'v1', plugin: 'whiteboard', kind: 'board', boardId } },
                  { view: { id: 'v2', plugin: 'whiteboard', kind: 'board', boardId } },
                ],
              },
              focused: 'view:v1',
            },
          ],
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
    useTerms.setState((s) => ({
      machines: {
        ...s.machines,
        local: { layout } as never,
      },
    }));
  }

  const paneFor = (id: string, boardId: string, options: { debounceMs?: number; focused?: boolean } = { debounceMs: 300 }) =>
    createElement(WhiteboardPane, {
      m: 'local',
      pane: `view:${id}`,
      view: { id, plugin: 'whiteboard', kind: 'board', boardId },
      focused: options.focused ?? true,
      debounceMs: options.debounceMs,
    });

  it('keeps another pane’s unsaved draft when a clean pane reloads on reconnect', async () => {
    vi.useFakeTimers();
    const rec = makeRecord();
    const uri = whiteboardCopyUri(rec.id);
    setTwoPaneLayout(rec.id);
    const calls = hubOf({ [rec.id]: rec });

    const hostB = document.createElement('div');
    document.body.append(hostB);
    let rootB = createRoot(hostB);
    try {
      await act(async () => root.render(paneFor('v1', rec.id, { debounceMs: 500 })));
      await settle();

      await act(async () => rootB.render(paneFor('v2', rec.id, { debounceMs: 500, focused: false })));
      await settle();
      const canvasA = canvasSpy.byHost.get(host)!;
      const canvasB = canvasSpy.byHost.get(hostB)!;
      expect(canvasA.onSceneChange).not.toBe(canvasB.onSceneChange);

      const bElements = [
        { id: 'e1', type: 'rectangle' },
        { id: 'b-stroke', type: 'ellipse' },
      ];
      act(() => canvasB.onSceneChange(bElements, { viewBackgroundColor: '#ffffff' }, {}));
      expect(workingCopies.get(uri)?.dirty).toBe(true);

      const getsBefore = calls.filter((c) => c.method === 'GET' && c.url.endsWith(`/boards/${rec.id}`)).length;
      await act(async () => emitReconnect());
      await settle();

      // Pane A reloaded cleanly, without clearing Pane B's pending draft.
      expect(calls.filter((c) => c.method === 'GET' && c.url.endsWith(`/boards/${rec.id}`)).length).toBeGreaterThan(getsBefore);
      expect(canvasSpy.updateScene).toHaveBeenCalledTimes(1);
      expect(host.querySelector('[data-save-state="saved"]')).not.toBeNull();
      expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0);

      // Unmount Pane B within its debounce window: working copy keeps B's draft.
      await act(async () => vi.advanceTimersByTimeAsync(100));
      act(() => rootB.unmount());
      await settle();

      expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
      expect(workingCopies.get(uri)?.dirty).toBe(true);
      expect(JSON.parse(boardDraft(workingCopies.get(uri))!.fingerprint)).toMatchObject({ elements: bElements });

      // Remount Pane B: its canvas restores B's stroke from the shared draft.
      rootB = createRoot(hostB);
      await act(async () => rootB.render(paneFor('v2', rec.id, { debounceMs: 500, focused: false })));
      await settle();

      expect(JSON.parse(hostB.querySelector('.mock-excalidraw')!.getAttribute('data-elements')!)).toEqual(bElements);
      expect(hostB.querySelector('[data-save-state]')?.getAttribute('data-save-state')).toBe('dirty');
    } finally {
      act(() => rootB.unmount());
      hostB.remove();
    }
  });

  it('keeps another pane’s conflict draft when a pane discards its own scene to switch boards', async () => {
    vi.useFakeTimers();
    setTwoPaneLayout('board-1');
    const { switches } = twoBoards({ conflict: true });
    const uri = whiteboardCopyUri('board-1');

    const hostB = document.createElement('div');
    document.body.append(hostB);
    let rootB = createRoot(hostB);
    try {
      await act(async () => root.render(paneFor('v1', 'board-1', { debounceMs: 300 })));
      await settle();

      await act(async () => rootB.render(paneFor('v2', 'board-1', { debounceMs: 300, focused: false })));
      await settle();
      const canvasA = canvasSpy.byHost.get(host)!;
      const canvasB = canvasSpy.byHost.get(hostB)!;
      expect(canvasA.onSceneChange).not.toBe(canvasB.onSceneChange);

      // Pane A saves and hits 409, putting both panes in conflict; Pane B edits last.
      act(() => canvasA.onSceneChange([{ id: 'a-stroke' }], { viewBackgroundColor: '#ffffff' }, {}));
      await act(async () => vi.advanceTimersByTimeAsync(300));
      await settle();
      expect(host.querySelector('[data-whiteboard-conflict]')).not.toBeNull();
      expect(hostB.querySelector('[data-whiteboard-conflict]')).not.toBeNull();

      act(() => canvasB.onSceneChange([{ id: 'b-stroke' }], { viewBackgroundColor: '#ffffff' }, {}));
      expect(JSON.parse(boardDraft(workingCopies.get(uri))!.fingerprint)).toMatchObject({ elements: [{ id: 'b-stroke' }] });

      // Pane A switches to Board Two and chooses "Don't Save".
      await pickBoard('Board Two');
      const req = useDialog.getState().current;
      if (req?.kind !== 'confirm') throw new Error('expected confirmation');
      await act(async () => {
        useDialog.setState({ current: undefined });
        req.resolve(false, undefined, true);
      });
      await settle();
      expect(switches).toEqual(['board-2']);

      // Complete Pane A's switch: Pane B's draft must survive Pane A's unmount discard.
      await act(async () => root.render(paneFor('v1', 'board-2', { debounceMs: 300 })));
      await settle();

      expect(workingCopies.get(uri)?.dirty).toBe(true);
      expect(JSON.parse(boardDraft(workingCopies.get(uri))!.fingerprint)).toMatchObject({ elements: [{ id: 'b-stroke' }] });
      expect(boardDraft(workingCopies.get(uri))?.conflict?.serverVersion).toBe(5);

      // Unmount Pane B: the working copy stays retained with Pane B's conflict draft.
      act(() => rootB.unmount());
      await settle();

      const retained = workingCopies.get(uri);
      expect(retained).toBeDefined();
      expect(retained?.dirty).toBe(true);
      expect(JSON.parse(boardDraft(retained)!.fingerprint)).toMatchObject({ elements: [{ id: 'b-stroke' }] });

      // Remount Pane B to verify the retained conflict draft hydrates back into its canvas.
      rootB = createRoot(hostB);
      await act(async () => rootB.render(paneFor('v2', 'board-1', { debounceMs: 300, focused: false })));
      await settle();
      expect(JSON.parse(hostB.querySelector('.mock-excalidraw')!.getAttribute('data-elements')!)).toEqual([{ id: 'b-stroke' }]);
      expect(hostB.querySelector('[data-whiteboard-conflict]')).not.toBeNull();
    } finally {
      act(() => rootB.unmount());
      hostB.remove();
    }
  });

  it('preserves another pane’s draft on a clean undo while clearing its own draft on undo', async () => {
    vi.useFakeTimers();
    const rec = makeRecord();
    const uri = whiteboardCopyUri(rec.id);
    setTwoPaneLayout(rec.id);
    hubOf({ [rec.id]: rec });

    const hostB = document.createElement('div');
    document.body.append(hostB);
    const rootB = createRoot(hostB);
    try {
      await act(async () => root.render(paneFor('v1', rec.id, { debounceMs: 500 })));
      await settle();

      await act(async () => rootB.render(paneFor('v2', rec.id, { debounceMs: 500, focused: false })));
      await settle();
      const canvasA = canvasSpy.byHost.get(host)!;
      const canvasB = canvasSpy.byHost.get(hostB)!;
      expect(canvasA.onSceneChange).not.toBe(canvasB.onSceneChange);

      const savedElements = rec.data.elements;
      const bElements = [
        { id: 'e1', type: 'rectangle' },
        { id: 'b-stroke', type: 'ellipse' },
      ];

      act(() => canvasA.onSceneChange([{ id: 'e1', type: 'rectangle' }, { id: 'a-stroke' }], { viewBackgroundColor: '#ffffff' }, {}));
      act(() => canvasB.onSceneChange(bElements, { viewBackgroundColor: '#ffffff' }, {}));
      expect(JSON.parse(boardDraft(workingCopies.get(uri))!.fingerprint)).toMatchObject({ elements: bElements });

      // Pane A undoes back to the saved scene: must not clear Pane B's draft.
      act(() => canvasA.onSceneChange(savedElements, { viewBackgroundColor: '#ffffff' }, {}));
      expect(host.querySelector('[data-save-state="saved"]')).not.toBeNull();
      expect(workingCopies.get(uri)?.dirty).toBe(true);
      expect(JSON.parse(boardDraft(workingCopies.get(uri))!.fingerprint)).toMatchObject({ elements: bElements });

      // Pane B undoes its own edit back to the saved scene: owns the draft, so it clears cleanly.
      act(() => canvasB.onSceneChange(savedElements, { viewBackgroundColor: '#ffffff' }, {}));
      expect(hostB.querySelector('[data-save-state="saved"]')).not.toBeNull();
      expect(workingCopies.get(uri)?.dirty).toBe(false);
      expect(boardDraft(workingCopies.get(uri))).toBeUndefined();
    } finally {
      act(() => rootB.unmount());
      hostB.remove();
    }
  });
});
