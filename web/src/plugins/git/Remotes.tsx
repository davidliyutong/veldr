// The Git panel's remotes: a section of the repository's remotes with
// their URLs, to fetch from, pull from and push to.

import { Cloud, RefreshCw } from 'lucide-react';
import { useStore } from '../../state/store';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { t } from '../../i18n';
import { useSize } from '../../lib/sizes';
import { Section, TreeRow } from '../../components/tree';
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

/** The remotes, each with its URL (without a credential): fetch from one,
 * pull one's branch, push the branch to it; closed by default. */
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
  const rowH = useSize('row');
  const remotes = info?.remotes ?? [];
  if (!remotes.length) return null;
  const only = (remote: string): RepoInfo => ({ ...info!, remotes: [remote] });
  const menu = (e: React.MouseEvent, remote: string): MenuEntry[] => {
    const anchor = e.currentTarget;
    const url = info?.remoteUrls?.[remote];
    const web = remoteWebUrl(url);
    return [
      {
        label: t('git.graph.fetchRemote', { remote }),
        disabled: viewOnly,
        run: () => void runGit(m, root, 'fetch', { remote, prune: true }),
      },
      { label: t('git.pullFrom'), disabled: viewOnly, run: () => void pullFrom(m, root, anchor, only(remote), { branch }) },
      {
        label: t('git.graph.pushBranch', { remote }),
        disabled: viewOnly || !branch,
        run: () => void pushTo(m, root, anchor, only(remote), branch!),
      },
      'sep',
      ...(web ? [{ label: t('git.remote.openInBrowser'), run: () => void window.open(web, '_blank', 'noopener,noreferrer') }] : []),
      { label: t('git.remote.copyUrl'), disabled: !url, run: () => void copyRemoteText(url!) },
      { label: t('git.graph.copyName'), run: () => void copyRemoteText(remote) },
    ];
  };
  return (
    <Section id="git.remotes" title={t('git.group.remotes')} count={remotes.length} defaultOpen={false}>
      <div className="git-rows" style={{ height: remotes.length * rowH }}>
        {remotes.map((r, i) => (
          <TreeRow
            key={r}
            className="git-row"
            style={{ top: i * rowH, height: rowH }}
            depth={0}
            icon={<Cloud className="git-row-icon" />}
            label={r}
            description={info?.remoteUrls?.[r]}
            title={[r, info?.remoteUrls?.[r], upstream?.startsWith(r + '/') ? t('git.remote.upstream', { upstream }) : '']
              .filter(Boolean)
              .join('\n')}
            onContextMenu={(e) => openMenu(e, menu(e, r))}
            actions={
              viewOnly ? undefined : (
                <button
                  className="icon"
                  title={t('git.graph.fetchRemote', { remote: r })}
                  aria-label={t('git.graph.fetchRemote', { remote: r })}
                  onClick={() => void runGit(m, root, 'fetch', { remote: r, prune: true })}
                >
                  <RefreshCw />
                </button>
              )
            }
          />
        ))}
      </div>
    </Section>
  );
}
