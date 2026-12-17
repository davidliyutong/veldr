// Codex's sessions (sessions.ts): its command line, the rollouts
// (<codex home>/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl, and
// archived_sessions) whose first line, session_meta, names the thread, its
// directory and its start, and the rollouts of its subagents' threads (a
// review, a spawned agent), which name their session as their parent.
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { validSessionId } from '#shared/agents/kinds.ts';
import { parseRFC3339 } from '#shared/lib/times.ts';
import { CandidateReason, SessionFrom } from '#shared/proto/agentproto/index.ts';
import { resolvedRoot } from './claude.ts';
import type { FileId } from '#shared/host/regular.ts';
import { readMetadata } from './files.ts';
import { fileStatProof } from './version.ts';
import {
  LIMITS,
  Search,
  TIMING,
  mtimeOf,
  sameDir,
  type Candidate,
  type Found,
  type FileSession,
  type Location,
  type Proc,
  type ResolutionResult,
} from './common.ts';
import { hasArgvFlag, heldSession, newestHeld, sessionDirs, sessionLock, sessionHomes, stampHeldFiles } from './evidence.ts';
import type { Resolver } from './sessions.ts';

/** The command line, then the threads a candidate process holds open
 * (codexHeld: Linux's /proc, macOS's libproc), then the root rollouts of
 * the program's directory made since it started (seen, newest first): the
 * only one (source start), else ambiguous, as it is while another
 * terminal runs Codex in the same directory. */
export async function resolveCodexStatus(r: Resolver, kind: string, p: Proc, signal: AbortSignal): Promise<ResolutionResult> {
  const none: ResolutionResult = { status: 'none', found: null };
  const argv = codexArgv(p.argv);
  if (argv) return { status: 'resolved', found: { id: argv, source: SessionFrom.Argv } };
  if (p.pid <= 0) return none;
  const homes = await sessionHomes(r, p, 'CODEX_HOME', r.codexHomes());
  if (r.procs.readsFiles) {
    const held = await codexHeld(r, homes, p.pid, signal);
    if (held) return { status: 'resolved', found: held };
    if (signal.aborted) return none;
  }
  if (p.cwd === '') return none;
  const start = await r.startOf(p.pid);
  if (start === null) return none;
  let cs = await codexRollouts(r, homes, p.cwd, start, signal);
  if (cs.length === 0 && codexResumedArgv(p.argv)) cs = await codexRollouts(r, homes, p.cwd, start, signal, true);
  cs.sort((a, b) => b.mod - a.mod);
  const seen = cs.map((c) => c.id);
  if (r.peers(kind, p.cwd) > 0) return { status: 'ambiguous', found: null, reason: 'peers', candidates: cs.length, seen };
  if (cs.length === 0) return { status: 'none', found: null, seen };
  if (cs.length === 1) return { status: 'resolved', found: { id: cs[0].id, source: SessionFrom.Start }, seen };
  return { status: 'ambiguous', found: null, reason: 'multiple_sessions', candidates: cs.length, seen };
}

/** The files of the threads a process holds open: its rollouts and writer
 * locks inside homes. */
async function heldFiles(r: Resolver, homes: string[], pid: number): Promise<string[]> {
  const sessions = await sessionDirs(r, homes, 'sessions');
  const locks = await sessionDirs(r, homes, 'thread-writer-locks');
  return ((await r.procs.fds(pid)) ?? []).filter((t) => !!openRollout(t, sessions) || !!sessionLock(t, locks));
}

/** The thread of the program pid or of a descendant (the first that holds
 * any): the threads a process holds open are its rollouts (Codex keeps a
 * thread's open once its first turn wrote it) and its writer locks
 * (thread-writer-locks/<id>.lock, held from the thread's start, before the
 * rollout exists); a subagent's rollout stands for its parent session.
 * One root thread is the session (fd). The TUI keeps a thread it left by
 * /new or /resume loaded, so with several the one locked or written last
 * is the session (recent: a loaded thread resumed again shows only at its
 * next write). null when no candidate holds any: Codex's app-server
 * daemon holds them for the TUIs connected to it, outside the terminal. */
async function codexHeld(r: Resolver, homes: string[], pid: number, signal: AbortSignal): Promise<FileSession | null> {
  const sessions = await sessionDirs(r, homes, 'sessions');
  const locks = await sessionDirs(r, homes, 'thread-writer-locks');
  let parent = '';
  let parentPID = 0;
  for (const c of await r.candidates(pid)) {
    if (signal.aborted) return null;
    const threads = new Map<string, number>();
    const subs = new Set<string>();
    for (const t of (await r.procs.fds(c)) ?? []) {
      let id = openRollout(t, sessions);
      if (id) {
        const m = await r.rolloutMeta(t);
        if (m && m.parent !== '') {
          subs.add(id);
          if (parent === '' && validSessionId(m.parent)) {
            parent = m.parent;
            parentPID = c;
          }
          continue;
        }
      } else id = sessionLock(t, locks);
      if (!id) continue;
      const st = await r.files.lstat(t);
      threads.set(id, Math.max(threads.get(id) ?? 0, st ? mtimeOf(st) : 0));
    }
    for (const s of subs) threads.delete(s);
    const held = newestHeld(threads, c);
    if (held) return held;
  }
  return parent !== '' ? heldSession(parent, parentPID) : null;
}

/** Whether Codex's command line resumes an existing session (e.g.
 * `codex resume --last` or interactive `codex resume`) without naming a
 * session UUID directly. */
export function codexResumedArgv(argv: readonly string[]): boolean {
  return hasArgvFlag(argv, ['resume']);
}

/** The session Codex's command line resumes (resume <id>, also after
 * exec); only a session id counts, and the arguments after "--" are not
 * looked at. "" for none. */
export function codexArgv(argv: readonly string[]): string {
  for (let i = 0; i + 1 < argv.length; i++) {
    if (argv[i] === '--') break;
    if (argv[i] === 'resume' && validSessionId(argv[i + 1])) return argv[i + 1];
  }
  return '';
}

/** The session of a rollout's file name, rollout-<time>-<id>.jsonl; ""
 * for any other name. */
export function rolloutId(name: string): string {
  if (!name.endsWith('.jsonl')) return '';
  const stem = name.slice(0, -'.jsonl'.length);
  if (!stem.startsWith('rollout-') || stem.length < 'rollout-'.length + 37) return '';
  const id = stem.slice(-36);
  return stem[stem.length - 37] === '-' && validSessionId(id) ? id : '';
}

/** The session of a file a Codex process holds open when it is a rollout
 * inside one of the sessions directories. */
function openRollout(target: string, sessions: string[]): string {
  const id = rolloutId(posix.basename(target));
  return id && sessions.some((s) => target.startsWith(s + '/')) ? id : '';
}

/** The dated directories (YYYY/MM/DD, local time) that may hold a rollout
 * made between start and now (ms): from the day before start's to the day
 * after now's, as the agent's and Codex's time zones may differ; at most 9
 * days back from now and the 3 days around start. */
export function codexDays(start: number, now: number): string[] {
  const day = (t: number) => {
    const d = new Date(t);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12);
  };
  const shift = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 12);
  const name = (d: Date) => `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
  const s = day(start);
  const n = day(now);
  const out: string[] = [];
  const add = (d: Date) => {
    const k = name(d);
    if (!out.includes(k)) out.push(k);
  };
  const first = shift(s, -1).getTime();
  for (let d = shift(n, 1); d.getTime() >= first && out.length < 9; d = shift(d, -1)) add(d);
  for (let i = -1; i <= 1; i++) add(shift(s, i));
  return out;
}

/** When a UUID of version 7 was made (its first 48 bits, ms since the
 * epoch); null for another id. */
export function uuidTime(id: string): number | null {
  if (id.length !== 36 || id[14] !== '7') return null;
  const hex = id.slice(0, 8) + id.slice(9, 13);
  return /^[0-9a-fA-F]{12}$/.test(hex) ? parseInt(hex, 16) : null;
}

/** The rollouts of homes' dated directories since start whose first line
 * is a session_meta of cwd made at start - startSlackMs or later, the
 * newest names first, reading at most LIMITS.metaReads first lines. */
async function codexRollouts(
  r: Resolver,
  homes: string[],
  cwd: string,
  start: number,
  signal: AbortSignal,
  resumed = false,
): Promise<Array<{ id: string; mod: number }>> {
  const since = start - TIMING.startSlackMs;
  const out: Array<{ id: string; mod: number }> = [];
  let reads = 0;
  for (const h of homes)
    for (const d of codexDays(start, r.now())) {
      const dir = posix.join(h, 'sessions', d);
      const ents = (await r.files.readDir(dir, LIMITS.entries)).sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
      for (const e of ents) {
        const id = rolloutId(e.name);
        if (!id || !e.isFile() || out.some((c) => c.id === id)) continue;
        const st = await r.files.lstat(posix.join(dir, e.name));
        if (!st || mtimeOf(st) < since) continue;
        if (reads >= LIMITS.metaReads || signal.aborted) return out;
        reads++;
        const m = await r.rolloutMeta(posix.join(dir, e.name));
        if (!m || m.id !== id || m.parent !== '' || !(await sameDir(r.files, m.cwd, cwd)) || (!resumed && m.started < since)) continue;
        out.push({ id, mod: mtimeOf(st) });
      }
    }
  return out;
}

/** What a rollout's first line (session_meta) says: its thread's id,
 * directory and start (ms), and for a subagent's thread (a review, a
 * spawned agent) the session it works for: parent_thread_id, else a
 * session_id other than its own id; "" for a session's own thread. */
export interface RolloutMeta {
  id: string;
  cwd: string;
  parent: string;
  started: number;
}

/** Cached Codex rollout header verified against file identity and header digest. */
export interface CachedRolloutMeta {
  meta: RolloutMeta;
  identity: string;
  stamp: string;
  headLen: number;
  headSha256: string;
}

/** A rollout's session_meta, cached by path and validated against inode identity,
 * stat stamp, and the first line's SHA-256 so replacements, truncations, and
 * in-place header edits invalidate stale metadata cleanly. */
export async function rolloutMeta(r: Resolver, file: string): Promise<RolloutMeta | null> {
  const st = await r.files.lstat(file);
  if (!st?.isFile()) {
    r.metas.delete(file);
    return null;
  }
  const proof = fileStatProof(st);
  const known = r.metas.get(file);
  if (known && known.stamp === proof.stamp) return known.meta;

  let fh;
  try {
    fh = await r.files.openNoFollow(file);
  } catch {
    r.metas.delete(file);
    return null;
  }
  try {
    const fst = await fh.stat({ bigint: true });
    if (!fst.isFile()) {
      r.metas.delete(file);
      return null;
    }
    const openProof = fileStatProof(fst);
    if (known && known.identity === openProof.identity && openProof.size >= known.headLen && known.headLen > 0) {
      const headBuf = Buffer.allocUnsafe(known.headLen);
      let got = 0;
      while (got < known.headLen) {
        const { bytesRead } = await fh.read(headBuf, got, known.headLen - got, got);
        if (!bytesRead) break;
        got += bytesRead;
      }
      if (got === known.headLen && createHash('sha256').update(headBuf).digest('hex') === known.headSha256) {
        known.stamp = openProof.stamp;
        return known.meta;
      }
    }
    let headLen = 0;
    let headSha256 = '';
    const m = await readMetadata(fh, LIMITS.metaLine, (head) => {
      const decoded = decodeSessionMeta(head);
      if (decoded) {
        headLen = head.length;
        headSha256 = createHash('sha256').update(head).digest('hex');
      }
      return decoded;
    });
    if (!m) {
      r.metas.delete(file);
      return null;
    }
    if (!r.metas.has(file) && r.metas.size >= LIMITS.remembered) r.metas.delete(r.metas.keys().next().value!);
    r.metas.set(file, { meta: m, identity: openProof.identity, stamp: openProof.stamp, headLen, headSha256 });
    return m;
  } catch {
    r.metas.delete(file);
    return null;
  } finally {
    await fh.close().catch(() => {});
  }
}

/** A rollout's first line, a session_meta, read member by member until it
 * has the type, the thread's id, its directory and when it was made
 * (payload.timestamp, else the line's): the line goes on with the model's
 * instructions, tens of KiB or more, which are never needed. Any other
 * first line, or one cut off before those members, is not a session_meta. */
export function decodeSessionMeta(head: Buffer | string): RolloutMeta | null {
  const s = typeof head === 'string' ? head : head.toString('utf8');
  const sc = new Scanner(s);
  if (!sc.open('{')) return null;
  let typ = '';
  let lineTS = '';
  let ts = '';
  let session = '';
  let parent = '';
  const m: RolloutMeta = { id: '', cwd: '', parent: '', started: 0 };
  const done = () => typ === 'session_meta' && m.id !== '' && m.cwd !== '' && ts !== '';
  const finish = (): RolloutMeta | null => {
    const t = parseRFC3339(ts);
    if (!t) return null;
    m.started = t.getTime();
    if (parent !== '' && parent !== m.id) m.parent = parent;
    else if (session !== '' && session !== m.id) m.parent = session;
    return m;
  };
  for (let first = true; ; first = false) {
    const k = sc.key(first, '}');
    if (k === null) return null; // the object ended, or no member
    switch (k) {
      case 'type': {
        const v = sc.string();
        if (v === null || v !== 'session_meta') return null;
        typ = v;
        break;
      }
      case 'timestamp': {
        const v = sc.string();
        if (v === null) return null;
        lineTS = v;
        break;
      }
      case 'payload': {
        if (!sc.open('{')) return null;
        for (let pf = true; ; pf = false) {
          const pk = sc.key(pf, '}');
          if (pk === null) {
            if (!sc.closed) return null;
            break;
          }
          const v = ['id', 'session_id', 'parent_thread_id', 'cwd', 'timestamp'].includes(pk) ? sc.string() : sc.skip() ? '' : null;
          if (v === null) return null;
          if (pk === 'id') m.id = v;
          else if (pk === 'session_id') session = v;
          else if (pk === 'parent_thread_id') parent = v;
          else if (pk === 'cwd') m.cwd = v;
          else if (pk === 'timestamp') ts = v;
          if (done()) return finish();
        }
        if (ts === '') ts = lineTS;
        break;
      }
      default:
        if (!sc.skip()) return null;
    }
    if (done()) return finish();
  }
}

/** Reads JSON a member at a time, token by token: what is cut off
 * fails. */
class Scanner {
  private i = 0;
  /** The last key() ended at the object's close. */
  closed = false;
  private readonly s: string;
  constructor(s: string) {
    this.s = s;
  }

  private space(): void {
    while (this.i < this.s.length && ' \t\n\r'.includes(this.s[this.i])) this.i++;
  }

  /** Takes c (an object's or array's start). */
  open(c: string): boolean {
    this.space();
    if (this.s[this.i] !== c) return false;
    this.i++;
    return true;
  }

  /** The next member's key and its colon; null at the object's close
   * (closed) or on anything else. */
  key(first: boolean, close: string): string | null {
    this.closed = false;
    this.space();
    if (this.s[this.i] === close) {
      this.i++;
      this.closed = true;
      return null;
    }
    if (!first) {
      if (this.s[this.i] !== ',') return null;
      this.i++;
      this.space();
    }
    const k = this.string();
    if (k === null) return null;
    this.space();
    if (this.s[this.i] !== ':') return null;
    this.i++;
    return k;
  }

  /** A string value; null when the value is no string or is cut off. */
  string(): string | null {
    this.space();
    if (this.s[this.i] !== '"') return null;
    const end = stringEnd(this.s, this.i);
    if (end < 0) return null;
    try {
      const v = JSON.parse(this.s.slice(this.i, end)) as string;
      this.i = end;
      return v;
    } catch {
      return null;
    }
  }

  /** Passes over a whole value; false when it is cut off. */
  skip(): boolean {
    this.space();
    const end = valueEnd(this.s, this.i);
    if (end < 0) return false;
    try {
      JSON.parse(this.s.slice(this.i, end));
    } catch {
      return false;
    }
    this.i = end;
    return true;
  }
}

/** The index after the string that starts at s[i] (a quote); -1 when it
 * does not end. */
function stringEnd(s: string, i: number): number {
  for (let j = i + 1; ;) {
    const q = s.indexOf('"', j);
    if (q < 0) return -1;
    let n = 0;
    for (let p = q - 1; p > i && s[p] === '\\'; p--) n++;
    if (n % 2 === 0) return q + 1;
    j = q + 1;
  }
}

/** The index after the JSON value that starts at s[i]; -1 when it does not
 * end. */
function valueEnd(s: string, i: number): number {
  if (i >= s.length) return -1;
  const c = s[i];
  if (c === '"') return stringEnd(s, i);
  if (c === '{' || c === '[') {
    let depth = 0;
    for (let j = i; j < s.length;) {
      const d = s[j];
      if (d === '"') {
        j = stringEnd(s, j);
        if (j < 0) return -1;
        continue;
      }
      if (d === '{' || d === '[') depth++;
      else if ((d === '}' || d === ']') && --depth === 0) return j + 1;
      j++;
    }
    return -1;
  }
  let j = i;
  while (j < s.length && !',}] \t\r\n'.includes(s[j])) j++;
  return j === i || j === s.length ? -1 : j;
}

/** What resolve reads for Codex: the rollouts and writer locks the
 * process holds open (a new thread's lock comes with /new), with their
 * mtimes while the answer is the most recently active of several; else for
 * each dated directory the newest rollout's name (names start with the
 * time they were made) and how many there are. */
export async function codexStamp(r: Resolver, p: Proc, last: Found, out: string[]): Promise<void> {
  if (last.source === SessionFrom.Argv) return;
  const homes = await sessionHomes(r, p, 'CODEX_HOME', r.codexHomes());
  if (await stampHeldFiles(r, last, p.pid, (owner) => heldFiles(r, homes, owner), out)) return;
  const now = r.now();
  const start = (await r.startOf(p.pid)) ?? now;
  for (const h of homes)
    for (const d of codexDays(start, now)) {
      const dir = posix.join(h, 'sessions', d);
      let newest = '';
      let n = 0;
      for (const e of await r.files.readDir(dir, LIMITS.entries))
        if (rolloutId(e.name)) {
          n++;
          if (e.name > newest) newest = e.name;
        }
      out.push(`${dir}\0${newest}\0${n}\n`);
    }
}

/** rollout-*-<id>.jsonl in every Codex home's sessions and
 * archived_sessions, directly in them and in their dated directories.
 * Where a rollout is made is read first: the dated directories of now
 * and, for a time-ordered id (UUID version 7, which Codex makes), of the
 * day the id names; with walk the others are read when those have no
 * match. */
export async function searchCodex(
  r: Resolver,
  s: Search,
  id: string,
  now: number,
  walk: boolean,
  extraCodexHomes?: readonly string[],
): Promise<void> {
  const suffix = `-${id}.jsonl`;
  const match = async (root: string, dir: string): Promise<number> => {
    let n = 0;
    // archived_sessions keeps every archived rollout side by side.
    for (const e of await r.files.readDir(dir, dir === root ? LIMITS.archived : LIMITS.entries)) {
      if (!e.name.startsWith('rollout-')) continue;
      if (e.name.endsWith(suffix)) {
        if (await s.consider(r.files, root, posix.join(dir, e.name))) n++;
      } else if (e.name.endsWith(suffix + '.zst')) {
        s.compressed = true;
        n++;
      }
    }
    return n;
  };
  const days = codexDays(now, now);
  const t = uuidTime(id);
  if (t !== null) for (const d of codexDays(t, t)) if (!days.includes(d)) days.push(d);
  for (const h of r.codexHomes(extraCodexHomes))
    for (const sub of ['sessions', 'archived_sessions']) {
      const root = await resolvedRoot(r, posix.join(h, sub));
      if (!root) continue;
      let n = await match(root, root);
      for (const d of days) n += await match(root, posix.join(root, d));
      if (n === 0 && walk) await walkDated(r, root, (dir) => match(root, dir));
    }
}

/** Calls fn with each YYYY/MM/DD directory under root (names of digits
 * only; linked directories are not followed), reading at most
 * LIMITS.walkDirs directories. */
async function walkDated(r: Resolver, root: string, fn: (dir: string) => Promise<unknown>): Promise<void> {
  let n = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    for (const e of await r.files.readDir(dir, LIMITS.entries)) {
      if (n >= LIMITS.walkDirs) return;
      if (!e.isDirectory() || !/^\d+$/.test(e.name)) continue;
      n++;
      const sub = posix.join(dir, e.name);
      if (depth === 2) await fn(sub);
      else await walk(sub, depth + 1);
    }
  };
  await walk(root, 0);
}

/** The rollouts of a Codex session's subagents' threads (rolloutMeta's
 * parent is the session): those in the session's rollout's directory and,
 * in a dated tree, the dated directories from the session's start to now,
 * each a regular file of the user's own with one name inside the session
 * root, in name order; at most LIMITS.subagents, reading at most
 * LIMITS.metaReads first lines. A subagent's thread starts after its
 * session's, so a rollout whose id (a UUID of version 7) was made before
 * the session's is not read. */
export async function codexSubagents(r: Resolver, loc: Location, id: string): Promise<Array<{ path: string; id: FileId }>> {
  const dirs = [posix.dirname(loc.file)];
  const start = uuidTime(id);
  if (start !== null && posix.dirname(loc.file) !== loc.root)
    for (const d of codexDays(start, r.now())) {
      const dir = posix.join(loc.root, d);
      if (!dirs.includes(dir)) dirs.push(dir);
    }
  const names: string[] = [];
  for (const dir of dirs)
    for (const e of await r.files.readDir(dir, LIMITS.entries)) {
      const sub = rolloutId(e.name);
      if (!sub || sub === id || !e.isFile()) continue;
      const t = uuidTime(sub);
      if (t !== null && start !== null && t < start) continue;
      names.push(posix.join(dir, e.name));
    }
  names.sort();
  const out: Array<{ path: string; id: FileId }> = [];
  let reads = 0;
  for (const p of names) {
    if (out.length >= LIMITS.subagents || reads >= LIMITS.metaReads) break;
    reads++;
    const m = await r.rolloutMeta(p);
    if (!m || m.parent !== id) continue;
    const s = new Search();
    if (await s.consider(r.files, loc.root, p)) out.push({ path: s.best!.file, id: s.best!.id });
  }
  return out;
}

/** The root sessions the user may choose from for the Codex of p
 * (Resolver.candidates): the rollouts of the dated directories codexDays
 * reads, newest first, whose session_meta names p's directory or that the
 * process holds open, at most LIMITS.offered of them after at most
 * LIMITS.metaReads first lines. Why each is offered: the process holds it
 * open (open), it was made as the process started (start, within
 * TIMING.nearStartMs), written since (active), or earlier (recent). */
export async function codexCandidates(r: Resolver, p: Proc, signal: AbortSignal): Promise<Candidate[]> {
  const homes = await sessionHomes(r, p, 'CODEX_HOME', r.codexHomes());
  const start = p.pid > 0 ? await r.startOf(p.pid) : null;
  const since = start === null ? Infinity : start - TIMING.startSlackMs;
  const open = new Set<string>();
  if (r.procs.readsFiles && p.pid > 0)
    for (const c of await r.candidates(p.pid))
      for (const f of await heldFiles(r, homes, c)) {
        const id = rolloutId(posix.basename(f));
        if (id) open.add(id);
      }
  const out: Candidate[] = [];
  const ids = new Set<string>();
  let reads = 0;
  for (const h of homes)
    for (const d of codexDays(start ?? r.now(), r.now())) {
      const dir = posix.join(h, 'sessions', d);
      const ents = (await r.files.readDir(dir, LIMITS.entries)).sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
      for (const e of ents) {
        if (out.length >= LIMITS.offered || reads >= LIMITS.metaReads || signal.aborted) return out;
        const id = rolloutId(e.name);
        if (!id || !e.isFile() || ids.has(id)) continue;
        const file = posix.join(dir, e.name);
        const st = await r.files.lstat(file);
        if (!st) continue;
        reads++;
        const m = await r.rolloutMeta(file);
        if (!m || m.id !== id || m.parent !== '') continue;
        if (!open.has(id) && (p.cwd === '' || !(await sameDir(r.files, m.cwd, p.cwd)))) continue;
        ids.add(id);
        const mod = mtimeOf(st);
        const reason = open.has(id)
          ? CandidateReason.Open
          : m.started >= since && m.started <= since + TIMING.startSlackMs + TIMING.nearStartMs
            ? CandidateReason.Start
            : mod >= since
              ? CandidateReason.Active
              : CandidateReason.Recent;
        out.push({ id, reason, cwd: m.cwd, started: m.started, modified: mod });
      }
    }
  return out;
}
