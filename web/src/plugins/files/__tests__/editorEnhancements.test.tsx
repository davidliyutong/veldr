// @vitest-environment jsdom
//
// File Explorer editor enhancements:
// - Monaco defaultEditorOptions turns Monaco's context menu off (the app's
//   is in monacoMenu.tsx: monacoMenu.test.tsx), keeps its other context
//   views in the light DOM (useShadowDOM: false), which the theme's CSS
//   variables reach, and fixes overflow widgets to the window; no pane is the
//   containing block or stacking context they would be cut by (no layout or
//   paint containment on .pane).
// - Soft-wrap toggle button, files.wordWrap setting fallback, and Alt+Z action.
// - Markdown Preview right-click context menu (copy, the actions on the
//   selection, link actions, mode switch, path/reveal).
// - The cursor status at the editor's bottom right (line, column, selection).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const updateOptionsSpy = vi.fn();
const addActionSpy = vi.fn();
const createEditorSpy = vi.fn();

vi.mock('../../monaco', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../monaco')>();
  return {
    ...actual,
    setLanguage: vi.fn(),
    createEditor: (...args: unknown[]) => createEditorSpy(...args),
  };
});

import { defaultEditorOptions } from '../../monaco';
import { EditorPane, resetFileCache, resetWordWrapPref, setWordWrap } from '../EditorPane';
import { cursorInfo, cursorLabel, statusColumn, type ModelLike, type SelectionLike } from '../CursorStatus';
import { isItem, useMenu } from '../../../contextMenu';
import { registerSelectionAction } from '../../../selectionActions';
import { containSelections } from '../../../selectionScope';
import { isMac } from '../../../commands/keys';
import { useSettings } from '../../../settings';
import { useStore } from '../../../state/store';
import { t } from '../../../i18n';

function mockMonaco(initialText: string) {
  let text = initialText;
  const model = {
    getValue: () => text,
    setValue: (v: string) => {
      text = v;
    },
    getEOL: () => '\n',
    getAlternativeVersionId: () => 1,
    getVersionId: () => 1,
    onDidChangeContent: () => ({ dispose: () => {} }),
    dispose: () => {},
  };
  const editor = {
    setModel: vi.fn(),
    getModel: () => model,
    getValue: () => text,
    updateOptions: updateOptionsSpy,
    addAction: addActionSpy.mockReturnValue({ dispose: () => {} }),
    onKeyDown: () => ({ dispose: () => {} }),
    onDidChangeModelContent: () => ({ dispose: () => {} }),
    saveViewState: () => null,
    restoreViewState: () => {},
    layout: () => {},
    focus: () => {},
    dispose: () => {},
  };
  const monaco = {
    Uri: { from: (o: unknown) => o },
    Range: class {
      constructor(
        public startLineNumber: number,
        public startColumn: number,
        public endLineNumber: number,
        public endColumn: number,
      ) {}
    },
    KeyMod: { CtrlCmd: 2048, Alt: 512 },
    KeyCode: { KeyS: 49, KeyZ: 56 },
    editor: {
      EndOfLineSequence: { LF: 0, CRLF: 1 },
      OverviewRulerLane: { Left: 1 },
      getModel: () => null,
      createModel: (v: string) => {
        text = v;
        return model;
      },
    },
  };
  createEditorSpy.mockResolvedValue({ monaco, editor });
}

const flush = async () => {
  for (let i = 0; i < 4; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
};

// Node's file system, without its types in the browser project; the tests
// run in the web UI's directory.
const fsModule = 'node:fs';
const fs = (await import(/* @vite-ignore */ fsModule)) as { readFileSync(p: string, enc: 'utf8'): string };

/** The declarations of the rule of a stylesheet whose selector is exactly `selector`. */
function ruleBody(file: string, selector: string): string {
  const css = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = re.exec(css); m; m = re.exec(css)) if (m[1].trim() === selector) return m[2];
  throw new Error(`no rule ${selector} in ${file}`);
}

describe('Monaco context menu, soft-wrap and Markdown preview context menu', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    resetFileCache();
    resetWordWrapPref();
    updateOptionsSpy.mockReset();
    addActionSpy.mockReset();
    createEditorSpy.mockReset();
    useMenu.setState({ menu: undefined });
    useSettings.setState({ values: {} });
    useStore.setState({
      viewOnly: false,
      machines: {
        m: { id: 'm', label: 'Local', kind: 'local', status: 'ready', platform: 'darwin/arm64', enabled: true, updated_at: 0 },
      },
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("turns Monaco's own menu off and disables its shadow DOM so its widgets inherit theme styles", () => {
    expect(defaultEditorOptions.contextmenu).toBe(false);
    expect(defaultEditorOptions.fixedOverflowWidgets).toBe(true);
    expect(defaultEditorOptions.useShadowDOM).toBe(false);
  });

  // Monaco's hover and suggestions are position: fixed: a pane with layout
  // or paint containment moved them by the pane's offset and cut them at its
  // edges.
  it('keeps panes from containing layout or paint, so editor widgets show whole', () => {
    const contain = /(?:^|;)\s*contain\s*:\s*([^;]+)/.exec(ruleBody('src/styles/workspace.css', '.pane'))?.[1].trim() ?? 'none';
    for (const value of ['layout', 'paint', 'strict', 'content']) expect(contain.split(/\s+/)).not.toContain(value);
    // Panes not shown still skip rendering.
    expect(ruleBody('src/styles/workspace.css', '.pane.kept')).toMatch(/content-visibility\s*:\s*hidden/);
  });

  it('supports toggling soft-wrap in text editors via toolbar, setting and Alt+Z', async () => {
    mockMonaco('a very long line of text without line breaks');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('a very long line of text without line breaks', { status: 200, headers: { ETag: 'W/"2c-1"' } })),
    );

    await act(async () => {
      root.render(
        createElement(EditorPane, {
          m: 'm',
          pane: 'view:e1',
          view: { id: 'e1', plugin: 'files', kind: 'editor', path: '/tmp/notes.txt' },
          focused: true,
        }),
      );
    });
    await flush();

    expect(createEditorSpy).toHaveBeenCalledWith(expect.any(HTMLElement), expect.objectContaining({ wordWrap: 'off' }));
    const btn = host.querySelector<HTMLButtonElement>(`button[aria-label="${t('files.wordWrap')}"]`)!;
    expect(btn).not.toBeNull();
    expect(btn.getAttribute('aria-pressed')).toBe('false');

    // Clicking the toolbar toggle enables soft-wrap and updates Monaco.
    await act(async () => btn.click());
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    expect(updateOptionsSpy).toHaveBeenCalledWith(expect.objectContaining({ wordWrap: 'on' }));

    // Registered Alt+Z action toggles soft-wrap back off.
    expect(addActionSpy).toHaveBeenCalledWith(expect.objectContaining({ label: t('files.wordWrap') }));
    const actionDef = addActionSpy.mock.calls[0][0] as { run: () => void };
    await act(async () => actionDef.run());
    expect(btn.getAttribute('aria-pressed')).toBe('false');
    expect(updateOptionsSpy).toHaveBeenCalledWith(expect.objectContaining({ wordWrap: 'off' }));

    // Without a browser override, the hub setting files.wordWrap enables soft-wrap.
    await act(async () => {
      resetWordWrapPref();
      useSettings.setState({ values: { 'files.wordWrap': { value: true, source: 'global' } } });
    });
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    await act(async () => setWordWrap(false));
    expect(btn.getAttribute('aria-pressed')).toBe('false');
  });

  it('opens a clean context menu when right-clicking inside Markdown preview', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('# Hello\n\nCheck [Example](https://example.com) for details.', {
            status: 200,
            headers: { ETag: 'W/"38-1"' },
          }),
      ),
    );

    await act(async () => {
      root.render(
        createElement(EditorPane, {
          m: 'm',
          pane: 'view:md1',
          view: { id: 'md1', plugin: 'files', kind: 'editor', path: '/tmp/README.md' },
          focused: true,
        }),
      );
    });
    await flush();

    const preview = host.querySelector<HTMLElement>('.files-md-preview')!;
    expect(preview).not.toBeNull();

    await act(async () => {
      preview.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 60 }));
    });
    const labels = (useMenu.getState().menu?.entries ?? []).filter(isItem).map((e) => e.label);
    expect(labels).toContain(t('surface.copy'));
    expect(labels).toContain(t('surface.selectAll'));
    expect(labels).toContain(t('files.markdown.split'));
    expect(labels).toContain(t('files.markdown.source'));
    expect(labels).toContain(t('files.copyPath'));
    expect(labels).toContain(t('files.reveal'));

    // A selection in a sibling plugin panel does not enable Copy in Markdown preview,
    // and Cmd/Ctrl+A selects ONLY the Markdown preview, never the sibling plugin panel.
    const pluginAside = document.createElement('aside');
    pluginAside.className = 'panel';
    pluginAside.innerHTML = '<div class="panel-body"><p id="plugin-p">Plugin sidebar text</p></div>';
    document.body.appendChild(pluginAside);
    const offContain = containSelections(window);

    // Text selected in the preview: the actions on a selection follow Copy and Select All,
    // with the file and its language.
    const run = vi.fn();
    const off = registerSelectionAction({ id: 'test.explain', label: 'ai.menu.explain', run });
    try {
      const stray = document.createRange();
      stray.selectNodeContents(pluginAside.querySelector('#plugin-p')!);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(stray);
      await act(async () => {
        preview.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 60 }));
      });
      const strayItems = (useMenu.getState().menu?.entries ?? []).filter(isItem);
      expect(strayItems.find((e) => e.label === t('surface.copy'))?.disabled).toBe(true);

      window.getSelection()!.removeAllRanges();
      const cmdA = new KeyboardEvent('keydown', { key: 'a', metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true });
      preview.dispatchEvent(cmdA);
      expect(cmdA.defaultPrevented).toBe(true);
      expect(window.getSelection()!.toString()).toContain('Check Example for details.');
      expect(window.getSelection()!.toString()).not.toContain('Plugin sidebar text');

      expect(labels).not.toContain(t('ai.menu.explain'));
      const range = document.createRange();
      range.selectNodeContents(preview.querySelector('p')!);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      await act(async () => {
        preview.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 60 }));
      });
      const items = (useMenu.getState().menu?.entries ?? []).filter(isItem);
      expect(items.map((e) => e.label).slice(0, 3)).toEqual([t('surface.copy'), t('surface.selectAll'), t('ai.menu.explain')]);
      items.find((e) => e.label === t('ai.menu.explain'))!.run!();
      expect(run).toHaveBeenCalledWith(
        'Check Example for details.',
        expect.objectContaining({ surface: 'document', filePath: '/tmp/README.md', codeLanguage: 'markdown' }),
      );
    } finally {
      off();
      offContain();
      pluginAside.remove();
      window.getSelection()!.removeAllRanges();
    }
  });
});

// The cursor status at the editor's bottom right (CursorStatus.tsx): the
// cursor's line and column, what is selected and the number of cursors, as
// VS Code's status bar shows them.
describe('cursor status', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetFileCache();
    createEditorSpy.mockReset();
    useStore.setState({
      viewOnly: false,
      machines: {
        m: { id: 'm', label: 'Local', kind: 'local', status: 'ready', platform: 'darwin/arm64', enabled: true, updated_at: 0 },
      },
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  /** A model of lines joined by \n, counting characters as Monaco does
   * (code points, an end of line one). */
  const model = (lines: string[], tabSize = 4): ModelLike => ({
    getLineContent: (n) => lines[n - 1] ?? '',
    getCharacterCountInRange: (r) => {
      let n = 0;
      for (let l = r.startLineNumber; l <= r.endLineNumber; l++) {
        const text = lines[l - 1] ?? '';
        const from = l === r.startLineNumber ? r.startColumn - 1 : 0;
        const to = l === r.endLineNumber ? r.endColumn - 1 : text.length;
        n += [...text.slice(from, to)].length + (l < r.endLineNumber ? 1 : 0);
      }
      return n;
    },
    getOptions: () => ({ tabSize }),
  });
  /** A selection from (sl, sc) to the cursor at (pl, pc). */
  const sel = (sl: number, sc: number, pl: number, pc: number): SelectionLike => {
    const forward = sl < pl || (sl === pl && sc <= pc);
    const [a, b] = forward
      ? [
          [sl, sc],
          [pl, pc],
        ]
      : [
          [pl, pc],
          [sl, sc],
        ];
    return { startLineNumber: a[0], startColumn: a[1], endLineNumber: b[0], endColumn: b[1], positionLineNumber: pl, positionColumn: pc };
  };
  const label = (lines: string[], ...s: SelectionLike[]) => cursorLabel(cursorInfo(model(lines), s)!);

  it('counts a column as VS Code’s status bar does: a tab to its next stop, a code point one', () => {
    expect(statusColumn('abc', 1, 4)).toBe(1);
    expect(statusColumn('abc', 4, 4)).toBe(4);
    expect(statusColumn('\tx', 2, 4)).toBe(5);
    expect(statusColumn('ab\tx', 4, 4)).toBe(5);
    expect(statusColumn('ab\tx', 4, 8)).toBe(9);
    expect(statusColumn('\t\t', 3, 2)).toBe(5);
    expect(statusColumn('😀x', 3, 4)).toBe(2);
    expect(statusColumn('中文', 3, 4)).toBe(3);
    expect(statusColumn('abc', 99, 4)).toBe(4);
  });

  it('shows the cursor, one selection’s characters and lines, and several cursors', () => {
    const text = ['hello world', '\tindented', 'last'];
    expect(label(text, sel(2, 2, 2, 2))).toBe('Ln 2, Col 5');
    expect(label(text, sel(1, 1, 1, 6))).toBe('Ln 1, Col 6 (5 selected)');
    // Backwards: the cursor is at the selection's start.
    expect(label(text, sel(1, 6, 1, 1))).toBe('Ln 1, Col 1 (5 selected)');
    expect(label(text, sel(1, 7, 3, 3))).toBe('Ln 3, Col 3 (3 lines, 18 selected)');
    // Whole lines (Shift+Down from a line's start) leave out the line the selection ends at.
    expect(label(text, sel(1, 1, 3, 1))).toBe('Ln 3, Col 1 (2 lines, 22 selected)');
    expect(label(text, sel(1, 1, 1, 1), sel(3, 1, 3, 1))).toBe('2 selections');
    expect(label(text, sel(1, 1, 1, 6), sel(3, 1, 3, 1))).toBe('2 selections (5 selected)');
    // A column selection over three lines.
    expect(label(text, sel(1, 1, 1, 3), sel(2, 1, 2, 3), sel(3, 1, 3, 3))).toBe('3 selections (3 lines, 6 selected)');
    expect(cursorInfo(model(text), [])).toBeUndefined();
  });

  it('follows the editor’s selection under it, once a frame, and opens Go to Line', async () => {
    const lines = ['one', 'two'];
    let selections = [sel(1, 1, 1, 1)];
    const listeners: Array<() => void> = [];
    const trigger = vi.fn();
    const text = lines.join('\n');
    const m = {
      ...model(lines),
      getValue: () => text,
      getEOL: () => '\n',
      getAlternativeVersionId: () => 1,
      getVersionId: () => 1,
      onDidChangeContent: () => ({ dispose: () => {} }),
      dispose: () => {},
    };
    const editor = {
      setModel: vi.fn(),
      getModel: () => m,
      getValue: () => text,
      getSelections: vi.fn(() => selections),
      onDidChangeCursorSelection: (l: () => void) => {
        listeners.push(l);
        return { dispose: () => void listeners.splice(listeners.indexOf(l), 1) };
      },
      trigger,
      updateOptions: () => {},
      addAction: () => ({ dispose: () => {} }),
      onKeyDown: () => ({ dispose: () => {} }),
      onDidChangeModelContent: () => ({ dispose: () => {} }),
      saveViewState: () => null,
      restoreViewState: () => {},
      layout: () => {},
      focus: () => {},
      dispose: () => {},
    };
    const monaco = {
      Uri: { from: (o: unknown) => o },
      KeyMod: { CtrlCmd: 2048, Alt: 512 },
      KeyCode: { KeyS: 49, KeyZ: 56 },
      editor: { EndOfLineSequence: { LF: 0, CRLF: 1 }, OverviewRulerLane: { Left: 1 }, getModel: () => null, createModel: () => m },
    };
    createEditorSpy.mockResolvedValue({ monaco, editor });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(text, { status: 200, headers: { ETag: 'W/"7-1"' } })),
    );

    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    try {
      await act(async () => {
        root.render(
          createElement(EditorPane, {
            m: 'm',
            pane: 'view:c1',
            view: { id: 'c1', plugin: 'files', kind: 'editor', path: '/tmp/cursor.txt' },
            focused: true,
          }),
        );
      });
      await flush();
      const status = () => host.querySelector('.files-editor-status')?.textContent;
      expect(status()).toBe('Ln 1, Col 1');

      // Events of one frame count once.
      const reads = editor.getSelections.mock.calls.length;
      selections = [sel(1, 1, 2, 3)];
      await act(async () => {
        for (let i = 0; i < 5; i++) listeners.forEach((l) => l());
      });
      expect(rafQueue).toHaveLength(1);
      await act(async () => {
        for (const cb of rafQueue.splice(0)) cb(16);
      });
      expect(status()).toBe('Ln 2, Col 3 (2 lines, 6 selected)');
      expect(editor.getSelections.mock.calls.length - reads).toBe(1);

      await act(async () => host.querySelector<HTMLButtonElement>('.files-editor-status button')!.click());
      expect(trigger).toHaveBeenCalledWith('status', 'editor.action.gotoLine', null);

      act(() => root.render(createElement('div')));
      expect(listeners).toEqual([]);
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });

  it('is not under a media file', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 200 })),
    );
    await act(async () => {
      root.render(
        createElement(EditorPane, {
          m: 'm',
          pane: 'view:c2',
          view: { id: 'c2', plugin: 'files', kind: 'editor', path: '/tmp/clip.mp4' },
          focused: true,
        }),
      );
    });
    expect(host.querySelector('video')).not.toBeNull();
    expect(host.querySelector('.files-editor-status')).toBeNull();
  });
});
