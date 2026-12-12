// Monaco's own find widget, closed for good
// (docs/features/28-file-explorer.md#find-and-replace): the app's find bar
// (ui/FindBar.tsx, driven by monacoFind.tsx) finds and replaces in every
// Monaco editor of the app instead. The widget could not be closed (it slid
// up and stayed, its shadow at the editor's top) and drew a hint of its own.
//
// Monaco offers no option to leave its find out, and its find controller
// registers itself whatever loads (multicursor imports it), so the widget
// is taken out where it is made: every way Monaco has of showing it (Find,
// Replace, Find with Selection, Find Next with nothing found, a model
// changed while it was shown, the options' highlight of Add Selection to
// Next Find Match) goes through the controller's _start and
// highlightFindOptions, the only callers of _createFindWidget; all three
// are replaced (routeMonacoFind), so the widget is never made. Find,
// Replace, Find Next and Find Previous, from their keys (⌘F or Ctrl+F,
// ⌘⌥F or Ctrl+H, F3 and ⌘G, with Shift for previous) or Monaco's command
// palette, run the app's instead: an implementation of theirs ahead of
// Monaco's (their MultiEditorAction's addImplementation). Unbinding the
// keys alone was rejected: the actions stay reachable from Monaco's own
// palette and from its other commands, and a user's binding would bring
// the widget back.
//
// This module is a leaf (monaco.ts imports it, and the panes' find
// registers with it): the editor a request comes from is routed to the
// find scope whose element holds it (addMonacoFindScope).

/** What Monaco asked for: Find (the keyboard to the query), Find with the
 * keyboard left in the editor (seed), Replace, or a step. */
export type MonacoFindAction = 'find' | 'seed' | 'replace' | 'next' | 'previous';

/** The editor a request comes from: its container, where it lies. */
export interface MonacoFindEditor {
  getContainerDomNode(): HTMLElement;
}

type Run = (action: MonacoFindAction, editor: MonacoFindEditor) => boolean;

interface Scope {
  el(): Element | null;
  run: Run;
}

const scopes = new Set<Scope>();

/** Routes Monaco's find requests from the editors el holds to run while
 * registered; run says whether it took the request. Returns the removal. */
export function addMonacoFindScope(el: () => Element | null, run: Run): () => void {
  const scope: Scope = { el, run };
  scopes.add(scope);
  return () => void scopes.delete(scope);
}

/** Gives a request of an editor to the innermost scope that holds it;
 * false when none takes it. */
export function runMonacoFind(editor: MonacoFindEditor, action: MonacoFindAction): boolean {
  let node: Element | null = null;
  try {
    node = editor.getContainerDomNode();
  } catch {
    return false;
  }
  if (!node) return false;
  let best: { scope: Scope; el: Element } | undefined;
  for (const scope of scopes) {
    const el = scope.el();
    if (!el || !el.contains(node)) continue;
    if (!best || best.el.contains(el)) best = { scope, el };
  }
  return best ? best.scope.run(action, editor) : false;
}

/** A find action of Monaco's, run by the first of its implementations
 * that takes it (highest priority first). */
interface MultiEditorAction {
  addImplementation(priority: number, fn: (accessor: unknown, editor: MonacoFindEditor, args: unknown) => boolean): { dispose(): void };
}

/** What routeMonacoFind takes of Monaco's find controller module
 * (monaco-editor/editor/contrib/find/browser/findController). */
export interface FindControllerModule {
  FindController: {
    prototype: {
      _start(opts: { forceRevealReplace?: boolean; shouldFocus?: number }): Promise<void>;
      highlightFindOptions(ignoreWhenVisible?: boolean): void;
      _createFindWidget(): void;
    };
  };
  StartFindAction: MultiEditorAction;
  StartFindReplaceAction: MultiEditorAction;
  NextMatchFindAction: MultiEditorAction;
  PreviousMatchFindAction: MultiEditorAction;
}

/** Ahead of Monaco's own implementations (0). */
const PRIORITY = 1000;

const routed = new WeakSet<object>();

/** Takes Monaco's find widget out and gives its actions to the app's find
 * (see the header); once per module. */
export function routeMonacoFind(mod: FindControllerModule): void {
  if (routed.has(mod.FindController)) return;
  routed.add(mod.FindController);
  mod.StartFindAction.addImplementation(PRIORITY, (_a, editor) => runMonacoFind(editor, 'find'));
  mod.StartFindReplaceAction.addImplementation(PRIORITY, (_a, editor) => runMonacoFind(editor, 'replace'));
  mod.NextMatchFindAction.addImplementation(PRIORITY, (_a, editor) => runMonacoFind(editor, 'next'));
  mod.PreviousMatchFindAction.addImplementation(PRIORITY, (_a, editor) => runMonacoFind(editor, 'previous'));
  const proto = mod.FindController.prototype;
  proto._start = function (this: { _editor?: MonacoFindEditor }, opts) {
    // NoFocusChange (0): Find with Selection, Find Next Selection.
    if (this._editor) runMonacoFind(this._editor, opts?.forceRevealReplace ? 'replace' : opts?.shouldFocus === 0 ? 'seed' : 'find');
    return Promise.resolve();
  };
  proto.highlightFindOptions = () => {};
  proto._createFindWidget = () => {};
}
