// Uploads of files pasted or dropped into panes, for the uploads panel in
// the status bar (plugins/transfers/Transfers.tsx): each file's progress and speed,
// resumable retries (with File/RemoteFile handles kept in page memory during the
// session for zero-copy `file.slice(offset)` and remote `copy-from` resume),
// cancelling (explicitly destroying the server-side leased temp file), and the
// history of finished uploads, which this browser keeps (the last HISTORY_MAX,
// in localStorage; names and paths, no contents).
//
// The files of one paste or drop are queued together and sent one after the
// other. A cancelled upload aborts its request and destroys any remote lease;
// a disconnected upload preserves its leased staged bytes on the machine for
// up to 24h, automatically retries with exponential backoff when bytes were
// already sent, and stays resumable in the transfers panel.

import { t } from '../i18n';
import { ApiError, errorText } from '../lib/api';
import {
  abortUploadLease,
  fingerprintUploadBody,
  isRemoteFile,
  newUploadId,
  queryUploadLease,
  shellQuote,
  UploadCancelled,
  UploadDisconnected,
  uploadFile,
  uploadName,
  type RemoteFile,
  type UploadOptions,
} from '../lib/files';
import { useStore } from '../state/store';
import { Speed, transferList } from './transferList';

export { HISTORY_MAX, SPEED_WINDOW_MS } from './transferList';

export type TransferStatus = 'queued' | 'uploading' | 'finishing' | 'done' | 'failed' | 'cancelled';

export interface Transfer {
  id: string;
  /** The machine's id, and its name when the upload started. */
  m: string;
  machine: string;
  name: string;
  size: number;
  /** The directory asked for; undefined for the machine's upload directory,
   * also after the directory refused the file. */
  dir?: string;
  status: TransferStatus;
  sent: number;
  /** Bytes per second: over the last seconds while uploading, on average
   * once done. */
  speed: number;
  started?: number;
  ended?: number;
  /** Where the file is on the machine, once done. */
  path?: string;
  error?: string;
  /** Resumable upload lease token (not used after completion/cancellation). */
  uploadId?: string;
  /** True while this session still holds the File/RemoteFile handle to resume. */
  resumable?: boolean;
}

const FINISHED = new Set<unknown>(['done', 'failed', 'cancelled']);
const AUTO_RESUME_DELAYS_MS = [1000, 2000, 4000] as const;

const list = transferList<Transfer>('uploads', (x) => typeof x.m === 'string' && typeof x.name === 'string' && FINISHED.has(x.status));

/** Waiting, uploading and finishing uploads in the order they go, and the
 * finished ones. */
export const useTransfers = list.store;

/** What a running or waiting upload needs besides its entry. */
interface Live {
  ctl: AbortController;
  speed?: Speed;
  uploadId?: string;
  leaseBase?: string;
  startedUpload?: boolean;
}
const live = new Map<string, Live>();

/** In-memory resumable handles retained after transient failure so the user
 * can click Resume without re-selecting the file (never written to localStorage). */
interface ResumableRecord {
  readonly kind: 'file' | 'placed';
  readonly m: string;
  readonly dir?: string;
  readonly name: string;
  readonly leaseBase: string;
  uploadId: string;
  serverFingerprint?: string;
  contentFingerprint?: string;
  contentFingerprintPromise?: Promise<string>;
  /** Local File or RemoteFile for regular uploads. */
  readonly source?: UploadSource;
  /** PlacedUpload spec and next file index for explorer uploads. */
  readonly placed?: PlacedUpload;
  placedIndex?: number;
  placedDone?: number;
}
const resumable = new Map<string, ResumableRecord>();

let seq = 0;

const find = list.find;
const patch = list.patch;

function progress(id: string, sent: number) {
  const speed = live.get(id)?.speed?.add(sent);
  if (speed !== undefined) patch(id, { sent, speed });
}

function isRetryableUploadError(e: unknown): boolean {
  if (e instanceof UploadCancelled) return false;
  if (e instanceof UploadDisconnected) return true;
  if (e instanceof ApiError) {
    return (
      e.code === 'offline' ||
      e.code === 'transport' ||
      e.code === 'http_408' ||
      e.code === 'http_429' ||
      e.code === 'http_500' ||
      e.code === 'http_502' ||
      e.code === 'http_503' ||
      e.code === 'http_504' ||
      e.code === 'offset_mismatch'
    );
  }
  return false;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new UploadCancelled());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new UploadCancelled());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Moves an upload to the history. */
function end(id: string, p: Pick<Transfer, 'status'> & Partial<Transfer>, keepResumable = false) {
  const x = find(id);
  live.delete(id);
  if (!keepResumable) resumable.delete(id);
  if (!x) return;
  const ended = Date.now();
  const done = p.status === 'done';
  list.archive({
    ...x,
    ...p,
    resumable: keepResumable ? true : undefined,
    ended,
    sent: done ? x.size : (p.sent ?? x.sent),
    speed: done && x.started !== undefined && ended > x.started ? (x.size * 1000) / (ended - x.started) : 0,
  });
}

/** A file an upload sends: of this computer, or of another machine
 * (lib/files.ts remoteFile). */
export type UploadSource = File | RemoteFile;

/** Queues uploads of files to machine m, into the existing directory dir or
 * the machine's upload directory. */
export function queueUploads(m: string, files: readonly UploadSource[], dir?: string): string[] {
  const machine = useStore.getState().machines[m]?.label ?? m;
  const items = files.map((f): Transfer => ({
    id: `${Date.now().toString(36)}-${(seq++).toString(36)}`,
    m,
    machine,
    name: uploadName(f),
    size: f.size,
    dir,
    status: 'queued',
    sent: 0,
    speed: 0,
  }));
  for (const x of items) live.set(x.id, { ctl: new AbortController() });
  list.add(items);
  return items.map((x) => x.id);
}

function syncFingerprintOf(file: UploadSource): string {
  if (!isRemoteFile(file)) return `v1:${file.size}:${typeof file.lastModified === 'number' ? file.lastModified : 0}`;
  const mtimePart = typeof file.mtime === 'number' && Number.isFinite(file.mtime) ? `:${file.mtime}` : '';
  return `remote:${file.machine ?? ''}:${file.path ?? ''}:${file.size}${mtimePart}`;
}

/** Uploads a queued file and returns its path on the machine: into its
 * directory, else (not writable, gone) the upload directory. Retains the
 * handle in memory on transient failure for automatic or manual resume. */
export async function runUpload(
  id: string,
  file: UploadSource,
  resumeState?: {
    uploadId: string;
    serverFingerprint?: string;
    contentFingerprint?: string;
    contentFingerprintPromise?: Promise<string>;
    dir?: string;
    skipAutoRetry?: boolean;
  },
): Promise<string | undefined> {
  const x = find(id);
  const l = live.get(id);
  if (!x || !l) return undefined; // cancelled while waiting
  const leaseBase = `/api/m/${encodeURIComponent(x.m)}`;
  let currentUploadId = resumeState?.uploadId ?? newUploadId();
  let currentServerFp = resumeState?.serverFingerprint ?? syncFingerprintOf(file);
  let activeDir = resumeState !== undefined ? resumeState.dir : x.dir;
  let lastProgress = x.sent;

  l.uploadId = currentUploadId;
  l.leaseBase = leaseBase;

  // Start capturing the initial head+tail content hash immediately without
  // delaying the initial POST; backfill resumable record if it settles after a
  // rapid disconnect so manual resume still detects in-place file edits.
  let initialContentFp: string | undefined = resumeState?.contentFingerprint;
  let activeContentFpPromise: Promise<string> =
    resumeState?.contentFingerprintPromise ?? (initialContentFp ? Promise.resolve(initialContentFp) : fingerprintUploadBody(file));
  void activeContentFpPromise.then((fp) => {
    if (!initialContentFp) initialContentFp = fp;
    const rec = resumable.get(id);
    if (rec && !rec.contentFingerprint) rec.contentFingerprint = fp;
  });

  const attempt = async (dir: string | undefined, offset: number) => {
    l.speed = new Speed(offset);
    l.startedUpload = true;
    patch(id, { status: 'uploading', dir, sent: offset, speed: 0, uploadId: currentUploadId });
    const st = await uploadFile(x.m, x.name, file, dir, {
      signal: l.ctl.signal,
      uploadId: currentUploadId,
      offset,
      totalBytes: file.size,
      sourceFingerprint: currentServerFp,
      mtimeMs: !isRemoteFile(file) && typeof file.lastModified === 'number' ? file.lastModified : undefined,
      onProgress: (n) => {
        lastProgress = n;
        progress(id, n);
      },
      onSent: () => patch(id, { status: 'finishing', sent: x.size }),
    });
    return st.path;
  };

  const resolveResumeOffset = async (): Promise<number> => {
    const prevContentFp = initialContentFp ?? (await activeContentFpPromise);
    const freshFp = await fingerprintUploadBody(file);
    if (prevContentFp && freshFp !== prevContentFp) {
      // Source file changed on disk since pause/disconnect: abort stale lease and restart from 0.
      void abortUploadLease(leaseBase, currentUploadId);
      currentUploadId = newUploadId();
      initialContentFp = freshFp;
      activeContentFpPromise = Promise.resolve(freshFp);
      currentServerFp = syncFingerprintOf(file);
      l.uploadId = currentUploadId;
      return 0;
    }
    initialContentFp = freshFp;
    activeContentFpPromise = Promise.resolve(freshFp);
    const lease = await queryUploadLease(leaseBase, currentUploadId, l.ctl.signal);
    if (!lease || lease.offset <= 0 || lease.offset > file.size) return 0;
    return lease.offset;
  };

  const runWithFallback = async (offset: number): Promise<string | undefined> => {
    if (activeDir) {
      try {
        return await attempt(activeDir, offset);
      } catch (e) {
        if (
          e instanceof UploadCancelled ||
          e instanceof UploadDisconnected ||
          isRetryableUploadError(e) ||
          (e instanceof ApiError && e.code === 'no_space')
        ) {
          throw e;
        }
        if (offset > 0) throw e;
        // Directory refused the file (e.g. denied / not_found): clear any partial
        // lease under activeDir and mint a fresh uploadId before falling back to uploadDir.
        void abortUploadLease(leaseBase, currentUploadId);
        currentUploadId = newUploadId();
        l.uploadId = currentUploadId;
        activeDir = undefined;
        useStore.getState().toast(t('app.uploadDirFailed', { dir: x.dir!, error: errorText(e) }), showUploads(), undefined, 'error');
      }
    }
    return attempt(undefined, offset);
  };

  patch(id, { started: x.started ?? Date.now(), uploadId: currentUploadId });

  let needResolveOffset = Boolean(resumeState);
  let offset = 0;
  let autoAttempt = 0;
  let mismatchRetried = false;
  for (;;) {
    try {
      if (needResolveOffset) {
        offset = await resolveResumeOffset();
        needResolveOffset = false;
      }
      const path = await runWithFallback(offset);
      end(id, { status: 'done', path });
      return path;
    } catch (e) {
      if (e instanceof UploadCancelled) {
        end(id, { status: 'cancelled' });
        return undefined;
      }
      if (offset > 0 && !mismatchRetried && e instanceof ApiError && e.code === 'upload_mismatch') {
        // Server detected the source version changed (e.g. remote file edited
        // in place with the same size): discard stale partial lease and restart cleanly from 0.
        mismatchRetried = true;
        void abortUploadLease(leaseBase, currentUploadId);
        currentUploadId = newUploadId();
        l.uploadId = currentUploadId;
        offset = 0;
        lastProgress = 0;
        continue;
      }
      const retryable = isRetryableUploadError(e);
      // Automatically resume with exponential backoff when bytes were already transmitted.
      if (retryable && !resumeState?.skipAutoRetry && lastProgress > 0 && autoAttempt < AUTO_RESUME_DELAYS_MS.length) {
        const delayMs = AUTO_RESUME_DELAYS_MS[autoAttempt++]!;
        try {
          await sleepAbortable(delayMs, l.ctl.signal);
          needResolveOffset = true;
          continue;
        } catch (waitErr) {
          if (waitErr instanceof UploadCancelled) {
            end(id, { status: 'cancelled' });
            return undefined;
          }
        }
      }
      if (retryable) {
        resumable.set(id, {
          kind: 'file',
          m: x.m,
          dir: activeDir,
          name: x.name,
          leaseBase,
          uploadId: currentUploadId,
          serverFingerprint: currentServerFp,
          contentFingerprint: initialContentFp,
          contentFingerprintPromise: activeContentFpPromise,
          source: file,
        });
      }
      end(id, { status: 'failed', error: errorText(e), sent: lastProgress, uploadId: currentUploadId }, retryable);
      useStore.getState().toast(t('app.uploadFailed', { error: errorText(e) }), showUploads(), undefined, 'error');
      return undefined;
    }
  }
}

/** Uploads files to machine m one after the other (see queueUploads); the
 * paths of those that arrived, in order, undefined for the others. */
export async function uploadFiles(m: string, files: readonly UploadSource[], dir?: string): Promise<Array<string | undefined>> {
  const ids = queueUploads(m, files, dir);
  const out: Array<string | undefined> = [];
  for (let k = 0; k < files.length; k++) out.push(await runUpload(ids[k], files[k]));
  return out;
}

/** An upload into a place chosen on the machine (the file explorer's
 * folders): a file, or a folder whose files go one after the other and
 * show as one upload. */
export interface PlacedUpload {
  /** The file's or the folder's name. */
  name: string;
  /** The folder it goes into. */
  dir: string;
  files: ReadonlyArray<Pick<UploadSource, 'name' | 'size'>>;
  /** Sends files[k]; resolves with where it landed. */
  send(k: number, opts: UploadOptions): Promise<string>;
  /** Where a folder is once its files arrived (else the last file's path). */
  path?: string;
}

/** Uploads items to machine m one after the other, each shown as one
 * upload with the progress of its files together; a folder goes on after
 * a file that failed and fails once its files went, saying how many; a
 * cancelled one stops (what arrived stays). Where each item is, undefined
 * for those cancelled or failed. */
export async function uploadPlaced(m: string, items: PlacedUpload[]): Promise<Array<string | undefined>> {
  const machine = useStore.getState().machines[m]?.label ?? m;
  const entries = items.map((it): Transfer => ({
    id: `${Date.now().toString(36)}-${(seq++).toString(36)}`,
    m,
    machine,
    name: it.name,
    size: it.files.reduce((n, f) => n + f.size, 0),
    dir: it.dir,
    status: 'queued',
    sent: 0,
    speed: 0,
  }));
  for (const x of entries) live.set(x.id, { ctl: new AbortController() });
  list.add(entries);
  const out: Array<string | undefined> = [];
  for (let k = 0; k < items.length; k++) out.push(await runPlaced(entries[k].id, items[k]));
  return out;
}

async function runPlaced(
  id: string,
  it: PlacedUpload,
  resumeFrom?: {
    index: number;
    done: number;
    uploadId: string;
    serverFingerprint?: string;
    contentFingerprint?: string;
    contentFingerprintPromise?: Promise<string>;
  },
): Promise<string | undefined> {
  const x = find(id);
  const l = live.get(id);
  if (!x || !l) return undefined; // cancelled while waiting
  const leaseBase = `/api/m/${encodeURIComponent(x.m)}/p/files`;
  const startIndex = resumeFrom?.index ?? 0;
  let done = resumeFrom?.done ?? 0;
  l.speed = new Speed(done);
  l.leaseBase = leaseBase;
  patch(id, { status: 'uploading', started: x.started ?? Date.now() });
  let last: string | undefined;
  const failed: Array<[string, unknown]> = [];
  let disconnectedAt:
    | {
        index: number;
        done: number;
        uploadId: string;
        serverFingerprint?: string;
        contentFingerprint?: string;
        contentFingerprintPromise?: Promise<string>;
        sent: number;
      }
    | undefined;

  for (let k = startIndex; k < it.files.length; k++) {
    const f = it.files[k];
    const base = done;
    let fileUploadId = k === startIndex && resumeFrom ? resumeFrom.uploadId : newUploadId();
    const fullSource = f as UploadSource;
    const canFingerprint = fullSource instanceof Blob || isRemoteFile(fullSource);
    let fileServerFp =
      k === startIndex && resumeFrom ? resumeFrom.serverFingerprint : canFingerprint ? syncFingerprintOf(fullSource) : undefined;
    let fileContentFp = k === startIndex && resumeFrom ? resumeFrom.contentFingerprint : undefined;
    let fileContentFpPromise: Promise<string> | undefined =
      k === startIndex && resumeFrom
        ? (resumeFrom.contentFingerprintPromise ?? (fileContentFp ? Promise.resolve(fileContentFp) : undefined))
        : canFingerprint
          ? fingerprintUploadBody(fullSource)
          : undefined;
    if (fileContentFpPromise) {
      void fileContentFpPromise.then((fp) => {
        if (!fileContentFp) fileContentFp = fp;
        const rec = resumable.get(id);
        if (rec && !rec.contentFingerprint) rec.contentFingerprint = fp;
      });
    }
    let offset = 0;
    let fileSent = k === startIndex && resumeFrom ? Math.max(0, x.sent - base) : 0;
    l.uploadId = fileUploadId;
    l.startedUpload = true;
    try {
      if (canFingerprint && k === startIndex && resumeFrom) {
        const prevContentFp = fileContentFp ?? (fileContentFpPromise ? await fileContentFpPromise : undefined);
        const freshFp = await fingerprintUploadBody(fullSource);
        if (prevContentFp && freshFp !== prevContentFp) {
          void abortUploadLease(leaseBase, fileUploadId);
          fileUploadId = newUploadId();
          l.uploadId = fileUploadId;
          fileContentFp = freshFp;
          fileContentFpPromise = Promise.resolve(freshFp);
          fileServerFp = syncFingerprintOf(fullSource);
          offset = 0;
        } else {
          fileContentFp = freshFp;
          fileContentFpPromise = Promise.resolve(freshFp);
          const lease = await queryUploadLease(leaseBase, fileUploadId, l.ctl.signal);
          offset = lease && lease.offset > 0 && lease.offset <= f.size ? lease.offset : 0;
        }
        fileSent = offset;
      }
      const sendCurrent = (off: number) =>
        it.send(k, {
          signal: l.ctl.signal,
          uploadId: fileUploadId,
          offset: off,
          totalBytes: f.size,
          sourceFingerprint: fileServerFp,
          onProgress: (n) => {
            fileSent = n;
            progress(id, base + n);
          },
          onSent: () => (k === it.files.length - 1 ? patch(id, { status: 'finishing', sent: x.size }) : progress(id, base + f.size)),
        });
      try {
        last = await sendCurrent(offset);
      } catch (sendErr) {
        if (offset > 0 && sendErr instanceof ApiError && sendErr.code === 'upload_mismatch') {
          void abortUploadLease(leaseBase, fileUploadId);
          fileUploadId = newUploadId();
          l.uploadId = fileUploadId;
          offset = 0;
          fileSent = 0;
          last = await sendCurrent(0);
        } else {
          throw sendErr;
        }
      }
    } catch (e) {
      if (e instanceof UploadCancelled) {
        end(id, { status: 'cancelled' });
        return undefined;
      }
      if (isRetryableUploadError(e)) {
        disconnectedAt = {
          index: k,
          done: base,
          uploadId: fileUploadId,
          serverFingerprint: fileServerFp,
          contentFingerprint: fileContentFp,
          contentFingerprintPromise: fileContentFpPromise,
          sent: base + fileSent,
        };
        failed.push([f.name, e]);
        break;
      }
      failed.push([f.name, e]);
    }
    done += f.size;
  }
  if (failed.length) {
    const [name, e] = failed[0];
    const error =
      it.files.length > 1
        ? t('transfers.someFailed', { n: failed.length, total: it.files.length, name, error: errorText(e) })
        : errorText(e);
    if (disconnectedAt) {
      resumable.set(id, {
        kind: 'placed',
        m: x.m,
        dir: it.dir,
        name: it.name,
        leaseBase,
        uploadId: disconnectedAt.uploadId,
        serverFingerprint: disconnectedAt.serverFingerprint,
        contentFingerprint: disconnectedAt.contentFingerprint,
        contentFingerprintPromise: disconnectedAt.contentFingerprintPromise,
        placed: it,
        placedIndex: disconnectedAt.index,
        placedDone: disconnectedAt.done,
      });
    }
    end(id, { status: 'failed', error, sent: disconnectedAt?.sent ?? x.sent, uploadId: disconnectedAt?.uploadId }, Boolean(disconnectedAt));
    useStore.getState().toast(t('app.uploadFailed', { error }), showUploads(), undefined, 'error');
    return undefined;
  }
  const path = it.path ?? last;
  end(id, { status: 'done', path });
  return path;
}

/** Whether a failed upload still has an in-memory source handle and can be resumed. */
export function canResumeUpload(id: string): boolean {
  return resumable.has(id);
}

/** Resumes a failed upload from its server-persisted byte offset without
 * re-picking the file. Re-validates the local source fingerprint before slicing. */
export async function resumeUpload(id: string): Promise<string | undefined> {
  const rec = resumable.get(id);
  const existing = useTransfers.getState().history.find((x) => x.id === id);
  if (!rec || !existing) return undefined;
  resumable.delete(id);
  list.forget(id);
  const restored: Transfer = {
    ...existing,
    status: 'uploading',
    error: undefined,
    ended: undefined,
    resumable: undefined,
    speed: 0,
  };
  live.set(id, { ctl: new AbortController(), uploadId: rec.uploadId, leaseBase: rec.leaseBase });
  list.add([restored]);
  if (rec.kind === 'file' && rec.source) {
    return await runUpload(id, rec.source, {
      uploadId: rec.uploadId,
      serverFingerprint: rec.serverFingerprint,
      contentFingerprint: rec.contentFingerprint,
      contentFingerprintPromise: rec.contentFingerprintPromise,
      dir: rec.dir,
      skipAutoRetry: true,
    });
  }
  if (rec.kind === 'placed' && rec.placed) {
    return await runPlaced(id, rec.placed, {
      index: rec.placedIndex ?? 0,
      done: rec.placedDone ?? 0,
      uploadId: rec.uploadId,
      serverFingerprint: rec.serverFingerprint,
      contentFingerprint: rec.contentFingerprint,
      contentFingerprintPromise: rec.contentFingerprintPromise,
    });
  }
  return undefined;
}

/** Uploads pasted files to the machine's upload directory and returns their
 * paths, ready to be pasted into an agent prompt. */
export async function uploadPasted(m: string, files: File[]): Promise<string | undefined> {
  const paths = (await uploadFiles(m, files)).filter((p): p is string => !!p);
  return paths.length ? paths.map(shellQuote).join(' ') + ' ' : undefined;
}

/** Whether an upload can still be cancelled: not once the agent is
 * finishing the file. */
export const cancellable = (x: Transfer) => x.status === 'queued' || x.status === 'uploading';

/** Cancels an upload: a waiting one never starts, a running one stops and
 * explicitly destroys its leased temporary file on the remote machine. */
export function cancelUpload(id: string) {
  const x = find(id);
  if (!x || !cancellable(x)) return;
  const l = live.get(id);
  l?.ctl.abort();
  if (l?.startedUpload && l.uploadId && l.leaseBase) {
    void abortUploadLease(l.leaseBase, l.uploadId);
  }
  resumable.delete(id);
  // A running upload ends when its request does (runUpload).
  if (x.status === 'queued') end(id, { status: 'cancelled' });
}

export function cancelAllUploads() {
  for (const x of useTransfers.getState().active) cancelUpload(x.id);
}

export function forgetUpload(id: string) {
  const rec = resumable.get(id);
  if (rec) {
    resumable.delete(id);
    void abortUploadLease(rec.leaseBase, rec.uploadId);
  }
  list.forget(id);
}

export function clearUploadHistory() {
  for (const [, rec] of resumable) {
    void abortUploadLease(rec.leaseBase, rec.uploadId);
  }
  resumable.clear();
  list.clear();
}

/** A failure toast's action: the uploads panel, where the failed one is. */
function showUploads() {
  return { label: t('transfers.show'), run: () => useTransfers.getState().setPanel(true) };
}

export const restoreUploadHistory = list.restore;

/** Sent and total bytes of the active uploads. */
export function activeProgress(active: Transfer[]): { sent: number; size: number } {
  let sent = 0;
  let size = 0;
  for (const x of active) {
    sent += x.sent;
    size += x.size;
  }
  return { sent, size };
}
