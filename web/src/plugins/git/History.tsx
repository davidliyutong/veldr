// The Git panel's history, docked at the bottom of the panel as VS Code's
// Source Control Graph: a header that stays at the bottom while the
// history is collapsed and, expanded, a list that grows upward from it
// (its height dragged by the header's top edge, kept per browser). The
// list is every commit of the repository's branches, newest first, with
// the graph's lanes and the branches and tags at each commit, loaded a
// page at a time as it scrolls; only the rows in view are drawn. A click
// shows a commit's files under it (a file opens its diff), the context
// menu copies the hash or opens the graph pane there.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, GitGraph, Tag as TagIcon } from 'lucide-react';
import { openMenu } from '../../contextMenu';
import { t } from '../../i18n';
import { useSize } from '../../lib/sizes';
import { useScrollView, visibleRange } from '../../lib/windowed';
import { useSectionOpen } from '../../components/tree';
import { gitApi, errorText, GitError, type Change, type Commit, type Ref } from './api';
import { appendCommits, layoutGraph, newPaging, type Paging } from './graph';
import { GraphCell, laneColor } from './GraphCell';
import { ago, badgesOf, folderOf, leafName, letterColor, type Badge } from './shared';
import { FileIcon } from '../../fileIcons';
import { copy, openDiff, openGraph, short } from './ops';
import { panelMemory, useKept } from './memory';
import { DragClass } from '../../drag';

/** The commits of a page. */
export const PAGE = 200;
/** The most commits the first page reads again (the machine's largest page). */
const MAX_RELOAD = 1000;
/** A lane's width in pixels. */
const LANE = 12;
const HEIGHT_KEY = 'git.historyHeight';
/** Where earlier versions kept whether the history is open: the default
 * of its section's state (section.git.history). */
const OPEN_KEY = 'git.historyOpen';
/** Persisted branch scope ('all' | 'current') and remote-tracking toggle. */
export const HISTORY_SCOPE_KEY = 'git.historyScope';
export const HISTORY_REMOTES_KEY = 'git.historyRemotes';

export type HistoryScope = 'all' | 'current';

/** Remembers which filter produced each repository's cached panelMemory.history
 * so changing scope while unmounted never flashes commits from another scope. */
const memoryFilter = new Map<string, string>();

function loadScope(): HistoryScope {
  return stored<unknown>(HISTORY_SCOPE_KEY, 'all') === 'current' ? 'current' : 'all';
}

function loadRemotes(): boolean {
  const v = stored<unknown>(HISTORY_REMOTES_KEY, true);
  return typeof v === 'boolean' ? v : true;
}

function stored<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
}
function store(key: string, v: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* per browser only */
  }
}

type Line =
  | { kind: 'commit'; i: number }
  | { kind: 'file'; i: number; f: Change; hash: string; multi: boolean }
  | { kind: 'note'; i: number; text: string };

/** version is the repository's refs version (state.ts): the list is read
 * again when it moves. */
export function History({ m, root, version, branch, head }: { m: string; root: string; version: number; branch?: string; head?: string }) {
  const rowH = useSize('row');
  // Kept as the panel's sections are (components/tree useSectionOpen).
  const [open, setOpen] = useSectionOpen('git.history', stored(OPEN_KEY, true));
  const [height, setHeight] = useState(() => stored<number | undefined>(HEIGHT_KEY, undefined));
  const [scope, setScope] = useState<HistoryScope>(loadScope);
  const [remotes, setRemotes] = useState<boolean>(loadRemotes);
  const logScopeKey = `${m}\u0000${root}\u0000${scope}\u0000${scope === 'all' ? remotes : ''}`;
  // The list, the commit opened and the scroll position are kept while the
  // panel is away (memory.ts): shown again at once if the filter matches, then
  // read again.
  const mem = panelMemory(m, root);
  const memMatches = memoryFilter.get(`${m}\u0000${root}`) === logScopeKey;
  const [commits, setCommits] = useState<Commit[]>(() => (memMatches ? (mem.history?.commits ?? []) : []));
  const [refs, setRefs] = useState<Ref[]>(() => (memMatches ? (mem.history?.refs ?? []) : []));
  const [more, setMore] = useState(() => (memMatches ? (mem.history?.more ?? false) : false));
  const [loaded, setLoaded] = useState(() => memMatches && !!mem.history);
  const [error, setError] = useState<string>();
  const [expanded, setExpanded] = useKept(m, root, 'opened');
  const [files, setFiles] = useState<{ hash: string; files?: Change[]; error?: string } | undefined>(() =>
    mem.openedFiles && mem.openedFiles.hash === expanded ? mem.openedFiles : undefined,
  );
  const scroll = useScrollView(0, rowH, 10);
  const list = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLElement>(null);
  // The list's paging, replaced when the first page is read again: an
  // answer for an earlier one is dropped. The list kept is read again as
  // long as it was when the filter stayed the same.
  const page = useRef<Paging>({ ...newPaging(), next: memMatches ? (mem.history?.commits.length ?? 0) : 0 });
  const prevLogScope = useRef(logScopeKey);
  useEffect(() => {
    memoryFilter.set(`${m}\u0000${root}`, logScopeKey);
    panelMemory(m, root).history = { commits, refs, more };
  }, [m, root, logScopeKey, commits, refs, more]);

  const updateScope = (next: HistoryScope) => {
    setScope(next);
    store(HISTORY_SCOPE_KEY, next);
  };
  const updateRemotes = (next: boolean) => {
    setRemotes(next);
    store(HISTORY_REMOTES_KEY, next);
  };

  // The first page (as many commits as were loaded, up to MAX_RELOAD, when
  // refreshing the same filter; fresh PAGE when the filter changed), again
  // whenever the refs or filter changed.
  const pageAbort = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    if (!open) return;
    pageAbort.current?.abort();
    const ac = new AbortController();
    pageAbort.current = ac;
    const sameScope = prevLogScope.current === logScopeKey;
    prevLogScope.current = logScopeKey;
    if (!sameScope) {
      panelMemory(m, root).historyScroll = 0;
      if (list.current) list.current.scrollTop = 0;
    }
    const pg = newPaging();
    const limit = sameScope ? Math.min(MAX_RELOAD, Math.max(PAGE, page.current.next)) : PAGE;
    page.current = pg;
    const logOpts = scope === 'current' ? { limit, branches: ['HEAD'], signal: ac.signal } : { limit, remotes, signal: ac.signal };
    gitApi
      .log(m, root, logOpts)
      .then((l) => {
        if (page.current !== pg || ac.signal.aborted) return;
        pg.next = l.commits.length;
        pg.ready = true;
        setCommits(l.commits);
        setRefs(l.refs ?? []);
        setMore(l.more);
        setLoaded(true);
        setError(undefined);
      })
      .catch((e) => {
        if (page.current !== pg || ac.signal.aborted) return;
        // On an unborn branch, HEAD points to no commit yet: show an empty list cleanly.
        if (scope === 'current' && e instanceof GitError && e.code === 'bad_ref') {
          pg.next = 0;
          pg.ready = true;
          setCommits([]);
          setRefs([]);
          setMore(false);
          setLoaded(true);
          setError(undefined);
          return;
        }
        setError(errorText(e));
      });
    return () => ac.abort();
    // scope and remotes (when scope === 'all') are captured in logScopeKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m, root, version, open, logScopeKey]);

  const loadMore = async () => {
    const pg = page.current;
    if (!more || !pg.ready || pg.loading || pg.failed) return;
    pg.loading = true;
    const signal = pageAbort.current?.signal;
    const logOpts =
      scope === 'current' ? { skip: pg.next, limit: PAGE, branches: ['HEAD'], signal } : { skip: pg.next, limit: PAGE, remotes, signal };
    try {
      const l = await gitApi.log(m, root, logOpts);
      if (page.current !== pg || signal?.aborted) return;
      pg.next += l.commits.length;
      setCommits((c) => appendCommits(c, l.commits));
      setMore(l.more && l.commits.length > 0);
    } catch (e) {
      if (page.current !== pg || signal?.aborted) return;
      // Not asked again until the list is read again.
      pg.failed = true;
      setError(errorText(e));
    } finally {
      pg.loading = false;
    }
  };

  // A commit's files, under it (a commit never changes: those kept are
  // shown again).
  useEffect(() => {
    if (!expanded) return setFiles(undefined);
    const kept = panelMemory(m, root).openedFiles;
    if (kept?.hash === expanded) return setFiles(kept);
    const ac = new AbortController();
    setFiles({ hash: expanded });
    gitApi
      .show(m, root, expanded, { signal: ac.signal })
      .then((s) => {
        if (ac.signal.aborted) return;
        panelMemory(m, root).openedFiles = { hash: expanded, files: s.files };
        setFiles({ hash: expanded, files: s.files });
      })
      .catch((e) => !ac.signal.aborted && setFiles({ hash: expanded, error: errorText(e) }));
    return () => {
      ac.abort();
    };
  }, [m, root, expanded]);

  const graph = useMemo(() => layoutGraph(commits), [commits]);
  const badges = useMemo(() => badgesOf(refs, branch, head, remotes), [refs, branch, head, remotes]);
  const lines = useMemo(() => {
    const out: Line[] = [];
    commits.forEach((c, i) => {
      out.push({ kind: 'commit', i });
      if (c.hash !== expanded) return;
      if (files?.error) out.push({ kind: 'note', i, text: files.error });
      else if (!files?.files) out.push({ kind: 'note', i, text: t('git.loading') });
      else for (const f of files.files) out.push({ kind: 'file', i, f, hash: c.hash, multi: c.parents.length > 1 });
    });
    return out;
  }, [commits, expanded, files]);

  const setList = useCallback(
    (el: HTMLDivElement | null) => {
      list.current = el;
      // Where the list was scrolled to when it was last shown.
      if (el) el.scrollTop = panelMemory(m, root).historyScroll;
      scroll.ref(el);
    },
    [m, root, scroll.ref],
  );
  useEffect(() => {
    if (more && scroll.top + scroll.height > lines.length * rowH - 20 * rowH) void loadMore();
  });

  const toggle = () => {
    setOpen(!open);
  };

  // The header's top edge sets the height; far down, it collapses.
  const resize = (ev: React.PointerEvent) => {
    if (ev.button !== 0 || !open) return;
    ev.preventDefault();
    const panel = section.current?.parentElement;
    const start = ev.clientY;
    const startH = list.current?.parentElement?.clientHeight ?? 0;
    const max = (panel?.clientHeight ?? 600) - 4 * rowH;
    let h = startH;
    document.body.classList.add(DragClass.ResizingRow);
    const move = (e: PointerEvent) => {
      h = Math.max(2 * rowH, Math.min(max, startH - (e.clientY - start)));
      setHeight(h);
    };
    const up = () => {
      document.body.classList.remove(DragClass.ResizingRow);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      store(HEIGHT_KEY, h);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const [first, last] = visibleRange(lines.length, rowH, scroll.top, scroll.height || 600, 10);
  // The lanes as wide as the rows drawn need, not the whole history.
  let lanes = 1;
  for (let k = first; k < last; k++) {
    const l = lines[k];
    if (l.kind === 'commit') lanes = Math.max(lanes, graph.rows[l.i]?.width ?? 1);
  }

  const commitRow = (c: Commit, i: number, top: number) => {
    const row = graph.rows[i];
    const b = badges.get(c.hash) ?? [];
    const isOpen = c.hash === expanded;
    return (
      <div
        key={c.hash}
        className={`git-history-row ${isOpen ? 'open' : ''}`}
        style={{ top, height: rowH }}
        title={`${short(c.hash)} · ${c.author} · ${new Date(c.date * 1000).toLocaleString()}\n${c.subject}`}
        onClick={() => setExpanded(isOpen ? undefined : c.hash)}
        onContextMenu={(e) => {
          e.preventDefault();
          openMenu(e, [
            { label: t('git.graph.copyHash'), run: () => copy(c.hash) },
            { label: t('git.openGraph'), run: () => void openGraph(m, root) },
          ]);
        }}
      >
        <GraphCell row={row} width={lanes} height={rowH} lane={LANE} kind={c.hash === head ? 'head' : 'commit'} />
        <span className="git-history-subject ellipsis">{c.subject}</span>
        {b.slice(0, 2).map((x) => (
          <RefBadge key={x.kind + x.name} b={x} color={laneColor(row?.color ?? 0)} />
        ))}
        {b.length > 2 && <span className="tag">+{b.length - 2}</span>}
        <span className="git-history-meta">{ago(c.date)}</span>
      </div>
    );
  };

  const fileRow = (l: Extract<Line, { kind: 'file' }>, top: number) => {
    const f = l.f;
    return (
      <div
        key={`${l.hash}:${f.path}`}
        className="git-history-file"
        style={{ top, height: rowH }}
        title={f.orig ? `${f.orig} → ${f.path}` : f.path}
        onClick={() =>
          void openDiff(m, { repo: root, path: f.path, orig: f.orig, mode: 'commit', rev: l.hash, parent: l.multi ? 1 : undefined })
        }
      >
        <GraphCell row={graph.rows[l.i]} width={lanes} height={rowH} lane={LANE} through />
        <FileIcon name={leafName(f.path)} kind="file" />
        <span className={`ellipsis${f.status === 'D' ? ' git-deleted' : ''}`} style={{ color: letterColor(f.status) }}>
          {leafName(f.path)}
        </span>
        <span className="git-path ellipsis muted">{folderOf(f.path)}</span>
        <span className="spacer" />
        {!f.binary && (
          <span className="git-stat">
            <span className="add">+{f.added}</span> <span className="del">−{f.deleted}</span>
          </span>
        )}
        <span className="git-letter" style={{ color: letterColor(f.status) }}>
          {f.status}
        </span>
      </div>
    );
  };

  return (
    <section ref={section} className={`git-history ${open ? 'open' : ''}`} aria-label={t('git.group.recent')}>
      <div className="section-head git-history-head" onClick={toggle}>
        <div className="git-history-resizer" onPointerDown={resize} onClick={(e) => e.stopPropagation()} />
        {open ? <ChevronDown /> : <ChevronRight />}
        <span className="ellipsis">{t('git.group.recent')}</span>
        <span className="section-actions" onClick={(e) => e.stopPropagation()}>
          <button className="icon sm" title={t('git.openGraph')} aria-label={t('git.openGraph')} onClick={() => void openGraph(m, root)}>
            <GitGraph />
          </button>
        </span>
      </div>
      {open && (
        <div className="git-history-body" style={height ? { height } : undefined}>
          <div className="git-history-bar" role="toolbar" aria-label={t('git.history.filter')}>
            <div className="segmented sm" role="group" aria-label={t('git.history.scope')}>
              <button
                type="button"
                className={scope === 'all' ? 'on' : undefined}
                aria-pressed={scope === 'all'}
                title={t('git.history.allBranchesTitle')}
                onClick={() => updateScope('all')}
              >
                {t('git.history.allBranches')}
              </button>
              <button
                type="button"
                className={scope === 'current' ? 'on' : undefined}
                aria-pressed={scope === 'current'}
                title={branch ? t('git.history.currentBranchName', { branch }) : t('git.history.currentBranchTitle')}
                onClick={() => updateScope('current')}
              >
                {t('git.history.currentBranch')}
              </button>
            </div>
            <label className="small git-check git-history-remotes" title={t('git.history.remotesTitle')}>
              <input type="checkbox" checked={remotes} onChange={(e) => updateRemotes(e.target.checked)} /> {t('git.history.remotes')}
            </label>
          </div>
          {error && <div className="callout error">{error}</div>}
          <div
            className="git-history-list"
            ref={setList}
            onScroll={(e) => {
              panelMemory(m, root).historyScroll = e.currentTarget.scrollTop;
              scroll.onScroll(e);
            }}
          >
            {loaded && !error && commits.length === 0 ? (
              <div className="git-note muted small">{t('git.noCommits')}</div>
            ) : (
              <div style={{ position: 'relative', height: lines.length * rowH }}>
                {lines.slice(first, last).map((l, k) => {
                  const top = (first + k) * rowH;
                  if (l.kind === 'commit') return commitRow(commits[l.i], l.i, top);
                  if (l.kind === 'file') return fileRow(l, top);
                  return (
                    <div key={`note:${first + k}`} className="git-history-file muted" style={{ top, height: rowH }}>
                      <GraphCell row={graph.rows[l.i]} width={lanes} height={rowH} lane={LANE} through />
                      {l.text}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

/** A branch or tag at a commit, in its lane's color. */
function RefBadge({ b, color }: { b: Badge; color: string }) {
  return (
    <span className={`git-ref ${b.kind} ${b.current ? 'current' : ''}`} style={{ '--ref': color } as React.CSSProperties} title={b.name}>
      {b.kind === 'tag' && <TagIcon />}
      <span className="ellipsis">{b.name}</span>
    </span>
  );
}
