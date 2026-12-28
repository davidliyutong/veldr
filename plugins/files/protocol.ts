// The file explorer's actions on a machine
// (docs/features/28-file-explorer.md), as the machine side serves them
// (features/files/machine): the changes the explorer makes, the stat of the
// directories it shows, what a selection holds (Properties), saving an
// editor's text, uploads into its folders and showing a path in the
// system's file manager. The agent expands every
// path (~, relative to home) and refuses the root, the home directory and
// what holds it, and its own data directory; it answers failures with codes
// the UI translates (not_found, exists, denied, refused, conflict,
// partial_write, …).
//
// write and upload stream: the reply has no result; the hub then sends
// the body as ChunkWriter chunks with their end marker, and the agent
// answers a second line, {ok, plugin: Result} or {ok: false, code, error}.
// A body that ends without the marker leaves nothing on the machine.
import { MAX_PATTERNS, MAX_PATTERN, MAX_STAT } from './shared/contract.ts';
import { z } from '../../backend/shared/vendor/zod.ts';
import { defineProtocol } from '../../backend/shared/contracts/protocol.ts';

/** Bounds an editor's save (the agent's limit). */
export const MAX_WRITE = 32 << 20;
/** Bounds the paths of one stat (the agent's limit). */
export { MAX_STAT };
/** Bounds the matches returned by one find request. */
export const MAX_FIND_LIMIT = 500;
/** Bounds an upload (64 GiB safety ceiling; hub and agent both enforce it without truncation). */
export const MAX_UPLOAD = 64 * 2 ** 30;

/** The state of a path the explorer follows; exists is false when it is
 * gone, or with error when its state is not known (busy, timeout, denied,
 * failed): the explorer then keeps what it shows. */
export const entry = z.object({
  path: z.string(),
  exists: z.boolean(),
  is_dir: z.boolean().optional(),
  size: z.number(),
  /** Unix milliseconds. */
  mtime: z.number(),
  stamp: z
    .string()
    .regex(/^[a-f0-9]{32}$/)
    .optional(),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  error: z.string().optional(),
});
export type Entry = z.infer<typeof entry>;

/** What a change made: the paths it made, the file's state after a save
 * or an upload, and the codes of the paths an action on several failed on. */
export const result = z.object({
  paths: z.array(z.string()).optional(),
  entry: entry.optional(),
  failed: z.record(z.string(), z.string()).optional(),
});
export type Result = z.infer<typeof result>;

const path = z.string();
const paths = z.array(z.string());

/** A change of large trees (a copy, a removal) answers after its work. */
const CHANGE_MS = 10 * 60_000;

/** Bounds the paths one watch stream follows (the agent's limit). */
export const MAX_WATCH = 512;
/** Bounds the length of a watched path. */
export const MAX_WATCH_PATH = 4096;

/** A line the hub writes on a watch stream: paths to start and to stop
 * following, as the clients name them (absolute, or ~ and relative to the
 * home directory). */
export const watchCommand = z.object({
  add: z.array(z.string().min(1).max(MAX_WATCH_PATH)).max(MAX_WATCH).optional(),
  remove: z.array(z.string().max(MAX_WATCH_PATH)).max(MAX_WATCH).optional(),
});
export type WatchCommand = z.infer<typeof watchCommand>;

/** Why a path is not followed by a watch: the clients poll its stat
 * instead. unsupported: no file watch for it (a network file system, a
 * system without inotify watches left); limit: too many paths. */
export const WatchError = { Unsupported: 'unsupported', Limit: 'limit' } as const;

/** A line the agent writes on a watch stream: a path's state (as the stat
 * action's) when it is added and each time it changes (appears, goes, or
 * its size or modification time changes; for a directory, also when
 * anything in it changes, which rev counts); with error, why it is not
 * followed (WatchError). */
export const watchEvent = entry.extend({ rev: z.number().optional() });
export type WatchEvent = z.infer<typeof watchEvent>;

export const findMatch = z.object({
  path: z.string(),
  rel: z.string(),
  name: z.string(),
  is_dir: z.boolean().optional(),
});
export type FindMatch = z.infer<typeof findMatch>;

export const findResult = z.object({
  matches: z.array(findMatch),
  truncated: z.boolean().optional(),
});
export type FindResult = z.infer<typeof findResult>;

/** Bounds the paths of one usage (the explorer's Properties). */
export const MAX_USAGE_PATHS = 1000;

/** A path of a usage as it is itself (a link's own state, not its
 * target's); exists is false with error when its state is not known. */
export const usageItem = z.object({
  path: z.string(),
  exists: z.boolean(),
  is_dir: z.boolean().optional(),
  is_link: z.boolean().optional(),
  size: z.number(),
  /** Unix milliseconds. */
  mtime: z.number(),
  /** The permission bits (and setuid, setgid, sticky). */
  mode: z.number().optional(),
  error: z.string().optional(),
});
export type UsageItem = z.infer<typeof usageItem>;

/** What the paths of a usage hold, themselves included: each path's state
 * in their order, how many files, folders, links and other entries (FIFOs,
 * sockets, devices) there are, the bytes of the files and links (a file
 * with several hard links once) and those allocated on disk. skipped
 * counts the folders not entered (on another file system), unreadable the
 * entries and folders that could not be read. partial says why the walk
 * stopped before the end (entries, time): the totals are then at least
 * these. */
export const usage = z.object({
  items: z.array(usageItem),
  files: z.number(),
  dirs: z.number(),
  links: z.number(),
  others: z.number(),
  size: z.number(),
  disk: z.number(),
  skipped: z.number(),
  unreadable: z.number(),
  partial: z.string().optional(),
});
export type Usage = z.infer<typeof usage>;

/** Leased resumable upload state reported by files.uploadQuery or upload handshake. */
export const uploadLease = z.object({
  uploadId: z.string(),
  offset: z.number().int().min(0),
  totalBytes: z.number().int().min(0),
  leaseExpiresAt: z.number(),
  commit: z
    .discriminatedUnion('state', [
      z.object({ state: z.literal('committed'), path: z.string().min(1) }),
      z.object({ state: z.literal('unknown') }),
    ])
    .optional(),
  prefixSha256: z.string().optional(),
});
export type UploadLease = z.infer<typeof uploadLease>;

const saveParams = z.object({ path, expect: entry.optional(), force: z.boolean().optional() });

export const filesProtocol = defineProtocol('files', {
  /** The state of paths, in their order. The agent waits at most 10 s for
   * them (a dead mount) and runs at most 8 stats at once. */
  stat: { params: z.object({ paths: paths.max(MAX_STAT) }), result: z.array(entry), timeoutMs: 20_000 },
  /** Bounded recursive file/dir search under dir for @ autocomplete (match
   * "fuzzy", .gitignore-aware, capped at 2000 entries / 2 s) and for the file
   * explorer's whole-project filename filter (match "name", optional regex,
   * hidden and exclude patterns, capped at 50000 entries / 5 s). Read-only
   * and never follows symlinks. */
  find: {
    params: z.object({
      dir: path,
      query: z.string().max(256).optional(),
      limit: z.number().int().min(1).max(MAX_FIND_LIMIT).optional(),
      match: z.enum(['fuzzy', 'name']).optional(),
      regex: z.boolean().optional(),
      noIgnore: z.boolean().optional(),
      hidden: z.boolean().optional(),
      exclude: z.array(z.string().max(MAX_PATTERN)).max(MAX_PATTERNS).optional(),
    }),
    result: findResult,
    timeoutMs: 10_000,
  },
  /** The explorer's Properties: what paths hold (usage), walked below the
   * folders among them only when asked. Read-only; never follows a link,
   * stays on each path's file system, at most 2 walks at once (3 s for a
   * place, else busy), capped at 200000 entries / 10 s, then partial. */
  usage: {
    params: z.object({ paths: z.array(z.string().min(1)).min(1).max(MAX_USAGE_PATHS) }),
    result: usage,
    timeoutMs: 30_000,
  },
  /** A folder; a taken name fails (exists), or with unique the folder takes
   * the first free name-1, name-2… */
  mkdir: { params: z.object({ path, unique: z.boolean().optional() }), result, timeoutMs: CHANGE_MS },
  /** Folders with the folders that lead to them; those there are kept. */
  mkdirs: { params: z.object({ paths }), result, timeoutMs: CHANGE_MS },
  /** A new empty file; a taken name fails. */
  create: { params: z.object({ path }), result, timeoutMs: CHANGE_MS },
  /** A new name or place for path; never replaces anything. */
  rename: { params: z.object({ path, to: z.string() }), result, timeoutMs: CHANGE_MS },
  /** paths into dir under their own names, replacing nothing. */
  move: { params: z.object({ paths, dir: z.string() }), result, timeoutMs: CHANGE_MS },
  /** Copies of paths into dir ("name copy", "name copy 2"… when taken);
   * stops when the hub closes the stream. */
  copy: { params: z.object({ paths, dir: z.string() }), result, timeoutMs: CHANGE_MS },
  /** paths into the user's trash. */
  trash: { params: z.object({ paths }), result, timeoutMs: CHANGE_MS },
  /** Removes paths for good; stops when the hub closes the stream. */
  remove: { params: z.object({ paths }), result, timeoutMs: CHANGE_MS },
  /** Puts back what trash moved (the explorer's Undo): each of paths, a
   * path in the trash as trash answered it, back to the path of the same
   * index of dests, replacing nothing; a freedesktop.org trash's info file
   * for it goes too. A node of an earlier release refuses the action. */
  untrash: { params: z.object({ paths, dests: paths }), result, timeoutMs: CHANGE_MS },
  /** Saves an editor's text (at most MAX_WRITE bytes) into path, which must
   * be as the editor loaded it (expect; none: the file must not exist)
   * unless force. A file changed since fails with conflict, whose message
   * is "conflict: " and its state now as JSON. Streams (above). */
  write: {
    transfer: 'file',
    params: saveParams,
    result: z.object({}),
    stream: true,
  },
  // An older node would strip the digest from a plain write.
  writeChecked: {
    transfer: 'file',
    params: saveParams.refine((p) => !!p.expect?.sha256 && !p.force),
    result: z.object({}),
    stream: true,
  },
  /** A file into path under a free name (name-1.ext… when taken), or with
   * replace over the file there; received in full before anything at path
   * changes. Optional uploadId/offset/totalBytes/sourceFingerprint enable
   * leased resumable staging; earlyReply enables duplex early-stop on error.
   * Streams (above). */
  upload: {
    transfer: 'file',
    params: z.object({
      path,
      replace: z.boolean().optional(),
      mode: z.enum(['overwrite', 'rename', 'skip', 'fail']).optional(),
      uploadId: z.string().optional(),
      offset: z.number().int().min(0).optional(),
      totalBytes: z.number().int().min(0).optional(),
      sourceFingerprint: z.string().optional(),
      verifyPrefix: z.boolean().optional(),
      mtimeMs: z.number().optional(),
      earlyReply: z.boolean().optional(),
    }),
    result: z.object({
      upload: uploadLease.optional(),
    }),
    stream: true,
  },
  /** Queries persisted byte offset and lease expiry of a resumable upload. */
  uploadQuery: {
    params: z.object({ uploadId: z.string().min(1) }),
    result: z.object({ lease: uploadLease.nullable() }),
    timeoutMs: 15_000,
  },
  /** Explicitly aborts and deletes a resumable upload's staged temp file and lease. */
  uploadAbort: {
    params: z.object({ uploadId: z.string().min(1) }),
    result: z.object({ removed: z.boolean() }),
    timeoutMs: 15_000,
  },
  /** Shows path in the system's file manager (the hub asks only for its
   * own machine, for a client on its host). */
  reveal: { params: z.object({ path }), result, timeoutMs: 30_000 },
  /** Follows paths for the hub's clients (machine/watch.ts): after the
   * reply the hub writes watchCommand lines and the agent writes watchEvent
   * lines, a path's state once it is added and again whenever it changes,
   * coalesced and throttled. Read-only, as the stat. Everything it watches
   * ends when the stream closes. A node of an earlier release refuses the
   * action (bad_params): the hub's clients poll the stat then. Streams. */
  watch: { params: z.object({}), result: z.object({}), stream: true },
});

/** The actions that change paths and take their parameters as JSON. */
export const CHANGES = ['mkdir', 'mkdirs', 'create', 'rename', 'move', 'copy', 'trash', 'untrash', 'remove'] as const;
export type Change = (typeof CHANGES)[number];

export const WS_EVENTS = [{ type: 'files.watch', direction: 'in', owner: 'backend' }] as const;

/** Public HTTP/protocol error codes emitted by the files and transfers features. */
export const ERROR_CODES = [
  'bad_params',
  'bad_regex',
  'bad_request',
  'busy',
  'cancelled',
  'conflict',
  'denied',
  'exists',
  'failed',
  'invalid_result',
  'is_dir',
  'no_space',
  'not_dir',
  'not_found',
  'offline',
  'offset_mismatch',
  'outdated',
  'partial_write',
  'reveal_failed',
  'reveal_unavailable',
  'stat',
  'too_large',
  'transport',
  'trash_unavailable',
] as const;
