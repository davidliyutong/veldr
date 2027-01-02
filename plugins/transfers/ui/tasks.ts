// The running uploads and downloads as long tasks of the window (the kit's
// ui/tasks.ts, one progress for all,
// docs/features/52-ui-components.md#feedback): each running or waiting
// transfer is registered while it is active, its progress, speed and Cancel
// kept up to date from its list, and taken away when it leaves the list's
// running ones (its outcome is then the history's). The status bar sums
// them up and its popover draws each with TaskProgress (Status.tsx). They
// have no Move to Background: the status bar is where they are shown.
import { t } from '@host/i18n';
import { uploadCancellation, useTransfers, type Transfer } from './uploads';
import { cancelDownload, useDownloads, type Download } from './download';
import { registerTask, type Task, type TaskHandle, type TaskInit } from '@workspace/ui/tasks';

export const uploadTaskId = (id: string) => `upload:${id}`;
export const downloadTaskId = (id: string) => `download:${id}`;

/** Whether a task of the window is a transfer's (the status bar's item sums
 * only these: the popover it opens lists no other). */
export const isTransferTask = (task: Task) => task.id.startsWith('upload:') || task.id.startsWith('download:');

function uploadTask(x: Transfer): TaskInit {
  const cancel = uploadCancellation(x);
  const state = x.status === 'queued' ? t('transfers.queued') : x.status === 'finishing' ? t('transfers.finishing') : undefined;
  return {
    id: uploadTaskId(x.id),
    title: x.name,
    detail: state ? `${x.machine} · ${state}` : x.machine,
    done: x.status === 'queued' ? 0 : x.status === 'finishing' ? x.size : Math.min(x.sent, x.size),
    total: x.size,
    unit: 'bytes',
    speed: x.status === 'uploading' ? x.speed : 0,
    cancel: cancel ? { run: cancel, label: t('transfers.cancel') } : undefined,
  };
}

function downloadTask(x: Download): TaskInit {
  const state = x.status === 'starting' ? t(x.waiting ? 'downloads.waiting' : 'downloads.starting') : undefined;
  return {
    id: downloadTaskId(x.id),
    title: x.name,
    detail: state ? `${x.machine} · ${state}` : x.machine,
    done: x.sent,
    total: x.size,
    unit: 'bytes',
    speed: x.status === 'downloading' ? x.speed : 0,
    cancel: { run: () => cancelDownload(x.id), label: t('downloads.cancel') },
  };
}

/** A list's tasks: the handles, and whether each could be cancelled when
 * registered (a change registers it again with its new Cancel). */
type Kept = Map<string, { handle: TaskHandle; cancel: boolean }>;

function sync<T extends { id: string }>(kept: Kept, active: readonly T[], task: (x: T) => TaskInit) {
  const seen = new Set<string>();
  for (const x of active) {
    const init = task(x);
    const id = init.id!;
    seen.add(id);
    const had = kept.get(id);
    if (!had || had.cancel !== !!init.cancel) {
      had?.handle.remove();
      kept.set(id, { handle: registerTask(init), cancel: !!init.cancel });
    } else
      had.handle.update({
        title: init.title,
        detail: init.detail,
        done: init.done,
        total: init.total,
        speed: init.speed,
      });
  }
  for (const [id, k] of kept) {
    if (seen.has(id)) continue;
    k.handle.done();
    kept.delete(id);
  }
}

/** Keeps the tasks of the uploads and downloads running; returns the end of
 * keeping them (their tasks go). */
export function startTransferTasks(): () => void {
  const uploads: Kept = new Map();
  const downloads: Kept = new Map();
  const up = () => sync(uploads, useTransfers.getState().active, uploadTask);
  const down = () =>
    sync(
      downloads,
      useDownloads.getState().active.filter((x) => x.status !== 'interrupted'),
      downloadTask,
    );
  up();
  down();
  const offs = [
    useTransfers.subscribe((s, prev) => s.active !== prev.active && up()),
    useDownloads.subscribe((s, prev) => s.active !== prev.active && down()),
  ];
  return () => {
    offs.forEach((off) => off());
    for (const k of [...uploads.values(), ...downloads.values()]) k.handle.remove();
    uploads.clear();
    downloads.clear();
  };
}
