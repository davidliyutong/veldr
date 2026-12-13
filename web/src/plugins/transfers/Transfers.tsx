// The uploads in the status bar's transfers popover (Status.tsx): the
// uploads of pasted and dropped files and the copies from another machine,
// running and waiting (each a long task: progress, speed, time left,
// cancel), and the finished ones (preview, show in the explorer, forget).
// A finished upload's menu also opens it in the editor, copies its path,
// and on the hub's own machine shows it in the system's file manager. See
// transfers.ts.

import { ArrowUpFromLine, Copy, Eye, FilePen, FolderSearch, Play, X } from 'lucide-react';
import { useStore } from '../../state/store';
import { actions } from '../../actions';
import { t } from '../../i18n';
import type { MenuEntry } from '../../contextMenu';
import { FileOpenerService, serviceRegistry } from '../platform';
import { copyWithFeedback, IconButton } from '../../ui';
import { formatSize } from '../../lib/files';
import { shortPath } from '../../lib/machine';
import {
  cancelAllUploads,
  cancelUpload,
  cancellable,
  canResumeUpload,
  clearUploadHistory,
  forgetUpload,
  restoreUploadHistory,
  resumeUpload,
  type Transfer,
} from '../../transfers/transfers';
import { duration } from '../../ui/time';
import { confirmCancel, hideTransfers, TransferRow, type TransferSection } from './rows';
import { uploadTaskId } from './tasks';

/** The line under an upload's name: how far it is or how it ended. */
export function detail(x: Transfer): string {
  switch (x.status) {
    case 'queued':
      return t('transfers.queued');
    case 'uploading': {
      const line = t('transfers.progress', { sent: formatSize(x.sent), size: formatSize(x.size), speed: formatSize(Math.round(x.speed)) });
      return x.speed > 0 ? `${line} · ${t('transfers.left', { time: duration(((x.size - x.sent) * 1000) / x.speed) })}` : line;
    }
    case 'finishing':
      return t('transfers.finishing');
    case 'done':
      return x.started !== undefined && x.ended !== undefined
        ? t('transfers.doneIn', { size: formatSize(x.size), time: duration(x.ended - x.started), speed: formatSize(Math.round(x.speed)) })
        : formatSize(x.size);
    case 'failed':
      return x.error || t('transfers.failed');
    case 'cancelled':
      return t('transfers.cancelled');
  }
}

/** Shows a finished upload where it landed: the popover gives way to the
 * pane or the explorer it opens. */
function preview(x: Transfer, path: string) {
  hideTransfers();
  void actions.openPreview(x.m, path);
}
function revealInExplorer(x: Transfer, path: string) {
  hideTransfers();
  serviceRegistry.peek(FileOpenerService)?.revealInExplorer(x.m, path);
}

/** What an upload's menu offers: the file where it landed on the machine
 * (preview, editor, explorer, the system's file manager on the hub's own
 * machine), its path, and the row's own actions. */
export function uploadMenu(x: Transfer): MenuEntry[] {
  const known = !!useStore.getState().machines[x.m];
  const opener = serviceRegistry.peek(FileOpenerService);
  const path = x.status === 'done' ? x.path : undefined;
  const resumable = x.status === 'failed' && canResumeUpload(x.id);
  return [
    ...(resumable && known ? [{ label: t('transfers.resume'), icon: <Play />, run: () => void resumeUpload(x.id) }] : []),
    ...(path && known
      ? [
          { label: t('transfers.preview'), icon: <Eye />, run: () => preview(x, path) },
          ...(opener
            ? [
                {
                  label: t('transfers.openEditor'),
                  icon: <FilePen />,
                  run: () => {
                    hideTransfers();
                    void opener.openEditor(x.m, path);
                  },
                },
                { label: t('transfers.showInExplorer'), icon: <FolderSearch />, run: () => revealInExplorer(x, path) },
                ...revealInSystemEntry(x.m, path),
              ]
            : []),
        ]
      : []),
    ...(path || x.dir ? [{ label: t('transfers.copyPath'), icon: <Copy />, run: () => void copyWithFeedback(path ?? x.dir!) }] : []),
    'sep',
    ...(cancellable(x)
      ? [{ label: t('transfers.cancel'), icon: <X />, danger: true, run: () => void confirmCancel(x.name, () => cancelUpload(x.id)) }]
      : x.status === 'done' || x.status === 'failed' || x.status === 'cancelled'
        ? [{ label: t('transfers.forget'), icon: <X />, run: () => forgetUpload(x.id) }]
        : []),
  ];
}

/** Reveal in Finder for a path of the hub's own machine, when the hub
 * offers it to this page (the file explorer's own entry). */
function revealInSystemEntry(m: string, path: string): MenuEntry[] {
  const opener = serviceRegistry.peek(FileOpenerService);
  if (!opener) return [];
  opener.loadRevealable(m);
  if (!opener.useRevealable.getState()[m]) return [];
  const finder = useStore.getState().machines[m]?.info?.os === 'darwin';
  return [{ label: t(finder ? 'transfers.revealFinder' : 'transfers.revealFileManager'), run: () => void opener.revealInSystem(m, path) }];
}

function Row({ x }: { x: Transfer }) {
  const home = useStore((s) => s.machines[x.m]?.info?.home);
  const where = x.path ? shortPath(x.path, home) : x.dir ? shortPath(x.dir, home) : t('transfers.uploadDir');
  return (
    <TransferRow
      status={x.status}
      icon={ArrowUpFromLine}
      name={x.name}
      machine={x.machine}
      where={where}
      detail={detail(x)}
      ended={x.ended}
    />
  );
}

/** A finished upload's buttons: open it (its preview), show it in the
 * explorer, forget it. */
function Actions({ x }: { x: Transfer }) {
  const known = useStore((s) => !!s.machines[x.m]);
  const path = x.status === 'done' ? x.path : undefined;
  const resumable = x.status === 'failed' && canResumeUpload(x.id);
  const explorer = !!serviceRegistry.peek(FileOpenerService);
  return (
    <>
      {resumable && (
        <IconButton
          icon={Play}
          label={t('transfers.resume')}
          disabledReason={known ? undefined : 'offline'}
          data-upload-resume=""
          onPress={() => void resumeUpload(x.id)}
        />
      )}
      {path && (
        <>
          <IconButton
            icon={Eye}
            label={t('transfers.preview')}
            disabledReason={known ? undefined : 'offline'}
            data-upload-open=""
            onPress={() => preview(x, path)}
          />
          {explorer && (
            <IconButton
              icon={FolderSearch}
              label={t('transfers.showInExplorer')}
              disabledReason={known ? undefined : 'offline'}
              data-upload-reveal=""
              onPress={() => revealInExplorer(x, path)}
            />
          )}
        </>
      )}
      <IconButton icon={X} label={t('transfers.forget')} onPress={() => forgetUpload(x.id)} />
    </>
  );
}

/** The uploads of this browser, as the popover lists them. */
export const uploadsSection: TransferSection<Transfer> = {
  icon: ArrowUpFromLine,
  taskId: (x) => uploadTaskId(x.id),
  row: Row,
  actions: (x) => <Actions x={x} />,
  cancellable,
  cancelAll: cancelAllUploads,
  clearHistory: clearUploadHistory,
  restoreHistory: restoreUploadHistory,
  remove: (x) =>
    cancellable(x)
      ? () => void confirmCancel(x.name, () => cancelUpload(x.id))
      : x.status === 'done' || x.status === 'failed' || x.status === 'cancelled'
        ? () => forgetUpload(x.id)
        : undefined,
  menu: uploadMenu,
};
