// The Git panel's operations that ask for a name, as commands (backend/
// kernel/config/keybindings: git.branch.*, git.tag.create, git.stash.*):
// the palette and a key the user binds reach them, and the panel's menu
// offers them as their items (docs/features/31-git.md). Each acts on a
// repository (objects.ts repo): the one its menu gives; without one, the
// repository the Git panel shows (the one used last), else that of the
// focused pane's directory. Creating a branch or a tag also acts on a
// commit (objects.ts commit), at it rather than at HEAD. What it asks
// opens under the control it was started from, else at the top of the
// window, where the palette was (RunOptions.anchor).
import { Archive, GitBranchPlus, Tag } from 'lucide-react';
import { t } from '../../i18n';
import { refsOf, type RepoRef } from '../../objects';
import { useStore } from '../../state/store';
import type { CommandDef, CommandTargets, IconComponent, RunOptions } from '../api';
import { errorText, gitApi } from './api';
import { gitFollowedDir, gitRecentDir } from './GitPanel';
import { createBranch, createTag, renameBranch, stashPush } from './ops';
import { shownRepo } from './shownRepo';
import { repoKey, useGit } from './state';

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
  const dir = gitFollowedDir() ?? gitRecentDir() ?? s.machines[m]?.info?.home;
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
  'git.branch.create': onRepoOrCommit({ icon: GitBranchPlus, run: (m, repo, at, anchor) => createBranch(m, repo, at, anchor) }),
  'git.branch.createNoCheckout': onRepo({ run: ({ ref }, anchor) => createBranch(ref.m, ref.repo, undefined, anchor, false) }),
  'git.branch.rename': onRepo({ needsBranch: true, run: ({ ref, branch }, anchor) => renameBranch(ref.m, ref.repo, branch!, anchor) }),
  'git.tag.create': onRepoOrCommit({ icon: Tag, run: (m, repo, at, anchor) => createTag(m, repo, at, anchor) }),
  'git.stash.push': onRepo({ icon: Archive, run: ({ ref }, anchor) => stashPush(ref.m, ref.repo, { anchor }) }),
  'git.stash.pushTracked': onRepo({ run: ({ ref }, anchor) => stashPush(ref.m, ref.repo, { untracked: false, anchor }) }),
};
