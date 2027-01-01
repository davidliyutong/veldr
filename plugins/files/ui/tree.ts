import { mainWindow } from '@workspace/ui/window';
// @state explorer-trees | Machine and root | change of directory or reload | restore expansion and scroll only | evict oldest roots and expanded directories | Explorer navigation
// @state-input view-history | Share retention across roots and release the page's transient selection on reload
// The file explorer's tree (docs/features/28-file-explorer.md): the
// machine and root it shows, the directories it has listed and expanded,
// the selection, the filter and the name being edited, and
// the rows that come out of them. Directories are listed when expanded
// (/api/m/{id}/list) and listed again when their modification time
// changes; the panel polls the shown ones while it is shown (poll). Only
// the listings of the root and the expanded directories below it are
// kept.
//
// Each explorer (a panel instance: the sidebar's, each pane's, state/
// panelScope.ts) has a tree of its own (treeOf), so two explorers show two
// machines or folders at once. The functions here act on the tree in
// hand: the sidebar's (useTree) unless an explorer runs them in its own
// (inTree), and what finishes later (a listing, a rename's selection)
// finishes in the tree it started in. What is the browser's rather than an
// explorer's is shared: the memory of each (machine, root), the root each
// machine showed last, whether hidden files show, what was cut or copied
// (pasted in any explorer of its machine), and a change on a machine lists
// its folders again in every tree that shows them.

import { compileExclude, MAX_FILTER_BYTES, type FilterEnd, type FilterMatch } from '../shared/contract.ts';
import { fileRead } from './reads';
import { create, type StoreApi, type UseBoundStore } from 'zustand';
import type { PluginContext } from '@host/services';
import { listDir, type RemoteStat } from '@host/files';
import { baseName, crumbs, folderProblem, join, parentOf, relativePath, within } from '@host/paths';
import { createViewHistory } from '@workspace/client-core/viewHistory';
import { readPersistent, writePersistent } from '@workspace/ui/persistentState';
import { loadPref, machinePreferences, savePref, useStore } from '@host/windowState';
import { localOverridesChanged, onLocalOverridesChanged } from '@host/localOverrides';
import { settingValue, useSettings } from '@host/settings';
import {
  clearKeepCursor,
  selectAddRange,
  selectAll,
  selectOnly,
  selectRange,
  selectToggle,
  type NavRow,
  type Selection,
} from '@workspace/ui/selection';
import { errorText, filesApi, FilesError, type Entry } from './api';
import { attachTreeBridge, explorerRefreshed } from './decorations';
import { followFile, isPushed } from './gone';
import { FOLLOW_PREF, HIDDEN_PREF } from './overrides';

/** A directory's listing; error is why the last listing failed (the
 * entries listed before are kept), failures how many failed in a row. */
export interface Dir {
  entries?: RemoteStat[];
  error?: string;
  failures?: number;
  loading?: boolean;
}

/** The error the tree shows for a directory: when nothing of it is listed,
 * or when its listing failed again. A listing that fails once (a machine
 * busy unpacking an archive, a request that timed out) keeps the entries
 * without a word, and the next poll lists it again. */
export function shownError(d: Dir | undefined): string | undefined {
  if (!d?.error) return undefined;
  return !d.entries || (d.failures ?? 0) > 1 ? d.error : undefined;
}

/** A name being typed in the tree: a rename of path, or a new file or
 * folder in the directory path. */
export interface Edit {
  kind: 'rename' | 'file' | 'folder';
  path: string;
}

/** Result of the whole-project recursive filename search for the active filter. */
export interface FilterSearch {
  key: string;
  matches?: readonly FilterMatch[];
  /** Why not everything was searched. */
  cut?: Exclude<FilterEnd, 'done'>;
  loading?: boolean;
  error?: string;
  errorCode?: string;
}

export interface TreeState {
  m?: string;
  /** The workspace (of machine m) the root was taken for. */
  ws?: string;
  root?: string;
  history?: { back: readonly string[]; forward: readonly string[] };
  /** The root follows the focused terminal's directory: this browser's
   * choice, else the setting files.followFocus. */
  follow: boolean;
  /** Hidden files (names starting with a dot) are shown: this browser's
   * choice, else the setting files.showHidden. */
  hidden: boolean;
  /** Patterns of names never shown (the setting files.exclude). */
  exclude?: readonly string[];
  /** How a folder's entries are ordered (the setting files.sortOrder). */
  sort?: SortOrder;
  filter: string;
  /** Interpret filter as a case-insensitive regular expression. */
  filterRegex: boolean;
  noIgnore: boolean;
  /** Whole-project recursive matches for the current filter, fetched from the machine. */
  filterSearch?: FilterSearch;
  /** Expanded directories, by path (also outside the root, so going back
   * shows a directory as it was; at most MAX_EXPANDED). */
  expanded: Record<string, true>;
  /** The listings of the root and the expanded directories below it. */
  dirs: Record<string, Dir>;
  /** Directories' modification times when they were last listed after a
   * poll saw them. */
  mtimes: Record<string, number>;
  selection: string[];
  /** The row the keyboard is on. */
  cursor?: string;
  /** Where a shift-click or shift-arrow selection starts. */
  anchor?: string;
  edit?: Edit;
}

/** Orders of a folder's entries, as VS Code's explorer.sortOrder: folders
 * first (default), mixed, files first, by type (extension) or modified
 * (newest first), each by name as people sort (a2 before a10) after. */
export type SortOrder = 'default' | 'mixed' | 'filesFirst' | 'type' | 'modified';
export const SORT_ORDERS: readonly SortOrder[] = ['default', 'mixed', 'filesFirst', 'type', 'modified'];

/** What the settings decide: the switches this browser did not set, the
 * names excluded and the order. */
export function fromSettings(): Pick<TreeState, 'follow' | 'hidden' | 'exclude' | 'sort'> {
  const exclude = settingValue('files.exclude');
  const sort = settingValue('files.sortOrder');
  return {
    follow: loadPref<boolean | null>(FOLLOW_PREF, null) ?? settingValue('files.followFocus') !== false,
    hidden: loadPref<boolean | null>(HIDDEN_PREF, null) ?? settingValue('files.showHidden') === true,
    exclude: Array.isArray(exclude) ? exclude : [],
    sort: SORT_ORDERS.includes(sort as SortOrder) ? (sort as SortOrder) : 'default',
  };
}

export type TreeStore = UseBoundStore<StoreApi<TreeState>>;

/** A tree's state when it starts: the settings', nothing shown. */
const initialTree = (): TreeState => ({
  ...fromSettings(),
  filter: '',
  filterRegex: false,
  noIgnore: false,
  expanded: {},
  dirs: {},
  mtimes: {},
  selection: [],
});

/** The sidebar's explorer's tree (also the dock's: a panel is in one of them). */
export const useTree: TreeStore = create<TreeState>(initialTree);

/** Reveal requests (auto-reveal or explicit Reveal in Explorer) for an
 * explorer (FilesPanel) to scroll into view. */
export interface RevealRequest {
  path?: string;
  seq: number;
}

/** The sidebar's reveal requests. */
export const useReveal = create<RevealRequest>(() => ({ seq: 0 }));

/** One explorer's tree: its state, and what runs for it. */
export interface Tree {
  /** The panel instance it is drawn as (workbench/panelScope.ts). */
  readonly id: string;
  readonly store: TreeStore;
  readonly reveal: UseBoundStore<StoreApi<RevealRequest>>;
  /** An old listing or poll cannot update a tree after its owner leaves. */
  generation: number;
  readonly listings: Map<string, AbortController>;
  poll?: AbortController;
  followers: number;
  offMachine?: () => void;
  filterTimer?: ReturnType<typeof setTimeout>;
  externalFilterTimer?: ReturnType<typeof setTimeout>;
  filterAbort?: AbortController;
  /** The editor's file it revealed last (FilesPanel's auto-reveal). */
  autoRevealed?: string;
}

/** The instance of the sidebar's explorer (workbench/panelScope.ts SIDEBAR). */
export const SIDEBAR_TREE = 'sidebar';

const trees = new Map<string, Tree>();
const sidebarTree: Tree = { id: SIDEBAR_TREE, store: useTree, reveal: useReveal, listings: new Map(), followers: 0, generation: 0 };
trees.set(SIDEBAR_TREE, sidebarTree);
watchTree(sidebarTree);

/** At most this many explorers in panes keep their trees: the ones used
 * longest ago go first (a closed pane's tree is nothing anyone sees). */
export const MAX_PANE_TREES = 12;

/** The tree of an explorer (a panel instance), made when first asked for. */
export function treeOf(instance: string): Tree {
  let tree = trees.get(instance);
  if (tree) {
    if (instance !== SIDEBAR_TREE) {
      trees.delete(instance);
      trees.set(instance, tree);
    }
    return tree;
  }
  // A new explorer starts as the sidebar's shows hidden files, and follows
  // as this browser chose.
  const sb = useTree.getState();
  const store = create<TreeState>(() => ({ ...initialTree(), hidden: sb.hidden, follow: sb.follow }));
  tree = { id: instance, store, reveal: create<RevealRequest>(() => ({ seq: 0 })), listings: new Map(), followers: 0, generation: 0 };
  trees.set(instance, tree);
  watchTree(tree);
  trimTrees(instance);
  return tree;
}

// Never evict a live explorer. Reclaim overflow when a view closes.
function trimTrees(instance?: string) {
  for (const [id, t] of trees) {
    if (trees.size <= MAX_PANE_TREES + 1) break;
    if (id === SIDEBAR_TREE || id === instance || t.followers) continue;
    dropTree(t);
  }
}

/** Forgets an explorer's tree (its pane closed for good, or too many). */
function dropTree(tree: Tree) {
  if (tree.id === SIDEBAR_TREE || trees.get(tree.id) !== tree) return;
  cancelTreeReads(tree);
  saveTreeMemory(tree.store.getState());
  trees.delete(tree.id);
  if (cur === tree) cur = sidebarTree;
}

/** Every explorer's tree. */
export const allTrees = (): Tree[] => [...trees.values()];

/** The explorers drawn (their instances, in the order they were), and the
 * one used last (a press or the keyboard in it): the one whose folders the
 * decorations' providers follow (decorations.ts useShownDirs), since they
 * follow one machine's at a time. */
export const useUsedExplorer = create<{
  id?: string;
  mounted: readonly string[];
}>(() => ({ mounted: [] }));

let cur: Tree = sidebarTree;

/** The tree the functions here act on now: the sidebar's, unless an
 * explorer runs them in its own (inTree). */
export const activeTree = (): Tree => cur;

/** Runs fn with the functions here acting on tree; what they start that
 * finishes later (a listing) finishes in it too. */
export function inTree<T>(tree: Tree, fn: () => T): T {
  const prev = cur;
  cur = tree;
  try {
    return fn();
  } finally {
    cur = prev;
  }
}

/** The state of the tree in hand. */
export const treeState = (): TreeState => cur.store.getState();

const set = (p: Partial<TreeState> | ((s: TreeState) => Partial<TreeState>)) => cur.store.setState(p);

// Keep tree settings live only while the explorer service is installed.
// A hidden tree remembers its filter but has no reason to query a machine.
export function startExplorerSettings(ctx: Pick<PluginContext, 'onDeactivate'>) {
  const sync = () => {
    const next = fromSettings();
    for (const tree of trees.values()) {
      const before = tree.store.getState();
      const follow = tree === sidebarTree ? next.follow : before.follow;
      const oldExclude = before.exclude ?? [];
      const exclude = next.exclude ?? [];
      const changed =
        before.hidden !== next.hidden || oldExclude.length !== exclude.length || oldExclude.some((item, i) => item !== exclude[i]);
      if (!changed && before.follow === follow && before.sort === next.sort) continue;
      tree.store.setState({ ...next, follow, exclude: changed ? next.exclude : before.exclude });
      if (changed && tree.followers && compileFilter(before.filter, before.filterRegex).active)
        inTree(tree, () => scheduleFilterSearch(false));
    }
  };
  ctx.onDeactivate(() => {
    for (const tree of trees.values()) cancelTreeReads(tree);
  });
  ctx.onDeactivate(
    useSettings.subscribe((st, prev) => {
      if (st.values !== prev.values) sync();
    }),
  );
  ctx.onDeactivate(onLocalOverridesChanged(sync));
  sync();
}

// ---- paths (POSIX, as on machines) ----

// Paths on machines, as every folder control spells them (lib/paths.ts).
export { baseName, crumbs, join, parentOf, relativePath, within };

// ---- rows ----

export interface Row {
  path: string;
  name: string;
  depth: number;
  dir: boolean;
  expanded: boolean;
  link?: boolean;
  /** A new file's or folder's name being typed: path is its directory. */
  creating?: 'file' | 'folder';
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

const extOf = (name: string) => {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1) : '';
};

const sortedCache = new WeakMap<readonly RemoteStat[], Partial<Record<SortOrder, RemoteStat[]>>>();

/** A folder's entries in order (cached per entries array & sort order). */
export function sortEntries(entries: readonly RemoteStat[], order: SortOrder = 'default'): RemoteStat[] {
  let byOrder = sortedCache.get(entries);
  const cached = byOrder?.[order];
  if (cached) return cached;
  const sorted = [...entries].sort((a, b) => {
    if (order !== 'mixed' && a.is_dir !== b.is_dir) return (a.is_dir ? -1 : 1) * (order === 'filesFirst' ? -1 : 1);
    if (order === 'type' && !a.is_dir && !b.is_dir) {
      const c = collator.compare(extOf(a.name), extOf(b.name));
      if (c) return c;
    }
    if (order === 'modified' && b.mtime !== a.mtime) return b.mtime - a.mtime;
    return collator.compare(a.name, b.name);
  });
  if (!byOrder) {
    byOrder = {};
    sortedCache.set(entries, byOrder);
  }
  byOrder[order] = sorted;
  return sorted;
}

const excluders = new WeakMap<readonly string[], (name: string) => boolean>();

/** Whether a name matches one of the patterns (files.exclude). */
export function excluded(patterns: readonly string[] | undefined, name: string): boolean {
  if (!patterns?.length) return false;
  let test = excluders.get(patterns);
  if (!test) {
    test = compileExclude(patterns);
    excluders.set(patterns, test);
  }
  return test(name);
}

/** Compiled form of the explorer's filename filter (plain substring or JS RegExp). */
export interface CompiledFilter {
  active: boolean;
  query: string;
  needle: string;
  /** Basename segment used to highlight plain substring matches. */
  highlightNeedle?: string;
  re?: RegExp;
  /** Pre-compiled global case-insensitive RegExp reused across row highlights. */
  highlightRe?: RegExp;
  matchPath: boolean;
  error?: string;
}

export function compileFilter(filter: string, regex = false): CompiledFilter {
  const query = regex ? filter : filter.trim();
  if (!query) return { active: false, query: '', needle: '', matchPath: false };
  const matchPath = query.includes('/');
  if (!regex) {
    const needle = query.replace(/^\.\//, '').toLowerCase();
    const active = needle !== '';
    const hasSlash = needle.includes('/');
    const highlightNeedle = active ? (hasSlash ? (needle.split('/').filter(Boolean).pop() ?? '') : needle) : undefined;
    return { active, query, needle, highlightNeedle, matchPath: hasSlash };
  }
  try {
    return { active: true, query, needle: '', re: new RegExp(query, 'i'), highlightRe: new RegExp(query, 'gi'), matchPath };
  } catch (e) {
    return { active: true, query, needle: '', matchPath, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Whether a single file/folder matches the compiled filter. */
function filterMatches(c: CompiledFilter, name: string, rel: string): boolean {
  if (!c.active) return true;
  if (c.error) return false;
  if (c.re) return c.re.test(name) || (c.matchPath && c.re.test(rel));
  if (c.matchPath) return rel.toLowerCase().includes(c.needle);
  return name.toLowerCase().includes(c.needle);
}

/** Character ranges in name matched by the active filter (for highlighting).
 * Accepts either a pre-compiled CompiledFilter (hot path: zero per-row RegExp
 * allocations) or raw `(filter, regex)` strings. */
export function filterHighlight(name: string, filter: string | CompiledFilter, regex = false): Array<[number, number]> | undefined {
  const c = typeof filter === 'string' ? compileFilter(filter, regex) : filter;
  if (!c.active || c.error) return undefined;
  if (!c.highlightRe) {
    const target = c.highlightNeedle ?? (c.matchPath ? (c.needle.split('/').filter(Boolean).pop() ?? '') : c.needle);
    if (!target) return undefined;
    const at = name.toLowerCase().indexOf(target);
    return at < 0 ? undefined : [[at, at + target.length]];
  }
  const ranges: Array<[number, number]> = [];
  const g = c.highlightRe;
  g.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = g.exec(name)) !== null && ranges.length < 64) {
    if (m[0].length === 0) {
      if (g.lastIndex >= name.length) break;
      g.lastIndex++;
      continue;
    }
    ranges.push([m.index, m.index + m[0].length]);
  }
  g.lastIndex = 0;
  return ranges.length ? ranges : undefined;
}

/** Stable cache key for whole-project recursive filter results. */
export function filterSearchKey(
  s: Pick<TreeState, 'root' | 'filter' | 'hidden' | 'exclude'> & Partial<Pick<TreeState, 'm' | 'noIgnore' | 'filterRegex'>>,
): string {
  return `${s.m ?? ''}\0${s.root ?? ''}\0${s.noIgnore ? '1' : '0'}\0${s.filterRegex ? '1' : '0'}\0${s.hidden ? '1' : '0'}\0${(s.exclude ?? []).join('\x1f')}\0${s.filter}`;
}

/** The tree's rows: the root's entries and those of the expanded
 * directories below it, in the order set, without hidden files unless
 * shown and without the names excluded. A filter searches across the whole
 * project (when recursive matches are loaded) or falls back to listed
 * folders, keeping matching files/folders and auto-expanding their ancestors. */
export function treeRows(
  s: Pick<TreeState, 'root' | 'dirs' | 'expanded' | 'hidden' | 'filter' | 'edit' | 'exclude' | 'sort'> &
    Partial<Pick<TreeState, 'm' | 'noIgnore' | 'filterRegex' | 'filterSearch'>>,
): Row[] {
  if (!s.root) return [];
  const root = s.root;
  const compiled = compileFilter(s.filter, !!s.filterRegex);
  if (compiled.error) return [];

  // When whole-project recursive search results are available for the active
  // filter, build a virtual tree containing all matched paths and their
  // ancestor directories auto-expanded.
  const searchKey = compiled.active ? filterSearchKey(s) : '';
  if (compiled.active && s.filterSearch?.key === searchKey && s.filterSearch.errorCode === 'bad_regex') return [];
  if (compiled.active && s.filterSearch?.key === searchKey && s.filterSearch.matches) {
    const children = new Map<string, Map<string, RemoteStat>>();
    const listed = new Map<string, Map<string, RemoteStat>>();
    const ensure = (parent: string, name: string, isDir: boolean) => {
      let map = children.get(parent);
      if (!map) {
        map = new Map();
        children.set(parent, map);
        listed.set(parent, new Map(s.dirs[parent]?.entries?.map((e) => [e.name, e])));
      }
      const existing = map.get(name);
      if (existing) {
        if (isDir && !existing.is_dir) existing.is_dir = true;
        return;
      }
      const loaded = listed.get(parent)?.get(name);
      map.set(name, loaded ? { ...loaded, is_dir: loaded.is_dir || isDir } : { name, is_dir: isDir, size: 0, mode: 0, mtime: 0 });
    };
    const hasMatchDescendant = new Set<string>();
    for (const m of s.filterSearch.matches) {
      if (!within(m.path, root) || m.path === root) continue;
      const rel = relativePath(root, m.path);
      const segs = rel.split('/').filter(Boolean);
      if (!segs.length) continue;
      if (segs.some((seg) => (!s.hidden && seg.startsWith('.')) || excluded(s.exclude, seg))) continue;
      let dir = root;
      for (let i = 0; i < segs.length; i++) {
        const seg = segs[i];
        const isLast = i === segs.length - 1;
        const isDir = isLast ? !!m.is_dir : true;
        ensure(dir, seg, isDir);
        const next = join(dir, seg);
        if (!isLast) hasMatchDescendant.add(next);
        dir = next;
      }
    }
    const walkSearch = (dir: string, depth: number, out: Row[]) => {
      if (s.edit && s.edit.kind !== 'rename' && s.edit.path === dir) {
        out.push({ path: dir, name: '', depth, dir: s.edit.kind === 'folder', expanded: false, creating: s.edit.kind });
      }
      const map = children.get(dir);
      if (!map) return;
      for (const e of sortEntries([...map.values()], s.sort)) {
        const path = join(dir, e.name);
        const expanded = e.is_dir && (hasMatchDescendant.has(path) || (!!s.edit && s.edit.kind !== 'rename' && s.edit.path === path));
        const row: Row = {
          path,
          name: e.name,
          depth,
          dir: e.is_dir,
          expanded,
          link: (e as { is_link?: boolean }).is_link,
        };
        out.push(row);
        if (e.is_dir && expanded) walkSearch(path, depth + 1, out);
      }
    };
    const out: Row[] = [];
    walkSearch(root, 0, out);
    return out;
  }

  const walk = (dir: string, depth: number, out: Row[]) => {
    if (s.edit && s.edit.kind !== 'rename' && s.edit.path === dir) {
      out.push({ path: dir, name: '', depth, dir: s.edit.kind === 'folder', expanded: false, creating: s.edit.kind });
    }
    const entries = s.dirs[dir]?.entries;
    if (!entries) return;
    for (const e of sortEntries(entries, s.sort)) {
      if ((!s.hidden && e.name.startsWith('.')) || excluded(s.exclude, e.name)) continue;
      const path = join(dir, e.name);
      const rel = relativePath(root, path);
      const row: Row = {
        path,
        name: e.name,
        depth,
        dir: e.is_dir,
        expanded: !!s.expanded[path],
        link: (e as { is_link?: boolean }).is_link,
      };
      if (!e.is_dir) {
        if (!compiled.active || filterMatches(compiled, e.name, rel)) out.push(row);
        continue;
      }
      if (!compiled.active) {
        out.push(row);
        if (row.expanded) walk(path, depth + 1, out);
        continue;
      }
      const kids: Row[] = [];
      walk(path, depth + 1, kids);
      if (kids.length || filterMatches(compiled, e.name, rel)) {
        row.expanded = kids.length > 0;
        out.push(row, ...kids);
      }
    }
  };
  const out: Row[] = [];
  walk(root, 0, out);
  return out;
}

/** The paths of the rows the keyboard and selection go over (not a name
 * being typed). */
export function rowIds(rows: readonly Row[]): string[] {
  return rows.filter((r) => !r.creating).map((r) => r.path);
}

/** The rows as the keyboard sees them (ui/selection.ts): ←
 * goes to the folder, → into a folder, type-ahead by name. */
export function navRows(rows: readonly Row[]): NavRow[] {
  return rows.map((r) => ({
    id: r.path,
    parent: parentOf(r.path),
    expanded: r.dir && !r.creating ? r.expanded : undefined,
    label: r.name,
    skip: !!r.creating,
  }));
}

/** Paths without those below another of them (a folder and its files
 * moved together are the folder moved). */
export function topmost(paths: readonly string[]): string[] {
  return paths.filter((p) => !paths.some((q) => q !== p && within(p, q)));
}

// ---- state changes ----

/** At most this many expanded directories are remembered; beyond it the
 * oldest outside the root are forgotten when the root moves. */
export const MAX_EXPANDED = 500;
/** At most this many (machine, root) UI states are remembered across tab/root switches. */
export const MAX_TREE_MEMORY = 32;

export interface TreeMemory {
  expanded: Record<string, true>;
  selection: string[];
  cursor?: string;
  anchor?: string;
  filter: string;
  filterRegex?: boolean;
  scrollTop: number;
}

const treeMemory = createViewHistory<TreeMemory>(MAX_TREE_MEMORY);
const memKey = (m: string, root: string) => `${m}\u0000${root}`;

// ---- what the browser keeps across reloads ----

/** What this browser keeps of a (machine, root)'s tree across reloads: the
 * directories expanded below the root and the scroll position. The
 * selection, the filter and the name being typed are the page's. */
interface KeptTree {
  expanded: string[];
  scrollTop: number;
}

const KEPT_KEY = 'files.tree';
/** At most this many expanded directories of a root are kept (the newest). */
export const MAX_KEPT_EXPANDED = 200;
/** How long changes wait before they are written (a scroll writes many). */
export const KEPT_WRITE_MS = 400;

const kept = createViewHistory<KeptTree>(MAX_TREE_MEMORY, {
  schedule: 'throttle',
  delayMs: KEPT_WRITE_MS,
  read: () => readPersistent(KEPT_KEY, []),
  restore(value) {
    if (!value || typeof value !== 'object') return;
    const v = value as Partial<KeptTree>;
    const expanded = Array.isArray(v.expanded) ? v.expanded.filter((p): p is string => typeof p === 'string') : [];
    return { expanded: expanded.slice(-MAX_KEPT_EXPANDED), scrollTop: Math.max(0, Number(v.scrollTop) || 0) };
  },
  write: (entries) => writePersistent(KEPT_KEY, entries.length ? entries : undefined),
});

export const flushKeptTrees = kept.flush;

export function forgetPageTreeMemory() {
  kept.dispose();
  treeMemory.clear();
}

/** A root's memory: this page's, else what the browser kept of it. */
function memoryOf(k: string): TreeMemory | undefined {
  const mem = treeMemory.peek(k);
  if (mem) return mem;
  const k2 = kept.peek(k);
  return (
    k2 && { expanded: Object.fromEntries(k2.expanded.map((p) => [p, true as const])), selection: [], filter: '', scrollTop: k2.scrollTop }
  );
}

// What the trees show now is kept too, as a root switch keeps it.
if (typeof mainWindow() !== 'undefined')
  mainWindow().addEventListener('pagehide', () => {
    for (const tree of trees.values()) saveTreeMemory(tree.store.getState());
    flushKeptTrees();
  });

const roots = machinePreferences('files.lastRoot', (value) => (typeof value === 'string' && value.startsWith('/') ? value : undefined));

/** The root machine m's tree showed last in this browser, which it shows
 * again when it does not follow the focused terminal (FilesPanel.tsx
 * rootFor), after another machine and after a reload. */
export const lastRoot = roots.get;

export const getLastAutoRevealed = () => cur.autoRevealed;
export const setLastAutoRevealed = (key: string | undefined) => {
  cur.autoRevealed = key;
};

export function requestReveal(path: string) {
  cur.reveal.setState((r) => ({ path, seq: r.seq + 1 }));
}

function putMemory(m: string, root: string, mem: TreeMemory) {
  const k = memKey(m, root);
  treeMemory.set(k, mem);
  kept.set(k, { expanded: Object.keys(mem.expanded).slice(-MAX_KEPT_EXPANDED), scrollTop: mem.scrollTop });
}

function saveTreeMemory(s: TreeState) {
  if (!s.m || !s.root) return;
  const prevScroll = memoryOf(memKey(s.m, s.root))?.scrollTop ?? 0;
  putMemory(s.m, s.root, {
    expanded: Object.fromEntries(Object.entries(s.expanded).filter(([p]) => within(p, s.root!))),
    selection: [...s.selection],
    cursor: s.cursor,
    anchor: s.anchor,
    filter: s.filter,
    filterRegex: s.filterRegex,
    scrollTop: prevScroll,
  });
}

export function getScrollMemory(m: string, root: string): number {
  return memoryOf(memKey(m, root))?.scrollTop ?? 0;
}

export function setScrollMemory(m: string, root: string, scrollTop: number) {
  const k = memKey(m, root);
  const existing = treeMemory.peek(k);
  if (existing) {
    // Update scrollTop in place without cloning/filtering up to MAX_EXPANDED entries.
    existing.scrollTop = scrollTop;
    const prevKept = kept.peek(k);
    kept.set(k, {
      expanded: prevKept ? prevKept.expanded : Object.keys(existing.expanded).slice(-MAX_KEPT_EXPANDED),
      scrollTop,
    });
    return;
  }
  const prevKept = kept.peek(k);
  if (prevKept) {
    treeMemory.set(k, {
      expanded: Object.fromEntries(prevKept.expanded.map((p) => [p, true as const])),
      selection: [],
      filter: '',
      scrollTop,
    });
    kept.set(k, { expanded: prevKept.expanded, scrollTop });
    return;
  }
  const s = treeState();
  const same = s.m === m && s.root === root;
  putMemory(m, root, {
    expanded: same ? Object.fromEntries(Object.entries(s.expanded).filter(([p]) => within(p, root))) : {},
    selection: same ? [...s.selection] : [],
    cursor: same ? s.cursor : undefined,
    anchor: same ? s.anchor : undefined,
    filter: same ? s.filter : '',
    filterRegex: same ? s.filterRegex : undefined,
    scrollTop,
  });
}

/** Debounce delay before querying the machine for whole-project filename matches. */
export const FILTER_SEARCH_MS = 150;
/** How often the matches found so far are drawn: at first this often, then
 * more rarely the more there are, since each time draws the tree anew. */
const FILTER_DRAW_MS = 200;

/** About what a match takes here with its row, and each folder it is the
 * first to show, while the tree is drawn (measured; the path's text apart). */
const MATCH_BYTES = 700;
const FOLDER_BYTES = 800;

/** What path adds, told after prev: a walk tells a folder's matches together. */
export function matchBytes(path: string, prev: string): number {
  let i = 0;
  while (i < path.length && path[i] === prev[i]) i++;
  let folders = 0;
  for (i = path.indexOf('/', i); i >= 0; i = path.indexOf('/', i + 1)) folders++;
  return MATCH_BYTES + 2 * path.length + folders * FOLDER_BYTES;
}

function cancelTreeReads(tree: Tree) {
  tree.generation++;
  inTree(tree, cancelFilterSearch);
  const poll = tree.poll;
  tree.poll = undefined;
  poll?.abort();
  const pending = [...tree.listings];
  tree.listings.clear();
  for (const [, controller] of pending) controller.abort();
  if (!pending.length) return;
  const dirs = { ...tree.store.getState().dirs };
  for (const [path] of pending) {
    if (!tree.listings.has(path) && dirs[path]?.loading) dirs[path] = { ...dirs[path], loading: false };
  }
  tree.store.setState({ dirs });
}

function cancelFilterSearch() {
  const tr = cur;
  if (tr.filterTimer !== undefined) {
    clearTimeout(tr.filterTimer);
    tr.filterTimer = undefined;
  }
  if (tr.externalFilterTimer !== undefined) {
    clearTimeout(tr.externalFilterTimer);
    tr.externalFilterTimer = undefined;
  }
  if (tr.filterAbort) {
    tr.filterAbort.abort();
    tr.filterAbort = undefined;
  }
}

/** Re-queries active recursive filter matches after external filesystem mutations settle. */
function noteExternalTreeChange() {
  const tr = cur;
  const s = tr.store.getState();
  if (!s.m || !s.root || !compileFilter(s.filter, s.filterRegex).active) return;
  if (tr.externalFilterTimer !== undefined) clearTimeout(tr.externalFilterTimer);
  tr.externalFilterTimer = setTimeout(() => {
    tr.externalFilterTimer = undefined;
    // A search that runs finishes first: a project that keeps changing
    // would otherwise start it again and again.
    if (tr.filterAbort) return inTree(tr, noteExternalTreeChange);
    const now = tr.store.getState();
    if (now.m && now.root && compileFilter(now.filter, now.filterRegex).active) inTree(tr, () => scheduleFilterSearch(false));
  }, 300);
}

/** Queries the machine recursively for files and directories matching the
 * active explorer filter across the whole project. */
export function scheduleFilterSearch(debounced = true) {
  cancelFilterSearch();
  const tr = cur;
  const s = tr.store.getState();
  const compiled = compileFilter(s.filter, s.filterRegex);
  if (!s.m || !s.root || !compiled.active) {
    if (s.filterSearch !== undefined) set({ filterSearch: undefined });
    return;
  }
  const key = filterSearchKey(s);
  if (compiled.error) {
    set({ filterSearch: { key, error: errorText(new FilesError('bad_regex', compiled.error, compiled.error)), errorCode: 'bad_regex' } });
    return;
  }
  const prev = s.filterSearch;
  set({
    filterSearch: prev && prev.key === key ? { ...prev, loading: true, error: undefined, errorCode: undefined } : { key, loading: true },
  });
  const m = s.m;
  const root = s.root;
  const gen = tr.generation;
  const put = (p: Partial<TreeState>) => tr.store.setState(p);
  const run = async () => {
    tr.filterTimer = undefined;
    const ac = new AbortController();
    tr.filterAbort = ac;
    try {
      const matches: FilterMatch[] = [];
      let drawn = Date.now();
      let bytes = 0;
      let last = root;
      const current = () => !ac.signal.aborted && gen === tr.generation && filterSearchKey(tr.store.getState()) === key;
      const end = await fileRead('filter', ac.signal, () =>
        filesApi.filter(
          m,
          { dir: root, query: compiled.query, regex: s.filterRegex, noIgnore: s.noIgnore, hidden: s.hidden, exclude: s.exclude },
          (found) => {
            for (const f of found) {
              bytes += matchBytes(f.path, last);
              if (bytes > MAX_FILTER_BYTES) return false;
              matches.push(f);
              last = f.path;
            }
            // Searched again, what is shown stays until the new answer is whole.
            if (prev?.key === key || Date.now() - drawn < FILTER_DRAW_MS + matches.length / 50 || !current()) return true;
            put({ filterSearch: { key, matches: [...matches], loading: true } });
            drawn = Date.now();
            return true;
          },
          ac.signal,
        ),
      );
      if (current()) put({ filterSearch: { key, matches, ...(end !== 'done' ? { cut: end } : {}), loading: false } });
    } catch (e) {
      if (ac.signal.aborted || gen !== tr.generation) return;
      if (filterSearchKey(tr.store.getState()) !== key) return;
      if (e instanceof FilesError) {
        if (e.code === 'plugin_disabled') {
          put({ filterSearch: undefined });
          return;
        }
        put({ filterSearch: { key, error: errorText(e), errorCode: e.code, loading: false } });
        return;
      }
      put({ filterSearch: { key, error: errorText(e), loading: false } });
    } finally {
      if (tr.filterAbort === ac) tr.filterAbort = undefined;
    }
  };
  if (debounced) tr.filterTimer = setTimeout(() => void run(), FILTER_SEARCH_MS);
  else void run();
}

/** Forgets what the tree remembers, in the page and in the browser's
 * storage (the tree showing no machine again: tests). */
export function resetTreeMemory() {
  cancelTreeReads(cur);
  treeMemory.clear();
  kept.clear();
  cur.autoRevealed = undefined;
  cur.reveal.setState({ path: undefined, seq: 0 });
}

/** What a tree's changes do besides: a folder expanded or collapsed under
 * the root shown is remembered at once, and kept across reloads; the
 * sidebar's showing no machine again (tests) forgets what is remembered. */
function watchTree(tree: Tree) {
  tree.store.subscribe((st, prev) => {
    if (st.m === undefined && st.root === undefined && (prev.m !== undefined || prev.root !== undefined)) {
      if (tree === sidebarTree) inTree(tree, resetTreeMemory);
    } else if (st.expanded !== prev.expanded && st.m === prev.m && st.root === prev.root) {
      saveTreeMemory(st);
    }
  });
}

/** The directories the tree shows: the root and the expanded directories
 * below it whose parents are shown too (not those in a collapsed folder,
 * in an excluded one, or, while hidden files are not shown, in a hidden
 * one). */
export function shownDirs(s: Pick<TreeState, 'root' | 'expanded' | 'hidden' | 'exclude'>): string[] {
  const root = s.root;
  if (!root) return [];
  const shown = (p: string) => {
    for (let d = p; d !== root; d = parentOf(d)) {
      const name = baseName(d);
      if (!s.expanded[d] || (!s.hidden && name.startsWith('.')) || excluded(s.exclude, name)) return false;
    }
    return true;
  };
  return [root, ...Object.keys(s.expanded).filter((p) => p !== root && within(p, root) && shown(p))];
}

/** What is kept of the listings, times and expanded directories with root
 * shown: the listings and times of root and the expanded directories
 * below it. */
function pruned(s: TreeState, root: string): Pick<TreeState, 'dirs' | 'mtimes' | 'expanded'> {
  const keep = (p: string) => p === root || (!!s.expanded[p] && within(p, root));
  const dirs = Object.fromEntries(Object.entries(s.dirs).filter(([p]) => keep(p)));
  const mtimes = Object.fromEntries(Object.entries(s.mtimes).filter(([p]) => keep(p)));
  const paths = Object.keys(s.expanded);
  let over = paths.length - MAX_EXPANDED;
  const expanded: Record<string, true> = {};
  for (const p of paths) {
    if (over > 0 && !within(p, root)) over--;
    else expanded[p] = true;
  }
  return { dirs, mtimes, expanded };
}

type Listing = Awaited<ReturnType<typeof listDir>>;
type Navigation = { kind: 'visit'; root: string } | { kind: 'listed'; listing: Listing & { path: string } } | { kind: 'back' | 'forward' };

// The current location is always the displayed root. Replaying history
// moves it to the opposite stack. A new destination discards the future.
function destination(s: TreeState, m: string, ws: string | undefined, move: Navigation) {
  const { back = [], forward = [] } = s.history ?? {};
  const previous = s.m === m && s.ws === ws ? s.root : undefined;
  switch (move.kind) {
    case 'back':
      if (!previous || !back.length) return;
      return { root: back[0], history: { back: back.slice(1), forward: [previous, ...forward] } };
    case 'forward':
      if (!previous || !forward.length) return;
      return { root: forward[0], history: { back: [previous, ...back], forward: forward.slice(1) } };
    case 'visit':
    case 'listed': {
      const root = move.kind === 'visit' ? move.root : move.listing.path;
      if (!previous) return { root, history: undefined };
      if (previous === root) return { root, history: s.history };
      return { root, history: { back: [previous, ...back].slice(0, MAX_TREE_MEMORY), forward: [] } };
    }
  }
}

export function showRoot(m: string, root: string, ws?: string) {
  const s = treeState();
  const place = ws ?? (s.m === m ? s.ws : undefined);
  const target = destination(s, m, place, { kind: 'visit', root });
  if (target) commitRoot(m, place, target);
}

export function navigate(move: Navigation) {
  const s = treeState();
  if (!s.m) return;
  const target = destination(s, s.m, s.ws, move);
  if (!target) return;
  if (s.follow) setFollow(false);
  commitRoot(s.m, s.ws, target, move.kind === 'listed' ? move.listing : undefined);
}

function commitRoot(m: string, place: string | undefined, target: { root: string; history: TreeState['history'] }, listing?: Listing) {
  const s = treeState();
  const { root } = target;
  if (s.m === m && s.root === root && !listing) {
    if (s.ws !== place) set({ ws: place, history: undefined });
    return;
  }
  cancelTreeReads(cur);
  saveTreeMemory(s);
  roots.update(m, () => root);
  const mem = memoryOf(memKey(m, root));
  if (mem) putMemory(m, root, mem);
  set((st) => {
    const kept = s.m === m ? pruned(st, root) : { expanded: {}, dirs: {}, mtimes: {} };
    const merged = { ...kept.expanded, ...mem?.expanded };
    const expanded = Object.keys(merged).length > MAX_EXPANDED ? pruned({ ...st, expanded: merged }, root).expanded : merged;
    const next = {
      ...st,
      ...kept,
      ...target,
      m,
      ws: place,
      expanded,
      selection: mem ? [...mem.selection] : [],
      cursor: mem?.cursor,
      anchor: mem?.anchor,
      filter: mem?.filter ?? '',
      filterRegex: mem?.filterRegex ?? false,
      filterSearch: undefined,
      edit: undefined,
    };
    return listing ? { ...next, ...listed(next, root, listing) } : next;
  });
  const st = treeState();
  for (const p of shownDirs(st)) if (!st.dirs[p]?.entries && !st.dirs[p]?.loading) void loadDir(p);
  if (compileFilter(st.filter, st.filterRegex).active) scheduleFilterSearch(false);
  else cancelFilterSearch();
}

/** Expands all ancestor folders of path within the current root, loads any
 * unlisted directories along the way, selects path and requests scrolling it
 * into view. Returns false if path is not strictly inside the current root. */
export function revealVisiblePath(path: string): boolean {
  const s = treeState();
  if (!s.root || !within(path, s.root) || path === s.root) return false;
  const toExpand: string[] = [];
  for (let d = parentOf(path); within(d, s.root) && d !== s.root; d = parentOf(d)) {
    if (!s.expanded[d]) toExpand.push(d);
  }
  if (toExpand.length) {
    set((st) => {
      const expanded = { ...st.expanded };
      for (const d of toExpand) expanded[d] = true;
      return { expanded };
    });
  }
  const st = treeState();
  for (const d of shownDirs(st)) if (!st.dirs[d]?.entries && !st.dirs[d]?.loading) void loadDir(d);
  select(path);
  requestReveal(path);
  return true;
}

function listed(s: TreeState, path: string, { dir, entries }: Listing, mtime?: number): Partial<TreeState> {
  const recordedMtime = mtime ?? (typeof dir?.mtime === 'number' ? dir.mtime : undefined);
  const dirs = { ...s.dirs, [path]: { entries } };
  const folders = new Set(entries.filter((e) => e.is_dir || (e as { is_link?: boolean }).is_link).map((e) => e.name));
  const gone = Object.keys(s.expanded).filter((p) => p !== path && parentOf(p) === path && !folders.has(baseName(p)));
  const expanded = gone.length ? forget(s.expanded, gone) : s.expanded;
  return recordedMtime === undefined ? { dirs, expanded } : { dirs, expanded, mtimes: { ...s.mtimes, [path]: recordedMtime } };
}

/** Lists a directory (again). A failure keeps the entries listed before,
 * with the error beside them (shownError), and forgets the time recorded
 * for it: the next poll lists it again, whatever started this listing.
 * mtime is the modification time a poll saw, recorded once the listing
 * succeeds. A listing of a directory no longer below the root is dropped.
 * Expanded folders that are no longer there (gone from the listing, or
 * whose own listing finds no folder) are forgotten with what is below
 * them, so what the browser keeps of the tree (KeptTree) holds no paths
 * that went. */
export async function loadDir(path: string, mtime?: number) {
  const tr = cur;
  const { m, root } = tr.store.getState();
  if (!m || !root || !within(path, root) || trees.get(tr.id) !== tr) return;
  const previous = tr.listings.get(path);
  const request = new AbortController();
  tr.listings.set(path, request);
  previous?.abort();
  const current = () => tr.listings.get(path) === request;
  const put = (p: (s: TreeState) => Partial<TreeState>) => {
    if (!current()) return;
    const s = tr.store.getState();
    if (s.m === m && s.root === root) tr.store.setState(p(s));
  };
  try {
    put((s) => ({ dirs: { ...s.dirs, [path]: { ...s.dirs[path], loading: true } } }));
    if (!current()) return;
    const listing = await fileRead('directory', request.signal, () => listDir(m, path, request.signal));
    put((s) => listed(s, path, listing, mtime));
  } catch (e) {
    const error = errorText(e);
    const problem = folderProblem(e);
    put((s) => {
      if ((problem === 'missing' || problem === 'file') && path !== s.root && s.expanded[path]) {
        const dirs = { ...s.dirs };
        delete dirs[path];
        return { dirs, expanded: forget(s.expanded, [path]) };
      }
      const was = s.dirs[path];
      const mtimes = { ...s.mtimes };
      delete mtimes[path];
      return { dirs: { ...s.dirs, [path]: { entries: was?.entries, error, failures: (was?.failures ?? 0) + 1 } }, mtimes };
    });
  } finally {
    if (current()) tr.listings.delete(path);
  }
}

/** The expanded folders without these and those below them. */
function forget(expanded: Record<string, true>, gone: readonly string[]): Record<string, true> {
  return Object.fromEntries(Object.entries(expanded).filter(([p]) => !gone.some((g) => within(p, g))));
}

/** Drops gone directories from the tree state (and sets not_found if root disappeared). */
function dropGoneDirs(gone: readonly string[]) {
  if (!gone.length) return;
  for (const [path, request] of cur.listings) {
    if (!gone.some((dir) => within(path, dir))) continue;
    cur.listings.delete(path);
    request.abort();
  }
  set((st) => {
    const dirs = { ...st.dirs };
    const mtimes = { ...st.mtimes };
    for (const dir of Object.keys(dirs)) {
      if (!gone.some((p) => within(dir, p))) continue;
      delete dirs[dir];
      delete mtimes[dir];
    }
    for (const p of gone) {
      delete mtimes[p];
      if (p === st.root) dirs[p] = { error: errorText(new FilesError('not_found', 'not found')) };
      else delete dirs[p];
    }
    return {
      mtimes,
      dirs,
      expanded: forget(
        st.expanded,
        gone.filter((p) => p !== st.root),
      ),
    };
  });
}

/** Follows the shown directories (gone.ts followFile): what changes in one
 * the hub watches lists it again once it settled, and poll leaves it out.
 * Also catches changes that happened while the panel was closed (by comparing
 * the initial watch mtime against st.mtimes[p]), external directory deletions,
 * and active recursive filter invalidations. Returns what stops following them all. */
export function followDirs(): () => void {
  const tr = cur;
  const following = new Map<string, () => void>();
  let m: string | undefined;
  const reconcile = () => {
    const s = tr.store.getState();
    const want = new Set(s.m ? polledDirs(s) : []);
    if (s.m !== m) {
      for (const off of following.values()) off();
      following.clear();
      m = s.m;
    }
    for (const [p, off] of following) {
      if (want.has(p)) continue;
      off();
      following.delete(p);
    }
    if (!m) return;
    const tm = m;
    for (const p of want) {
      if (following.has(p)) continue;
      let seen: string | undefined;
      following.set(
        p,
        followFile(
          tm,
          p,
          (st) =>
            inTree(tr, () => {
              const now = tr.store.getState();
              if (now.m !== tm) return;
              const v = st.exists ? `${st.size}:${st.mtime}:${st.rev ?? ''}` : 'gone';
              if (!st.exists) {
                if (seen !== 'gone' && (now.dirs[p]?.entries !== undefined || (p !== now.root && now.expanded[p]))) {
                  dropGoneDirs([p]);
                  noteExternalTreeChange();
                }
                seen = v;
                return;
              }
              const driftedWhileClosed = seen === undefined && (!!now.dirs[p]?.error || (p in now.mtimes && now.mtimes[p] !== st.mtime));
              if (driftedWhileClosed || (seen !== undefined && seen !== v)) {
                void loadDir(p, st.mtime);
                noteExternalTreeChange();
              } else if (seen === undefined && !(p in now.mtimes)) {
                set((prev) => (prev.m === tm && !(p in prev.mtimes) ? { mtimes: { ...prev.mtimes, [p]: st.mtime } } : {}));
              }
              seen = v;
            }),
          { dir: true, notifyGone: true, immediateOnPoll: true },
        ),
      );
    }
  };
  // A newly followed path may synchronously deliver an existing result.
  // Finish recording its disposer before reconciling the updated tree.
  let syncing = false;
  let again = false;
  const sync = () => {
    if (syncing) {
      again = true;
      return;
    }
    syncing = true;
    try {
      do {
        again = false;
        reconcile();
      } while (again);
    } finally {
      syncing = false;
    }
  };
  const unsubscribe = tr.store.subscribe(sync);
  try {
    sync();
  } catch (error) {
    unsubscribe();
    for (const off of following.values()) off();
    throw error;
  }
  if (tr.followers++ === 0) {
    tr.offMachine = useStore.subscribe((next, prev) => {
      if (next.machines === prev.machines || trees.get(tr.id) !== tr) return;
      const id = tr.store.getState().m;
      if (!id || next.machines[id]?.status === prev.machines[id]?.status) return;
      if (next.machines[id]?.status === 'ready') inTree(tr, refresh);
      else if (prev.machines[id]?.status === 'ready') cancelTreeReads(tr);
    });
  }
  // Resume reads cancelled when the last view closed.
  const init = tr.store.getState();
  for (const p of shownDirs(init)) {
    if (!init.dirs[p]?.entries && !init.dirs[p]?.error && !tr.listings.has(p)) void inTree(tr, () => loadDir(p));
  }
  if (init.m && init.root && !tr.filterAbort && tr.filterTimer === undefined && compileFilter(init.filter, init.filterRegex).active) {
    inTree(tr, () => scheduleFilterSearch(false));
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    unsubscribe();
    for (const off of following.values()) off();
    following.clear();
    if (--tr.followers === 0) {
      tr.offMachine?.();
      tr.offMachine = undefined;
      cancelTreeReads(tr);
      trimTrees();
    }
  };
}

/** Lists the directories again whose entries a change touched: in every
 * tree of machine m when it is given (a change on a machine shows in each
 * explorer of it), else in the tree in hand. Resolves once they are listed. */
export function reloadDirs(paths: Iterable<string>, m?: string): Promise<void> {
  const list = [...new Set(paths)];
  const each = m === undefined ? [cur] : [...trees.values()].filter((tr) => tr.store.getState().m === m);
  const loads: Promise<void>[] = [];
  for (const tr of each)
    inTree(tr, () => {
      const s = treeState();
      for (const p of list) if (s.dirs[p]) loads.push(loadDir(p));
      if (compileFilter(s.filter, s.filterRegex).active) scheduleFilterSearch(false);
    });
  return Promise.all(loads).then(() => {});
}

/** Lists the shown directories again (Refresh), and has the decorations'
 * providers look again. */
export function refresh() {
  const s = treeState();
  for (const p of shownDirs(s)) void loadDir(p);
  if (compileFilter(s.filter, s.filterRegex).active) scheduleFilterSearch(false);
  explorerRefreshed();
}

export function setExpanded(path: string, open: boolean) {
  set((s) => {
    const expanded = { ...s.expanded };
    if (open) expanded[path] = true;
    else delete expanded[path];
    return { expanded };
  });
  if (open && !treeState().dirs[path]?.entries) void loadDir(path);
}

/** Collapses every directory (and forgets their listings). */
export function collapseAll() {
  set((s) => (s.root ? pruned({ ...s, expanded: {} }, s.root) : { expanded: {} }));
}

/** Whether the tree in hand follows the focused terminal: the sidebar's
 * is this browser's choice (kept, as the setting's override); a pane's
 * explorer's is its own. */
export function setFollow(follow: boolean) {
  set({ follow });
  if (cur !== sidebarTree) return;
  savePref(FOLLOW_PREF, follow);
  localOverridesChanged();
}

/** Hidden files shown or not, in every explorer: this browser's choice. */
export function setHidden(hidden: boolean) {
  savePref(HIDDEN_PREF, hidden);
  for (const tree of trees.values()) tree.store.setState({ hidden });
  localOverridesChanged();
  for (const tree of trees.values()) {
    const s = tree.store.getState();
    if (tree.followers && compileFilter(s.filter, s.filterRegex).active) inTree(tree, () => scheduleFilterSearch(false));
  }
}

export function setFilter(filter: string) {
  set({ filter });
  scheduleFilterSearch(true);
}

export function setNoIgnore(noIgnore: boolean) {
  set({ noIgnore });
  scheduleFilterSearch(false);
}

export function setFilterRegex(filterRegex: boolean) {
  set({ filterRegex });
  scheduleFilterSearch(false);
}

/** Selects path alone (or adds it, a range from the anchor, or with
 * 'addRange' that range added to what is selected). */
export function select(path: string, how: 'only' | 'toggle' | 'range' | 'addRange' = 'only', rows: readonly Row[] = []) {
  set((s) =>
    how === 'toggle'
      ? selectToggle(s, path)
      : how === 'range'
        ? selectRange(s, rowIds(rows), path)
        : how === 'addRange'
          ? selectAddRange(s, rowIds(rows), path)
          : selectOnly(path),
  );
}

/** The selection as a whole (a band dragged over the rows). */
export function setSelection(sel: Selection) {
  set({ selection: sel.selection, cursor: sel.cursor, anchor: sel.anchor });
}

/** Nothing selected (Escape, a click on the tree's empty space); the
 * keyboard's row stays. */
export function clearSelection() {
  set((s) => (s.selection.length ? clearKeepCursor(s) : s));
}

/** Selects every row shown (⌘/Ctrl+A). */
export function selectAllRows(rows: readonly Row[]) {
  set((s) => selectAll(s, rowIds(rows)));
}

export function setEdit(edit: Edit | undefined) {
  set({ edit });
  if (edit && edit.kind !== 'rename') setExpanded(edit.path, true);
}

/** The directories a poll checks: the shown ones (the root, and the
 * expanded directories below it not in a collapsed folder) that are
 * listed or whose listing failed, at most MAX_POLLED. */
export const MAX_POLLED = 200;
export function polledDirs(s: Pick<TreeState, 'root' | 'expanded' | 'dirs' | 'hidden' | 'exclude'>): string[] {
  return shownDirs(s)
    .filter((p) => p === s.root || s.dirs[p]?.entries || s.dirs[p]?.error)
    .slice(0, MAX_POLLED);
}

/** Checks the shown directories' modification times and lists again those
 * that changed (and, once, those seen the first time: the listing may be
 * older than the time). A directory gone is dropped; one whose state is
 * not known (a mount that does not answer) stays as it is. A failed stat
 * rejects (the poller waits longer); it ends when the listings it started
 * do. Directories the hub watches for the page (followDirs) are left to
 * their watch, after the first check. */
export async function poll() {
  const tr = cur;
  const s = tr.store.getState();
  const m = s.m;
  const paths = polledDirs(s).filter((p) => !m || !(p in s.mtimes) || !isPushed(m, p));
  if (!s.m || !paths.length) return;
  const previous = tr.poll;
  const request = new AbortController();
  tr.poll = request;
  previous?.abort();
  let entries: Entry[];
  try {
    entries = await filesApi.stat(s.m, paths, request.signal);
    if (tr.poll !== request) return;
  } catch (err) {
    if (tr.poll !== request) return;
    throw err;
  } finally {
    if (tr.poll === request) tr.poll = undefined;
  }
  const { m: currentMachine, root, dirs, mtimes } = tr.store.getState();
  if (currentMachine !== m || root !== s.root) return;
  const changed: Array<[string, number]> = [];
  const gone: string[] = [];
  for (const e of entries) {
    if (e.error || dirs[e.path] !== s.dirs[e.path] || tr.listings.has(e.path)) continue;
    if (!e.exists || !e.is_dir) gone.push(e.path);
    else if (mtimes[e.path] !== e.mtime) changed.push([e.path, e.mtime]);
  }
  if (gone.length) {
    inTree(tr, () => {
      dropGoneDirs(gone);
      noteExternalTreeChange();
    });
  }
  if (changed.length) inTree(tr, noteExternalTreeChange);
  await Promise.all(changed.map(([p, mtime]) => inTree(tr, () => loadDir(p, mtime))));
}

attachTreeBridge({
  isExcluded: excluded,
  getTreeOptions: () => {
    const st = useTree.getState();
    return { hidden: st.hidden, exclude: st.exclude };
  },
  onTreeOptionsChange: (fn) =>
    useTree.subscribe((st, prev) => {
      if (st.hidden !== prev.hidden || st.exclude !== prev.exclude) {
        fn({ hidden: st.hidden, exclude: st.exclude }, { hidden: prev.hidden, exclude: prev.exclude });
      }
    }),
  // Any explorer of machine m that listed dir.
  listedNames: (m, dir) => {
    for (const tree of trees.values()) {
      const st = tree.store.getState();
      const entries = st.m === m ? st.dirs[dir]?.entries : undefined;
      if (entries) return entries.map((e) => e.name);
    }
    return [];
  },
});
