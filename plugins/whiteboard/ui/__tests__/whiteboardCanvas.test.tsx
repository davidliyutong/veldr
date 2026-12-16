// @vitest-environment jsdom
//
// The whiteboard pane with its real Excalidraw wrapper (ExcalidrawCanvas) over
// a fake editor that keeps @excalidraw/excalidraw 0.18's contract where it
// matters to the pane: the exported Excalidraw is a React.memo comparing its
// props by identity (but initialData and UIOptions), its editor calls
// excalidrawAPI from its constructor and onChange from componentDidUpdate on
// every update once the scene has loaded (a pointer move too), it copies the
// elements it is given, changes an element in place bumping its version, and
// it takes a new theme prop into its state. A callback of a new identity on
// each render of the pane updated the editor, whose onChange set the pane's
// state again: React error #185. Its container's onKeyDown takes Cmd/Ctrl+S
// for its save to the file it opened (unless UIOptions turn saveToActiveFile
// off) and Cmd/Ctrl+Shift+S for its Save As to disk, and leaves the chord to
// the browser (Save Page) in its text editor. Its language follows the UI's.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';

const fake = vi.hoisted(() => ({
  /** Renders of the editor (its App component). */
  renders: 0,
  /** Calls of its onChange prop. */
  changes: 0,
  /** The mounted editor's user actions. */
  editor: undefined as
    | {
        draw(element: Record<string, unknown>): void;
        /** Moves the first element in place, as Excalidraw's mutateElement does. */
        nudge(): void;
        /** A pointer move: transient state only. */
        hover(): void;
      }
    | undefined,
  /** Scenes the pane serialized. */
  serialized: 0,
  /** Excalidraw's own saves the save chord ran: to the opened file, and Save As to disk. */
  fileSaves: 0,
  diskSaves: 0,
}));

vi.mock('@excalidraw/excalidraw/index.css', () => ({}));
vi.mock('../scene', async (importOriginal) => {
  const scene = await importOriginal<typeof import('../scene')>();
  return {
    ...scene,
    serializeScene: (...args: Parameters<typeof scene.serializeScene>) => {
      fake.serialized += 1;
      return scene.serializeScene(...args);
    },
  };
});
vi.mock('@excalidraw/excalidraw', async () => {
  const React = await import('react');
  type Props = Record<string, unknown> & {
    initialData?: {
      elements?: unknown[];
      appState?: Record<string, unknown>;
      files?: Record<string, unknown>;
    };
    theme?: string;
    langCode?: string;
    viewModeEnabled?: boolean;
    UIOptions?: { canvasActions?: Record<string, unknown> };
    excalidrawAPI?: (api: unknown) => void;
    onChange?: (elements: readonly unknown[], appState: Record<string, unknown>, files: Record<string, unknown>) => void;
  };
  interface State {
    isLoading: boolean;
    elements: unknown[];
    appState: Record<string, unknown>;
    files: Record<string, unknown>;
  }
  // What Excalidraw's appState always holds of the keys the pane saves.
  const defaults = { viewBackgroundColor: '#ffffff', gridSize: 20, gridStep: 5, gridModeEnabled: false, objectsSnapModeEnabled: false };

  class App extends React.Component<Props, State> {
    constructor(props: Props) {
      super(props);
      this.state = {
        isLoading: true,
        // restoreElementWithProperties normalizes a new shape's null bindings.
        elements: (props.initialData?.elements ?? []).map((el) => {
          const shape = { ...(el as Record<string, unknown>) };
          if (shape.boundElements === null) shape.boundElements = [];
          return shape;
        }),
        appState: { ...defaults, ...props.initialData?.appState, theme: props.theme, viewModeEnabled: !!props.viewModeEnabled },
        files: { ...props.initialData?.files },
      };
      props.excalidrawAPI?.({
        updateScene: (scene: { elements?: unknown[]; appState?: Record<string, unknown> }) =>
          this.setState((s) => ({
            elements: scene.elements ? [...scene.elements] : s.elements,
            appState: { ...s.appState, ...scene.appState },
          })),
        addFiles: (files: Array<{ id: string }>) =>
          this.setState((s) => ({ files: { ...s.files, ...Object.fromEntries(files.map((f) => [f.id, f])) } })),
      });
    }

    componentDidMount() {
      fake.editor = {
        draw: (element) => this.setState((s) => ({ elements: [...s.elements, { version: 1, versionNonce: 1, ...element }] })),
        nudge: () => {
          const el = this.state.elements[0] as Record<string, number>;
          el.x = (el.x ?? 0) + 10;
          el.version = (el.version ?? 1) + 1;
          el.versionNonce = (el.versionNonce ?? 0) + 7;
          this.setState({});
        },
        hover: () => this.setState((s) => ({ appState: { ...s.appState, cursorX: Number(s.appState.cursorX ?? 0) + 1 } })),
      };
      // The scene loads asynchronously (initializeScene).
      void Promise.resolve().then(() => this.setState({ isLoading: false }));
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
        this.props.onChange?.(this.state.elements, this.state.appState, this.state.files);
      }
    }

    componentWillUnmount() {
      fake.editor = undefined;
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

    render() {
      fake.renders += 1;
      return React.createElement(
        'div',
        {
          className: 'fake-excalidraw',
          tabIndex: 0,
          'data-theme': String(this.state.appState.theme),
          'data-lang': String(this.props.langCode),
          onKeyDown: this.onKeyDown,
        },
        // Its text editor (a textarea of its own over the canvas).
        React.createElement('textarea', { className: 'fake-wysiwyg' }),
      );
    }
  }

  // ExcalidrawBase hands App a new UIOptions object on every render.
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

  return { Excalidraw: React.memo(ExcalidrawBase, areEqual) };
});

import { useSystemAppearance } from '@host/appearance';
import { PluginBoundary } from '@host/pluginBoundary';
import { setLocale } from '../../../../renderer/src/i18n';
import { isMac } from '@workspace/input/keys';
import { usePrefs } from '@host/preferences';
import { useStore } from '../../../../renderer/src/state/store';
import { useTerms } from '../../../../renderer/src/state/terms';
import type { WhiteboardRecord, WhiteboardSummary } from '../api';
import { useWhiteboards } from '../state';
import { WhiteboardPane } from '../paneBody';

const DEBOUNCE = 200;
// A scene saved with every persistent appState key spelled out, Excalidraw's defaults.
const SAVED_APP_STATE = {
  viewBackgroundColor: '#ffffff',
  gridSize: 20,
  gridStep: 5,
  gridModeEnabled: false,
  objectsSnapModeEnabled: false,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function record(overrides: Partial<WhiteboardRecord> = {}): WhiteboardRecord {
  return {
    id: 'board-1',
    title: 'Board',
    version: 1,
    revision: overrides.version ?? 1,
    bindingsVersion: 1,
    bytes: 64,
    createdAt: 1000,
    updatedAt: 1000,
    workspaces: [],
    data: { elements: [{ id: 'e1', type: 'rectangle', version: 1, versionNonce: 1 }], appState: { ...SAVED_APP_STATE }, files: {} },
    ...overrides,
  };
}

function summary(r: WhiteboardRecord): WhiteboardSummary {
  const { data: _data, ...rest } = r;
  return rest;
}

describe('whiteboard pane over the Excalidraw editor', () => {
  const ui = withTestRoot();
  /** The hub: a save of another version than its own is refused (409). */
  let server: {
    board: WhiteboardRecord;
    puts: Array<{ version: number; data?: WhiteboardRecord['data'] }>;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    fake.renders = 0;
    fake.changes = 0;
    fake.serialized = 0;
    fake.fileSaves = 0;
    fake.diskSaves = 0;
    fake.editor = undefined;
    useWhiteboards.setState({
      boards: {},
      order: [],
      loaded: false,
      deleted: {},
      lastChange: {},
    });
    useStore.setState({ machines: {} });
    useTerms.setState({ machines: {} });
    usePrefs.setState((s) => ({ prefs: { ...s.prefs, theme: 'light' } }));
    server = { board: record(), puts: [] };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/p/whiteboard/boards') return jsonResponse({ boards: [summary(server.board)] });
        if (url !== `/api/p/whiteboard/boards/${server.board.id}`) return jsonResponse({ error: 'not_found' }, 404);
        if (method === 'GET') return jsonResponse(server.board);
        const body = JSON.parse(String(init?.body)) as {
          version: number;
          title?: string;
          data: WhiteboardRecord['data'];
        };
        // A scene save carries no title: a rename has a route of its own.
        expect(body.title).toBeUndefined();
        server.puts.push({ version: body.version, data: body.data });
        if (body.version !== server.board.version) {
          return jsonResponse(
            { error: 'version_conflict', message: 'version mismatch', version: server.board.version, updatedAt: 9999 },
            409,
          );
        }
        server.board = {
          ...server.board,
          version: body.version + 1,
          revision: server.board.revision + 1,
          data: body.data,
          updatedAt: server.board.updatedAt + 1,
        };
        return jsonResponse(summary(server.board));
      }),
    );
  });

  afterEach(() => {
    ui.unmount();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** Shows the board in `panes` panes, as that many clients would. */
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
              view: { id: `v${i}`, plugin: 'whiteboard', kind: 'board', boardId: 'board-1' },
              focused: i === 0,
              debounceMs: DEBOUNCE,
            }),
          }),
        ),
      );
    });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(ui.host.querySelectorAll('.fake-excalidraw, .plugin-error')).toHaveLength(panes);
    });
    // The scene loads after the editor mounts.
    await act(async () => {});
  }

  async function advance(ms: number): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  function crashed(): string | undefined {
    return ui.host.querySelector('.plugin-error')?.textContent ?? undefined;
  }

  const saveState = () => ui.host.querySelector('[data-save-state]')?.getAttribute('data-save-state');

  it('opens a saved board without an update loop and without saving it', async () => {
    await open();
    expect(crashed()).toBeUndefined();
    expect(ui.host.querySelector('.fake-excalidraw')).not.toBeNull();
    expect(saveState()).toBe('saved');
    expect(fake.changes).toBeGreaterThan(0);
    expect(fake.changes).toBeLessThan(5);

    await advance(DEBOUNCE * 3);
    expect(server.puts).toEqual([]);
    expect(crashed()).toBeUndefined();
  });

  it('keeps restored bindings clean and saves the first in-place edit', async () => {
    server.board = record({ data: { elements: [{ id: 'r', type: 'rectangle', boundElements: null, version: 1, versionNonce: 1 }] } });
    await open();
    act(() => fake.editor!.hover());
    await advance(DEBOUNCE);
    expect(server.puts).toEqual([]);
    expect(saveState()).toBe('saved');
    act(() => fake.editor!.nudge());
    await advance(DEBOUNCE);
    expect(server.puts).toHaveLength(1);
    expect(server.puts[0].data?.elements).toMatchObject([{ id: 'r', x: 10, boundElements: [] }]);
  });

  it('opens a board the hub just made as it is, in two clients at once: no save, no conflict', async () => {
    // Stored without appState: the editor reports its defaults for it.
    server.board = record({ data: { elements: [], appState: {}, files: {} } });
    await open(2);
    expect(crashed()).toBeUndefined();
    expect([...ui.host.querySelectorAll('[data-save-state]')].map((e) => e.getAttribute('data-save-state'))).toEqual(['saved', 'saved']);

    await advance(DEBOUNCE * 3);
    expect(server.puts).toEqual([]);
    expect(ui.host.querySelector('[data-whiteboard-conflict]')).toBeNull();
  });

  it('autosaves what is drawn in the editor once, and the pane rendering again leaves the editor alone', async () => {
    await open();
    act(() => fake.editor!.draw({ id: 'e2', type: 'ellipse' }));
    act(() => fake.editor!.draw({ id: 'e3', type: 'arrow' }));
    expect(crashed()).toBeUndefined();
    expect(saveState()).toBe('dirty');

    const renders = fake.renders;
    await advance(DEBOUNCE);
    expect(server.puts).toHaveLength(1);
    expect(server.puts[0].data?.elements).toEqual([
      { id: 'e1', type: 'rectangle', version: 1, versionNonce: 1 },
      { id: 'e2', type: 'ellipse', version: 1, versionNonce: 1 },
      { id: 'e3', type: 'arrow', version: 1, versionNonce: 1 },
    ]);
    expect(saveState()).toBe('saved');
    expect(ui.host.querySelector('[data-save-state]')?.textContent).toContain('v2');
    // The save rendered the pane (new version, bindings); the editor's props did not change.
    expect(fake.renders).toBe(renders);
    expect(crashed()).toBeUndefined();
  });

  it('serializes nothing for editor updates that change nothing saved, and saves an element changed in place', async () => {
    await open();
    const { changes, serialized } = fake;
    act(() => fake.editor!.hover());
    act(() => fake.editor!.hover());
    act(() => fake.editor!.hover());
    expect(fake.changes).toBe(changes + 3);
    expect(fake.serialized).toBe(serialized);
    expect(saveState()).toBe('saved');
    await advance(DEBOUNCE * 2);
    expect(server.puts).toEqual([]);

    // A move: Excalidraw mutates the element and bumps its version.
    act(() => fake.editor!.nudge());
    expect(fake.serialized).toBe(serialized + 1);
    expect(saveState()).toBe('dirty');
    // Pointer moves after it neither serialize again nor put the save off.
    await advance(DEBOUNCE / 2);
    act(() => fake.editor!.hover());
    await advance(DEBOUNCE / 2);
    expect(fake.serialized).toBe(serialized + 1);
    expect(server.puts).toEqual([
      { version: 1, data: { elements: [{ id: 'e1', type: 'rectangle', version: 2, versionNonce: 8, x: 10 }], appState: {}, files: {} } },
    ]);
    expect(saveState()).toBe('saved');
  });

  it('follows the theme without saving', async () => {
    useSystemAppearance.setState({ dark: false });
    await open();
    expect(ui.host.querySelector('.fake-excalidraw')?.getAttribute('data-theme')).toBe('light');

    await act(async () => usePrefs.setState((s) => ({ prefs: { ...s.prefs, theme: 'dark' } })));
    expect(crashed()).toBeUndefined();
    expect(ui.host.querySelector('.fake-excalidraw')?.getAttribute('data-theme')).toBe('dark');
    expect(saveState()).toBe('saved');
    await advance(DEBOUNCE * 2);
    expect(server.puts).toEqual([]);
  });

  it("names Excalidraw's language after the UI's", async () => {
    try {
      setLocale('zh-CN');
      await open();
      expect(ui.host.querySelector('.fake-excalidraw')?.getAttribute('data-lang')).toBe('zh-CN');
    } finally {
      setLocale('en');
    }
    await ui.renderAsync(null);
    await open();
    expect(ui.host.querySelector('.fake-excalidraw')?.getAttribute('data-lang')).toBe('en');
  });

  it('reloads the latest scene after a conflict into the editor without saving it again', async () => {
    await open();
    // Another client saved meanwhile.
    server.board = record({ version: 4, data: { elements: [{ id: 'theirs', version: 3, versionNonce: 9 }], appState: {}, files: {} } });
    act(() => fake.editor!.draw({ id: 'mine' }));
    await advance(DEBOUNCE);
    expect(ui.host.querySelector('[data-whiteboard-conflict]')).not.toBeNull();

    const reload = ui.host.querySelector('[data-whiteboard-conflict] button') as HTMLButtonElement;
    await act(async () => reload.click());
    await act(async () => {});
    expect(crashed()).toBeUndefined();
    expect(ui.host.querySelector('[data-whiteboard-conflict]')).toBeNull();
    expect(saveState()).toBe('saved');

    await advance(DEBOUNCE * 2);
    expect(server.puts).toHaveLength(1);
    expect(crashed()).toBeUndefined();
  });

  /** Presses the save chord (Cmd+S on macOS, Ctrl+S elsewhere) on `target`. */
  function pressSave(target: Element, o: { shift?: boolean; repeat?: boolean } = {}): KeyboardEvent {
    const ev = new KeyboardEvent('keydown', {
      key: o.shift ? 'S' : 's',
      code: 'KeyS',
      metaKey: isMac,
      ctrlKey: !isMac,
      shiftKey: !!o.shift,
      repeat: !!o.repeat,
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
    expect(server.puts).toEqual([]);
  });

  it('saves to the hub on Cmd/Ctrl+S in the editor, with Shift too and in its text editor, which Excalidraw and the browser never see', async () => {
    await open();
    const editor = ui.host.querySelector('.fake-excalidraw')!;
    act(() => fake.editor!.draw({ id: 'e2', type: 'ellipse' }));
    expect(saveState()).toBe('dirty');

    // At once, without waiting for the autosave.
    const ev = pressSave(editor);
    await act(async () => {});
    expect(ev.defaultPrevented).toBe(true);
    expect(server.puts).toHaveLength(1);
    expect(server.puts[0].data?.elements).toHaveLength(2);
    expect(saveState()).toBe('saved');
    expect([fake.fileSaves, fake.diskSaves]).toEqual([0, 0]);

    // Save As (Shift), and the chord in Excalidraw's text editor, where the browser would save the page.
    act(() => fake.editor!.draw({ id: 'e3', type: 'arrow' }));
    expect(pressSave(editor, { shift: true }).defaultPrevented).toBe(true);
    await act(async () => {});
    act(() => fake.editor!.draw({ id: 'e4', type: 'line' }));
    expect(pressSave(ui.host.querySelector('.fake-wysiwyg')!).defaultPrevented).toBe(true);
    await act(async () => {});
    expect(server.puts.map((p) => p.version)).toEqual([1, 2, 3]);
    expect([fake.fileSaves, fake.diskSaves]).toEqual([0, 0]);

    // A held key saves once; with nothing to save, the chord saves nothing but still keeps the browser's Save Page away.
    act(() => fake.editor!.draw({ id: 'e5', type: 'text' }));
    pressSave(editor);
    pressSave(editor, { repeat: true });
    pressSave(editor, { repeat: true });
    await act(async () => {});
    expect(server.puts).toHaveLength(4);
    expect(pressSave(editor).defaultPrevented).toBe(true);
    await act(async () => {});
    expect(server.puts).toHaveLength(4);
    await advance(DEBOUNCE * 2);
    expect(server.puts).toHaveLength(4);
    expect(crashed()).toBeUndefined();
  });
});
