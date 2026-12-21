// @vitest-environment jsdom
//
// The whiteboard pane, its real Excalidraw wrapper (ExcalidrawCanvas) and the
// window's live connection to the board (board.ts), over a fake editor that
// keeps @excalidraw/excalidraw 0.18's contract where it matters: the
// exported Excalidraw is a React.memo comparing its props by identity (but
// initialData and UIOptions), its editor calls excalidrawAPI from its
// constructor and onChange from componentDidUpdate on every update once the
// scene has loaded (a pointer move too), it copies the elements it is
// given, changes an element in place bumping its version, replaces its
// elements at once on updateScene and records an update for undo only as
// captureUpdate says, takes viewModeEnabled into its state, and commits its
// text editor (a textarea of class excalidraw-wysiwyg) when it loses focus.
// Its container's onKeyDown takes Cmd/Ctrl+S for its save to the file it
// opened (unless UIOptions turn saveToActiveFile off) and Cmd/Ctrl+Shift+S
// for its Save As to disk, and leaves the chord to the browser (Save Page)
// in its text editor. The hub is a script: each test says what it answers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';

type Shape = Record<string, unknown> & { id: string; version?: number };

interface FakeEditor {
  draw(element: Record<string, unknown>): void;
  /** Moves the first element in place, as Excalidraw's mutateElement does. */
  nudge(): void;
  /** A pointer move: transient state only. */
  hover(): void;
  /** Holds the pointer down (a drag, a line being drawn) or lets it go. */
  press(down: boolean): void;
  /** Places or updates a click-by-click multi-point line (leaves multiElement and newElement set). */
  multiLine(id: string, points: Array<[number, number]>, down?: boolean): void;
  /** Opens the text editor on a new text element. */
  type(id: string, text: string): void;
  /** Replaces the scene, as opening or dropping a file does: no deleted copies of what it replaced. */
  load(elements: Array<Record<string, unknown>>): void;
  /** Changes a scene setting (the grid, the background). */
  set(key: string, value: unknown): void;
  /** Inserts an image: its element, and its file among the editor's files. */
  image(id: string, file: Record<string, unknown> & { id: string }): void;
  elements(): Shape[];
  viewMode(): boolean;
}

const fake = vi.hoisted(() => ({
  /** Renders of the editor (its App component). */
  renders: 0,
  /** Calls of its onChange prop. */
  changes: 0,
  editor: undefined as FakeEditor | undefined,
  editors: [] as FakeEditor[],
  /** Every updateScene's captureUpdate, in order. */
  captures: [] as Array<string | undefined>,
  /** history.clear() calls. */
  historyClears: 0,
  /** Excalidraw's own saves the save chord ran: to the opened file, and Save As to disk. */
  fileSaves: 0,
  diskSaves: 0,
  /** Runs when an editor has mounted, before its scene has loaded. */
  onMount: undefined as (() => void) | undefined,
}));

vi.mock('@excalidraw/excalidraw/index.css', () => ({}));
vi.mock('@excalidraw/excalidraw', async () => {
  const React = await import('react');
  type Props = Record<string, unknown> & {
    initialData?: { elements?: unknown[]; appState?: Record<string, unknown>; files?: Record<string, unknown> };
    theme?: string;
    langCode?: string;
    viewModeEnabled?: boolean;
    UIOptions?: { canvasActions?: Record<string, unknown> };
    excalidrawAPI?: (api: unknown) => void;
    onChange?: (elements: readonly unknown[], appState: Record<string, unknown>, files: Record<string, unknown>) => void;
  };
  interface State {
    isLoading: boolean;
    appState: Record<string, unknown>;
    files: Record<string, unknown>;
    tick: number;
  }
  const defaults = { viewBackgroundColor: '#ffffff', gridSize: 20, gridStep: 5, gridModeEnabled: false, objectsSnapModeEnabled: false };
  // restoreElements: a copy, its bindings repaired.
  const restore = (elements: unknown[] = []) =>
    elements.map((el) => {
      const shape = { ...(el as Record<string, unknown>) };
      if (shape.boundElements === null) shape.boundElements = [];
      return shape;
    });

  class App extends React.Component<Props, State> {
    /** Its scene: replaced at once by updateScene, as Excalidraw's Scene is. */
    scene: Array<Record<string, unknown>>;
    constructor(props: Props) {
      super(props);
      this.scene = restore(props.initialData?.elements);
      this.state = {
        isLoading: true,
        appState: {
          ...defaults,
          ...props.initialData?.appState,
          theme: props.theme,
          viewModeEnabled: !!props.viewModeEnabled,
          cursorButton: 'up',
        },
        files: { ...props.initialData?.files },
        tick: 0,
      };
      props.excalidrawAPI?.({
        updateScene: (scene: { elements?: unknown[]; appState?: Record<string, unknown>; captureUpdate?: string }) => {
          fake.captures.push(scene.captureUpdate);
          if (scene.elements) this.scene = scene.elements.map((el) => el as Record<string, unknown>);
          this.setState((s) => ({ appState: { ...s.appState, ...scene.appState }, tick: s.tick + 1 }));
        },
        addFiles: (files: Array<{ id: string }>) =>
          this.setState((s) => ({ files: { ...s.files, ...Object.fromEntries(files.map((f) => [f.id, f])) } })),
        getSceneElementsIncludingDeleted: () => this.scene,
        getAppState: () => this.state.appState,
        history: { clear: () => void fake.historyClears++ },
      });
    }

    private handle?: FakeEditor;
    private bump = () => this.setState((s) => ({ tick: s.tick + 1 }));

    componentDidMount() {
      this.handle = {
        draw: (element) => {
          this.scene = [...this.scene, { version: 1, versionNonce: 1, ...element }];
          this.bump();
        },
        nudge: () => {
          const el = this.scene[0] as Record<string, number>;
          el.x = (el.x ?? 0) + 10;
          el.version = (el.version ?? 1) + 1;
          el.versionNonce = (el.versionNonce ?? 0) + 7;
          this.bump();
        },
        hover: () => this.setState((s) => ({ appState: { ...s.appState, cursorX: Number(s.appState.cursorX ?? 0) + 1 } })),
        press: (down) => this.setState((s) => ({ appState: { ...s.appState, cursorButton: down ? 'down' : 'up' } })),
        multiLine: (id, points, down = false) => {
          const existing = this.scene.find((el) => el.id === id);
          const next = existing
            ? { ...existing, points, version: Number(existing.version ?? 1) + 1, versionNonce: Number(existing.versionNonce ?? 1) + 7 }
            : { id, type: 'line', points, version: 1, versionNonce: 1 };
          this.scene = existing ? this.scene.map((el) => (el.id === id ? next : el)) : [...this.scene, next];
          this.setState((s) => ({
            appState: { ...s.appState, cursorButton: down ? 'down' : 'up', multiElement: next, newElement: next },
          }));
        },
        type: (id, text) => {
          this.scene = [...this.scene, { id, type: 'text', text, version: 1, versionNonce: 1 }];
          this.setState((s) => ({ appState: { ...s.appState, editingTextElement: { id } } }));
        },
        load: (elements) => {
          this.scene = restore(elements);
          this.bump();
        },
        set: (key, value) => this.setState((s) => ({ appState: { ...s.appState, [key]: value } })),
        image: (id, file) => {
          this.scene = [...this.scene, { id, type: 'image', fileId: file.id, version: 1, versionNonce: 1 }];
          this.setState((s) => ({ files: { ...s.files, [file.id]: file } }));
        },
        elements: () => this.scene as Shape[],
        viewMode: () => !!this.state.appState.viewModeEnabled,
      };
      fake.editor = this.handle;
      fake.editors.push(this.handle);
      fake.onMount?.();
      // The scene loads asynchronously (initializeScene), replacing what
      // the scene had with initialData.
      void Promise.resolve().then(() => {
        this.scene = restore(this.props.initialData?.elements);
        this.setState({ isLoading: false });
      });
    }

    componentDidUpdate(prev: Props) {
      if (prev.viewModeEnabled !== this.props.viewModeEnabled) {
        this.setState((s) => ({ appState: { ...s.appState, viewModeEnabled: !!this.props.viewModeEnabled } }));
      }
      if (prev.theme !== this.props.theme && this.props.theme) {
        this.setState((s) => ({ appState: { ...s.appState, theme: this.props.theme } }));
      }
      if (!this.state.isLoading) {
        fake.changes += 1;
        this.props.onChange?.(this.scene, this.state.appState, this.state.files);
      }
    }

    componentWillUnmount() {
      if (this.handle) {
        const idx = fake.editors.indexOf(this.handle);
        if (idx >= 0) fake.editors.splice(idx, 1);
      }
      if (fake.editor === this.handle) fake.editor = fake.editors.at(-1);
    }

    // ActionManager.handleKeyDown's save actions: an action whose name
    // canvasActions holds runs only when it is on.
    onKeyDown = (e: {
      key: string;
      ctrlKey: boolean;
      metaKey: boolean;
      shiftKey: boolean;
      target: EventTarget;
      preventDefault(): void;
    }) => {
      if (e.key.toLowerCase() !== 's' || !(e.ctrlKey || e.metaKey)) return;
      if ((e.target as HTMLElement).tagName === 'TEXTAREA') return;
      if (e.shiftKey) fake.diskSaves += 1;
      else if (this.props.UIOptions?.canvasActions?.saveToActiveFile !== false) fake.fileSaves += 1;
      else return;
      e.preventDefault();
    };

    // Its text editor commits the text on blur, one more version of the element.
    onTextBlur = (e: { target: EventTarget }) => {
      const editing = this.state.appState.editingTextElement as { id: string } | null | undefined;
      if (!editing) return;
      const value = (e.target as HTMLTextAreaElement).value;
      this.scene = this.scene.map((el) => (el.id === editing.id ? { ...el, text: value, version: Number(el.version) + 1 } : el));
      this.setState((s) => ({ appState: { ...s.appState, editingTextElement: null } }));
    };

    render() {
      fake.renders += 1;
      const editing = !!this.state.appState.editingTextElement;
      return React.createElement(
        'div',
        {
          className: 'fake-excalidraw',
          tabIndex: 0,
          'data-theme': String(this.state.appState.theme),
          'data-lang': String(this.props.langCode),
          'data-view-mode': String(!!this.state.appState.viewModeEnabled),
          onKeyDown: this.onKeyDown,
        },
        React.createElement('textarea', {
          className: editing ? 'excalidraw-wysiwyg' : 'fake-wysiwyg',
          onBlur: this.onTextBlur,
          defaultValue: '',
        }),
      );
    }
  }

  function ExcalidrawBase(props: Props) {
    return React.createElement(App, { ...props, UIOptions: { ...props.UIOptions } });
  }

  // Excalidraw's areEqual: UIOptions by value, initialData ignored, the rest shallowly.
  function areEqual(prev: Props, next: Props): boolean {
    if (prev.children !== next.children) return false;
    const { initialData: _pi, UIOptions: prevUI = {}, ...prevRest } = prev;
    const { initialData: _ni, UIOptions: nextUI = {}, ...nextRest } = next;
    const prevKeys = Object.keys(prevUI) as Array<keyof typeof prevUI>;
    if (prevKeys.length !== Object.keys(nextUI).length) return false;
    const sameUI = prevKeys.every((key) => {
      if (key !== 'canvasActions') return prevUI[key] === nextUI[key];
      return Object.keys(prevUI.canvasActions ?? {}).every((k) => {
        const a = prevUI.canvasActions?.[k];
        const b = nextUI.canvasActions?.[k];
        if (k === 'export' && a && b)
          return (a as { saveFileToDisk?: boolean }).saveFileToDisk === (b as { saveFileToDisk?: boolean }).saveFileToDisk;
        return a === b;
      });
    });
    const keys = Object.keys(prevRest);
    return sameUI && keys.length === Object.keys(nextRest).length && keys.every((k) => prevRest[k] === nextRest[k]);
  }

  // reconcileElements: a remote element wins unless the local one is newer;
  // local elements the remote does not name stay.
  function reconcileElements(local: Array<Record<string, unknown>>, remote: Array<Record<string, unknown>>) {
    const byId = new Map(local.map((el) => [el.id, el]));
    const out = local.map((el) => {
      const r = remote.find((x) => x.id === el.id);
      return r && Number(r.version) >= Number(el.version) ? r : el;
    });
    for (const r of remote) if (!byId.has(r.id)) out.push(r);
    return out;
  }

  return {
    Excalidraw: React.memo(ExcalidrawBase, areEqual),
    reconcileElements,
    CaptureUpdateAction: { IMMEDIATELY: 'IMMEDIATELY', NEVER: 'NEVER', EVENTUALLY: 'EVENTUALLY' },
  };
});

import { useSystemAppearance } from '@host/appearance';
import { conn } from '@host/connection';
import { PluginBoundary } from '@host/pluginBoundary';
import { setLocale } from '../../../../renderer/src/i18n';
import { isMac } from '@workspace/input/keys';
import { usePrefs } from '@host/preferences';
import { allUnsaved, getUnsaved } from '../../../../renderer/src/state/panes';
import { useStore } from '../../../../renderer/src/state/store';
import { useTerms } from '../../../../renderer/src/state/terms';
import { t } from '@host/i18n';
import type { WhiteboardRecord, WhiteboardSummary } from '../api';
import { ACK_OVERDUE_MS, DRAWING_INTERVAL_MS, dropBoards } from '../board';
import { applyWhiteboardMessage, useWhiteboards } from '../state';
import { WhiteboardPane } from '../paneBody';

const SESSION = 's1';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function record(overrides: Partial<WhiteboardRecord> = {}): WhiteboardRecord {
  return {
    id: 'board-1',
    title: 'Board',
    version: 1,
    revision: 1,
    bindingsVersion: 1,
    bytes: 64,
    createdAt: 1000,
    updatedAt: 1000,
    workspaces: [],
    data: { elements: [{ id: 'e1', type: 'rectangle', version: 1, versionNonce: 1 }], appState: {}, files: {} },
    ...overrides,
  };
}

const summary = ({ data: _data, ...rest }: WhiteboardRecord): WhiteboardSummary => rest;

describe('a live board in a window', () => {
  const ui = withTestRoot();
  /** The hub as a script: the board it serves, what the window sent, and how it answers. */
  let hub: {
    board: WhiteboardRecord;
    /** The live session and its strokes so far. */
    session: string;
    seq: number;
    /** This window's strokes the session has applied and stored, as joined says them. */
    own?: { applied: number; stored: number };
    sent: Array<Record<string, unknown>>;
    /** How GET /boards/:id answers next: the board, a failure, or not yet (hold). */
    read: 'ok' | 'network' | 'error' | 'missing' | 'hold';
    reads: number;
    /** Answers the reads held, with the board as it is then. */
    held: Array<() => void>;
    /** Who draws, as the joined answer says it. */
    by: Record<string, unknown>;
    /** Answer claims at once (granted) or leave them to the test. */
    grant: boolean;
    /** How PUT /files/:id answers: at once, when the test lets it (hold), or with a failure. */
    put: 'ok' | 'hold' | 'fail' | 'too_large';
    /** The uploads held: each answers ok, or fails. */
    uploads: Array<(ok: boolean) => void>;
    /** The images the window uploaded and fetched. */
    puts: string[];
    gets: string[];
  };

  const sentTypes = () => hub.sent.map((m) => m.t);
  const strokes = () => hub.sent.filter((m) => m.t === 'whiteboard.stroke');
  const event = (data: Record<string, unknown>) => act(() => applyWhiteboardMessage({ board: hub.board.id, ...data }));

  beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(fake, {
      renders: 0,
      changes: 0,
      editor: undefined,
      editors: [],
      captures: [],
      historyClears: 0,
      fileSaves: 0,
      diskSaves: 0,
      onMount: undefined,
    });
    useWhiteboards.setState({ boards: {}, order: [], loaded: false, deleted: {}, lastChange: {} });
    useStore.setState({ machines: {}, connected: true });
    useTerms.setState({ machines: {} });
    usePrefs.setState((s) => ({ prefs: { ...s.prefs, theme: 'light' } }));
    hub = {
      board: record(),
      session: SESSION,
      seq: 0,
      sent: [],
      read: 'ok',
      reads: 0,
      held: [],
      by: { kind: 'nobody' },
      grant: true,
      put: 'ok',
      uploads: [],
      puts: [],
      gets: [],
    };
    vi.spyOn(conn, 'sendNow').mockImplementation((msg: unknown) => {
      const m = msg as Record<string, unknown>;
      hub.sent.push(m);
      queueMicrotask(() => {
        if (m.t === 'whiteboard.open')
          applyWhiteboardMessage({
            t: 'joined',
            board: m.board,
            at: { session: hub.session, seq: hub.seq },
            version: hub.board.version,
            by: hub.by,
            ...hub.own,
          });
        if (m.t === 'whiteboard.claim' && hub.grant) applyWhiteboardMessage({ t: 'claim', board: m.board, granted: true, seq: hub.seq });
      });
    });
    const boardNow = () => jsonResponse({ ...hub.board, live: { session: hub.session, seq: hub.seq } });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/p/whiteboard/boards') return jsonResponse({ boards: [summary(hub.board)] });
        if (url === '/api/devices') return jsonResponse({ devices: [{ id: 'tablet-1', name: 'Studio Tablet' }] });
        const file = url.match(/^\/api\/p\/whiteboard\/boards\/[^/]+\/files\/([^/]+)$/)?.[1];
        if (file && init?.method === 'PUT') {
          hub.puts.push(file);
          const ok = hub.put === 'ok' || (hub.put === 'hold' && (await new Promise<boolean>((r) => hub.uploads.push(r))));
          if (ok) return jsonResponse({ ok: true });
          return hub.put === 'too_large'
            ? jsonResponse({ error: 'payload_too_large', message: 'too large' }, 413)
            : jsonResponse({ error: 'io', message: 'disk' }, 500);
        }
        if (file) {
          hub.gets.push(file);
          return jsonResponse({ id: file, mimeType: 'image/png', dataURL: 'data:image/png;base64,AAAA', created: 1 });
        }
        if (url !== `/api/p/whiteboard/boards/${hub.board.id}`) return jsonResponse({ error: 'not_found' }, 404);
        hub.reads++;
        if (hub.read === 'network') throw new TypeError('Failed to fetch');
        if (hub.read === 'error') return jsonResponse({ error: 'io', message: 'disk' }, 500);
        if (hub.read === 'missing') return jsonResponse({ error: 'not_found', message: 'whiteboard not found' }, 404);
        if (hub.read === 'hold') return new Promise<Response>((resolve) => hub.held.push(() => resolve(boardNow())));
        return boardNow();
      }),
    );
  });

  afterEach(() => {
    ui.unmount();
    dropBoards();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** Shows the board in `panes` panes of this window. */
  async function open(panes = 1): Promise<void> {
    await act(async () => {
      ui.draw(
        Array.from({ length: panes }, (_, i) =>
          createElement(PluginBoundary, {
            key: i,
            plugin: 'Whiteboard',
            children: createElement(WhiteboardPane, {
              m: 'local',
              pane: `view:v${i}`,
              view: { id: `v${i}`, plugin: 'whiteboard', kind: 'board', boardId: hub.board.id },
              focused: i === 0,
            }),
          }),
        ),
      );
    });
    await settle();
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(
        ui.host.querySelectorAll('.fake-excalidraw, .plugin-error, [data-whiteboard-failed], [data-whiteboard-not-found]').length,
      ).toBeGreaterThanOrEqual(panes);
    });
    await settle();
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 6; i++) await act(async () => {});
  }

  async function advance(ms: number): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  const crashed = () => ui.host.querySelector('.plugin-error')?.textContent ?? undefined;
  const header = () => ui.host.querySelector('.whiteboard-status')?.textContent ?? '';

  it('opens a board without an update loop, claims nothing and sends nothing until something is drawn', async () => {
    await open();
    expect(crashed()).toBeUndefined();
    expect(sentTypes()).toEqual(['whiteboard.open']);
    expect(hub.reads).toBe(1);
    expect(fake.changes).toBeLessThan(5);
    act(() => fake.editor!.hover());
    await advance(1000);
    expect(sentTypes()).toEqual(['whiteboard.open']);
    expect(header()).toBe('');
    expect(fake.editor!.viewMode()).toBe(false);
  });

  it('claims the board with the first edit and sends what changed once; pointer moves and renders send nothing', async () => {
    hub.board = record({ data: { elements: [{ id: 'r', type: 'rectangle', boundElements: null, version: 1, versionNonce: 1 }] } });
    await open();
    // The editor repaired the scene as it restored it: no edit.
    act(() => fake.editor!.hover());
    await advance(100);
    expect(sentTypes()).toEqual(['whiteboard.open']);

    act(() => fake.editor!.nudge());
    act(() => fake.editor!.draw({ id: 'e2', type: 'ellipse' }));
    const renders = fake.renders;
    await advance(50);
    expect(hub.sent.slice(1)).toEqual([
      { t: 'whiteboard.claim', board: 'board-1', at: { session: SESSION, seq: 0 }, version: 1 },
      {
        t: 'whiteboard.stroke',
        board: 'board-1',
        n: expect.any(Number),
        elements: [
          { id: 'r', type: 'rectangle', boundElements: [], version: 2, versionNonce: 8, x: 10 },
          { id: 'e2', type: 'ellipse', version: 1, versionNonce: 1 },
        ],
      },
    ]);
    // Sending rendered nothing of the editor's.
    expect(fake.renders).toBe(renders);
    act(() => fake.editor!.hover());
    await advance(100);
    expect(strokes()).toHaveLength(1);
    expect(crashed()).toBeUndefined();
  });

  it('keeps two panes of the window live-consistent, applying one pane’s edit to the other without recording it for its undo', async () => {
    await open(2);
    const [a, b] = fake.editors;
    fake.captures = [];
    act(() => a.draw({ id: 'e2', type: 'ellipse' }));
    expect(b.elements().map((el) => el.id)).toEqual(['e1', 'e2']);
    expect(a.elements()[1]).not.toBe(b.elements()[1]);
    expect(fake.captures).toEqual(['NEVER']);
    act(() => b.nudge());
    expect(a.elements()[0]).toMatchObject({ x: 10, version: 2 });
    await advance(50);
    // One window, one stroke, no echo between its panes.
    expect(strokes().flatMap((s) => (s.elements as Shape[]).map((el) => [el.id, el.version]))).toEqual([
      ['e2', 1],
      ['e1', 2],
    ]);
    await advance(500);
    expect(strokes()).toHaveLength(1);
  });

  it('applies another window’s strokes in the hub’s order, never recorded for undo, and reads the board again when one is missing', async () => {
    hub.by = { kind: 'elsewhere', device: 'tablet-1' };
    await open();
    fake.captures = [];
    event({ t: 'stroke', seq: 1, elements: [{ id: 'theirs', type: 'line', version: 1 }] });
    event({ t: 'stroke', seq: 1, elements: [{ id: 'dup', type: 'line', version: 1 }] });
    expect(fake.editor!.elements().map((el) => el.id)).toEqual(['e1', 'theirs']);
    expect(fake.captures).toEqual(['NEVER']);
    // A gap: the window reads the board as the hub has it now.
    hub.seq = 3;
    hub.board = record({
      data: {
        elements: [
          { id: 'e1', version: 1 },
          { id: 'theirs', version: 1 },
          { id: 'later', version: 1 },
        ],
      },
    });
    event({ t: 'stroke', seq: 3, elements: [{ id: 'later', version: 1 }] });
    await settle();
    expect(hub.reads).toBe(2);
    expect(fake.editor!.elements().map((el) => el.id)).toEqual(['e1', 'theirs', 'later']);
    expect(fake.captures.every((c) => c === 'NEVER')).toBe(true);
    expect(fake.historyClears).toBe(0);
  });

  it('shows the board in view mode while another device draws, names it, and draws here on request', async () => {
    hub.by = { kind: 'elsewhere', device: 'tablet-1' };
    hub.grant = false;
    await open();
    expect(fake.editor!.viewMode()).toBe(true);
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(header()).toBe(t('whiteboard.drawing', { name: 'Studio Tablet' }));
    });
    // Nothing here mentions a lock; a view-only canvas sends nothing.
    expect(ui.host.textContent?.toLowerCase()).not.toContain('lock');
    act(() => fake.editor!.draw({ id: 'sneaky' }));
    await advance(100);
    expect(strokes()).toEqual([]);
    // Shown as the hub has it again.
    expect(fake.editor!.elements().map((el) => el.id)).toEqual(['e1']);

    const drawHere = ui.host.querySelector<HTMLButtonElement>('[data-action="whiteboard.drawHere"]')!;
    await act(async () => drawHere.click());
    expect(hub.sent.at(-1)).toEqual({ t: 'whiteboard.take', board: 'board-1' });
    expect(header()).toBe(t('whiteboard.taking'));
    event({ t: 'claim', granted: true, seq: 0 });
    await settle();
    expect(fake.editor!.viewMode()).toBe(false);
    expect(header()).toBe('');
    act(() => fake.editor!.draw({ id: 'mine' }));
    await advance(50);
    expect(strokes()).toEqual([
      { t: 'whiteboard.stroke', board: 'board-1', n: expect.any(Number), elements: [{ id: 'mine', version: 1, versionNonce: 1 }] },
    ]);

    // The hub's own computer has no pairing: it is named so.
    event({ t: 'drawing', by: { kind: 'elsewhere' }, seq: 1 });
    await settle();
    expect(header()).toBe(t('whiteboard.drawing', { name: t('whiteboard.drawer.hubComputer') }));
    expect(fake.editor!.viewMode()).toBe(true);
  });

  it('keeps what is drawn while its claim waits, and takes it back when the hub refuses: the board as it is, the undo history forgotten, no question', async () => {
    hub.by = { kind: 'here' };
    hub.grant = false;
    await open();
    expect(fake.editor!.viewMode()).toBe(false);
    act(() => fake.editor!.draw({ id: 'refused' }));
    await advance(50);
    expect(sentTypes()).toEqual(['whiteboard.open', 'whiteboard.claim']);
    // Another window of this device drew meanwhile.
    hub.seq = 1;
    hub.board = record({
      data: {
        elements: [
          { id: 'e1', version: 1 },
          { id: 'other', version: 1 },
        ],
      },
    });
    event({ t: 'claim', granted: false });
    await settle();
    expect(fake.editor!.elements().map((el) => el.id)).toEqual(['e1', 'other']);
    expect(fake.historyClears).toBe(1);
    expect(ui.host.querySelector('[data-whiteboard-discarded]')).toBeNull();
    expect(allUnsaved()).toEqual([]);
    expect(sentTypes()).toEqual(['whiteboard.open', 'whiteboard.claim', 'whiteboard.open']);
  });

  it('asks about strokes on closing only once the hub’s acknowledgement is overdue, shows the board view only meanwhile, and stops when it comes', async () => {
    await open();
    act(() => fake.editor!.draw({ id: 'e2' }));
    await advance(50);
    expect(strokes()).toHaveLength(1);
    // Within the time the hub takes to store it: nothing to ask.
    await advance(ACK_OVERDUE_MS - 200);
    expect(getUnsaved('local', 'view:v0')).toBeUndefined();
    expect(fake.editor!.viewMode()).toBe(false);
    await advance(400);
    const guard = getUnsaved('local', 'view:v0');
    expect(guard).toMatchObject({ name: 'Board', resource: 'whiteboard://board-1' });
    // The hub does not store what is drawn: nothing more is drawn until it does, and the pane says so.
    expect(fake.editor!.viewMode()).toBe(true);
    expect(header()).toBe(t('whiteboard.unsaved'));
    act(() => fake.editor!.draw({ id: 'meanwhile' }));
    await advance(100);
    expect(strokes()).toHaveLength(1);
    expect(fake.editor!.elements().map((el) => el.id)).toEqual(['e1', 'e2']);
    // Its save waits for the acknowledgement.
    let saved: boolean | undefined;
    void guard!.save().then((ok) => (saved = ok));
    await settle();
    expect(saved).toBeUndefined();
    event({ t: 'saved', n: strokes()[0].n, version: 2 });
    await settle();
    expect(saved).toBe(true);
    expect(getUnsaved('local', 'view:v0')).toBeUndefined();
    expect(fake.editor!.viewMode()).toBe(false);
    expect(header()).toBe('');

    // A pane closed before the acknowledgement: the window keeps the strokes and asks.
    act(() => fake.editor!.draw({ id: 'e3' }));
    await advance(50);
    ui.unmount();
    expect(hub.sent.at(-1)).toEqual({ t: 'whiteboard.close', board: 'board-1' });
    await advance(ACK_OVERDUE_MS);
    expect(allUnsaved().map((u) => u.guard.resource)).toEqual(['whiteboard://board-1']);
    event({ t: 'saved', n: strokes().at(-1)!.n, version: 3 });
    expect(allUnsaved()).toEqual([]);
  });

  it('shows a failed read in the pane with Retry, which reads again and writes nothing, and goes once a read succeeds', async () => {
    const toast = vi.spyOn(useStore.getState(), 'toast');
    hub.read = 'error';
    await open();
    const failed = () => ui.host.querySelector('[data-whiteboard-failed]');
    expect(failed()?.textContent).toContain(t('whiteboard.readFailed'));
    expect(ui.host.querySelector('[data-whiteboard-not-found]')).toBeNull();
    expect(toast).not.toHaveBeenCalled();

    hub.read = 'network';
    await act(async () => failed()!.querySelector('button')!.click());
    await settle();
    expect(failed()).not.toBeNull();
    hub.read = 'ok';
    await act(async () => failed()!.querySelector('button')!.click());
    await settle();
    expect(failed()).toBeNull();
    expect(ui.host.querySelector('.fake-excalidraw')).not.toBeNull();
    expect(hub.reads).toBe(3);
    expect(sentTypes()).toEqual(['whiteboard.open', 'whiteboard.open', 'whiteboard.open']);

    // After a reconnect, a failed read again: shown, retried, gone.
    act(() => useStore.setState({ connected: false }));
    expect(header()).toBe(t('whiteboard.offline'));
    expect(fake.editor!.viewMode()).toBe(true);
    hub.read = 'error';
    act(() => useStore.setState({ connected: true }));
    await settle();
    expect(failed()).not.toBeNull();
    hub.read = 'ok';
    await act(async () => failed()!.querySelector('button')!.click());
    await settle();
    expect(failed()).toBeNull();
    expect(fake.editor!.viewMode()).toBe(false);
    expect(strokes()).toEqual([]);
  });

  it('shows a deleted board as not found, open or opened later, with nothing left to save; only the hub saying so counts', async () => {
    await open();
    act(() => fake.editor!.draw({ id: 'gone-with-it' }));
    await advance(50);
    await advance(ACK_OVERDUE_MS);
    expect(allUnsaved()).toHaveLength(1);
    event({ t: 'gone' });
    await settle();
    expect(ui.host.querySelector('[data-whiteboard-not-found]')).not.toBeNull();
    expect(ui.host.querySelector('.fake-excalidraw')).toBeNull();
    expect(allUnsaved()).toEqual([]);
    ui.unmount();
    dropBoards();

    // Opened later: the hub answers that it has no such board.
    hub.read = 'missing';
    await open();
    expect(ui.host.querySelector('[data-whiteboard-not-found]')).not.toBeNull();
    expect(allUnsaved()).toEqual([]);
    ui.unmount();
    dropBoards();

    // A failure to read is not a deletion.
    hub.read = 'error';
    await open();
    expect(ui.host.querySelector('[data-whiteboard-not-found]')).toBeNull();
    expect(ui.host.querySelector('[data-whiteboard-failed]')).not.toBeNull();
    ui.unmount();
    dropBoards();

    // The hub's broadcast of a deletion ends an open board too.
    hub.read = 'ok';
    await open();
    act(() => applyWhiteboardMessage({ t: 'changed', kind: 'deleted', boardId: 'board-1' }));
    await settle();
    expect(ui.host.querySelector('[data-whiteboard-not-found]')).not.toBeNull();
  });

  it('views the board while offline, sends what it drew after a reconnect when the board did not change, and says so when it did', async () => {
    await open();
    act(() => fake.editor!.draw({ id: 'sent' }));
    await advance(50);
    const sentN = strokes()[0].n as number;
    act(() => fake.editor!.draw({ id: 'unsent' }));
    act(() => useStore.setState({ connected: false }));
    expect(fake.editor!.viewMode()).toBe(true);
    expect(header()).toBe(t('whiteboard.offline'));

    // Back: the hub applied the first stroke; the window claims and sends the rest.
    hub.grant = false;
    hub.seq = 1;
    vi.mocked(conn.sendNow).mockImplementationOnce((msg: unknown) => {
      hub.sent.push(msg as Record<string, unknown>);
      queueMicrotask(() =>
        applyWhiteboardMessage({
          t: 'joined',
          board: 'board-1',
          at: { session: SESSION, seq: 1 },
          version: 1,
          by: { kind: 'nobody' },
          applied: sentN,
          stored: 0,
        }),
      );
    });
    act(() => useStore.setState({ connected: true }));
    await settle();
    expect(hub.sent.slice(-2).map((m) => m.t)).toEqual(['whiteboard.open', 'whiteboard.claim']);
    expect(header()).toBe(t('whiteboard.reconnecting'));
    event({ t: 'claim', granted: true, seq: 1, applied: sentN });
    await settle();
    expect(strokes().at(-1)).toMatchObject({ elements: [{ id: 'unsent' }] });
    const resentN = strokes().at(-1)!.n as number;
    expect(fake.editor!.viewMode()).toBe(false);
    expect(hub.reads).toBe(1);

    // Offline again; this time another window drew meanwhile.
    act(() => fake.editor!.draw({ id: 'lost' }));
    act(() => useStore.setState({ connected: false }));
    vi.mocked(conn.sendNow).mockImplementationOnce((msg: unknown) => {
      hub.sent.push(msg as Record<string, unknown>);
      queueMicrotask(() =>
        applyWhiteboardMessage({
          t: 'joined',
          board: 'board-1',
          at: { session: SESSION, seq: 4 },
          version: 2,
          by: { kind: 'nobody' },
          applied: resentN,
          stored: resentN,
        }),
      );
    });
    hub.seq = 4;
    hub.board = record({
      data: {
        elements: [
          { id: 'e1', version: 1 },
          { id: 'sent', version: 1 },
          { id: 'unsent', version: 1 },
          { id: 'theirs', version: 1 },
        ],
      },
    });
    act(() => useStore.setState({ connected: true }));
    await settle();
    event({ t: 'claim', granted: false });
    await settle();
    expect(fake.editor!.elements().map((el) => el.id)).toEqual(['e1', 'sent', 'unsent', 'theirs']);
    expect(ui.host.querySelector('[data-whiteboard-discarded]')?.textContent).toContain(t('whiteboard.discarded'));
    expect(fake.historyClears).toBe(1);
    expect(allUnsaved()).toEqual([]);
  });

  it('lets go for another device after its text editor committed what was typed, then shows the board view only', async () => {
    await open();
    act(() => fake.editor!.type('note', ''));
    const editor = ui.host.querySelector<HTMLTextAreaElement>('textarea.excalidraw-wysiwyg')!;
    editor.focus();
    editor.value = 'typed before the hand-over';
    // Typing is a shape being made: its strokes go at the slower pace.
    await advance(DRAWING_INTERVAL_MS + 20);
    expect(strokes()).toHaveLength(1);
    event({ t: 'release' });
    await advance(100);
    // The commit went with a last stroke, before letting go.
    expect(hub.sent.slice(-2)).toEqual([
      {
        t: 'whiteboard.stroke',
        board: 'board-1',
        n: expect.any(Number),
        elements: [{ id: 'note', type: 'text', text: 'typed before the hand-over', version: 2, versionNonce: 1 }],
      },
      { t: 'whiteboard.release', board: 'board-1' },
    ]);
    expect(fake.editor!.viewMode()).toBe(true);
    event({ t: 'drawing', by: { kind: 'elsewhere', device: 'tablet-1' }, seq: 2 });
    await settle();
    expect(fake.editor!.viewMode()).toBe(true);
    expect(ui.host.querySelector('[data-action="whiteboard.drawHere"]')).not.toBeNull();
  });

  it('lets go when the board loses focus, after sending what was drawn, and takes nothing back when the focus returns', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const show = (focused: boolean, shown = true) =>
      act(async () => {
        ui.draw(
          createElement(PluginBoundary, {
            plugin: 'Whiteboard',
            children: createElement(WhiteboardPane, {
              m: 'local',
              pane: 'view:v0',
              view: { id: 'v0', plugin: 'whiteboard', kind: 'board', boardId: hub.board.id },
              focused,
              shown,
            }),
          }),
        );
      });
    await show(true);
    await settle();
    act(() => fake.editor!.draw({ id: 'drawn' }));
    await advance(5);
    // Another pane takes the focus before the stroke went: it goes first, then the window lets go.
    await show(false);
    await advance(100);
    expect(hub.sent.slice(1).map((m) => m.t)).toEqual(['whiteboard.claim', 'whiteboard.stroke', 'whiteboard.release']);
    expect(fake.editor!.viewMode()).toBe(false);
    event({ t: 'drawing', by: { kind: 'nobody' }, seq: 1 });

    // Back in focus: nothing is claimed until something is drawn.
    await show(true);
    await advance(100);
    expect(hub.sent.at(-1)?.t).toBe('whiteboard.release');
    act(() => fake.editor!.draw({ id: 'again' }));
    await advance(50);
    expect(hub.sent.slice(-2)).toEqual([
      { t: 'whiteboard.claim', board: 'board-1', at: { session: SESSION, seq: 1 }, version: 1 },
      { t: 'whiteboard.stroke', board: 'board-1', n: expect.any(Number), elements: [{ id: 'again', version: 1, versionNonce: 1 }] },
    ]);

    // Another window or app takes the focus: the same.
    vi.mocked(document.hasFocus).mockReturnValue(false);
    await act(async () => void window.dispatchEvent(new Event('blur')));
    await advance(100);
    expect(hub.sent.at(-1)).toEqual({ t: 'whiteboard.release', board: 'board-1' });
    // A tab switch keeps the pane mounted but hidden: the same again once it draws.
    vi.mocked(document.hasFocus).mockReturnValue(true);
    await act(async () => void window.dispatchEvent(new Event('focus')));
    act(() => fake.editor!.draw({ id: 'third' }));
    await advance(50);
    const sent = hub.sent.length;
    await show(true, false);
    await advance(100);
    expect(hub.sent.slice(sent).map((m) => m.t)).toEqual(['whiteboard.release']);
  });

  it('sends a shape being drawn at most every DRAWING_INTERVAL_MS, and at once when the pointer lifts', async () => {
    await open();
    act(() => fake.editor!.press(true));
    act(() => fake.editor!.draw({ id: 'line', type: 'freedraw', points: [[0, 0]] }));
    for (let i = 1; i <= 30; i++) {
      act(() => fake.editor!.draw({ id: `p${i}`, type: 'freedraw' }));
      await advance(10);
    }
    // 300 ms of moves at every frame: a few strokes, not thirty.
    expect(strokes().length).toBeGreaterThanOrEqual(2);
    expect(strokes().length).toBeLessThanOrEqual(Math.ceil(300 / DRAWING_INTERVAL_MS) + 1);
    // The last point, then the pointer lifts: it goes at once.
    act(() => fake.editor!.draw({ id: 'last', type: 'freedraw' }));
    const before = strokes().length;
    act(() => fake.editor!.press(false));
    expect(strokes().length).toBe(before + 1);
    expect((strokes().at(-1)!.elements as Shape[]).map((el) => el.id)).toContain('last');
  });

  it('follows the theme and the UI’s language without sending anything', async () => {
    useSystemAppearance.setState({ dark: false });
    await open();
    expect(ui.host.querySelector('.fake-excalidraw')?.getAttribute('data-theme')).toBe('light');
    await act(async () => usePrefs.setState((s) => ({ prefs: { ...s.prefs, theme: 'dark' } })));
    expect(ui.host.querySelector('.fake-excalidraw')?.getAttribute('data-theme')).toBe('dark');
    await advance(500);
    expect(strokes()).toEqual([]);
    ui.unmount();
    dropBoards();
    try {
      setLocale('zh-CN');
      await open();
      expect(ui.host.querySelector('.fake-excalidraw')?.getAttribute('data-lang')).toBe('zh-CN');
    } finally {
      setLocale('en');
    }
  });

  /** Presses the save chord (Cmd+S on macOS, Ctrl+S elsewhere) on `target`. */
  function pressSave(target: Element, o: { shift?: boolean } = {}): KeyboardEvent {
    const ev = new KeyboardEvent('keydown', {
      key: o.shift ? 'S' : 's',
      code: 'KeyS',
      metaKey: isMac,
      ctrlKey: !isMac,
      shiftKey: !!o.shift,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      target.dispatchEvent(ev);
    });
    return ev;
  }

  it('turns Excalidraw’s save to the opened file off', async () => {
    await open();
    const editor = ui.host.querySelector('.fake-excalidraw')!;
    // The other system's modifier, which the wrapper leaves alone and Excalidraw (CtrlOrCmd) takes:
    // its save to the opened file is off.
    const ev = new KeyboardEvent('keydown', { key: 's', metaKey: !isMac, ctrlKey: isMac, bubbles: true, cancelable: true });
    act(() => {
      editor.dispatchEvent(ev);
    });
    expect(fake.fileSaves).toBe(0);
    expect(ev.defaultPrevented).toBe(false);
  });

  it('sends what is drawn at once on Cmd/Ctrl+S, with Shift too and in its text editor, which Excalidraw and the browser never see', async () => {
    await open();
    const editor = ui.host.querySelector('.fake-excalidraw')!;
    act(() => fake.editor!.draw({ id: 'e2', type: 'ellipse' }));
    await act(async () => {});
    const ev = pressSave(editor);
    expect(ev.defaultPrevented).toBe(true);
    expect(strokes()).toHaveLength(1);
    expect(pressSave(editor, { shift: true }).defaultPrevented).toBe(true);
    expect(pressSave(ui.host.querySelector('.fake-wysiwyg')!).defaultPrevented).toBe(true);
    expect([fake.fileSaves, fake.diskSaves]).toEqual([0, 0]);
    await advance(200);
    expect(strokes()).toHaveLength(1);
    expect(crashed()).toBeUndefined();
  });
  /** Shows the board in these panes of the window (each focused, shown or not), as the layout puts them. */
  async function show(...views: Array<{ i?: number; focused?: boolean; shown?: boolean }>): Promise<void> {
    await act(async () => {
      ui.draw(
        views.map(({ i = 0, focused = true, shown = true }) =>
          createElement(PluginBoundary, {
            key: i,
            plugin: 'Whiteboard',
            children: createElement(WhiteboardPane, {
              m: 'local',
              pane: `view:v${i}`,
              view: { id: `v${i}`, plugin: 'whiteboard', kind: 'board', boardId: hub.board.id },
              focused,
              shown,
            }),
          }),
        ),
      );
    });
    await settle();
  }

  /** The window has the focus (focus and blur events say when it changes). */
  function windowFocused(): void {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  }

  const image = (id: string) => ({ id, mimeType: 'image/png', dataURL: `data:image/png;base64,${id}`, created: 1 });
  const notice = () => ui.host.querySelector('[data-whiteboard-discarded]')?.textContent ?? undefined;
  const reconnect = async () => {
    act(() => useStore.setState({ connected: false }));
    act(() => useStore.setState({ connected: true }));
    await settle();
  };

  it('carries on after the hub started again, by the stored version it knows, also with strokes a reconnect had found applied', async () => {
    await open();
    act(() => fake.editor!.draw({ id: 'stored' }));
    await advance(50);
    event({ t: 'saved', n: strokes()[0].n, version: 2 });
    act(() => fake.editor!.draw({ id: 'applied' }));
    await advance(50);
    const applied = strokes().at(-1)!.n as number;
    // Back within the session: the hub has applied the stroke, not stored it.
    hub.seq = 2;
    hub.board = record({
      version: 2,
      data: {
        elements: [
          { id: 'e1', version: 1 },
          { id: 'stored', version: 1 },
          { id: 'applied', version: 1 },
        ],
      },
    });
    hub.own = { applied, stored: applied - 1 };
    await reconnect();
    expect(strokes()).toHaveLength(2);

    // The hub starts again, without the stroke it had not stored.
    hub.session = 's2';
    hub.seq = 0;
    hub.own = undefined;
    hub.grant = false;
    await reconnect();
    expect(hub.sent.at(-1)).toEqual({ t: 'whiteboard.claim', board: 'board-1', at: { session: SESSION, seq: 2 }, version: 2 });
    event({ t: 'claim', granted: true, seq: 0 });
    await settle();
    expect(strokes().at(-1)).toMatchObject({ elements: [{ id: 'applied' }] });
    event({ t: 'saved', n: strokes().at(-1)!.n, version: 3 });
    await advance(ACK_OVERDUE_MS);
    expect(notice()).toBeUndefined();
    expect(allUnsaved()).toEqual([]);
  });

  it('gets the acknowledgement of what it draws after opening the board again while another window keeps it open', async () => {
    await open();
    act(() => fake.editor!.draw({ id: 'first' }));
    await advance(50);
    const first = strokes()[0].n as number;
    event({ t: 'saved', n: first, version: 2 });
    ui.unmount();
    expect(hub.sent.at(-1)?.t).toBe('whiteboard.close');
    // The session stays open: it knows this window's strokes up to `first`.
    hub.own = { applied: first, stored: first };
    await open();
    act(() => fake.editor!.draw({ id: 'second' }));
    await advance(50);
    const second = strokes().at(-1)!.n as number;
    // The hub acknowledges strokes it has not stored yet.
    expect(second).toBeGreaterThan(first);
    event({ t: 'saved', n: second, version: 3 });
    await advance(ACK_OVERDUE_MS);
    expect(allUnsaved()).toEqual([]);
  });

  it('says so when drawing moved on before it sent what it drew (another window’s wait for it ran out)', async () => {
    await open();
    act(() => fake.editor!.draw({ id: 'sent' }));
    await advance(50);
    act(() => fake.editor!.draw({ id: 'unsent' }));
    hub.seq = 1;
    hub.own = { applied: strokes()[0].n as number, stored: 0 };
    hub.board = record({
      data: {
        elements: [
          { id: 'e1', version: 1 },
          { id: 'sent', version: 1, versionNonce: 1 },
        ],
      },
    });
    event({ t: 'drawing', by: { kind: 'here' }, seq: 1 });
    await settle();
    expect(notice()).toContain(t('whiteboard.discarded'));
    expect(fake.editor!.elements().map((el) => el.id)).toEqual(['e1', 'sent']);
  });

  it('lets go once a claim is answered when the focus left meanwhile: after Draw Here, and after a reconnect', async () => {
    windowFocused();
    hub.by = { kind: 'elsewhere', device: 'tablet-1' };
    hub.grant = false;
    await show({ focused: true });
    await act(async () => ui.host.querySelector<HTMLButtonElement>('[data-action="whiteboard.drawHere"]')!.click());
    expect(hub.sent.at(-1)?.t).toBe('whiteboard.take');
    await show({ focused: false });
    event({ t: 'claim', granted: true, seq: 0 });
    await advance(100);
    expect(hub.sent.at(-1)?.t).toBe('whiteboard.release');

    // Drawn in focus, then out of reach and out of focus: back, it sends what the hub lacks and lets go.
    event({ t: 'drawing', by: { kind: 'nobody' }, seq: 0 });
    await show({ focused: true });
    act(() => fake.editor!.draw({ id: 'mine' }));
    event({ t: 'claim', granted: true, seq: 0 });
    await advance(50);
    act(() => useStore.setState({ connected: false }));
    await show({ focused: false });
    act(() => useStore.setState({ connected: true }));
    await settle();
    expect(hub.sent.at(-1)?.t).toBe('whiteboard.claim');
    event({ t: 'claim', granted: true, seq: 0 });
    await advance(100);
    expect(hub.sent.slice(-2).map((m) => m.t)).toEqual(['whiteboard.stroke', 'whiteboard.release']);
  });

  it('lets go when the focused pane of the board closes and another pane of it stays', async () => {
    windowFocused();
    await show({ i: 0, focused: true }, { i: 1, focused: false });
    act(() => fake.editors[0].draw({ id: 'mine' }));
    await advance(50);
    expect(sentTypes()).toEqual(['whiteboard.open', 'whiteboard.claim', 'whiteboard.stroke']);
    await show({ i: 1, focused: false });
    await advance(100);
    expect(hub.sent.at(-1)?.t).toBe('whiteboard.release');
  });

  it('lets go once a drag that goes on after the focus left ends, without claiming again', async () => {
    windowFocused();
    await show({ focused: true });
    act(() => fake.editor!.press(true));
    act(() => fake.editor!.nudge());
    await advance(50);
    await show({ focused: false });
    act(() => fake.editor!.nudge());
    await advance(200);
    act(() => fake.editor!.nudge());
    await advance(200);
    expect(sentTypes()).not.toContain('whiteboard.release');
    act(() => fake.editor!.press(false));
    await advance(100);
    expect(sentTypes().filter((x) => x === 'whiteboard.claim')).toHaveLength(1);
    expect(sentTypes().filter((x) => x === 'whiteboard.release')).toHaveLength(1);
    expect(strokes().at(-1)).toMatchObject({ elements: [{ id: 'e1', x: 30 }] });
    expect(hub.sent.at(-1)?.t).toBe('whiteboard.release');
  });

  it('sends an image as soon as it is drawn, and lets go or stops showing the board only once it reached the hub', async () => {
    windowFocused();
    hub.put = 'hold';
    await show({ focused: true });
    act(() => fake.editor!.image('pic', image('img-1')));
    await advance(50);
    expect(hub.puts).toEqual(['img-1']);
    // The element waits for its image.
    expect(strokes()).toEqual([]);
    await show({ focused: false });
    await advance(200);
    expect(sentTypes()).not.toContain('whiteboard.release');
    await act(async () => hub.uploads.shift()!(true));
    await advance(100);
    expect(hub.sent.slice(-2).map((m) => m.t)).toEqual(['whiteboard.stroke', 'whiteboard.release']);
    expect(strokes().at(-1)).toMatchObject({ elements: [{ id: 'pic', fileId: 'img-1' }] });

    // The last pane closes while an image goes up: its stroke before the window stops showing the board.
    await show({ focused: true });
    act(() => fake.editor!.image('pic2', image('img-2')));
    await advance(50);
    ui.unmount();
    expect(sentTypes()).not.toContain('whiteboard.close');
    await act(async () => hub.uploads.shift()!(true));
    await settle();
    expect(hub.sent.slice(-2).map((m) => m.t)).toEqual(['whiteboard.stroke', 'whiteboard.close']);
    expect(strokes().at(-1)).toMatchObject({ elements: [{ id: 'pic2', fileId: 'img-2' }] });
  });

  it('takes back only the image whose upload failed, and says so when it was too large', async () => {
    hub.put = 'hold';
    await open();
    act(() => fake.editor!.image('pic', image('img-1')));
    act(() => fake.editor!.draw({ id: 'beside' }));
    await advance(50);
    expect(strokes()).toEqual([expect.objectContaining({ elements: [expect.objectContaining({ id: 'beside' })] })]);
    hub.put = 'too_large';
    await act(async () => hub.uploads.shift()!(false));
    await settle();
    expect(fake.editor!.elements().map((el) => el.id)).toEqual(['e1', 'beside']);
    expect(ui.host.querySelector('[data-whiteboard-too-large]')).not.toBeNull();
    act(() => fake.editor!.draw({ id: 'after' }));
    await advance(50);
    expect(strokes().at(-1)).toMatchObject({ elements: [{ id: 'after' }] });
    expect(sentTypes().filter((x) => x === 'whiteboard.open')).toHaveLength(1);
  });

  it('fetches the images of strokes that arrived while the board was read', async () => {
    hub.read = 'hold';
    hub.by = { kind: 'elsewhere', device: 'tablet-1' };
    await show({ focused: false });
    event({ t: 'stroke', seq: 1, elements: [{ id: 'theirs', type: 'image', fileId: 'img-9', version: 1 }] });
    await act(async () => hub.held.shift()!());
    await settle();
    expect(hub.gets).toEqual(['img-9']);
  });

  it('does nothing more once dropped: neither a failed upload nor letting go sends anything', async () => {
    windowFocused();
    hub.put = 'hold';
    await show({ focused: true });
    act(() => fake.editor!.image('pic', image('img-1')));
    act(() => fake.editor!.draw({ id: 'mine' }));
    await advance(50);
    await show({ focused: false });
    dropBoards();
    const sent = hub.sent.length;
    await act(async () => hub.uploads.shift()!(false));
    await advance(200);
    expect(hub.sent.slice(sent)).toEqual([]);
  });

  it('stops showing the board on the hub when its last pane closes while it is read', async () => {
    hub.read = 'hold';
    await show({ focused: false });
    expect(sentTypes()).toEqual(['whiteboard.open']);
    ui.unmount();
    expect(sentTypes()).toEqual(['whiteboard.open', 'whiteboard.close']);
  });

  it('sends what was drawn when the window closes, which unmounts nothing', async () => {
    await open();
    act(() => fake.editor!.draw({ id: 'a' }));
    await advance(50);
    act(() => fake.editor!.draw({ id: 'b' }));
    const before = strokes().length;
    act(() => void window.dispatchEvent(new Event('pagehide')));
    expect(strokes()).toHaveLength(before + 1);
    expect(strokes().at(-1)).toMatchObject({ elements: [{ id: 'b' }] });
  });

  it('shows the strokes that arrive while a canvas mounts, once it reports its scene', async () => {
    hub.by = { kind: 'elsewhere', device: 'tablet-1' };
    fake.onMount = () => {
      fake.onMount = undefined;
      applyWhiteboardMessage({ t: 'stroke', board: hub.board.id, seq: 1, elements: [{ id: 'during', version: 1 }] });
    };
    await open();
    expect(fake.editor!.elements().map((el) => el.id)).toEqual(['e1', 'during']);
  });

  it('shows the board as the hub has it now after Retry of a read that failed', async () => {
    await open();
    act(() => useStore.setState({ connected: false }));
    hub.read = 'error';
    act(() => useStore.setState({ connected: true }));
    await settle();
    expect(ui.host.querySelector('.fake-excalidraw')).toBeNull();
    hub.read = 'ok';
    hub.seq = 1;
    hub.board = record({
      data: {
        elements: [
          { id: 'e1', version: 1 },
          { id: 'later', version: 1 },
        ],
      },
    });
    await act(async () => ui.host.querySelector<HTMLButtonElement>('[data-whiteboard-failed] button')!.click());
    await settle();
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(fake.editor?.elements().map((el) => el.id)).toEqual(['e1', 'later']);
    });
  });

  it('sends every scene setting, so one set back to its default replaces what the board had', async () => {
    await open();
    act(() => fake.editor!.set('gridModeEnabled', true));
    await advance(50);
    expect(strokes().at(-1)!.appState).toMatchObject({ gridModeEnabled: true });
    act(() => fake.editor!.set('gridModeEnabled', false));
    await advance(50);
    expect(strokes().at(-1)!.appState).toEqual({
      viewBackgroundColor: '#ffffff',
      gridSize: 20,
      gridStep: 5,
      gridModeEnabled: false,
      objectsSnapModeEnabled: false,
    });
  });

  it('deletes what a replaced scene (a file opened or dropped) no longer has, here and on the hub', async () => {
    await open(2);
    const [a, b] = fake.editors;
    act(() => a.load([{ id: 'B', type: 'rectangle', version: 1, versionNonce: 3 }]));
    await advance(50);
    expect(strokes().at(-1)!.elements).toEqual([
      { id: 'B', type: 'rectangle', version: 1, versionNonce: 3 },
      expect.objectContaining({ id: 'e1', isDeleted: true, version: 2 }),
    ]);
    expect(b.elements().find((el) => el.id === 'e1')).toMatchObject({ isDeleted: true, version: 2 });
    // Its own canvas keeps the deleted copy, from which an undo goes on (a later version).
    expect(a.elements().find((el) => el.id === 'e1')).toMatchObject({ isDeleted: true, version: 2 });
    expect(strokes()).toHaveLength(1);
  });

  it('reads the board again rather than keep every stroke while a read does not come', async () => {
    hub.read = 'hold';
    await show({ focused: false });
    act(() => {
      for (let seq = 1; seq <= 1001; seq++)
        applyWhiteboardMessage({ t: 'stroke', board: hub.board.id, seq, elements: [{ id: `s${seq}`, version: 1 }] });
    });
    await settle();
    expect(sentTypes()).toEqual(['whiteboard.open', 'whiteboard.open']);
  });

  it('lets go on focus loss during an unfinished multi-point line, waiting only while the pointer is down', async () => {
    windowFocused();
    await show({ focused: true });
    // Click-by-click multi-point line: pointer lifted between points while
    // Excalidraw still holds multiElement and newElement in appState.
    act(() => fake.editor!.multiLine('l1', [[0, 0]], true));
    await advance(50);
    act(() =>
      fake.editor!.multiLine(
        'l1',
        [
          [0, 0],
          [20, 10],
        ],
        false,
      ),
    );
    // Focus leaves before the line is finished and before DRAWING_INTERVAL_MS elapses.
    await advance(5);
    await show({ focused: false });
    await advance(100);
    expect(hub.sent.slice(-2)).toEqual([
      {
        t: 'whiteboard.stroke',
        board: 'board-1',
        n: expect.any(Number),
        elements: [
          expect.objectContaining({
            id: 'l1',
            points: [
              [0, 0],
              [20, 10],
            ],
            version: 2,
          }),
        ],
      },
      { t: 'whiteboard.release', board: 'board-1' },
    ]);
    expect(notice()).toBeUndefined();

    // Pointer held down while focus leaves: waits until pointer lifts even if multiElement stays set.
    event({ t: 'drawing', by: { kind: 'nobody' }, seq: 2 });
    await show({ focused: true });
    act(() =>
      fake.editor!.multiLine(
        'l1',
        [
          [0, 0],
          [20, 10],
          [40, 0],
        ],
        true,
      ),
    );
    await advance(50);
    const beforeBlur = hub.sent.length;
    vi.mocked(document.hasFocus).mockReturnValue(false);
    await act(async () => void window.dispatchEvent(new Event('blur')));
    await advance(200);
    expect(hub.sent.slice(beforeBlur).map((m) => m.t)).not.toContain('whiteboard.release');
    // Pointer lifts (multiElement still active): flushes and releases without waiting further.
    act(() =>
      fake.editor!.multiLine(
        'l1',
        [
          [0, 0],
          [20, 10],
          [40, 20],
        ],
        false,
      ),
    );
    await advance(100);
    expect(hub.sent.slice(-2).map((m) => m.t)).toEqual(['whiteboard.stroke', 'whiteboard.release']);
    expect(strokes().at(-1)).toMatchObject({
      elements: [
        expect.objectContaining({
          id: 'l1',
          points: [
            [0, 0],
            [20, 10],
            [40, 20],
          ],
          version: 4,
        }),
      ],
    });
  });

  it('keeps waiting for a held pointer when a second pane of the same board mirrors its edit', async () => {
    windowFocused();
    await show({ i: 0, focused: true }, { i: 1, focused: false });
    const [a] = fake.editors;
    act(() => a.press(true));
    act(() => a.nudge());
    await advance(50);
    const beforeBlur = hub.sent.length;
    vi.mocked(document.hasFocus).mockReturnValue(false);
    await act(async () => void window.dispatchEvent(new Event('blur')));
    await advance(200);
    expect(hub.sent.slice(beforeBlur).map((m) => m.t)).not.toContain('whiteboard.release');
    act(() => a.press(false));
    await advance(100);
    expect(hub.sent.at(-1)).toEqual({ t: 'whiteboard.release', board: 'board-1' });
  });

  it('adopts a broadcast stored version only while reading or ready, never before joined arrives on reconnect', async () => {
    await open();
    // Local unsent edit to e1 before going offline (known version is 1).
    act(() => fake.editor!.nudge());
    act(() => useStore.setState({ connected: false }));

    // Reconnect: hold the hub's joined answer so we stay in `joining`.
    hub.grant = false;
    vi.mocked(conn.sendNow).mockImplementationOnce((msg: unknown) => {
      hub.sent.push(msg as Record<string, unknown>);
    });
    act(() => useStore.setState({ connected: true }));
    expect(hub.sent.at(-1)?.t).toBe('whiteboard.open');

    // Another window's save broadcast arrives before the hub processes our open.
    act(() => applyWhiteboardMessage({ t: 'changed', kind: 'updated', boardId: 'board-1', version: 2, updatedAt: 2000 }));

    // The earlier session ends and a fresh session starts at version 2.
    hub.session = 's2';
    hub.seq = 0;
    hub.board = record({ version: 2, data: { elements: [{ id: 'e1', type: 'rectangle', x: 99, version: 2, versionNonce: 9 }] } });
    event({ t: 'joined', at: { session: 's2', seq: 0 }, version: 2, by: { kind: 'nobody' } });
    await settle();
    // Claim must carry version 1 (not the unseen broadcast version 2), so the hub rejects stale resume.
    expect(hub.sent.at(-1)).toEqual({ t: 'whiteboard.claim', board: 'board-1', at: { session: SESSION, seq: 0 }, version: 1 });

    // A broadcast arriving while still resuming (waiting on claim) is ignored as well.
    act(() => applyWhiteboardMessage({ t: 'changed', kind: 'updated', boardId: 'board-1', version: 3, updatedAt: 3000 }));
    act(() => useStore.setState({ connected: false }));
    hub.session = 's3';
    act(() => useStore.setState({ connected: true }));
    await settle();
    expect(hub.sent.at(-1)).toEqual({ t: 'whiteboard.claim', board: 'board-1', at: { session: SESSION, seq: 0 }, version: 1 });

    // Hub refuses the stale resume: window reloads version 2 instead of overwriting e1.
    event({ t: 'claim', granted: false });
    await settle();
    expect(fake.editor!.elements()).toEqual([expect.objectContaining({ id: 'e1', x: 99, version: 2 })]);
    expect(notice()).toContain(t('whiteboard.discarded'));

    // While ready: a broadcast version IS adopted.
    act(() => applyWhiteboardMessage({ t: 'changed', kind: 'updated', boardId: 'board-1', version: 4, updatedAt: 4000 }));
    act(() => fake.editor!.draw({ id: 'after-ready' }));
    act(() => useStore.setState({ connected: false }));
    hub.session = 's4';
    hub.board = record({ version: 4 });
    act(() => useStore.setState({ connected: true }));
    await settle();
    expect(hub.sent.at(-1)).toEqual({ t: 'whiteboard.claim', board: 'board-1', at: { session: 's3', seq: 0 }, version: 4 });
    event({ t: 'claim', granted: true, seq: 0 });
    await settle();
    event({ t: 'saved', n: strokes().at(-1)!.n, version: 5 });

    // While reading (GET /boards/:id in flight after joined): a broadcast version IS adopted.
    ui.unmount();
    dropBoards();
    hub.read = 'hold';
    hub.session = 's5';
    hub.seq = 0;
    hub.board = record({ version: 5 });
    await show({ focused: true });
    act(() => applyWhiteboardMessage({ t: 'changed', kind: 'updated', boardId: 'board-1', version: 6, updatedAt: 6000 }));
    await act(async () => hub.held.shift()!());
    await settle();
    act(() => fake.editor!.draw({ id: 'after-reading' }));
    act(() => useStore.setState({ connected: false }));
    hub.read = 'ok';
    hub.session = 's6';
    act(() => useStore.setState({ connected: true }));
    await settle();
    expect(hub.sent.at(-1)).toEqual({ t: 'whiteboard.claim', board: 'board-1', at: { session: 's5', seq: 0 }, version: 6 });
  });
});
