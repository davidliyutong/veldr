// The Git feature's actions on a machine (docs/features/31-git.md), as the
// machine side serves them (features/git/machine): the state of a
// repository (its branch, status, history, refs, the contents of files at a
// revision) and the changes the panel and the graph make. Every action
// takes the same parameters (params), each reading its own members; the
// agent checks them (bad_params, bad_ref, not_a_repo) and runs git with an
// argument vector of its own, under its own timeouts (reads 15 s, changes
// 120 s).
//
// The hub passes results on to the page as the agent wrote them, so the
// results are loose objects: they are typed, and a member a later agent
// adds still reaches the page. A member the agent leaves out when empty is
// optional.
import { REMOTE_ACTIONS, REMOTE_PROMPT_KINDS, type RemotePrompt } from './shared/contract.ts';
import { z } from '../../backend/shared/vendor/zod.ts';
import { defineProtocol, type Action } from '../../backend/shared/contracts/protocol.ts';

/** How long a read and a change may take: longer than the agent's own
 * timeouts, which end git before them. */
export const READ_MS = 40_000;
export const WRITE_MS = 5 * 60_000;

const str = z.string().optional();
const flag = z.boolean().optional();
const int = z.int().optional();
const strings = z.array(z.string()).optional();

/** The parameters of every action (the agent's Params). */
export const params = z.object({
  /** The repository's top level; path a directory (repo) or a file of the
   * repository (blob). */
  repo: str,
  path: str,
  paths: strings,
  /** Paths a discard removes. */
  untracked: strings,
  /** A stage of all changes leaves untracked files out. */
  tracked: flag,
  /** A commit or ref, the other side of a compare, and the parent
   * (1-based) a commit is shown, cherry-picked or reverted against. */
  rev: str,
  rev2: str,
  parent: int,
  /** show: return only the commit's metadata, without its changed files. */
  noFiles: flag,
  /** A blob's side: worktree, index, head or a revision (raw: not the
   * working tree's, which the file route serves). */
  source: str,
  /** blob: optional byte cap (clamped to MAX_BLOB); larger blobs fail fast with tooLarge. */
  maxBytes: int,
  /** diffStat: read only staged (HEAD vs index) stats, skipping working tree diff. */
  stagedOnly: flag,
  /** The log's page, branches (all when empty) and remote branches. */
  skip: int,
  limit: int,
  branches: strings,
  remotes: flag,
  // writeIndex: content and optimistic concurrency baseline (blob OID)
  text: str,
  expectedOid: str,
  expectedMode: z.enum(['100644', '100755']).optional(),
  // applyPatch
  patch: str,
  cached: flag,
  reverse: flag,
  // commit, tagCreate, stashPush
  message: str,
  amend: flag,
  signoff: flag,
  // branches and tags
  name: str,
  to: str,
  at: str,
  checkout: flag,
  force: flag,
  // merge, rebase, abort, continue, reset
  ref: str,
  noFF: flag,
  onto: str,
  op: str,
  mode: str,
  // stashes: the entry's index and the commit stash@{index} must name;
  // raw: the object id of the version the caller holds (nothing follows
  // the reply when it is the file's)
  index: int,
  hash: str,
  includeUntracked: flag,
  // fetch, pull, push
  remote: str,
  branch: str,
  tag: str,
  prune: flag,
  rebase: flag,
  setUpstream: flag,
  forceWithLease: flag,
  all: flag,
  // repos: the directory searched below, how deep (1–4, 3 by default;
  // limit bounds the repositories found, 256 by default, 512 at most) and
  // whether directories named with a leading "." are searched too
  dir: str,
  depth: int,
  hidden: flag,
  // summaries: the top levels counted (at most 64)
  repos: strings,
});
export type Params = z.input<typeof params>;

const list = <T extends z.ZodType>(t: T) => z.array(t);

/** A worktree reported by `git worktree list --porcelain`. */
const worktree = z.looseObject({
  path: z.string(),
  branch: str,
  head: str,
  bare: flag,
  main: flag,
});

/** The repository a directory is in. */
export const repoResult = z.looseObject({
  root: z.string(),
  gitDir: z.string(),
  commonDir: z.string(),
  branch: str,
  head: str,
  detached: flag,
  upstream: str,
  ahead: z.number(),
  behind: z.number(),
  /** An operation in progress: merge, rebase, cherryPick or revert. */
  state: str,
  remotes: list(z.string()),
  remoteUrls: z.record(z.string(), z.string()).optional(),
  parents: strings,
  nested: strings,
  /** What each nested repository's .git is (nodes of earlier releases
   * leave it out). */
  nestedKinds: z.record(z.string(), z.enum(['repo', 'worktree', 'submodule'])).optional(),
  /** The search for nested repositories stopped at one of its bounds:
   * there may be more than nested lists. */
  nestedTruncated: flag,
  /** Worktrees of this repository (main first, including external/sibling
   * linked worktrees), omitted when there are no linked worktrees. */
  worktrees: z.array(worktree).optional(),
});

/** The repositories below a directory, it excluded (repos); truncated: the
 * search stopped at its bounds, there may be more. */
export const reposResult = z.looseObject({ repos: list(z.string()), truncated: flag });

/** A repository's changes counted (summaries): files with a change in the
 * index (staged), in the working tree (unstaged), untracked and in
 * conflict; error: the code of why they could not be counted. */
const summary = z.looseObject({
  repo: z.string(),
  branch: str,
  ahead: int,
  behind: int,
  staged: z.number(),
  unstaged: z.number(),
  untracked: z.number(),
  conflicted: z.number(),
  error: str,
});

/** A file of the status. */
const file = z.looseObject({
  path: z.string(),
  orig: str,
  x: z.string(),
  y: z.string(),
  kind: z.string(),
  submodule: flag,
  mtime: int,
  size: int,
  stamp: str,
});

export const statusResult = z.looseObject({
  branch: str,
  head: str,
  upstream: str,
  ahead: z.number(),
  behind: z.number(),
  state: str,
  files: list(file),
  truncated: flag,
  ignored: strings,
  ignoredTruncated: flag,
});

const commit = z.looseObject({
  hash: z.string(),
  parents: list(z.string()),
  author: z.string(),
  email: z.string(),
  /** Unix seconds. */
  date: z.number(),
  subject: z.string(),
});

const stash = z.looseObject({ index: z.number(), hash: z.string(), base: z.string(), date: z.number(), message: z.string() });

export const logResult = z.looseObject({
  commits: list(commit),
  more: z.boolean(),
  refs: z.array(z.looseObject({ name: z.string(), hash: z.string() })).optional(),
  stashes: z.array(stash).optional(),
  head: str,
  branch: str,
});

export const showResult = z.looseObject({
  commit: commit.extend({ committer: z.string(), committerEmail: z.string(), commitDate: z.number(), message: z.string() }).optional(),
  base: z.string(),
  target: z.string(),
  files: list(
    z.looseObject({
      path: z.string(),
      orig: str,
      status: z.string(),
      added: z.number(),
      deleted: z.number(),
      binary: flag,
      submodule: flag,
      oldSha: str,
      newSha: str,
    }),
  ),
});

export const blobResult = z.looseObject({
  exists: z.boolean(),
  binary: flag,
  tooLarge: flag,
  text: z.string(),
  size: z.number(),
  mtime: int,
  /** Worktree file identity stamp (nodes of earlier releases leave it out). */
  stamp: str,
  /** A binary file's contents' SHA-256 (hex): the diff pane says whether
   * they changed (nodes of earlier releases leave it out). */
  digest: str,
  /** True when the entry is a gitlink submodule (mode 160000). */
  submodule: flag,
  /** Submodule commit SHA when submodule is true. */
  commit: str,
  /** Index/HEAD blob object id (40/64-hex, or '' when absent from index/HEAD). */
  oid: str,
  /** Entry file mode in index/HEAD ('100644', '100755', or '120000'). */
  mode: str,
});

/** Bounds a file's bytes raw sends: the largest file the UI's media cache
 * keeps (renderer/src/state/mediaCache.ts MAX_MEDIA_FILE_BYTES). */
export const MAX_RAW = 64 << 20;

/** A file of the index, HEAD or a revision whose bytes raw sends: its
 * object id and size; tooLarge over MAX_RAW. */
export const rawResult = z.looseObject({
  exists: z.boolean(),
  oid: str,
  size: z.number(),
  tooLarge: flag,
});
export type RawResult = z.output<typeof rawResult>;

/** Whether raw's bytes follow its reply: the file is there, within
 * MAX_RAW, and not the version the caller holds (hash, its object id). */
export const rawFollows = (r: RawResult, hash?: string): boolean => r.exists && !r.tooLarge && !!r.oid && r.oid !== hash;

const branch = z.looseObject({
  name: z.string(),
  full: z.string(),
  hash: z.string(),
  remote: flag,
  current: flag,
  upstream: str,
  ahead: int,
  behind: int,
  gone: flag,
  date: z.number(),
  subject: z.string(),
});

const tag = z.looseObject({ name: z.string(), hash: z.string(), annotated: flag, date: z.number(), subject: str });

const counts = z.record(z.string(), z.tuple([z.number(), z.number()]));

/** What a change printed. */
export const done = z.looseObject({ output: str });

/** How writeIndex synchronized the working tree alongside updating the index. */
export const worktreeSync = z.enum(['synced_equal', 'synced_merged', 'index_only_overlap', 'index_only_missing', 'index_only_changed']);
export type WorktreeSync = z.output<typeof worktreeSync>;

/** What writeIndex answered: the new index blob OID, mode, and worktree sync result. */
export const writeIndexResult = z.looseObject({
  oid: z.string(),
  mode: z.enum(['100644', '100755']),
  worktreeSync,
  worktreeStat: z.looseObject({ size: z.number(), mtime: z.number(), stamp: str }).optional(),
});
export type WriteIndexResult = z.output<typeof writeIndexResult>;

/** The actions that change nothing, their parameters in the query. */
export const READS = ['repo', 'status', 'log', 'show', 'blob', 'branches', 'tags', 'stashes', 'diffStat', 'watch', 'repos'] as const;
/** The actions that change nothing whose parameters are a JSON body (a list
 * of paths too long for a query). */
export const BODY_READS = ['summaries'] as const;
/** The changes. */
export const WRITES = [
  'stage',
  'unstage',
  'applyPatch',
  'writeIndex',
  'discard',
  'commit',
  'checkout',
  'branchCreate',
  'branchDelete',
  'branchRename',
  'merge',
  'rebase',
  'abort',
  'continue',
  'cherryPick',
  'revert',
  'reset',
  'tagCreate',
  'tagDelete',
  'stashPush',
  'stashApply',
  'stashPop',
  'stashDrop',
  'fetch',
  'pull',
  'push',
] as const;
/** The reads whose bytes follow their reply on the stream (raw), each a
 * GET of its own that the hub does not keep. */
export const STREAM_READS = ['raw'] as const;
export type Read = (typeof READS)[number];
export type BodyRead = (typeof BODY_READS)[number];
export type Write = (typeof WRITES)[number];

export const MAX_REMOTE_EVENT_LINE = 64 << 10;
export const remotePromptKind = z.enum(REMOTE_PROMPT_KINDS);

export const remoteRunParams = params.extend({
  action: z.enum(REMOTE_ACTIONS),
});
export type RemoteRunParams = z.input<typeof remoteRunParams>;

export const remotePromptEvent = z.object({
  t: z.literal('prompt'),
  id: z.string(),
  kind: remotePromptKind,
  text: z.string(),
  host: z.string().optional(),
  fingerprint: z.string().optional(),
}) satisfies z.ZodType<RemotePromptEvent>;
export const remoteDoneEvent = z.object({
  t: z.literal('done'),
  ok: z.boolean(),
  output: z.string().optional(),
  code: z.string().optional(),
  message: z.string().optional(),
  detail: z.string().optional(),
});
export const remoteEvent = z.discriminatedUnion('t', [remotePromptEvent, remoteDoneEvent]);
export type RemotePromptEvent = RemotePrompt & { t: 'prompt' };
export type RemoteDoneEvent = z.infer<typeof remoteDoneEvent>;
export type RemoteEvent = z.infer<typeof remoteEvent>;

export const remoteCommand = z.discriminatedUnion('t', [
  z.object({ t: z.literal('answer'), id: z.string(), value: z.string().max(4096) }),
  z.object({ t: z.literal('acceptHostKey'), id: z.string(), fingerprint: z.string().max(128) }),
  z.object({ t: z.literal('decline'), id: z.string() }),
]);
export type RemoteCommand = z.infer<typeof remoteCommand>;

/** Bounds the repositories one git watch stream follows on a machine. */
export const MAX_GIT_WATCH = 64;
export const MAX_GIT_WATCH_PATH = 4096;

export const GitWatchError = {
  Unsupported: 'unsupported',
  Limit: 'limit',
  NotRepo: 'not_a_repo',
} as const;

export const gitWatchCommand = z.object({
  add: z.array(z.string().min(1).max(MAX_GIT_WATCH_PATH)).max(MAX_GIT_WATCH).optional(),
  remove: z.array(z.string().max(MAX_GIT_WATCH_PATH)).max(MAX_GIT_WATCH).optional(),
});
export type GitWatchCommand = z.infer<typeof gitWatchCommand>;

export const gitWatchEvent = z.object({
  repo: z.string(),
  token: z.string().optional(),
  refs: z.string().optional(),
  config: z.string().optional(),
  worktreeRev: z.number().optional(),
  degraded: z.boolean().optional(),
  error: z.string().optional(),
});
export type GitWatchEvent = z.infer<typeof gitWatchEvent>;

const read = <R extends z.ZodType>(result: R) => ({ params, result, timeoutMs: READ_MS }) satisfies Action;
const write = { params, result: done, timeoutMs: WRITE_MS } satisfies Action;

export const gitProtocol = defineProtocol('git', {
  repo: read(repoResult),
  status: read(statusResult),
  log: read(logResult),
  show: read(showResult),
  blob: read(blobResult),
  branches: read(list(branch)),
  tags: read(list(tag)),
  stashes: read(list(stash)),
  /** Lines added and deleted per path, in the working tree and the index,
   * with optional lists of paths git reported as binary. */
  diffStat: read(z.looseObject({ worktree: counts, staged: counts, worktreeBinary: strings, stagedBinary: strings })),
  /** A token that changes with the index, HEAD, refs, configuration or an
   * operation in progress; the panel polls it. */
  watch: read(z.looseObject({ token: z.string(), refs: z.string(), config: z.string() })),
  /** The repositories below a directory that is in none, found by their
   * .git without running git (the explorer's folders of repositories). */
  repos: read(reposResult),
  /** The changes of several repositories counted, each with a status that
   * leaves out what git ignores (the explorer's collapsed repositories). */
  summaries: read(list(summary)),
  /** A file's bytes in the index, HEAD or a revision (the diff pane's
   * previews of images and PDFs; the working tree's go through the file
   * route): the reply (rawResult), then, when rawFollows, exactly size
   * bytes, as git prints them. A node of an earlier release refuses it
   * (bad_params "unknown action"). Streams. */
  raw: { params, result: rawResult, stream: true, timeoutMs: READ_MS },
  /** Follows repositories' .git metadata and working-tree changes on a stream
   * owned by the hub (machine/watchStream.ts). Nodes of earlier releases refuse
   * with bad_params ("unknown action") and clients fall back to polling. */
  watchStream: { params: z.object({}), result: z.object({}), stream: true },
  /** Runs a user-initiated remote Git action with a per-run SSH askpass bridge
   * (machine/askpass.ts), streaming prompt/done events and answer commands. */
  remoteRun: { params: remoteRunParams, result: z.object({ started: z.literal(true) }), stream: true, timeoutMs: WRITE_MS },
  ...(Object.fromEntries(WRITES.map((w) => [w, write])) as Record<Write, typeof write>),
  writeIndex: { params, result: writeIndexResult, timeoutMs: WRITE_MS },
  // Older nodes must reject the action before they can ignore the mode.
  writeIndexChecked: { params: params.refine((p) => !!p.expectedMode && !p.force), result: writeIndexResult, timeoutMs: WRITE_MS },
});

/** Public /ws events handled by the git feature. */
export const WS_EVENTS = [{ type: 'git.watch', direction: 'in', owner: 'backend' }] as const;

/** Public HTTP/protocol error codes emitted by the git feature. */
export const ERROR_CODES = [
  'auth_required',
  'bad_params',
  'bad_ref',
  'bad_request',
  'busy',
  'cancelled',
  'conflicts',
  'denied',
  'diverged',
  'empty_message',
  'failed',
  'git_failed',
  'git_missing',
  'host_key_mismatch',
  'index_busy',
  'index_conflict',
  'not_a_repo',
  'not_found',
  'op_gone',
  'outdated',
  'stale',
  'timeout',
  'too_large',
] as const;
