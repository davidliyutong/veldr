// Host configuration types, timing defaults, request option/env validation,
// unix socket locking/binding, and response formatting helpers.
import { randomBytes } from 'node:crypto';
import {
  constants as fsc,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
} from 'node:fs';
import { connect, type Server, type Socket } from 'node:net';
import { posix } from 'node:path';
import { requiresFull, type ChatSpec } from '../../../../../backend/shared/agents/kinds.ts';
import type { Logger } from '../../../../../backend/shared/lib/log.ts';
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import { listenUnix } from '../../../../../backend/machine/sockets.ts';
import { closeQuietly, tryLock } from '../../../../../backend/machine/sys/fs.ts';
import type { Adapters, ClientInfo, McpServer } from '../../adapter.ts';
import { SWEEP_TIMING } from '../../groups.ts';
import { validOption } from '../chat.ts';
import type { Env } from '../env.ts';
import type { SubscriberLimits } from '../subscriber.ts';

/** The host's times, in ms, which tests shorten. */
export interface HostTiming {
  /** How long the host stays without an agent process and a connection. */
  idleExit: number;
  /** How long an agent has to make its session or list its sessions. */
  startTimeout: number;
  /** How long an agent has to answer a command. */
  callTimeout: number;
  /** How long an adapter has to end its agent gracefully. */
  closeGrace: number;
  /** How long the agents have after SIGTERM on a signal. */
  killAfter: number;
  /** The unit of idleStopMinutes. */
  minute: number;
  /** The unit of retentionDays. */
  day: number;
  /** How often the journal's bounds are checked. */
  enforceEvery: number;
  /** How long changes of a chat its adapter states wait to be told together. */
  infoDelay: number;
  /** How long after it began to stop a host is ended by exit. */
  stopDeadline: number;
  /** How long a connection has to send its request, and to take an answer. */
  requestTimeout: number;
  /** How long the attached connections have to take the end of their chats
   * when the host stops. */
  stopFlush: number;
  /** How often the processes of the agents' groups are looked at for their
   * records (plugins/chat/machine/groups.ts). */
  groupsLook: number;
  /** How long a group that a host that was killed left has after SIGTERM
   * before SIGKILL (groups.ts sweepGroups). */
  groupsTerm: number;
}

export const HOST_TIMING: HostTiming = {
  idleExit: 60_000,
  startTimeout: 60_000,
  callTimeout: 30_000,
  closeGrace: 10_000,
  killAfter: 300,
  minute: 60_000,
  day: 24 * 3600_000,
  enforceEvery: 3600_000,
  infoDelay: 250,
  stopDeadline: chat.STOP_GRACE_MS,
  requestTimeout: 10_000,
  stopFlush: 2000,
  groupsLook: 30_000,
  groupsTerm: SWEEP_TIMING.termMs,
};

/** The connections served at a time. */
export const MAX_CONNS = 256;
export const MAX_REFUSING = 8;
/** The session listings and model probes that may run at a time, how many
 * more wait in FIFO order before refusing, and the commands one attached
 * connection may have waiting for an agent. */
export const MAX_PROBES = 4;
export const MAX_PROBE_QUEUE = 16;
export const MAX_CALLS = 8;
/** The most kinds Op.Agents asks about. */
export const MAX_KINDS = 64;
const MAX_CHAT_ENV = 1000;
const MAX_CHAT_ENV_NAME = 128;
const MAX_CHAT_ENV_VALUE = 64 << 10;
const CHAT_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** How much of a line that is too long is read before the answer that
 * says so, for the answer to reach a client still writing. */
export const MAX_DISCARD = 4 * chat.MAX_LINE;
/** How many bytes of events are written between two checks of the
 * journal's bounds; they are checked every enforceEvery besides. */
export const ENFORCE_BYTES = 1 << 20;
/** How long a host that starts waits for one that may serve the socket
 * already. */
const DIAL_MS = 1000;

/** The most events a window of an attach (Op.Attach tail or around) spans
 * when it is made to start at the oldest queued message still waiting; a
 * message waiting from before that is sent with the attach's answer
 * instead (Response.queued), its turn not replayed. */
export const QUEUED_WINDOW_MAX = 2000;

/** The most bytes of the queued events an attach's answer carries
 * (Response.queued): those beyond are left out. */
export const QUEUED_HEAD_BYTES = chat.MAX_EVENTS_PAGE_BYTES;

/** Serve's error when another host serves the run directory's socket. */
export class RunningError extends Error {
  constructor(detail = '') {
    super(`chathost: another chat host serves the socket${detail ? `: ${detail}` : ''}`);
    this.name = 'RunningError';
  }
}

/** Runtime metadata reported optionally in `Hello.runtime` so diagnostics
 * can identify which runtime is actually serving `chat.sock`. */
export type HostRuntimeKind = 'node' | 'bun' | 'builtin';

export interface HostRuntimeInfo {
  readonly kind: HostRuntimeKind;
  readonly version: string;
}

/** Derives `Hello.runtime` metadata from `process.versions` and whether the
 * process is the compiled standalone executable. */
export function detectHostRuntime(
  versions: Readonly<{ bun?: string; node?: string }> = process.versions,
  standalone = false,
): HostRuntimeInfo {
  if (standalone) return { kind: 'builtin', version: versions.bun ?? versions.node ?? '' };
  if (versions.bun) return { kind: 'bun', version: versions.bun };
  return { kind: 'node', version: versions.node ?? '' };
}

export interface HostOptionsBase<THost = unknown> {
  holder?: () => Promise<string>;
  /** Optional active runtime metadata surfaced in `Hello.runtime`. */
  readonly pluginVersion?: string;
  readonly runtime?: HostRuntimeInfo;
  /** The instance's data directory: the journal is this host's DB_NAME in it. */
  base: string;
  /** The instance's run directory, which exists and is the user's alone
   * (0700): the host serves SOCKET_NAME in it. */
  run: string;
  logger: Logger;
  /** The adapters, by name (hosts/machine/features.ts chatAdapters). */
  adapters: Adapters;
  /** The chat spec of a kind (#shared/agents/kinds.ts chatSpec). */
  spec: (kind: string) => ChatSpec | undefined;
  /** Who the agents are told their client is. */
  client: ClientInfo;
  /** Ends the host gracefully. */
  signal?: AbortSignal;
  /** Subscribes to termination signals
   * (SIGHUP, SIGTERM, SIGINT): on the first, every agent's process group
   * gets SIGTERM and the adapters end their agents; what is left gets
   * SIGKILL at the next signal, or killAfter later at the latest. Returns
   * the unsubscription. */
  signals?: (on: (sig: string) => void) => () => void;
  /** Ends the process of a host that has not ended stopDeadline after it
   * began to stop (something of it hangs): its children's groups are
   * killed, and exit(1) is called. */
  exit?: (code: number) => void;
  timing?: Partial<HostTiming>;
  /** Replaces the settings, not clamped, until a configure (tests). */
  settings?: chat.HostSettings;
  /** Replaces the login shell that tells the user's environment (tests). */
  environ?: (signal: AbortSignal) => Promise<Env>;
  /** The host's own environment (process.env by default). */
  hostEnv?: Env;
  /** Is told the host once it serves (tests). */
  onHost?: (h: THost) => void;
  subscriberLimits?: SubscriberLimits;
  /** Replaces QUEUED_WINDOW_MAX (tests). */
  queuedWindowMax?: number;
  /** The collaboration MCP server a collaborating chat's agent gets as the
   * agent session chat (Request.collab; hosts/machine/chathost.ts: this
   * build's collab-mcp command on the run directory's collab socket); a
   * host without it gives none. */
  collabMcp?: (chat: string) => McpServer;
}

/** A refusal of a request. */
export const refusal = (code: string, message: string): chat.Response => ({ error: { code, message } });

/** Validates optional extra env variables for a new chat; undefined for none,
 * null when invalid. Kept in memory only (never logged or written to disk). */
export function validateEnv(raw: Record<string, string> | undefined): Record<string, string> | undefined | null {
  if (!raw) return undefined;
  const entries = Object.entries(raw);
  if (!entries.length) return undefined;
  if (entries.length > MAX_CHAT_ENV) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (typeof k !== 'string' || k.length > MAX_CHAT_ENV_NAME || !CHAT_ENV_NAME.test(k)) return null;
    if (typeof v !== 'string' || Buffer.byteLength(v) > MAX_CHAT_ENV_VALUE || v.includes('\0')) return null;
    out[k] = v;
  }
  return out;
}

/** What a new chat starts with, as a request asked for it; undefined when
 * a value is out of its bounds (Options.models: at most MAX_START_MODELS
 * non-empty values). */
export function startOptions(o: chat.Options | undefined): chat.Options | undefined {
  const opts: chat.Options = {};
  if (o?.model) opts.model = o.model;
  if (o?.effort) opts.effort = o.effort;
  if (o?.mode) opts.mode = o.mode;
  if (o?.models?.length) opts.models = o.models;
  if (
    !validOption(opts.model ?? '') ||
    !validOption(opts.effort ?? '') ||
    (opts.mode !== undefined && !(chat.MODES as readonly string[]).includes(opts.mode))
  )
    return undefined;
  if (opts.models && (!Array.isArray(opts.models) || opts.models.length > chat.MAX_START_MODELS)) return undefined;
  if (opts.models?.some((m) => typeof m !== 'string' || m === '' || !validOption(m))) return undefined;
  return opts;
}

/** The events, the oldest first, as many as fit in max bytes of JSON. */
export function fitBytes(evs: chat.Event[], max: number): chat.Event[] {
  const out: chat.Event[] = [];
  let n = 0;
  for (const ev of evs) {
    n += Buffer.byteLength(JSON.stringify(ev));
    if (n > max) break;
    out.push(ev);
  }
  return out;
}

const START_LOCK_FILE = '.chat-start.lock';
const START_LOCK_RECLAIM_DIR = '.chat-start.lock.reclaim';
const START_LOCK_STALE_MS = 15_000;
const START_LOCK_RECLAIM_STALE_MS = 2_000;
const START_LOCK_EMPTY_GRACE_MS = 2_000;

interface HeldStartLock {
  readonly dev: bigint;
  readonly ino: bigint;
}

function lockHolderAlive(lockPath: string, st: BigIntStats): boolean {
  if (!st.isFile()) return false;
  const ageMs = Date.now() - Number(st.mtimeMs);
  if (ageMs > START_LOCK_STALE_MS) return false;
  let text = '';
  try {
    text = readFileSync(lockPath, 'utf8').trim();
  } catch {
    return false;
  }
  if (!text) return ageMs < START_LOCK_EMPTY_GRACE_MS;
  const pid = Number(text);
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function reclaimStaleStartLock(run: string, lockPath: string, observed: HeldStartLock): void {
  const reclaimDir = posix.join(run, START_LOCK_RECLAIM_DIR);
  try {
    mkdirSync(reclaimDir, 0o700);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return;
    // Reclaim an abandoned reclaim mutex dir left by a crashed starter:
    // rename atomically first so two concurrent reclaimers cannot remove a
    // freshly created reclaimDir owned by another starter.
    try {
      const rst = lstatSync(reclaimDir);
      if (Date.now() - rst.mtimeMs > START_LOCK_RECLAIM_STALE_MS) {
        const gone = `${reclaimDir}.gone.${process.pid}.${randomBytes(4).toString('hex')}`;
        renameSync(reclaimDir, gone);
        rmSync(gone, { recursive: true, force: true });
      }
    } catch {
      // raced or already reclaimed
    }
    return;
  }
  try {
    const cur = lstatSync(lockPath, { bigint: true });
    if (cur.dev === observed.dev && cur.ino === observed.ino && !lockHolderAlive(lockPath, cur)) {
      unlinkSync(lockPath);
    }
  } catch {
    // already gone or raced
  } finally {
    rmSync(reclaimDir, { recursive: true, force: true });
  }
}

/** Publishes `${process.pid}\n` into `lockPath` atomically via a private temp
 * file + hard link (`linkSync`) so concurrent starters never observe an empty
 * newly created lock file, returning `(dev, ino)` ownership identity. */
export function tryAcquireStartLockFile(run: string, lockPath = posix.join(run, START_LOCK_FILE)): HeldStartLock | null {
  const tmp = posix.join(run, `${START_LOCK_FILE}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  let linked = false;
  try {
    const lfd = openSync(tmp, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o600);
    try {
      writeSync(lfd, `${process.pid}\n`);
    } finally {
      closeQuietly(lfd);
    }
    linkSync(tmp, lockPath);
    linked = true;
    const st = lstatSync(lockPath, { bigint: true });
    return { dev: st.dev, ino: st.ino };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return null;
    try {
      const st = lstatSync(lockPath, { bigint: true });
      if (!lockHolderAlive(lockPath, st)) {
        reclaimStaleStartLock(run, lockPath, { dev: st.dev, ino: st.ino });
      }
    } catch {
      // lock disappeared between linkSync and lstatSync
    }
    return null;
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      if (!linked) rmSync(tmp, { force: true });
    }
  }
}

/** Releases `lockPath` only if it still refers to the exact `(dev, ino)` we acquired. */
export function releaseStartLockFile(lockPath: string, held: HeldStartLock): void {
  try {
    const st = lstatSync(lockPath, { bigint: true });
    if (st.dev === held.dev && st.ino === held.ino) {
      unlinkSync(lockPath);
    }
  } catch {
    // already removed
  }
}

/** Makes the host's socket (0600) in the run directory, served by accept.
 * Hosts that start at the same time take turns, by a lock on the
 * directory (and an atomic cross-process lockfile for standalone runtimes
 * without flock): the second one finds the first one's socket answering.
 * The directory must be the user's alone (0700). */
export async function listenHostSocket(run: string, path: string, accept: (c: Socket) => void): Promise<{ server: Server; ino: bigint }> {
  let fd: number;
  try {
    fd = openSync(run, fsc.O_RDONLY | fsc.O_DIRECTORY | fsc.O_NOFOLLOW);
  } catch (e) {
    throw new Error(`chathost: ${run}: ${(e as Error).message}`);
  }
  const lockPath = posix.join(run, START_LOCK_FILE);
  let heldLock: HeldStartLock | null = null;
  try {
    const st = statSync(run);
    if (!st.isDirectory() || (st.mode & 0o077) !== 0) throw new Error(`chathost: ${run} is not a directory of the user alone (0700)`);
    if (st.uid !== process.getuid!()) throw new Error(`chathost: ${run} is another user's`);
    const deadline = Date.now() + 10_000;
    while (!tryLock(fd)) {
      if (Date.now() > deadline) throw new Error(`chathost: lock ${run}: another host holds it`);
      await new Promise((r) => setTimeout(r, 50));
    }
    while (!(heldLock = tryAcquireStartLockFile(run, lockPath))) {
      if (Date.now() > deadline) throw new Error(`chathost: lock ${run}: another host holds it`);
      await new Promise((r) => setTimeout(r, 50));
    }
    let there = false;
    try {
      const l = lstatSync(path);
      there = true;
      if (!l.isSocket()) throw new Error(`chathost: ${path} is not a socket`);
    } catch (e) {
      if (there) throw e;
    }
    if (there) {
      const answer = await dial(path);
      if (answer === 'connected') throw new RunningError();
      if (answer !== 'refused') throw new RunningError(answer);
      // Nobody listens: the socket of a host that was killed. Renamed over
      // by the new one.
    }
    return await listenUnix(path, accept);
  } finally {
    if (heldLock) releaseStartLockFile(lockPath, heldLock);
    closeQuietly(fd);
  }
}

/** Whether something answers on the socket at path: connected, refused
 * (nobody listens, or nothing is there), or why it did not answer. */
function dial(path: string): Promise<string> {
  return new Promise((resolve) => {
    const c = connect(path);
    const t = setTimeout(() => {
      c.destroy();
      resolve('no answer in time');
    }, DIAL_MS);
    c.once('connect', () => {
      clearTimeout(t);
      c.destroy();
      resolve('connected');
    });
    c.once('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(t);
      resolve(e.code === 'ECONNREFUSED' || e.code === 'ENOENT' ? 'refused' : e.message);
    });
  });
}

// Never silently upgrade a request (including an inherited mode) to Full.
// Record an inherited Full explicitly so revocation also catches a pending start.
export function admitMode(spec: ChatSpec, kind: string, opts: chat.Options, settings: chat.ClampedHostSettings): boolean {
  if (!requiresFull(spec)) return opts.mode !== chat.Mode.Full || !!settings.allowFull;
  const mode = opts.mode ?? settings.defaultModes?.[kind] ?? settings.defaultMode;
  if (!settings.allowFull || mode !== chat.Mode.Full) return false;
  opts.mode = chat.Mode.Full;
  return true;
}
