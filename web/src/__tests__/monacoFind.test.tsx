// @vitest-environment jsdom
//
// Find in Monaco editors with the app's find bar (plugins/monacoFind.tsx,
// plugins/monacoFindRoute.ts), against a real Monaco editor: Monaco's own
// find widget is never made, whatever asks for it (its actions, its keys,
// Find with Selection, Find Next with nothing found), and its find actions
// reach the app's find of the editor's pane; the matches are Monaco's
// model's, drawn as Monaco drew its own, the current one selected; Replace
// replaces one (one step to undo each), Replace All all of them as one step
// to undo, with a regular expression's groups; the bar opens from the
// page's Find key and from Monaco's, in the editor's container, and closes
// with Escape (in it, or in the editor), its matches cleared and the
// keyboard back in the editor.

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, api: () => Promise.resolve({}) } }));

import { act, useEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type * as MonacoNs from 'monaco-editor';

import registry from '../../../spec/generated/registry.json';
import '../commands/commands';
import { installPageKeys } from '../commands/keymap';
import { useKeys, type Binding } from '../commands/keybindings';
import { activeFindTarget, resetFindTargets } from '../findTarget';
import { t } from '../i18n';
import type { CodeEditor, Monaco } from '../plugins/monaco';
import { EditorSearch, editorSeed, expandReplacement, monacoFindKey, useMonacoFind, type FindQuery } from '../plugins/monacoFind';
import { addMonacoFindScope, routeMonacoFind, type MonacoFindAction } from '../plugins/monacoFindRoute';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let monaco: Monaco;

beforeAll(async () => {
  // Monaco's theme service asks for the system's contrast.
  window.matchMedia ??= ((media: string) =>
    ({
      matches: false,
      media,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }) as unknown as MediaQueryList) as typeof window.matchMedia;
  monaco = (await import('monaco-editor/editor/editor.api')) as unknown as Monaco;
  await import('monaco-editor/features/find/register');
  await import('monaco-editor/features/multicursor/register');
  routeMonacoFind(await import('monaco-editor/editor/contrib/find/browser/findController'));
});

const made: Array<() => void> = [];
afterEach(() => {
  while (made.length) made.pop()!();
  resetFindTargets();
});

const TEXT = 'foo bar Foo\nbaz foo foobar';
/** Monaco's platform in the tests: the process's. */
const MAC = (globalThis as { process?: { platform?: string } }).process?.platform === 'darwin';

function editorIn(host: HTMLElement, value = TEXT, opts: MonacoNs.editor.IStandaloneEditorConstructionOptions = {}): CodeEditor {
  const editor = monaco.editor.create(host, { value, automaticLayout: false, ...opts });
  made.push(() => {
    const model = editor.getModel();
    editor.dispose();
    model?.dispose();
  });
  return editor;
}

function hostEl(): HTMLDivElement {
  const el = document.createElement('div');
  document.body.append(el);
  made.push(() => el.remove());
  return el;
}

/** A key pressed in Monaco's input, as the browser sends it. */
function press(target: Element, init: KeyboardEventInit & { keyCode: number }) {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  act(() => void target.dispatchEvent(e));
  return e;
}
const textarea = (host: Element) => host.querySelector('textarea')!;
const widget = () => document.querySelector('.find-widget');
const decorations = (editor: CodeEditor, className: string) =>
  editor
    .getModel()!
    .getAllDecorations()
    .filter((d) => d.options.className === className);
const q = (query: string, o: Partial<FindQuery> = {}): FindQuery => ({ query, caseSensitive: false, wholeWord: false, regex: false, ...o });
const sel = (editor: CodeEditor) => {
  const s = editor.getSelection()!;
  return [s.startLineNumber, s.startColumn, s.endLineNumber, s.endColumn];
};

describe("Monaco's find widget", () => {
  it('is never made, whatever asks for it, and its actions go to the editor’s find scope', async () => {
    const host = hostEl();
    const editor = editorIn(host);
    const asked: MonacoFindAction[] = [];
    made.push(
      addMonacoFindScope(
        () => host,
        (action) => (asked.push(action), true),
      ),
    );
    act(() => editor.focus());
    for (const id of [
      'actions.find',
      'editor.action.startFindReplaceAction',
      'editor.action.nextMatchFindAction',
      'editor.action.previousMatchFindAction',
      'actions.findWithSelection',
      'editor.action.nextSelectionMatchFindAction',
    ])
      await act(async () => editor.trigger('test', id, null));
    expect(asked).toEqual(['find', 'replace', 'next', 'previous', 'seed', 'seed']);
    // Its keys too: ⌘F and ⌘⌥F on macOS, Ctrl+F and Ctrl+H elsewhere, F3
    // (Monaco reads the platform of the process the tests run in).
    if (MAC) {
      press(textarea(host), { key: 'f', code: 'KeyF', keyCode: 70, metaKey: true });
      press(textarea(host), { key: 'ƒ', code: 'KeyF', keyCode: 70, metaKey: true, altKey: true });
    } else {
      press(textarea(host), { key: 'f', code: 'KeyF', keyCode: 70, ctrlKey: true });
      press(textarea(host), { key: 'h', code: 'KeyH', keyCode: 72, ctrlKey: true });
    }
    press(textarea(host), { key: 'F3', code: 'F3', keyCode: 114 });
    expect(asked.slice(6)).toEqual(['find', 'replace', 'next']);
    expect(widget()).toBeNull();
  });

  it('is not made either where no find of the app takes the request', async () => {
    const host = hostEl();
    const editor = editorIn(host);
    act(() => editor.focus());
    for (const id of [
      'actions.find',
      'editor.action.startFindReplaceAction',
      'editor.action.nextMatchFindAction',
      'actions.findWithSelection',
    ])
      await act(async () => editor.trigger('test', id, null));
    // Add Selection to Next Find Match (multicursor) still works, without it.
    await act(async () => editor.trigger('test', 'editor.action.addSelectionToNextFindMatch', null));
    expect(editor.getSelections()!.length).toBeGreaterThan(0);
    expect(widget()).toBeNull();
    expect(host.querySelector('.find-widget, .findOptionsWidget')).toBeNull();
  });
});

describe('EditorSearch', () => {
  it('finds with the options, selects the current match from the selection, and steps round the ends', () => {
    const editor = editorIn(hostEl());
    const results: number[] = [];
    const s = new EditorSearch(monaco, editor, (r) => results.push(r.total));
    made.push(() => s.dispose());
    expect(s.search(q('foo'))).toEqual({ total: 4, selected: 0, invalid: false });
    expect(sel(editor)).toEqual([1, 1, 1, 4]);
    expect(decorations(editor, 'findMatch')).toHaveLength(4);
    expect(decorations(editor, 'currentFindMatch').map((d) => d.range.startColumn)).toEqual([1]);
    expect(s.step(1).selected).toBe(1);
    expect(sel(editor)).toEqual([1, 9, 1, 12]);
    s.step(-1);
    expect(s.step(-1).selected).toBe(3);
    expect(s.step(1).selected).toBe(0);
    expect(s.search(q('foo', { caseSensitive: true })).total).toBe(3);
    expect(s.search(q('foo', { wholeWord: true })).total).toBe(3);
    expect(s.search(q('f(o', { regex: true }))).toEqual({ total: 0, selected: undefined, invalid: true });
    // From the cursor: the first match at or after it.
    editor.setPosition({ lineNumber: 2, column: 2 });
    expect(s.search(q('foo')).selected).toBe(2);
    // Typing in the editor reads the matches again, the selection kept.
    editor.setPosition({ lineNumber: 1, column: 1 });
    editor.executeEdits('typing', [{ range: new monaco.Range(1, 1, 1, 1), text: 'foo ' }]);
    expect(results.at(-1)).toBe(5);
    s.clear();
    expect(decorations(editor, 'findMatch')).toHaveLength(0);
    expect(decorations(editor, 'currentFindMatch')).toHaveLength(0);
  });

  it('replaces the current match and goes to the next, each one step to undo', () => {
    const editor = editorIn(hostEl());
    const model = editor.getModel()!;
    const s = new EditorSearch(monaco, editor, () => {});
    made.push(() => s.dispose());
    s.search(q('foo'));
    expect(s.replace('X')).toEqual({ total: 3, selected: 0, invalid: false });
    expect(model.getValue()).toBe('X bar Foo\nbaz foo foobar');
    // The next match is selected: Replace again replaces it.
    expect(sel(editor)).toEqual([1, 7, 1, 10]);
    s.replace('X');
    expect(model.getValue()).toBe('X bar X\nbaz foo foobar');
    model.undo();
    expect(model.getValue()).toBe('X bar Foo\nbaz foo foobar');
    model.undo();
    expect(model.getValue()).toBe(TEXT);
  });

  it('selects a current match the cursor left before replacing it', () => {
    const editor = editorIn(hostEl());
    const s = new EditorSearch(monaco, editor, () => {});
    made.push(() => s.dispose());
    s.search(q('foo'));
    editor.setPosition({ lineNumber: 2, column: 1 });
    s.replace('X');
    expect(editor.getModel()!.getValue()).toBe(TEXT);
    expect(sel(editor)).toEqual([1, 1, 1, 4]);
  });

  it('replaces all at once, one step to undo, with a regular expression’s groups', () => {
    const editor = editorIn(hostEl());
    const model = editor.getModel()!;
    const s = new EditorSearch(monaco, editor, () => {});
    made.push(() => s.dispose());
    s.search(q('foo'));
    expect(s.replaceAll('Q').total).toBe(0);
    expect(model.getValue()).toBe('Q bar Q\nbaz Q Qbar');
    model.undo();
    expect(model.getValue()).toBe(TEXT);
    s.search(q('f(o+)', { regex: true, caseSensitive: true }));
    s.replaceAll('[$1|$&]');
    expect(model.getValue()).toBe('[oo|foo] bar Foo\nbaz [oo|foo] [oo|foo]bar');
  });

  it('changes nothing in a read-only editor', () => {
    const editor = editorIn(hostEl(), TEXT, { readOnly: true });
    const s = new EditorSearch(monaco, editor, () => {});
    made.push(() => s.dispose());
    s.search(q('foo'));
    s.replace('X');
    s.replaceAll('X');
    expect(editor.getModel()!.getValue()).toBe(TEXT);
  });
});

describe('expandReplacement and editorSeed', () => {
  it('expands $ groups and escapes as Monaco did', () => {
    const groups = ['foo', 'oo', 'x'];
    expect(expandReplacement('$1-$2-$0-$&-$$-$9', groups)).toBe('oo-x-foo-foo-$-$9');
    expect(expandReplacement('a\\nb\\tc\\\\d\\q', groups)).toBe('a\nb\tc\\d\\q');
    expect(expandReplacement('$1', null)).toBe('$1');
  });

  it('seeds with the selection on one line, else the word at the cursor', () => {
    const editor = editorIn(hostEl());
    editor.setSelection(new monaco.Range(1, 5, 1, 8));
    expect(editorSeed(editor)).toBe('bar');
    editor.setSelection(new monaco.Range(1, 5, 2, 2));
    expect(editorSeed(editor)).toBeUndefined();
    editor.setPosition({ lineNumber: 2, column: 2 });
    expect(editorSeed(editor)).toBe('baz');
  });
});

describe('useMonacoFind', () => {
  let root: Root | undefined;
  afterEach(() => {
    if (root) act(() => root!.unmount());
    root = undefined;
  });

  /** A pane with an editor and its find bar. */
  function Pane({ onEditor, replace = true }: { onEditor(e: CodeEditor): void; replace?: boolean }) {
    const host = useRef<HTMLDivElement>(null);
    const ed = useRef<CodeEditor | undefined>(undefined);
    const [ready, setReady] = useState(false);
    useEffect(() => {
      const editor = monaco.editor.create(host.current!, { value: TEXT, automaticLayout: false });
      ed.current = editor;
      onEditor(editor);
      setReady(true);
      return () => {
        const model = editor.getModel();
        editor.dispose();
        model?.dispose();
      };
    }, []); // eslint-disable-line react-hooks/exhaustive-deps
    const find = useMonacoFind({
      id: monacoFindKey('m', 'p'),
      container: host,
      source: () => (ed.current ? { monaco, editors: [ed.current] } : undefined),
      replace,
      active: ready,
    });
    return (
      <div className="pane" data-m="m" data-pane="p">
        <div ref={host} data-host="" />
        {find}
      </div>
    );
  }

  function mount(replace = true): { host: HTMLElement; editor: CodeEditor } {
    const el = hostEl();
    root = createRoot(el);
    let editor: CodeEditor | undefined;
    act(() => root!.render(<Pane replace={replace} onEditor={(e) => (editor = e)} />));
    return { host: el.querySelector<HTMLElement>('[data-host]')!, editor: editor! };
  }
  const bar = (host: Element) => host.querySelector<HTMLElement>('.find-bar');
  const count = (host: Element) => host.querySelector('.find-count')!.textContent;
  const findInput = (host: Element) => host.querySelector<HTMLInputElement>('.find-input:not([data-find-replace])')!;
  function key(k: string, init: KeyboardEventInit = {}, el: Element = document.activeElement!) {
    const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
    act(() => void el.dispatchEvent(e));
    return e;
  }

  it('opens from the page’s Find in the editor’s container, seeded, steps and closes with Escape', () => {
    const { host, editor } = mount();
    expect(host.getAttribute('data-find-scope')).toBe(monacoFindKey('m', 'p'));
    act(() => editor.focus());
    const target = activeFindTarget();
    expect(target?.id).toBe(monacoFindKey('m', 'p'));
    act(() => target!.open());
    // In the editor's container, beside Monaco's own element.
    expect(bar(host)).not.toBeNull();
    expect(bar(host)!.classList.contains('monaco-find-bar')).toBe(true);
    expect(findInput(host).value).toBe('foo');
    expect(document.activeElement).toBe(findInput(host));
    expect(count(host)).toBe(t('find.count', { n: 1, total: 4 }));
    key('Enter');
    expect(count(host)).toBe(t('find.count', { n: 2, total: 4 }));
    expect(sel(editor)).toEqual([1, 9, 1, 12]);
    act(() => target!.next?.());
    expect(count(host)).toBe(t('find.count', { n: 3, total: 4 }));
    key('Escape');
    expect(bar(host)).toBeNull();
    expect(decorations(editor, 'findMatch')).toHaveLength(0);
    expect(editor.hasTextFocus()).toBe(true);
    // The selection stays on the last match.
    expect(sel(editor)).toEqual([2, 5, 2, 8]);
    expect(widget()).toBeNull();
  });

  it('opens from Monaco’s own Find and Replace, and Escape in the editor closes it', async () => {
    const { host, editor } = mount();
    act(() => editor.focus());
    editor.setPosition({ lineNumber: 2, column: 2 });
    await act(async () => editor.trigger('k', 'actions.find', null));
    expect(findInput(host).value).toBe('baz');
    expect(count(host)).toBe(t('find.count', { n: 1, total: 1 }));
    // The keyboard back in the editor: Escape there closes it.
    act(() => editor.focus());
    press(textarea(host), { key: 'Escape', code: 'Escape', keyCode: 27 });
    expect(bar(host)).toBeNull();
    // Replace: the second row, the keyboard in it (the query was seeded).
    editor.setPosition({ lineNumber: 1, column: 1 });
    await act(async () => editor.trigger('k', 'editor.action.startFindReplaceAction', null));
    const field = host.querySelector<HTMLInputElement>('[data-find-replace]')!;
    expect(document.activeElement).toBe(field);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'X');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    key('Enter');
    expect(editor.getModel()!.getValue()).toBe('X bar Foo\nbaz foo foobar');
    expect(count(host)).toBe(t('find.count', { n: 1, total: 3 }));
    act(() => host.querySelector<HTMLElement>('[data-find-replace-all]')!.click());
    expect(editor.getModel()!.getValue()).toBe('X bar X\nbaz X Xbar');
    act(() => void editor.getModel()!.undo());
    expect(editor.getModel()!.getValue()).toBe('X bar Foo\nbaz foo foobar');
    expect(widget()).toBeNull();
  });

  it('offers no replace row where the text cannot be replaced', async () => {
    const { host, editor } = mount(false);
    act(() => editor.focus());
    await act(async () => editor.trigger('k', 'editor.action.startFindReplaceAction', null));
    expect(bar(host)).not.toBeNull();
    expect(host.querySelector('[data-find-replace-toggle]')).toBeNull();
  });

  it('takes the page’s Find key from the editor (the keymap no longer leaves it to Monaco)', () => {
    useKeys.setState({ effective: registry.keybindings.mac as Binding[] });
    const off = installPageKeys();
    try {
      const { host, editor } = mount();
      act(() => editor.focus());
      const e = press(textarea(host), { key: 'f', code: 'KeyF', keyCode: 70, metaKey: true });
      expect(e.defaultPrevented).toBe(true);
      expect(bar(host)).not.toBeNull();
      expect(document.activeElement).toBe(findInput(host));
      expect(widget()).toBeNull();
    } finally {
      off();
    }
  });
});
