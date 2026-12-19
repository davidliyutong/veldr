// The arrangement of a machine's panes that every client shares: workspaces
// (a name and a directory), each with tabs, each a tree of split panes whose
// leaves are terminals, VS Code views and previews of a file. It is the
// document "layout" in the machine's terminal core
// (docs/features/22-terminal-protocol.md), tested with the vectors in
// spec/vectors/layout. The functions return new values and never change
// their arguments; a layout is its own document value, and fields this
// version does not know are kept at every level.

import { isSessionId } from '@workspace/client-core/sessionId';
import { isTerminalAddress as isAddress } from '@workspace/hub-contract/terminal';
export { isSessionId, isAddress };

export const LAYOUT_DOCUMENT = 'layout';
/** The id of the workspace a version 1 document's tabs are read into. */
export const DEFAULT_WORKSPACE_ID = 'default';

export type Axis = 'horizontal' | 'vertical';

/** Fields of a newer client, written back as they were. */
type Extra = { [key: string]: unknown };

/** A terminal of the machine's terminal core, by its address. A coding
 * agent's terminal may say which session it runs; read from a document, a
 * field of another type or shape is left out, and so is one earlier
 * versions wrote that this one drops (terminalFields). */
export type TerminalLeaf = Extra & {
  terminal: string;
  /** The session of the agent in it (a lower-case UUID, isSessionId). */
  session?: string;
  /** The address of the terminal this one took the place of (isAddress). */
  before?: string;
};

/** The fields of a terminal leaf whose values are checked, and the only
 * ones setTerminalFields changes. */
export const TERMINAL_FIELDS = ['session', 'before'] as const;

/** Fields of a terminal leaf that earlier versions wrote and that are
 * dropped when a document is read: render ("native": the pane showed the
 * agent's conversation over its terminal). */
export const DROPPED_TERMINAL_FIELDS = ['render'] as const;

/** Whether a checked field of a terminal leaf has a value it may have. */
function validTerminalField(field: (typeof TERMINAL_FIELDS)[number], v: unknown): boolean {
  if (field === 'session') return isSessionId(v);
  return isAddress(v);
}

/** A terminal leaf without the checked fields whose values are not what
 * they may be, and without the dropped ones; the same leaf when it has
 * none of either. */
function terminalFields(leaf: TerminalLeaf): TerminalLeaf {
  const bad = [
    ...TERMINAL_FIELDS.filter((f) => Object.hasOwn(leaf, f) && !validTerminalField(f, leaf[f])),
    ...DROPPED_TERMINAL_FIELDS.filter((f) => Object.hasOwn(leaf, f)),
  ];
  if (!bad.length) return leaf;
  const next: TerminalLeaf = { ...leaf };
  for (const f of bad) delete next[f];
  return next;
}

/** VS Code of the machine for a folder ("" for the one code-server opens). */
export type CodeView = Extra & { id: string; folder: string };
export type CodeLeaf = Extra & { code: CodeView };
/** A file or directory of the machine, shown by the preview. */
export type PreviewView = Extra & { id: string; path: string };
export type PreviewLeaf = Extra & { preview: PreviewView };
/** A pane a plugin draws (renderer/src/plugin-host): its kind of pane, and fields
 * of the plugin's own. */
export type PluginView = Extra & { id: string; plugin: string; kind: string };
// Only a local projection supplies this key. Symbol fields never enter JSON.
export const presentation = Symbol('local presentation');
export const isHeld = (key: string | undefined) => key?.startsWith('held:') === true;
export const hasHeld = (tab: Tab) => tabPanes(tab).some(isHeld);
export type PluginLeaf = Extra & { view: PluginView; [presentation]?: string };
/** A pane: a terminal, a VS Code view, a preview or a plugin's pane. */
export type Leaf = TerminalLeaf | CodeLeaf | PreviewLeaf | PluginLeaf;
/** ratio is the first child's share, 0.1 to 0.9. */
export type Split = Extra & { split: Axis; ratio: number; children: [Node, Node] };
/** A leaf, a split, or a node of a kind this version does not know, kept as it is. */
export type Node = Leaf | Split | Extra;

export type Tab = Extra & {
  /** Set only when the user named the tab. */
  name?: string;
  /** Pinned: it stays left of the others, Close Others and Close to the
   * Right leave it, pane.close leaves its last pane, and it shows a pin
   * where the others have ×. */
  pinned?: true;
  /** Muted: its agents and terminals make no sound, no notification, no
   * unread/attention badge, and do not count toward the app badge. */
  muted?: true;
  root: Node;
  /** The pane with the keyboard focus (paneKey). */
  focused: string;
};

export type Workspace = Extra & {
  id: string;
  /** The user's name for it; empty for none (workspaceTitle). */
  name: string;
  /** Where new terminals start; empty for none. */
  cwd: string;
  tabs: Tab[];
  selected: number;
  /** Muted: its tabs' agents and terminals make no sound, no notification,
   * no unread/attention badge, and do not count toward the app badge. */
  muted?: true;
};

export type Layout = Extra & { version: 2; workspaces: Workspace[]; selected: number };

export const emptyLayout: Layout = { version: 2, workspaces: [], selected: 0 };

const isObject = (v: unknown): v is Extra => typeof v === 'object' && v !== null && !Array.isArray(v);
const clampRatio = (ratio: number) => Math.min(Math.max(ratio, 0.1), 0.9);
const clampIndex = (index: number, count: number) => (count ? Math.min(Math.max(index, 0), count - 1) : 0);
const readIndex = (v: unknown, count: number) => (typeof v === 'number' && Number.isInteger(v) ? clampIndex(v, count) : 0);
const text = (v: unknown) => (typeof v === 'string' ? v : '');
const id = (v: unknown) => isObject(v) && typeof v.id === 'string' && v.id !== '';

/** The key of a VS Code view's pane: what a tab's focus and the functions
 * here name it by. Terminals go by their address. */
export const codeKey = (id: string) => `code:${id}`;
export const previewKey = (id: string) => `preview:${id}`;
export const viewKey = (id: string) => `view:${id}`;

export const isTerminalLeaf = (node: Node): node is TerminalLeaf => typeof node.terminal === 'string' && node.terminal !== '';
export const isCodeLeaf = (node: Node): node is CodeLeaf => !isTerminalLeaf(node) && id(node.code);
export const isPreviewLeaf = (node: Node): node is PreviewLeaf =>
  !isTerminalLeaf(node) && !isCodeLeaf(node) && id(node.preview) && text((node.preview as Extra).path) !== '';
export const isPluginLeaf = (node: Node): node is PluginLeaf =>
  !isTerminalLeaf(node) &&
  !isCodeLeaf(node) &&
  !isPreviewLeaf(node) &&
  id(node.view) &&
  text((node.view as Extra).plugin) !== '' &&
  text((node.view as Extra).kind) !== '';

/** A pane's key: a terminal's address, code:<id>, preview:<id> or
 * view:<id>; undefined for splits and nodes of unknown kinds. */
export function paneKey(node: Node): string | undefined {
  if (isTerminalLeaf(node)) return node.terminal;
  if (isCodeLeaf(node)) return codeKey(node.code.id);
  if (isPreviewLeaf(node)) return previewKey(node.preview.id);
  if (isPluginLeaf(node)) return node[presentation] ?? viewKey(node.view.id);
  return undefined;
}

export const isLeaf = (node: Node): node is Leaf => paneKey(node) !== undefined;

export function isSplit(node: Node): node is Split {
  const children = node.children;
  return (
    !isLeaf(node) &&
    (node.split === 'horizontal' || node.split === 'vertical') &&
    Array.isArray(children) &&
    children.length === 2 &&
    children.every(isObject)
  );
}

/** The leaves of a tree, in order. */
export function leavesOf(node: Node): Leaf[] {
  if (isLeaf(node)) return [node];
  return isSplit(node) ? [...leavesOf(node.children[0]), ...leavesOf(node.children[1])] : [];
}

/** The keys of a tree's panes, in order. */
export const panesOf = (node: Node): string[] => leavesOf(node).map((l) => paneKey(l)!);

/** The addresses of a tree's terminals, in order. */
export const terminalsOf = (node: Node): string[] => leavesOf(node).flatMap((l) => (isTerminalLeaf(l) ? [l.terminal] : []));

/** A plugin's pane: its key (view:<id>) and its view. */
export interface ViewPane {
  key: string;
  view: PluginView;
}

/** The plugins' panes of a tree, in order. */
export const viewsOf = (node: Node): ViewPane[] =>
  leavesOf(node).flatMap((l) => (isPluginLeaf(l) ? [{ key: paneKey(l)!, view: l.view }] : []));

export const tabPanes = (tab: Tab): string[] => panesOf(tab.root);

/** A pending action follows a reorder, never a changed set of panes. */
export function capturePanes(panes: readonly string[]) {
  const initial = new Set(panes);
  return (now: readonly string[]) =>
    now.length === panes.length && new Set(now).size === initial.size && now.every((key) => initial.has(key));
}

export const tabTerminals = (tab: Tab): string[] => terminalsOf(tab.root);
export const workspaceTerminals = (ws: Workspace): string[] => ws.tabs.flatMap(tabTerminals);
export const layoutTerminals = (layout: Layout): string[] => layout.workspaces.flatMap(workspaceTerminals);
export const tabViews = (tab: Tab): ViewPane[] => viewsOf(tab.root);
/** Reordering preserves a view object. Reuse and changing a diff's
 * baseline can keep both the key and the document while replacing it. */
export function samePane(leaf: Leaf, other: Leaf | null | undefined) {
  if (!other || paneKey(leaf) !== paneKey(other)) return false;
  if (isPluginLeaf(leaf)) return isPluginLeaf(other) && other.view === leaf.view;
  if (isPreviewLeaf(leaf)) return isPreviewLeaf(other) && other.preview.path === leaf.preview.path;
  if (isCodeLeaf(leaf)) return isCodeLeaf(other) && other.code.folder === leaf.code.folder;
  return isTerminalLeaf(other);
}
export function captureTabInstance(tab: Tab) {
  const sameKeys = capturePanes(tabPanes(tab));
  const leaves = leavesOf(tab.root);
  return (other: Tab) => sameKeys(tabPanes(other)) && leaves.every((leaf) => samePane(leaf, leafOf(other.root, paneKey(leaf)!)));
}
export const workspaceViews = (ws: Workspace): ViewPane[] => ws.tabs.flatMap(tabViews);
export const layoutViews = (layout: Layout): ViewPane[] => layout.workspaces.flatMap(workspaceViews);
export const selectedWorkspace = (layout: Layout): Workspace | undefined => layout.workspaces[layout.selected];
export const selectedTab = (layout: Layout): Tab | undefined => {
  const ws = selectedWorkspace(layout);
  return ws?.tabs[ws.selected];
};
/** The selected tab's focused pane. */
export const focusedPane = (layout: Layout): string | undefined => selectedTab(layout)?.focused || undefined;

/** The selected tab's focused pane when it is a terminal. */
export function focusedTerminal(layout: Layout): string | undefined {
  const tab = selectedTab(layout);
  return tab && tabTerminals(tab).includes(tab.focused) ? tab.focused : undefined;
}

/** Where a pane is: the indexes of its workspace and tab. */
/** Whether a terminal of the machine is none of its panes, as far as its
 * layout tells (an unknown layout tells nothing): a program in the terminal
 * core started it outside this UI (`hc run`, another app of the core's
 * clients), or a closed pane's terminal lives on for Undo Close. Such a
 * terminal asks the user for nothing here: it is not in the agents' list,
 * notifications or badge, since none of its panes can be shown. */
export function unplaced(layout: Layout | undefined, address: string): boolean {
  return !!layout && !locate(layout, address);
}

export function locate(layout: Layout, key: string): { workspace: number; tab: number } | null {
  for (const [w, ws] of layout.workspaces.entries()) {
    const t = ws.tabs.findIndex((tab) => tabPanes(tab).includes(key));
    if (t >= 0) return { workspace: w, tab: t };
  }
  return null;
}

/** The names earlier versions gave the workspaces they made themselves, in
 * the languages they had: a workspace with one has no name of the user's. */
const GENERATED_NAMES = new Set(['Workspace', '工作区']);

/** The last component of a directory as a workspace is named after it: "~"
 * for the home directory or none, "/" for the root. */
export function folderName(cwd: string, home = ''): string {
  const strip = (p: string) => p.trim().replace(/\/+$/, '');
  const dir = strip(cwd);
  if (!cwd.trim() || dir === '~' || (home && dir === strip(home))) return '~';
  return dir ? dir.slice(dir.lastIndexOf('/') + 1) : '/';
}

/** A workspace's name as shown: the user's explicit name, else the basename of
 * its configured fixed directory (ws.cwd), else the folder of dir (the active
 * pane's directory when the workspace has no fixed directory). An emptied name
 * gives it its folder's again. */
export function workspaceTitle(ws: Pick<Workspace, 'name' | 'cwd'>, home?: string, dir?: string): string {
  const name = ws.name.trim();
  if (name && !GENERATED_NAMES.has(name)) return name;
  const fixed = ws.cwd.trim();
  return folderName(fixed || dir || '', home);
}

/** A workspace's pane when it has exactly one. */
export function soleLeaf(ws: Workspace): Leaf | null {
  const panes = ws.tabs.flatMap((tab) => panesOf(tab.root).map((key) => [tab, key] as const));
  return panes.length === 1 ? leafOf(panes[0][0].root, panes[0][1]) : null;
}

/** The focused pane of a workspace's selected tab. */
export function focusedLeaf(ws: Workspace): Leaf | null {
  const tab = ws.tabs[ws.selected];
  return tab ? leafOf(tab.root, tab.focused) : null;
}

/** The layout with the workspace of pane key given dir as its directory
 * when key is its first and only pane and it has no directory yet: a
 * workspace is named after the folder its first pane started in. A
 * workspace whose directory the user emptied keeps none: its new terminals
 * start in the focused one's. The machine's home directory (home), where
 * a terminal without a directory starts, is not adopted: the workspace
 * stays free of a fixed directory. */
export function adoptDirectory(layout: Layout, key: string, dir: string, home = ''): Layout {
  const at = locate(layout, key);
  const ws = at && layout.workspaces[at.workspace];
  if (!ws || ws.cwd || !dir || (home && normFolder(dir) === normFolder(home))) return layout;
  const sole = soleLeaf(ws);
  return sole && paneKey(sole) === key ? withWorkspace(layout, at.workspace, { ...ws, cwd: dir }) : layout;
}

/** A folder without trailing slashes, so one folder is one VS Code view. */
export function normFolder(folder: string): string {
  return folder.length > 1 ? folder.replace(/\/+$/, '') || '/' : folder;
}

/** Whether path is folder or below it. */
export function folderHolds(folder: string, path: string): boolean {
  const f = normFolder(folder);
  return !!f && (path === f || path.startsWith(f === '/' ? '/' : f + '/'));
}

/** A short random id for a new workspace or pane. */
export function newId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => alphabet[b % alphabet.length]).join('');
}

// Reading a document.

function parseNode(raw: Extra, onUnknown?: () => void): Node {
  if (typeof raw.terminal === 'string' && raw.terminal) return terminalFields({ ...raw, terminal: raw.terminal });
  if (id(raw.code)) {
    const code = raw.code as Extra;
    return { ...raw, code: { ...code, id: code.id as string, folder: text(code.folder) } };
  }
  if (isPreviewLeaf(raw)) return { ...raw, preview: { ...raw.preview } };
  if (isPluginLeaf(raw)) return { ...raw, view: { ...raw.view } };
  const { split, ratio, children, ...extra } = raw;
  if ((split === 'horizontal' || split === 'vertical') && Array.isArray(children) && children.length === 2 && children.every(isObject)) {
    const r = typeof ratio === 'number' && Number.isFinite(ratio) ? clampRatio(ratio) : 0.5;
    return { ...extra, split, ratio: r, children: [parseNode(children[0], onUnknown), parseNode(children[1], onUnknown)] };
  }
  onUnknown?.();
  return raw;
}

function parseTab(raw: unknown, onUnknown?: () => void): Tab | null {
  if (!isObject(raw) || !isObject(raw.root)) return null;
  const { name, root: rawRoot, focused, pinned, muted, ...extra } = raw;
  const root = parseNode(rawRoot, onUnknown);
  const panes = panesOf(root);
  return {
    ...extra,
    ...(typeof name === 'string' && name ? { name } : {}),
    ...(pinned === true ? { pinned: true as const } : {}),
    ...(muted === true ? { muted: true as const } : {}),
    root,
    focused: typeof focused === 'string' && panes.includes(focused) ? focused : (panes[0] ?? ''),
  };
}

/** A missing document can be initialized. A projection that skipped a
 * workspace or tab, or has opaque subtrees, cannot prove a pane is gone. */
export function readLayoutDocument(value: unknown): { kind: 'complete' | 'partial'; layout: Layout } {
  if (!isObject(value)) return { kind: value == null ? 'complete' : 'partial', layout: emptyLayout };
  const { version, workspaces: rawWorkspaces, tabs, selected, ...extra } = value;
  const v2 = Array.isArray(rawWorkspaces);
  const legacy = Array.isArray(tabs) && rawWorkspaces === undefined;
  let complete = v2 ? version === undefined || version === 2 : legacy && (version === undefined || version === 1);
  const partial = () => {
    complete = false;
  };
  const source = v2 ? rawWorkspaces : Array.isArray(tabs) ? [{ id: DEFAULT_WORKSPACE_ID, tabs, selected }] : [];
  if (v2 && tabs !== undefined) extra.tabs = tabs;
  const seen = new Set<string>();
  const workspaces: Workspace[] = [];
  for (const raw of source) {
    if (!isObject(raw) || typeof raw.id !== 'string' || !raw.id || seen.has(raw.id)) {
      partial();
      continue;
    }
    seen.add(raw.id);
    const { id, name, cwd, tabs: rawTabs, selected, muted, ...fields } = raw;
    const tabs: Tab[] = [];
    if (!Array.isArray(rawTabs)) partial();
    else
      for (const item of rawTabs) {
        const tab = parseTab(item, partial);
        if (tab) tabs.push(tab);
        else partial();
      }
    workspaces.push({
      ...fields,
      id,
      name: text(name),
      cwd: text(cwd),
      tabs,
      selected: readIndex(selected, tabs.length),
      ...(muted === true ? { muted: true } : {}),
    });
  }
  return {
    kind: complete ? 'complete' : 'partial',
    layout: { ...extra, version: 2, workspaces, selected: readIndex(selected, workspaces.length) },
  };
}

/** Read what is recognizable, including a version 1 document as one workspace. */
export function parseLayout(value: unknown): Layout {
  return readLayoutDocument(value).layout;
}

// Changing a layout.

/** The selection after moving the item at from to to: it stays on its item. */
function afterMove(selected: number, from: number, to: number): number {
  if (selected === from) return to;
  if (from < selected && selected <= to) return selected - 1;
  if (to <= selected && selected < from) return selected + 1;
  return selected;
}

function moved<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

/** The selection after removing the item at index of count: its next item, else the one before. */
const afterRemoval = (selected: number, index: number, count: number) =>
  clampIndex(index < selected || (index === selected && index === count - 1) ? selected - 1 : selected, count - 1);

const workspaceIndex = (layout: Layout, wsId: string) => layout.workspaces.findIndex((w) => w.id === wsId);

/** The layout with the workspace at index replaced, and selected when select is set. */
function withWorkspace(layout: Layout, index: number, ws: Workspace, select = false): Layout {
  return { ...layout, workspaces: layout.workspaces.map((w, i) => (i === index ? ws : w)), ...(select ? { selected: index } : {}) };
}

/** A workspace with its pinned tabs first, each group in its order, the
 * selected tab kept; the same workspace when they are. */
function pinnedFirst(ws: Workspace): Workspace {
  const pinned = ws.tabs.filter((t) => t.pinned);
  if (ws.tabs.slice(0, pinned.length).every((t) => t.pinned)) return ws;
  const tabs = [...pinned, ...ws.tabs.filter((t) => !t.pinned)];
  return { ...ws, tabs, selected: Math.max(0, tabs.indexOf(ws.tabs[ws.selected])) };
}

function updateWorkspace(layout: Layout, wsId: string, change: (ws: Workspace) => Workspace): Layout {
  const index = workspaceIndex(layout, wsId);
  if (index < 0) return layout;
  const ws = change(layout.workspaces[index]);
  return ws === layout.workspaces[index] ? layout : withWorkspace(layout, index, ws);
}

/** Adds an empty workspace at the end and selects it; nothing for an id in use. */
export function createWorkspace(layout: Layout, wsId: string, name: string, cwd = ''): Layout {
  if (!wsId || workspaceIndex(layout, wsId) >= 0) return layout;
  return {
    ...layout,
    workspaces: [...layout.workspaces, { id: wsId, name, cwd, tabs: [], selected: 0 }],
    selected: layout.workspaces.length,
  };
}

export function renameWorkspace(layout: Layout, wsId: string, name: string): Layout {
  return updateWorkspace(layout, wsId, (ws) => (ws.name === name ? ws : { ...ws, name }));
}

/** Sets a workspace's name and directory; an empty directory has its new
 * terminals start in the focused one's. */
export function editWorkspace(layout: Layout, wsId: string, name: string, cwd: string): Layout {
  return updateWorkspace(layout, wsId, (ws) => (ws.name === name && ws.cwd === cwd ? ws : { ...ws, name, cwd }));
}

/** Removes a workspace with its tabs; its terminals keep running until the caller ends them. */
export function closeWorkspace(layout: Layout, wsId: string): Layout {
  const index = workspaceIndex(layout, wsId);
  if (index < 0) return layout;
  const workspaces = layout.workspaces.filter((_, i) => i !== index);
  return { ...layout, workspaces, selected: afterRemoval(layout.selected, index, layout.workspaces.length) };
}

/** Puts a closed workspace back at its place (index, within the list),
 * empty, as it was but for its tabs, which come back after it (reopen),
 * and selects it; a workspace of that id there already stays as it is.
 * The blank workspace a layout gets when its last one closed (no tab,
 * name or directory, and not among known, the workspaces there when it
 * closed) goes. */
export function restoreWorkspace(layout: Layout, ws: Workspace, index: number, known: readonly string[] = []): Layout {
  if (workspaceIndex(layout, ws.id) >= 0) return layout;
  const kept = layout.workspaces.filter((w) => w.tabs.length || w.name || w.cwd || known.includes(w.id));
  const place = clampIndex(index, kept.length + 1);
  const workspaces = [...kept.slice(0, place), { ...ws, tabs: [], selected: 0 }, ...kept.slice(place)];
  return { ...layout, workspaces, selected: place };
}

export function moveWorkspace(layout: Layout, wsId: string, to: number): Layout {
  const from = workspaceIndex(layout, wsId);
  const target = clampIndex(to, layout.workspaces.length);
  if (from < 0 || from === target) return layout;
  return { ...layout, workspaces: moved(layout.workspaces, from, target), selected: afterMove(layout.selected, from, target) };
}

export function selectWorkspace(layout: Layout, wsId: string): Layout {
  const index = workspaceIndex(layout, wsId);
  return index < 0 || index === layout.selected ? layout : { ...layout, selected: index };
}

/** Names a tab; an empty name gives it its terminal's name again. */
export function renameTab(layout: Layout, workspace: string, tab: number, name: string): Layout {
  return updateWorkspace(layout, workspace, (ws) => {
    const current = ws.tabs[tab];
    if (!current || (current.name ?? '') === name) return ws;
    const { name: _, ...rest } = current;
    return { ...ws, tabs: ws.tabs.map((t, i) => (i === tab ? (name ? { ...rest, name } : rest) : t)) };
  });
}

/** The layout after, which closed tabs of before: a workspace whose shown
 * tab went shows the tab holding the pane focused most recently that it
 * still has (recent: pane keys, the latest first), as a browser goes back
 * to the tab it showed before; with none of them, the tab that closing
 * left shown (its next, else the one before). A workspace that lost no tab
 * keeps its selection, also when the shown tab's panes changed their keys. */
export function showRecentTab(before: Layout, after: Layout, recent: readonly string[]): Layout {
  if (!recent.length) return after;
  let changed = false;
  const workspaces = after.workspaces.map((ws) => {
    const was = before.workspaces.find((w) => w.id === ws.id);
    const shown = was?.tabs[was.selected];
    if (!was || !shown || ws.tabs.length >= was.tabs.length) return ws;
    const gone = new Set(tabPanes(shown));
    if (ws.tabs.some((t) => tabPanes(t).some((p) => gone.has(p)))) return ws;
    for (const key of recent) {
      const i = ws.tabs.findIndex((t) => tabPanes(t).includes(key));
      if (i < 0) continue;
      if (i === ws.selected) return ws;
      changed = true;
      return { ...ws, selected: i };
    }
    return ws;
  });
  return changed ? { ...after, workspaces } : after;
}

/** Removes a tab; its terminals keep running until the caller ends them. */
export function closeTab(layout: Layout, workspace: string, tab: number): Layout {
  return updateWorkspace(layout, workspace, (ws) =>
    ws.tabs[tab] ? { ...ws, tabs: ws.tabs.filter((_, i) => i !== tab), selected: afterRemoval(ws.selected, tab, ws.tabs.length) } : ws,
  );
}

/** Pins a tab (to the end of the pinned ones) or unpins it (to the start
 * of the others). A preview editor of a tab pinned is kept, as a pinned
 * tab is not one to replace. */
export function pinTab(layout: Layout, workspace: string, tab: number, pinned: boolean): Layout {
  return updateWorkspace(layout, workspace, (ws) => {
    const current = ws.tabs[tab];
    if (!current || !!current.pinned === pinned) return ws;
    const { pinned: _, ...rest } = current;
    const next: Tab = pinned ? { ...rest, root: keptPreviews(rest.root), pinned: true } : rest;
    const tabs = ws.tabs.map((t, i) => (i === tab ? next : t));
    const target = tabs.filter((t, i) => t.pinned && i !== tab).length;
    return { ...ws, tabs: moved(tabs, tab, target), selected: afterMove(ws.selected, tab, target) };
  });
}

/** Mutes a tab or lets it sound again. */
export function muteTab(layout: Layout, workspace: string, tab: number, muted: boolean): Layout {
  return updateWorkspace(layout, workspace, (ws) => {
    const current = ws.tabs[tab];
    if (!current || !!current.muted === muted) return ws;
    const { muted: _, ...rest } = current;
    const next: Tab = muted ? { ...rest, muted: true } : rest;
    return { ...ws, tabs: ws.tabs.map((t, i) => (i === tab ? next : t)) };
  });
}

/** Mutes a workspace or lets it sound again. */
export function muteWorkspace(layout: Layout, workspace: string, muted: boolean): Layout {
  return updateWorkspace(layout, workspace, (ws) => {
    if (!!ws.muted === muted) return ws;
    const { muted: _, ...rest } = ws;
    return muted ? { ...rest, muted: true } : rest;
  });
}

/** Whether the pane key is in a muted tab or workspace. */
export function paneMuted(layout: Layout, key: string): boolean {
  const at = locate(layout, key);
  const ws = at ? layout.workspaces[at.workspace] : undefined;
  return !!ws && (!!ws.muted || !!ws.tabs[at!.tab]?.muted);
}

/** A tree whose plugin views shown as previews (`preview: true`) are kept. */
function keptPreviews(node: Node): Node {
  if (isPluginLeaf(node)) return node.view.preview === true ? { ...node, view: { ...node.view, preview: false } } : node;
  if (!isSplit(node)) return node;
  const [a, b] = node.children;
  const ka = keptPreviews(a);
  const kb = keptPreviews(b);
  return ka === a && kb === b ? node : { ...node, children: [ka, kb] };
}

/** Moves a tab; the pinned tabs stay first (a tab moved among the others'
 * places stops at their edge). */
export function moveTab(layout: Layout, workspace: string, from: number, to: number): Layout {
  return updateWorkspace(layout, workspace, (ws) => {
    const target = clampIndex(to, ws.tabs.length);
    if (!ws.tabs[from] || from === target) return ws;
    const next = pinnedFirst({ ...ws, tabs: moved(ws.tabs, from, target), selected: afterMove(ws.selected, from, target) });
    return next.tabs.every((t, i) => t === ws.tabs[i]) ? ws : next;
  });
}

/** A list with the items at picked (indexes, in any order; unknown ones
 * left out) moved, in the list's order, as one block to a slot of the
 * list as it is (0 before the first item, n after the last). */
export function movedBlock<T>(list: readonly T[], picked: readonly number[], slot: number): T[] {
  const set = new Set(picked.filter((i) => i >= 0 && i < list.length));
  const block = list.filter((_, i) => set.has(i));
  const rest = list.filter((_, i) => !set.has(i));
  const at = clampIndex(slot, list.length + 1) - [...set].filter((i) => i < slot).length;
  return [...rest.slice(0, at), ...block, ...rest.slice(at)];
}

/** Moves several tabs of a workspace, in their order, as one block to a
 * slot of its tabs; the selected tab stays selected. */
export function moveTabs(layout: Layout, workspace: string, tabs: readonly number[], slot: number): Layout {
  return updateWorkspace(layout, workspace, (ws) => {
    const next = pinnedFirst({ ...ws, tabs: movedBlock(ws.tabs, tabs, slot) });
    if (next.tabs.every((t, i) => t === ws.tabs[i])) return ws;
    return { ...next, selected: Math.max(0, next.tabs.indexOf(ws.tabs[ws.selected])) };
  });
}

/** Moves several workspaces, in their order, as one block to a slot of
 * the workspaces; the selected one stays selected. */
export function moveWorkspaces(layout: Layout, ids: readonly string[], slot: number): Layout {
  const picked = ids.map((x) => workspaceIndex(layout, x));
  const next = movedBlock(layout.workspaces, picked, slot);
  if (next.every((w, i) => w === layout.workspaces[i])) return layout;
  return { ...layout, workspaces: next, selected: Math.max(0, next.indexOf(layout.workspaces[layout.selected])) };
}

/** Moves tabs of a workspace, in their order, to the end of another one,
 * which is selected with the last of them; the tab selected in the first
 * stays selected when it stays, else its neighbor is. A workspace the
 * tabs leave empty stays. Nothing for the same or an unknown workspace. */
export function moveTabsToWorkspace(layout: Layout, workspace: string, tabs: readonly number[], target: string): Layout {
  const from = workspaceIndex(layout, workspace);
  const to = workspaceIndex(layout, target);
  const src = layout.workspaces[from];
  if (from < 0 || to < 0 || from === to) return layout;
  const set = new Set(tabs.filter((i) => i >= 0 && i < src.tabs.length));
  if (!set.size) return layout;
  const moving = src.tabs.filter((_, i) => set.has(i));
  const rest = src.tabs.filter((_, i) => !set.has(i));
  const kept = rest.indexOf(src.tabs[src.selected]);
  const before = [...set].filter((i) => i < src.selected).length;
  const selected = kept >= 0 ? kept : clampIndex(src.selected - before, rest.length);
  const dst = layout.workspaces[to];
  const added = pinnedFirst({ ...dst, tabs: [...dst.tabs, ...moving], selected: dst.tabs.length + moving.length - 1 });
  const workspaces = layout.workspaces.map((w, i) => (i === from ? { ...w, tabs: rest, selected } : i === to ? added : w));
  return { ...layout, workspaces, selected: to };
}

/** Selects a tab and its workspace. */
export function selectTab(layout: Layout, workspace: string, tab: number): Layout {
  const index = workspaceIndex(layout, workspace);
  const ws = layout.workspaces[index];
  if (!ws?.tabs[tab] || (layout.selected === index && ws.selected === tab)) return layout;
  return withWorkspace(layout, index, ws.selected === tab ? ws : { ...ws, selected: tab }, true);
}

/** Selects a pane's workspace and tab and gives it the focus. */
export function focusPane(layout: Layout, key: string): Layout {
  const at = locate(layout, key);
  if (!at) return layout;
  const ws = layout.workspaces[at.workspace];
  const tab = ws.tabs[at.tab];
  if (layout.selected === at.workspace && ws.selected === at.tab && tab.focused === key) return layout;
  const tabs = ws.tabs.map((t, i) => (i === at.tab ? { ...t, focused: key } : t));
  return withWorkspace(layout, at.workspace, { ...ws, tabs, selected: at.tab }, true);
}

/** Opens a pane in a new tab of a workspace (the selected one by default) and
 * selects it; a pane already open is focused where it is. With select
 * false the tab opens behind the selected one, and nothing else changes. */
export function openPane(layout: Layout, leaf: Leaf, workspace?: string, select = true): Layout {
  const key = paneKey(leaf);
  if (!key) return layout;
  if (locate(layout, key)) return select ? focusPane(layout, key) : layout;
  const index = workspace === undefined ? layout.selected : workspaceIndex(layout, workspace);
  const ws = layout.workspaces[index];
  if (!ws) return layout;
  const tabs = [...ws.tabs, { root: { ...leaf }, focused: key }];
  return withWorkspace(layout, index, { ...ws, tabs, selected: select ? tabs.length - 1 : ws.selected }, select);
}

/** Whether layout has a workspace of id. */
export const hasWorkspace = (layout: Layout, id: string) => workspaceIndex(layout, id) >= 0;

/** Opens a terminal in a new tab of a workspace (the selected one by default) and selects it; an open one is focused where it is. */
export function openTerminal(layout: Layout, address: string, workspace?: string): Layout {
  return address ? openPane(layout, { terminal: address }, workspace) : layout;
}

function splitting(node: Node, target: string, axis: Axis, added: Node, before: boolean): Node {
  if (isLeaf(node)) {
    if (paneKey(node) !== target) return node;
    return { split: axis, ratio: 0.5, children: before ? [added, node] : [node, added] };
  }
  if (!isSplit(node)) return node;
  const [a, b] = node.children;
  return { ...node, children: [splitting(a, target, axis, added, before), splitting(b, target, axis, added, before)] };
}

function removing(node: Node, key: string): Node | null {
  if (isLeaf(node)) return paneKey(node) === key ? null : node;
  if (!isSplit(node)) return node;
  const [a, b] = node.children;
  const first = removing(a, key);
  const second = removing(b, key);
  if (!first) return second;
  if (!second) return first;
  return first === a && second === b ? node : { ...node, children: [first, second] };
}

/** The other child of the split holding the leaf of key. */
function siblingOf(node: Node, key: string): Node | null {
  if (!isSplit(node)) return null;
  const [a, b] = node.children;
  if (isLeaf(a) && paneKey(a) === key) return b;
  if (isLeaf(b) && paneKey(b) === key) return a;
  return siblingOf(a, key) ?? siblingOf(b, key);
}

/** The leaf of a pane in a tree. */
export function leafOf(node: Node, key: string): Leaf | null {
  if (isLeaf(node)) return paneKey(node) === key ? node : null;
  return isSplit(node) ? (leafOf(node.children[0], key) ?? leafOf(node.children[1], key)) : null;
}

/** The leaf of a pane anywhere in the layout. */
export function findLeaf(layout: Layout, key: string): Leaf | null {
  const at = locate(layout, key);
  return at && leafOf(layout.workspaces[at.workspace].tabs[at.tab].root, key);
}

/** Splits a pane with a new one, placed after it (or before) and focused; its
 * tab and workspace are selected. Nothing when the new pane is open already. */
export function splitPane(layout: Layout, target: string, axis: Axis, leaf: Leaf, before = false): Layout {
  const key = paneKey(leaf);
  const at = locate(layout, target);
  if (!key || !at || locate(layout, key)) return layout;
  const ws = layout.workspaces[at.workspace];
  const tabs = ws.tabs.map((t, i) =>
    i === at.tab ? { ...t, root: splitting(t.root, target, axis, { ...leaf }, before), focused: key } : t,
  );
  return withWorkspace(layout, at.workspace, { ...ws, tabs, selected: at.tab }, true);
}

/** Splits the focused pane of the selected tab, the new terminal second and focused. */
export function splitFocused(layout: Layout, axis: Axis, address: string): Layout {
  const tab = selectedTab(layout);
  if (!tab || !address || !tabPanes(tab).includes(tab.focused)) return layout;
  return splitPane(layout, tab.focused, axis, { terminal: address });
}

/** Whether a pane is the only one of a pinned tab: closing it would close
 * the tab, which pane.close does not do. */
export function onlyPaneOfPinnedTab(layout: Layout, key: string): boolean {
  const at = locate(layout, key);
  const tab = at && layout.workspaces[at.workspace].tabs[at.tab];
  return !!tab?.pinned && tabPanes(tab).length === 1;
}

/**
 * Removes a pane from every tab: its sibling takes its parent's place and the
 * focus, and a tab without panes goes. Workspaces stay.
 */
export function closePane(layout: Layout, key: string): Layout {
  let changed = false;
  const workspaces = layout.workspaces.map((ws) => {
    if (!ws.tabs.some((t) => tabPanes(t).includes(key))) return ws;
    changed = true;
    const tabs: Tab[] = [];
    let selected = ws.selected;
    for (const [index, tab] of ws.tabs.entries()) {
      const root = removing(tab.root, key);
      if (root === tab.root) {
        tabs.push(tab);
      } else if (root) {
        const panes = panesOf(root);
        const sibling = panesOf(siblingOf(tab.root, key) ?? root)[0];
        tabs.push({ ...tab, root, focused: panes.includes(tab.focused) ? tab.focused : (sibling ?? panes[0] ?? '') });
      } else if (index < ws.selected || (index === ws.selected && index === ws.tabs.length - 1)) {
        selected--;
      }
    }
    return { ...ws, tabs, selected: clampIndex(selected, tabs.length) };
  });
  return changed ? { ...layout, workspaces } : layout;
}

/** Drops terminals that no longer exist; other panes stay. */
export function pruneLayout(layout: Layout, live: ReadonlySet<string>): Layout {
  return layoutTerminals(layout)
    .filter((a) => !live.has(a))
    .reduce(closePane, layout);
}

/** The layout with its terminals' leaves changed by change (which returns
 * the same leaf for none); a tab's focus follows a leaf whose address
 * changed. The same layout when no leaf changed. */
export function mapTerminals(layout: Layout, change: (leaf: TerminalLeaf) => TerminalLeaf): Layout {
  const moved = new Map<string, string>();
  const at = (node: Node): Node => {
    if (isTerminalLeaf(node)) {
      const next = change(node);
      if (next !== node && next.terminal !== node.terminal) moved.set(node.terminal, next.terminal);
      return next;
    }
    if (!isSplit(node)) return node;
    const [a, b] = node.children;
    const na = at(a);
    const nb = at(b);
    return na === a && nb === b ? node : { ...node, children: [na, nb] };
  };
  let changed = false;
  const workspaces = layout.workspaces.map((ws) => {
    let any = false;
    const tabs = ws.tabs.map((tab) => {
      moved.clear();
      const root = at(tab.root);
      if (root === tab.root) return tab;
      any = true;
      return { ...tab, root, focused: moved.get(tab.focused) ?? tab.focused };
    });
    if (!any) return ws;
    changed = true;
    return { ...ws, tabs };
  });
  return changed ? { ...layout, workspaces } : layout;
}

/** Sets the ratio of the split at path (false: first child, true: second) in the selected tab. */
export function setRatio(layout: Layout, path: readonly boolean[], ratio: number): Layout {
  const ws = selectedWorkspace(layout);
  const tab = ws?.tabs[ws.selected];
  if (!ws || !tab || !Number.isFinite(ratio)) return layout;
  const at = (node: Node, rest: readonly boolean[]): Node => {
    if (!isSplit(node)) return node;
    if (!rest.length) return { ...node, ratio: clampRatio(ratio) };
    const [step, ...tail] = rest;
    const [a, b] = node.children;
    return { ...node, children: step ? [a, at(b, tail)] : [at(a, tail), b] };
  };
  const next = { ...tab, root: at(tab.root, path) };
  return withWorkspace(layout, layout.selected, { ...ws, tabs: ws.tabs.map((t, i) => (i === ws.selected ? next : t)) });
}

/** Swaps two panes, also across tabs and workspaces; each tab keeps the focus it had. */
export function swapPanes(layout: Layout, a: string, b: string): Layout {
  const leafA = findLeaf(layout, a);
  const leafB = findLeaf(layout, b);
  if (a === b || !leafA || !leafB) return layout;
  const swap = (node: Node): Node => {
    if (isLeaf(node)) return paneKey(node) === a ? leafB : paneKey(node) === b ? leafA : node;
    return isSplit(node) ? { ...node, children: [swap(node.children[0]), swap(node.children[1])] } : node;
  };
  const workspaces = layout.workspaces.map((ws) => ({
    ...ws,
    tabs: ws.tabs.map((tab) => {
      const root = swap(tab.root);
      const panes = panesOf(root);
      const focused = panes.includes(tab.focused) ? tab.focused : tab.focused === a ? b : tab.focused === b ? a : tab.focused;
      return { ...tab, root, focused };
    }),
  }));
  return { ...layout, workspaces };
}

/** Moves a pane beside another one (after it, or before), selects it and gives it the focus. */
export function movePane(layout: Layout, key: string, target: string, axis: Axis, before = false): Layout {
  const leaf = findLeaf(layout, key);
  if (!leaf || key === target || !locate(layout, target)) return layout;
  return splitPane(closePane(layout, key), target, axis, leaf, before);
}

/** Moves a whole tab beside a pane of another tab of its workspace, as a
 * split of that pane (after it, or before): the tab goes, its panes keep
 * their own splits, the target's tab is selected and the moved tab's
 * focused pane has the focus. Nothing when the pane is in the moved tab. */
export function mergeTab(layout: Layout, workspace: string, tab: number, target: string, axis: Axis, before = false): Layout {
  const index = workspaceIndex(layout, workspace);
  const ws = layout.workspaces[index];
  const from = ws?.tabs[tab];
  const at = locate(layout, target);
  if (!from || !at || at.workspace !== index || at.tab === tab) return layout;
  const tabs = ws.tabs.map((t, i) =>
    i === at.tab ? { ...t, root: splitting(t.root, target, axis, from.root, before), focused: from.focused } : t,
  );
  const remaining = tabs.filter((_, i) => i !== tab);
  return withWorkspace(layout, index, { ...ws, tabs: remaining, selected: at.tab > tab ? at.tab - 1 : at.tab }, true);
}

/** The layout after dropping a tab on a zone of a pane of another tab: an
 * edge places the tab's panes on that side; the middle, beside it. */
export function dropTabOnPane(layout: Layout, workspace: string, tab: number, target: string, zone: DropZone): Layout {
  const axis: Axis = zone === 'top' || zone === 'bottom' ? 'vertical' : 'horizontal';
  return mergeTab(layout, workspace, tab, target, axis, zone === 'left' || zone === 'top');
}

/** Moves a pane into a new tab at the end of a workspace and selects it. */
export function moveToNewTab(layout: Layout, key: string, workspace: string): Layout {
  const leaf = findLeaf(layout, key);
  if (!leaf || workspaceIndex(layout, workspace) < 0) return layout;
  return openPane(closePane(layout, key), leaf, workspace);
}

/** Shows another path in a preview pane. */
export function setPreviewPath(layout: Layout, key: string, path: string): Layout {
  const leaf = findLeaf(layout, key);
  if (!leaf || !isPreviewLeaf(leaf) || !path || leaf.preview.path === path) return layout;
  const next: PreviewLeaf = { ...leaf, preview: { ...leaf.preview, path } };
  const swap = (node: Node): Node => {
    if (isLeaf(node)) return paneKey(node) === key ? next : node;
    return isSplit(node) ? { ...node, children: [swap(node.children[0]), swap(node.children[1])] } : node;
  };
  const at = locate(layout, key)!;
  const ws = layout.workspaces[at.workspace];
  return withWorkspace(layout, at.workspace, { ...ws, tabs: ws.tabs.map((t, i) => (i === at.tab ? { ...t, root: swap(t.root) } : t)) });
}

/** Changes the fields of a plugin's pane (its id, plugin and kind stay). */
export function setViewFields(layout: Layout, key: string, fields: Extra): Layout {
  const leaf = findLeaf(layout, key);
  if (!leaf || !isPluginLeaf(leaf)) return layout;
  return replaceView(layout, key, leaf, { ...leaf.view, ...fields, id: leaf.view.id, plugin: leaf.view.plugin, kind: leaf.view.kind });
}

/** A move may take an editable document outside the view's domain,
 * for instance out of the repository of a working-tree diff. */
export function retargetView(layout: Layout, key: string, fields: Extra) {
  const leaf = findLeaf(layout, key);
  if (!leaf || !isPluginLeaf(leaf)) return layout;
  if (typeof fields.plugin === 'string' && typeof fields.kind === 'string')
    return replaceView(layout, key, leaf, { ...fields, plugin: fields.plugin, kind: fields.kind, id: leaf.view.id });
  return setViewFields(layout, key, fields);
}

/** Makes a plugin's pane another view in its place (a text editor opening a
 * SQLite file becomes a database viewer): its id stays, so does its place,
 * focus and history; its other fields are view's. */
export function setViewKind(
  layout: Layout,
  key: string,
  source: { plugin: string; kind: string; path?: string },
  view: Extra & { plugin: string; kind: string },
): Layout {
  const leaf = findLeaf(layout, key);
  // A preview pane can keep its key across unrelated opens. Recheck the
  // source inside the mutation, including when it replays after a conflict.
  if (
    !leaf ||
    !isPluginLeaf(leaf) ||
    leaf.view.plugin !== source.plugin ||
    leaf.view.kind !== source.kind ||
    leaf.view.path !== source.path
  )
    return layout;
  return replaceView(layout, key, leaf, { ...view, id: leaf.view.id });
}

function replaceView(layout: Layout, key: string, leaf: PluginLeaf, view: PluginView): Layout {
  if (jsonEqual(view, leaf.view)) return layout;
  const next: PluginLeaf = { ...leaf, view };
  const swap = (node: Node): Node => {
    if (isLeaf(node)) return paneKey(node) === key ? next : node;
    return isSplit(node) ? { ...node, children: [swap(node.children[0]), swap(node.children[1])] } : node;
  };
  const at = locate(layout, key)!;
  const ws = layout.workspaces[at.workspace];
  return withWorkspace(layout, at.workspace, { ...ws, tabs: ws.tabs.map((t, i) => (i === at.tab ? { ...t, root: swap(t.root) } : t)) });
}

/** Changes what a terminal's leaf says of its agent: the fields session and
 * before (TERMINAL_FIELDS). A patch's other keys are ignored: the address
 * stays, agent, pid and resume are restore.ts's, and a dropped field
 * (DROPPED_TERMINAL_FIELDS) is never written. A field
 * whose value is undefined or null is removed, and so is one whose value
 * is not one a document may hold (terminalFields). Each leaf of the
 * address (a malformed document may have two) is changed from its own
 * fields. The same layout when nothing changes or the terminal is not in
 * it. */
export function setTerminalFields(layout: Layout, terminal: string, patch: Extra): Layout {
  const fields = TERMINAL_FIELDS.filter((f) => Object.hasOwn(patch, f));
  if (!fields.length) return layout;
  return mapTerminals(layout, (leaf) => {
    if (leaf.terminal !== terminal) return leaf;
    let next: TerminalLeaf = leaf;
    for (const f of fields) {
      const v = patch[f];
      const set = v !== undefined && v !== null && validTerminalField(f, v);
      if (set ? Object.hasOwn(next, f) && next[f] === v : !Object.hasOwn(next, f)) continue;
      // A copy with the field defined on it (never a write through a prototype).
      next = { ...next };
      if (set) Object.defineProperty(next, f, { value: v, enumerable: true, writable: true, configurable: true });
      else delete next[f];
    }
    return next;
  });
}

/** A workspace's panes of a plugin's kind, in the order of its tabs and their trees. */
export function pluginViews(ws: Workspace, plugin: string, kind?: string): { key: string; view: PluginView; tab: number }[] {
  return ws.tabs.flatMap((t, tab) =>
    leavesOf(t.root).flatMap((l) =>
      isPluginLeaf(l) && l.view.plugin === plugin && (!kind || l.view.kind === kind) ? [{ key: paneKey(l)!, view: l.view, tab }] : [],
    ),
  );
}

/** A workspace's VS Code views, in the order of its tabs and their trees. */
export function codeViews(ws: Workspace): { key: string; view: CodeView; tab: number }[] {
  return ws.tabs.flatMap((t, tab) =>
    leavesOf(t.root).flatMap((l) => (isCodeLeaf(l) ? [{ key: codeKey(l.code.id), view: l.code, tab }] : [])),
  );
}

/** A workspace's previews, in the order of its tabs and their trees. */
export function previewViews(ws: Workspace): { key: string; view: PreviewView; tab: number }[] {
  return ws.tabs.flatMap((t, tab) =>
    leavesOf(t.root).flatMap((l) => (isPreviewLeaf(l) ? [{ key: previewKey(l.preview.id), view: l.preview, tab }] : [])),
  );
}

/** A part of a tab, as shares of its width and height. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Each pane's share of its tab, from the split tree. */
export function paneRects(node: Node, r: Rect = { x: 0, y: 0, w: 1, h: 1 }, out = new Map<string, Rect>()): Map<string, Rect> {
  if (isLeaf(node)) {
    out.set(paneKey(node)!, r);
    return out;
  }
  if (!isSplit(node)) return out;
  const [a, b] = node.children;
  if (node.split === 'horizontal') {
    const w1 = r.w * node.ratio;
    paneRects(a, { x: r.x, y: r.y, w: w1, h: r.h }, out);
    paneRects(b, { x: r.x + w1, y: r.y, w: r.w - w1, h: r.h }, out);
  } else {
    const h1 = r.h * node.ratio;
    paneRects(a, { x: r.x, y: r.y, w: r.w, h: h1 }, out);
    paneRects(b, { x: r.x, y: r.y + h1, w: r.w, h: r.h - h1 }, out);
  }
  return out;
}

export type Direction = 'left' | 'right' | 'up' | 'down';

/** The pane of the selected tab beside the focused one in a direction: of
 * the panes wholly on that side, the one whose centre is nearest, a step
 * across counting twice a step along. The first pane when none is focused;
 * undefined when nothing is there. */
export function neighbor(layout: Layout, dir: Direction): string | undefined {
  const tab = selectedTab(layout);
  if (!tab) return undefined;
  const rects = paneRects(tab.root);
  const from = rects.get(tab.focused);
  if (!from) return rects.keys().next().value;
  const cx = from.x + from.w / 2;
  const cy = from.y + from.h / 2;
  const eps = 1e-6;
  let best: string | undefined;
  let bestScore = Infinity;
  for (const [key, r] of rects) {
    if (key === tab.focused) continue;
    const ok =
      dir === 'left'
        ? r.x + r.w <= from.x + eps
        : dir === 'right'
          ? r.x >= from.x + from.w - eps
          : dir === 'up'
            ? r.y + r.h <= from.y + eps
            : r.y >= from.y + from.h - eps;
    if (!ok) continue;
    const dx = Math.abs(r.x + r.w / 2 - cx);
    const dy = Math.abs(r.y + r.h / 2 - cy);
    const score = dir === 'left' || dir === 'right' ? dx + 2 * dy : dy + 2 * dx;
    if (score < bestScore) {
      bestScore = score;
      best = key;
    }
  }
  return best;
}

/** Focuses the pane beside the focused one (neighbor). */
export function focusDirection(layout: Layout, dir: Direction): Layout {
  const next = neighbor(layout, dir);
  return next ? focusPane(layout, next) : layout;
}

/** Where on a pane another one is dropped: its middle swaps them, an edge
 * places the dropped pane on that side. */
export type DropZone = 'center' | 'left' | 'right' | 'top' | 'bottom';

/** The zone of a point given as shares (0 to 1) of the pane's width and
 * height: the middle (0.3 to 0.7 both ways), else the nearest edge. */
export function dropZone(fx: number, fy: number): DropZone {
  if (fx > 0.3 && fx < 0.7 && fy > 0.3 && fy < 0.7) return 'center';
  return nearestEdge(fx, fy);
}

export function nearestEdge(fx: number, fy: number): Exclude<DropZone, 'center'> {
  const d: Record<Exclude<DropZone, 'center'>, number> = { left: fx, right: 1 - fx, top: fy, bottom: 1 - fy };
  return (Object.keys(d) as (keyof typeof d)[]).reduce((a, b) => (d[b] < d[a] ? b : a));
}

/** The layout after dropping a pane on a zone of another one. */
export function dropOnPane(layout: Layout, key: string, target: string, zone: DropZone): Layout {
  if (zone === 'center') return swapPanes(layout, key, target);
  const axis: Axis = zone === 'left' || zone === 'right' ? 'horizontal' : 'vertical';
  return movePane(layout, key, target, axis, zone === 'left' || zone === 'top');
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((v, i) => jsonEqual(v, (b as unknown[])[i]));
  const x = a as Extra;
  const y = b as Extra;
  const keys = Object.keys(x);
  return keys.length === Object.keys(y).length && keys.every((k) => Object.hasOwn(y, k) && jsonEqual(x[k], y[k]));
}

/** Whether two layouts are the same document. */
export function sameLayout(a: Layout, b: Layout): boolean {
  return jsonEqual(a, b);
}

// ---- reopening closed panes ----

/** A tab as it was when panes of it were closed (all of them when the tab
 * closed), for reopening them. */
export interface Closed {
  /** The workspace of the tab, and the tab's place in it. */
  ws: string;
  index: number;
  tab: Tab;
  /** The panes closed, in the tree's order. */
  closed: string[];
}

// Session history outlives the grace period for undoing a terminal close.
// Only non-terminal views may return from it, even in a mixed split.
export function savedClosedViews(value: unknown): Closed | undefined {
  if (!isObject(value)) return;
  const { ws, index, closed } = value;
  if (typeof ws !== 'string' || !ws || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || !Array.isArray(closed))
    return;
  const tab = parseTab(value.tab);
  if (!tab) return;
  const requested = new Set(closed);
  const views = leavesOf(tab.root)
    .filter((leaf) => !isTerminalLeaf(leaf))
    .map(paneKey)
    .filter((key): key is string => !!key && requested.has(key));
  if (views.length) return { ws, index, tab, closed: views };
}

/** A tree with leaves replaced (by key) and the others pruned: a split
 * left with one child is that child. */
function rebuild(node: Node, leafFor: (key: string) => Leaf | undefined): Node | null {
  if (isLeaf(node)) return leafFor(paneKey(node)!) ?? null;
  if (!isSplit(node)) return null;
  const [a, b] = node.children;
  const first = rebuild(a, leafFor);
  const second = rebuild(b, leafFor);
  if (!first) return second;
  if (!second) return first;
  return { ...node, children: [first, second] };
}

/** The split holding a pane directly in a tree, and whether the pane is
 * its first child. */
function parentOf(node: Node, key: string): { split: Split; first: boolean } | null {
  if (!isSplit(node)) return null;
  const [a, b] = node.children;
  if (isLeaf(a) && paneKey(a) === key) return { split: node, first: true };
  if (isLeaf(b) && paneKey(b) === key) return { split: node, first: false };
  return parentOf(a, key) ?? parentOf(b, key);
}

/**
 * Puts closed panes back, as far as they are restored (restored maps a
 * closed pane's key to its new leaf: a new terminal for a terminal, the same
 * view for VS Code and previews). In the tab that holds what is left of the
 * closed one, unchanged since but for the closing, the tab is as it was,
 * with its splits' shares; a tab that changed meanwhile gets each pane split
 * in beside its neighbor of then; a closed tab comes back at its place in
 * its workspace (the selected one when that is gone). The reopened pane, or
 * the tab's focused one, is focused.
 */
export function reopen(layout: Layout, c: Closed, restored: ReadonlyMap<string, Leaf>): Layout {
  const added = new Map([...restored].filter(([, leaf]) => paneKey(leaf)));
  const addedKeys = new Set([...added.values()].map((l) => paneKey(l)!));
  const before = panesOf(c.tab.root);
  const survivors = before.filter((k) => !c.closed.includes(k));
  const at = [...survivors, ...addedKeys].map((k) => locate(layout, k)).find((x) => x !== null) ?? null;
  const keyOf = (old: string) => (added.has(old) ? paneKey(added.get(old)!)! : old);
  const focusOld = added.has(c.tab.focused) ? c.tab.focused : [...added.keys()].pop();
  const focused = focusOld ? keyOf(focusOld) : undefined;

  if (at) {
    const ws = layout.workspaces[at.workspace];
    const tab = ws.tabs[at.tab];
    const now = tabPanes(tab);
    const known = new Set([...survivors, ...addedKeys]);
    let next: Tab;
    if (now.every((k) => known.has(k))) {
      // Unchanged but for the closing: the tab as it was.
      const kept = new Set(now);
      const root = rebuild(c.tab.root, (k) => (added.has(k) ? added.get(k) : kept.has(k) ? leafOf(tab.root, k)! : undefined));
      if (!root) return layout;
      next = { ...tab, root, focused: focused && panesOf(root).includes(focused) ? focused : tab.focused };
    } else {
      // Changed meanwhile: each pane missing beside its neighbor of then.
      let root = tab.root;
      for (const [old, leaf] of added) {
        const key = paneKey(leaf)!;
        if (panesOf(root).includes(key)) continue;
        const parent = parentOf(c.tab.root, old);
        const near = parent ? panesOf(parent.split.children[parent.first ? 1 : 0]).map(keyOf) : [];
        const target = near.find((k) => panesOf(root).includes(k)) ?? panesOf(root)[0];
        if (!target) continue;
        root = splitting(root, target, parent?.split.split ?? 'horizontal', { ...leaf }, parent?.first ?? false);
      }
      if (root === tab.root) return layout;
      next = { ...tab, root, focused: focused && panesOf(root).includes(focused) ? focused : tab.focused };
    }
    const tabs = ws.tabs.map((t, i) => (i === at.tab ? next : t));
    return withWorkspace(layout, at.workspace, { ...ws, tabs, selected: at.tab }, true);
  }

  // The tab is gone: it comes back with what is restored of it.
  const root = rebuild(c.tab.root, (k) => added.get(k));
  if (!root) return layout;
  let index = workspaceIndex(layout, c.ws);
  if (index < 0) index = layout.selected;
  const ws = layout.workspaces[index];
  if (!ws) return layout;
  const place = Math.min(Math.max(c.index, 0), ws.tabs.length);
  const tab: Tab = { ...c.tab, root, focused: focused ?? panesOf(root)[0] };
  const tabs = [...ws.tabs.slice(0, place), tab, ...ws.tabs.slice(place)];
  return withWorkspace(layout, index, pinnedFirst({ ...ws, tabs, selected: place }), true);
}
