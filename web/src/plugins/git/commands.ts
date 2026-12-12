// The Git panel's operations as commands (backend/kernel/config/keybindings:
// git.stage, git.unstage, git.branch.*, git.tag.create, git.stash.*):
// the palette and a key the user binds reach them, and the panel's and diff's
// menus offer them as their items (docs/features/31-git.md).
//
// - Repository commands act on a repository (objects.ts repo): the one a menu
//   gives; without one, the repository the Git panel shows (the one used last),
//   else that of the focused pane's directory. Creating a branch or a tag also
//   acts on a commit (objects.ts commit), at it rather than at HEAD.
// - Stage and Unstage act on Git changes (objects.ts gitChange), one or
//   several at once; without targets they act on the focused Git diff pane
//   when it shows a working-tree or staged change.
import { Archive, GitBranchPlus, Minus, Plus, Tag } from 'lucide-react';
import { workingCopies } from '../../editor/workingCopy';
import { t } from '../../i18n';
import { refsOf, type GitChangeRef, type RepoRef } from '../../objects';
import { useStore } from '../../state/store';
import { followedDir, recentDirectory } from '../../state/panelScope';
import { terms } from '../../state/terms';
import * as L from '../../term/layout';
import type { CommandDef, CommandTargets, IconComponent, RunOptions } from '../api';
import { errorText, gitApi } from './api';
import { createBranch, createTag, diffOf, dirtyDiffs, renameBranch, stashPush } from './ops';
import { notifyChangeAction, shownRepo } from './shownRepo';
import { repoKey, runGit, useGit } from './state';

/** A repository a command acts on, with its current branch (none on a
 * detached HEAD). */
interface Target {
  ref: RepoRef;
  branch?: string;
}

/** The current branch of a repository a panel watches (its status, else
 * what was read of it first). */
function branchOf(ref: RepoRef): string | undefined {
  const st = useGit.getState().repos[repoKey(ref.m, ref.repo)];
  return st?.status ? st.status.branch : st?.info?.branch;
}

/** The repository of the focused pane's directory (or the pane focused
 * last's, else the machine's home), as a Git panel following it shows; a
 * directory in none says so. */
export async function focusedRepo(): Promise<Target | undefined> {
  const s = useStore.getState();
  const m = s.machineId;
  if (!m) return undefined;
  const dir = followedDir(m, undefined, 'any') ?? recentDirectory(m, undefined, 'any') ?? s.machines[m]?.info?.home;
  if (!dir) return undefined;
  try {
    const info = await gitApi.repo(m, dir);
    return { ref: { kind: 'repo', m, repo: info.root }, branch: info.branch };
  } catch (e) {
    s.toast(errorText(e), undefined, undefined, 'error');
    return undefined;
  }
}

/** The repository of the targets, else the Git panel's, else the focused
 * pane's. */
async function targetOf(targets?: CommandTargets): Promise<Target | undefined> {
  const given = targets ? refsOf(targets, 'repo')[0] : shownRepo();
  return given ? { ref: given, branch: branchOf(given) } : focusedRepo();
}

const viewOnly = () => useStore.getState().viewOnly;

/** The change shown in the focused Git diff pane (working tree or index),
 * when one has focus: what git.stage / git.unstage act on without targets. */
function focusedChange(): { ref: GitChangeRef; pane: string; orig?: string } | undefined {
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

/** Whether a dirty working-tree or staged diff buffer exists for (m, repo, path). */
function hasDirtyDiff(m: string, repo: string, path: string, mode?: 'worktree' | 'staged'): boolean {
  if (workingCopies.hasDirtyGitResource(m, repo, path, mode)) return true;
  if (!dirtyDiffs.size) return false;
  const layout = terms.layout(m);
  if (!layout) return false;
  for (const ws of layout.workspaces) {
    for (const tab of ws.tabs) {
      for (const k of L.tabPanes(tab)) {
        if (!dirtyDiffs.has(k)) continue;
        const leaf = L.leafOf(tab.root, k);
        if (!leaf || !L.isPluginLeaf(leaf) || leaf.view.plugin !== 'git' || leaf.view.kind !== 'diff') continue;
        const d = diffOf(leaf.view);
        if ((!mode || d.mode === mode) && d.repo === repo && d.path === path) return true;
      }
    }
  }
  return false;
}

/** Paths to pass to git unstage for a change (including a rename's old path so
 * its deletion does not stay staged). */
function unstagePathsFor(ref: GitChangeRef, orig?: string): string[] {
  if (orig) return [ref.path, orig];
  const f = useGit.getState().repos[repoKey(ref.m, ref.repo)]?.status?.files.find((x) => x.path === ref.path);
  if (f?.orig) return [f.path, f.orig];
  const layout = terms.layout(ref.m);
  if (layout) {
    for (const ws of layout.workspaces) {
      for (const tab of ws.tabs) {
        for (const k of L.tabPanes(tab)) {
          const leaf = L.leafOf(tab.root, k);
          if (!leaf || !L.isPluginLeaf(leaf) || leaf.view.plugin !== 'git' || leaf.view.kind !== 'diff') continue;
          const d = diffOf(leaf.view);
          if (d.mode === 'staged' && d.repo === ref.repo && d.path === ref.path && d.orig) return [ref.path, d.orig];
        }
      }
    }
  }
  return [ref.path];
}

/** Groups changes by machine and repository in order. */
function byRepo(refs: readonly GitChangeRef[]): Array<{ m: string; repo: string; refs: GitChangeRef[] }> {
  const groups = new Map<string, { m: string; repo: string; refs: GitChangeRef[] }>();
  for (const r of refs) {
    const k = repoKey(r.m, r.repo);
    const g = groups.get(k);
    if (g) g.refs.push(r);
    else groups.set(k, { m: r.m, repo: r.repo, refs: [r] });
  }
  return [...groups.values()];
}

function stageOrUnstage(staged: boolean): CommandDef {
  return {
    targets: ['gitChange'],
    multiple: true,
    icon: staged ? Minus : Plus,
    labelMany: staged ? 'git.unstageMany' : 'git.stageMany',
    enabled(targets) {
      if (viewOnly()) return false;
      if (targets) return refsOf(targets, 'gitChange').some((r) => r.staged === staged);
      const cur = focusedChange();
      return !!cur && cur.ref.staged === staged;
    },
    disabledReason(targets) {
      if (viewOnly()) return 'viewOnly';
      if (targets) return { text: t(staged ? 'git.reason.notStaged' : 'git.reason.alreadyStaged') };
      const cur = focusedChange();
      if (!cur) return { text: t('git.reason.noChange') };
      return { text: t(staged ? 'git.reason.notStaged' : 'git.reason.alreadyStaged') };
    },
    run(targets) {
      if (viewOnly()) return;
      const cur = targets ? undefined : focusedChange();
      const refs = targets
        ? refsOf(targets, 'gitChange').filter((r) => r.staged === staged)
        : cur && cur.ref.staged === staged
          ? [cur.ref]
          : [];
      if (!refs.length) return;
      const mode = staged ? 'staged' : 'worktree';
      if ((cur && dirtyDiffs.has(cur.pane)) || refs.some((r) => hasDirtyDiff(r.m, r.repo, r.path, mode))) {
        useStore.getState().toast(t('git.diff.saveFirst'));
        return;
      }
      for (const g of byRepo(refs)) {
        notifyChangeAction(g.m, g.repo, staged);
        const paths = staged ? g.refs.flatMap((r) => unstagePathsFor(r, cur?.orig)) : g.refs.map((r) => r.path);
        void runGit(g.m, g.repo, staged ? 'unstage' : 'stage', { paths });
      }
    },
  };
}

/** A command on a repository; with needsBranch only while HEAD is on a
 * branch (told when it turns out not to be, from the palette). */
function onRepo(o: { icon?: IconComponent; needsBranch?: boolean; run(at: Target, anchor: RunOptions['anchor']): unknown }): CommandDef {
  return {
    targets: ['repo'],
    ...(o.icon ? { icon: o.icon } : {}),
    enabled: (targets) =>
      !viewOnly() && (targets ? !o.needsBranch || refsOf(targets, 'repo').every((r) => !!branchOf(r)) : !!useStore.getState().machineId),
    disabledReason: (targets) => (viewOnly() ? 'viewOnly' : o.needsBranch && targets ? { text: t('git.reason.noBranch') } : undefined),
    run(targets, opts) {
      // Where it was started, kept while the repository is looked up.
      const anchor = opts?.anchor;
      void targetOf(targets).then((at) => {
        if (!at) return;
        if (o.needsBranch && !at.branch) return useStore.getState().toast(t('git.reason.noBranch'));
        return o.run(at, anchor);
      });
    },
  };
}

/** A command on a repository, or on a commit of one (objects.ts commit):
 * there rather than at HEAD (the commit menu's Create Branch Here…). */
function onRepoOrCommit(o: {
  icon: IconComponent;
  run(m: string, repo: string, at: string | undefined, anchor: RunOptions['anchor']): unknown;
}): CommandDef {
  const repo = onRepo({ icon: o.icon, run: ({ ref }, anchor) => o.run(ref.m, ref.repo, undefined, anchor) });
  const commitOf = (targets?: CommandTargets) => (targets ? refsOf(targets, 'commit')[0] : undefined);
  return {
    ...repo,
    targets: ['repo', 'commit'],
    enabled: (targets) => (commitOf(targets) ? !viewOnly() : repo.enabled!(targets)),
    disabledReason: (targets) => (commitOf(targets) ? (viewOnly() ? 'viewOnly' : undefined) : repo.disabledReason!(targets)),
    run(targets, opts) {
      const c = commitOf(targets);
      if (!c) return repo.run(targets, opts);
      void o.run(c.m, c.repo, c.hash, opts?.anchor);
    },
  };
}

export const gitCommands: Record<string, CommandDef> = {
  'git.stage': stageOrUnstage(false),
  'git.unstage': stageOrUnstage(true),
  'git.branch.create': onRepoOrCommit({ icon: GitBranchPlus, run: (m, repo, at, anchor) => createBranch(m, repo, at, anchor) }),
  'git.branch.createNoCheckout': onRepo({ run: ({ ref }, anchor) => createBranch(ref.m, ref.repo, undefined, anchor, false) }),
  'git.branch.rename': onRepo({ needsBranch: true, run: ({ ref, branch }, anchor) => renameBranch(ref.m, ref.repo, branch!, anchor) }),
  'git.tag.create': onRepoOrCommit({ icon: Tag, run: (m, repo, at, anchor) => createTag(m, repo, at, anchor) }),
  'git.stash.push': onRepo({ icon: Archive, run: ({ ref }, anchor) => stashPush(ref.m, ref.repo, { anchor }) }),
  'git.stash.pushTracked': onRepo({ run: ({ ref }, anchor) => stashPush(ref.m, ref.repo, { untracked: false, anchor }) }),
};
