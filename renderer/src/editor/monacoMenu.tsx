// The context menu of Monaco editors (a file's, a scratchpad's, both sides
// of a diff): the app's menu (contextMenu.ts, rendered at the app's root and
// kept inside the window) in place of Monaco's own, which is off
// (contextmenu: false, monaco.ts). Monaco's went into the editor's container
// and chose its side by the window's width, so in the rightmost pane beside
// an open sidebar it opened under the sidebar, cut by the workspace's
// overflow, and it named its items in English. This one lists:
//  - Monaco's actions and commands by id, each only while it applies (an
//    action's isSupported, a command's context keys: a language service with
//    definitions, a writable model…), named in the UI's language with the
//    key Monaco binds them to;
//  - Cut, Copy and Paste (Cut and Paste only where the editor is writable);
//  - the actions on selected text (selectionActions.ts: the AI assistant's
//    Explain and Translate) for a selection that is not only white space,
//    then the items plugins add to an editor (addEditorMenuItems: Dictate);
//  - the Command Palette.
// A right click outside the selection moves the caret there first, inside it
// keeps the selection, as Monaco does; Shift+F10 opens it at the caret, the
// menu key as the browser places it.

import type * as MonacoNs from 'monaco-editor';
import type { ReactNode } from 'react';
import {
  AlignLeft,
  ClipboardPaste,
  Command,
  Copy,
  CornerDownRight,
  Eye,
  ListTree,
  PencilLine,
  Replace,
  Scissors,
  TextSelect,
} from 'lucide-react';
import type { AnchorRect } from '../core/anchoredFloat';
import { openMenu, type MenuEntry, type MenuItem } from '@workspace/ui/contextMenu';
import { t, type MessageKey } from '../i18n';
import { isMac, keyLabel } from '@workspace/input/keys';
import { selectionMenuItems, type SelectionAnchor, type SelectionContext } from '../actions/selectionActions';

type Monaco = typeof MonacoNs;
type CodeEditor = MonacoNs.editor.ICodeEditor;
type Position = { lineNumber: number; column: number };

/** Monaco's actions and commands the menu runs, by id. */
export const EditorCommand = {
  RevealDefinition: 'editor.action.revealDefinition',
  GoToReferences: 'editor.action.goToReferences',
  PeekDefinition: 'editor.action.peekDefinition',
  Rename: 'editor.action.rename',
  ChangeAll: 'editor.action.changeAll',
  FormatDocument: 'editor.action.formatDocument',
  FormatSelection: 'editor.action.formatSelection',
  Cut: 'editor.action.clipboardCutAction',
  Copy: 'editor.action.clipboardCopyAction',
  Paste: 'editor.action.clipboardPasteAction',
  CommandPalette: 'editor.action.quickCommand',
} as const;
export type EditorCommand = (typeof EditorCommand)[keyof typeof EditorCommand];

/** Where a clipboard command shows: Monaco registers them as commands, not
 * as an editor's actions, so they have no isSupported to ask. */
const Clipboard = { Always: 'always', Writable: 'writable' } as const;
type Clipboard = (typeof Clipboard)[keyof typeof Clipboard];

/** The editor's context keys a command's precondition reads. */
const ContextKey = {
  HasDefinitionProvider: 'editorHasDefinitionProvider',
  HasReferenceProvider: 'editorHasReferenceProvider',
  InEmbeddedEditor: 'isInEmbeddedEditor',
  InPeekEditor: 'inReferenceSearchEditor',
} as const;
type ContextKey = (typeof ContextKey)[keyof typeof ContextKey];

interface Entry {
  id: EditorCommand;
  label: MessageKey;
  icon: ReactNode;
  clipboard?: Clipboard;
  /** A command that is not an editor's action (the go-to commands are
   * Monaco's Action2s): its precondition, the context keys set and unset. */
  when?: { set: readonly ContextKey[]; unset: readonly ContextKey[] };
  /** Shown only with text selected, as in Monaco's menu. */
  selection?: boolean;
  /** The key shown when Monaco binds none: in a browser the clipboard's
   * keys are the browser's own. */
  key?: string;
}

const mod = isMac ? 'cmd' : 'ctrl';

/** The menu's groups of Monaco's items, separated; the actions on the
 * selection and the plugins' items come after them, the palette last. */
const GROUPS: readonly (readonly Entry[])[] = [
  [
    {
      id: EditorCommand.RevealDefinition,
      label: 'editor.menu.goToDefinition',
      icon: <CornerDownRight />,
      when: { set: [ContextKey.HasDefinitionProvider], unset: [ContextKey.InEmbeddedEditor] },
    },
    {
      id: EditorCommand.GoToReferences,
      label: 'editor.menu.goToReferences',
      icon: <ListTree />,
      when: { set: [ContextKey.HasReferenceProvider], unset: [ContextKey.InPeekEditor, ContextKey.InEmbeddedEditor] },
    },
    {
      id: EditorCommand.PeekDefinition,
      label: 'editor.menu.peekDefinition',
      icon: <Eye />,
      when: { set: [ContextKey.HasDefinitionProvider], unset: [ContextKey.InPeekEditor, ContextKey.InEmbeddedEditor] },
    },
  ],
  [
    { id: EditorCommand.Rename, label: 'editor.menu.rename', icon: <PencilLine /> },
    { id: EditorCommand.ChangeAll, label: 'editor.menu.changeAll', icon: <Replace /> },
    { id: EditorCommand.FormatDocument, label: 'editor.menu.formatDocument', icon: <AlignLeft /> },
    { id: EditorCommand.FormatSelection, label: 'editor.menu.formatSelection', icon: <TextSelect />, selection: true },
  ],
  [
    { id: EditorCommand.Cut, label: 'editor.menu.cut', icon: <Scissors />, clipboard: Clipboard.Writable, key: `${mod}+x` },
    { id: EditorCommand.Copy, label: 'editor.menu.copy', icon: <Copy />, clipboard: Clipboard.Always, key: `${mod}+c` },
    { id: EditorCommand.Paste, label: 'editor.menu.paste', icon: <ClipboardPaste />, clipboard: Clipboard.Writable, key: `${mod}+v` },
  ],
];

const PALETTE: Entry = { id: EditorCommand.CommandPalette, label: 'editor.menu.commandPalette', icon: <Command /> };

/** The lines of text around a selection an action is given (Explain's). */
const SURROUNDING_LINES = 12;

/** The items plugins add to each editor's menu. */
const added = new WeakMap<CodeEditor, Set<() => MenuEntry[]>>();

/** Adds items to an editor's menu after the actions on its selection (the
 * AI assistant's Dictate); items is asked each time the menu opens. Returns
 * their removal. */
export function addEditorMenuItems(editor: CodeEditor, items: () => MenuEntry[]): () => void {
  let set = added.get(editor);
  if (!set) added.set(editor, (set = new Set()));
  set.add(items);
  return () => {
    set.delete(items);
  };
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi));

/** A position of the editor's text in the window (kept within the editor
 * when scrolled out of it). */
export function editorPointRect(editor: CodeEditor, pos: Position): AnchorRect | undefined {
  const dom = editor.getDomNode?.();
  if (!dom || !dom.isConnected) return undefined;
  const r = dom.getBoundingClientRect();
  if (r.width <= 0 && r.height <= 0) return undefined;
  const vis = editor.getScrolledVisiblePosition?.(pos);
  if (!vis) return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
  const top = clamp(r.top + vis.top, r.top, r.bottom);
  const left = clamp(r.left + vis.left, r.left, r.right);
  return { left, top, right: left + 1, bottom: clamp(top + vis.height, top, r.bottom) };
}

/** Calls back when what the editor shows moves (scrolling, its size, the
 * cursor). */
export function watchEditor(editor: CodeEditor, changed: () => void): () => void {
  const subs = [editor.onDidScrollChange?.(changed), editor.onDidLayoutChange?.(changed), editor.onDidChangeCursorPosition?.(changed)];
  return () => {
    for (const s of subs) s?.dispose();
  };
}

/** An anchor at a position of the editor's text, following its scrolling. */
function editorAnchor(editor: CodeEditor, pos: Position): SelectionAnchor {
  return { rect: () => editorPointRect(editor, pos), watch: (changed) => watchEditor(editor, changed), align: 'start' };
}

/** The editor's selected text and where it is, for the actions on selected
 * text: their result placed below the selection's end, with the file's
 * path, its language and the lines around it. Undefined without a
 * selection or for one of only white space. */
export function editorSelection(editor: CodeEditor): { text: string; at: SelectionContext } | undefined {
  const model = editor.getModel();
  const sel = editor.getSelection();
  if (!model || !sel || sel.isEmpty()) return undefined;
  const text = model.getValueInRange(sel);
  if (!text.trim()) return undefined;
  const lines = (from: number, to: number) => {
    const out: string[] = [];
    for (let i = from; i <= to; i++) out.push(model.getLineContent(i));
    return out.join('\n');
  };
  return {
    text,
    at: {
      surface: 'editor',
      anchor: editorAnchor(editor, { lineNumber: sel.endLineNumber, column: sel.endColumn }),
      filePath: model.uri.path,
      codeLanguage: model.getLanguageId(),
      surrounding: {
        before: lines(Math.max(1, sel.startLineNumber - SURROUNDING_LINES), sel.startLineNumber - 1),
        after: lines(sel.endLineNumber + 1, Math.min(model.getLineCount(), sel.endLineNumber + SURROUNDING_LINES)),
      },
    },
  };
}

/** The key Monaco binds a command to, as it names it ("F12", "⇧⌥F"). The
 * standalone editor's API has no lookup of keys: its keybinding service is
 * a field of the editor (not renamed in Monaco's build); without it, no key
 * shows. */
function boundKey(editor: CodeEditor, id: string): string | undefined {
  const service = (
    editor as unknown as { _standaloneKeybindingService?: { lookupKeybinding(id: string): { getLabel(): string | null } | undefined } }
  )._standaloneKeybindingService;
  return service?.lookupKeybinding(id)?.getLabel() ?? undefined;
}

/** The value of one of the editor's context keys. Its context key service
 * is a getter of the editor Monaco's API does not declare; without it, no
 * command that needs a key shows. */
function contextKey(editor: CodeEditor, key: ContextKey): unknown {
  const service = (editor as unknown as { contextKeyService?: { getContextKeyValue(key: string): unknown } }).contextKeyService;
  return service ? service.getContextKeyValue(key) : undefined;
}

/** The menu of the editor as it is now (its model, selection and focus). */
export function editorMenu(monaco: Monaco, editor: CodeEditor): MenuEntry[] {
  const readOnly = !!editor.getOption(monaco.editor.EditorOption.readOnly);
  const selected = editor.getSelection()?.isEmpty() === false;
  const applies = (e: Entry): boolean => {
    const action = editor.getAction(e.id);
    if (action) return action.isSupported();
    if (e.when) return e.when.set.every((k) => !!contextKey(editor, k)) && !e.when.unset.some((k) => !!contextKey(editor, k));
    return !!e.clipboard;
  };
  const item = (e: Entry): MenuItem[] => {
    if (!applies(e)) return [];
    if (e.clipboard === Clipboard.Writable && readOnly) return [];
    if (e.selection && !selected) return [];
    return [
      {
        label: t(e.label),
        icon: e.icon,
        hint: boundKey(editor, e.id) ?? (e.key ? keyLabel(e.key) : undefined),
        run: () => {
          // The commands act on the focused editor (the clipboard's on its
          // text focus); the menu gave the keyboard back already.
          editor.focus();
          editor.trigger('contextmenu', e.id, null);
        },
      },
    ];
  };
  const out: MenuEntry[] = [];
  for (const group of GROUPS) out.push(...group.flatMap(item), 'sep');
  const sel = editorSelection(editor);
  if (sel) out.push(...selectionMenuItems(sel.text, sel.at));
  for (const items of added.get(editor) ?? []) out.push(...items());
  out.push('sep', ...item(PALETTE));
  return out;
}

/** Opens the editor's menu at a point of the window, or at its caret. */
function open(monaco: Monaco, editor: CodeEditor, at?: { clientX: number; clientY: number }) {
  let point = at;
  if (!point) {
    const pos = editor.getPosition();
    const r = pos ? editorPointRect(editor, pos) : undefined;
    if (!r) return;
    point = { clientX: r.left, clientY: r.bottom };
  }
  openMenu({ ...point, preventDefault() {}, stopPropagation() {} }, editorMenu(monaco, editor));
}

/** Gives an editor the app's menu: on a right click in its text or the
 * menu key, and Shift+F10. The listeners go with the editor. */
export function attachEditorMenu(monaco: Monaco, editor: CodeEditor): void {
  const target = monaco.editor.MouseTargetType;
  editor.onContextMenu((e) => {
    const type = e.target.type;
    // A widget's own fields (the find widget's) keep the browser's menu.
    if (type === target.OVERLAY_WIDGET) return;
    e.event.preventDefault();
    // Text a language service shows (inlay hints) is not the document's.
    if (e.target.type === target.CONTENT_TEXT && (e.target.detail as { injectedText?: unknown }).injectedText) return;
    e.event.stopPropagation();
    // Only the text has a menu, not the margin or the scrollbars.
    if (type !== target.CONTENT_TEXT && type !== target.CONTENT_EMPTY && type !== target.TEXTAREA) return;
    if (!editor.getModel()) return;
    editor.focus();
    const pos = e.target.position;
    if (pos && !editor.getSelections()?.some((s) => s.containsPosition(pos))) editor.setPosition(pos);
    // The menu key on the editor's input: at the caret.
    const ev = e.event.browserEvent;
    open(monaco, editor, type === target.TEXTAREA ? undefined : { clientX: ev.clientX, clientY: ev.clientY });
  });
  editor.onKeyDown((e) => {
    if (e.keyCode !== monaco.KeyCode.F10 || !e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
    e.preventDefault();
    e.stopPropagation();
    open(monaco, editor);
  });
}
