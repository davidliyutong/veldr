// @state project-search | Machine, folder and search options | changed files or replacement query | rescan the selected target | drop superseded results | Project files
// Project Search's state, kept while its panel is away: the query and its
// options (also across reloads, in this browser), the folder chosen to
// search (else the panel follows the focused pane's), the last result, and
// which files are collapsed. One search runs
// at a time: a new one cancels the one in flight (the machine stops it).
import { mainWindow } from '@workspace/ui/window';
import { create } from 'zustand';
import { actions } from '@host/workspace';
import { localOverridesChanged, registerLocalOverride } from '@host/localOverrides';
import { readOwner } from '@host/listReader';
import { readPersistent, restoreRecord, writePersistent } from '@workspace/ui/persistentState';
import { settingValue, useSettings } from '@host/settings';
import { bindService, FileDecorationsService, type PluginContext } from '@host/services';
import { errorText, search, type SearchParams, type SearchResult } from './api';
import { paramsKey } from './model';

export const RESPECT_IGNORE_SETTING = 'search.respectIgnoreFiles';
export const MAX_HISTORY = 30;
/** Debounce delay before persisting search panel state to localStorage. */
export const PERSIST_DEBOUNCE_MS = 400;

const defaultNoIgnore = () => settingValue(RESPECT_IGNORE_SETTING) === false;

export interface SearchState {
  query: string;
  regex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  noIgnore: boolean;
  include: string;
  exclude: string;
  /** The include and exclude fields are shown. */
  details: boolean;
  /** The folder the user chose on machine m; without one the panel
   * searches the folder it follows. */
  scope?: { m: string; dir: string };
  /** The last search's result, of machine m with the key of its params. */
  result?: { m: string; dir?: string; key: string; noIgnore?: boolean; data: SearchResult };
  /** Set when files under the last searched directory changed on disk since `result` was read. */
  stale?: boolean;
  error?: string;
  /** A search is in flight. */
  busy: boolean;
  /** Files (relative paths) collapsed. */
  collapsed: Record<string, boolean>;
  /** The keyboard's row. */
  cursor?: string;
  /** Recent non-empty queries, newest first (kept in this browser). */
  history: string[];
}

/** What this browser keeps of the panel across reloads: the last query,
 * query history and options (the ignore files' switch is a setting's). */
const KEPT = 'search.panel';
const KEPT_FIELDS = ['query', 'regex', 'caseSensitive', 'wholeWord', 'include', 'exclude', 'details', 'history'] as const;
type Kept = Pick<SearchState, (typeof KEPT_FIELDS)[number]>;

/** The kept fields that have the type they should; none of a value another
 * version wrote otherwise. */
function keptState(): Partial<Kept> {
  const v = restoreRecord(readPersistent(KEPT, {}));
  const out: Record<string, unknown> = {};
  for (const k of KEPT_FIELDS) {
    if (k === 'history') {
      if (Array.isArray(v[k])) {
        out[k] = v[k].filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, MAX_HISTORY);
      }
      continue;
    }
    const want = k === 'query' || k === 'include' || k === 'exclude' ? 'string' : 'boolean';
    if (typeof v[k] === want) out[k] = v[k];
  }
  return out as Partial<Kept>;
}

export const useSearch = create<SearchState>(() => ({
  query: '',
  regex: false,
  caseSensitive: false,
  wholeWord: false,
  noIgnore: defaultNoIgnore(),
  include: '',
  exclude: '',
  details: false,
  busy: false,
  collapsed: {},
  history: [],
  ...keptState(),
}));

export const setSearch = (patch: Partial<SearchState>) => useSearch.setState(patch);

/** Records a non-empty query at the front of history (deduplicated, bounded). */
function withQuery(history: string[], query: string) {
  const trimmed = query.trim();
  if (!trimmed || history[0] === trimmed) return history;
  return [trimmed, ...history.filter((x) => x !== trimmed)].slice(0, MAX_HISTORY);
}

export function pushHistory(query: string): void {
  useSearch.setState((s) => {
    const history = withQuery(s.history, query);
    return history === s.history ? s : { history };
  });
}

/** The params of a search of dir with the panel's query and options. */
export function paramsFor(dir: string, s: SearchState = useSearch.getState()): SearchParams {
  const p: SearchParams = { dir, query: s.query };
  if (s.regex) p.regex = true;
  if (s.caseSensitive) p.caseSensitive = true;
  if (s.wholeWord) p.wholeWord = true;
  if (s.noIgnore) p.noIgnore = true;
  if (s.include.trim()) p.include = s.include.trim();
  if (s.exclude.trim()) p.exclude = s.exclude.trim();
  return p;
}

type Query = { m: string; dir: string; key: string; params: SearchParams };
const searches = readOwner(
  ({ m, params }: Query, signal) => {
    setSearch({ busy: true, stale: false });
    signal.throwIfAborted();
    return search(m, params, signal);
  },
  (data, { m, dir, key, params }) => {
    // Publish history and matches together. File activity during the read
    // has already marked the result stale and must survive this update.
    useSearch.setState((s) => ({
      history: withQuery(s.history, params.query),
      result: { m, dir, key, noIgnore: !!params.noIgnore, data },
      error: undefined,
      busy: false,
      ...(s.result?.key === key ? {} : { collapsed: {}, cursor: undefined }),
    }));
  },
  (e) => setSearch({ result: undefined, error: errorText(e), busy: false }),
);

let ignoreDefault = defaultNoIgnore();
let activePersistFlush: (() => void) | undefined;

/** Flushes any pending debounced search panel persistence write immediately. */
export function flushSearchPersistence(): void {
  activePersistFlush?.();
}

export function bindSearch(ctx: PluginContext) {
  const { signal } = ctx;
  if (ignoreDefault !== defaultNoIgnore()) {
    ignoreDefault = defaultNoIgnore();
    setSearch({ noIgnore: ignoreDefault });
  }
  let persistTimer: ReturnType<typeof setTimeout> | undefined;
  let persistDirty = false;
  const flushPersist = () => {
    if (persistTimer !== undefined) {
      clearTimeout(persistTimer);
      persistTimer = undefined;
    }
    if (!persistDirty) return;
    persistDirty = false;
    const s = useSearch.getState();
    writePersistent(KEPT, Object.fromEntries(KEPT_FIELDS.map((k) => [k, s[k]])));
  };
  activePersistFlush = flushPersist;
  ctx.onDeactivate(
    useSearch.subscribe((s, prev) => {
      if (!KEPT_FIELDS.some((k) => s[k] !== prev[k])) return;
      persistDirty = true;
      if (persistTimer !== undefined) clearTimeout(persistTimer);
      persistTimer = setTimeout(flushPersist, PERSIST_DEBOUNCE_MS);
    }),
  );
  const win = mainWindow();
  win?.addEventListener('pagehide', flushPersist);
  ctx.onDeactivate(() => {
    win?.removeEventListener('pagehide', flushPersist);
    flushPersist();
    if (activePersistFlush === flushPersist) activePersistFlush = undefined;
  });

  ctx.onDeactivate(
    useSettings.subscribe((st, prev) => {
      const next = st.values[RESPECT_IGNORE_SETTING]?.value === false;
      const was = prev.values[RESPECT_IGNORE_SETTING]?.value === false;
      if (next !== was) {
        ignoreDefault = next;
        setSearch({ noIgnore: next });
      }
    }),
  );

  // The panel's button sets the setting over in this window: its row in
  // Settings says so, with a way back (localOverrides.ts).
  ctx.onDeactivate(
    registerLocalOverride({
      key: RESPECT_IGNORE_SETTING,
      value: () => (useSearch.getState().noIgnore !== defaultNoIgnore() ? !useSearch.getState().noIgnore : undefined),
      reset: () => setSearch({ noIgnore: defaultNoIgnore() }),
    }),
  );
  ctx.onDeactivate(
    useSearch.subscribe((s, prev) => {
      if (s.noIgnore !== prev.noIgnore) localOverridesChanged();
    }),
  );

  bindService(ctx, FileDecorationsService, (dec, owned) => {
    if (!dec.onFileActivity) return;
    owned.addFn(
      dec.onFileActivity((m, path) => {
        if (owned.isDisposed) return;
        const s = useSearch.getState();
        const inflight = searches.current('panel');
        const searchedDir = inflight?.dir ?? s.result?.dir ?? s.result?.data.dir;
        if (!s.query || !searchedDir || (inflight?.m ?? s.result?.m) !== m || s.stale) return;
        if (withinSearchDir(path, searchedDir) || withinSearchDir(searchedDir, path)) {
          setSearch({ stale: true });
        }
      }),
    );
  });
  searches.bind(signal, () => setSearch({ result: undefined, busy: false, error: undefined, cursor: undefined, stale: false }));
}

/** Searches dir of machine m with the panel's query: an empty query
 * clears the result; the search shown already (or in flight) is not run
 * again unless force. */
export async function runSearch(m: string, dir: string, force = false): Promise<void> {
  const s = useSearch.getState();
  if (!s.query) {
    searches.reset();
    setSearch({ result: undefined, stale: false, error: undefined, busy: false, cursor: undefined });
    return;
  }
  const p = paramsFor(dir, s);
  const key = paramsKey(m, p);
  const inflight = searches.current('panel');
  if (!force && !s.stale && (inflight?.key === key || (!inflight && s.result?.key === key && !s.error))) return;
  await searches.load('panel', { m, dir, key, params: p }, 'replace').catch(() => {});
}

/** Dismiss: a file, or one of its lines, out of the result shown (as VS
 * Code's), its matches taken off the count; the next search shows it
 * again. A file without lines left goes too. */
export function dismissResult(path: string, index?: number) {
  const r = useSearch.getState().result;
  if (!r) return;
  let removed = 0;
  const files = r.data.files.flatMap((f) => {
    if (f.path !== path) return [f];
    const gone = index === undefined ? f.matches : f.matches.filter((_, i) => i === index);
    removed += gone.reduce((n, x) => n + Math.max(1, x.ranges.length), 0);
    const matches = index === undefined ? [] : f.matches.filter((_, i) => i !== index);
    return matches.length ? [{ ...f, matches }] : [];
  });
  setSearch({ result: { ...r, data: { ...r.data, files, matchCount: Math.max(0, r.data.matchCount - removed) } } });
}

/** Cancels the search in flight. */
export function cancelSearch() {
  searches.reset();
  setSearch({ busy: false });
}

/** Opens a file at a line and column as a path found in a pane does
 * (actions.openPath): in the file explorer's own preview editor by default,
 * in VS Code when files.openLinks says so, else in Quick Look. */
export function openMatch(m: string, path: string, line?: number, col?: number) {
  return actions.openPath(m, path, { line, col });
}

const withinSearchDir = (p: string, dir: string) => p === dir || p.startsWith(dir === '/' ? '/' : dir + '/');
