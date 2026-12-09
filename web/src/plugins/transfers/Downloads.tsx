// The downloads panel: a status bar button, shown once this browser has
// downloaded from a machine, opens a list of the downloads running (progress,
// speed, time left, cancel) and the finished ones (how they ended, download
// again, forget). In the desktop app a finished download the shell saw saved
// is also shown in the file manager or opened (download.ts
// useSavedDownloads); a row's menu has these and its source on the machine
// (Show in Explorer, Copy Source Path). The same design as the uploads panel
// (Transfers.tsx); see download.ts.

import { useEffect, type MouseEvent } from 'react';
import { ArrowDownToLine, Copy, ExternalLink, FolderOpen, FolderSearch, RotateCw, X } from 'lucide-react';
import { useStore } from '../../state/store';
import { t } from '../../i18n';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { formatSize } from '../../lib/files';
import { shortPath } from '../../lib/machine';
import { isMac } from '../../keys';
import { FileExplorerService, serviceRegistry } from '../platform';
import { isPluginOn } from '../registry';
import { copyWithFeedback } from '../../ui';
import {
  cancelAllDownloads,
  cancelDownload,
  clearDownloadHistory,
  downloadError,
  downloadsProgress,
  forgetDownload,
  openDownload,
  refreshSaved,
  restoreDownloadHistory,
  retryDownload,
  revealDownload,
  useDownloads,
  useSavedDownloads,
  type Download,
} from '../../download';
import { duration } from '../../ui/time';
import { confirmCancel, forgetHistory, TransferRow, TransferTray } from './TransferPanel';

/** Reveal in Finder, or its name on this computer's system. */
export function revealLabel(): string {
  if (isMac) return t('downloads.revealFinder');
  return t(/Win/.test(navigator.platform || navigator.userAgent) ? 'downloads.revealExplorer' : 'downloads.revealFileManager');
}

/** The line under a download's name: how far it is or how it ended. */
export function downloadDetail(x: Download): string {
  switch (x.status) {
    case 'starting':
      return t(x.waiting ? 'downloads.waiting' : 'downloads.starting');
    case 'downloading': {
      const speed = formatSize(Math.round(x.speed));
      if (x.size === undefined) return t('downloads.received', { sent: formatSize(x.sent), speed });
      const line = t('transfers.progress', { sent: formatSize(x.sent), size: formatSize(x.size), speed });
      return x.speed > 0 ? `${line} · ${t('transfers.left', { time: duration(((x.size - x.sent) * 1000) / x.speed) })}` : line;
    }
    case 'done':
      return x.ended !== undefined
        ? t('transfers.doneIn', { size: formatSize(x.sent), time: duration(x.ended - x.started), speed: formatSize(Math.round(x.speed)) })
        : formatSize(x.sent);
    case 'failed':
      return downloadError(x.error);
    case 'cancelled':
      return t('transfers.cancelled');
  }
}

/** What a download's menu offers: the file on this computer (desktop),
 * its source on the machine, and the row's own actions. */
export function downloadMenu(x: Download, saved: { path: string; open: boolean } | undefined): MenuEntry[] {
  const running = x.status === 'starting' || x.status === 'downloading';
  const explorer = isPluginOn('files') ? serviceRegistry.peek(FileExplorerService) : undefined;
  const one = x.paths.length === 1 ? x.paths[0] : undefined;
  const known = !!useStore.getState().machines[x.m];
  return [
    ...(saved
      ? [
          ...(saved.open ? [{ label: t('downloads.open'), icon: <ExternalLink />, run: () => void openDownload(x.id) }] : []),
          { label: revealLabel(), icon: <FolderOpen />, run: () => void revealDownload(x.id) },
          { label: t('downloads.copySavedPath'), icon: <Copy />, run: () => void copyWithFeedback(saved.path) },
          'sep' as const,
        ]
      : []),
    ...(one && explorer && known
      ? [
          {
            label: t('downloads.showSource'),
            icon: <FolderSearch />,
            run: () => {
              useDownloads.getState().setPanel(false);
              explorer.revealInExplorer(x.m, one);
            },
          },
        ]
      : []),
    {
      label: t(x.paths.length > 1 ? 'downloads.copySourcePaths' : 'downloads.copySourcePath'),
      run: () => void copyWithFeedback(x.paths.join('\n')),
    },
    'sep',
    running
      ? { label: t('downloads.cancel'), icon: <X />, danger: true, run: () => void confirmCancel(x.name, () => cancelDownload(x.id)) }
      : { label: t('downloads.retry'), icon: <RotateCw />, disabled: !known, run: () => retryDownload(x) },
    ...(running ? [] : [{ label: t('transfers.forget'), icon: <X />, run: () => forgetDownload(x.id) }]),
  ];
}

function Row({ x }: { x: Download }) {
  const home = useStore((s) => s.machines[x.m]?.info?.home);
  const saved = useSavedDownloads((s) => (x.status === 'done' ? s[x.id] : undefined));
  const first = shortPath(x.paths[0] ?? '', home);
  const where = x.paths.length > 1 ? t('downloads.paths', { path: first, n: x.paths.length - 1 }) : first;
  const running = x.status === 'starting' || x.status === 'downloading';
  const known = x.size !== undefined && x.status === 'downloading';
  const menu = (e: MouseEvent) => openMenu(e, downloadMenu(x, saved));
  return (
    <TransferRow
      status={x.status}
      icon={ArrowDownToLine}
      name={x.name}
      machine={x.machine}
      where={where}
      whereTitle={x.paths.join('\n')}
      bar={running ? { pct: known ? (x.size ? Math.min(100, (x.sent / x.size) * 100) : 0) : undefined } : undefined}
      detail={downloadDetail(x)}
      detailTitle={saved ? t('downloads.savedAt', { path: saved.path }) : undefined}
      ended={x.ended}
      onContextMenu={menu}
    >
      {running ? (
        <button className="icon" title={t('downloads.cancel')} aria-label={t('downloads.cancel')} onClick={() => cancelDownload(x.id)}>
          <X />
        </button>
      ) : (
        <>
          {saved?.open && (
            <button
              className="icon"
              title={t('downloads.open')}
              aria-label={t('downloads.open')}
              data-download-open=""
              onClick={() => void openDownload(x.id)}
            >
              <ExternalLink />
            </button>
          )}
          {saved && (
            <button
              className="icon"
              title={revealLabel()}
              aria-label={revealLabel()}
              data-download-reveal=""
              onClick={() => void revealDownload(x.id)}
            >
              <FolderOpen />
            </button>
          )}
          <button className="icon" title={t('downloads.retry')} aria-label={t('downloads.retry')} onClick={() => retryDownload(x)}>
            <RotateCw />
          </button>
          <button className="icon" title={t('transfers.forget')} aria-label={t('transfers.forget')} onClick={() => forgetDownload(x.id)}>
            <X />
          </button>
        </>
      )}
    </TransferRow>
  );
}

/** Status bar entry: the downloads of this browser. */
export function DownloadsTray() {
  const open = useDownloads((s) => s.panel);
  // Opened, the panel asks the shell where the finished ones are now.
  useEffect(() => {
    if (open) void refreshSaved();
  }, [open]);
  return (
    <TransferTray
      list={useDownloads}
      icon={ArrowDownToLine}
      title={t('downloads.title')}
      none={t('downloads.none')}
      count={(active) => {
        const { sent, size } = downloadsProgress(active);
        return size === undefined || size === 0
          ? String(active.length)
          : t('transfers.tray', { n: active.length, pct: Math.floor((Math.min(sent, size) / size) * 100) });
      }}
      canCancelAll={(active) => active.length > 1}
      cancelAll={cancelAllDownloads}
      clear={() => forgetHistory(useDownloads, clearDownloadHistory, restoreDownloadHistory, t('downloads.cleared'))}
      remove={(x) =>
        x.status === 'starting' || x.status === 'downloading'
          ? () => void confirmCancel(x.name, () => cancelDownload(x.id))
          : () => forgetDownload(x.id)
      }
      row={Row}
    />
  );
}
