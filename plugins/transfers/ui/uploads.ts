// @state upload-resumes | Window and original upload | retry, cancellation or history eviction | retry with the original source and target | release the lease on cancellation or eviction | Live source and staged upload
// @state-input transfer-history | Only a confirmed replacement or local removal can evict a retry
// @state-input upload-operations | A retry must reconcile its source with the offset reported by the machine
// Uploads of files pasted or dropped into panes, for the uploads panel in
// the status bar (Transfers.tsx): each file's progress and speed,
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

import type { PlacedUpload, UploadSource } from '@host/contracts';
import { t } from '@host/i18n';
import { ApiError, errorText } from '@host/http';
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
} from '@host/files';
import { useStore } from '@host/windowState';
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
}

// A same-id history row must never redirect the source retained by this window.
const resumable = new Map<string, { entry: Transfer; resume: ResumableRecord }>();
const AUTO_RESUME_DELAYS_MS = [1000, 2000, 4000] as const;

const list = transferList<Transfer>(
  'uploads',
  (x) => {
    if (
      !Number.isFinite(x.size) ||
      (x.dir !== undefined && typeof x.dir !== 'string') ||
      (x.path !== undefined && typeof x.path !== 'string')
    )
      return false;
    const owner = resumable.get(x.id)?.entry;
    return !owner || (x.status === 'failed' && x.m === owner.m && x.name === owner.name && x.size === owner.size && x.dir === owner.dir);
  },
  {
    sanitize(entry) {
      // Older histories included live lease metadata. Never restore or
      // re-persist it, even after another window updates the history.
      const clean: Transfer & { uploadId?: string; resumable?: boolean } = { ...entry };
      delete clean.uploadId;
      delete clean.resumable;
      return clean;
    },
    retain(history) {
      if (!resumable.size) return;
      const ids = new Set(history.map((x) => x.id));
      for (const id of resumable.keys()) if (!ids.has(id)) releaseResume(id);
    },
  },
);

/** Waiting, uploading and finishing uploads in the order they go, and the
 * finished ones. */
export const useTransfers = list.store;

/** What a running or waiting upload needs besides its entry. */
interface Live {
  ctl: AbortController;
  speed?: Speed;
  lease?: Lease;
  attempt?: symbol;
}
const live = new Map<string, Live>();

// A retry can reuse the same lease, including after an offset mismatch.
function beginAttempt(id: string, owner: Live) {
  if (owner.ctl.signal.aborted) throw new UploadCancelled();
  const attempt = Symbol();
  owner.attempt = attempt;
  return () => live.get(id) === owner && owner.attempt === attempt && !owner.ctl.signal.aborted;
}

interface FolderFailures {
  count: number;
  firstName: string;
  firstError: string;
}

interface Lease {
  base: string;
  id: string;
  serverFingerprint?: string;
  hash?: Promise<string>;
}
type FileResume = { kind: 'file'; lease: Lease; source: UploadSource; dir?: string };
type PlacedResume = { kind: 'placed'; lease: Lease; placed: PlacedUpload; index: number; done: number; failures?: FolderFailures };
type ResumableRecord = FileResume | PlacedResume;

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

type Outcome =
  { status: 'done'; path?: string } | { status: 'cancelled' } | { status: 'failed'; error: string; sent: number; resume?: ResumableRecord };

// Only the history projection is persisted. Handles stay with the window.
function finish(x: Transfer, outcome: Outcome, ended: number): Transfer {
  const entry = { ...x, ended, speed: 0 };
  switch (outcome.status) {
    case 'failed':
      return { ...entry, status: 'failed', error: outcome.error, sent: outcome.sent };
    case 'cancelled':
      return { ...entry, status: 'cancelled' };
    case 'done':
      return {
        ...entry,
        ...outcome,
        sent: x.size,
        speed: x.started !== undefined && ended > x.started ? (x.size * 1000) / (ended - x.started) : 0,
      };
  }
}

function end(id: string, outcome: Outcome) {
  const x = find(id);
  live.delete(id);
  if (!x) return;
  const entry = finish(x, outcome, Date.now());
  if (outcome.status === 'failed' && outcome.resume) resumable.set(id, { entry, resume: outcome.resume });
  list.archive(entry);
  if (outcome.status === 'failed')
    useStore.getState().toast(t('transfers.uploadFailed', { error: outcome.error }), showUploads(), undefined, 'error');
}

async function queue<T>(
  m: string,
  items: readonly T[],
  describe: (item: T) => Pick<Transfer, 'name' | 'size' | 'dir'>,
  send: (id: string, item: T) => Promise<string | undefined>,
) {
  const machine = useStore.getState().machines[m]?.label ?? m;
  const entries = items.map((item): Transfer => ({
    id: newUploadId(),
    m,
    machine,
    ...describe(item),
    status: 'queued',
    sent: 0,
    speed: 0,
  }));
  for (const x of entries) live.set(x.id, { ctl: new AbortController() });
  list.add(entries);
  const out: Array<string | undefined> = [];
  for (let k = 0; k < items.length; k++) out.push(await send(entries[k].id, items[k]));
  return out;
}

function syncFingerprintOf(file: UploadSource): string {
  if (!isRemoteFile(file)) return `v1:${file.size}:${typeof file.lastModified === 'number' ? file.lastModified : 0}`;
  const mtimePart = typeof file.mtime === 'number' && Number.isFinite(file.mtime) ? `:${file.mtime}` : '';
  return `remote:${file.machine ?? ''}:${file.path ?? ''}:${file.size}${mtimePart}`;
}

// Keep the original promise even if the request fails before hashing finishes.
function startLease(base: string, source?: UploadSource): Lease {
  return source
    ? { base, id: newUploadId(), serverFingerprint: syncFingerprintOf(source), hash: fingerprintUploadBody(source) }
    : { base, id: newUploadId() };
}

function restart(lease: Lease) {
  void abortUploadLease(lease.base, lease.id);
  lease.id = newUploadId();
}

async function resumeOffset(lease: Lease, source: UploadSource, signal: AbortSignal): Promise<number> {
  if (!lease.hash) return 0;
  const previous = await lease.hash;
  const fresh = await fingerprintUploadBody(source);
  lease.hash = Promise.resolve(fresh);
  if (previous && previous !== fresh) {
    restart(lease);
    lease.serverFingerprint = syncFingerprintOf(source);
    return 0;
  }
  const current = await queryUploadLease(lease.base, lease.id, signal);
  return current && current.offset > 0 && current.offset <= source.size ? current.offset : 0;
}

async function runUpload(id: string, file: UploadSource, resume?: FileResume): Promise<string | undefined> {
  const x = find(id);
  const l = live.get(id);
  if (!x || !l) return undefined; // cancelled while waiting
  const lease = resume?.lease ?? startLease(`/api/m/${encodeURIComponent(x.m)}`, file);
  let activeDir = resume ? resume.dir : x.dir;
  let lastProgress = x.sent;

  const attempt = async (dir: string | undefined, offset: number) => {
    const current = beginAttempt(id, l);
    l.speed = new Speed(offset);
    l.lease = lease;
    patch(id, { status: 'uploading', dir, sent: offset, speed: 0 });
    const st = await uploadFile(x.m, x.name, file, dir, {
      signal: l.ctl.signal,
      uploadId: lease.id,
      offset,
      totalBytes: file.size,
      sourceFingerprint: lease.serverFingerprint,
      mtimeMs: !isRemoteFile(file) && typeof file.lastModified === 'number' ? file.lastModified : undefined,
      onProgress: (n) => {
        if (!current()) return;
        lastProgress = n;
        progress(id, n);
      },
      onSent: () => {
        if (current()) patch(id, { status: 'finishing', sent: x.size });
      },
    });
    return st.path;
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
        restart(lease);
        activeDir = undefined;
        useStore.getState().toast(t('transfers.uploadDirFailed', { dir: x.dir!, error: errorText(e) }), showUploads(), undefined, 'error');
      }
    }
    return attempt(undefined, offset);
  };

  patch(id, { started: x.started ?? Date.now() });

  let needResolveOffset = Boolean(resume);
  let offset = 0;
  let autoAttempt = 0;
  let mismatchRetried = false;
  for (;;) {
    try {
      if (needResolveOffset) {
        offset = await resumeOffset(lease, file, l.ctl.signal);
        needResolveOffset = false;
      }
      const path = await runWithFallback(offset);
      end(id, { status: 'done', path });
      return path;
    } catch (e) {
      if (e instanceof UploadCancelled || l.ctl.signal.aborted) {
        end(id, { status: 'cancelled' });
        return undefined;
      }
      if (offset > 0 && !mismatchRetried && e instanceof ApiError && e.code === 'upload_mismatch') {
        // Server detected the source version changed (e.g. remote file edited
        // in place with the same size): discard stale partial lease and restart cleanly from 0.
        mismatchRetried = true;
        restart(lease);
        offset = 0;
        lastProgress = 0;
        continue;
      }
      const retryable = isRetryableUploadError(e);
      // Automatically resume with exponential backoff when bytes were already transmitted.
      if (retryable && !resume && lastProgress > 0 && autoAttempt < AUTO_RESUME_DELAYS_MS.length) {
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
      end(id, {
        status: 'failed',
        error: errorText(e),
        sent: lastProgress,
        resume: retryable ? { kind: 'file', lease, dir: activeDir, source: file } : undefined,
      });
      return undefined;
    }
  }
}

export function uploadFiles(m: string, files: readonly UploadSource[], dir?: string) {
  return queue(m, files, (f) => ({ name: uploadName(f), size: f.size, dir }), runUpload);
}

export function uploadPlaced(m: string, items: PlacedUpload[]) {
  return queue(m, items, (it) => ({ name: it.name, size: it.files.reduce((n, f) => n + f.size, 0), dir: it.dir }), runPlaced);
}

async function runPlaced(id: string, it: PlacedUpload, resumeFrom?: PlacedResume): Promise<string | undefined> {
  const x = find(id);
  const l = live.get(id);
  if (!x || !l) return undefined; // cancelled while waiting
  const leaseBase = `/api/m/${encodeURIComponent(x.m)}/p/files`;
  const startIndex = resumeFrom?.index ?? 0;
  let done = resumeFrom?.done ?? 0;
  l.speed = new Speed(done);
  patch(id, { status: 'uploading', started: x.started ?? Date.now() });
  let last: string | undefined;
  // A resumed folder skips earlier files, including any permanent failures.
  // Keep their count and first message without retaining every response.
  let failed = resumeFrom?.failures;
  let interrupted: { resume: PlacedResume; sent: number } | undefined;

  for (let k = startIndex; k < it.files.length; k++) {
    const f = it.files[k];
    const base = done;
    const resumed = k === startIndex ? resumeFrom : undefined;
    const source = f as UploadSource;
    const lease = resumed?.lease ?? startLease(leaseBase, source instanceof Blob || isRemoteFile(source) ? source : undefined);
    l.lease = lease;
    let fileSent = resumed ? Math.max(0, x.sent - base) : 0;
    try {
      const offset = resumed && lease.hash ? await resumeOffset(lease, source, l.ctl.signal) : 0;
      if (resumed && lease.hash) fileSent = offset;
      const sendCurrent = (off: number) => {
        const current = beginAttempt(id, l);
        return it.send(k, {
          signal: l.ctl.signal,
          uploadId: lease.id,
          offset: off,
          totalBytes: f.size,
          sourceFingerprint: lease.serverFingerprint,
          onProgress: (n) => {
            if (!current()) return;
            fileSent = n;
            progress(id, base + n);
          },
          onSent: () => {
            if (!current()) return;
            if (k === it.files.length - 1) patch(id, { status: 'finishing', sent: x.size });
            else progress(id, base + f.size);
          },
        });
      };
      try {
        last = await sendCurrent(offset);
      } catch (sendErr) {
        if (offset > 0 && sendErr instanceof ApiError && sendErr.code === 'upload_mismatch') {
          restart(lease);
          fileSent = 0;
          last = await sendCurrent(0);
        } else {
          throw sendErr;
        }
      }
    } catch (e) {
      if (e instanceof UploadCancelled || l.ctl.signal.aborted) {
        end(id, { status: 'cancelled' });
        return undefined;
      }
      const prior = failed;
      failed = prior ? { ...prior, count: prior.count + 1 } : { count: 1, firstName: f.name, firstError: errorText(e) };
      if (isRetryableUploadError(e)) {
        interrupted = {
          resume: { kind: 'placed', lease, placed: it, index: k, done: base, failures: prior },
          sent: base + fileSent,
        };
        break;
      }
    }
    done += f.size;
  }
  if (failed) {
    const error =
      it.files.length > 1
        ? t('transfers.someFailed', { n: failed.count, total: it.files.length, name: failed.firstName, error: failed.firstError })
        : failed.firstError;
    end(id, { status: 'failed', error, sent: interrupted?.sent ?? x.sent, resume: interrupted?.resume });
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
  const owner = resumable.get(id);
  if (!owner) return undefined;
  const { entry: existing, resume: rec } = owner;
  resumable.delete(id);
  list.forget(id);
  const restored: Transfer = {
    ...existing,
    status: 'uploading',
    error: undefined,
    ended: undefined,
    speed: 0,
  };
  live.set(id, { ctl: new AbortController() });
  list.add([restored]);
  return rec.kind === 'file' ? runUpload(id, rec.source, rec) : runPlaced(id, rec.placed, rec);
}

/** Uploads pasted files to the machine's upload directory and returns their
 * paths, ready to be pasted into an agent prompt. */
export async function uploadPasted(m: string, files: File[]): Promise<string | undefined> {
  const paths = (await uploadFiles(m, files)).filter((p): p is string => !!p);
  return paths.length ? paths.map(shellQuote).join(' ') + ' ' : undefined;
}

/** Whether an upload can still be cancelled: not once the agent is
 * finishing the file. */
const cancellable = (x: Transfer) => x.status === 'queued' || x.status === 'uploading';

/** Cancels an upload: a waiting one never starts, a running one stops and
 * explicitly destroys its leased temporary file on the remote machine. */
export function cancelUpload(id: string) {
  const x = find(id);
  if (!x || !cancellable(x)) return;
  const l = live.get(id);
  l?.ctl.abort();
  if (l?.lease) void abortUploadLease(l.lease.base, l.lease.id);
  resumable.delete(id);
  // A running upload ends when its request does (runUpload).
  if (x.status === 'queued') end(id, { status: 'cancelled' });
}

// A resumed upload keeps its history id but gets a new controller. Progress
// of this attempt may continue while a confirmation is open.
export function uploadCancellation(x: Transfer) {
  const owner = live.get(x.id);
  if (!owner || !cancellable(x)) return;
  return () => {
    if (live.get(x.id) === owner && !owner.ctl.signal.aborted) cancelUpload(x.id);
  };
}

function releaseResume(id: string) {
  const rec = resumable.get(id)?.resume;
  if (rec) {
    resumable.delete(id);
    void abortUploadLease(rec.lease.base, rec.lease.id);
  }
}

export const forgetUpload = list.forget;
export const clearUploadHistory = list.clear;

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
