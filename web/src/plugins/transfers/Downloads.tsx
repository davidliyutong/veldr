// The downloads in the status bar's transfers popover (Status.tsx): the
// downloads running (each a long task: progress, speed, time left, cancel)
// and the finished ones (how they ended, download again, forget). In the
// desktop app a finished download the shell saw saved is also opened or
// shown in the file manager (download.ts useSavedDownloads); a row's menu
// has these and its source on the machine (Show Source in Explorer, Copy
// Source Path). The same design as the uploads (Transfers.tsx); see
// download.ts.

import { ArrowDownToLine, Copy, ExternalLink, FolderOpen, FolderSearch, Play, RotateCw, X } from 'lucide-react';
import { useStore } from '../../state/store';
import { t } from '../../i18n';
import type { MenuEntry } from '../../contextMenu';
import { formatSize } from '../../lib/files';
import { shortPath } from '../../lib/machine';
import { isMac } from '../../commands/keys';
import { FileOpenerService, serviceRegistry } from '../platform';
import { copyWithFeedback, IconButton } from '../../ui';
import {
  cancelAllDownloads,
  cancelDownload,
  clearDownloadHistory,
  downloadError,
  forgetDownload,
  openDownload,
  restoreDownloadHistory,
  resumeDownload,
  retryDownload,
  revealDownload,
  useSavedDownloads,
  type Download,
} from '../../transfers/download';
import { duration } from '../../ui/time';
import { confirmCancel, hideTransfers, TransferRow, type TransferSection } from './rows';
import { downloadTaskId } from './tasks';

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
    case 'interrupted': {
      const label = t('downloads.interrupted');
      return x.size !== undefined ? `${label} · ${formatSize(x.sent)} / ${formatSize(x.size)}` : label;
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
  const interrupted = x.status === 'interrupted';
  const opener = serviceRegistry.peek(FileOpenerService);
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
    ...(one && opener && known
      ? [
          {
            label: t('downloads.showSource'),
            icon: <FolderSearch />,
            run: () => {
              hideTransfers();
              opener.revealInExplorer(x.m, one);
            },
          },
        ]
      : []),
    {
      label: t(x.paths.length > 1 ? 'downloads.copySourcePaths' : 'downloads.copySourcePath'),
      run: () => void copyWithFeedback(x.paths.join('\n')),
    },
    'sep',
    ...(interrupted
      ? [
          { label: t('downloads.resume'), icon: <Play />, disabled: !known, run: () => void resumeDownload(x) },
          { label: t('downloads.cancel'), icon: <X />, danger: true, run: () => cancelDownload(x.id) },
        ]
      : running
        ? [{ label: t('downloads.cancel'), icon: <X />, danger: true, run: () => void confirmCancel(x.name, () => cancelDownload(x.id)) }]
        : [
            { label: t('downloads.retry'), icon: <RotateCw />, disabled: !known, run: () => retryDownload(x) },
            { label: t('transfers.forget'), icon: <X />, run: () => forgetDownload(x.id) },
          ]),
  ];
}

function Row({ x }: { x: Download }) {
  const home = useStore((s) => s.machines[x.m]?.info?.home);
  const saved = useSavedDownloads((s) => (x.status === 'done' ? s[x.id] : undefined));
  const first = shortPath(x.paths[0] ?? '', home);
  const where = x.paths.length > 1 ? t('downloads.paths', { path: first, n: x.paths.length - 1 }) : first;
  const detail = downloadDetail(x);
  return (
    <TransferRow
      status={x.status}
      icon={ArrowDownToLine}
      name={x.name}
      machine={x.machine}
      where={where}
      detail={saved ? `${detail} · ${t('downloads.savedAt', { path: saved.path })}` : detail}
      ended={x.ended}
    />
  );
}

/** A finished download's buttons: open it and show it where it was saved
 * (in the desktop app, once the shell saw it saved), download it again,
 * forget it. */
function Actions({ x }: { x: Download }) {
  const saved = useSavedDownloads((s) => (x.status === 'done' ? s[x.id] : undefined));
  const known = useStore((s) => !!s.machines[x.m]);
  if (x.status === 'interrupted') {
    return (
      <>
        <IconButton
          icon={Play}
          label={t('downloads.resume')}
          data-download-resume=""
          disabledReason={known ? undefined : 'offline'}
          onPress={() => void resumeDownload(x)}
        />
        <IconButton icon={X} label={t('downloads.cancel')} data-download-cancel="" onPress={() => cancelDownload(x.id)} />
      </>
    );
  }
  return (
    <>
      {saved?.open && (
        <IconButton icon={ExternalLink} label={t('downloads.open')} data-download-open="" onPress={() => void openDownload(x.id)} />
      )}
      {saved && <IconButton icon={FolderOpen} label={revealLabel()} data-download-reveal="" onPress={() => void revealDownload(x.id)} />}
      <IconButton
        icon={RotateCw}
        label={t('downloads.retry')}
        disabledReason={known ? undefined : 'offline'}
        onPress={() => retryDownload(x)}
      />
      <IconButton icon={X} label={t('transfers.forget')} onPress={() => forgetDownload(x.id)} />
    </>
  );
}

const running = (x: Download) => x.status === 'starting' || x.status === 'downloading' || x.status === 'interrupted';

/** The downloads of this browser, as the popover lists them. */
export const downloadsSection: TransferSection<Download> = {
  icon: ArrowDownToLine,
  taskId: (x) => downloadTaskId(x.id),
  row: Row,
  actions: (x) => <Actions x={x} />,
  cancellable: running,
  cancelAll: cancelAllDownloads,
  clearHistory: clearDownloadHistory,
  restoreHistory: restoreDownloadHistory,
  remove: (x) => (running(x) ? () => void confirmCancel(x.name, () => cancelDownload(x.id)) : () => forgetDownload(x.id)),
  menu: (x) => downloadMenu(x, x.status === 'done' ? useSavedDownloads.getState()[x.id] : undefined),
};
