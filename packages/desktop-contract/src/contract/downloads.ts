import * as z from 'zod/mini';
// Files the app's windows downloaded from machines, on this computer: where
// the shell saw each one saved, and showing one in the system's file manager
// or opening it (desktop/src/downloads.ts). The page names a download by the
// id it gave it (`?dl=`, plugins/transfers/ui/download.ts), never by a path: the shell
// acts only on files it recorded itself, for windows of the hub the
// download came from.

import { ALL_MODES, ALL_WINDOWS, CONTRACT_LIMITS, boundedList, type EndpointSpec } from './schema';

/** A download id as plugins/transfers/ui/download.ts makes them (16 random bytes in
 * unpadded base64url), with room for other lengths. */
export const DOWNLOAD_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

const id = z.string().check(z.regex(DOWNLOAD_ID_RE));
const saved = z.strictObject({
  id,
  path: z.string().check(z.minLength(1), z.maxLength(CONTRACT_LIMITS.maxFolderPathLen)),
  open: z.boolean(),
});
const reveal = z.enum(['shown', 'unknown', 'missing']);
const open = z.enum(['opened', 'unknown', 'missing', 'program', 'failed']);
const resume = z.enum(['resumed', 'not_resumable', 'unknown']);

export type DownloadSaved = z.output<typeof saved>;
export type DownloadRevealResult = z.output<typeof reveal>;
export type DownloadOpenResult = z.output<typeof open>;
export type DownloadResumeResult = z.output<typeof resume>;

export const DOWNLOAD_ENDPOINTS = {
  'downloads.saved': {
    name: 'downloads.saved',
    channel: 'desktop:downloads-saved',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: boundedList(id, CONTRACT_LIMITS.maxDownloads),
    result: boundedList(saved, CONTRACT_LIMITS.maxDownloads),
    fallback: [] as DownloadSaved[],
  },
  'downloads.reveal': {
    name: 'downloads.reveal',
    channel: 'desktop:downloads-reveal',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: id,
    result: reveal,
    fallback: 'unknown' as DownloadRevealResult,
  },
  'downloads.open': {
    name: 'downloads.open',
    channel: 'desktop:downloads-open',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: id,
    result: open,
    fallback: 'unknown' as DownloadOpenResult,
  },
  'downloads.resume': {
    name: 'downloads.resume',
    channel: 'desktop:downloads-resume',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: id,
    result: resume,
    fallback: 'unknown' as DownloadResumeResult,
  },
} as const satisfies Record<string, EndpointSpec<unknown, unknown>>;
