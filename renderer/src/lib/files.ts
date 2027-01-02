// File helpers: URLs for previews and uploads into a machine.
import { sha256Hex } from '@workspace/client-core/bytes';
import { answer, ApiError, ClientCode, failureCode, failureDetail, plainFailure, request, type AnswerBody } from './api';

/** Codes of the file routes' failures the UI tells apart
 * (plugins/files/hub/index.ts). */
export const FileCode = {
  /** A file's route named a folder. */
  IsDir: 'is_dir',
  /** A folder's listing named a file. */
  NotDir: 'not_dir',
  NotFound: 'not_found',
  /** The machine's system refused (permission denied). */
  Denied: 'denied',
} as const;

import { fileUrl } from '@workspace/client-core/fileUrl';
export { fileUrl };

/** How long a file's contents read by a pane are trusted before they are
 * checked again (the editor's file cache, the media cache), so that panes
 * showing a file together ask once. */
export const REVALIDATE_MS = 1500;

/** A file's size and modification time (Unix ms): its version, as the
 * hub's ETag says it. */
export interface FileVersion {
  size: number;
  mtime: number;
  stamp?: string;
}

// Earlier nodes have only the two coarse fields in their watch replies.
export function sameFileVersion(a: FileVersion, b: FileVersion) {
  return a.size === b.size && a.mtime === b.mtime && (!a.stamp || !b.stamp || a.stamp === b.stamp);
}

/** The first hex field is a stamp or, on older nodes, a numeric inode.
 * (plugins/transfers/hub/serve.ts) or legacy weak `W/"<size hex>-<mtime hex>"`
 * (mtime before 1970 is negative, with "-" before its digits). */
export function versionOf(etag: string | null): FileVersion | undefined {
  if (!etag) return undefined;
  const strong = /^"([0-9a-f]+)-([0-9a-f]+)-(-?[0-9a-f]+)"$/i.exec(etag);
  if (strong)
    return {
      size: parseInt(strong[2], 16),
      mtime: parseInt(strong[3], 16),
      ...(strong[1].length === 32 ? { stamp: strong[1].toLowerCase() } : {}),
    };
  const weak = /^W\/"([0-9a-f]+)-(-?[0-9a-f]+)"$/i.exec(etag);
  return weak ? { size: parseInt(weak[1], 16), mtime: parseInt(weak[2], 16) } : undefined;
}

/** The first n bytes of a file of machine m (fewer when it is shorter),
 * asked for as a range so that a large file is not sent whole and read no
 * further than n bytes should the answer hold more; undefined when the file
 * cannot be read. */
export async function readFileHead(m: string, path: string, n: number, signal?: AbortSignal): Promise<Uint8Array | undefined> {
  let r: Response;
  try {
    r = await fetch(fileUrl(m, path), { headers: { Range: `bytes=0-${n - 1}` }, cache: 'no-store', signal });
  } catch {
    return undefined;
  }
  const reader = r.body?.getReader();
  if (r.status !== 200 && r.status !== 206) {
    void reader?.cancel().catch(() => {});
    return undefined;
  }
  const head = new Uint8Array(n);
  let got = 0;
  try {
    while (reader && got < n) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.length, n - got);
      head.set(value.subarray(0, take), got);
      got += take;
    }
  } catch {
    return undefined;
  } finally {
    void reader?.cancel().catch(() => {});
  }
  return head.subarray(0, got);
}

/** URL saving paths of machine m: one file as itself, a directory or
 * several paths as one zip archive. */
export function downloadUrl(m: string, paths: string[]): string {
  const q = new URLSearchParams();
  for (const p of paths) q.append('path', p);
  return `/api/m/${encodeURIComponent(m)}/download?${q}`;
}

export interface RemoteStat {
  name: string;
  path?: string;
  size: number;
  mode: number;
  mtime: number;
  is_dir: boolean;
  /** A symbolic link (is_dir and size are its target's). */
  is_link?: boolean;
}

/** A folder's stat and entries; a failure is an ApiError with the agent's
 * code (not_found, not_dir, denied…), which folderProblem reads. */
export async function listDir(m: string, path: string, signal?: AbortSignal): Promise<{ dir: RemoteStat; entries: RemoteStat[] }> {
  return answer(await request(`/api/m/${encodeURIComponent(m)}/list?${new URLSearchParams({ path })}`, signal ? { signal } : undefined));
}

/** An upload ended by its signal. */
export class UploadCancelled extends ApiError {
  constructor() {
    super(ClientCode.Cancelled, 'upload cancelled');
    this.name = 'UploadCancelled';
  }
}

/** An upload that lost its connection to the server. */
export class UploadDisconnected extends ApiError {
  constructor() {
    super(ClientCode.Disconnected, 'connection lost');
    this.name = 'UploadDisconnected';
  }
}

import type { UploadLeaseInfo } from '@workspace/hub-contract/machine';
export type { UploadLeaseInfo };

export interface UploadOptions {
  /** Bytes of the body sent so far (total including any resumed offset). */
  onProgress?(sent: number): void;
  /** The whole body is sent; the server is writing the file. */
  onSent?(): void;
  /** Aborts the request; the agent then removes what it wrote (or keeps a lease until explicitly aborted). */
  signal?: AbortSignal;
  /** Resumable leased upload token. */
  uploadId?: string;
  /** Byte offset already persisted on the machine (zero-copy sliced from Blob/File). */
  offset?: number;
  /** Declared total file size in bytes. */
  totalBytes?: number;
  /** Source file fingerprint validated across resume attempts. */
  sourceFingerprint?: string;
  /** Optional file mtime (ms) to preserve. */
  mtimeMs?: number;
}

/** Generates a URL-safe random uploadId accepted by the hub (UPLOAD_ID_RE). */
export function newUploadId(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

const FINGERPRINT_SAMPLE = 64 << 10;

/** Authoritative fingerprint for a remote machine file used across upload
 * staging, cross-machine copy-from leases and resume verification. */
export function remoteFingerprint(file: Pick<RemoteFile, 'machine' | 'path' | 'name' | 'size' | 'mtime'>): string {
  const mtimePart = typeof file.mtime === 'number' && Number.isFinite(file.mtime) ? `:${file.mtime}` : '';
  return `remote:${file.machine ?? ''}:${file.path ?? file.name}:${file.size}${mtimePart}`;
}

/** Synchronous metadata fingerprint sent on initial upload/copy requests before
 * async content sampling completes. */
export function syncUploadFingerprint(body: UploadBody): string {
  if (isRemoteFile(body)) return remoteFingerprint(body);
  const lastMod = typeof (body as File).lastModified === 'number' ? (body as File).lastModified : 0;
  return `v1:${body.size}:${lastMod}`;
}

/** Computes a lightweight fingerprint of an upload source (`size + lastModified +
 * hash(head64KB + tail64KB)` for File/Blob, or `remoteFingerprint` for
 * RemoteFile; cross-machine `/copy-from` leases are additionally version-bound
 * by the hub to the opened source file's stat). */
export async function fingerprintUploadBody(body: UploadBody): Promise<string> {
  if (isRemoteFile(body)) return remoteFingerprint(body);
  const lastMod = typeof (body as File).lastModified === 'number' ? (body as File).lastModified : 0;
  if (body.size === 0 || typeof body.slice !== 'function') {
    return `blob:${body.size}:${lastMod}:empty`;
  }
  try {
    const headEnd = Math.min(body.size, FINGERPRINT_SAMPLE);
    const tailStart = Math.max(headEnd, body.size - FINGERPRINT_SAMPLE);
    const readSlice = async (b: Blob): Promise<Uint8Array> => {
      if (typeof b.arrayBuffer === 'function') return new Uint8Array(await b.arrayBuffer());
      return new Uint8Array(0);
    };
    const head = await readSlice(body.slice(0, headEnd));
    const tail = tailStart < body.size ? await readSlice(body.slice(tailStart, body.size)) : new Uint8Array(0);
    const combined = new Uint8Array(head.length + tail.length);
    combined.set(head, 0);
    combined.set(tail, head.length);
    const hash = await sha256Hex(combined);
    return `blob:${body.size}:${lastMod}:${hash}`;
  } catch {
    return `blob:${body.size}:${lastMod}`;
  }
}

/** Queries a leased upload's persisted byte offset from the hub. Returns null
 * ONLY when no lease exists (404) or the endpoint is unsupported (400/405/501);
 * propagates transient network/5xx errors and cancellations so callers do not
 * mistakenly reset a resumable upload back to offset 0. */
export async function queryUploadLease(basePath: string, uploadId: string, signal?: AbortSignal): Promise<UploadLeaseInfo | null> {
  if (signal?.aborted) throw new UploadCancelled();
  let res: Response;
  try {
    res = await fetch(`${basePath}/uploads/${encodeURIComponent(uploadId)}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    });
  } catch {
    throw signal?.aborted ? new UploadCancelled() : new UploadDisconnected();
  }
  if (res.status === 404 || res.status === 400 || res.status === 405 || res.status === 501) return null;
  if (!res.ok) {
    let j: AnswerBody = {};
    try {
      j = await res.json();
    } catch {
      /* not JSON */
    }
    throw new ApiError(failureCode(res, j), typeof j.message === 'string' ? j.message : res.statusText, res.status, failureDetail(j));
  }
  try {
    const j = (await res.json()) as Partial<UploadLeaseInfo>;
    if (j.uploadId === uploadId && typeof j.offset === 'number' && Number.isSafeInteger(j.offset) && j.offset >= 0) {
      return {
        uploadId: j.uploadId,
        offset: j.offset,
        ...(j.commit !== undefined
          ? {
              commit:
                j.commit?.state === 'committed' && typeof j.commit.path === 'string' && j.commit.path
                  ? { state: 'committed' as const, path: j.commit.path }
                  : { state: 'unknown' as const },
            }
          : {}),
        totalBytes: typeof j.totalBytes === 'number' ? j.totalBytes : 0,
        leaseExpiresAt: typeof j.leaseExpiresAt === 'number' ? j.leaseExpiresAt : 0,
      };
    }
  } catch {
    if (signal?.aborted) throw new UploadCancelled();
  }
  return null;
}

/** Explicitly aborts and deletes a leased upload's staged temporary file on the
 * remote machine. Best-effort; never throws. */
export async function abortUploadLease(basePath: string, uploadId: string): Promise<void> {
  try {
    await fetch(`${basePath}/uploads/${encodeURIComponent(uploadId)}`, { method: 'DELETE' });
  } catch {
    // best-effort cleanup
  }
}

/** A file of a machine sent on to another (a drop or a paste of another
 * machine's files): copied directly between the two machines by the hub
 * (using `machine` and `path`), falling back to reading through the page
 * against older hubs. File-like for the uploads' lists. */
export interface RemoteFile {
  readonly name: string;
  readonly size: number;
  readonly type: string;
  /** The source machine and path for direct hub-side copies. */
  readonly machine?: string;
  readonly path?: string;
  /** Optional source mtime (ms) when known from listing/stat. */
  readonly mtime?: number;
  /** Its machine's answer when falling back to page-relayed streaming. */
  open(signal?: AbortSignal): Promise<Pick<Blob, 'stream'>>;
}

/** What an upload sends: a file of this computer, or one of a machine. */
export type UploadBody = Blob | RemoteFile;

export const isRemoteFile = (b: UploadBody): b is RemoteFile => typeof (b as RemoteFile).open === 'function';

/** Path's file of machine m as an upload's body (size: as listed). */
export function remoteFile(
  m: string,
  path: string,
  size: number,
  name = path.slice(path.lastIndexOf('/') + 1),
  mtime?: number,
): RemoteFile {
  return {
    name,
    size,
    type: '',
    machine: m,
    path,
    ...(typeof mtime === 'number' && Number.isFinite(mtime) ? { mtime } : {}),
    async open(signal) {
      const r = await request(fileUrl(m, path), { cache: 'no-store', signal });
      if (!r.ok || !r.body) {
        void r.body?.cancel().catch(() => {});
        throw plainFailure(r);
      }
      const body = r.body;
      return { stream: () => body as ReturnType<Blob['stream']> };
    },
  };
}

const UNSUPPORTED = Symbol('copyFromUnsupported');

/** Calls a hub-direct cross-machine copy route (`/copy-from`), reading NDJSON
 * progress (`progress`, `sent`, `done`, `error`). Returns `UNSUPPORTED` when
 * an older hub answers with a non-JSON 404 so the caller can fall back to
 * streaming through the page. */
export async function copyFromHub<T>(
  url: string,
  payload: Record<string, unknown>,
  opts: SendOptions,
  pick: (done: Record<string, unknown>) => T,
): Promise<T | typeof UNSUPPORTED> {
  if (opts.signal?.aborted) throw new UploadCancelled();
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: opts.signal,
    });
  } catch {
    throw opts.signal?.aborted ? new UploadCancelled() : new UploadDisconnected();
  }
  const ctype = (res.headers.get('Content-Type') ?? '').toLowerCase();
  if (!res.ok) {
    if (res.status === 404 && !ctype.includes('application/json')) return UNSUPPORTED;
    let j: AnswerBody = {};
    try {
      j = await res.json();
    } catch {
      if (opts.signal?.aborted) throw new UploadCancelled();
    }
    throw failed(res.status, j, opts);
  }
  if (!res.body) {
    let j: Record<string, unknown> = {};
    try {
      j = (await res.json()) as Record<string, unknown>;
    } catch {
      throw opts.signal?.aborted ? new UploadCancelled() : new UploadDisconnected();
    }
    if (j.t === 'error') throw failed(typeof j.status === 'number' ? j.status : 502, j as AnswerBody, opts);
    return pick(j);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let result: { value: T } | undefined;
  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed) as Record<string, unknown>;
    if (msg.t === 'progress' && typeof msg.sent === 'number') opts.onProgress?.(msg.sent);
    else if (msg.t === 'sent') opts.onSent?.();
    else if (msg.t === 'done') result = { value: pick(msg) };
    else if (msg.t === 'error') throw failed(typeof msg.status === 'number' ? msg.status : 502, msg as AnswerBody, opts);
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        handleLine(line);
        nl = buf.indexOf('\n');
      }
    }
    buf += dec.decode();
    if (buf.trim()) handleLine(buf);
  } catch (e) {
    if (opts.signal?.aborted) throw new UploadCancelled();
    if (e instanceof ApiError) throw e;
    throw new UploadDisconnected();
  } finally {
    reader.releaseLock();
  }
  if (result) return result.value;
  throw opts.signal?.aborted ? new UploadCancelled() : new UploadDisconnected();
}

export { UNSUPPORTED as COPY_FROM_UNSUPPORTED };

/** Upload into the machine's upload directory, where the server picks a
 * unique file name derived from name, or into the existing directory dir
 * under name, or name-1, name-2… when that is taken. Another machine's file
 * is copied directly by the hub when supported, falling back to page streaming. */
export async function uploadFile(m: string, name: string, body: UploadBody, dir?: string, opts: UploadOptions = {}): Promise<RemoteStat> {
  if (isRemoteFile(body) && body.machine && body.path) {
    const direct = await copyFromHub<RemoteStat>(
      `/api/m/${encodeURIComponent(m)}/copy-from`,
      {
        from: body.machine,
        path: body.path,
        name,
        ...(dir ? { dir } : {}),
        ...(opts.uploadId ? { uploadId: opts.uploadId } : {}),
        ...(opts.offset ? { offset: opts.offset } : {}),
        ...(opts.sourceFingerprint ? { sourceFingerprint: opts.sourceFingerprint } : {}),
      },
      opts,
      (d) => d.stat as RemoteStat,
    );
    if (direct !== UNSUPPORTED) return direct;
  }
  const q = new URLSearchParams({ name });
  if (dir) q.set('dir', dir);
  if (opts.uploadId && opts.offset && opts.offset > 0) {
    q.set('uploadId', opts.uploadId);
    q.set('offset', String(opts.offset));
    if (opts.totalBytes !== undefined) q.set('totalBytes', String(opts.totalBytes));
    if (opts.sourceFingerprint) q.set('sourceFingerprint', opts.sourceFingerprint);
  }
  return sendBody(`/api/m/${encodeURIComponent(m)}/upload?${q}`, body, opts) as Promise<RemoteStat>;
}

type SendOptions = UploadOptions & { failure?(status: number, answer: AnswerBody): Error };

/** The error of a failed answer: failure's, by default an ApiError with
 * the answer's code (http_NNN without one). */
function failed(status: number, j: AnswerBody, opts: SendOptions): Error {
  if (opts.failure) return opts.failure(status, j);
  return new ApiError(failureCode({ status }, j), typeof j.message === 'string' ? j.message : '', status, failureDetail(j));
}

/** POSTs body to url with the progress and cancelling of uploadFile, and
 * resolves with the JSON answer. A failure rejects with failure(status,
 * answer), by default an ApiError (failed). The desktop app's shell gets
 * an XMLHttpRequest's body whole, without progress, so it is a fetch with
 * the body streamed: what the shell pulled of it is what was sent. */
export function sendBody(url: string, body: UploadBody, opts: SendOptions = {}): Promise<unknown> {
  if (opts.signal?.aborted) return Promise.reject(new UploadCancelled());
  return streamBody(url, body, opts);
}

async function streamBody(url: string, from: UploadBody, opts: SendOptions): Promise<unknown> {
  const offset = opts.offset && opts.offset > 0 ? opts.offset : 0;
  // Another machine's file: its machine answers first, so a file it cannot
  // read fails as itself, not as the upload's lost connection.
  let body: Pick<Blob, 'stream'>;
  try {
    if (isRemoteFile(from)) {
      if (offset > 0) {
        // Page-relayed remote reads always start at byte 0 and carry no prefix
        // proof; fail closed so the caller discards the partial lease and restarts.
        throw failed(409, { error: 'upload_mismatch', message: 'cannot resume remote file without direct copy' }, opts);
      }
      body = await from.open(opts.signal);
    } else body = offset > 0 ? from.slice(offset) : from;
  } catch (e) {
    throw opts.signal?.aborted ? new UploadCancelled() : e;
  }
  const reader = body.stream().getReader();
  let sent = offset;
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        const { done, value } = await reader.read();
        if (done) {
          c.close();
          opts.onSent?.();
          return;
        }
        sent += value.byteLength;
        c.enqueue(value);
        opts.onProgress?.(sent);
      },
      cancel: (why) => reader.cancel(why),
    },
    { highWaterMark: 0 },
  );
  const headers: Record<string, string> = {};
  if (opts.uploadId) headers['X-Upload-Id'] = opts.uploadId;
  if (offset > 0) headers['X-Upload-Offset'] = String(offset);
  if (opts.totalBytes !== undefined) headers['X-Upload-Total'] = String(opts.totalBytes);
  if (opts.sourceFingerprint) headers['X-Upload-Fingerprint'] = opts.sourceFingerprint;
  if (opts.mtimeMs !== undefined) headers['X-Upload-Mtime'] = String(opts.mtimeMs);
  let res: Response;
  try {
    // duplex: a streamed body (not in the DOM types yet).
    res = await fetch(url, {
      method: 'POST',
      ...(Object.keys(headers).length ? { headers } : {}),
      body: stream,
      signal: opts.signal,
      duplex: 'half',
    } as RequestInit);
  } catch {
    throw opts.signal?.aborted ? new UploadCancelled() : new UploadDisconnected();
  }
  let j: AnswerBody = {};
  try {
    j = await res.json();
  } catch {
    if (opts.signal?.aborted) throw new UploadCancelled();
    /* not JSON: the status says it */
  }
  if (res.ok) return j;
  throw failed(res.status, j, opts);
}

/** The name a pasted or dropped file is uploaded under: clipboard images
 * may have no name or extension. */
export function uploadName(f: Pick<File, 'name' | 'type'>): string {
  const ext = f.name.includes('.') ? '' : f.type.startsWith('image/') ? '.' + f.type.slice(6).replace('jpeg', 'jpg') : '';
  return (f.name || 'paste') + ext;
}

export function shellQuote(p: string): string {
  return /^[\w@%+=:,./~-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`;
}

export function formatSize(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}
