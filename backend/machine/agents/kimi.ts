// Kimi Code's sessions (sessions.ts): its command line (--session / -S),
// open wire.jsonl file descriptors on Linux (/proc/<pid>/fd), and its session
// directories under <kimi home>/sessions/<workspace>/session_<id>/ (or <id>/)
// holding state.json (cwd/workDir) and agents/main/wire.jsonl (or wire.jsonl).
import type { FileHandle } from 'node:fs/promises';
import { posix } from 'node:path';
import { validSessionId } from '#shared/agents/kinds.ts';
import { parseRFC3339 } from '#shared/lib/gotime.ts';
import { SessionFrom } from '#shared/proto/agentproto/index.ts';
import { resolvedRoot } from './claude.ts';
import {
  LIMITS,
  Search,
  TIMING,
  mtimeOf,
  sameDir,
  uniq,
  type Found,
  type Info,
  type Location,
  type Proc,
  type ResolutionResult,
} from './common.ts';
import type { FileId } from './files.ts';
import type { Resolver } from './sessions.ts';

const MAX_KIMI_WORKSPACES = 256;
const MAX_KIMI_SESSIONS = 2048;
const MAX_STATE_BYTES = 64 << 10;

const fileOwners = new WeakMap<Found, number>();

function fromFile(id: string, pid: number): Found {
  const found = { id, source: SessionFrom.FD };
  fileOwners.set(found, pid);
  return found;
}

/** Strips an optional `session_` prefix and validates a lower-case UUID. */
export function kimiSessionId(raw: string): string {
  const s = raw.startsWith('session_') ? raw.slice('session_'.length) : raw;
  return validSessionId(s) ? s : '';
}

/** The session id named on Kimi Code's command line (--session, -S); "" for none. */
export function kimiArgv(argv: readonly string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') break;
    const next = argv[i + 1] ?? '';
    let cand = '';
    if (a === '--session' || a === '-S') cand = next;
    else if (a.startsWith('--session=')) cand = a.slice('--session='.length);
    else if (a.startsWith('-S') && a.length > 2) cand = a.slice(2);
    const id = kimiSessionId(cand);
    if (id) return id;
  }
  return '';
}

/** Whether Kimi Code's command line continues a previous session without naming its UUID. */
export function kimiResumedArgv(argv: readonly string[]): boolean {
  for (const a of argv) {
    if (a === '--') break;
    if (a === '--continue' || a === '-C') return true;
  }
  return false;
}

/** Kimi Code homes a process may write in: its own $KIMI_CODE_HOME when trusted,
 * plus the user's own Kimi homes. */
async function kimiHomesOf(r: Resolver, pid: number, cwd: string): Promise<string[]> {
  const env = pid > 0 ? await r.procs.environ(pid) : null;
  const own = env ? r.expand(env.get('KIMI_CODE_HOME') ?? '', cwd) : '';
  if (own !== '' && !(await r.trustedDir(own, r.kimiHomes()))) return [];
  return uniq(own, ...r.kimiHomes());
}

/** The sessions directories of Kimi homes, raw and resolved through links. */
async function kimiSessionRoots(r: Resolver, homes: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const h of homes) {
    const d = posix.join(h, 'sessions');
    out.push(d);
    const real = await r.files.realpath(d);
    if (real) out.push(posix.normalize(real));
  }
  return uniq(...out);
}

/** Extracts the session UUID from an open wire.jsonl path inside one of Kimi's
 * sessions directories (<root>/<ws>/<sessionDir>/[agents/<name>/]wire.jsonl). */
export function openKimiWire(target: string, roots: readonly string[]): string {
  if (!target.endsWith('/wire.jsonl')) return '';
  for (const root of roots) {
    const prefix = root + '/';
    if (!target.startsWith(prefix)) continue;
    const parts = target.slice(prefix.length).split('/');
    // <ws>/<session>/wire.jsonl OR <ws>/<session>/agents/<agent>/wire.jsonl
    if ((parts.length === 3 && parts[2] === 'wire.jsonl') || (parts.length === 5 && parts[2] === 'agents' && parts[4] === 'wire.jsonl')) {
      const id = kimiSessionId(parts[1]!);
      if (id) return id;
    }
  }
  return '';
}

/** Reads a Kimi session's state.json (cwd/workDir and timestamp) safely without
 * following symlinks. */
async function readKimiState(r: Resolver, statePath: string): Promise<Info> {
  let fh: FileHandle;
  try {
    fh = await r.files.openNoFollow(statePath);
  } catch {
    return { cwd: '', started: null };
  }
  try {
    const buf = Buffer.allocUnsafe(MAX_STATE_BYTES);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead <= 0) return { cwd: '', started: null };
    const v: unknown = JSON.parse(buf.subarray(0, bytesRead).toString('utf8'));
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { cwd: '', started: null };
    const o = v as Record<string, unknown>;
    const cwd = typeof o.cwd === 'string' && o.cwd ? o.cwd : typeof o.workDir === 'string' ? o.workDir : '';
    let started: number | null = null;
    for (const k of ['startedAt', 'createdAt', 'created_at', 'started_at', 'time']) {
      const t = o[k];
      if (typeof t === 'number' && Number.isFinite(t) && t > 0) {
        started = t < 1e12 ? Math.trunc(t * 1000) : Math.trunc(t);
        break;
      }
      if (typeof t === 'string' && t) {
        const parsed = parseRFC3339(t);
        if (parsed) {
          started = parsed.getTime();
          break;
        }
      }
    }
    return { cwd, started };
  } catch {
    return { cwd: '', started: null };
  } finally {
    await fh.close().catch(() => {});
  }
}

/** Finds the primary wire.jsonl inside sessionDir (preferring agents/main/wire.jsonl,
 * falling back to wire.jsonl) and returns its mtime. */
async function mainWireStat(r: Resolver, sessionDir: string): Promise<{ file: string; mod: number } | null> {
  for (const rel of ['agents/main/wire.jsonl', 'wire.jsonl']) {
    const p = posix.join(sessionDir, rel);
    const st = await r.files.lstatOwn(p);
    if (st) return { file: p, mod: mtimeOf(st) };
  }
  return null;
}

/** Resolves Kimi Code's session with strict ambiguity reporting. */
export async function resolveKimiStatus(r: Resolver, kind: string, p: Proc, signal: AbortSignal): Promise<ResolutionResult> {
  const argv = kimiArgv(p.argv);
  if (argv) return { status: 'resolved', found: { id: argv, source: SessionFrom.Argv } };
  if (p.pid <= 0) return { status: 'none', found: null };
  const homes = await kimiHomesOf(r, p.pid, p.cwd);
  if (r.procs.readsFiles) {
    const roots = await kimiSessionRoots(r, homes);
    const fromFD = async (pid: number): Promise<Found | null> => {
      if (signal.aborted) return null;
      for (const target of (await r.procs.fds(pid)) ?? []) {
        const id = openKimiWire(target, roots);
        if (id) return fromFile(id, pid);
      }
      return null;
    };
    const direct = await fromFD(p.pid);
    if (direct) return { status: 'resolved', found: direct };
    if (signal.aborted) return { status: 'none', found: null };
    for (const c of await r.candidates(p.pid)) {
      if (signal.aborted) return { status: 'none', found: null };
      if (c === p.pid) continue;
      const found = await fromFD(c);
      if (found) return { status: 'resolved', found };
    }
  }
  if (p.cwd === '') return { status: 'none', found: null };
  const start = await r.startOf(p.pid);
  if (start === null) return { status: 'none', found: null };
  if (r.peers(kind, p.cwd) > 0) return { status: 'ambiguous', found: null, reason: 'peers' };

  const since = start - TIMING.startSlackMs;
  const seen = new Set<string>();
  const fresh: Array<{ id: string; mod: number }> = [];
  const allMatches: Array<{ id: string; mod: number }> = [];
  let totalSessions = 0;

  for (const h of homes) {
    if (signal.aborted) return { status: 'none', found: null };
    const root = await resolvedRoot(r, posix.join(h, 'sessions'));
    if (!root) continue;
    const workspaces = await r.files.readDir(root, MAX_KIMI_WORKSPACES);
    for (const ws of workspaces) {
      if (signal.aborted || totalSessions >= MAX_KIMI_SESSIONS) break;
      if (!ws.isDirectory()) continue;
      const wsDir = posix.join(root, ws.name);
      const entries = await r.files.readDir(wsDir, LIMITS.entries);
      for (const e of entries) {
        if (signal.aborted || totalSessions >= MAX_KIMI_SESSIONS) break;
        if (!e.isDirectory()) continue;
        const id = kimiSessionId(e.name);
        if (!id || seen.has(id)) continue;
        totalSessions++;
        const sDir = posix.join(wsDir, e.name);
        const wire = await mainWireStat(r, sDir);
        if (!wire) continue;
        const isFresh = wire.mod >= since;
        if (!isFresh && !kimiResumedArgv(p.argv)) continue;
        const state = await readKimiState(r, posix.join(sDir, 'state.json'));
        if (!state.cwd || !(await sameDir(r.files, state.cwd, p.cwd))) continue;
        seen.add(id);
        allMatches.push({ id, mod: wire.mod });
        if (isFresh) fresh.push({ id, mod: wire.mod });
      }
    }
  }

  if (fresh.length === 1) return { status: 'resolved', found: { id: fresh[0]!.id, source: SessionFrom.Start } };
  if (fresh.length > 1) return { status: 'ambiguous', found: null, reason: 'multiple_sessions', candidates: fresh.length };
  if (kimiResumedArgv(p.argv) && allMatches.length > 0) {
    return { status: 'ambiguous', found: null, reason: 'multiple_sessions', candidates: allMatches.length };
  }
  return { status: 'none', found: null };
}

export async function resolveKimi(r: Resolver, kind: string, p: Proc, signal: AbortSignal): Promise<Found | null> {
  const res = await resolveKimiStatus(r, kind, p, signal);
  return res.status === 'resolved' ? res.found : null;
}

/** Cheap fingerprint of what resolveKimi reads. */
export async function kimiStamp(r: Resolver, p: Proc, last: Found, out: string[]): Promise<void> {
  if (last.source === SessionFrom.Argv) return;
  const homes = await kimiHomesOf(r, p.pid, p.cwd);
  if (last.source === SessionFrom.FD && r.procs.readsFiles) {
    const roots = await kimiSessionRoots(r, homes);
    const fds = (await r.procs.fds(fileOwners.get(last) ?? p.pid))?.filter((path) => !!openKimiWire(path, roots));
    if (fds?.length) {
      out.push(...fds.sort());
      return;
    }
  }
  for (const h of homes) {
    const sessionsDir = posix.join(h, 'sessions');
    await r.stampFile(out, sessionsDir);
    for (const ws of await r.files.readDir(sessionsDir, MAX_KIMI_WORKSPACES)) {
      if (ws.isDirectory()) await r.stampFile(out, posix.join(sessionsDir, ws.name));
    }
  }
}

/** Searches Kimi Code homes for <id>'s primary wire.jsonl (agents/main/wire.jsonl
 * preferred over wire.jsonl). */
export async function searchKimi(r: Resolver, s: Search, id: string): Promise<void> {
  for (const h of r.kimiHomes()) {
    const root = await resolvedRoot(r, posix.join(h, 'sessions'));
    if (!root) continue;
    for (const ws of await r.files.readDir(root, MAX_KIMI_WORKSPACES)) {
      if (!ws.isDirectory()) continue;
      const wsDir = posix.join(root, ws.name);
      for (const dirName of [`session_${id}`, id]) {
        const sDir = posix.join(wsDir, dirName);
        const mainPath = posix.join(sDir, 'agents/main/wire.jsonl');
        if (await s.consider(r.files, root, mainPath)) continue;
        if (await r.files.lstat(mainPath + '.zst')) s.compressed = true;
        const topPath = posix.join(sDir, 'wire.jsonl');
        await s.consider(r.files, root, topPath);
        if (await r.files.lstat(topPath + '.zst')) s.compressed = true;
      }
    }
  }
}

/** Reads Kimi session directory metadata (cwd, started) from state.json beside
 * the located wire.jsonl. */
export async function kimiInfo(r: Resolver, loc: Location): Promise<Info> {
  let sDir = posix.dirname(loc.file);
  if (posix.basename(posix.dirname(sDir)) === 'agents') sDir = posix.dirname(posix.dirname(sDir));
  const info = await readKimiState(r, posix.join(sDir, 'state.json'));
  if (info.started !== null || info.cwd !== '') return info;
  const st = await r.files.lstatOwn(loc.file);
  return { cwd: info.cwd, started: st ? Math.trunc(mtimeOf(st)) : null };
}

/** Lists subagent wire.jsonl files beside a Kimi session's main transcript. */
export async function kimiSubagents(r: Resolver, loc: Location): Promise<Array<{ path: string; id: FileId }>> {
  let sDir = posix.dirname(loc.file);
  if (posix.basename(posix.dirname(sDir)) === 'agents') sDir = posix.dirname(posix.dirname(sDir));
  const agentsDir = posix.join(sDir, 'agents');
  const names = (await r.files.readDir(agentsDir, LIMITS.entries))
    .filter((e) => e.isDirectory() && e.name !== 'main')
    .map((e) => e.name)
    .sort();
  const out: Array<{ path: string; id: FileId }> = [];
  for (const name of names) {
    if (out.length >= LIMITS.subagents) break;
    const s = new Search();
    if (await s.consider(r.files, loc.root, posix.join(agentsDir, name, 'wire.jsonl'))) {
      out.push({ path: s.best!.file, id: s.best!.id });
    }
  }
  return out;
}
