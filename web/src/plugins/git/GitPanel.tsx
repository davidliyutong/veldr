// The Git panel, as VS Code's Source Control view in four views (docs/
// features/31-git.md), each a tab or a section of its own stacked with the
// tabs (the kit's PanelViews): Changes (the commit box, then the groups
// Merge Changes, Staged Changes, Changes and Untracked Changes when shown
// apart, as collapsible sections, as a list or a tree of folders, whose rows
// behave as the file explorer's: selection and its mode, keys, context
// menu, file icons, the Git marks' colors), History (every commit, in the
// kit's Table, as VS Code's Source Control Graph), Stashes and Remotes.
// What it shows, in its header's scope row: the repository of the focused
// pane's directory (or one pinned) and its branch, with Sync (ahead and
// behind), Pull and Push; fetch and the rest are in its "⋯". Each view
// says its own part of a header (Select, New, its actions); the panel's
// part is the same for all.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronsDownUp,
  CloudUpload,
  FileDiff,
  FileText,
  FolderGit2,
  GitBranch,
  GitFork,
  GitGraph,
  List,
  ListTree,
  Minus,
  Plus,
  RefreshCw,
  Undo2,
} from 'lucide-react';
import { useStore } from '../../state/store';
import { usePanelScope } from '../../state/panelScope';
import { useGitAiHooks } from './aiHooks';
import { useTerms } from '../../state/terms';
import { openMenu, type MenuEntry, type MenuItem } from '../../contextMenu';
import { commandItem, commandsFor } from '../../commandItem';
import { runCommand } from '../../keymap';
import { confirmDialog } from '../../dialog';
import { workingCopies } from '../../editor/workingCopy';
import { askUnsaved } from '../../unsaved';
import { isMac } from '../../keys';
import { isDeleteKey } from '../../rowKeys';
import { t, type MessageKey } from '../../i18n';
import { setSetting, settingValue, useSettings } from '../../settings';
import { confirmOrStopAsking } from '../../askAgain';
import { startVisiblePolling } from '../../lib/scheduler';
import { useSize } from '../../lib/sizes';
import { usePersistentState } from '../../lib/persistentState';
import { revealTop, useScrollView, visibleRange } from '../../lib/windowed';
import type { ObjectRef } from '../../objects';
import {
  Section,
  TreeRow,
  TypeAhead,
  clearKeepCursor,
  clickAdds,
  clickSelection,
  selectAddRange,
  navigationKey,
  selectAll,
  selectBand,
  selectOnly,
  selectRange,
  selectToggle,
  useSectionOpen,
  type NavRow,
  type Selection,
} from '../../components/tree';
import { FileIcon } from '../../fileIcons';
import { findFiles } from '../../mentions/files';
import { useMentionField } from '../../mentions/useMentions';
import { confirmForcePush, confirmSync, fetchFrom, pickBranch, pickBranchToDelete, pullFrom, pushTo, repoItems } from './pickers';
import { actions, current, paneDirectory } from '../../actions';
import { recentSpots } from '../../paneHistory';
import * as L from '../../term/layout';
import { FileExplorerService, FileOpenerService, resolveService, serviceRegistry } from '../platform';
import { pluginMenuEntries } from '../registry';
import { gitApi, type Stash, type StatusFile, type WorktreeInfo } from './api';
import { folderOf, leafName, letterColor, letterMark } from './shared';
import { baseName, discard, join, openGraph, openStatusDiff, short } from './ops';
import { onChangeAction, showRepo } from './shownRepo';
import { fileEntries } from './fileMenu';
import { History } from './History';
import { changed, forgetRepos, repoKey, runGit, useGit, useRepo, useReposOf, type RepoState } from './state';
import { lastShown, panelMemory, useKept } from './memory';
import { Remotes } from './Remotes';
import { Stashes, useStashes } from './Stashes';
import {
  Badge,
  disabledTriggerProps,
  EmptyState,
  ErrorState,
  IconButton,
  LoadingState,
  Marquee,
  NoticeBar,
  PanelViews,
  PlaceholderRows,
  ScopeSelector,
  SelectionBar,
  Spinner,
  Tooltip,
  useMarquee,
  usePanelHeader,
  useSelectionMode,
  type ActionBarItem,
  type DisabledReason,
  type PanelHeaderConfig,
  type PanelView,
} from '../../ui';
import './git.css';

export type Group = 'merge' | 'staged' | 'changes' | 'untracked';

/** The setting that asks before a commit with nothing staged stages all. */
const CONFIRM_COMMIT_ALL = 'git.confirmCommitAll';
export const GROUPS: readonly Group[] = ['merge', 'staged', 'changes', 'untracked'];

export interface GroupedFile {
  file: StatusFile;
  /** The letter shown (the side the group is about). */
  letter: string;
}

/** The settings of the panel (backend/features/git). */
export const CHANGES_VIEW = 'git.changesView';
export const UNTRACKED_CHANGES = 'git.untrackedChanges';
export const AUTO_FETCH = 'git.autoFetch';

/** The status's files in VS Code's groups: conflicts, the index's changes,
 * the working tree's changes (untracked files among them, or apart when
 * separate). */
export function groupFiles(files: StatusFile[], separate = false): Record<Group, GroupedFile[]> {
  const out: Record<Group, GroupedFile[]> = { merge: [], staged: [], changes: [], untracked: [] };
  for (const f of files) {
    if (f.kind === 'ignored') continue;
    if (f.kind === 'unmerged') out.merge.push({ file: f, letter: '!' });
    else if (f.kind === 'untracked') out[separate ? 'untracked' : 'changes'].push({ file: f, letter: 'U' });
    else {
      if (f.x !== '.') out.staged.push({ file: f, letter: f.x });
      if (f.y !== '.') out.changes.push({ file: f, letter: f.y });
    }
  }
  for (const g of Object.values(out)) g.sort((a, b) => a.file.path.localeCompare(b.file.path));
  return out;
}

/** A row of a group: a folder of the tree, or a file. */
export type ChangeRow =
  | {
      kind: 'dir';
      id: string;
      group: Group;
      /** The folder's path from the top level; label is what the row
       * shows (folders with a single folder inside joined: a/b). */
      path: string;
      label: string;
      depth: number;
      parent?: string;
      expanded: boolean;
      /** Every file of the group inside it. */
      files: GroupedFile[];
    }
  | { kind: 'file'; id: string; group: Group; g: GroupedFile; depth: number; parent?: string };

/** A row's id: its group and path (a folder's apart from a file's). */
export const rowId = (group: Group, path: string, dir = false) => `${group}\u0000${dir ? 'd' : 'f'}:${path}`;

/** The rows of a group: its files as a list, or as a tree with folders
 * before files and those with a single folder inside joined (as VS Code
 * compacts them); a collapsed folder (its id in collapsed) hides what is
 * inside. */
export function groupRows(group: Group, files: GroupedFile[], tree: boolean, collapsed: ReadonlySet<string> = new Set()): ChangeRow[] {
  if (!tree) return files.map((g) => ({ kind: 'file', id: rowId(group, g.file.path), group, g, depth: 0 }));
  type Node = { dirs: Map<string, Node>; files: GroupedFile[]; all: GroupedFile[] };
  const node = (): Node => ({ dirs: new Map(), files: [], all: [] });
  const top = node();
  for (const g of files) {
    const parts = g.file.path.replace(/\/$/, '').split('/');
    let n = top;
    for (const p of parts.slice(0, -1)) {
      let next = n.dirs.get(p);
      if (!next) n.dirs.set(p, (next = node()));
      next.all.push(g);
      n = next;
    }
    n.files.push(g);
  }
  const out: ChangeRow[] = [];
  const walk = (n: Node, depth: number, prefix: string, parent?: string) => {
    for (const [name, d] of [...n.dirs].sort(([a], [b]) => a.localeCompare(b))) {
      let label = name;
      let at = d;
      while (at.files.length === 0 && at.dirs.size === 1) {
        const [[k, v]] = [...at.dirs];
        label += '/' + k;
        at = v;
      }
      const path = prefix + label;
      const id = rowId(group, path, true);
      const expanded = !collapsed.has(id);
      out.push({ kind: 'dir', id, group, path, label, depth, parent, expanded, files: at.all });
      if (expanded) walk(at, depth + 1, path + '/', id);
    }
    for (const g of n.files) out.push({ kind: 'file', id: rowId(group, g.file.path), group, g, depth, parent });
  };
  walk(top, 0, '');
  return out;
}

/** The files rows stand for (a folder: those inside), each once. */
export function rowFiles(rows: readonly ChangeRow[]): GroupedFile[] {
  const seen = new Set<string>();
  const out: GroupedFile[] = [];
  for (const r of rows) {
    for (const g of r.kind === 'dir' ? r.files : [r.g]) {
      if (seen.has(g.file.path)) continue;
      seen.add(g.file.path);
      out.push(g);
    }
  }
  return out;
}

/** The machine and workspace shown (as files/FilesPanel followedDir
 * reads them): what the panel follows belongs to them. */
function placeOf(): string {
  const m = useStore.getState().machineId;
  return m ? `${m}\u0000${current()?.ws?.id ?? ''}` : '';
}

/** The repositories of the directory the panel follows: the answer for
 * it, else (while it is asked, or after a failure that says nothing about
 * it) what the panel last showed in this workspace of this machine
 * (memory.ts lastShown), so a terminal's cd inside the repository changes
 * nothing and another workspace or machine never shows this one's. */
function useShownRepos(m: string | undefined, place: string, dir: string | undefined): { roots?: string[]; error?: string } {
  const found = useReposOf(m, dir);
  const known = found.roots !== undefined && !found.error;
  useEffect(() => {
    if (place && known) lastShown.set(place, found.roots!);
  }, [place, known, found.roots]);
  if (known) return found;
  const last = place ? lastShown.get(place) : undefined;
  return last ? { roots: last } : found;
}

/** Directory a pane targets for Git: a Git diff/graph pane's repository,
 * else the pane's directory (terminal, VS Code, file editor, preview). */
function gitPaneDir(m: string, leaf: L.Leaf): string | undefined {
  if (L.isPluginLeaf(leaf) && leaf.view.plugin === 'git' && typeof leaf.view.repo === 'string' && leaf.view.repo) {
    return leaf.view.repo;
  }
  const dir = paneDirectory(m, leaf);
  if (dir) return dir;
  if (L.isPluginLeaf(leaf) && leaf.view.plugin === 'files' && leaf.view.kind === 'editor' && typeof leaf.view.path === 'string') {
    const p = leaf.view.path;
    const i = p.lastIndexOf('/');
    return i > 0 ? p.slice(0, i) : p ? '/' : undefined;
  }
  return undefined;
}

function fallbackFollowedDir(): string | undefined {
  const c = current();
  if (!c) return undefined;
  const leaf = c.tab && c.focused ? L.leafOf(c.tab.root, c.focused) : null;
  if (!leaf) return c.ws?.cwd || undefined;
  if (L.isTerminalLeaf(leaf) || L.isCodeLeaf(leaf)) return paneDirectory(c.m, leaf) ?? (c.ws?.cwd || undefined);
  return undefined;
}

function fallbackRecentDirectory(): string | undefined {
  const c = current();
  if (!c?.ws) return undefined;
  for (const s of recentSpots()) {
    if (s.m !== c.m) continue;
    const leaf = c.ws.tabs.map((tab) => L.leafOf(tab.root, s.pane)).find(Boolean);
    if (leaf && (L.isTerminalLeaf(leaf) || L.isCodeLeaf(leaf))) {
      const dir = paneDirectory(c.m, leaf);
      if (dir) return dir;
    }
  }
  return c.ws.cwd || undefined;
}

/** Focused directory for Git tracking: terminals and VS Code panes (from
 * FileExplorerService.followedDir when present), plus file editors, previews,
 * and Git diff/graph panes. */
export function gitFollowedDir(): string | undefined {
  const explorer = serviceRegistry.peek(FileExplorerService);
  const dir = explorer ? explorer.followedDir() : fallbackFollowedDir();
  if (dir) return dir;
  const c = current();
  if (!c?.tab || !c.focused) return undefined;
  const leaf = L.leafOf(c.tab.root, c.focused);
  return leaf ? gitPaneDir(c.m, leaf) : undefined;
}

/** Directory of the pane focused last in this workspace that has one
 * (terminal, VS Code, editor, preview, or Git pane). */
export function gitRecentDir(): string | undefined {
  const c = current();
  if (c?.ws) {
    for (const s of recentSpots()) {
      if (s.m !== c.m) continue;
      const leaf = c.ws.tabs.map((tab) => L.leafOf(tab.root, s.pane)).find(Boolean);
      if (leaf) {
        const dir = gitPaneDir(c.m, leaf);
        if (dir) return dir;
      }
    }
  }
  const explorer = serviceRegistry.peek(FileExplorerService);
  return explorer ? explorer.recentDirectory() : fallbackRecentDirectory();
}

/** The panel's view of a repository: its tab, kept in this browser. */
export type GitTab = 'changes' | 'history' | 'stashes' | 'remotes';
export const GIT_TAB_KEY = 'git.panelTab';
const TABS: readonly GitTab[] = ['changes', 'history', 'stashes', 'remotes'];

/** The commands on a change placed in its own menu section (not repeated
 * under the separator with other plugins' commands on gitChange). */
const CHANGE_HERE: ReadonlySet<string> = new Set(['git.stage', 'git.unstage']);

/** The names of the commands on changes that the files' entries of a
 * change's menu also have, one change and several. */
const CHANGE_LABELS: Record<string, [MessageKey, MessageKey]> = {
  'agent.handTo': ['git.change.handTo', 'git.change.handToMany'],
  'basket.add': ['git.change.addToBasket', 'git.change.addToBasketMany'],
};
export function GitPanel() {
  // What it shows (docs/features/31-git.md): the repository of the pane it
  // follows (the focused pane's directory, on the machine shown), or the
  // one pinned in its header's scope row.
  const scope = usePanelScope('git');
  const shownMachine = useStore((s) => s.machineId) ?? undefined;
  // The machine followed: the pane's.
  const fm = scope.followed.m ?? undefined;
  const followHome = useStore((s) => (fm ? s.machines[fm]?.info?.home : undefined));
  // Warm lazy FileExplorerService when GitPanel mounts so file menus and
  // followedDir work even when the user opens Git before Files.
  useEffect(() => {
    if (!serviceRegistry.peek(FileExplorerService)) void resolveService(FileExplorerService);
  }, []);
  const paneDir = useTerms(gitFollowedDir);
  const paneDir2 = useStore(gitFollowedDir);
  // The panes followed are the machine shown's.
  const followsShown = fm === shownMachine;
  const dir = followsShown ? (paneDir ?? paneDir2) : undefined;
  // The workspace selected is in the layout (the machine shown, m, in the
  // UI's store).
  const place = useTerms(placeOf);
  // The directory followed last in this workspace of this machine, kept
  // while another pane (a browser, a panel) has the focus; never another
  // machine's or workspace's.
  const [lastDir, setLastDir] = useState<{ place: string; dir: string }>();
  useEffect(() => {
    if (dir) setLastDir({ place, dir });
  }, [dir, place]);
  const kept = lastDir?.place === place ? lastDir.dir : undefined;
  const shownDir = followsShown ? (dir ?? kept ?? gitRecentDir() ?? followHome) : followHome;
  const { roots, error } = useShownRepos(fm, followsShown ? place : '', shownDir);
  const reposMap = useGit((s) => s.repos);
  const { allRoots, worktreesMap } = useMemo(() => {
    if (!fm || !roots?.length) return { allRoots: roots, worktreesMap: {} as Record<string, WorktreeInfo> };
    const seen = new Set(roots);
    const out = [...roots];
    const wts: Record<string, WorktreeInfo> = {};
    const collect = (r: string) => {
      const info = reposMap[repoKey(fm, r)]?.info;
      for (const n of info?.nested ?? []) {
        if (!seen.has(n)) {
          seen.add(n);
          out.push(n);
        }
      }
      for (const w of info?.worktrees ?? []) {
        if (w.bare || !w.path) continue;
        if (!wts[w.path] || w.main) wts[w.path] = w;
        if (!seen.has(w.path)) {
          seen.add(w.path);
          out.push(w.path);
        }
      }
    };
    for (const r of roots) collect(r);
    // Also inspect worktrees reported by the currently selected repo (e.g. a nested repo with sibling worktrees).
    for (let i = roots.length; i < out.length; i++) collect(out[i]);
    return { allRoots: out, worktreesMap: wts };
  }, [fm, roots, reposMap]);
  // A repository whose search for nested ones stopped at its bounds.
  const cutShort = fm ? roots?.map((r) => reposMap[repoKey(fm, r)]?.info).find((i) => i?.nestedTruncated) : undefined;
  // Pinned: that repository, on its machine; following: the innermost of
  // the directory followed.
  const pinned = scope.following ? undefined : scope.pinned;
  const pinnedRepo = pinned?.repo;
  const m = pinnedRepo ? pinned!.m : fm;
  const followedRoot = allRoots?.[0];
  const root = pinnedRepo ?? followedRoot;
  const st = useRepo(m, root);
  const machineLabel = useStore((s) => (pinned && pinned.m !== fm ? s.machines[pinned.m]?.label : undefined));
  // The repositories it may be pinned to: the one followed with those
  // nested in it and its worktrees, and the one pinned.
  const options = useMemo(() => {
    const items = repoItems(allRoots ?? [], {
      kinds: fm ? Object.assign({}, ...(allRoots ?? []).map((r) => reposMap[repoKey(fm, r)]?.info?.nestedKinds)) : undefined,
      worktrees: Object.keys(worktreesMap).length ? worktreesMap : undefined,
      info: (r) => (fm ? reposMap[repoKey(fm, r)]?.info : undefined),
      home: followHome,
    });
    if (pinnedRepo && !(m === fm && items.some((i) => i.value === pinnedRepo)))
      items.push({
        value: pinnedRepo,
        label: baseName(pinnedRepo),
        description: [machineLabel, pinnedRepo].filter(Boolean).join(' · '),
        clipStart: true,
        icon: <FolderGit2 />,
      });
    return items;
  }, [allRoots, fm, m, reposMap, worktreesMap, followHome, pinnedRepo, machineLabel]);
  /** Pins the repository repo (of the machine it is listed for), or
   * follows again. */
  const pin = (repo: string | undefined) => {
    if (!repo) return scope.pin(undefined);
    const on = repo === pinnedRepo && pinned ? pinned.m : (fm ?? m);
    if (on) scope.pin({ m: on, repo });
  };
  // A repository nested in the one shown: opened (pinned) from its row.
  const nested = m && root ? reposMap[repoKey(m, root)]?.info?.nested : undefined;
  const openable = useMemo(() => [...new Set([...(m === fm ? (allRoots ?? []) : []), ...(nested ?? [])])], [m, fm, allRoots, nested]);
  const repoScope = (
    <ScopeSelector<string> options={options} pinned={pinnedRepo} followed={followedRoot} label={t('git.repository')} onChange={pin} />
  );

  if (!m) return <GitState repoScope={repoScope}>{<EmptyState>{t('git.noMachine')}</EmptyState>}</GitState>;
  if (!pinnedRepo && allRoots === undefined)
    return <GitState repoScope={repoScope}>{<LoadingState>{t('git.loading')}</LoadingState>}</GitState>;
  if (!root && error)
    return (
      <GitState repoScope={repoScope}>
        <ErrorState onRetry={forgetRepos}>{error}</ErrorState>
      </GitState>
    );
  if (!root)
    return (
      <GitState repoScope={repoScope}>
        <EmptyState icon={<FolderGit2 />} action={{ label: t('git.refresh'), onPress: forgetRepos, 'data-look-again': '' }}>
          {t('git.noRepo')}
          {shownDir && <div className="git-dir ellipsis">{shownDir}</div>}
        </EmptyState>
      </GitState>
    );
  // Its own state (the amend box, the history, the stashes) per repository.
  return (
    <RepoView
      key={`${m}\u0000${root}`}
      m={m}
      root={root}
      st={st}
      allRoots={openable}
      worktrees={worktreesMap}
      onOpenRepo={(r) => scope.pin({ m, repo: r })}
      repoScope={repoScope}
      cutShort={cutShort ? (cutShort.nested?.length ?? 0) : undefined}
    />
  );
}

/** The panel without a repository to show: why, under its header with the
 * scope row (where one can be pinned) and Refresh. */
function GitState({ repoScope, children }: { repoScope: ReactNode; children: ReactNode }) {
  usePanelHeader({
    scope: <div className="git-scope">{repoScope}</div>,
    menu: () => [{ label: t('git.refresh'), icon: <RefreshCw />, run: forgetRepos }],
  });
  return <div className="git-panel">{children}</div>;
}

const GROUP_TITLE: Record<Group, MessageKey> = {
  merge: 'git.group.merge',
  staged: 'git.group.staged',
  changes: 'git.group.changes',
  untracked: 'git.group.untracked',
};

/** The paths a file's unstaging names: a rename's old path too (else its
 * deletion stays staged). */
export const unstagePaths = (f: StatusFile) => (f.orig ? [f.path, f.orig] : [f.path]);

/** What a group's Stage All and Unstage All send: the whole index or
 * working tree when the group is all of it (no paths to list, however
 * many; only tracked files while untracked ones are shown apart), else
 * the group's paths. */
export function groupAction(group: Group, files: GroupedFile[], whole: boolean, separate = false): Record<string, unknown> {
  if (group === 'staged') return { all: true };
  if (whole && group === 'changes') return separate ? { all: true, tracked: true } : { all: true };
  return { paths: files.map((g) => g.file.path) };
}

function RepoView({
  m,
  root,
  st,
  allRoots,
  worktrees,
  onOpenRepo,
  repoScope,
  cutShort,
}: {
  m: string;
  root: string;
  st?: RepoState;
  /** The repositories a row (a submodule's, a nested one's) opens. */
  allRoots?: readonly string[];
  worktrees?: Readonly<Record<string, WorktreeInfo>>;
  onOpenRepo?(repo: string): void;
  /** The repository's scope selector, first in the header's scope row. */
  repoScope: ReactNode;
  /** How many nested repositories were found when their search stopped
   * at its bounds. */
  cutShort?: number;
}) {
  const viewOnly = useStore((s) => s.viewOnly);
  const panelEl = useRef<HTMLDivElement>(null);
  // The repository the Git commands act on from the palette while this
  // panel is the one used last (shownRepo.ts).
  const shownRepo = useRef<ReturnType<typeof showRepo>>(undefined);
  useEffect(() => {
    const s = showRepo({ kind: 'repo', m, repo: root });
    shownRepo.current = s;
    return () => s.end();
  }, [m, root]);
  // The tab shown, the same for every repository, in this browser.
  const [tabValue, setTab] = usePersistentState<string>(GIT_TAB_KEY, 'changes');
  const tab: GitTab = (TABS as readonly string[]).includes(tabValue) ? (tabValue as GitTab) : 'changes';
  const separate = useSettings((s) => s.values[UNTRACKED_CHANGES]?.value) === 'separate';
  const status = st?.status;
  const info = st?.info;
  const stashes = useStashes(m, root, st?.refs ?? 0);
  const groups = useMemo(() => groupFiles(status?.files ?? [], separate), [status, separate]);
  const changeCount = groups.merge.length + groups.staged.length + groups.changes.length + groups.untracked.length;
  // The status has the branch (none when detached/unborn); the info only
  // until the first status.
  const branch = status ? status.branch : info?.branch;
  const busy = st?.busy;

  const sync = async () => {
    if (!status?.upstream || !(await confirmSync('sync', status.upstream))) return;
    if (status.behind && !(await runGit(m, root, 'pull', {}))) return;
    if (status.ahead || status.behind) await runGit(m, root, 'push', {});
  };
  /** Pull from the upstream, else from a remote's branch chosen. */
  const pull = async (anchor: Element, rebase = false) => {
    if (!status?.upstream) return pullFrom(m, root, anchor, info, { branch, rebase });
    if (await confirmSync('pull', status.upstream)) await runGit(m, root, 'pull', rebase ? { rebase } : {});
  };
  /** Push to the upstream, else publish the branch (to a remote chosen
   * when there are several). */
  const push = async (anchor: Element, force = false) => {
    if (!status?.upstream) return branch ? pushTo(m, root, anchor, info, branch) : undefined;
    // A force push always asks, whatever git.confirmSync says.
    if (force ? await confirmForcePush(status.upstream) : await confirmSync('push', status.upstream))
      await runGit(m, root, 'push', force ? { forceWithLease: true } : {});
  };

  // Fetches every remote now and then while the panel shows the
  // repository and the page is visible (git.autoFetch, minutes); pauses
  // completely when hidden and resumes cleanly on visible.
  const autoFetch = Number(useSettings((s) => s.values[AUTO_FETCH]?.value) ?? 0);
  const hasRemotes = !!info?.remotes.length;
  useEffect(() => {
    if (!(autoFetch > 0) || viewOnly || !hasRemotes) return;
    const intervalMs = autoFetch * 60_000;
    return startVisiblePolling(
      intervalMs,
      () => {
        if (useGit.getState().repos[repoKey(m, root)]?.busy) return;
        return gitApi.run(m, root, 'fetch', { all: true, prune: true }).then(
          () => changed(m, root),
          () => undefined,
        );
      },
      { maxBackoffMs: intervalMs, immediate: false, runOnShow: false },
    );
  }, [m, root, autoFetch, viewOnly, hasRemotes]);

  const refreshRepo = () => (forgetRepos(), void changed(m, root, { all: true }));

  /** Where what a menu item asks (a remote, a name) opens: at what had the
   * keyboard when the menu closed (its button), else the panel. */
  const anchorNow = (): Element => {
    const at = document.activeElement;
    return at instanceof HTMLElement && at !== document.body && at.isConnected ? at : (panelEl.current ?? document.body);
  };

  // ---- the panel's menu: its header's "⋯" and the empty space's ----
  const ro: DisabledReason | undefined = viewOnly ? 'viewOnly' : undefined;
  // Pull and Push beside the branch: without an upstream they pull a
  // remote's branch or publish this one, which needs a branch.
  const syncReason: DisabledReason | undefined =
    ro ?? (busy ? 'running' : !status?.upstream && !branch ? { text: t('git.reason.noBranch') } : undefined);
  // The repository, as the Git commands take it (objects.ts).
  const repoRefs: ObjectRef[] = [{ kind: 'repo', m, repo: root }];
  const repoItem = (id: string, label: MessageKey) => commandItem(id, repoRefs, { label: t(label), anchor: anchorNow });
  const panelMenu = (): MenuEntry[] => {
    const remotes = info?.remotes ?? [];
    const noRemotes: DisabledReason | undefined = remotes.length ? undefined : { text: t('git.reason.noRemotes') };
    const noUpstream: DisabledReason | undefined = status?.upstream ? undefined : { text: t('git.reason.noUpstream') };
    const noBranch: DisabledReason | undefined = branch ? undefined : { text: t('git.reason.noBranch') };
    const item = (label: string, reason: DisabledReason | undefined, run: () => void, o: Partial<MenuItem> = {}): MenuItem => ({
      label,
      disabled: reason !== undefined,
      disabledReason: reason,
      run,
      ...o,
    });
    return [
      item(t('git.fetch'), ro ?? noRemotes, () => void runGit(m, root, 'fetch', { all: true, prune: true })),
      item(t('git.fetchFrom'), ro ?? noRemotes, () => void fetchFrom(m, root, anchorNow(), info)),
      'sep',
      item(t('git.pull'), ro ?? noUpstream, () => void pull(anchorNow()), { icon: <ArrowDown /> }),
      item(t('git.pullRebase'), ro ?? noUpstream, () => void pull(anchorNow(), true)),
      item(t('git.pullFrom'), ro ?? noRemotes, () => void pullFrom(m, root, anchorNow(), info, { branch })),
      'sep',
      item(t('git.push'), ro ?? noUpstream, () => void push(anchorNow()), { icon: <ArrowUp /> }),
      item(t('git.pushTo'), ro ?? noRemotes ?? noBranch, () => void pushTo(m, root, anchorNow(), info, branch!, true)),
      item(t('git.forcePush'), ro ?? noUpstream, () => void push(anchorNow(), true), { danger: true }),
      'sep',
      // The commands that ask a name (commands.ts), on this repository,
      // named shorter here, where the panel says Git.
      repoItem('git.branch.create', 'git.branch.create'),
      repoItem('git.branch.createNoCheckout', 'git.branch.createStay'),
      repoItem('git.branch.rename', 'git.branch.rename'),
      item(t('git.branch.deleteItem'), ro, () => void pickBranchToDelete(m, root, anchorNow(), { current: branch, remotes }), {
        danger: true,
      }),
      repoItem('git.tag.create', 'git.tag.create'),
      repoItem('git.stash.push', 'git.stash.push'),
      repoItem('git.stash.pushTracked', 'git.stash.pushTracked'),
      'sep',
      { label: t('git.openGraph'), icon: <GitGraph />, run: () => void openGraph(m, root) },
      { label: t('git.refresh'), icon: <RefreshCw />, run: refreshRepo },
    ];
  };

  // ---- the header: what the panel owns whichever view is the tab shown
  // (its actions folding into the "⋯", New, the scope row); each view says
  // its own (views below) ----
  const headerActions: ActionBarItem[] = [];
  if (busy)
    headerActions.push({
      id: 'git.busy',
      kind: 'custom',
      label: t('git.running', { action: busy }),
      priority: 50,
      render: () => <Spinner className="git-busy" label={t('git.running', { action: busy })} />,
    });
  headerActions.push(
    { id: 'git.graph', label: t('git.openGraph'), icon: GitGraph, priority: 30, inMenu: true, onPress: () => void openGraph(m, root) },
    { id: 'git.refresh', label: t('git.refresh'), icon: RefreshCw, priority: 0, inMenu: true, onPress: refreshRepo },
  );
  const isLinkedWorktree =
    (!!info?.gitDir && !!info?.commonDir && info.gitDir !== info.commonDir) || (!!worktrees?.[root] && !worktrees[root].main);
  const mainWorktreePath = Object.values(worktrees ?? {}).find((w) => w.main)?.path;
  // New: a command on this repository (a branch, the panel's; a stash, the
  // Stashes view's).
  const newOf = (id: string, label: MessageKey): NewOne => ({
    onNew: () => runCommand(id, repoRefs, { anchor: anchorNow() }),
    newLabel: t(label),
    newCommand: id,
    newDisabledReason: ro,
  });
  const scope = (
    <div className="git-scope">
      {/* The repository's folder: Open in Terminal or VS Code, Copy Path, Reveal… */}
      <span
        className="git-scope-repo"
        onContextMenu={(e) =>
          openMenu(e, fileEntries(m, { paths: [root], root: root.slice(0, root.lastIndexOf('/')) || '/', dirs: new Set([root]) }))
        }
      >
        {repoScope}
      </span>
      <div className="git-branch" data-repo={root}>
        {isLinkedWorktree && (
          <Badge
            title={mainWorktreePath ? t('git.worktree.badgeTitle', { main: baseName(mainWorktreePath) }) : t('git.worktree.badge')}
            data-worktree=""
          >
            <GitFork />
            {t('git.worktree.badge')}
          </Badge>
        )}
        <Tooltip
          content={viewOnly ? (branch ?? status?.head) : t('git.pick.title', { branch: branch ?? short(status?.head ?? '') })}
          disabledReason={ro}
        >
          <button
            type="button"
            className="git-branch-pick"
            {...disabledTriggerProps(ro)}
            onClick={(e) => void pickBranch(m, root, e.currentTarget, { current: branch, remotes: info?.remotes ?? [] })}
          >
            <GitBranch aria-hidden />
            <span className="ellipsis">
              {branch ?? (status?.head ? t('git.detached', { commit: short(status.head) }) : t('git.noCommits'))}
            </span>
          </button>
        </Tooltip>
        {status?.upstream ? (
          <Tooltip content={t('git.syncTitle', { upstream: status.upstream })} disabledReason={ro ?? (busy ? 'running' : undefined)}>
            <button
              type="button"
              className="git-sync"
              {...disabledTriggerProps(ro ?? (busy ? 'running' : undefined))}
              onClick={() => void sync()}
            >
              <ArrowUpDown aria-hidden />
              <span>
                {status.behind}↓ {status.ahead}↑
              </span>
            </button>
          </Tooltip>
        ) : (
          branch &&
          !!info?.remotes.length && (
            <Tooltip content={t('git.publish')} disabledReason={ro ?? (busy ? 'running' : undefined)}>
              <button
                type="button"
                className="git-sync"
                {...disabledTriggerProps(ro ?? (busy ? 'running' : undefined))}
                onClick={(e) => void pushTo(m, root, e.currentTarget, info, branch)}
              >
                <CloudUpload aria-hidden />
                <span>{t('git.publish')}</span>
              </button>
            </Tooltip>
          )
        )}
        {hasRemotes && (
          <>
            <IconButton icon={ArrowDown} label={t('git.pull')} disabledReason={syncReason} onPress={(e) => void pull(e.currentTarget)} />
            <IconButton icon={ArrowUp} label={t('git.push')} disabledReason={syncReason} onPress={(e) => void push(e.currentTarget)} />
          </>
        )}
      </div>
    </div>
  );

  // The panel's views (docs/features/31-git.md): each a tab, or a section
  // of its own stacked with the tabs (the kit's PanelViews).
  const views: PanelView[] = [
    {
      id: 'changes',
      label: t('git.tab.changes'),
      badge: changeCount || undefined,
      render: () => (
        <ChangesView
          m={m}
          root={root}
          st={st}
          groups={groups}
          separate={separate}
          allRoots={allRoots}
          onOpenRepo={onOpenRepo}
          panelMenu={panelMenu}
        />
      ),
    },
    {
      id: 'history',
      label: t('git.tab.history'),
      render: () => <HistoryView m={m} root={root} version={st?.refs ?? 0} branch={branch} head={status?.head} />,
    },
    {
      id: 'stashes',
      label: t('git.tab.stashes'),
      badge: stashes.length || undefined,
      render: () => <StashesView m={m} root={root} stashes={stashes} newStash={newOf('git.stash.push', 'git.stash.push')} />,
    },
    {
      id: 'remotes',
      label: t('git.tab.remotes'),
      badge: info?.remotes.length || undefined,
      render: () => (
        <div className="git-tab">
          <Remotes m={m} root={root} info={info} branch={branch} upstream={status?.upstream} />
        </div>
      ),
    },
  ];

  return (
    <div
      className="git-panel"
      ref={panelEl}
      onFocusCapture={() => shownRepo.current?.use()}
      onPointerDownCapture={() => shownRepo.current?.use()}
    >
      {cutShort !== undefined && (
        <div className="git-cut muted small">{cutShort ? t('git.reposTruncated', { n: cutShort }) : t('git.reposTruncatedNone')}</div>
      )}
      {status?.state && <StateBanner m={m} root={root} state={status.state} />}
      {st?.error && <ErrorState onRetry={() => void changed(m, root, { all: true })}>{st.error}</ErrorState>}
      <PanelViews
        id="git"
        idBase="git"
        label={t('git.tabs')}
        views={views}
        value={tab}
        onChange={setTab}
        header={{ ...newOf('git.branch.create', 'git.branch.create'), actions: headerActions, menu: panelMenu, scope }}
      />
    </div>
  );
}

type NewOne = Pick<PanelHeaderConfig, 'onNew' | 'newLabel' | 'newCommand' | 'newDisabledReason'>;

/** The History view: its selection mode is the header's Select. */
function HistoryView(p: { m: string; root: string; version: number; branch?: string; head?: string }) {
  const mode = useSelectionMode();
  usePanelHeader({ selection: mode });
  return (
    <div className="git-tab">
      <History {...p} mode={mode} />
    </div>
  );
}

/** The Stashes view: New stashes the changes. */
function StashesView({ m, root, stashes, newStash }: { m: string; root: string; stashes: readonly Stash[]; newStash: NewOne }) {
  usePanelHeader(newStash);
  return (
    <div className="git-tab">
      <Stashes m={m} root={root} stashes={stashes} />
    </div>
  );
}

/** The Changes view: the commit box, then the groups of changes as a list
 * or a tree; its header has Select (its selection mode), Collapse All and
 * the list or the tree, also in its menu. */
function ChangesView({
  m,
  root,
  st,
  groups,
  separate,
  allRoots,
  onOpenRepo,
  panelMenu,
}: {
  m: string;
  root: string;
  st?: RepoState;
  groups: Record<Group, GroupedFile[]>;
  separate: boolean;
  allRoots?: readonly string[];
  onOpenRepo?(repo: string): void;
  /** The panel's menu, after the view's in the empty space's. */
  panelMenu(): MenuEntry[];
}) {
  const viewOnly = useStore((s) => s.viewOnly);
  const rowH = useSize('row');
  // The list's selection mode (the header's Select).
  const mode = useSelectionMode();
  // The list or the tree: the setting, which the toolbar's button sets
  // (when view only, where settings stay as they are, for this view).
  const viewSetting = useSettings((s) => s.values[CHANGES_VIEW]?.value);
  // What the view shows of the repository is kept while the panel is away
  // (memory.ts): collapsed folders, the selection, the commit box.
  const [viewHere, setViewHere] = useKept(m, root, 'view');
  const tree = (viewHere ?? viewSetting) === 'tree';
  const [collapsed, setCollapsed] = useKept(m, root, 'collapsed');
  const [sel, setSel] = useKept(m, root, 'selection');
  const [message, setDraft] = useKept(m, root, 'draft');
  const [amend, setAmend] = useKept(m, root, 'amend');
  const box = useRef<HTMLTextAreaElement>(null);
  const [boxHeight] = useState(() => panelMemory(m, root).draftHeight);
  useLayoutEffect(() => {
    // The box's height as dragged, kept when the view goes.
    const el = box.current;
    return () => {
      if (el) panelMemory(m, root).draftHeight = el.style.height || undefined;
    };
  }, [m, root, viewOnly]);
  const status = st?.status;
  const info = st?.info;
  const stagedFingerprint = useMemo(
    () =>
      `${st?.version ?? 0}\n${groups.staged
        .map(({ file: f }) => `${f.x}:${f.orig ?? ''}:${f.path}:${f.mtime ?? ''}:${f.size ?? ''}`)
        .join('\n')}`,
    [st?.version, groups.staged],
  );
  const CommitAiAction = useGitAiHooks((s) => s.commitAction);
  const BatchReviewAction = useGitAiHooks((s) => s.batchReviewAction);
  const branch = status ? status.branch : info?.branch;
  const head = status ? status.head : info?.head;
  const busy = st?.busy;
  const view = useScrollView(0, rowH);
  const [anchoredTop, setAnchoredTop] = useState<number>();
  const scrollView = useMemo(
    () => (anchoredTop !== undefined ? { top: anchoredTop, height: view.height } : view),
    [anchoredTop, view.top, view.height],
  );
  const list = useRef<HTMLDivElement | null>(null);
  // The list's scroll position, kept (memory.ts) and given back once per
  // time the list is shown.
  const scrolled = useRef(false);
  const setList = useCallback(
    (el: HTMLDivElement | null) => {
      list.current = el;
      if (el && !scrolled.current) {
        scrolled.current = true;
        el.scrollTop = panelMemory(m, root).scroll;
      }
      if (!el) scrolled.current = false;
      view.ref(el);
    },
    [m, root, view.ref],
  );
  // The groups shown and whether each is open (only open groups' rows
  // take the keyboard).
  const open: Record<Group, boolean> = {
    merge: useSectionOpen('git.merge')[0],
    staged: useSectionOpen('git.staged')[0],
    changes: useSectionOpen('git.changes')[0],
    untracked: useSectionOpen('git.untracked')[0],
  };

  // Scroll anchoring & focus preservation across status updates (staging,
  // unstaging, discarding, background polls): when a section above changes
  // height while scrolled down, adjust scrollTop by the anchor section's shift
  // before paint so the rows under the user's cursor stay put.
  const anchorGroupRef = useRef<Group | undefined>(undefined);
  const restoreFocusRef = useRef(false);
  const prevStatusRef = useRef(status);
  const prevLayoutRef = useRef<Partial<Record<Group, { top: number; height: number }>>>({});
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    const cur: Partial<Record<Group, { top: number; height: number }>> = {};
    for (const g of GROUPS) {
      const sec = el.querySelector<HTMLElement>(`.git-section-${g}`);
      if (sec) cur[g] = { top: sec.offsetTop, height: sec.offsetHeight };
    }
    if (prevStatusRef.current !== status) {
      prevStatusRef.current = status;
      const prev = prevLayoutRef.current;
      const stTop = el.scrollTop;
      const acted = anchorGroupRef.current;
      anchorGroupRef.current = undefined;
      if (stTop > 0) {
        let anchor: Group | undefined = acted && prev[acted] && cur[acted] ? acted : undefined;
        if (!anchor) {
          for (const g of GROUPS) {
            const p = prev[g];
            if (p && cur[g] && p.top + p.height > stTop) {
              anchor = g;
              break;
            }
          }
        }
        if (anchor) {
          const delta = cur[anchor]!.top - prev[anchor]!.top;
          if (delta !== 0) {
            el.scrollTop = Math.max(0, stTop + delta);
            const actual = el.scrollTop;
            panelMemory(m, root).scroll = actual;
            setAnchoredTop(actual);
          }
        }
      }
      if (restoreFocusRef.current) {
        restoreFocusRef.current = false;
        if (!document.activeElement || document.activeElement === document.body) {
          el.focus({ preventScroll: true });
        }
      }
    }
    prevLayoutRef.current = cur;
  }, [m, root, status, tree, separate, collapsed, open.merge, open.staged, open.changes, open.untracked, rowH, view.top, view.height]);

  // Checking Amend prefills HEAD's full commit message when the draft is empty
  // (never clobbering user-typed text) and restores the prior draft if Amend is
  // unchecked before the user edits the prefilled message.
  const prefillReq = useRef(0);
  const prefillAbort = useRef<AbortController | undefined>(undefined);
  const cancelPrefill = useCallback(() => {
    prefillReq.current++;
    prefillAbort.current?.abort();
    prefillAbort.current = undefined;
  }, []);
  useEffect(() => () => cancelPrefill(), [cancelPrefill]);
  // `@` in the message names a file of the repository, a machine or a
  // terminal, as plain text (mentions/insert.ts): a commit is read long
  // after the terminal is gone.
  const mention = useMentionField({
    text: message,
    setText: (v) => {
      cancelPrefill();
      setDraft(v);
    },
    inputRef: box,
    ctx: { m, dir: root },
    files: (q, signal) => findFiles(m, root, q, signal),
    style: 'plain',
    placement: 'bottom start',
    onError: (msg) => useStore.getState().toast(msg, undefined, undefined, 'error'),
  });
  const prefillAmend = useCallback(
    (targetHead: string, expectedDraft: string, prior: string) => {
      cancelPrefill();
      const req = ++prefillReq.current;
      const ac = new AbortController();
      prefillAbort.current = ac;
      void gitApi
        .show(m, root, targetHead, { noFiles: true, signal: ac.signal })
        .then((shown) => {
          if (prefillReq.current !== req || ac.signal.aborted) return;
          const mem = panelMemory(m, root);
          if (!mem.amend || mem.draft !== expectedDraft) return;
          const msg = shown.commit?.message;
          if (!msg) return;
          mem.amendPrefill = { head: targetHead, filled: msg, prior };
          setDraft(msg);
        })
        .catch(() => undefined);
    },
    [m, root, setDraft, cancelPrefill],
  );
  const toggleAmend = (checked: boolean) => {
    cancelPrefill();
    const mem = panelMemory(m, root);
    if (checked) {
      setAmend(true);
      if (message.trim() === '') {
        // Keep a pending prefill marker so the effect loads HEAD's message now
        // (and again if RepoView unmounts while git show is still in flight).
        mem.amendPrefill = { head: '', filled: message, prior: message };
      } else {
        mem.amendPrefill = undefined;
      }
    } else {
      setAmend(false);
      const prefill = mem.amendPrefill;
      mem.amendPrefill = undefined;
      if (prefill && message === prefill.filled) setDraft(prefill.prior);
    }
  };
  useEffect(() => {
    if (!amend || !head) return;
    const mem = panelMemory(m, root);
    const prefill = mem.amendPrefill;
    if (!prefill || prefill.head === head || mem.draft !== prefill.filled) return;
    prefillAmend(head, mem.draft, prefill.prior);
  }, [m, root, amend, head, prefillAmend]);
  const typeahead = useMemo(() => new TypeAhead(), []);

  const shown = (g: Group) => g === 'changes' || (g === 'untracked' ? separate && groups.untracked.length > 0 : groups[g].length > 0);
  const rows = useMemo(() => {
    const out = {} as Record<Group, ChangeRow[]>;
    for (const g of GROUPS) out[g] = groupRows(g, groups[g], tree, collapsed);
    return out;
  }, [groups, tree, collapsed]);
  const navigable = GROUPS.filter((g) => shown(g) && open[g]).flatMap((g) => rows[g]);
  const byId = new Map(navigable.map((r) => [r.id, r]));
  const selected = new Set(sel.selection);

  // Leaving the changes' selection mode leaves nothing checked.
  const wasMode = useRef(mode.on);
  useEffect(() => {
    if (wasMode.current && !mode.on) setSel((s) => clearKeepCursor(s));
    wasMode.current = mode.on;
  }, [mode.on, setSel]);

  const commit = async () => {
    if (viewOnly || busy) return;
    if (!message.trim() && !amend) {
      useStore.getState().toast(t('git.commit.noMessage'));
      return;
    }
    const dirtyStaged = workingCopies.dirtyGitIndexCopies(m, root);
    let savedDirtyStaged = false;
    if (dirtyStaged.length > 0) {
      const ok = await askUnsaved(
        dirtyStaged.map((c) => ({
          name: c.name,
          resource: c.uri,
          save: async () => {
            const saved = await c.save(false);
            if (saved) savedDirtyStaged = true;
            return saved;
          },
        })),
      );
      if (!ok) return;
    }
    if (!groups.staged.length && !savedDirtyStaged && !amend) {
      if (!groups.changes.length && !groups.untracked.length) {
        useStore.getState().toast(t('git.commit.nothing'));
        return;
      }
      // Asked unless the setting no longer asks (stage all can be undone).
      const ok =
        settingValue(CONFIRM_COMMIT_ALL) === false ||
        (await confirmOrStopAsking({
          setting: CONFIRM_COMMIT_ALL,
          page: 'git',
          title: t('git.commit.stageAllTitle'),
          message: t('git.commit.stageAll'),
          confirm: t('git.commit.stageAllConfirm'),
        }));
      if (!ok || !(await runGit(m, root, 'stage', { all: true }))) return;
    }
    const wasAmend = amend;
    const priorPrefill = panelMemory(m, root).amendPrefill;
    if (wasAmend) {
      cancelPrefill();
      panelMemory(m, root).amendPrefill = undefined;
    }
    if (await runGit(m, root, 'commit', { message, amend: wasAmend })) {
      cancelPrefill();
      panelMemory(m, root).amendPrefill = undefined;
      setDraft('');
      setAmend(false);
    } else if (wasAmend && priorPrefill && panelMemory(m, root).amend && panelMemory(m, root).draft === priorPrefill.filled) {
      panelMemory(m, root).amendPrefill = priorPrefill;
    }
  };

  const toggleChangesView = () => {
    const next = tree ? 'list' : 'tree';
    if (viewOnly) return setViewHere(next);
    setViewHere(undefined);
    void setSetting(CHANGES_VIEW, next).then((err) => err && setViewHere(next));
  };

  const ro: DisabledReason | undefined = viewOnly ? 'viewOnly' : undefined;
  const viewItem = (): MenuItem => ({
    label: t(tree ? 'git.viewList' : 'git.viewTree'),
    icon: tree ? <List /> : <ListTree />,
    run: toggleChangesView,
  });
  // ---- the view's header: Select, Collapse All, the list or the tree ----
  const viewActions: ActionBarItem[] = [];
  if (tree)
    viewActions.push({
      id: 'git.collapseAll',
      label: t('git.collapseAll'),
      icon: ChevronsDownUp,
      priority: 10,
      onPress: () => collapseAll(),
    });
  viewActions.push({
    id: 'git.view',
    label: t(tree ? 'git.viewList' : 'git.viewTree'),
    icon: tree ? List : ListTree,
    priority: 20,
    inMenu: true,
    onPress: toggleChangesView,
  });
  usePanelHeader({ selection: mode, actions: viewActions, menu: () => [viewItem()] });
  // ---- the changes' rows: selection, keys, actions ----

  /** The rows an action on row acts on: the selected rows of its group
   * when it is one of them, else row alone. */
  const targetsOf = (row: ChangeRow): ChangeRow[] =>
    selected.has(row.id) ? [row, ...navigable.filter((r) => r.id !== row.id && r.group === row.group && selected.has(r.id))] : [row];

  const prepareListAction = (group: Group, keepFocus: boolean) => {
    anchorGroupRef.current = group;
    if (keepFocus && list.current && document.activeElement instanceof Node && list.current.contains(document.activeElement)) {
      restoreFocusRef.current = true;
    }
  };
  useEffect(
    () =>
      onChangeAction((cm, crepo, staged) => {
        if (cm === m && crepo === root) prepareListAction(staged ? 'staged' : 'changes', true);
      }),
    [m, root],
  );
  const stage = (files: GroupedFile[], group: Group) => {
    prepareListAction(group, true);
    runCommand(
      'git.stage',
      files.map((g) => changeRef(g, group)),
    );
  };
  const unstage = (files: GroupedFile[], group: Group) => {
    prepareListAction(group, true);
    runCommand(
      'git.unstage',
      files.map((g) => changeRef(g, group)),
    );
  };
  const discardFiles = (files: GroupedFile[], group: Group) => {
    void discard(
      m,
      root,
      files.map((g) => g.file),
      { onConfirmed: () => prepareListAction(group, true) },
    );
  };
  /** Opens the diffs of files: one reuses Source Control's diff pane,
   * several open each in its own. back: the keyboard stays in the list. */
  const openDiffs = async (files: GroupedFile[], group: Group, back = false) => {
    const own = files.length > 1;
    for (const g of files) await openStatusDiff(m, root, g.file, group === 'staged', { own });
    if (back) list.current?.focus();
  };
  /** Opens files in the explorer's editors (deleted ones have none). */
  const openFiles = (files: GroupedFile[]) => {
    const paths = files.filter((g) => g.letter !== 'D').map((g) => join(root, g.file.path));
    const opener = serviceRegistry.peek(FileOpenerService);
    if (opener) {
      void opener.openFiles(m, paths);
      return;
    }
    void paths.reduce((p, path) => p.then(() => actions.openPreview(m, path)), Promise.resolve<unknown>(undefined));
  };

  const toggleDir = (id: string, expand?: boolean) =>
    setCollapsed((c) => {
      const next = new Set(c);
      if (expand ?? next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  function collapseAll() {
    const all = new Set<string>();
    for (const g of GROUPS) for (const r of groupRows(g, groups[g], true)) if (r.kind === 'dir') all.add(r.id);
    setCollapsed(all);
  }

  const onRowClick = (ev: React.MouseEvent, row: ChangeRow) => {
    list.current?.focus();
    const how = clickSelection(ev);
    // In the selection mode a click checks the row, and opens nothing.
    if (how === 'toggle' || (mode.on && how === 'only')) return setSel((s) => selectToggle(s, row.id));
    if (how === 'range') {
      const ids = navigable.map((r) => r.id);
      // With ⌘/Ctrl too, the range is added to what is selected.
      const add = clickAdds(ev);
      return setSel((s) => (add ? selectAddRange(s, ids, row.id) : selectRange(s, ids, row.id)));
    }
    setSel(selectOnly(row.id));
    if (row.kind === 'dir') toggleDir(row.id);
    // The diff, as VS Code's preview: the keyboard stays here (submodules
    // and untracked nested repos are directories, not diffable text files).
    else if (!row.g.file.submodule && !row.g.file.path.endsWith('/')) void openDiffs([row.g], row.group, true);
  };

  const onKey = (ev: React.KeyboardEvent) => {
    if (ev.target !== ev.currentTarget) return;
    const handled = () => {
      ev.preventDefault();
      ev.stopPropagation();
    };
    const page = view.height ? Math.max(1, Math.floor(view.height / rowH) - 1) : undefined;
    const nav = navigationKey(ev, navRows(navigable), sel.cursor, { page, multi: true, typeahead });
    if (nav) {
      handled();
      if (nav.kind === 'move') {
        setSel((s) =>
          nav.extend
            ? selectRange(
                s,
                navigable.map((r) => r.id),
                nav.to,
              )
            : // In the selection mode the keyboard moves without changing what is checked.
              mode.on
              ? { ...s, cursor: nav.to, anchor: nav.to }
              : selectOnly(nav.to),
        );
        reveal(nav.to);
      } else if (nav.kind === 'expand' || nav.kind === 'collapse') toggleDir(nav.id, nav.kind === 'expand');
      else if (nav.kind === 'selectAll')
        setSel((s) =>
          selectAll(
            s,
            navigable.map((r) => r.id),
          ),
        );
      return;
    }
    // Escape ends the selection mode, else selects nothing, as in every
    // list; the keyboard's row stays.
    if (ev.key === 'Escape' && mode.on) {
      handled();
      mode.set(false);
      return;
    }
    if (ev.key === 'Escape' && sel.selection.length) {
      handled();
      setSel((s) => clearKeepCursor(s));
      return;
    }
    const row = sel.cursor ? byId.get(sel.cursor) : undefined;
    if (!row) return;
    if (ev.key === ' ' && mode.on) {
      handled();
      setSel((s) => selectToggle(s, row.id));
    } else if (ev.key === 'Enter') {
      handled();
      // Folders open and close; a single submodule/nested repo opens that
      // repository; otherwise regular files selected open their diffs.
      const targets = targetsOf(row);
      if (targets.length === 1 && row.kind === 'file' && isDirFile(row.g.file)) {
        const subRoot = entryPathOf(row.g.file.path);
        if (onOpenRepo && allRoots?.includes(subRoot)) onOpenRepo(subRoot);
        return;
      }
      const files = targets.filter((r) => r.kind === 'file' && !isDirFile(r.g.file));
      if (!files.length) return row.kind === 'dir' ? toggleDir(row.id) : undefined;
      void openDiffs(rowFiles(files), row.group);
    } else if (ev.key === ' ' && row.kind === 'file' && !isDirFile(row.g.file)) {
      handled();
      void openDiffs([row.g], row.group, true);
    } else if (!viewOnly && isDeleteKey(ev)) {
      const targets = targetsOf(row);
      if (targets.length && targets.every((r) => r.group === 'changes' || r.group === 'untracked')) {
        const files = rowFiles(targets);
        if (files.length) {
          handled();
          discardFiles(files, row.group);
        }
      }
    }
  };

  /** Where group g's rows start in the list's content, while it shows
   * them (the list is positioned, ui-marquee-host). */
  const rowsTop = (g: Group) => list.current?.querySelector<HTMLElement>(`.git-section-${g} .git-rows`)?.offsetTop;

  /** Scrolls the list so that a row shows, from the rows' heights: a row
   * out of view has no element (Home, End, a page away). */
  const reveal = (id: string) => {
    const el = list.current;
    const row = byId.get(id);
    const at = row && rowsTop(row.group);
    if (!el || !row || at === undefined) return;
    const top = at + rows[row.group].indexOf(row) * rowH;
    el.scrollTop = revealTop(el.scrollTop, el.clientHeight, top, top + rowH);
  };

  // A band dragged over the open groups' rows selects them; rows are not
  // dragged, so a press on one sweeps too. Rows out of view have no
  // elements: the band is measured against each group's rows' heights.
  const bandBase = useRef<Selection>({ selection: [] });
  const marquee = useMarquee({
    scroller: list,
    sweep: true,
    rowSelector: '.git-row',
    rowsIn: (top, bottom) =>
      GROUPS.filter((g) => shown(g) && open[g]).flatMap((g) => {
        const at = rowsTop(g);
        if (at === undefined) return [];
        const first = Math.max(0, Math.floor((top - at) / rowH));
        return rows[g].slice(first, Math.max(first, Math.ceil((bottom - at) / rowH))).map((r) => r.id);
      }),
    onStart: () => {
      bandBase.current = sel;
      list.current?.focus({ preventScroll: true });
    },
    onBand: (ids, additive) => setSel(selectBand(bandBase.current, ids, additive)),
    onCancel: () => setSel(bandBase.current),
  });

  const isDirFile = (f: StatusFile) => !!(f.submodule || f.path.endsWith('/'));
  const entryPathOf = (p: string) => join(root, p.replace(/\/+$/, ''));
  /** A change's reference (objects.ts), for commands and plugins' items. */
  const changeRef = (g: GroupedFile, group: Group): ObjectRef => ({
    kind: 'gitChange',
    m,
    repo: root,
    path: g.file.path,
    staged: group === 'staged',
  });

  const rowMenu = (ev: React.MouseEvent, row: ChangeRow) => {
    if (!selected.has(row.id)) setSel(selectOnly(row.id));
    const targets = targetsOf(row);
    const files = rowFiles(targets);
    const group = row.group;
    // Open Changes: the files selected (a folder or submodule opens or closes).
    const own = rowFiles(targets.filter((r) => r.kind === 'file' && !isDirFile(r.g.file)));
    const git: MenuEntry[] = [];
    if (targets.length === 1 && row.kind === 'file' && isDirFile(row.g.file) && onOpenRepo) {
      const subRoot = entryPathOf(row.g.file.path);
      if (allRoots?.includes(subRoot)) git.push({ label: t('git.openRepo'), run: () => onOpenRepo(subRoot) });
    }
    // Commands and plugins' items for the changes (objects.ts gitChange).
    const refs = files.map((g) => changeRef(g, group));
    if (own.length) git.push({ label: t('git.openDiff'), hint: '↵', run: () => void openDiffs(own, group) });
    if (group === 'staged') git.push(commandItem('git.unstage', refs, { label: t('git.unstage') }));
    else git.push(commandItem('git.stage', refs, { label: t('git.stage') }));
    if (group === 'changes' || group === 'untracked')
      git.push({ label: t('git.discard'), danger: true, disabled: viewOnly, run: () => discardFiles(files, group) });
    // Named as the changes', apart from the same commands on the files
    // below (the explorer's entries): Hand Change to Agent gives the diff.
    const changeLabel = (id: string): string | undefined => {
      const keys = CHANGE_LABELS[id];
      return keys && (refs.length > 1 ? t(keys[1], { n: refs.length }) : t(keys[0]));
    };
    const cmds = refs.length
      ? commandsFor(refs)
          .filter((id) => !CHANGE_HERE.has(id))
          .map((id) => {
            const label = changeLabel(id);
            return commandItem(id, refs, label ? { label } : {});
          })
      : [];
    const plugin = refs.length === 1 ? pluginMenuEntries(refs[0]) : [];
    if (cmds.length || plugin.length) git.push('sep', ...cmds, ...plugin);
    // The explorer's file entries for the rows: files, submodules, and the tree's folders.
    const paths = targets.map((r) => entryPathOf(r.kind === 'dir' ? r.path : r.g.file.path));
    const dirs = new Set(
      targets.flatMap((r) => (r.kind === 'dir' || isDirFile(r.g.file) ? [entryPathOf(r.kind === 'dir' ? r.path : r.g.file.path)] : [])),
    );
    const gone = new Set(targets.flatMap((r) => (r.kind === 'file' && r.g.letter === 'D' ? [entryPathOf(r.g.file.path)] : [])));
    openMenu(ev, [...git, 'sep', ...fileEntries(m, { paths, root, dirs, gone, el: list.current })]);
  };

  const drawRow = (row: ChangeRow, top: number): ReactNode => {
    const style = { top, height: rowH };
    const path = row.kind === 'dir' ? row.path : row.g.file.path;
    const common = {
      style,
      depth: row.depth,
      selected: selected.has(row.id),
      cursor: sel.cursor === row.id,
      checked: mode.on ? selected.has(row.id) : undefined,
      'data-id': row.id,
      'data-path': path,
      onClick: (ev: React.MouseEvent) => onRowClick(ev, row),
      onContextMenu: (ev: React.MouseEvent) => rowMenu(ev, row),
    };
    const group = row.group;
    const act = (files: () => GroupedFile[]) => (
      <>
        {!viewOnly && (group === 'changes' || group === 'untracked') && (
          <IconButton icon={Undo2} label={t('git.discard')} danger onPress={() => discardFiles(files(), group)} />
        )}
        {!viewOnly &&
          (group === 'staged' ? (
            <IconButton icon={Minus} label={t('git.unstage')} onPress={() => unstage(files(), group)} />
          ) : (
            <IconButton icon={Plus} label={t('git.stage')} onPress={() => stage(files(), group)} />
          ))}
      </>
    );
    if (row.kind === 'dir') {
      return (
        <Tooltip key={row.id} content={row.path} placement="bottom">
          <TreeRow
            {...common}
            className="git-row git-dir-row"
            expanded={row.expanded}
            onToggle={() => toggleDir(row.id)}
            icon={<FileIcon name={leafName(row.label)} kind="dir" open={row.expanded} />}
            label={row.label}
            actions={act(() => rowFiles(targetsOf(row)))}
          />
        </Tooltip>
      );
    }
    const f = row.g.file;
    const deleted = row.g.letter === 'D';
    const isDirEntry = isDirFile(f);
    const subRoot = isDirEntry ? entryPathOf(f.path) : '';
    const canOpenRepo = isDirEntry && !!onOpenRepo && !!allRoots?.includes(subRoot);
    const mark = letterMark(row.g.letter);
    const folder = folderOf(f.path);
    return (
      <Tooltip
        key={row.id}
        placement="bottom"
        content={[f.orig ? `${f.orig} → ${f.path}` : f.path, t(`git.mark.${mark}` as MessageKey)].join('\n')}
      >
        <TreeRow
          {...common}
          className={`git-row${deleted ? ' deleted' : ''}`}
          icon={<FileIcon name={leafName(f.path)} kind={isDirEntry ? 'dir' : 'file'} />}
          label={leafName(f.path)}
          description={!tree && folder ? folder : undefined}
          decoration={{ badge: row.g.letter, color: letterColor(row.g.letter), tooltip: t(`git.mark.${mark}` as MessageKey) }}
          onDoubleClick={() => {
            if (mode.on) return;
            if (canOpenRepo) onOpenRepo(subRoot);
            else if (!isDirEntry) void openDiffs([row.g], group);
          }}
          actions={
            <>
              {!deleted && canOpenRepo && <IconButton icon={FolderGit2} label={t('git.openRepo')} onPress={() => onOpenRepo(subRoot)} />}
              {!deleted && !isDirEntry && (
                <IconButton icon={FileText} label={t('git.openFile')} onPress={() => openFiles(rowFiles(targetsOf(row)))} />
              )}
              {act(() => rowFiles(targetsOf(row)))}
            </>
          }
        />
      </Tooltip>
    );
  };

  const groupActions = (group: Group): ReactNode => {
    const files = groups[group];
    if (!files.length) return undefined;
    const reviewableFiles =
      group === 'staged' || group === 'changes'
        ? files
            .filter(({ file: f }) => !f.submodule && !f.path.endsWith('/'))
            .map(({ file: f }) => ({ path: f.path, orig: f.orig, untracked: f.kind === 'untracked' }))
        : [];
    const reviewBtn =
      BatchReviewAction && reviewableFiles.length > 0 ? (
        <BatchReviewAction machine={m} repo={root} mode={group === 'staged' ? 'staged' : 'worktree'} files={reviewableFiles} />
      ) : null;
    if (viewOnly) return reviewBtn ?? undefined;
    const whole = group === 'changes' && !groups.merge.length;
    return (
      <>
        {reviewBtn}
        {(group === 'changes' || group === 'untracked') && (
          <IconButton icon={Undo2} label={t('git.discardAll')} danger onPress={() => discardFiles(files, group)} />
        )}
        {group === 'staged' ? (
          <IconButton
            icon={Minus}
            label={t('git.unstageAll')}
            onPress={() => {
              prepareListAction(group, true);
              void runGit(m, root, 'unstage', groupAction(group, files, true));
            }}
          />
        ) : (
          <IconButton
            icon={Plus}
            label={t('git.stageAll')}
            onPress={() => {
              prepareListAction(group, true);
              void runGit(m, root, 'stage', groupAction(group, files, whole, separate));
            }}
          />
        )}
      </>
    );
  };

  // ---- the selection mode's bar: what the rows checked take, each
  // counting the rows it applies to (docs/features/52, Selection) ----
  const checked = navigable.filter((r) => selected.has(r.id));
  const byGroup = (gs: readonly Group[]) => rowFiles(checked.filter((r) => gs.includes(r.group)));
  const toStage = byGroup(['merge', 'changes', 'untracked']);
  const toUnstage = byGroup(['staged']);
  const toDiscard = byGroup(['changes', 'untracked']);
  const toOpen = rowFiles(checked.filter((r) => r.kind === 'file' && !isDirFile(r.g.file)));
  const none: DisabledReason = { text: t('git.reason.none') };
  const batch: ActionBarItem[] = [
    {
      id: 'git.batch.open',
      label: t('git.batch.open', { n: toOpen.length }),
      icon: FileDiff,
      priority: 10,
      disabledReason: toOpen.length ? undefined : none,
      onPress: () => void openDiffs(toOpen, checked.find((r) => r.kind === 'file')?.group ?? 'changes'),
    },
    {
      id: 'git.batch.stage',
      label: t('git.batch.stage', { n: toStage.length }),
      icon: Plus,
      priority: 30,
      disabledReason: ro ?? (toStage.length ? undefined : none),
      onPress: () => stage(toStage, 'changes'),
    },
    {
      id: 'git.batch.unstage',
      label: t('git.batch.unstage', { n: toUnstage.length }),
      icon: Minus,
      priority: 20,
      disabledReason: ro ?? (toUnstage.length ? undefined : none),
      onPress: () => unstage(toUnstage, 'staged'),
    },
    {
      id: 'git.batch.discard',
      label: t('git.batch.discard', { n: toDiscard.length }),
      icon: Undo2,
      priority: 0,
      danger: true,
      disabledReason: ro ?? (toDiscard.length ? undefined : none),
      onPress: () => discardFiles(toDiscard, 'changes'),
    },
  ];

  const commitKey = isMac ? '⌘↵' : 'Ctrl+Enter';
  // One line that never wraps, the amend box giving way first: what an AI
  // action adds goes below it (its notes), never into it.
  const commitRow = (aiButton?: ReactNode) => (
    <div className="git-commit-row">
      <label className="git-amend small">
        <input type="checkbox" checked={amend} onChange={(e) => toggleAmend(e.target.checked)} />
        <span className="ellipsis">{t('git.commit.amend')}</span>
      </label>
      <span className="spacer" />
      {aiButton}
      <Tooltip content={t('git.commit.button')} shortcut={commitKey} disabledReason={busy ? 'running' : undefined}>
        <button type="button" className="primary" {...disabledTriggerProps(busy ? 'running' : undefined)} onClick={() => void commit()}>
          <Check aria-hidden /> {t(amend ? 'git.commit.amendButton' : 'git.commit.button')}
        </button>
      </Tooltip>
    </div>
  );

  return (
    <div className="git-tab">
      {mode.on && (
        <SelectionBar
          count={checked.length}
          total={navigable.length}
          onSelectAll={(all) =>
            setSel((s) =>
              all
                ? selectAll(
                    s,
                    navigable.map((r) => r.id),
                  )
                : clearKeepCursor(s),
            )
          }
          onDone={() => mode.set(false)}
          actions={batch}
        />
      )}
      {!viewOnly && (
        <div className="git-commit">
          <textarea
            ref={box}
            className="git-message"
            style={boxHeight ? { height: boxHeight } : undefined}
            rows={Math.min(8, Math.max(2, message.split('\n').length))}
            spellCheck={false}
            value={message}
            placeholder={t('git.commit.placeholder', { branch: branch ?? 'HEAD', key: commitKey })}
            {...mention.fieldProps}
            onChange={(e) => {
              cancelPrefill();
              setDraft(e.target.value);
              mention.onCaret(e.target.selectionStart);
            }}
            onSelect={(e) => mention.onCaret(e.currentTarget.selectionStart)}
            onKeyDown={(e) => {
              if (mention.onKeyDown(e)) return;
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                e.stopPropagation();
                void commit();
              }
            }}
          />
          {mention.popup}
          {CommitAiAction ? (
            <CommitAiAction
              machine={m}
              repo={root}
              stagedCount={groups.staged.length}
              stagedFingerprint={stagedFingerprint}
              draft={message}
              amend={amend}
              busy={!!busy}
              onApplyDraft={(text) => {
                cancelPrefill();
                panelMemory(m, root).amendPrefill = undefined;
                setDraft(text);
              }}
              layout={(button, notes) => (
                <>
                  {commitRow(button)}
                  {notes}
                </>
              )}
            />
          ) : (
            commitRow()
          )}
        </div>
      )}
      <div
        ref={setList}
        className="git-groups tree ui-marquee-host"
        role="tree"
        tabIndex={0}
        aria-label={t('git.changes')}
        aria-multiselectable
        data-selecting={mode.on ? '' : undefined}
        onKeyDown={onKey}
        onPointerDown={marquee.onPointerDown}
        onScroll={(e) => {
          setAnchoredTop(undefined);
          panelMemory(m, root).scroll = e.currentTarget.scrollTop;
          view.onScroll(e);
        }}
        // The empty space's menu: the view's, then the panel's.
        onContextMenu={(e) => {
          if (!e.defaultPrevented && !(e.target as Element).closest('.tree-row')) openMenu(e, [viewItem(), 'sep', ...panelMenu()]);
        }}
      >
        {status?.truncated && <div className="git-cut muted small">{t('git.truncated')}</div>}
        {!status && !st?.error ? (
          <PlaceholderRows rowHeight={rowH} />
        ) : (
          GROUPS.filter(shown).map((g) => (
            <ChangeSection
              key={g}
              group={g}
              count={groups[g].length}
              rows={rows[g]}
              actions={groupActions(g)}
              view={scrollView}
              rowH={rowH}
              drawRow={drawRow}
            />
          ))
        )}
        <Marquee rect={marquee.rect} />
      </div>
    </div>
  );
}

/** The keyboard's view of the rows. */
function navRows(rows: readonly ChangeRow[]): NavRow[] {
  return rows.map((r) => ({
    id: r.id,
    parent: r.parent,
    expanded: r.kind === 'dir' ? r.expanded : undefined,
    label: r.kind === 'dir' ? r.label : leafName(r.g.file.path),
  }));
}

/** A group of changes: a collapsible section whose rows are drawn only
 * while in view of the list (view: its scroll position and height). */
function ChangeSection(p: {
  group: Group;
  count: number;
  rows: ChangeRow[];
  actions?: ReactNode;
  view: { top: number; height: number };
  rowH: number;
  drawRow(row: ChangeRow, top: number): ReactNode;
}) {
  const body = useRef<HTMLDivElement>(null);
  // Where the rows start in the list, measured once drawn (sections above
  // open and close).
  const [offset, setOffset] = useState(0);
  useLayoutEffect(() => {
    const o = body.current?.offsetTop ?? 0;
    if (o !== offset) setOffset(o);
  });
  const n = p.rows.length;
  const [first, end] = visibleRange(n, p.rowH, p.view.top - offset, p.view.height || n * p.rowH);
  const last = Math.max(first, end);
  return (
    <Section id={`git.${p.group}`} className={`git-section-${p.group}`} title={t(GROUP_TITLE[p.group])} count={p.count} actions={p.actions}>
      <div ref={body} className="git-rows" style={{ height: n * p.rowH }}>
        {p.rows.slice(first, last).map((r, i) => p.drawRow(r, (first + i) * p.rowH))}
      </div>
    </Section>
  );
}

/** Abort of a merge, rebase, cherry-pick or revert under way, after asking:
 * the conflicts resolved so far and what it applied are given up. */
async function abortOp(m: string, root: string, state: string) {
  const ok = await confirmDialog({
    title: t('git.abort.title'),
    message: t(`git.abort.${state}` as 'git.abort.merge'),
    confirm: t('git.abort'),
    danger: true,
  });
  if (ok) await runGit(m, root, 'abort', { op: state });
}

function StateBanner({ m, root, state }: { m: string; root: string; state: string }) {
  const viewOnly = useStore((s) => s.viewOnly);
  return (
    <NoticeBar
      data-git-state={state}
      tone="warning"
      text={t(`git.state.${state}` as 'git.state.merge')}
      actions={
        viewOnly
          ? []
          : [
              { label: t('git.abort'), onPress: () => void abortOp(m, root, state) },
              { label: t('git.continue'), primary: true, onPress: () => void runGit(m, root, 'continue', { op: state }) },
            ]
      }
    />
  );
}
