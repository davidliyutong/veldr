// Grok's sessions (sessions.ts): its command line (--resume / -r / --session),
// open updates.jsonl file descriptors on Linux (/proc/<pid>/fd), and its session
// directories under <grok home>/sessions/<encodeURIComponent(cwd)>/<uuid>/updates.jsonl.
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
  clean,
  mtimeOf,
  uniq,
  type Found,
  type Info,
  type Location,
  type Proc,
  type ResolutionResult,
} from './common.ts';
import type { Resolver } from './sessions.ts';

const MAX_GROK_PROJECTS = 256;
const MAX_FIRST_LINE = 64 << 10;

const fileOwners = new WeakMap<Found, number>();

function fromFile(id: string, pid: number): Found {
  const found = { id, source: SessionFrom.FD };
  fileOwners.set(found, pid);
  return found;
}

/** The session id named on Grok's command line (--resume, -r, --session); "" for none. */
export function grokArgv(argv: readonly string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') break;
    const next = argv[i + 1] ?? '';
    let cand = '';
    if (a === '--resume' || a === '-r' || a === '--session') cand = next;
    else if (a.startsWith('--resume=')) cand = a.slice('--resume='.length);
    else if (a.startsWith('--session=')) cand = a.slice('--session='.length);
    if (validSessionId(cand)) return cand;
  }
  return '';
}

/** Whether Grok's command line resumes a session without naming its UUID directly. */
export function grokResumedArgv(argv: readonly string[]): boolean {
  for (const a of argv) {
    if (a === '--') break;
    if (a === '--continue' || a === '-c' || a === '--resume' || a === '-r') return true;
  }
  return false;
}

/** Grok homes a process may write in: its own $GROK_HOME when trusted,
 * plus the user's own Grok homes. */
async function grokHomesOf(r: Resolver, pid: number, cwd: string): Promise<string[]> {
  const env = pid > 0 ? await r.procs.environ(pid) : null;
  const own = env ? r.expand(env.get('GROK_HOME') ?? '', cwd) : '';
  if (own !== '' && !(await r.trustedDir(own, r.grokHomes()))) return [];
  return uniq(own, ...r.grokHomes());
}

/** The sessions directories of Grok homes, raw and resolved through links. */
async function grokSessionRoots(r: Resolver, homes: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const h of homes) {
    const d = posix.join(h, 'sessions');
    out.push(d);
    const real = await r.files.realpath(d);
    if (real) out.push(posix.normalize(real));
  }
  return uniq(...out);
}

/** Extracts the session UUID from an open updates.jsonl path inside one of
 * Grok's sessions directories (<root>/<encoded cwd>/<uuid>/updates.jsonl). */
export function openGrokUpdates(target: string, roots: readonly string[]): string {
  if (!target.endsWith('/updates.jsonl')) return '';
  for (const root of roots) {
    const prefix = root + '/';
    if (!target.startsWith(prefix)) continue;
    const parts = target.slice(prefix.length).split('/');
    if (parts.length === 3 && parts[2] === 'updates.jsonl' && validSessionId(parts[1]!)) {
      return parts[1]!;
    }
  }
  return '';
}

/** Encoded project directory names for cwd (both cleaned and symlink-resolved). */
async function grokEncodedDirs(r: Resolver, cwd: string): Promise<string[]> {
  const cleaned = clean(cwd);
  const real = await r.files.realpath(cwd);
  const variants = uniq(cleaned, real && real !== cleaned ? clean(real) : '');
  const out: string[] = [];
  for (const v of variants) {
    const enc = encodeURIComponent(v);
    if (enc && enc !== '.' && enc !== '..' && !enc.includes('/')) out.push(enc);
  }
  return uniq(...out);
}

/** Resolves Grok's session with strict ambiguity reporting. */
export async function resolveGrokStatus(r: Resolver, kind: string, p: Proc, signal: AbortSignal): Promise<ResolutionResult> {
  const argv = grokArgv(p.argv);
  if (argv) return { status: 'resolved', found: { id: argv, source: SessionFrom.Argv } };
  if (p.pid <= 0) return { status: 'none', found: null };
  const homes = await grokHomesOf(r, p.pid, p.cwd);
  if (r.procs.readsFiles) {
    const roots = await grokSessionRoots(r, homes);
    const fromFD = async (pid: number): Promise<Found | null> => {
      if (signal.aborted) return null;
      for (const target of (await r.procs.fds(pid)) ?? []) {
        const id = openGrokUpdates(target, roots);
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
  const encodedDirs = await grokEncodedDirs(r, p.cwd);
  const seen = new Set<string>();
  const fresh: Array<{ id: string; mod: number }> = [];
  const allMatches: Array<{ id: string; mod: number }> = [];

  for (const h of homes) {
    if (signal.aborted) return { status: 'none', found: null };
    const root = await resolvedRoot(r, posix.join(h, 'sessions'));
    if (!root) continue;
    for (const enc of encodedDirs) {
      const projDir = posix.join(root, enc);
      for (const e of await r.files.readDir(projDir, LIMITS.entries)) {
        if (signal.aborted) return { status: 'none', found: null };
        if (!e.isDirectory() || !validSessionId(e.name) || seen.has(e.name)) continue;
        const st = await r.files.lstatOwn(posix.join(projDir, e.name, 'updates.jsonl'));
        if (!st) continue;
        const mod = mtimeOf(st);
        seen.add(e.name);
        allMatches.push({ id: e.name, mod });
        if (mod >= since) fresh.push({ id: e.name, mod });
      }
    }
  }

  if (fresh.length === 1) return { status: 'resolved', found: { id: fresh[0]!.id, source: SessionFrom.Start } };
  if (fresh.length > 1) return { status: 'ambiguous', found: null, reason: 'multiple_sessions', candidates: fresh.length };
  if (grokResumedArgv(p.argv) && allMatches.length > 0) {
    return { status: 'ambiguous', found: null, reason: 'multiple_sessions', candidates: allMatches.length };
  }
  return { status: 'none', found: null };
}

export async function resolveGrok(r: Resolver, kind: string, p: Proc, signal: AbortSignal): Promise<Found | null> {
  const res = await resolveGrokStatus(r, kind, p, signal);
  return res.status === 'resolved' ? res.found : null;
}

/** Cheap fingerprint of what resolveGrok reads. */
export async function grokStamp(r: Resolver, p: Proc, last: Found, out: string[]): Promise<void> {
  if (last.source === SessionFrom.Argv) return;
  const homes = await grokHomesOf(r, p.pid, p.cwd);
  if (last.source === SessionFrom.FD && r.procs.readsFiles) {
    const roots = await grokSessionRoots(r, homes);
    const fds = (await r.procs.fds(fileOwners.get(last) ?? p.pid))?.filter((path) => !!openGrokUpdates(path, roots));
    if (fds?.length) {
      out.push(...fds.sort());
      return;
    }
  }
  const encodedDirs = p.cwd ? await grokEncodedDirs(r, p.cwd) : [];
  for (const h of homes) {
    const sessionsDir = posix.join(h, 'sessions');
    await r.stampFile(out, sessionsDir);
    for (const enc of encodedDirs) await r.stampFile(out, posix.join(sessionsDir, enc));
  }
}

/** Searches Grok homes for <root>/<project>/<id>/updates.jsonl. */
export async function searchGrok(r: Resolver, s: Search, id: string): Promise<void> {
  for (const h of r.grokHomes()) {
    const root = await resolvedRoot(r, posix.join(h, 'sessions'));
    if (!root) continue;
    for (const proj of await r.files.readDir(root, MAX_GROK_PROJECTS)) {
      if (!proj.isDirectory()) continue;
      const updatesPath = posix.join(root, proj.name, id, 'updates.jsonl');
      await s.consider(r.files, root, updatesPath);
      if (await r.files.lstat(updatesPath + '.zst')) s.compressed = true;
    }
  }
}

/** Decodes the session's directory from its parent folder name and reads its
 * first line's timestamp if present. */
export async function grokInfo(fh: FileHandle, loc: Location): Promise<Info> {
  let cwd = '';
  const encDir = posix.basename(posix.dirname(posix.dirname(loc.file)));
  try {
    const decoded = decodeURIComponent(encDir);
    if (decoded.startsWith('/')) cwd = clean(decoded);
  } catch {
    // malformed encoding
  }
  let started: number | null = null;
  try {
    const buf = Buffer.allocUnsafe(MAX_FIRST_LINE);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead > 0) {
      const slice = buf.subarray(0, bytesRead);
      const nl = slice.indexOf(0x0a);
      const line = (nl >= 0 ? slice.subarray(0, nl) : slice).toString('utf8').trim();
      if (line) {
        const v: unknown = JSON.parse(line);
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          const o = v as Record<string, unknown>;
          const params =
            o.params && typeof o.params === 'object' && !Array.isArray(o.params) ? (o.params as Record<string, unknown>) : null;
          const meta =
            params?.['_meta'] && typeof params['_meta'] === 'object' && !Array.isArray(params['_meta'])
              ? (params['_meta'] as Record<string, unknown>)
              : null;
          const tsMs = meta?.agentTimestampMs;
          if (typeof tsMs === 'number' && Number.isFinite(tsMs) && tsMs > 0) started = Math.trunc(tsMs);
          else if (typeof o.timestamp === 'string') started = parseRFC3339(o.timestamp)?.getTime() ?? null;
          else if (typeof o.timestamp === 'number' && Number.isFinite(o.timestamp) && o.timestamp > 0) {
            started = o.timestamp < 1e12 ? Math.trunc(o.timestamp * 1000) : Math.trunc(o.timestamp);
          }
        }
      }
    }
  } catch {
    // non-fatal
  }
  return { cwd, started };
}
