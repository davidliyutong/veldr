// The file explorer's tree (docs/features/28-file-explorer.md): the
// machine and root it shows, the directories it has listed and expanded,
// the selection, the filter, the clipboard and the name being edited, and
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

import { create, type StoreApi, type UseBoundStore } from 'zustand';
import { httpCode } from '../../lib/api';
import { listDir, type RemoteStat } from '../../lib/files';
import { baseName, crumbs, folderProblem, join, parentOf, relativePath, within } from '../../lib/paths';
import { readPersistent, writePersistent } from '../../lib/persistentState';
import { loadPref, savePref, useStore } from '../../state/store';
import { localOverridesChanged, onLocalOverridesChanged } from '../../localOverrides';
import { settingValue, useSettings } from '../../settings';
import {
  clearKeepCursor,
  selectAddRange,
  selectAll,
  selectOnly,
  selectRange,
  selectToggle,
  type NavRow,
  type Selection,
} from '../../ui/selection';
import { errorText, filesApi, FilesError, type Entry, type FindMatch } from './api';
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

export interface Clipboard {
  m: string;
  paths: string[];
  cut: boolean;
}

/** Result of the whole-project recursive filename search for the active filter. */
export interface FilterSearch {
  key: string;
  matches?: FindMatch[];
  truncated?: boolean;
  loading?: boolean;
  error?: string;
  errorCode?: string;
}

export interface TreeState {
  m?: string;
  /** The workspace (of machine m) the root was taken for. */
  ws?: string;
  root?: string;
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
  clipboard?: Clipboard;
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
  /** The panel instance it is drawn as (state/panelScope.ts). */
  readonly id: string;
  readonly store: TreeStore;
  readonly reveal: UseBoundStore<StoreApi<RevealRequest>>;
  /** Bumped when it shows another machine: answers to what was asked
   * before are dropped. */
  generation: number;
  filterTimer?: ReturnType<typeof setTimeout>;
  externalFilterTimer?: ReturnType<typeof setTimeout>;
  filterAbort?: AbortController;
  /** The editor's file it revealed last (FilesPanel's auto-reveal). */
  autoRevealed?: string;
}

/** The instance of the sidebar's explorer (state/panelScope.ts SIDEBAR). */
export const SIDEBAR_TREE = 'sidebar';

const trees = new Map<string, Tree>();
const sidebarTree: Tree = { id: SIDEBAR_TREE, store: useTree, reveal: useReveal, generation: 0 };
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
  const store = create<TreeState>(() => ({ ...initialTree(), hidden: sb.hidden, follow: sb.follow, clipboard: sb.clipboard }));
  tree = { id: instance, store, reveal: create<RevealRequest>(() => ({ seq: 0 })), generation: 0 };
  trees.set(instance, tree);
  watchTree(tree);
  for (const [id, t] of trees) {
    if (trees.size <= MAX_PANE_TREES + 1) break;
    if (id === SIDEBAR_TREE || id === instance) continue;
    dropTree(t);
  }
  return tree;
}

/** Forgets an explorer's tree (its pane closed for good, or too many). */
function dropTree(tree: Tree) {
  if (tree.id === SIDEBAR_TREE || trees.get(tree.id) !== tree) return;
  inTree(tree, cancelFilterSearch);
  saveTreeMemory(tree.store.getState());
  tree.generation++;
  trees.delete(tree.id);
  if (cur === tree) cur = sidebarTree;
}

/** Every explorer's tree. */
export const allTrees = (): Tree[] => [...trees.values()];

/** The explorers drawn (their instances, in the order they were), and the
 * one used last (a press or the keyboard in it): the one whose folders the
 * decorations' providers follow (decorations.ts useShownDirs), since they
 * follow one machine's at a time. */
export const useUsedExplorer = create<{ id?: string; mounted: readonly string[] }>(() => ({ mounted: [] }));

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

useSettings.subscribe((st, prev) => {
  if (st.values !== prev.values) {
    const next = fromSettings();
    for (const tree of trees.values()) {
      // A pane's explorer keeps whether it follows: this browser's choice is the sidebar's.
      tree.store.setState(tree === sidebarTree ? next : { ...next, follow: tree.store.getState().follow });
      const now = tree.store.getState();
      if (compileFilter(now.filter, now.filterRegex).active) inTree(tree, () => scheduleFilterSearch(false));
    }
  }
});

// This browser's switch dropped in Settings (overrides.ts): the setting's value again.
onLocalOverridesChanged(() => {
  const { follow, hidden } = fromSettings();
  for (const tree of trees.values()) {
    const now = tree.store.getState();
    const nextFollow = tree === sidebarTree ? follow : now.follow;
    if (now.follow === nextFollow && now.hidden === hidden) continue;
    tree.store.setState({ follow: nextFollow, hidden });
    if (now.hidden !== hidden && compileFilter(now.filter, now.filterRegex).active) inTree(tree, () => scheduleFilterSearch(false));
  }
});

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

/** A folder's entries in order. */
export function sortEntries(entries: readonly RemoteStat[], order: SortOrder = 'default'): RemoteStat[] {
  return [...entries].sort((a, b) => {
    if (order !== 'mixed' && a.is_dir !== b.is_dir) return (a.is_dir ? -1 : 1) * (order === 'filesFirst' ? -1 : 1);
    if (order === 'type' && !a.is_dir && !b.is_dir) {
      const c = collator.compare(extOf(a.name), extOf(b.name));
      if (c) return c;
    }
    if (order === 'modified' && b.mtime !== a.mtime) return b.mtime - a.mtime;
    return collator.compare(a.name, b.name);
  });
}

/** A glob of a name as a regular expression: * any characters, ? one,
 * [abc] or [!abc] one of them or not; a leading **\/ (VS Code's form)
 * matches a name too. Undefined for an empty pattern. */
function globRe(pattern: string): RegExp | undefined {
  const p = pattern.replace(/^(\*\*\/)+/, '');
  if (!p) return undefined;
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') re += '.*';
    else if (c === '?') re += '.';
    else if (c === '[') {
      const end = p.indexOf(']', i + 2);
      if (end < 0) re += '\\[';
      else {
        let body = p.slice(i + 1, end).replace(/\\/g, '\\\\');
        if (body.startsWith('!')) body = '^' + body.slice(1);
        re += `[${body}]`;
        i = end;
      }
    } else re += c.replace(/[.+^${}()|\\\]]/g, '\\$&');
  }
  try {
    return new RegExp(`^${re}$`);
  } catch {
    return undefined;
  }
}

const excluders = new WeakMap<readonly string[], (name: string) => boolean>();

/** Whether a name matches one of the patterns (files.exclude). */
export function excluded(patterns: readonly string[] | undefined, name: string): boolean {
  if (!patterns?.length) return false;
  let test = excluders.get(patterns);
  if (!test) {
    const res = patterns.map(globRe).filter((r): r is RegExp => !!r);
    test = (n: string) => res.some((r) => r.test(n));
    excluders.set(patterns, test);
  }
  return test(name);
}

/** Compiled form of the explorer's filename filter (plain substring or JS RegExp). */
export interface CompiledFilter {
  active: boolean;
  query: string;
  needle: string;
  re?: RegExp;
  matchPath: boolean;
  error?: string;
}

export function compileFilter(filter: string, regex = false): CompiledFilter {
  const query = regex ? filter : filter.trim();
  if (!query) return { active: false, query: '', needle: '', matchPath: false };
  const matchPath = query.includes('/');
  if (!regex) {
    const needle = query.replace(/^\.\//, '').toLowerCase();
    return { active: needle !== '', query, needle, matchPath: needle.includes('/') };
  }
  try {
    return { active: true, query, needle: '', re: new RegExp(query, 'i'), matchPath };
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

/** Character ranges in name matched by the active filter (for highlighting). */
export function filterHighlight(name: string, filter: string, regex = false): Array<[number, number]> | undefined {
  const c = compileFilter(filter, regex);
  if (!c.active || c.error) return undefined;
  if (!regex) {
    const lower = name.toLowerCase();
    const target = c.matchPath ? (c.needle.split('/').filter(Boolean).pop() ?? '') : c.needle;
    if (!target) return undefined;
    const at = lower.indexOf(target);
    return at < 0 ? undefined : [[at, at + target.length]];
  }
  const ranges: Array<[number, number]> = [];
  let g: RegExp;
  try {
    g = new RegExp(c.query, 'gi');
  } catch {
    return undefined;
  }
  let m: RegExpExecArray | null;
  while ((m = g.exec(name)) !== null && ranges.length < 64) {
    if (m[0].length === 0) {
      if (g.lastIndex >= name.length) break;
      g.lastIndex++;
      continue;
    }
    ranges.push([m.index, m.index + m[0].length]);
  }
  return ranges.length ? ranges : undefined;
}

/** Stable cache key for whole-project recursive filter results. */
export function filterSearchKey(
  s: Pick<TreeState, 'root' | 'filter' | 'hidden' | 'exclude'> & Partial<Pick<TreeState, 'm' | 'filterRegex'>>,
): string {
  return `${s.m ?? ''}\0${s.root ?? ''}\0${s.filterRegex ? '1' : '0'}\0${s.hidden ? '1' : '0'}\0${(s.exclude ?? []).join('\x1f')}\0${s.filter}`;
}

/** The tree's rows: the root's entries and those of the expanded
 * directories below it, in the order set, without hidden files unless
 * shown and without the names excluded. A filter searches across the whole
 * project (when recursive matches are loaded) or falls back to listed
 * folders, keeping matching files/folders and auto-expanding their ancestors. */
export function treeRows(
  s: Pick<TreeState, 'root' | 'dirs' | 'expanded' | 'hidden' | 'filter' | 'edit' | 'exclude' | 'sort'> &
    Partial<Pick<TreeState, 'm' | 'filterRegex' | 'filterSearch'>>,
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
    const ensure = (parent: string, name: string, isDir: boolean) => {
      let map = children.get(parent);
      if (!map) {
        map = new Map();
        children.set(parent, map);
      }
      const existing = map.get(name);
      if (existing) {
        if (isDir && !existing.is_dir) existing.is_dir = true;
        return;
      }
      const loaded = s.dirs[parent]?.entries?.find((e) => e.name === name);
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

const treeMemory = new Map<string, TreeMemory>();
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

/** The roots kept, the one shown last at the end (MAX_TREE_MEMORY of them);
 * read from the browser's storage when first needed. */
let kept: Map<string, KeptTree> | undefined;
let keptTimer: ReturnType<typeof setTimeout> | undefined;

function keptTrees(): Map<string, KeptTree> {
  if (kept) return kept;
  kept = new Map();
  const raw = readPersistent<unknown>(KEPT_KEY, []);
  for (const e of Array.isArray(raw) ? raw : []) {
    if (!Array.isArray(e) || typeof e[0] !== 'string' || typeof e[1] !== 'object' || !e[1]) continue;
    const v = e[1] as Partial<KeptTree>;
    const expanded = Array.isArray(v.expanded) ? v.expanded.filter((p): p is string => typeof p === 'string') : [];
    kept.set(e[0], { expanded: expanded.slice(-MAX_KEPT_EXPANDED), scrollTop: Math.max(0, Number(v.scrollTop) || 0) });
  }
  while (kept.size > MAX_TREE_MEMORY) kept.delete(kept.keys().next().value!);
  return kept;
}

/** Writes what is kept now (a page going away; tests). */
export function flushKeptTrees() {
  if (keptTimer !== undefined) clearTimeout(keptTimer);
  keptTimer = undefined;
  if (kept) writePersistent(KEPT_KEY, [...kept]);
}

/** Forgets this page's memory of the trees as a reload does, after
 * writing what the browser keeps (tests). */
export function forgetPageTreeMemory() {
  flushKeptTrees();
  treeMemory.clear();
  kept = undefined;
}

function keepTree(k: string, mem: TreeMemory) {
  const all = keptTrees();
  all.delete(k);
  all.set(k, { expanded: Object.keys(mem.expanded).slice(-MAX_KEPT_EXPANDED), scrollTop: mem.scrollTop });
  while (all.size > MAX_TREE_MEMORY) all.delete(all.keys().next().value!);
  keptTimer ??= setTimeout(flushKeptTrees, KEPT_WRITE_MS);
}

/** A root's memory: this page's, else what the browser kept of it. */
function memoryOf(k: string): TreeMemory | undefined {
  const mem = treeMemory.get(k);
  if (mem) return mem;
  const k2 = keptTrees().get(k);
  return (
    k2 && { expanded: Object.fromEntries(k2.expanded.map((p) => [p, true as const])), selection: [], filter: '', scrollTop: k2.scrollTop }
  );
}

// What the trees show now is kept too, as a root switch keeps it.
if (typeof window !== 'undefined')
  window.addEventListener('pagehide', () => {
    for (const tree of trees.values()) saveTreeMemory(tree.store.getState());
    flushKeptTrees();
  });

const ROOTS_KEY = 'files.lastRoot';

/** The root machine m's tree showed last in this browser, which it shows
 * again when it does not follow the focused terminal (FilesPanel.tsx
 * rootFor), after another machine and after a reload. */
export function lastRoot(m: string): string | undefined {
  const all = readPersistent<unknown>(ROOTS_KEY, {});
  const root = all && typeof all === 'object' ? (all as Record<string, unknown>)[m] : undefined;
  return typeof root === 'string' && root.startsWith('/') ? root : undefined;
}

/** Keeps root as machine m's last, dropping machines the hub no longer
 * has (none while it has told no machines yet). */
function keepRoot(m: string, root: string) {
  const raw = readPersistent<unknown>(ROOTS_KEY, {});
  const all: Record<string, string> = { ...(raw && typeof raw === 'object' ? (raw as Record<string, string>) : {}), [m]: root };
  const known = useStore.getState().machines;
  if (Object.keys(known).length) for (const k of Object.keys(all)) if (!(k in known)) delete all[k];
  writePersistent(ROOTS_KEY, all);
}

export const getLastAutoRevealed = () => cur.autoRevealed;
export const setLastAutoRevealed = (key: string | undefined) => {
  cur.autoRevealed = key;
};

export function requestReveal(path: string) {
  cur.reveal.setState((r) => ({ path, seq: r.seq + 1 }));
}

function putMemory(m: string, root: string, mem: TreeMemory) {
  const k = memKey(m, root);
  treeMemory.delete(k);
  treeMemory.set(k, mem);
  while (treeMemory.size > MAX_TREE_MEMORY) treeMemory.delete(treeMemory.keys().next().value!);
  keepTree(k, mem);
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
  const s = treeState();
  const same = s.m === m && s.root === root;
  const prev = memoryOf(memKey(m, root));
  putMemory(m, root, {
    expanded: same ? Object.fromEntries(Object.entries(s.expanded).filter(([p]) => within(p, root))) : (prev?.expanded ?? {}),
    selection: same ? [...s.selection] : (prev?.selection ?? []),
    cursor: same ? s.cursor : prev?.cursor,
    anchor: same ? s.anchor : prev?.anchor,
    filter: same ? s.filter : (prev?.filter ?? ''),
    filterRegex: same ? s.filterRegex : prev?.filterRegex,
    scrollTop,
  });
}

/** Debounce delay before querying the machine for whole-project filename matches. */
export const FILTER_SEARCH_MS = 150;
/** Maximum matches fetched for the explorer's whole-project filename filter. */
export const FILTER_FIND_LIMIT = 500;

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
      const res = await filesApi.find(
        m,
        {
          dir: root,
          query: compiled.query,
          match: 'name',
          regex: s.filterRegex,
          hidden: s.hidden,
          exclude: s.exclude,
          limit: FILTER_FIND_LIMIT,
        },
        ac.signal,
      );
      if (ac.signal.aborted || gen !== tr.generation) return;
      if (filterSearchKey(tr.store.getState()) !== key) return;
      put({ filterSearch: { key, matches: res.matches, truncated: res.truncated, loading: false } });
    } catch (e) {
      if (ac.signal.aborted || gen !== tr.generation) return;
      if (filterSearchKey(tr.store.getState()) !== key) return;
      if (e instanceof FilesError) {
        // Older agents without /find fall back silently to already-listed folders.
        if (e.code === 'unknown_plugin' || e.code === 'plugin_disabled' || e.code === httpCode(404)) {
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
  cancelFilterSearch();
  treeMemory.clear();
  if (keptTimer !== undefined) clearTimeout(keptTimer);
  keptTimer = undefined;
  kept = undefined;
  writePersistent(KEPT_KEY, undefined);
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

/** Shows machine m's tree rooted at root, taken for its workspace ws (the
 * one recorded before on the same machine when not given); another machine
 * starts afresh unless visited before. UI state (expanded directories,
 * selection, cursor, anchor, filter, scroll) is remembered per (m, root)
 * across switches, the expanded directories and the scroll also across
 * reloads (KeptTree). */
export function showRoot(m: string, root: string, ws?: string) {
  const s = treeState();
  const place = ws ?? (s.m === m ? s.ws : undefined);
  if (s.m === m && s.root === root) {
    if (s.ws !== place) set({ ws: place });
    return;
  }
  saveTreeMemory(s);
  keepRoot(m, root);
  // This page's memory of the root, else what the browser kept of it
  // (after a reload).
  const mem = memoryOf(memKey(m, root));
  if (mem) putMemory(m, root, mem);
  if (s.m !== m) {
    cur.generation++;
    set({
      m,
      ws: place,
      root,
      dirs: {},
      mtimes: {},
      expanded: mem ? { ...mem.expanded } : {},
      selection: mem ? [...mem.selection] : [],
      cursor: mem?.cursor,
      anchor: mem?.anchor,
      filter: mem?.filter ?? '',
      filterRegex: mem?.filterRegex ?? false,
      filterSearch: undefined,
      edit: undefined,
    });
  } else {
    set((st) => {
      const p = pruned(st, root);
      const merged = mem ? { ...p.expanded, ...mem.expanded } : p.expanded;
      const expanded = Object.keys(merged).length > MAX_EXPANDED ? pruned({ ...st, expanded: merged }, root).expanded : merged;
      return {
        ws: place,
        root,
        ...p,
        expanded,
        selection: mem ? [...mem.selection] : [],
        cursor: mem?.cursor,
        anchor: mem?.anchor,
        filter: mem ? mem.filter : '',
        filterRegex: mem?.filterRegex ?? false,
        filterSearch: undefined,
        edit: undefined,
      };
    });
  }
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
  const { m } = tr.store.getState();
  if (!m) return;
  const gen = tr.generation;
  const put = (p: (s: TreeState) => Partial<TreeState>) => tr.store.setState(p);
  put((s) => ({ dirs: { ...s.dirs, [path]: { ...s.dirs[path], loading: true } } }));
  const wanted = (s: TreeState) => gen === tr.generation && !!s.root && within(path, s.root);
  try {
    const { dir, entries } = await listDir(m, path);
    const recordedMtime = mtime ?? (typeof dir?.mtime === 'number' ? dir.mtime : undefined);
    put((s) => {
      if (!wanted(s)) return {};
      const dirs = { ...s.dirs, [path]: { entries } };
      const folders = new Set(entries.filter((e) => e.is_dir || (e as { is_link?: boolean }).is_link).map((e) => e.name));
      const gone = Object.keys(s.expanded).filter((p) => p !== path && parentOf(p) === path && !folders.has(baseName(p)));
      const expanded = gone.length ? forget(s.expanded, gone) : s.expanded;
      return recordedMtime === undefined ? { dirs, expanded } : { dirs, expanded, mtimes: { ...s.mtimes, [path]: recordedMtime } };
    });
  } catch (e) {
    const error = errorText(e);
    const problem = folderProblem(e);
    put((s) => {
      if (!wanted(s)) return {};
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
  }
}

/** The expanded folders without these and those below them. */
function forget(expanded: Record<string, true>, gone: readonly string[]): Record<string, true> {
  return Object.fromEntries(Object.entries(expanded).filter(([p]) => !gone.some((g) => within(p, g))));
}

/** Drops gone directories from the tree state (and sets not_found if root disappeared). */
function dropGoneDirs(gone: readonly string[]) {
  if (!gone.length) return;
  set((st) => {
    const dirs = { ...st.dirs };
    const mtimes = { ...st.mtimes };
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
  const sync = () => {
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
  sync();
  const unsubscribe = tr.store.subscribe(sync);
  // If the panel was reopened with an active recursive filter, revalidate matches quietly.
  const init = tr.store.getState();
  if (init.m && init.root && init.filterSearch && compileFilter(init.filter, init.filterRegex).active) {
    inTree(tr, () => scheduleFilterSearch(false));
  }
  return () => {
    unsubscribe();
    for (const off of following.values()) off();
    following.clear();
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
    if (compileFilter(s.filter, s.filterRegex).active) inTree(tree, () => scheduleFilterSearch(false));
  }
}

export function setFilter(filter: string) {
  set({ filter });
  scheduleFilterSearch(true);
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

/** What was cut or copied, the same in every explorer: it is pasted in
 * any of its machine's. */
export function setClipboard(clipboard: Clipboard | undefined) {
  for (const tree of trees.values()) tree.store.setState({ clipboard });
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
  const gen = tr.generation;
  const entries: Entry[] = await filesApi.stat(s.m, paths);
  if (gen !== tr.generation) return;
  const { mtimes } = tr.store.getState();
  const changed: Array<[string, number]> = [];
  const gone: string[] = [];
  for (const e of entries) {
    if (e.error) continue;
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
