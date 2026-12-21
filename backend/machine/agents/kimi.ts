// Kimi Code's sessions (sessions.ts): its command line (--session / -S),
// open wire.jsonl file descriptors on Linux (/proc/<pid>/fd), and its session
// directories under <kimi home>/sessions/<workspace>/session_<id>/ (or <id>/)
// holding state.json (cwd/workDir) and agents/main/wire.jsonl (or wire.jsonl).
import type { FileHandle } from 'node:fs/promises';
import { posix } from 'node:path';
import { validSessionId } from '#shared/agents/kinds.ts';
import { parseRFC3339 } from '#shared/lib/times.ts';
import { CandidateReason, SessionFrom } from '#shared/proto/agentproto/index.ts';
import { resolvedRoot } from './claude.ts';
import {
  LIMITS,
  Search,
  TIMING,
  mtimeOf,
  sameDir,
  type Candidate,
  type Found,
  type Info,
  type Location,
  type Proc,
  type ResolutionResult,
} from './common.ts';
import type { FileId } from '#shared/host/regular.ts';
import { byStartTime, firstArgvSession, hasArgvFlag, heldLog, sessionHomes, stampHeldLog } from './evidence.ts';
import type { Resolver } from './sessions.ts';

const MAX_KIMI_WORKSPACES = 256;
const MAX_KIMI_SESSIONS = 2048;
const MAX_STATE_BYTES = 64 << 10;

/** Strips an optional `session_` prefix and validates a lower-case UUID. */
export function kimiSessionId(raw: string): string {
  const s = raw.startsWith('session_') ? raw.slice('session_'.length) : raw;
  return validSessionId(s) ? s : '';
}

/** The session id named on Kimi Code's command line (--session, -S); "" for none. */
export function kimiArgv(argv: readonly string[]): string {
  return firstArgvSession(argv, { long: ['--session'], short: ['-S'], attachedShort: true }, kimiSessionId);
}

/** Whether Kimi Code's command line continues a previous session without naming its UUID. */
export function kimiResumedArgv(argv: readonly string[]): boolean {
  return hasArgvFlag(argv, ['--continue', '-C']);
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
  if (p.pid <= 0 && argv) return { status: 'resolved', found: { id: argv, source: SessionFrom.Argv } };
  if (p.pid <= 0) return { status: 'none', found: null };
  const homes = await sessionHomes(r, p, 'KIMI_CODE_HOME', r.kimiHomes());
  const held = await heldLog(r, homes, p.pid, signal, openKimiWire);
  if (signal.aborted) return { status: 'none', found: null };
  if (held) return held;
  if (argv) return { status: 'resolved', found: { id: argv, source: SessionFrom.Argv } };
  if (p.cwd === '') return { status: 'none', found: null };
  const start = await r.startOf(p.pid);
  if (start === null) return { status: 'none', found: null };
  if (r.peers(kind, p.cwd) > 0) return { status: 'ambiguous', found: null, reason: 'peers' };

  const resumed = kimiResumedArgv(p.argv);
  const rows = await kimiCandidates(r, p, signal, start, resumed ? 0 : start - TIMING.startSlackMs);
  return byStartTime(rows, resumed);
}

export async function kimiCandidates(r: Resolver, p: Proc, signal: AbortSignal, started?: number, earliest = 0): Promise<Candidate[]> {
  if (!p.cwd) return [];
  const start = started ?? (await r.startOf(p.pid));
  const since = start === null ? Infinity : start - TIMING.startSlackMs;
  const homes = await sessionHomes(r, p, 'KIMI_CODE_HOME', r.kimiHomes());
  const seen = new Set<string>();
  const out: Candidate[] = [];

  let totalSessions = 0;
  for (const h of homes) {
    if (signal.aborted) return [];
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

        if (wire.mod < earliest) continue;
        const state = await readKimiState(r, posix.join(sDir, 'state.json'));
        if (!state.cwd || !(await sameDir(r.files, state.cwd, p.cwd))) continue;
        seen.add(id);
        out.push({
          id: id,
          reason: wire.mod >= since ? CandidateReason.Active : CandidateReason.Recent,
          cwd: p.cwd,
          started: state.started,
          modified: wire.mod,
        });
      }
    }
  }

  return out;
}

/** Cheap fingerprint of the session files. */
export async function kimiStamp(r: Resolver, p: Proc, last: Found, out: string[]): Promise<void> {
  const homes = await sessionHomes(r, p, 'KIMI_CODE_HOME', r.kimiHomes());
  if (await stampHeldLog(r, homes, p.pid, last, openKimiWire, out)) return;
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
