// The Git panel's Remotes tab: the repository's remotes with their URLs,
// to fetch from, pull from and push to; the empty space's menu fetches
// them all.

import { Cloud, RefreshCw } from 'lucide-react';
import { useStore } from '../../state/store';
import type { MenuEntry } from '../../contextMenu';
import { t } from '../../i18n';
import { Badge, EmptyState, IconButton, List, RowContent, Tooltip } from '../../ui';
import { pullFrom, pushTo } from './pickers';
import { FileExplorerService, serviceRegistry } from '../platform';
import { runGit } from './state';
import type { RepoInfo } from './api';

/** The web page of a remote's repository (its host's, as GitHub and GitLab
 * serve them) for its URL: https and http as they are, scp-like
 * (git@host:owner/repo) and ssh:// ones on https; none for a path or any
 * other kind, and never with a credential. */
export function remoteWebUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const strip = (p: string) => p.replace(/\.git\/?$/, '').replace(/\/+$/, '');
  let host: string;
  let path: string;
  const scp = /^(?:[\w.-]+@)?([\w.-]+):(?!\/\/)([^\s]+)$/.exec(url);
  if (/^(?:https?|ssh|git\+ssh):\/\//i.test(url)) {
    let u: URL;
    try {
      u = new URL(url.replace(/^git\+ssh:/i, 'ssh:'));
    } catch {
      return undefined;
    }
    host = u.hostname;
    path = u.pathname;
    if (/^https?:$/i.test(u.protocol)) return `${u.protocol}//${u.host}${strip(path)}`;
  } else if (scp && !url.startsWith('/')) {
    host = scp[1];
    path = '/' + scp[2].replace(/^\/+/, '');
  } else return undefined;
  return host && strip(path) ? `https://${host}${strip(path)}` : undefined;
}

async function copyRemoteText(text: string) {
  const explorer = serviceRegistry.get(FileExplorerService);
  if (explorer) return explorer.copyText(text);
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    useStore.getState().toast(t('files.copyFailed'), undefined, undefined, 'error');
  }
}

/** The remotes, each with its URL (without a credential) and whether the
 * branch's upstream is there: fetch from one, pull one's branch, push the
 * branch to it. */
export function Remotes({
  m,
  root,
  info,
  branch,
  upstream,
}: {
  m: string;
  root: string;
  info?: RepoInfo;
  branch?: string;
  upstream?: string;
}) {
  const viewOnly = useStore((s) => s.viewOnly);
  const remotes = info?.remotes ?? [];
  const only = (remote: string): RepoInfo => ({ ...info!, remotes: [remote] });
  const fetchFrom = (remote: string) => void runGit(m, root, 'fetch', { remote, prune: true });
  /** Where the pickers of Pull From and Push open: the remote's row. */
  const rowOf = (remote: string) => document.querySelector(`#git-panel-remotes [data-remote="${CSS.escape(remote)}"]`) ?? document.body;
  const menu = (remote: string): MenuEntry[] => {
    const url = info?.remoteUrls?.[remote];
    const web = remoteWebUrl(url);
    return [
      { label: t('git.graph.fetchRemote', { remote }), disabled: viewOnly, run: () => fetchFrom(remote) },
      { label: t('git.pullFrom'), disabled: viewOnly, run: () => void pullFrom(m, root, rowOf(remote), only(remote), { branch }) },
      {
        label: t('git.graph.pushBranch', { remote }),
        disabled: viewOnly || !branch,
        run: () => void pushTo(m, root, rowOf(remote), only(remote), branch!),
      },
      'sep',
      ...(web ? [{ label: t('git.remote.openInBrowser'), run: () => void window.open(web, '_blank', 'noopener,noreferrer') }] : []),
      { label: t('git.remote.copyUrl'), disabled: !url, run: () => void copyRemoteText(url!) },
      { label: t('git.graph.copyName'), run: () => void copyRemoteText(remote) },
    ];
  };
  return (
    <List<string>
      label={t('git.group.remotes')}
      items={remotes}
      getKey={(r) => r}
      textValue={(r) => r}
      renderRow={(r) => {
        const tracks = !!upstream?.startsWith(r + '/');
        return (
          <Tooltip
            content={[r, info?.remoteUrls?.[r], tracks ? t('git.remote.upstream', { upstream: upstream! }) : ''].filter(Boolean).join('\n')}
          >
            <span className="git-remote" data-remote={r}>
              <RowContent
                icon={<Cloud />}
                title={r}
                meta={info?.remoteUrls?.[r]}
                badge={tracks ? <Badge tone="accent">{upstream!.slice(r.length + 1)}</Badge> : undefined}
              />
            </span>
          </Tooltip>
        );
      }}
      rowActions={(r) =>
        viewOnly ? null : <IconButton icon={RefreshCw} label={t('git.graph.fetchRemote', { remote: r })} onPress={() => fetchFrom(r)} />
      }
      rowMenu={({ items }) => (items[0] ? menu(items[0]) : [])}
      blankMenu={() => [
        {
          label: t('git.fetch'),
          disabled: viewOnly || !remotes.length,
          run: () => void runGit(m, root, 'fetch', { all: true, prune: true }),
        },
      ]}
      empty={<EmptyState icon={<Cloud />}>{t('git.remote.none')}</EmptyState>}
    />
  );
}
