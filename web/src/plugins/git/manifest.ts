// Lightweight static manifest for the Git plugin: shared by the lazy shell
// in plugins/index.ts and the full plugin in index.ts/commands.ts so diff/graph
// view titles, keepMounted, and target-aware command enabled() predicates never drift.
import { FileDiff, GitBranch, GitGraph } from 'lucide-react';
import { t } from '../../i18n';
import { refsOf, type GitChangeRef } from '../../objects';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import * as L from '../../workbench/layout';
import type { CommandTargets } from '../api';
import type { LazyPluginStub } from '../lazy';

export type DiffMode = 'worktree' | 'staged' | 'commit' | 'compare';

/** A diff pane's fields ({view: {plugin: 'git', kind: 'diff', …}}). */
export interface DiffView {
  repo: string;
  path: string;
  mode: DiffMode;
  /** The commit (commit), or the left side (compare). */
  rev?: string;
  /** The right side of a compare. */
  rev2?: string;
  /** The path on the left of a rename. */
  orig?: string;
  /** The left path of the revisions' rename (commit, compare), kept while
   * the pane shows the working tree or the index, to come back to. */
  revOrig?: string;
  /** The parent a commit is shown against (from 1). */
  parent?: number;
  /** Shown untracked: nothing on the left. */
  untracked?: boolean;
}

/** Parses a diff pane's view fields ({view: {plugin: 'git', kind: 'diff', …}}). */
export function diffOf(view: Record<string, unknown>): DiffView {
  const s = (k: string) => (typeof view[k] === 'string' ? (view[k] as string) : undefined);
  return {
    repo: s('repo') ?? '',
    path: s('path') ?? '',
    mode: (s('mode') as DiffMode) ?? 'worktree',
    rev: s('rev'),
    rev2: s('rev2'),
    orig: s('orig'),
    revOrig: s('revOrig'),
    parent: typeof view.parent === 'number' ? view.parent : undefined,
    untracked: view.untracked === true || undefined,
  };
}

export const baseName = (p: string): string => {
  const s = p.replace(/\/+$/, '');
  const i = s.lastIndexOf('/');
  return i < 0 ? s : s.slice(i + 1) || '/';
};

export const join = (root: string, rel: string): string => `${root.replace(/\/+$/, '')}/${rel}`;

export const parentOf = (p: string): string => {
  const s = p.replace(/\/+$/, '');
  const i = s.lastIndexOf('/');
  return i <= 0 ? '/' : s.slice(0, i);
};

export const short = (h: string): string => h.slice(0, 7);

export function diffTitle(d: DiffView): string {
  const name = baseName(d.path);
  switch (d.mode) {
    case 'worktree':
      return t('git.diff.worktreeTitle', { name });
    case 'staged':
      return t('git.diff.stagedTitle', { name });
    case 'commit':
      return `${name} (${short(d.rev ?? '')})`;
    default:
      return `${name} (${short(d.rev ?? '')} ↔ ${short(d.rev2 ?? '')})`;
  }
}

/** The change shown in the focused Git diff pane (working tree or index),
 * when one has focus: what git.stage / git.unstage act on without targets. */
export function focusedGitChange(): { ref: GitChangeRef; pane: string; orig?: string } | undefined {
  const m = useStore.getState().machineId;
  if (!m) return undefined;
  const layout = terms.layout(m);
  const focused = layout && L.focusedPane(layout);
  const leaf = focused ? L.findLeaf(layout, focused) : undefined;
  if (!leaf || !L.isPluginLeaf(leaf) || leaf.view.plugin !== 'git' || leaf.view.kind !== 'diff') return undefined;
  const d = diffOf(leaf.view);
  if (!d.repo || !d.path || (d.mode !== 'worktree' && d.mode !== 'staged')) return undefined;
  return {
    ref: { kind: 'gitChange', m, repo: d.repo, path: d.path, staged: d.mode === 'staged' },
    pane: L.viewKey(leaf.view.id),
    orig: d.orig,
  };
}

const viewOnly = () => useStore.getState().viewOnly;

function stageOrUnstageEnabled(staged: boolean, targets?: CommandTargets): boolean {
  if (viewOnly()) return false;
  if (targets) return refsOf(targets, 'gitChange').some((r) => r.staged === staged);
  const cur = focusedGitChange();
  return !!cur && cur.ref.staged === staged;
}

const repoEnabled = (targets?: CommandTargets): boolean =>
  !viewOnly() && (targets ? refsOf(targets, 'repo').length > 0 : !!useStore.getState().machineId);

const repoOrCommitEnabled = (targets?: CommandTargets): boolean =>
  !viewOnly() && (targets ? refsOf(targets, 'commit').length > 0 || refsOf(targets, 'repo').length > 0 : !!useStore.getState().machineId);

export const gitManifest = {
  id: 'git',
  title: 'git.title',
  description: 'git.description',
  icon: GitBranch,
  activationEvents: ['onService:git.repo', 'onView:files', 'onPane:files.editor'],
  settings: { section: 'git' },
  panels: [{ id: 'git', title: 'git.title', icon: GitBranch, command: 'view.panel.git' }],
  hasAgentContext: ['gitChange', 'commit'],
  paneViews: {
    graph: {
      icon: GitGraph,
      title: (_m, v) => t('git.graph.title', { repo: baseName(String(v.repo ?? '')) }),
      directory: (_m, v) => (typeof v.repo === 'string' ? v.repo : undefined),
    },
    diff: {
      icon: FileDiff,
      title: (_m, v) => diffTitle(diffOf(v)),
      path: (_m, v) => {
        const d = diffOf(v);
        return d.repo && d.path ? join(d.repo, d.path) : undefined;
      },
      directory: (_m, v) => {
        const d = diffOf(v);
        return d.repo && d.path ? parentOf(join(d.repo, d.path)) : undefined;
      },
      keepMounted: () => 'document' as const,
    },
  },
  commands: {
    'git.graph': {},
    'git.stage': {
      targets: ['gitChange'],
      multiple: true,
      enabled: (targets?: CommandTargets) => stageOrUnstageEnabled(false, targets),
    },
    'git.unstage': {
      targets: ['gitChange'],
      multiple: true,
      enabled: (targets?: CommandTargets) => stageOrUnstageEnabled(true, targets),
    },
    'git.branch.create': { targets: ['repo', 'commit'], enabled: repoOrCommitEnabled },
    'git.branch.createNoCheckout': { targets: ['repo'], enabled: repoEnabled },
    'git.branch.rename': { targets: ['repo'], enabled: repoEnabled },
    'git.tag.create': { targets: ['repo', 'commit'], enabled: repoOrCommitEnabled },
    'git.stash.push': { targets: ['repo'], enabled: repoEnabled },
    'git.stash.pushTracked': { targets: ['repo'], enabled: repoEnabled },
  },
} as const satisfies LazyPluginStub;
