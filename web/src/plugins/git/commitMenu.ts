// The menu of a commit, the same in the graph and in the Git panel's
// history (one object, one menu: docs/features/31-git.md): check it out,
// a branch or a tag there, merge it into the current branch, cherry-pick,
// revert, reset the current branch to it, then copying its hash and
// subject. The graph adds Compare with HEAD; the history Open in Graph.
// What changes the repository is left out of a view-only page's.
import { confirmDialog } from '../../dialog';
import type { MenuEntry } from '../../contextMenu';
import { t } from '../../i18n';
import type { Commit } from './api';
import { fileEntries } from './fileMenu';
import { copy, createBranch, createTag, join, reset, short } from './ops';
import { runGit } from './state';

export interface CommitMenuOptions {
  viewOnly: boolean;
  /** The current branch's name (undefined: a detached HEAD). */
  current?: string;
  /** HEAD's commit. */
  head?: string;
  /** What comes before Copy Hash (Compare with HEAD, Open in Graph). */
  more?: MenuEntry[];
}

export function commitEntries(m: string, repo: string, c: Commit, o: CommitMenuOptions): MenuEntry[] {
  const run = (action: string, params: Record<string, unknown> = {}) => void runGit(m, repo, action, params);
  const merge = c.parents.length > 1;
  const ro = o.viewOnly;
  return [
    { label: t('git.graph.checkout'), disabled: ro, run: () => run('checkout', { rev: c.hash }) },
    { label: t('git.branch.createHere'), disabled: ro, run: () => void createBranch(m, repo, c.hash) },
    { label: t('git.tag.createHere'), disabled: ro, run: () => void createTag(m, repo, c.hash) },
    'sep',
    {
      label: t('git.graph.merge', { branch: o.current ?? 'HEAD' }),
      disabled: ro || c.hash === o.head,
      run: () => run('merge', { ref: c.hash }),
    },
    { label: t('git.graph.cherryPick'), disabled: ro, run: () => run('cherryPick', { rev: c.hash, parent: merge ? 1 : undefined }) },
    { label: t('git.graph.revert'), disabled: ro, run: () => run('revert', { rev: c.hash, parent: merge ? 1 : undefined }) },
    {
      label: t('git.graph.reset', { branch: o.current ?? 'HEAD' }),
      disabled: ro,
      submenu: (['soft', 'mixed', 'hard'] as const).map((mode) => ({
        label: t(`git.reset.${mode}` as 'git.reset.soft'),
        danger: mode === 'hard',
        run: () => void reset(m, repo, c.hash, mode, o.current),
      })),
    },
    'sep',
    ...(o.more ?? []),
    { label: t('git.graph.copyHash'), run: () => copy(c.hash) },
    { label: t('git.graph.copyShortHash'), run: () => copy(short(c.hash)) },
    { label: t('git.graph.copySubject'), run: () => copy(c.subject) },
  ];
}

/** Rebase of the current branch onto another, after asking: it rewrites
 * the current branch's commits that the other does not have, which then
 * differ from any pushed copy of them. */
export async function rebaseOnto(m: string, repo: string, onto: string, current: string) {
  const ok = await confirmDialog({
    title: t('git.rebase.title', { current, onto }),
    message: t('git.rebase.message', { current, onto }),
    confirm: t('git.rebase.confirm'),
  });
  if (ok) await runGit(m, repo, 'rebase', { onto });
}

/** The menu of a file a commit or a comparison changed: Open Changes,
 * then the explorer's entries for the file in the working tree (Open, Copy
 * Path, Copy Relative Path, Download, Reveal…), none of which a file the
 * change deleted has. */
export function changedFileEntries(m: string, repo: string, path: string, o: { openChanges(): void; deleted?: boolean }): MenuEntry[] {
  const abs = join(repo, path);
  return [
    { label: t('git.openDiff'), run: o.openChanges },
    'sep',
    ...fileEntries(m, { paths: [abs], root: repo, gone: o.deleted ? new Set([abs]) : undefined }),
  ];
}
