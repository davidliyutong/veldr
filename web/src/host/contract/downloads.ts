// Files the app's windows downloaded from machines, on this computer: where
// the shell saw each one saved, and showing one in the system's file manager
// or opening it (desktop/src/downloads.ts). The page names a download by the
// id it gave it (`?dl=`, web/src/download.ts), never by a path: the shell
// acts only on files it recorded itself, for windows of the hub the
// download came from.

import { ALL_MODES, ALL_WINDOWS, CONTRACT_LIMITS, fail, hasExactKeys, ok, type EndpointSpec, type Schema } from './schema';

/** A download id as web/src/download.ts makes them (16 random bytes in
 * unpadded base64url), with room for other lengths. */
export const DOWNLOAD_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

/** A download the shell saw saved: where, and whether it may be opened
 * (a program, or a file marked executable, is only shown). */
export interface DownloadSaved {
  id: string;
  path: string;
  open: boolean;
}

/** How showing a download in the file manager went: shown, not a download
 * the shell recorded for this hub's windows, or no longer where it was saved. */
export type DownloadRevealResult = 'shown' | 'unknown' | 'missing';
/** How opening a download went: as revealing, or a program (refused: it is
 * shown instead), or the system could not open it. */
export type DownloadOpenResult = 'opened' | 'unknown' | 'missing' | 'program' | 'failed';
/** How resuming an interrupted download in Electron went: resumed in place
 * on the existing .crdownload, no longer resumable, or unknown to the shell. */
export type DownloadResumeResult = 'resumed' | 'not_resumable' | 'unknown';

const REVEAL_RESULTS: ReadonlySet<string> = new Set(['shown', 'unknown', 'missing']);
const OPEN_RESULTS: ReadonlySet<string> = new Set(['opened', 'unknown', 'missing', 'program', 'failed']);
const RESUME_RESULTS: ReadonlySet<string> = new Set(['resumed', 'not_resumable', 'unknown']);

const downloadIdSchema: Schema<string> = {
  description: 'download id',
  limits: { minLen: 16, maxLen: 64 },
  decode(raw) {
    return typeof raw === 'string' && DOWNLOAD_ID_RE.test(raw) ? ok(raw) : fail('invalid download id');
  },
};

const downloadIdsSchema: Schema<string[]> = {
  description: 'download ids',
  limits: { maxItems: CONTRACT_LIMITS.maxDownloads },
  decode(raw) {
    if (!Array.isArray(raw) || raw.length > CONTRACT_LIMITS.maxDownloads) return fail('expected at most maxDownloads ids');
    if (!raw.every((x) => typeof x === 'string' && DOWNLOAD_ID_RE.test(x))) return fail('invalid download id');
    return ok([...(raw as string[])]);
  },
};

const savedListSchema: Schema<DownloadSaved[]> = {
  description: 'saved downloads',
  limits: { maxItems: CONTRACT_LIMITS.maxDownloads, maxPathLen: CONTRACT_LIMITS.maxFolderPathLen },
  decode(raw) {
    if (!Array.isArray(raw) || raw.length > CONTRACT_LIMITS.maxDownloads) return fail('expected a list of saved downloads');
    const out: DownloadSaved[] = [];
    for (const x of raw) {
      if (!hasExactKeys(x, ['id', 'path', 'open'])) return fail('expected {id, path, open}');
      if (typeof x.id !== 'string' || !DOWNLOAD_ID_RE.test(x.id)) return fail('invalid download id');
      if (typeof x.path !== 'string' || !x.path || x.path.length > CONTRACT_LIMITS.maxFolderPathLen) return fail('invalid path');
      if (typeof x.open !== 'boolean') return fail('invalid open');
      out.push({ id: x.id, path: x.path, open: x.open });
    }
    return ok(out);
  },
};

function enumSchema<T extends string>(values: ReadonlySet<string>, label: string): Schema<T> {
  return {
    description: label,
    decode(raw) {
      return typeof raw === 'string' && values.has(raw) ? ok(raw as T) : fail(`invalid ${label}`);
    },
  };
}

export const DOWNLOAD_ENDPOINTS = {
  'downloads.saved': {
    name: 'downloads.saved',
    channel: 'desktop:downloads-saved',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: downloadIdsSchema,
    result: savedListSchema,
    fallback: [] as DownloadSaved[],
  },
  'downloads.reveal': {
    name: 'downloads.reveal',
    channel: 'desktop:downloads-reveal',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: downloadIdSchema,
    result: enumSchema<DownloadRevealResult>(REVEAL_RESULTS, 'reveal result'),
    fallback: 'unknown' as DownloadRevealResult,
  },
  'downloads.open': {
    name: 'downloads.open',
    channel: 'desktop:downloads-open',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: downloadIdSchema,
    result: enumSchema<DownloadOpenResult>(OPEN_RESULTS, 'open result'),
    fallback: 'unknown' as DownloadOpenResult,
  },
  'downloads.resume': {
    name: 'downloads.resume',
    channel: 'desktop:downloads-resume',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: downloadIdSchema,
    result: enumSchema<DownloadResumeResult>(RESUME_RESULTS, 'resume result'),
    fallback: 'unknown' as DownloadResumeResult,
  },
} as const satisfies Record<string, EndpointSpec<unknown, unknown>>;
