// The file explorer's requests to the hub (plugins/files): the
// changes, the stat it polls, what a selection holds (Properties) and
// saving an editor's text. Listings and
// file contents come from the hub's own routes (lib/files.ts).
import { sha256Hex } from '@workspace/client-core/bytes';
import type { FileStatEntry } from '@host/services';
import { captureMachine } from '@host/writeContext';
import { t } from '@host/i18n';
import {
  abortUploadLease,
  COPY_FROM_UNSUPPORTED,
  copyFromHub,
  isRemoteFile,
  queryUploadLease,
  sendBody,
  type FileVersion,
  type UploadBody,
  type UploadLeaseInfo,
  type UploadOptions,
} from '@host/files';
import {
  answer,
  type AnswerBody,
  ApiError,
  isUnconfirmedWrite,
  failureCode,
  failureDetail,
  httpCode,
  jsonInit,
  makeErrorText,
  request,
} from '@host/http';

import type { FilterEnd, FilterEvent, FilterMatch } from '../shared/contract.ts';

export type Entry = FileStatEntry;

/** What a change made: the new paths, and the codes of the paths an
 * action on several failed on. */
export interface Result {
  paths?: string[];
  entry?: Entry;
  failed?: Record<string, string>;
}

/** What the explorer's filter asks a machine for, below dir. */
export interface FilterParams {
  dir: string;
  query: string;
  regex?: boolean;
  noIgnore?: boolean;
  hidden?: boolean;
  exclude?: readonly string[];
}

/** A path of a usage as it is itself (a link's own state). */
export interface UsageItem {
  path: string;
  exists: boolean;
  is_dir?: boolean;
  is_link?: boolean;
  size: number;
  /** Unix milliseconds. */
  mtime: number;
  /** The permission bits. */
  mode?: number;
  error?: string;
}

/** What paths hold, themselves included (plugins/files/protocol.ts
 * usage): partial (entries, time) when the machine stopped counting at its
 * bounds, the totals then at least these. */
export interface Usage {
  items: UsageItem[];
  files: number;
  dirs: number;
  links: number;
  others: number;
  /** Bytes of the files and links, a file with several hard links once. */
  size: number;
  /** Bytes allocated on disk. */
  disk: number;
  /** Folders on another file system, counted but not entered. */
  skipped: number;
  /** Entries and folders that could not be read. */
  unreadable: number;
  partial?: string;
}

/** A failure with the code the hub or the machine gave. */
export class FilesError extends ApiError {
  constructor(code: string, message: string, detail?: string) {
    super(code, message, 0, detail);
    this.name = 'FilesError';
  }
}

/** A save refused because the file changed since the editor loaded it;
 * current is how it is now. */
export class ConflictError extends FilesError {
  constructor(readonly current: Entry) {
    super('conflict', 'file changed');
    this.name = 'ConflictError';
  }
}

/** A failure as the user reads it (also errorText's of lib/api, which the
 * uploads panel shows). */
export const errorText = makeErrorText(FilesError, 'files.error', {
  // The message is the cause's code; legacy agents send EROFS as code
  // 'read_only'.
  special: (e) => {
    if (e.code === 'partial_write')
      return t(e.message.endsWith('no_space') ? 'files.error.partial_write.no_space' : 'files.error.partial_write');
    if (e.code === 'read_only') return t('files.error.read_only_fs');
    return undefined;
  },
});

const base = (m: string) => `/api/m/${encodeURIComponent(m)}/p/files`;

/** A failed answer's error; a 409 that says how the file is now is a
 * save's conflict. */
function failure(r: Response, j: AnswerBody): Error {
  if (r.status === 409 && j.error === 'conflict' && j.current) return new ConflictError(j.current as Entry);
  return new FilesError(failureCode(r, j), j.message ?? r.statusText, failureDetail(j));
}

const post = async <T>(m: string, action: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> =>
  answer<T>(await request(`${base(m)}/${action}`, { ...jsonInit('POST', body), signal }), failure);

const change = (m: string, action: string, body: Record<string, unknown>, signal?: AbortSignal) => post<Result>(m, action, body, signal);

export type FileWriteExpect = (FileVersion & { original: string }) | 'new' | 'force';

export const filesApi = {
  /** A new folder; a taken name fails, or with unique becomes name-1… */
  mkdir: (m: string, path: string, o: { unique?: boolean } = {}) => change(m, 'mkdir', o.unique ? { path, unique: true } : { path }),
  /** Folders with the folders leading to them; those there are kept. */
  mkdirs: (m: string, paths: string[]) => change(m, 'mkdirs', { paths }),
  /** A new empty file; fails when the name is taken. */
  create: (m: string, path: string) => change(m, 'create', { path }),
  /** Renames or moves one path; never replaces anything. */
  rename: (m: string, path: string, to: string) => change(m, 'rename', { path, to }),
  /** Moves paths into dir under their names; taken names fail. */
  move: (m: string, paths: string[], dir: string, signal?: AbortSignal) => change(m, 'move', { paths, dir }, signal),
  /** Copies paths into dir ("name copy" when the name is taken). */
  copy: (m: string, paths: string[], dir: string, signal?: AbortSignal) => change(m, 'copy', { paths, dir }, signal),
  trash: (m: string, paths: string[]) => change(m, 'trash', { paths }),
  /** Puts back what trash moved: paths (in the trash, as trash answered)
   * to dests, replacing nothing. */
  untrash: (m: string, paths: string[], dests: string[]) => change(m, 'untrash', { paths, dests }),
  /** Deletes for good. */
  remove: (m: string, paths: string[], signal?: AbortSignal) => change(m, 'remove', { paths }, signal),

  /** The state of paths (at most 200; a POST, as their URL would be too
   * long for proxies, that changes nothing). */
  async stat(m: string, paths: string[], signal?: AbortSignal): Promise<Entry[]> {
    return (await post<{ entries?: Entry[] }>(m, 'stat', { paths }, signal)).entries ?? [];
  },

  /** What paths hold (Properties): walked on the machine, bounded there;
   * aborting signal stops the walk. */
  async usage(m: string, paths: string[], signal?: AbortSignal): Promise<Usage> {
    const r = await request(`${base(m)}/usage`, { ...jsonInit('POST', { paths }), cache: 'no-store', signal });
    return answer<Usage>(r, failure);
  },

  /** Every file and folder below dir that matches: found takes them as the
   * machine finds them and answers false to end it for want of memory;
   * resolves with why it ended. Aborting signal stops
   * the machine's walk. */
  async filter(m: string, p: FilterParams, found: (matches: FilterMatch[]) => boolean, signal?: AbortSignal): Promise<FilterEnd> {
    const q = new URLSearchParams({ dir: p.dir, query: p.query });
    if (p.regex) q.set('regex', '1');
    if (p.noIgnore) q.set('noIgnore', '1');
    if (p.hidden !== undefined) q.set('hidden', p.hidden ? '1' : '0');
    if (p.exclude !== undefined) {
      if (p.exclude.length === 0) q.append('exclude', '');
      else for (const pat of p.exclude) q.append('exclude', pat);
    }
    const r = await request(`${base(m)}/filter?${q}`, { cache: 'no-store', signal });
    if (!r.ok || !r.body) {
      await answer(r, failure);
      throw new FilesError('transport', 'no answer');
    }
    const reader = r.body.getReader();
    const text = new TextDecoder();
    let left = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new FilesError('transport', 'the search ended early');
      const lines = (left + text.decode(value, { stream: true })).split('\n');
      left = lines.pop()!;
      for (const line of lines) {
        const ev = JSON.parse(line) as FilterEvent;
        if ('end' in ev) return ev.end;
        if (found(ev.matches)) continue;
        await reader.cancel();
        return 'memory';
      }
    }
  },

  /** Shows path in the file manager of the hub's own computer (Finder on
   * macOS): only for its own machine, from a page on that computer. */
  reveal: (m: string, path: string) => change(m, 'reveal', { path }),

  /** Whether reveal is offered to this page for machine m's paths. */
  async revealAvailable(m: string): Promise<boolean> {
    const r = await request(`${base(m)}/reveal`, { cache: 'no-store' });
    return !!(await answer<{ available?: boolean }>(r, failure)).available;
  },

  /** Uploads a file from this computer (or copies another machine's directly
   * on the hub, falling back to page streaming on older hubs) into path: under
   * a free name (name-1.ext… when taken), or over the file there with replace,
   * as a save writes it. Resolves with where it landed; progress and cancelling
   * as lib/files' uploads. */
  async upload(m: string, path: string, file: UploadBody, o: UploadOptions & { replace?: boolean } = {}): Promise<string> {
    const failure = (status: number, j: AnswerBody) =>
      new FilesError(j.error === 'too_large' ? 'upload_too_large' : (j.error ?? httpCode(status)), j.message ?? '');
    if (isRemoteFile(file) && file.machine && file.path) {
      const direct = await copyFromHub<Result>(
        `${base(m)}/copy-from`,
        {
          from: file.machine,
          fromPath: file.path,
          path,
          ...(o.replace ? { replace: true } : {}),
          ...(o.uploadId ? { uploadId: o.uploadId } : {}),
          ...(o.offset ? { offset: o.offset } : {}),
          ...(o.sourceFingerprint ? { sourceFingerprint: o.sourceFingerprint } : {}),
        },
        { ...o, failure },
        (d) => d.result as Result,
      );
      if (direct !== COPY_FROM_UNSUPPORTED) return direct.paths?.[0] ?? path;
    }
    const q = new URLSearchParams({ path });
    if (o.replace) q.set('replace', '1');
    if (o.uploadId && o.offset && o.offset > 0) {
      q.set('uploadId', o.uploadId);
      q.set('offset', String(o.offset));
      if (o.totalBytes !== undefined) q.set('totalBytes', String(o.totalBytes));
      if (o.sourceFingerprint) q.set('sourceFingerprint', o.sourceFingerprint);
    }
    const r = (await sendBody(`${base(m)}/upload?${q}`, file, { ...o, failure })) as Result;
    return r.paths?.[0] ?? path;
  },

  /** Queries persisted byte offset of a resumable explorer upload. */
  queryUpload: (m: string, uploadId: string, signal?: AbortSignal): Promise<UploadLeaseInfo | null> =>
    queryUploadLease(base(m), uploadId, signal),

  /** Explicitly aborts and deletes a resumable explorer upload's staged file. */
  abortUpload: (m: string, uploadId: string): Promise<void> => abortUploadLease(base(m), uploadId),

  async write(
    m: string,
    path: string,
    text: string | Uint8Array<ArrayBuffer>,
    expect: FileWriteExpect,
    current = captureMachine(m),
  ): Promise<Entry> {
    const q = new URLSearchParams({ path });
    if (expect === 'new') q.set('new', '1');
    else if (expect === 'force') q.set('force', '1');
    else {
      q.set('recreate', '1');
      q.set('mtime', String(expect.mtime));
      q.set('size', String(expect.size));
      q.set('sha256', await sha256Hex(expect.original));
    }
    if (!current()) throw new FilesError('cancelled', 'cancelled');
    const body = typeof text === 'string' ? new TextEncoder().encode(text) : text;
    let reply: Result | undefined;
    try {
      const r = await request(`${base(m)}/write?${q}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body,
      });
      reply = await answer<Result>(r, failure);
    } catch (err) {
      if (!isUnconfirmedWrite(err)) throw err;
    }
    const entry = reply?.entry;
    if (
      current() &&
      entry?.exists === true &&
      !entry.error &&
      !entry.is_dir &&
      // The node resolves a symlink before saving and reports its target.
      (entry.path === path ||
        (typeof entry.path === 'string' &&
          entry.path.startsWith('/') &&
          Array.isArray(reply?.paths) &&
          reply.paths.length === 1 &&
          reply.paths[0] === entry.path)) &&
      Number.isSafeInteger(entry.mtime) &&
      entry.size === body.length
    ) {
      return entry;
    }
    throw new FilesError('write_unconfirmed', 'write_unconfirmed');
  },
};
