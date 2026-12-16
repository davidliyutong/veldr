// The Git plugin's searchable lists (ui/Dropdown.tsx pick): the
// branch picker of the panel (check out a local, remote or tag ref, or
// create a branch from what is typed), a ref to create a branch from or
// to check out detached, a remote and a remote's branch. They read the
// refs when opened and stay fast with thousands of them (only the rows in
// view are drawn). With them, what acts on a chosen remote: Fetch From…,
// Pull From…, Push To… and publishing a branch, which asks for the remote
// when there are several; the question before a pull or push that the
// setting git.confirmSync asks; and the rows of the panel's list of
// repositories.

import {
  Cloud,
  FolderGit2,
  GitBranch,
  GitBranchPlus,
  GitCommitHorizontal,
  GitFork,
  Package,
  Pencil,
  Plus,
  Tag as TagIcon,
  Trash2,
} from 'lucide-react';
import { confirmDialog } from '@workspace/ui/dialogState';
import { confirmOrStopAsking } from '@host/askAgain';
import { settingValue } from '@host/settings';
import { pick, type PickAnchor, type DropdownItem } from '@workspace/ui';
import { useStore } from '@host/windowState';
import { t } from '@host/i18n';
import { gitApi, errorText, type Branch, type NestedKind, type RepoInfo, type Tag, type WorktreeInfo } from './api';
import { ago } from './shared';
import { baseName, checkoutRemote, createBranch, deleteBranch, renameBranch, short } from './ops';
import { badRefName } from './prompt';
import { runGit } from './state';

const toast = (e: unknown) => useStore.getState().toast(errorText(e), undefined, undefined, 'error');

const inside = (p: string, dir: string) => p.startsWith(dir === '/' ? '/' : dir + '/');

/** What a repository's own reading says it is: a linked worktree's git
 * directory is not the common one, a submodule's is in its parent's
 * .git/modules. */
export function kindOfInfo(info: Pick<RepoInfo, 'gitDir' | 'commonDir'>): NestedKind {
  if (info.gitDir !== info.commonDir) return 'worktree';
  return info.gitDir.split('/').includes('modules') ? 'submodule' : 'repo';
}

const KIND_GROUP: Record<NestedKind, 'git.repos.nested' | 'git.repos.submodules' | 'git.repos.worktrees'> = {
  repo: 'git.repos.nested',
  submodule: 'git.repos.submodules',
  worktree: 'git.repos.worktrees',
};

/** The rows of the panel's list of repositories (the one it follows, those
 * it is nested in, those nested in them). Each is named by its folder,
 * which a narrow list never cuts first, beside its path from the outermost
 * one (that one's own with ~ for home), cut at its start when long so the
 * end that tells them apart stays, and its branch when the panel read it;
 * the full path is its tooltip, and the search matches name and path. The
 * outermost comes first; the others are grouped by what their .git is
 * (nested repositories, submodules, worktrees), as kinds (from the
 * outermost's reading) or their own reading say; one of neither is listed
 * after the outermost. */
export function repoItems(
  roots: readonly string[],
  o: {
    kinds?: Readonly<Record<string, NestedKind>>;
    worktrees?: Readonly<Record<string, WorktreeInfo>>;
    info?: (root: string) => RepoInfo | undefined;
    home?: string;
  } = {},
): DropdownItem[] {
  const wts = o.worktrees;
  const top =
    roots.find((r) => roots.every((x) => x === r || inside(x, r) || (!!wts?.[x] && !wts[x].main))) ??
    roots.find((r) => wts?.[r]?.main) ??
    roots[0];
  const home = o.home && o.home !== '/' ? o.home.replace(/\/+$/, '') : undefined;
  const where = (r: string) =>
    r !== top && top && inside(r, top)
      ? r.slice(top === '/' ? 1 : top.length + 1)
      : home && (r === home || inside(r, home))
        ? '~' + r.slice(home.length)
        : r;
  const hasLinkedWorktrees = !!wts && roots.some((x) => !!wts[x] && !wts[x].main);
  const rows = roots.map((r) => {
    const info = o.info?.(r);
    const wt = wts?.[r];
    const kind = r === top ? undefined : (o.kinds?.[r] ?? (wt && !wt.main ? 'worktree' : info?.gitDir ? kindOfInfo(info) : undefined));
    const branch = info?.branch ?? wt?.branch;
    const detached = !branch && wt?.head ? `${t('git.worktree.detached')} ${short(wt.head)}` : undefined;
    const refLabel = branch ?? detached;
    const mainTag = wt?.main && hasLinkedWorktrees ? t('git.repos.mainWorktree') : undefined;
    return {
      value: r,
      label: baseName(r),
      description: [where(r), refLabel, mainTag].filter(Boolean).join(' · '),
      clipStart: true,
      title: [r, refLabel, mainTag].filter(Boolean).join('\n'),
      keywords: [r, branch, wt?.head, mainTag].filter(Boolean).join(' '),
      icon: kind === 'worktree' ? <GitFork /> : kind === 'submodule' ? <Package /> : <FolderGit2 />,
      group: kind && t(KIND_GROUP[kind]),
    };
  });
  // The outermost first: the list puts the rows of no group with it, then
  // each group (Dropdown's groups keep the order of their first row).
  return [...rows.filter((x) => x.value === top), ...rows.filter((x) => x.value !== top)];
}

/** A remote branch's remote: the longest of the remotes its name starts
 * with (a remote's name may have a /), else what is before the first /. */
export function remoteOf(name: string, remotes: readonly string[]): string {
  let best = '';
  for (const r of remotes) if (name.startsWith(r + '/') && r.length > best.length) best = r;
  return best || name.slice(0, name.indexOf('/'));
}

/** What a local branch's row says about its upstream. */
export function trackText(b: Branch): string | undefined {
  if (!b.upstream) return undefined;
  if (b.gone) return t('git.pick.gone', { upstream: b.upstream });
  const counts = [b.ahead ? `↑${b.ahead}` : '', b.behind ? `↓${b.behind}` : ''].filter(Boolean).join(' ');
  return counts ? `${b.upstream} ${counts}` : b.upstream;
}

/** A commit's line: its subject and how long ago it was made. */
const detailOf = (subject: string | undefined, date: number) => [subject, date ? ago(date) : ''].filter(Boolean).join(' · ');

/** The rows of refs: local branches, each remote's branches under its
 * name, tags; values b:<name>, r:<name>, t:<name>. */
export function refItems(branches: readonly Branch[], tags: readonly Tag[], remotes: readonly string[]): DropdownItem[] {
  const items: DropdownItem[] = [];
  for (const b of branches) {
    if (b.remote) continue;
    items.push({
      value: `b:${b.name}`,
      label: b.name,
      description: trackText(b),
      detail: detailOf(b.subject, b.date),
      icon: <GitBranch />,
      group: t('git.pick.branches'),
    });
  }
  for (const b of branches) {
    if (!b.remote) continue;
    items.push({
      value: `r:${b.name}`,
      label: b.name,
      detail: detailOf(b.subject, b.date),
      icon: <GitBranch />,
      group: t('git.pick.remote', { remote: remoteOf(b.name, remotes) }),
    });
  }
  for (const tg of tags) {
    items.push({
      value: `t:${tg.name}`,
      label: tg.name,
      detail: detailOf(tg.subject, tg.date),
      icon: <TagIcon />,
      group: t('git.pick.tags'),
    });
  }
  return items;
}

/** The refs of a repository, read when a list opens. */
async function refs(m: string, repo: string): Promise<{ branches: Branch[]; tags: Tag[] } | undefined> {
  try {
    const [branches, tags] = await Promise.all([gitApi.branches(m, repo), gitApi.tags(m, repo).catch(() => [] as Tag[])]);
    return { branches, tags };
  } catch (e) {
    toast(e);
    return undefined;
  }
}

/** A ref's name from its row's value. */
const refName = (v: string) => v.slice(2);

/** The panel's branch picker: check out a local branch, a remote branch
 * (its local branch, or a new one that tracks it), a tag (detached), or
 * create a branch named by what is typed; Create Branch…, Create Branch
 * From…, Checkout Detached…, Rename Branch… (the current one) and Delete
 * Branch… (one chosen, after asking) first. */
export async function pickBranch(m: string, repo: string, anchor: PickAnchor, o: { current?: string; remotes: readonly string[] }) {
  const r = await refs(m, repo);
  if (!r) return;
  const items: DropdownItem[] = [
    { value: 'a:create', label: t('git.branch.create'), icon: <Plus /> },
    { value: 'a:createFrom', label: t('git.branch.createFrom'), icon: <GitBranchPlus /> },
    { value: 'a:detach', label: t('git.branch.checkoutDetached'), icon: <GitCommitHorizontal /> },
    ...(o.current ? [{ value: 'a:rename', label: t('git.branch.rename'), icon: <Pencil /> }] : []),
    { value: 'a:delete', label: t('git.branch.deleteItem'), icon: <Trash2 /> },
    ...refItems(r.branches, r.tags, o.remotes),
  ];
  const chosen = await pick(anchor, {
    items,
    value: o.current ? `b:${o.current}` : undefined,
    placeholder: t('git.pick.branch'),
    label: t('git.pick.branch'),
    create: (q) => (badRefName(q) ? undefined : t('git.pick.createNamed', { name: q })),
  });
  if (!chosen) return;
  if (typeof chosen === 'object') return runGit(m, repo, 'branchCreate', { name: chosen.create, checkout: true });
  const name = refName(chosen);
  switch (chosen.slice(0, 2)) {
    case 'b:':
      if (name !== o.current) await runGit(m, repo, 'checkout', { name });
      return;
    case 'r:': {
      const remote = remoteOf(name, o.remotes);
      const local = name.slice(remote.length + 1);
      if (r.branches.some((b) => !b.remote && b.name === local)) await runGit(m, repo, 'checkout', { name: local });
      else await checkoutRemote(m, repo, name, remote);
      return;
    }
    case 't:':
      await runGit(m, repo, 'checkout', { rev: name });
      return;
  }
  if (chosen === 'a:create') return createBranch(m, repo, undefined, anchor);
  if (chosen === 'a:rename') return o.current ? renameBranch(m, repo, o.current, anchor) : undefined;
  if (chosen === 'a:delete') return pickBranchToDelete(m, repo, anchor, { ...o, branches: r.branches });
  const ref = await pickRef(m, repo, anchor, {
    remotes: o.remotes,
    placeholder: t(chosen === 'a:detach' ? 'git.pick.detach' : 'git.pick.from'),
    refs: r,
  });
  if (!ref) return;
  if (chosen === 'a:detach') await runGit(m, repo, 'checkout', { rev: ref });
  else await createBranch(m, repo, ref, anchor);
}

/** Delete Branch…: a local branch other than the current one, or a remote
 * one, deleted after asking (deleteBranch). */
export async function pickBranchToDelete(
  m: string,
  repo: string,
  anchor: PickAnchor,
  o: { current?: string; remotes: readonly string[]; branches?: readonly Branch[] },
) {
  const branches = o.branches ?? (await refs(m, repo))?.branches;
  if (!branches) return;
  const items = refItems(
    branches.filter((b) => b.remote || b.name !== o.current),
    [],
    o.remotes,
  ).filter((i) => !i.value.endsWith('/HEAD'));
  const chosen = await pick(anchor, { items, placeholder: t('git.pick.delete'), label: t('git.pick.delete') });
  if (!chosen || typeof chosen === 'object') return;
  const name = refName(chosen);
  if (chosen.startsWith('r:')) {
    const remote = remoteOf(name, o.remotes);
    return deleteBranch(m, repo, name.slice(remote.length + 1), remote);
  }
  return deleteBranch(m, repo, name);
}

/** A branch, remote branch or tag (or a commit's hash typed): its name. */
export async function pickRef(
  m: string,
  repo: string,
  anchor: PickAnchor,
  o: { remotes: readonly string[]; placeholder: string; refs?: { branches: Branch[]; tags: Tag[] } },
): Promise<string | undefined> {
  const r = o.refs ?? (await refs(m, repo));
  if (!r) return undefined;
  const chosen = await pick(anchor, {
    items: refItems(r.branches, r.tags, o.remotes),
    placeholder: o.placeholder,
    label: o.placeholder,
    create: (q) => (/^[0-9a-f]{4,64}$/i.test(q) ? t('git.pick.commit', { hash: q }) : undefined),
  });
  if (!chosen) return undefined;
  return typeof chosen === 'object' ? chosen.create : refName(chosen);
}

/** The setting: ask before a pull, a push or a synchronization. */
export const CONFIRM_SYNC = 'git.confirmSync';

/** Asks before a pull, push or both when the setting says so; true to go
 * on. */
export async function confirmSync(kind: 'pull' | 'push' | 'sync', target: string): Promise<boolean> {
  if (settingValue(CONFIRM_SYNC) !== true) return true;
  return confirmOrStopAsking({
    setting: CONFIRM_SYNC,
    page: 'git',
    title: t(`git.${kind}` as 'git.pull'),
    message: t(`git.confirm.${kind}` as 'git.confirm.pull', { target }),
    confirm: t(`git.${kind}` as 'git.pull'),
  });
}

/** Asks, always, before a force push (with lease) to target: it replaces
 * the remote branch with the local one, so commits pushed there that the
 * local branch does not have are lost. Cancel has the keyboard. */
export function confirmForcePush(target: string): Promise<boolean> {
  return confirmDialog({
    title: t('git.confirm.forcePushTitle', { target }),
    message: t('git.confirm.forcePush', { target }),
    confirm: t('git.forcePush'),
    danger: true,
  });
}

/** A remote of the repository: the only one without asking, else the one
 * chosen (each with its URL). */
export async function pickRemote(anchor: PickAnchor, info: RepoInfo | undefined, ask = false): Promise<string | undefined> {
  const remotes = info?.remotes ?? [];
  if (!remotes.length) return undefined;
  if (remotes.length === 1 && !ask) return remotes[0];
  return pick(anchor, {
    items: remotes.map((r) => ({ value: r, label: r, description: info?.remoteUrls?.[r], icon: <Cloud /> })),
    placeholder: t('git.pick.remotePlaceholder'),
    label: t('git.pick.remotePlaceholder'),
    keepOrder: true,
  });
}

/** A branch of a remote, by its name there: those fetched, or a name
 * typed. */
export async function pickRemoteBranch(
  m: string,
  repo: string,
  anchor: PickAnchor,
  remote: string,
  o: { remotes: readonly string[]; current?: string },
): Promise<string | undefined> {
  let branches: Branch[];
  try {
    branches = await gitApi.branches(m, repo);
  } catch (e) {
    toast(e);
    return undefined;
  }
  const items: DropdownItem[] = branches
    .filter((b) => b.remote && remoteOf(b.name, o.remotes) === remote)
    .map((b) => ({
      value: b.name.slice(remote.length + 1),
      label: b.name.slice(remote.length + 1),
      detail: detailOf(b.subject, b.date),
      icon: <GitBranch />,
    }))
    .filter((i) => i.value !== 'HEAD');
  const chosen = await pick(anchor, {
    items,
    value: o.current && items.some((i) => i.value === o.current) ? o.current : undefined,
    placeholder: t('git.pick.remoteBranchPlaceholder', { remote }),
    label: t('git.pick.remoteBranchPlaceholder', { remote }),
    create: (q) => (badRefName(q) ? undefined : t('git.pick.remoteBranch', { name: q })),
  });
  if (!chosen) return undefined;
  return typeof chosen === 'object' ? chosen.create : chosen;
}

/** Fetch From…: a remote chosen, pruned. */
export async function fetchFrom(m: string, repo: string, anchor: PickAnchor, info: RepoInfo | undefined) {
  const remote = await pickRemote(anchor, info, true);
  if (remote) await runGit(m, repo, 'fetch', { remote, prune: true });
}

/** Pull From…: a remote (asked when there are several) and one of its
 * branches. */
export async function pullFrom(
  m: string,
  repo: string,
  anchor: PickAnchor,
  info: RepoInfo | undefined,
  o: { branch?: string; rebase?: boolean } = {},
) {
  const remote = await pickRemote(anchor, info);
  if (!remote) return;
  const branch = await pickRemoteBranch(m, repo, anchor, remote, { remotes: info?.remotes ?? [], current: o.branch });
  if (!branch || !(await confirmSync('pull', `${remote}/${branch}`))) return;
  await runGit(m, repo, 'pull', { remote, branch, rebase: o.rebase || undefined });
}

/** Push To… (and publishing a branch): to a remote (asked when there are
 * several, or always with ask), which becomes the branch's upstream. */
export async function pushTo(m: string, repo: string, anchor: PickAnchor, info: RepoInfo | undefined, branch: string, ask = false) {
  const remote = await pickRemote(anchor, info, ask);
  if (!remote || !(await confirmSync('push', `${remote}/${branch}`))) return;
  await runGit(m, repo, 'push', { remote, branch, setUpstream: true });
}

/** Pushes a tag to a remote (asked when there are several). */
export async function pushTag(m: string, repo: string, anchor: PickAnchor, info: RepoInfo | undefined, tag: string) {
  const remote = await pickRemote(anchor, info);
  if (remote) await runGit(m, repo, 'push', { remote, tag });
}
