// Find and replace in a Monaco editor with the app's find bar
// (docs/features/52-ui-components.md), in place of Monaco's find widget,
// which monacoFindRoute.ts takes out.
//
// A pane with an editor calls useMonacoFind and draws what it returns: the
// bar, floating at the top right of the editor's container. It opens from
// the page's Find key (a find target, findTarget.ts) and from Monaco's own
// find keys and commands (monacoFindRoute.ts), seeded with the editor's
// selection on one line, or the word at the cursor, as Monaco seeded its
// own. While it is open the matches are drawn as Monaco drew its own
// (Monaco's findMatch and currentFindMatch decorations, in the overview
// ruler too), the current one selected and scrolled to; Escape in the
// editor closes it too, unless Monaco has a use for Escape there (a
// suggestion list, a snippet, several cursors). Where text can be edited,
// the bar's second row replaces: Replace replaces the current match and goes
// to the next (one step to undo each), Replace All all at once (one step to
// undo); with a regular expression, $1 and $& in the replacement take what
// the match captured.
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type * as MonacoNs from 'monaco-editor';
import { APP_SLUG } from '@workspace/client-core/brand';
import { buildFindSource } from '@workspace/client-core/textFind';
import { PaneFindBar } from '../workbench/FindBar';
import { paneFindKey, useFindTarget } from '../workbench/findTarget';
import { t } from '../i18n';
import type { DisabledReason } from '@workspace/ui';
import type { CodeEditor, Monaco } from './monaco';
import { addMonacoFindScope, type MonacoFindAction, type MonacoFindEditor } from './monacoFindRoute';
import './monaco.css';

/** The find target of a pane's editor: beside the pane's own (a Markdown
 * preview's), and the mark (data-find-scope) of its container, which
 * monaco.css positions for the bar. */
export const monacoFindKey = (m: string, pane: string): string => `${paneFindKey(m, pane)}:monaco`;

/** At most as many matches as Monaco's own find counted. */
export const MATCHES_LIMIT = 19_999;

export interface FindQuery {
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
}

export interface FindResult {
  total: number;
  /** The current match's index. */
  selected?: number;
  /** The query is not a regular expression the editor can run. */
  invalid: boolean;
}

type Position = MonacoNs.IPosition;
type Range = MonacoNs.IRange;

const startOf = (r: Range): Position => ({ lineNumber: r.startLineNumber, column: r.startColumn });
const before = (a: Position, b: Position) => a.lineNumber < b.lineNumber || (a.lineNumber === b.lineNumber && a.column < b.column);
const sameRange = (a: Range, b: Range) =>
  a.startLineNumber === b.startLineNumber &&
  a.startColumn === b.startColumn &&
  a.endLineNumber === b.endLineNumber &&
  a.endColumn === b.endColumn;

/** A replacement as a regular expression's match makes it: $$ is $, $& and
 * $0 the match, $1…$99 its groups; \n and \t a new line and a tab, \\ a
 * backslash. */
export function expandReplacement(pattern: string, groups: readonly string[] | null | undefined): string {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    const n = pattern[i + 1];
    if (c === '\\' && n !== undefined) {
      const esc = n === 'n' ? '\n' : n === 't' ? '\t' : n === '\\' ? '\\' : undefined;
      if (esc !== undefined) {
        out += esc;
        i++;
        continue;
      }
    } else if (c === '$' && n !== undefined) {
      if (n === '$') {
        out += '$';
        i++;
        continue;
      }
      if (n === '&') {
        out += groups?.[0] ?? '';
        i++;
        continue;
      }
      if (/\d/.test(n) && groups) {
        const two = pattern[i + 2];
        const wide = two !== undefined && /\d/.test(two) && Number(n + two) < groups.length;
        const k = Number(wide ? n + two : n);
        if (k < groups.length) {
          out += groups[k] ?? '';
          i += wide ? 2 : 1;
          continue;
        }
      }
    }
    out += c;
  }
  return out;
}

/** What Find is seeded with from an editor: its selection on one line, else
 * the word at the cursor (Monaco's own seed); nothing else. */
export function editorSeed(editor: CodeEditor, maxLen = 200): string | undefined {
  const model = editor.getModel();
  const sel = editor.getSelection();
  if (!model || !sel) return undefined;
  const empty = sel.startLineNumber === sel.endLineNumber && sel.startColumn === sel.endColumn;
  if (!empty) {
    if (sel.startLineNumber !== sel.endLineNumber) return undefined;
    const text = model.getValueInRange(sel);
    return text.trim() && text.length <= maxLen ? text : undefined;
  }
  return model.getWordAtPosition(startOf(sel))?.word || undefined;
}

/** One editor's matches of a query (see the header). The current match's
 * decoration is drawn above the others' (their zIndex, which orders
 * Monaco's decorations, not the page's layers). */
export class EditorSearch {
  private q: FindQuery = { query: '', caseSensitive: false, wholeWord: false, regex: false };
  private matches: MonacoNs.editor.FindMatch[] = [];
  private current = -1;
  private invalid = false;
  /** Its own edits, which it reads again itself. */
  private editing = false;
  private readonly all: MonacoNs.editor.IEditorDecorationsCollection;
  private readonly now: MonacoNs.editor.IEditorDecorationsCollection;
  private readonly subs: MonacoNs.IDisposable[];

  constructor(
    private readonly monaco: Monaco,
    readonly editor: CodeEditor,
    private readonly changed: (r: FindResult) => void,
  ) {
    this.all = editor.createDecorationsCollection();
    this.now = editor.createDecorationsCollection();
    this.subs = [editor.onDidChangeModelContent(() => this.refresh()), editor.onDidChangeModel(() => this.refresh())];
  }

  result(): FindResult {
    return { total: this.matches.length, selected: this.current >= 0 ? this.current : undefined, invalid: this.invalid };
  }

  /** Finds q, the current match the first at or after the selection's
   * start, which it selects and shows. */
  search(q: FindQuery): FindResult {
    this.q = q;
    this.compute();
    this.current = this.indexFrom(this.selectionStart(), 1);
    this.draw();
    this.show();
    return this.result();
  }

  /** The next match (1) or the previous one (-1), round the ends. */
  step(dir: 1 | -1): FindResult {
    const n = this.matches.length;
    if (!n) return this.result();
    this.current = this.current < 0 ? this.indexFrom(this.selectionStart(), dir) : (this.current + dir + n) % n;
    this.draw();
    this.show();
    return this.result();
  }

  /** Replaces the current match and goes to the next; a current match not
   * selected (the cursor moved meanwhile) is selected first. One step to
   * undo. */
  replace(text: string): FindResult {
    const m = this.matches[this.current];
    const model = this.editor.getModel();
    if (!m || !model || this.readOnly()) return this.result();
    const sel = this.editor.getSelection();
    if (!sel || !sameRange(sel, m.range)) {
      this.show();
      return this.result();
    }
    const value = this.q.regex ? expandReplacement(text, m.matches) : text;
    const after = model.getOffsetAt(startOf(m.range)) + value.length;
    this.edit([{ range: m.range, text: value, forceMoveMarkers: true }]);
    this.compute();
    this.current = this.indexFrom(model.getPositionAt(after), 1);
    this.draw();
    this.show();
    return this.result();
  }

  /** Replaces every match at once: one step to undo. */
  replaceAll(text: string): FindResult {
    if (!this.matches.length || this.readOnly()) return this.result();
    this.edit(
      this.matches.map((m) => ({ range: m.range, text: this.q.regex ? expandReplacement(text, m.matches) : text, forceMoveMarkers: true })),
    );
    this.compute();
    this.current = this.matches.length ? this.indexFrom(this.selectionStart(), 1) : -1;
    this.draw();
    return this.result();
  }

  /** Draws no match until the next search. */
  clear(): void {
    this.q = { ...this.q, query: '' };
    this.matches = [];
    this.current = -1;
    this.draw();
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    this.all.clear();
    this.now.clear();
  }

  private readOnly(): boolean {
    return !!this.editor.getOption(this.monaco.editor.EditorOption.readOnly);
  }

  private edit(edits: MonacoNs.editor.IIdentifiedSingleEditOperation[]) {
    this.editing = true;
    try {
      this.editor.pushUndoStop();
      this.editor.executeEdits('find', edits);
      this.editor.pushUndoStop();
    } finally {
      this.editing = false;
    }
  }

  /** The text changed (typed, or loaded again): the matches are read again,
   * the selection left where it is. */
  private refresh() {
    if (this.editing || !this.q.query) return;
    this.compute();
    this.current = this.indexFrom(this.selectionStart(), 1);
    this.draw();
    this.changed(this.result());
  }

  private compute() {
    const model = this.editor.getModel();
    this.invalid = false;
    this.matches = [];
    const { query, regex, caseSensitive, wholeWord } = this.q;
    if (!model || !query) return;
    if (!regex && !wholeWord) {
      this.matches = model.findMatches(query, false, false, caseSensitive, null, false, MATCHES_LIMIT);
      return;
    }
    const built = buildFindSource(query, { caseSensitive, wholeWord, regex });
    if (!built.source) {
      this.invalid = !!built.error;
      return;
    }
    // Use the shared Unicode word-boundary expression instead of Monaco's ASCII
    // wordSeparators post-filter so CJK/Unicode punctuation, symbol queries, and
    // regex alternations share semantics with document preview and project search.
    this.matches = model.findMatches(built.source, false, true, caseSensitive, null, regex, MATCHES_LIMIT);
  }

  private selectionStart(): Position {
    const sel = this.editor.getSelection();
    return sel ? startOf(sel) : { lineNumber: 1, column: 1 };
  }

  /** The first match at or after at (dir 1), or the last before it (-1),
   * round the ends; -1 for none. */
  private indexFrom(at: Position, dir: 1 | -1): number {
    const n = this.matches.length;
    if (!n) return -1;
    if (dir > 0) {
      const i = this.matches.findIndex((m) => !before(startOf(m.range), at));
      return i < 0 ? 0 : i;
    }
    for (let i = n - 1; i >= 0; i--) if (before(startOf(this.matches[i]!.range), at)) return i;
    return n - 1;
  }

  private draw() {
    const e = this.monaco.editor;
    const ruler = { color: { id: 'editorOverviewRuler.findMatchForeground' }, position: e.OverviewRulerLane.Center };
    const stickiness = e.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges;
    this.all.set(
      this.matches.map((m) => ({
        range: m.range,
        options: {
          className: 'findMatch',
          inlineClassName: 'findMatchInline',
          stickiness,
          zIndex: 9,
          overviewRuler: ruler,
          showIfCollapsed: true,
        },
      })),
    );
    const cur = this.matches[this.current];
    this.now.set(
      cur
        ? [
            {
              range: cur.range,
              options: {
                className: 'currentFindMatch',
                inlineClassName: 'currentFindMatchInline',
                stickiness,
                zIndex: 10,
                showIfCollapsed: true,
              },
            },
          ]
        : [],
    );
  }

  private show() {
    const cur = this.matches[this.current];
    if (!cur) return;
    this.editor.setSelection(cur.range);
    this.editor.revealRangeInCenterIfOutsideViewport(cur.range, this.monaco.editor.ScrollType.Smooth);
  }
}

/** The context key on while the bar is open, which Escape in the editor
 * closes it under. */
const FIND_OPEN = 'appFindOpen';
/** When Escape in the editor is the bar's: not while Monaco uses it. */
const ESCAPE_WHEN = [
  FIND_OPEN,
  '!isComposing',
  '!suggestWidgetVisible',
  '!parameterHintsVisible',
  '!renameInputVisible',
  '!inSnippetMode',
  '!editorHasMultipleSelections',
  '!inlineSuggestionVisible',
  '!referenceSearchVisible',
  '!markersNavigationVisible',
  '!accessibilityHelpWidgetVisible',
].join(' && ');

interface EscapeKey {
  key?: MonacoNs.editor.IContextKey<boolean>;
  close: () => void;
}
const escapes = new WeakMap<CodeEditor, EscapeKey>();

/** The editor's Escape for its find bar: one action per editor, whose
 * keybinding holds while FIND_OPEN is on in that editor. */
function escapeOf(monaco: Monaco, editor: CodeEditor, close: () => void): EscapeKey {
  let entry = escapes.get(editor);
  if (!entry) {
    const made: EscapeKey = { key: editor.createContextKey?.(FIND_OPEN, false), close };
    editor.addAction?.({
      id: `${APP_SLUG}.find.close`,
      label: t('find.close'),
      keybindings: [monaco.KeyCode.Escape],
      precondition: FIND_OPEN,
      keybindingContext: ESCAPE_WHEN,
      run: () => made.close(),
    });
    escapes.set(editor, made);
    entry = made;
  }
  entry.close = close;
  return entry;
}

export interface MonacoFindOptions {
  /** Its find target's id (findTarget.ts). */
  id: string;
  /** What holds the editor: where Find applies when the keyboard is in it,
   * and where the bar floats (positioned). */
  container: RefObject<HTMLElement | null>;
  /** Monaco and the editors searched once they are made: the one with the
   * keyboard, else the one searched last, else the first (a diff gives its
   * modified side first). */
  source(): { monaco: Monaco; editors: readonly CodeEditor[] } | undefined;
  /** Text can be replaced here (a file's editor, a scratchpad). */
  replace?: boolean;
  /** Why nothing can be replaced now. */
  replaceDisabled?: DisabledReason;
  /** Find applies now (the editor is shown). */
  active: boolean;
}

interface Session {
  editor: CodeEditor;
  search: EditorSearch;
  escape: EscapeKey;
  gone: MonacoNs.IDisposable;
}

/** The find bar of a pane's Monaco editor (see the header): render what
 * it returns. */
export function useMonacoFind({ id, container, source, replace = false, replaceDisabled, active }: MonacoFindOptions): ReactNode {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [options, setOptions] = useState({ caseSensitive: false, wholeWord: false, regex: false });
  const [replaceText, setReplaceText] = useState('');
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [focus, setFocus] = useState<{ seq: number; field: 'find' | 'replace' }>({ seq: 0, field: 'find' });
  const [result, setResult] = useState<FindResult>({ total: 0, invalid: false });
  /** Counts the openings: each searches again from the selection. */
  const [opened, setOpened] = useState(0);
  const session = useRef<Session | undefined>(undefined);
  /** Opened with the keyboard left in the editor (Find with Selection). */
  const keepEditor = useRef<CodeEditor | undefined>(undefined);

  const end = (s: Session | undefined) => {
    if (!s) return;
    s.search.dispose();
    s.gone.dispose();
    s.escape.key?.set(false);
  };

  const close = (refocus = true) => {
    const s = session.current;
    setOpen(false);
    s?.search.clear();
    s?.escape.key?.set(false);
    if (refocus) s?.editor.focus();
  };

  const bind = (monaco: Monaco, editor: CodeEditor): Session => {
    const s = session.current;
    if (s?.editor === editor) return s;
    end(s);
    const made: Session = {
      editor,
      search: new EditorSearch(monaco, editor, setResult),
      escape: escapeOf(monaco, editor, () => live.current.close()),
      gone: editor.onDidDispose(() => {
        if (session.current !== made) return;
        session.current = undefined;
        setOpen(false);
      }),
    };
    session.current = made;
    return made;
  };

  const openFind = (action: 'find' | 'seed' | 'replace', seed?: string, from?: MonacoFindEditor): boolean => {
    const src = source();
    if (!src?.editors.length) return false;
    const last = session.current?.editor;
    const editor =
      src.editors.find((e) => e === from) ??
      src.editors.find((e) => e.hasTextFocus?.()) ??
      (last && src.editors.includes(last) ? last : undefined) ??
      src.editors[0]!;
    const s = bind(src.monaco, editor);
    const text = seed || editorSeed(editor);
    if (text) setQuery(text);
    const toReplace = action === 'replace' && replace && !replaceDisabled;
    if (toReplace) setReplaceOpen(true);
    setOpen(true);
    setOpened((n) => n + 1);
    if (action === 'seed') keepEditor.current = editor;
    else setFocus((f) => ({ seq: f.seq + 1, field: toReplace && (text || query) ? 'replace' : 'find' }));
    s.escape.key?.set(true);
    return true;
  };

  /** The next or previous match; with none found yet, find opens seeded
   * from the editor, the keyboard left where it is (as Monaco's Find Next). */
  const step = (dir: 1 | -1, from?: MonacoFindEditor): boolean => {
    const s = session.current;
    if (!open || !query || !s) return openFind('seed', undefined, from);
    setResult(s.search.step(dir));
    return true;
  };

  // The latest of them, for what Monaco and the page call later.
  const live = useRef({ close, openFind, step, active });
  live.current = { close, openFind, step, active };

  useEffect(
    () =>
      addMonacoFindScope(
        () => container.current,
        (action: MonacoFindAction, editor) => {
          const l = live.current;
          if (!l.active) return false;
          if (action === 'next' || action === 'previous') return l.step(action === 'next' ? 1 : -1, editor);
          return l.openFind(action, undefined, editor);
        },
      ),
    [container],
  );

  useFindTarget(
    id,
    container,
    {
      open: (seed) => void openFind('find', seed),
      replace: (seed) => void openFind('replace', seed),
      next: () => void step(1),
      previous: () => void step(-1),
      close: () => close(),
    },
    active,
  );

  // Searched as the query and its options change, and again on each opening.
  useEffect(() => {
    if (!open) return;
    const s = session.current;
    if (s) setResult(s.search.search({ query, ...options }));
  }, [open, query, options, opened]);

  // Find with Selection: the bar opens, the keyboard stays in the editor.
  useEffect(() => {
    const editor = keepEditor.current;
    keepEditor.current = undefined;
    editor?.focus();
  }, [opened]);

  useEffect(() => {
    if (!active && open) live.current.close(false);
  }, [active, open]);

  useEffect(
    () => () => {
      end(session.current);
      session.current = undefined;
    },
    [],
  );

  const toggle = (k: keyof typeof options) => () => setOptions((o) => ({ ...o, [k]: !o[k] }));
  const s = session.current;
  const el = container.current;
  if (!el) return null;
  // In the editor's container: the kit's bar, its root a float (data-float)
  // material.css keeps opaque.
  const bar = (
    <PaneFindBar
      open={open}
      className="monaco-find-bar"
      query={query}
      onQueryChange={setQuery}
      total={result.total}
      selected={result.selected}
      invalid={result.invalid}
      focusSeq={focus.seq}
      focusField={focus.field}
      onPrevious={() => step(-1)}
      onNext={() => step(1)}
      onClose={() => close()}
      caseSensitive={options.caseSensitive}
      onToggleCaseSensitive={toggle('caseSensitive')}
      wholeWord={options.wholeWord}
      onToggleWholeWord={toggle('wholeWord')}
      regex={options.regex}
      onToggleRegex={toggle('regex')}
      replace={
        replace
          ? {
              value: replaceText,
              onChange: setReplaceText,
              onReplace: () => s && setResult(s.search.replace(replaceText)),
              onReplaceAll: () => s && setResult(s.search.replaceAll(replaceText)),
              open: replaceOpen,
              onOpenChange: setReplaceOpen,
              disabledReason: replaceDisabled,
            }
          : undefined
      }
    />
  );
  return createPortal(bar, el);
}
