// File helpers: URLs for previews and uploads into a machine.
import { answer, ApiError, ClientCode, failureCode, failureDetail, request, type AnswerBody } from './api';
import { viaDesktop } from './transport';

/** Codes of the file routes' failures the UI tells apart
 * (backend/features/files/hub.ts). */
export const FileCode = {
  /** A file's route named a folder. */
  IsDir: 'is_dir',
  /** A folder's listing named a file. */
  NotDir: 'not_dir',
  NotFound: 'not_found',
  /** The machine's system refused (permission denied). */
  Denied: 'denied',
} as const;

/** URL showing a file of machine m (ranges, for media). Saving one goes
 * through download.ts startDownload, which the downloads panel follows. */
export function fileUrl(m: string, path: string): string {
  return `/api/m/${encodeURIComponent(m)}/file?${new URLSearchParams({ path })}`;
}

/** A file's size and modification time (Unix ms): its version, as the
 * hub's ETag says it. */
export interface FileVersion {
  size: number;
  mtime: number;
}

/** The version in a file response's ETag (W/"<size hex>-<mtime hex>",
 * backend/features/files serve.ts; the mtime of a file changed before 1970
 * is below 0, "-" before its digits). */
export function versionOf(etag: string | null): FileVersion | undefined {
  const m = /^W\/"([0-9a-f]+)-(-?[0-9a-f]+)"$/i.exec(etag ?? '');
  return m ? { size: parseInt(m[1], 16), mtime: parseInt(m[2], 16) } : undefined;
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

export interface UploadOptions {
  /** Bytes of the body sent so far. */
  onProgress?(sent: number): void;
  /** The whole body is sent; the server is writing the file. */
  onSent?(): void;
  /** Aborts the request; the agent then removes what it wrote. */
  signal?: AbortSignal;
}

/** Upload into the machine's upload directory, where the server picks a
 * unique file name derived from name, or into the existing directory dir
 * under name, or name-1, name-2… when that is taken. */
export function uploadFile(m: string, name: string, body: Blob, dir?: string, opts: UploadOptions = {}): Promise<RemoteStat> {
  const q = new URLSearchParams({ name });
  if (dir) q.set('dir', dir);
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
 * answer), by default an ApiError (failed). In a browser it is
 * an XMLHttpRequest: only it reports how much of a request body is sent.
 * The desktop app's shell gets an XMLHttpRequest's body whole, without
 * progress, so there it is a fetch with the body streamed: what the shell
 * pulled of it is what was sent. */
export function sendBody(url: string, body: Blob, opts: SendOptions = {}): Promise<unknown> {
  if (opts.signal?.aborted) return Promise.reject(new UploadCancelled());
  return viaDesktop ? streamBody(url, body, opts) : xhrBody(url, body, opts);
}

function xhrBody(url: string, body: Blob, opts: SendOptions): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    const done = () => opts.signal?.removeEventListener('abort', abort);
    xhr.open('POST', url);
    // Upload listeners must be set before send().
    xhr.upload.onprogress = (e) => opts.onProgress?.(e.loaded);
    xhr.upload.onload = () => opts.onSent?.();
    xhr.onload = () => {
      done();
      let j: AnswerBody = {};
      try {
        j = JSON.parse(xhr.responseText);
      } catch {
        /* not JSON: the status says it */
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(j);
      else reject(failed(xhr.status, j, opts));
    };
    xhr.onerror = () => {
      done();
      reject(new UploadDisconnected());
    };
    xhr.onabort = () => {
      done();
      reject(new UploadCancelled());
    };
    opts.signal?.addEventListener('abort', abort);
    xhr.send(body);
  });
}

async function streamBody(url: string, body: Blob, opts: SendOptions): Promise<unknown> {
  const reader = body.stream().getReader();
  let sent = 0;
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
  let res: Response;
  try {
    // duplex: a streamed body (not in the DOM types yet).
    res = await fetch(url, { method: 'POST', body: stream, signal: opts.signal, duplex: 'half' } as RequestInit);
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
export function uploadName(f: File): string {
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
