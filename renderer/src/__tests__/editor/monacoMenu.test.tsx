// @vitest-environment jsdom
//
// The context menu of Monaco editors (plugins/monacoMenu.tsx): the app's
// menu in place of Monaco's. Its items are Monaco's actions by id, each only
// while it applies, Cut and Paste only in a writable editor, the actions on
// the selection (Explain, Translate) with its text, file and language, the
// items a plugin adds, and the Command Palette; named in the UI's language
// with Monaco's keys. A right click outside the selection moves the caret,
// inside it keeps the selection; Shift+F10 opens the menu at the caret.

import type * as MonacoNs from 'monaco-editor';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeMenu, isItem, tidy, useMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { setLocale, t, translate } from '../../i18n';
import { isMac, keyLabel } from '@workspace/input/keys';
import { addEditorMenuItems, attachEditorMenu, EditorCommand, editorMenu } from '../../editor/monacoMenu';
import { registerSelectionAction, type SelectionContext } from '../../actions/selectionActions';

const READ_ONLY = 91;
const TargetType = { TEXTAREA: 1, GUTTER_LINE_NUMBERS: 3, CONTENT_TEXT: 6, CONTENT_EMPTY: 7, SCROLLBAR: 11, OVERLAY_WIDGET: 12 } as const;
const monaco = {
  editor: { EditorOption: { readOnly: READ_ONLY }, MouseTargetType: TargetType },
  KeyCode: { F10: 68 },
} as never;

type Pos = { lineNumber: number; column: number };

/** A selection from a to b (a Monaco Selection's fields and tests). */
function selection(a: Pos, b: Pos = a) {
  const before = (p: Pos, q: Pos) => p.lineNumber < q.lineNumber || (p.lineNumber === q.lineNumber && p.column <= q.column);
  return {
    startLineNumber: a.lineNumber,
    startColumn: a.column,
    endLineNumber: b.lineNumber,
    endColumn: b.column,
    isEmpty: () => a.lineNumber === b.lineNumber && a.column === b.column,
    containsPosition: (p: Pos) => before(a, p) && before(p, b),
  };
}

/** An editor over `lines` whose actions in `supported` apply (true) or not
 * (false); others it does not have, as Monaco has no actions for its
 * commands (the clipboard's, the go-to ones), whose preconditions read its
 * context `keys`. */
function fakeEditor(o: { lines?: string[]; supported?: Record<string, boolean>; keys?: Record<string, unknown>; readOnly?: boolean } = {}) {
  const lines = o.lines ?? ['const a = 1;', 'const b = 2;', 'const c = 3;'];
  const supported = o.supported ?? {};
  const keys = o.keys ?? {};
  let sel = selection({ lineNumber: 1, column: 1 });
  let onContextMenu: ((e: unknown) => void) | undefined;
  let onKeyDown: ((e: unknown) => void) | undefined;
  const dom = document.createElement('div');
  document.body.append(dom);
  dom.getBoundingClientRect = () => ({ left: 100, top: 50, right: 700, bottom: 650, width: 600, height: 600, x: 100, y: 50 }) as DOMRect;
  const model = {
    uri: { path: '/repo/src/main.ts' },
    getLanguageId: () => 'typescript',
    getLineCount: () => lines.length,
    getLineContent: (n: number) => lines[n - 1],
    getValueInRange: (r: ReturnType<typeof selection>) => {
      const text = lines.join('\n');
      const off = (l: number, c: number) => lines.slice(0, l - 1).reduce((n, x) => n + x.length + 1, 0) + c - 1;
      return text.slice(off(r.startLineNumber, r.startColumn), off(r.endLineNumber, r.endColumn));
    },
  };
  const editor = {
    getModel: () => model,
    getDomNode: () => dom,
    getOption: (opt: number) => (opt === READ_ONLY ? !!o.readOnly : undefined),
    getAction: (id: string) => (id in supported ? { id, isSupported: () => supported[id] } : null),
    contextKeyService: { getContextKeyValue: (key: string) => keys[key] },
    getSelection: () => sel,
    getSelections: () => [sel],
    getPosition: () => ({ lineNumber: sel.endLineNumber, column: sel.endColumn }),
    setPosition: vi.fn((p: Pos) => {
      sel = selection(p);
    }),
    getScrolledVisiblePosition: (p: Pos) => ({ top: (p.lineNumber - 1) * 18, left: (p.column - 1) * 8, height: 18 }),
    focus: vi.fn(),
    trigger: vi.fn(),
    onContextMenu: (cb: (e: unknown) => void) => {
      onContextMenu = cb;
      return { dispose() {} };
    },
    onKeyDown: (cb: (e: unknown) => void) => {
      onKeyDown = cb;
      return { dispose() {} };
    },
    _standaloneKeybindingService: {
      lookupKeybinding: (id: string) => (id === EditorCommand.RevealDefinition ? { getLabel: () => 'F12' } : undefined),
    },
  };
  return {
    editor: editor as unknown as MonacoNs.editor.ICodeEditor,
    fake: editor,
    select(a: Pos, b: Pos) {
      sel = selection(a, b);
    },
    /** A right click at a point of the window on a target of the editor. */
    rightClick(type: number, position: Pos | null, x = 300, y = 120) {
      const event = { preventDefault: vi.fn(), stopPropagation: vi.fn(), browserEvent: { clientX: x, clientY: y } };
      onContextMenu!({ event, target: { type, position, detail: {} } });
      return event;
    },
    key(e: { keyCode: number; shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean }) {
      const ev = {
        shiftKey: false,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        ...e,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      };
      onKeyDown!(ev);
      return ev;
    },
    remove: () => dom.remove(),
  };
}

/** A language service with definitions and references. */
const KEYS = { editorHasDefinitionProvider: true, editorHasReferenceProvider: true };
const ALL = Object.fromEntries(
  [
    EditorCommand.Rename,
    EditorCommand.ChangeAll,
    EditorCommand.FormatDocument,
    EditorCommand.FormatSelection,
    EditorCommand.CommandPalette,
  ].map((id) => [id, true]),
);

/** The menu's items' labels, a separator as '-'. */
const shape = (entries: MenuEntry[]) => entries.map((e) => (isItem(e) ? e.label : '-'));
/** As the menu shows them: without leading, trailing or repeated separators. */
const tidyShape = (entries: MenuEntry[]) => shape(tidy(entries)).join('|');
const item = (entries: MenuEntry[], label: string) => entries.filter(isItem).find((e) => e.label === label);

let editors: Array<ReturnType<typeof fakeEditor>> = [];
const make = (o?: Parameters<typeof fakeEditor>[0]) => {
  const f = fakeEditor(o);
  editors.push(f);
  return f;
};

beforeEach(() => {
  setLocale('en');
  closeMenu(false);
});

afterEach(() => {
  for (const f of editors) f.remove();
  editors = [];
  closeMenu(false);
  setLocale('en');
});

describe('the editor menu', () => {
  it("lists Monaco's actions that apply, Cut, Copy, Paste and the Command Palette, with their keys", () => {
    const f = make({ supported: ALL, keys: KEYS });
    const entries = editorMenu(monaco, f.editor);
    // Format Selection only with text selected.
    expect(tidyShape(entries)).toBe(
      [
        'Go to Definition',
        'Go to References',
        'Peek Definition',
        '-',
        'Rename Symbol',
        'Change All Occurrences',
        'Format Document',
        '-',
        'Cut',
        'Copy',
        'Paste',
        '-',
        'Command Palette',
      ].join('|'),
    );
    // Monaco's key for its action; the browser's for the clipboard.
    expect(item(entries, 'Go to Definition')?.hint).toBe('F12');
    expect(item(entries, 'Copy')?.hint).toBe(keyLabel(isMac ? 'cmd+c' : 'ctrl+c'));
    expect(item(entries, 'Rename Symbol')?.hint).toBeUndefined();

    f.select({ lineNumber: 1, column: 7 }, { lineNumber: 1, column: 8 });
    expect(shape(editorMenu(monaco, f.editor))).toContain('Format Selection');
  });

  it('leaves out what does not apply (no language service, a peek editor) and, read-only, Cut and Paste', () => {
    // Rename unsupported, Format Document not there; definitions but no
    // references, in a peek editor, which peeks no further.
    const supported: Record<string, boolean> = { ...ALL, [EditorCommand.Rename]: false };
    delete supported[EditorCommand.FormatDocument];
    const f = make({ supported, keys: { editorHasDefinitionProvider: true, inReferenceSearchEditor: true } });
    expect(tidyShape(editorMenu(monaco, f.editor))).toBe(
      ['Go to Definition', '-', 'Change All Occurrences', '-', 'Cut', 'Copy', 'Paste', '-', 'Command Palette'].join('|'),
    );
    // In an embedded editor, or without the editor's context keys, no go-to command.
    const embedded = make({ supported: ALL, keys: { ...KEYS, isInEmbeddedEditor: true } });
    expect(shape(editorMenu(monaco, embedded.editor))).not.toContain('Go to Definition');
    delete (f.editor as unknown as { contextKeyService?: unknown }).contextKeyService;
    expect(shape(editorMenu(monaco, f.editor))).not.toContain('Go to Definition');

    const ro = make({ supported: { [EditorCommand.CommandPalette]: true }, readOnly: true });
    expect(tidyShape(editorMenu(monaco, ro.editor))).toBe(['Copy', '-', 'Command Palette'].join('|'));
  });

  it("names its items in the UI's language", () => {
    setLocale('zh-CN');
    const f = make({ supported: ALL, keys: KEYS });
    const labels = editorMenu(monaco, f.editor)
      .filter(isItem)
      .map((e) => e.label);
    expect(labels).toEqual(
      (
        [
          'editor.menu.goToDefinition',
          'editor.menu.goToReferences',
          'editor.menu.peekDefinition',
          'editor.menu.rename',
          'editor.menu.changeAll',
          'editor.menu.formatDocument',
          'editor.menu.cut',
          'editor.menu.copy',
          'editor.menu.paste',
          'editor.menu.commandPalette',
        ] as const
      ).map((k) => translate('zh-CN', k)),
    );
    expect(labels).toContain('转到定义');
    expect(labels).toContain('命令面板');
  });

  it('runs an item as the command of the focused editor', () => {
    const f = make({ supported: ALL, keys: KEYS });
    item(editorMenu(monaco, f.editor), 'Paste')!.run!();
    expect(f.fake.focus).toHaveBeenCalled();
    expect(f.fake.trigger).toHaveBeenCalledWith('contextmenu', EditorCommand.Paste, null);
    item(editorMenu(monaco, f.editor), 'Go to Definition')!.run!();
    expect(f.fake.trigger).toHaveBeenLastCalledWith('contextmenu', EditorCommand.RevealDefinition, null);
  });

  it('offers the actions on selected text with its text, file, language and surroundings, before the palette', () => {
    const runs: Array<{ text: string; at: SelectionContext }> = [];
    const offs = (['explain', 'translate'] as const).map((id) =>
      registerSelectionAction({ id, label: `ai.menu.${id}`, run: (text, at) => runs.push({ text, at }) }),
    );
    try {
      const f = make({ supported: { [EditorCommand.CommandPalette]: true }, lines: ['one', 'two', 'three', 'four'] });
      // No selection, or one of white space: no actions.
      expect(shape(editorMenu(monaco, f.editor))).not.toContain(t('ai.menu.explain'));
      f.select({ lineNumber: 1, column: 4 }, { lineNumber: 2, column: 1 });
      expect(shape(editorMenu(monaco, f.editor))).not.toContain(t('ai.menu.explain'));

      f.select({ lineNumber: 2, column: 1 }, { lineNumber: 3, column: 3 });
      const entries = editorMenu(monaco, f.editor);
      expect(tidyShape(entries)).toBe(
        ['Cut', 'Copy', 'Paste', '-', t('ai.menu.explain'), t('ai.menu.translate'), '-', 'Command Palette'].join('|'),
      );
      item(entries, t('ai.menu.explain'))!.run!();
      expect(runs).toHaveLength(1);
      expect(runs[0].text).toBe('two\nth');
      expect(runs[0].at).toMatchObject({
        surface: 'editor',
        filePath: '/repo/src/main.ts',
        codeLanguage: 'typescript',
        surrounding: { before: 'one', after: 'four' },
      });
      // Placed below the selection's end, in the window.
      expect(runs[0].at.anchor.rect()).toEqual({ left: 116, top: 86, right: 117, bottom: 104 });
    } finally {
      for (const off of offs) off();
    }
  });

  it("lists a plugin's items for that editor until they are removed", () => {
    const f = make({ supported: { [EditorCommand.CommandPalette]: true } });
    const other = make();
    let shown = true;
    const off = addEditorMenuItems(f.editor, () => (shown ? [{ label: 'Dictate', run() {} }] : []));
    expect(tidyShape(editorMenu(monaco, f.editor))).toBe(['Cut', 'Copy', 'Paste', '-', 'Dictate', '-', 'Command Palette'].join('|'));
    expect(shape(editorMenu(monaco, other.editor))).not.toContain('Dictate');
    shown = false;
    expect(shape(editorMenu(monaco, f.editor))).not.toContain('Dictate');
    shown = true;
    off();
    expect(shape(editorMenu(monaco, f.editor))).not.toContain('Dictate');
  });
});

describe('opening the editor menu', () => {
  it('moves the caret on a right click outside the selection, keeps the selection inside it, and opens at the pointer', () => {
    const f = make({ supported: ALL, keys: KEYS });
    attachEditorMenu(monaco, f.editor);
    f.select({ lineNumber: 1, column: 1 }, { lineNumber: 1, column: 6 });

    const inside = f.rightClick(TargetType.CONTENT_TEXT, { lineNumber: 1, column: 3 }, 320, 140);
    expect(inside.preventDefault).toHaveBeenCalled();
    expect(inside.stopPropagation).toHaveBeenCalled();
    expect(f.fake.focus).toHaveBeenCalled();
    expect(f.fake.setPosition).not.toHaveBeenCalled();
    const menu = useMenu.getState().menu!;
    expect(menu).toMatchObject({ x: 320, y: 140 });
    // The selection kept: Format Selection applies.
    expect(shape(menu.entries)).toContain('Format Selection');

    f.rightClick(TargetType.CONTENT_TEXT, { lineNumber: 3, column: 2 });
    expect(f.fake.setPosition).toHaveBeenCalledWith({ lineNumber: 3, column: 2 });
    expect(shape(useMenu.getState().menu!.entries)).not.toContain('Format Selection');
  });

  it('opens at the caret from the menu key on the input and from Shift+F10', () => {
    const f = make({ supported: ALL, keys: KEYS });
    attachEditorMenu(monaco, f.editor);
    f.select({ lineNumber: 2, column: 5 }, { lineNumber: 2, column: 5 });
    f.rightClick(TargetType.TEXTAREA, null, 0, 0);
    // Line 2, column 5: 18 px and 32 px into the editor at (100, 50), below the line.
    expect(useMenu.getState().menu).toMatchObject({ x: 132, y: 86 });
    closeMenu(false);

    const plain = f.key({ keyCode: 68 });
    expect(plain.preventDefault).not.toHaveBeenCalled();
    expect(useMenu.getState().menu).toBeUndefined();
    const ctrl = f.key({ keyCode: 68, shiftKey: true, ctrlKey: true });
    expect(ctrl.preventDefault).not.toHaveBeenCalled();
    const ev = f.key({ keyCode: 68, shiftKey: true });
    expect(ev.preventDefault).toHaveBeenCalled();
    expect(useMenu.getState().menu).toMatchObject({ x: 132, y: 86 });
  });

  it("opens no menu on the margin or the scrollbar, and leaves a widget's fields the browser's", () => {
    const f = make({ supported: ALL, keys: KEYS });
    attachEditorMenu(monaco, f.editor);
    const gutter = f.rightClick(TargetType.GUTTER_LINE_NUMBERS, { lineNumber: 2, column: 1 });
    expect(gutter.preventDefault).toHaveBeenCalled();
    expect(useMenu.getState().menu).toBeUndefined();
    const widget = f.rightClick(TargetType.OVERLAY_WIDGET, null);
    expect(widget.preventDefault).not.toHaveBeenCalled();
    expect(useMenu.getState().menu).toBeUndefined();
    f.rightClick(TargetType.CONTENT_EMPTY, { lineNumber: 3, column: 13 });
    expect(useMenu.getState().menu).toBeDefined();
  });
});
