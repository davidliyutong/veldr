// The process groups of the programs a chat host started, on record in the
// instance's run directory (<run>/chat-agents/<random>.json, 0600 in a 0700
// directory), so that what a host that was killed (SIGKILL, a crash) left
// running is ended: by the next host as it starts, and by the node's
// housekeeping (at its start, then daily). A host that ends otherwise ends
// its agents' groups itself (agentproc.ts).
//
// Every program the host starts leads a process group of its own (a session
// of its own: AgentProcesses). Its record names the group (the program's
// pid), when the program started (#machine/sys/proc.ts startToken), the host
// that started it (its pid and start) and the group's other processes as
// the host last found them (members, each with its start; looked at every
// HostTiming.groupsLook while the host runs). A record goes once its group
// is gone. A record whose host is gone is stale: its group is ended
// gracefully (SIGTERM, then SIGKILL a grace period later, nothing else being
// able to end it: the agent's input went with the host) while, and only
// while, it is provably the group recorded:
//
//   - the program still runs, the same process (its start is the recorded
//     one); or
//   - a process on record (the program or a member, the same process) is
//     still in the group.
//
// A group's id is the pid of the process that made it, and the system
// (POSIX; Linux and macOS alike) gives no new process that number while a
// group of that id has a process: a process on record still in the group
// shows that the group was never without one since, so it is the group the
// host started, every process of it. What is looked at again before each
// signal. Nothing else is signalled: a process that has the program's
// number by now is another program, so the recorded group is gone; and a
// group none of whose processes is on record (the program gone, everything
// in the group started after the host last looked) cannot be told from one
// that took the number since. Leave it alone and keep the affected
// session blocked until the group disappears. (A process is taken not to move itself into another
// existing group: shells put only children they start into a job's group.)
//
// Hosts and nodes of other releases read the records: fields are added,
// never changed, and a record of a later format (v) is left to a build
// that knows it.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { posix } from 'node:path';
import { daemonRunning } from '../../../backend/shared/host/daemon.ts';
import { readRegular } from '../../../backend/shared/host/regular.ts';
import { ensurePrivateDir } from '../../../backend/shared/host/hostdirs.ts';
import type { Logger } from '../../../backend/shared/lib/log.ts';
import { sleep } from '../../../backend/shared/lib/wait.ts';
import { folders } from '../../../backend/machine/sys/dirnames.ts';
import { darwin, linux } from '../../../backend/machine/sys/libc.ts';
import { pgidOf, processGroup, startToken } from '../../../backend/machine/sys/proc.ts';

const PS_TOKEN_PREFIX = 'ps:';
const PS_ENV: NodeJS.ProcessEnv = { LC_ALL: 'C', TZ: 'UTC', PATH: '/bin:/usr/bin' };

/** Reads a macOS process start token via `/bin/ps` for records written by
 * standalone Node chat-host.mjs (which lacks sysctl FFI). */
function psStartToken(pid: number): string | null {
  if (!darwin || !(pid > 0)) return null;
  try {
    const out = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      env: PS_ENV,
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out ? `${PS_TOKEN_PREFIX}${out.replace(/\s+/g, ' ')}` : null;
  } catch {
    return null;
  }
}

/** Matches a recorded start token against process pid, supporting both native
 * tokens (`sec.usec` / `bootId:ticks`) and standalone `ps:` tokens on macOS. */
function tokenOf(pid: number, expected: string): string | null {
  if (expected.startsWith(PS_TOKEN_PREFIX)) return psStartToken(pid);
  return startToken(pid);
}

/** The records' directory in the run directory. */
export const GROUPS_DIR = 'chat-agents';
/** The format of a record; a sweep leaves a record of a later one alone. */
const RECORD_VERSION = 1;
/** A record's name, and a record's file while it is written. */
// Include the opaque keys in the filename. Even a torn or unreadable
// record can then quarantine its own chat without blocking other agents.
const RECORD = /^([0-9a-f]{16})(?:\.([0-9a-f]{64})(?:\.([0-9a-f]{64}))?)?\.json$/;
const TEMP = /^[0-9a-f]{16}(?:\.[0-9a-f]{64}){0,2}\.json\.[0-9a-f]{8}\.tmp$/;
/** A record that cannot be read, or a file left while one was written, goes
 * after this long. */
const BAD_RECORD_MS = 24 * 60 * 60_000;
/** The most records one sweep reads. */
const MAX_RECORDS = 4096;
/** The most members a record keeps, and a sweep knows of a group. */
export const MAX_MEMBERS = 64;
const MAX_KNOWN = 256;
/** The most processes a look at the process table reads (Linux). */
const MAX_PROCS = 1 << 16;
/** How many processes' stat files a look reads at a time (Linux). */
const STAT_BATCH = 64;

/** A process on record: its pid and startToken. */
export interface Member {
  pid: number;
  start: string;
}

export interface SessionScope {
  session: string;
  conversation?: string;
}

function recordName(random: string, scope?: SessionScope): string {
  return [random, scope?.session, scope?.conversation, 'json'].filter(Boolean).join('.');
}

/** A record (a file of GROUPS_DIR). */
export interface GroupRecord {
  v: number;
  /** The group: the pid of the program the host started, which leads it. */
  pgid: number;
  /** When that program started (startToken). */
  start: string;
  /** The host that started it: its pid and startToken. */
  host: number;
  hostStart: string;
  supervisor?: Member;
  /** Opaque stable chat key. The journal and conversation stay private. */
  session?: string;
  conversation?: string;
  /** The group's other processes as the host last found them. */
  members: Member[];
}

/** A program a ledger keeps a record of (AgentProcess). */
export interface Leader {
  readonly supervisor?: number;
  readonly pid: number;
  /** Whether the program exited. */
  readonly gone: boolean;
}

/** The times of a sweep. */
export interface SweepTiming {
  /** How long a stale group has after SIGTERM before SIGKILL. */
  termMs: number;
  /** How often it is looked at meanwhile. */
  pollMs: number;
}

export const SWEEP_TIMING: SweepTiming = { termMs: 5000, pollMs: 100 };

/** Whether process group pgid has a process (a zombie too). */
export function groupThere(pgid: number): boolean {
  if (pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    // EPERM: only zombies left (macOS), or another user's.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Whether process pid, started at start, is in group pgid now. Its start
 * is read again after its group: the number may have gone to another
 * process in between. */
function inGroup(pid: number, start: string, pgid: number): boolean {
  return tokenOf(pid, start) === start && pgidOf(pid) === pgid && tokenOf(pid, start) === start;
}

/** Whether one of the processes known (pid → start) is still in group
 * pgid: then the group is the one they were found in. */
function witness(pgid: number, known: ReadonlyMap<number, string>): boolean {
  for (const [pid, start] of known) if (inGroup(pid, start, pgid)) return true;
  return false;
}

export interface GroupMembersOptions {
  /** Previously recorded PIDs (pid → startToken) per pgid; when any recorded
   * PID has exited (or switched startToken), its children may have been
   * reparented, triggering the full /proc PID scan. */
  known?: ReadonlyMap<number, ReadonlyMap<number, string>>;
  /** Override for Linux `/proc` root in unit tests. */
  procRoot?: string;
  /** Override for platform ('linux' | 'darwin') in unit tests. */
  platform?: 'linux' | 'darwin';
  /** Override for `startToken` in unit tests. */
  startTokenOf?: (pid: number) => string | null;
  /** Override for `pgidOf` in unit tests. */
  pgidOfPid?: (pid: number) => number | null;
}

/** Parses `pgrp` from Linux `/proc/<pid>/stat` ("pid (comm) state ppid pgrp …"). */
function parseStatPgid(s: string): number | null {
  const close = s.lastIndexOf(')');
  if (close < 0 || close + 2 >= s.length) return null;
  const pgid = Number(
    s
      .slice(close + 1)
      .trim()
      .split(/\s+/)[2],
  );
  return Number.isInteger(pgid) && pgid > 0 ? pgid : null;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fsp.lstat(p);
    return true;
  } catch {
    return false;
  }
}

/** Traverses `/proc/<known_pid>/task/<tid>/children` starting from each group's
 * leader and known member PIDs, verifying `pgid` from `/proc/<pid>/stat`.
 * Returns `'fallback'` when any previously recorded PID has exited (potential
 * reparenting to init/subreaper) or when `children` is unavailable. */
async function linuxChildrenMembers(
  procRoot: string,
  want: ReadonlySet<number>,
  knownByGroup: ReadonlyMap<number, ReadonlyMap<number, string>> | undefined,
  startOf: (pid: number) => string | null,
  add: (pgid: number, pid: number) => void,
): Promise<'ok' | 'fallback'> {
  const seeds = new Map<number, string | undefined>();
  for (const pgid of want) {
    const kmap = knownByGroup?.get(pgid);
    if (!seeds.has(pgid)) seeds.set(pgid, kmap?.get(pgid));
    if (kmap) {
      for (const [kpid, kstart] of kmap) {
        if (kpid > 1) seeds.set(kpid, kstart);
      }
    }
  }

  const statPgid = new Map<number, number>();
  // Verify every seed PID (leader + recorded members) is still the same running process.
  for (const [spid, expectedStart] of seeds) {
    let s: string;
    try {
      s = await fsp.readFile(posix.join(procRoot, String(spid), 'stat'), 'latin1');
    } catch {
      return 'fallback';
    }
    if (expectedStart !== undefined && startOf(spid) !== expectedStart) {
      return 'fallback';
    }
    // WNOWAIT keeps the group number reserved after leader exit. Linux
    // already reparented its descendants, so task/*/children is incomplete.
    if (s[s.lastIndexOf(')') + 2] === 'Z') return 'fallback';
    const pgid = parseStatPgid(s);
    if (pgid === null) return 'fallback';
    statPgid.set(spid, pgid);
    if (want.has(pgid)) add(pgid, spid);
  }

  const visited = new Set<number>(seeds.keys());
  const queue: number[] = [...seeds.keys()];

  while (queue.length > 0 && visited.size < MAX_PROCS) {
    const batch = queue.splice(0, STAT_BATCH);
    let fallback = false;
    await Promise.all(
      batch.map(async (pid) => {
        if (fallback) return;
        let pgid = statPgid.get(pid);
        if (pgid === undefined) {
          let s: string;
          try {
            s = await fsp.readFile(posix.join(procRoot, String(pid), 'stat'), 'latin1');
          } catch {
            // Transient child vanished mid-traversal: may have reparented grandchildren.
            fallback = true;
            return;
          }
          if (s[s.lastIndexOf(')') + 2] === 'Z') {
            fallback = true;
            return;
          }
          const parsed = parseStatPgid(s);
          if (parsed === null) return;
          pgid = parsed;
          statPgid.set(pid, pgid);
          if (want.has(pgid)) add(pgid, pid);
        }
        if (!want.has(pgid) && !seeds.has(pid)) return;

        const pidDir = posix.join(procRoot, String(pid));
        const taskDir = posix.join(pidDir, 'task');
        let tids: string[];
        try {
          tids = (await fsp.readdir(taskDir)).filter((t) => /^\d+$/.test(t));
        } catch {
          fallback = true;
          return;
        }
        if (tids.length === 0) {
          fallback = true;
          return;
        }
        for (const tid of tids) {
          if (fallback) return;
          const tidDir = posix.join(taskDir, tid);
          let raw: string;
          try {
            raw = await fsp.readFile(posix.join(tidDir, 'children'), 'latin1');
          } catch (e) {
            const code = (e as NodeJS.ErrnoException).code;
            if (code !== 'ENOENT') {
              fallback = true;
              return;
            }
            // If task/<tid> still exists while `children` gave ENOENT, kernel lacks CONFIG_PROC_CHILDREN.
            if (await pathExists(tidDir)) {
              fallback = true;
              return;
            }
            // If the whole process exited mid-scan, fall back in case its children reparented.
            if (!(await pathExists(pidDir))) {
              fallback = true;
              return;
            }
            continue;
          }
          const parts = raw.trim();
          if (!parts) continue;
          for (const tok of parts.split(/\s+/)) {
            const child = Number(tok);
            if (Number.isInteger(child) && child > 1 && !visited.has(child) && visited.size < MAX_PROCS) {
              visited.add(child);
              queue.push(child);
            }
          }
        }
      }),
    );
    if (fallback) return 'fallback';
  }
  return 'ok';
}

/** The processes of the process groups pgids, by group, each with its
 * startToken (Linux: `/proc/<known_pid>/task/<tid>/children` BFS first, falling
 * back to every process's `/proc/<pid>/stat`, at most MAX_PROCS processes,
 * only when a recorded member PID has exited or `children` is unavailable;
 * macOS: sysctl kern.proc.pgrp per group). A group without processes has no
 * entry; null when the process table cannot be read. */
export async function groupMembers(pgids: readonly number[], opts: GroupMembersOptions = {}): Promise<Map<number, Member[]> | null> {
  const out = new Map<number, Member[]>();
  const want = new Set(pgids.filter((g) => g > 1));
  if (want.size === 0) return out;
  const plat = opts.platform ?? (darwin ? 'darwin' : linux ? 'linux' : undefined);
  const procRoot = opts.procRoot ?? '/proc';
  const startOf = opts.startTokenOf ?? startToken;
  const pgidFn = opts.pgidOfPid ?? pgidOf;
  const seen = new Map<number, Set<number>>();
  const add = (pgid: number, pid: number) => {
    let set = seen.get(pgid);
    if (set?.has(pid)) return;
    const start = startOf(pid);
    // Its group read again with its start: the number may have gone to
    // another process since the table was read.
    if (start === null || pgidFn(pid) !== pgid) return;
    if (!set) seen.set(pgid, (set = new Set()));
    set.add(pid);
    const list = out.get(pgid) ?? [];
    if (list.length < MAX_KNOWN) list.push({ pid, start });
    out.set(pgid, list);
  };
  if (plat === 'darwin') {
    for (const pgid of want) {
      const procs = processGroup(pgid, MAX_KNOWN);
      if (procs === null) return null;
      for (const p of procs) if (p.pgid === pgid) add(pgid, p.pid);
    }
    return out;
  }
  if (plat !== 'linux') return null;

  // On the real /proc, skip groups that the kernel already reports empty (`kill(-pgid, 0)` -> ESRCH).
  const liveWant = procRoot === '/proc' ? new Set([...want].filter(groupThere)) : want;
  if (liveWant.size === 0) return out;

  const fast = await linuxChildrenMembers(procRoot, liveWant, opts.known, startOf, add);
  if (fast === 'ok') return out;

  // Fallback: full /proc PID scan when a recorded member exited or `children` is unavailable.
  out.clear();
  seen.clear();
  let names: string[];
  try {
    names = (await folders.list(procRoot, MAX_PROCS)).map((e) => e.name).filter((n) => /^\d+$/.test(n));
  } catch {
    return null;
  }
  for (let i = 0; i < names.length; i += STAT_BATCH) {
    await Promise.all(
      names.slice(i, i + STAT_BATCH).map(async (n) => {
        let s: string;
        try {
          s = await fsp.readFile(posix.join(procRoot, n, 'stat'), 'latin1');
        } catch {
          return; // gone
        }
        const pgid = parseStatPgid(s);
        if (pgid !== null && liveWant.has(pgid)) add(pgid, Number(n));
      }),
    );
  }
  return out;
}

/** A record read from text; 'later' for one of a later format, null for
 * one that is no record. */
export function parseRecord(text: string): GroupRecord | 'later' | null {
  let v: Partial<GroupRecord>;
  try {
    v = JSON.parse(text) as Partial<GroupRecord>;
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object' || typeof v.v !== 'number') return null;
  if (v.v > RECORD_VERSION) return 'later';
  const pid = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n > 1;
  const token = (s: unknown): s is string => typeof s === 'string' && s !== '' && s.length <= 128;
  if (v.v !== RECORD_VERSION || !pid(v.pgid) || !token(v.start) || !pid(v.host) || !token(v.hostStart) || !Array.isArray(v.members))
    return null;
  const members: Member[] = [];
  for (const m of v.members.slice(0, MAX_MEMBERS) as unknown[]) {
    const x = m as Partial<Member> | null;
    if (x && pid(x.pid) && token(x.start)) members.push({ pid: x.pid, start: x.start });
  }
  for (const key of [v.session, v.conversation])
    if (key !== undefined && (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key))) return null;
  const supervisor = v.supervisor;
  if (supervisor !== undefined && (!supervisor || !pid(supervisor.pid) || !token(supervisor.start))) return null;
  return {
    ...(v.session && { session: v.session }),
    ...(v.conversation && { conversation: v.conversation }),
    ...(supervisor && { supervisor }),
    v: v.v,
    pgid: v.pgid,
    start: v.start,
    host: v.host,
    hostStart: v.hostStart,
    members,
  };
}

interface Entry {
  scope?: SessionScope;
  leader: Leader;
  file: string;
  rec: GroupRecord;
  /** What the file holds, or is being written with. */
  json: string;
  /** The writes and the removal of its file, in order. */
  io: Promise<void>;
  removed: boolean;
}

export interface LedgerOptions {
  /** The records' directory (<run>/GROUPS_DIR); made 0700 when missing. */
  dir: string;
  logger: Logger;
  /** How often the groups' processes are looked at. */
  lookMs: number;
}

/** The records of a host's programs (AgentProcesses keeps it told): one is
 * written as a program starts, its members as the host looks at its group,
 * and it is removed once the group is gone. A supervised program waits
 * at its exec gate until the first record is durable. */
export class GroupLedger {
  private readonly o: LedgerOptions;
  /** This process: the host the records name. */
  private readonly self: Member | null;
  private readonly entries = new Map<Leader, Entry>();
  /** Files' writes and removals that have not settled. */
  private readonly io = new Set<Promise<void>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private looking: Promise<void> | null = null;
  private dirMade: Promise<boolean> | null = null;
  private closed = false;
  private failed = false;
  private recovery?: Promise<void>;
  private readonly unresolved = new Map<number, Set<string>>();
  private readonly damaged = new Set<string>();
  private incomplete = false;
  private timing = SWEEP_TIMING;

  private readonly block = (rec: GroupRecord) => {
    if (!rec.session) return;
    const keys = this.unresolved.get(rec.pgid) ?? new Set<string>();
    keys.add(rec.session);
    if (rec.conversation) keys.add(rec.conversation);
    this.unresolved.set(rec.pgid, keys);
  };

  recover(termMs = SWEEP_TIMING.termMs): Promise<void> {
    if (!this.recovery) {
      this.timing = { ...SWEEP_TIMING, termMs };
      this.recovery = sweepGroups({
        dir: this.o.dir,
        logger: this.o.logger,
        timing: this.timing,
        uncertain: this.block,
        unreadable: (session, conversation) => {
          if (!session) this.incomplete = true;
          else this.damaged.add(session);
          if (conversation) this.damaged.add(conversation);
        },
      });
    }
    return this.recovery;
  }

  check(scope?: SessionScope) {
    if (this.closed) throw Error('agent registry closed');
    if (!scope) return;
    const matches = (keys: Set<string>) => keys.has(scope.session) || (!!scope.conversation && keys.has(scope.conversation));
    if (this.incomplete || matches(this.damaged)) throw Error('cannot restart this session: incomplete agent ownership records');
    for (const [pgid, keys] of this.unresolved) {
      if (!groupThere(pgid)) this.unresolved.delete(pgid);
      else if (matches(keys)) throw Error(`cannot restart this session: process group ${pgid} has not been confirmed stopped`);
    }
  }

  /** A provider may assign its own id only in the initialization response.
   * Bind it durably before the journal or a client can observe that id.
   * The name carries the binding across a crash during the next rewrite. */
  async bind(scope: SessionScope, conversation: string): Promise<void> {
    this.check({ ...scope, conversation });
    if (scope.conversation === conversation) return;
    scope.conversation = conversation;
    const writes: Promise<void>[] = [];
    for (const e of this.entries.values()) {
      if (e.scope !== scope || e.leader.gone) continue;
      e.rec.conversation = conversation;
      writes.push(
        this.chain(e, async () => {
          if (e.removed) return;
          const next = posix.join(this.o.dir, recordName(posix.basename(e.file).slice(0, 16), scope));
          await fsp.rename(e.file, next);
          e.file = next;
          await this.syncDirectory();
        }),
      );
    }
    await Promise.all(writes);
  }

  private async syncDirectory() {
    const directory = await fsp.open(this.o.dir, 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }

  ownsHolder(p: Leader): boolean {
    const member = this.entries.get(p)?.rec.supervisor;
    return !!member && tokenOf(member.pid, member.start) === member.start;
  }

  /** Called only from the child exit notification, never on control EOF. */
  async lost(p: Leader): Promise<void> {
    const e = this.entries.get(p);
    if (!e) return;
    this.block(e.rec);
    await e.io;
    if (!e.removed && groupThere(e.rec.pgid)) {
      try {
        await endStale([{ file: e.file, rec: e.rec, known: known(e.rec) }], this.timing, this.o.logger, this.block);
      } catch (error) {
        // Keep the record and quarantine until we can prove the group is gone.
        this.o.logger(`process group ${e.rec.pgid}: recovery failed: ${(error as Error).message}`);
      }
    }
    if (!groupThere(e.rec.pgid)) {
      this.unresolved.delete(e.rec.pgid);
      this.remove(p);
    }
  }

  constructor(o: LedgerOptions) {
    this.o = o;
    const start = startToken(process.pid);
    this.self = start === null ? null : { pid: process.pid, start };
  }

  /** Puts program p, which leads a group of its own, on record. */
  add(p: Leader, scope?: SessionScope): Promise<void> | undefined {
    if (this.closed || !this.self || this.entries.has(p) || p.pid <= 1) return;
    const start = startToken(p.pid);
    // Gone already, or no start to tell it by: nothing could be proven.
    if (start === null) return;
    const owner = p.supervisor ?? this.self.pid;
    const ownerStart = p.supervisor ? startToken(owner) : this.self.start;
    if (!ownerStart) return;
    const e: Entry = {
      leader: p,
      scope,
      file: posix.join(this.o.dir, recordName(randomBytes(8).toString('hex'), scope)),
      rec: {
        v: RECORD_VERSION,
        pgid: p.pid,
        start,
        host: this.self.pid,
        hostStart: this.self.start,
        ...scope,
        ...(p.supervisor && { supervisor: { pid: owner, start: ownerStart } }),
        members: [],
      },
      json: '',
      io: Promise.resolve(),
      removed: false,
    };
    this.entries.set(p, e);
    const registration = this.write(e, !!p.supervisor);
    if (!this.timer) {
      this.timer = setInterval(() => void this.look(), this.o.lookMs);
      this.timer.unref?.();
    }
    if (p.supervisor) return registration;
  }

  /** Removes p's record: its group is gone (or ended). */
  remove(p: Leader): void {
    const e = this.entries.get(p);
    if (!e) return;
    this.entries.delete(p);
    e.removed = true;
    this.chain(e, () => fsp.rm(e.file, { force: true }));
    if (this.entries.size === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** The records' files (tests). */
  get size(): number {
    return this.entries.size;
  }

  /** The host ends, its agents ended: stops looking, waits up to waitMs for
   * the groups to be gone, removes the records of those that are and
   * leaves the others to a later sweep. */
  async close(waitMs = 1000): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.looking;
    const deadline = Date.now() + waitMs;
    const there = () => [...this.entries.values()].filter((e) => groupThere(e.rec.pgid));
    while (there().length > 0 && Date.now() < deadline) await sleep(20);
    for (const e of [...this.entries.values()]) if (!groupThere(e.rec.pgid)) this.remove(e.leader);
    while (this.io.size > 0) await Promise.all([...this.io]);
  }

  /** Looks at the recorded groups once: the records of groups gone go, the
   * others get the processes found in them, while a process on record is
   * still in the group after the look. */
  look(): Promise<void> {
    this.looking ??= (async () => {
      for (const e of [...this.entries.values()]) if (e.leader.gone && !groupThere(e.rec.pgid)) this.remove(e.leader);
      const live = [...this.entries.values()];
      if (live.length === 0) return;
      const knownByGroup = new Map<number, ReadonlyMap<number, string>>(live.map((e) => [e.rec.pgid, known(e.rec)]));
      const found = await groupMembers(
        live.map((e) => e.rec.pgid),
        { known: knownByGroup },
      );
      if (!found) return;
      for (const e of live) {
        if (e.removed || this.closed || !witness(e.rec.pgid, known(e.rec))) continue;
        e.rec.members = (found.get(e.rec.pgid) ?? []).filter((m) => m.pid !== e.rec.pgid).slice(0, MAX_MEMBERS);
        this.write(e);
      }
    })()
      .catch((err: Error) => this.o.logger(`${GROUPS_DIR}: ${err.message}`))
      .finally(() => (this.looking = null));
    return this.looking;
  }

  private chain(e: Entry, step: () => Promise<void>): Promise<void> {
    // A failed registration closes the exec gate but must not prevent an
    // already queued removal from running.
    const action = e.io.then(step);
    const p = action.catch(() => {});
    e.io = p;
    this.io.add(p);
    void p.finally(() => this.io.delete(p));
    return action;
  }

  private write(e: Entry, registration = false): Promise<void> | undefined {
    const json = JSON.stringify(e.rec);
    if (json === e.json) return;
    e.json = json;
    return this.chain(e, async () => {
      if (e.removed || !(await this.mkdir())) {
        if (registration) throw Error('agent registration unavailable');
        return;
      }
      const tmp = `${e.file}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        await fsp.writeFile(tmp, json, { mode: 0o600, flag: 'wx', flush: registration });
        await fsp.rename(tmp, e.file);
        if (registration) await this.syncDirectory();
      } catch (err) {
        await fsp.rm(tmp, { force: true }).catch(() => {});
        this.fail(err as Error);
        if (registration) throw err;
      }
    });
  }

  private mkdir(): Promise<boolean> {
    this.dirMade ??= ensurePrivateDir(this.o.dir, GROUPS_DIR).then(
      () => true,
      (err: Error) => {
        this.dirMade = null;
        this.fail(err);
        return false;
      },
    );
    return this.dirMade;
  }

  /** Log a failing filesystem only once. */
  private fail(err: Error): void {
    if (this.failed) return;
    this.failed = true;
    this.o.logger(`${GROUPS_DIR}: the agents' groups are not on record: ${err.message}`);
  }
}

/** The processes of a record, pid → start: the program and its members. */
function known(r: GroupRecord): Map<number, string> {
  const m = new Map<number, string>([[r.pgid, r.start]]);
  for (const x of r.members) if (x.pid !== r.pgid) m.set(x.pid, x.start);
  return m;
}

interface Stale {
  file: string;
  rec: GroupRecord;
  /** The processes known to be of the group, pid → start. */
  known: Map<number, string>;
}

/** Whether s's group is still provably its own (a known process in it);
 * if so, the processes found in it are known to be of it too. */
function learn(s: Stale, found: Map<number, Member[]> | null): boolean {
  if (!witness(s.rec.pgid, s.known)) return false;
  for (const m of found?.get(s.rec.pgid) ?? []) if (s.known.size < MAX_KNOWN) s.known.set(m.pid, m.start);
  return true;
}

/** Sends sig to s's group, at once after the group was proven its own;
 * false when it is not, or is gone. */
function signalProven(s: Stale, sig: NodeJS.Signals): boolean {
  if (!witness(s.rec.pgid, s.known)) return false;
  try {
    process.kill(-s.rec.pgid, sig);
    return true;
  } catch {
    return false;
  }
}

/** Ends the groups of the stale records in dir (their hosts are gone) that
 * are provably theirs, and removes those records; a host's records while
 * it runs are its own and stay. */
export async function sweepGroups(o: {
  dir: string;
  logger: Logger;
  timing?: Partial<SweepTiming>;
  now?: number;
  standaloneDarwin?: boolean;
  uncertain?: (rec: GroupRecord) => void;
  unreadable?: (session?: string, conversation?: string) => void;
}): Promise<void> {
  const t = { ...SWEEP_TIMING, ...o.timing };
  const now = o.now ?? Date.now();
  let names: string[];
  try {
    if (!(await fsp.lstat(o.dir)).isDirectory()) throw Error('unsafe records directory');
    names = (await fsp.readdir(o.dir)).filter((name) => RECORD.test(name) || TEMP.test(name));
    if (names.length > MAX_RECORDS) {
      o.logger(`${GROUPS_DIR}: too many ownership records to verify`);
      o.unreadable?.();
      names.length = MAX_RECORDS;
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      o.unreadable?.();
      o.logger(`${GROUPS_DIR}: cannot verify ownership records`);
    }
    return;
  }
  const uid = process.getuid?.() ?? -1;
  // Standalone macOS chat-host.mjs only has `ps:` start tokens and cannot
  // verify native sysctl (`sec.usec`) host tokens; leave native records
  // untouched for the native node's sweepGroups().
  const standaloneDarwin = o.standaloneDarwin ?? (darwin && (startToken(process.pid)?.startsWith(PS_TOKEN_PREFIX) ?? false));
  const stale: Stale[] = [];
  const deadline = Date.now() + 5000;
  for (const name of names) {
    const file = posix.join(o.dir, name);
    const keys = RECORD.exec(name);
    try {
      const st = await fsp.lstat(file);
      if (!st.isFile() || (uid >= 0 && st.uid !== uid)) throw Error('unsafe ownership record');
      if (!keys) {
        if (now - st.mtimeMs > BAD_RECORD_MS) await fsp.rm(file, { force: true });
        continue;
      }
      const bytes = await readRegular(file, 64 << 10, { noFollow: true, uid });
      if (!bytes) continue;
      const rec = parseRecord(bytes.toString('utf8'));
      if (!rec || rec === 'later') {
        if (!rec && !keys[2] && now - st.mtimeMs > BAD_RECORD_MS) await fsp.rm(file, { force: true });
        throw Error('unreadable ownership record');
      }
      if (keys[2]) rec.session = keys[2];
      if (keys[3]) rec.conversation = keys[3];
      if (standaloneDarwin && !rec.hostStart.startsWith(PS_TOKEN_PREFIX)) {
        if (groupThere(rec.pgid)) o.uncertain?.(rec);
        continue;
      }
      // The live parent is the sole recovery owner after holder loss.
      if (!confirmedGone({ pid: rec.host, start: rec.hostStart })) {
        if (rec.supervisor && groupThere(rec.pgid)) o.uncertain?.(rec);
        continue;
      }
      if (rec.supervisor) {
        const holder = rec.supervisor;
        const owns = () => !confirmedGone(holder);
        // A killed host's private control pipe is already closed. Give the
        // original supervisor its shutdown window before orphan recovery.
        while (owns() && Date.now() < deadline) await sleep(t.pollMs);
        if (owns()) {
          o.uncertain?.(rec);
          continue;
        }
      }
      stale.push({ file, rec, known: known(rec) });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      if (keys) o.unreadable?.(keys[2], keys[3]);
      o.logger(`${GROUPS_DIR} ${name}: ${(e as Error).message}`);
    }
  }
  if (stale.length > 0) await endStale(stale, t, o.logger, o.uncertain);
}

function confirmedGone(member: Member): boolean {
  try {
    if (!daemonRunning(member.pid)) return true;
    const current = tokenOf(member.pid, member.start);
    return current !== null && current !== member.start;
  } catch {
    return false;
  }
}

export const sessionKey = (session: string) => createHash('sha256').update(session).digest('hex');

async function endStale(stale: Stale[], t: SweepTiming, logger: Logger, uncertain?: (rec: GroupRecord) => void): Promise<void> {
  const ownGroup = pgidOf(process.pid);
  const drop = async (s: Stale) => {
    if (s.rec.supervisor && groupThere(s.rec.pgid)) {
      uncertain?.(s.rec);
      return;
    }
    await fsp.rm(s.file, { force: true }).catch(() => {});
  };
  const leftAlone = (s: Stale) =>
    logger(
      `process group ${s.rec.pgid}, after supervisor exit (chat host ${s.rec.host}), left alone: none of its processes is provably one the host started`,
    );
  const ending: Stale[] = [];
  const found = await groupMembers(
    stale.map((s) => s.rec.pgid),
    { known: new Map(stale.map((s) => [s.rec.pgid, s.known])) },
  );
  for (const s of stale) {
    const g = s.rec.pgid;
    if (g === process.pid || g === ownGroup) {
      await drop(s);
      continue;
    }
    if (learn(s, found) && signalProven(s, 'SIGTERM')) {
      logger(`ending process group ${g}, after supervisor exit (chat host ${s.rec.host})`);
      ending.push(s);
      continue;
    }
    if (groupThere(g)) leftAlone(s);
    await drop(s);
  }
  const deadline = Date.now() + t.termMs;
  while (ending.length > 0 && Date.now() < deadline) {
    await sleep(t.pollMs);
    for (const s of [...ending]) {
      if (groupThere(s.rec.pgid)) continue;
      ending.splice(ending.indexOf(s), 1);
      await drop(s);
    }
    if (ending.length === 0) break;
    const f = await groupMembers(
      ending.map((s) => s.rec.pgid),
      { known: new Map(ending.map((s) => [s.rec.pgid, s.known])) },
    );
    for (const s of ending) learn(s, f);
  }
  for (const s of ending) {
    if (groupThere(s.rec.pgid) && !signalProven(s, 'SIGKILL') && groupThere(s.rec.pgid)) leftAlone(s);
  }
  const reap = Date.now() + 1000;
  while (ending.some((s) => s.rec.supervisor && groupThere(s.rec.pgid)) && Date.now() < reap) await sleep(t.pollMs);
  for (const s of ending) await drop(s);
}
