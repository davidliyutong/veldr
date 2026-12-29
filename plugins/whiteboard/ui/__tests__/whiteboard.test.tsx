// @vitest-environment jsdom
//
// Whiteboard web plugin tests: local Excalidraw asset path, layout storing
// boardId only, the landing of a new whiteboard tab and the boards this
// browser opened, renames in the pane's header, the scene settings a board
// keeps, light/dark theme sync, multi-workspace binding selector, and the
// Boards list opening other boards in tabs. The live board itself is
// board.test.tsx's.
import { emitReconnect } from '@host/reconnect';
import { dispatchInput } from '@workspace/ui/testing/input';
import { whiteboardManifest } from '../manifest';
import { unloadedPlugin } from '@test/plugins';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ExcalidrawCanvasProps } from '../ExcalidrawCanvas';
import type { CanvasHandle } from '../board';

const canvasSpy: {
  renders: number;
  lastProps?: ExcalidrawCanvasProps;
  apply: ReturnType<typeof vi.fn<CanvasHandle['apply']>>;
} = {
  renders: 0,
  apply: vi.fn<CanvasHandle['apply']>(),
};

vi.mock('../ExcalidrawCanvas', () => ({
  ExcalidrawCanvas: (props: ExcalidrawCanvasProps) => {
    canvasSpy.renders += 1;
    canvasSpy.lastProps = props;
    props.onApiReady?.({
      apply: canvasSpy.apply,
      reset: () => {},
      addFiles: () => {},
      elements: () => [],
      endTextEditing: () => {},
    });
    return createElement('div', {
      className: 'mock-excalidraw',
      'data-theme': props.theme,
      'data-board-key': props.boardKey,
      'data-elements': JSON.stringify(props.initialData.elements ?? []),
    });
  },
}));

import { actions } from '../../../../renderer/src/actions';
import { conn } from '@host/connection';
import { useSystemAppearance } from '@host/appearance';
import { storage } from '@workspace/client-core/brand';
import { useDialog } from '@workspace/ui/dialogState';
import { usePrefs } from '@host/preferences';
import { useStore } from '../../../../renderer/src/state/store';
import { terms, useTerms } from '../../../../renderer/src/state/terms';
import * as L from '@host/layout';
import { EXCALIDRAW_ASSET_PATH, ensureExcalidrawAssetPath } from '../excalidrawAssets';
import { sceneSettings } from '../scene';
import { whiteboardPlugin } from '..';
import { dropBoards } from '../board';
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
import { bindWhiteboardPane, WHITEBOARD_OPEN_COMMAND, WHITEBOARD_VIEW, whiteboardViewFields } from '../view';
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
    canvasSpy.renders = 0;
    canvasSpy.lastProps = undefined;
    canvasSpy.apply.mockClear();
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
              id: 'v1',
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

  /** What this window sent the hub over /ws; an open is answered as the hub would. */
  let sent: Array<Record<string, unknown>>;

  beforeEach(() => {
    sent = [];
    useStore.setState({ connected: true });
    vi.spyOn(conn, 'sendNow').mockImplementation((msg: unknown) => {
      const m = msg as Record<string, unknown>;
      sent.push(m);
      if (m.t === 'whiteboard.open')
        queueMicrotask(() =>
          applyWhiteboardMessage({ t: 'joined', board: m.board, at: { session: 's1', seq: 0 }, version: 1, by: { kind: 'nobody' } }),
        );
      if (m.t === 'whiteboard.claim') queueMicrotask(() => applyWhiteboardMessage({ t: 'claim', board: m.board, granted: true, seq: 0 }));
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => root.unmount());
    dropBoards();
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

  it("keeps the scene settings a board keeps, without Excalidraw's defaults, so a board stored without appState is the scene the editor reports", () => {
    expect(
      sceneSettings({
        viewBackgroundColor: '#ffffff',
        gridSize: 20,
        gridStep: 5,
        gridModeEnabled: false,
        objectsSnapModeEnabled: false,
        theme: 'dark',
        zoom: { value: 2 },
        selectedElementIds: { a: true },
      }),
    ).toEqual({});
    expect(sceneSettings({ viewBackgroundColor: '#123456', gridModeEnabled: true, scrollX: 40 })).toEqual({
      viewBackgroundColor: '#123456',
      gridModeEnabled: true,
    });
  });

  /** Two boards behind a fake hub. */
  function twoBoards() {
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
    const log: string[] = [];
    hubOf(boards, { log });
    return { boards, log };
  }

  const pane = (boardId: string) =>
    createElement(WhiteboardPane, {
      m: 'local',
      pane: 'view:v1',
      view: { id: 'v1', plugin: 'whiteboard', kind: 'board', boardId },
      focused: true,
    });

  async function mountBoard(boardId: string) {
    await act(async () => root.render(pane(boardId)));
    await settle();
  }

  /** The strokes this window sent the hub. */
  const strokes = () => sent.filter((m) => m.t === 'whiteboard.stroke');

  async function settle(): Promise<void> {
    for (let i = 0; i < 10; i++) await flushMicrotasks();
  }

  /** Opens a dropdown of the pane's header (its action's id) and chooses the option titled title. */
  async function choose(action: string, title: string, container: HTMLElement = host): Promise<void> {
    await act(async () => {
      container.querySelector<HTMLButtonElement>(`[data-action="${action}"] .picker-button`)!.click();
    });
    await settle();
    const item = [...document.querySelectorAll<HTMLElement>('.picker [role=option]')].find((o) => o.textContent?.includes(title));
    expect(item).toBeDefined();
    await act(async () => {
      item!.click();
    });
    await settle();
  }

  const pickBoard = (title: string, container: HTMLElement = host) => choose('whiteboard.boards', title, container);

  it('bindWhiteboardPane binds only an empty whiteboard pane and refuses already-bound, non-whiteboard, missing, or empty-target transitions', () => {
    const occupied = useTerms.getState().machines.local!.layout!;
    // Already bound to board-1 -> refused for both another board and the same board.
    expect(bindWhiteboardPane(occupied, 'view:v1', 'board-2')).toBe(occupied);
    expect(bindWhiteboardPane(occupied, 'view:v1', 'board-1')).toBe(occupied);

    // Empty whiteboard pane (landing) -> accepted for a non-empty target boardId.
    const empty = L.setViewFields(occupied, 'view:v1', { boardId: '' });
    const bound = bindWhiteboardPane(empty, 'view:v1', 'board-2');
    expect(bound).not.toBe(empty);
    expect(L.leafOf(bound.workspaces[0].tabs[0].root, 'view:v1')).toMatchObject({
      view: { id: 'v1', plugin: 'whiteboard', kind: 'board', boardId: 'board-2' },
    });

    // Empty or whitespace target boardId -> refused.
    expect(bindWhiteboardPane(empty, 'view:v1', '')).toBe(empty);
    expect(bindWhiteboardPane(empty, 'view:v1', '   ')).toBe(empty);

    // Missing pane -> refused.
    expect(bindWhiteboardPane(empty, 'view:missing', 'board-2')).toBe(empty);

    // Non-whiteboard plugin leaf or whiteboard panel leaf or terminal leaf -> refused.
    const otherPlugin: L.Layout = {
      ...empty,
      workspaces: [
        {
          ...empty.workspaces[0],
          tabs: [{ id: 'v1', root: { view: { id: 'v1', plugin: 'other', kind: 'board', boardId: '' } }, focused: 'view:v1' }],
        },
      ],
    };
    expect(bindWhiteboardPane(otherPlugin, 'view:v1', 'board-2')).toBe(otherPlugin);

    const panelLeaf: L.Layout = {
      ...empty,
      workspaces: [
        {
          ...empty.workspaces[0],
          tabs: [{ id: 'v1', root: { view: { id: 'v1', plugin: 'whiteboard', kind: 'panel', boardId: '' } }, focused: 'view:v1' }],
        },
      ],
    };
    expect(bindWhiteboardPane(panelLeaf, 'view:v1', 'board-2')).toBe(panelLeaf);

    const terminalLeaf: L.Layout = {
      ...empty,
      workspaces: [
        {
          ...empty.workspaces[0],
          tabs: [{ id: 't1', root: { terminal: 't1' }, focused: 't1' }],
        },
      ],
    };
    expect(bindWhiteboardPane(terminalLeaf, 't1', 'board-2')).toBe(terminalLeaf);
  });

  it('opens another board in a tab from Boards dropdown, leaving the current pane and what was drawn there untouched with no prompt', async () => {
    vi.useFakeTimers();
    twoBoards();
    const openView = vi.spyOn(actions, 'openView').mockResolvedValue('view:wb2');
    const mutate = vi.spyOn(terms, 'mutate');

    await act(async () => root.render(pane('board-1')));
    await settle();

    // Draw on board-1: it claims the board and sends the stroke.
    const edited = [
      { id: 'e1', type: 'rectangle' },
      { id: 'stroke', type: 'ellipse', version: 1 },
    ];
    act(() => canvasSpy.lastProps!.onSceneRestored([{ id: 'e1', type: 'rectangle' }]));
    act(() => canvasSpy.lastProps!.onSceneChange(edited, { viewBackgroundColor: '#ffffff' }, {}));
    await act(async () => {
      vi.advanceTimersByTime(50);
    });
    expect(sent.map((m) => m.t)).toEqual(['whiteboard.open', 'whiteboard.claim', 'whiteboard.stroke']);

    // Pick Board Two from the Boards dropdown.
    await pickBoard('Board Two');

    expect(openView).toHaveBeenCalledTimes(1);
    const [machine, nextView, opts] = openView.mock.calls[0];
    expect([machine, nextView]).toEqual(['local', { plugin: 'whiteboard', kind: 'board', boardId: 'board-2' }]);
    expect(opts?.tab).toBe(true);
    expect(opts?.reuse?.({ id: 'v2', plugin: 'whiteboard', kind: 'board', boardId: 'board-2' })).toBe(true);
    expect(opts?.reuse?.({ id: 'v1', plugin: 'whiteboard', kind: 'board', boardId: 'board-1' })).toBe(false);
    expect(mutate).not.toHaveBeenCalled();
    expect(useDialog.getState().current).toBeUndefined();
    expect(host.querySelector('.whiteboard-pane')?.getAttribute('data-board-id')).toBe('board-1');
    expect(strokes()).toHaveLength(1);

    // Picking the already-shown board is a no-op.
    openView.mockClear();
    await pickBoard('Design Board');
    expect(openView).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
  });

  it('opens a new board in a new tab directly from the header New Whiteboard button and the not-found New Whiteboard button without replacing the current pane', async () => {
    vi.useFakeTimers();
    const calls = hubOf({ 'board-1': makeRecord() });
    const openView = vi.spyOn(actions, 'openView').mockResolvedValue('view:new1');
    const mutate = vi.spyOn(terms, 'mutate');

    await act(async () => root.render(pane('board-1')));
    await settle();

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-action="whiteboard.new"]')!.click();
    });
    await settle();

    expect(useMenu.getState().menu).toBeUndefined();
    expect(useDialog.getState().current).toBeUndefined();
    expect(calls.filter((c) => c.method === 'POST')).toEqual([
      {
        method: 'POST',
        url: '/api/p/whiteboard/boards',
        body: { workspaces: [{ machine: 'local', workspace: 'ws-a' }] },
      },
    ]);
    expect(openView).toHaveBeenCalledWith('local', { plugin: 'whiteboard', kind: 'board', boardId: 'created' }, { tab: true });
    expect(mutate).not.toHaveBeenCalled();

    // Not-found pane: clicking New Whiteboard also opens a new tab and keeps the current pane as not-found.
    openView.mockClear();
    await act(async () => root.render(pane('missing-board')));
    await settle();
    expect(host.querySelector('[data-whiteboard-not-found]')).not.toBeNull();

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-whiteboard-not-found] button')!.click();
    });
    await settle();

    expect(openView).toHaveBeenCalledWith('local', { plugin: 'whiteboard', kind: 'board', boardId: 'created' }, { tab: true });
    expect(mutate).not.toHaveBeenCalled();
    expect(host.querySelector('[data-whiteboard-not-found]')).not.toBeNull();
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

  /** A hub with `boards`: a board is read with its place in its live session; renames and bindings leave the version alone. */
  function hubOf(
    boards: Record<string, WhiteboardRecord>,
    o: {
      titleRoute?: boolean;
      log?: string[];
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
        if (method === 'GET') return jsonResponse({ ...rec, live: { session: 's1', seq: 0 } });
        if (method !== 'PUT') return jsonResponse({ error: 'not_found' }, 404);
        if (m[2] === '/workspaces') {
          if (body?.expectedBindingsVersion !== rec.bindingsVersion) return jsonResponse({ error: 'bindings_conflict' }, 409);
          rec.bindingsVersion++;
          rec.workspaces = body.workspaces as WorkspaceRef[];
        } else if (m[2] === '/title') {
          if (o.titleRoute === false) return jsonResponse({ error: 'not_found', message: `no route for PUT ${url}` }, 404);
          rec.title = String(body?.title ?? '').trim();
        } else {
          return jsonResponse({ error: 'not_found' }, 404);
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

  it('renames in the header by the title route, leaving the version alone', async () => {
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
    expect(boardTitleOf('board-1')).toBe('Renamed Board');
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

  it('keeps the field open with the reason when a rename fails, while what is drawn goes to the hub', async () => {
    vi.useFakeTimers();
    const boards = { 'board-1': makeRecord() };
    const calls = hubOf(boards, { titleRoute: false });
    await act(async () => root.render(withHeader('board-1')));
    await settle();

    act(() => canvasSpy.lastProps!.onSceneRestored([]));
    act(() => canvasSpy.lastProps!.onSceneChange([{ id: 'drawn', version: 1 }], { viewBackgroundColor: '#ffffff' }, {}));
    await act(async () => headerTitle()!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    typeInto(renameField()!, 'New Name');
    await key(renameField()!, 'Enter');
    await settle();
    expect(renameField()?.value).toBe('New Name');
    expect(host.querySelector('.inline-edit-error')?.textContent).toContain('could not be found');

    await act(async () => {
      vi.advanceTimersByTime(50);
    });
    expect(calls.filter((c) => c.method === 'PUT').map((c) => c.url)).toEqual(['/api/p/whiteboard/boards/board-1/title']);
    expect(strokes()).toEqual([
      { t: 'whiteboard.stroke', board: 'board-1', n: expect.any(Number), elements: [{ id: 'drawn', version: 1 }] },
    ]);
    expect(boards['board-1']).toMatchObject({ title: 'Design Board' });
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
        return jsonResponse({ ...rec, live: { session: 's1', seq: 0 } });
      }
      return jsonResponse({ error: 'not_found' }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => root.render(pane(rec.id)));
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

  it('ignores unrelated machine/terminal updates in WhiteboardPane and computes workspace options lazily on open', async () => {
    const rec = makeRecord();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/p/whiteboard/boards' && method === 'GET') return jsonResponse({ boards: [toSummary(rec)] });
        if (url === `/api/p/whiteboard/boards/${rec.id}` && method === 'GET') {
          return jsonResponse({ ...rec, live: { session: 's1', seq: 0 } });
        }
        return jsonResponse({ error: 'not_found' }, 404);
      }),
    );

    await act(async () => root.render(pane(rec.id)));
    await settle();
    expect(host.querySelector('.mock-excalidraw')).not.toBeNull();

    // Unrelated updates to other machines' layouts/terminals or machine metadata
    // must trigger zero re-renders of WhiteboardPane / ExcalidrawCanvas.
    const rendersBefore = canvasSpy.renders;
    await act(async () => {
      useStore.setState((s) => ({
        machines: {
          ...s.machines,
          gpu: { ...s.machines.gpu, label: 'GPU Cluster Renamed' } as never,
        },
      }));
      useTerms.setState((s) => ({
        machines: {
          ...s.machines,
          gpu: {
            layout: {
              version: 2,
              selected: 0,
              workspaces: [{ id: 'ml', name: 'Inference', cwd: '/ml', selected: 0, tabs: [] }],
            },
          } as never,
        },
      }));
    });
    expect(canvasSpy.renders).toBe(rendersBefore);

    // Opening the workspaces dropdown lazily reads the latest machine/workspace snapshot.
    const wsButton = host.querySelector<HTMLButtonElement>('[data-action="whiteboard.workspaces"] .picker-button')!;
    await act(async () => {
      wsButton.click();
    });
    const labels = [...document.querySelectorAll<HTMLElement>('.picker [role=option] .picker-label')].map((o) => o.textContent);
    expect(labels).toContain('Inference');
  });

  it('still binds the empty landing pane when WhiteboardPane unmounts mid-create', async () => {
    const landingLayout: L.Layout = {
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
              id: 'landing-1',
              root: { view: { id: 'landing-1', plugin: 'whiteboard', kind: 'board', boardId: '' } },
              focused: 'view:landing-1',
            },
          ],
        },
      ],
    };
    useTerms.setState({ machines: { local: { layout: landingLayout } as never } });
    const created = makeRecord({ id: 'board-new', title: 'Untitled' });
    let finishCreate!: (res: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/p/whiteboard/boards' && method === 'GET') return jsonResponse({ boards: [] });
        if (url === '/api/p/whiteboard/boards' && method === 'POST') {
          return new Promise<Response>((resolve) => {
            finishCreate = resolve;
          });
        }
        return jsonResponse({ error: 'not_found' }, 404);
      }),
    );

    let boundLayout: L.Layout = landingLayout;
    const mutateSpy = vi.spyOn(terms, 'mutate').mockImplementation((_m, fn) => {
      boundLayout = fn(boundLayout);
      return true;
    });

    await act(async () =>
      root.render(
        createElement(WhiteboardPane, {
          m: 'local',
          pane: 'view:landing-1',
          view: { id: 'landing-1', plugin: 'whiteboard', kind: 'board', boardId: '' },
          focused: true,
        }),
      ),
    );
    await flushMicrotasks();

    // Click New Whiteboard on the landing view, then immediately unmount (switch tab) mid-create.
    const createBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes(t('whiteboard.newBoard')),
    )!;
    await act(async () => createBtn.click());
    await act(async () => root.render(null));

    // Creation completes after unmount -> pane MUST still be bound to board-new (no orphaned board).
    await act(async () => finishCreate(jsonResponse(created, 201)));
    await flushMicrotasks();
    expect(mutateSpy).toHaveBeenCalledTimes(1);
    const leaf = L.findLeaf(boundLayout, 'view:landing-1');
    expect(leaf && L.isPluginLeaf(leaf) ? leaf.view.boardId : undefined).toBe('board-new');
  });
});
