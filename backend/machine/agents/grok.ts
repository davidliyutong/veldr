// Grok's sessions (sessions.ts): its command line (--resume / -r / --session),
// open updates.jsonl file descriptors on Linux (/proc/<pid>/fd), and its session
// directories under <grok home>/sessions/<encodeURIComponent(cwd)>/<uuid>/updates.jsonl.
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
  clean,
  mtimeOf,
  uniq,
  type Candidate,
  type Found,
  type Info,
  type Location,
  type Proc,
  type ResolutionResult,
} from './common.ts';
import { byStartTime, firstArgvSession, hasArgvFlag, heldLog, sessionHomes, stampHeldLog } from './evidence.ts';
import type { Resolver } from './sessions.ts';

const MAX_GROK_PROJECTS = 256;
const MAX_FIRST_LINE = 64 << 10;

/** The session id named on Grok's command line (--resume, -r, --session); "" for none. */
export function grokArgv(argv: readonly string[]): string {
  return firstArgvSession(argv, { long: ['--resume', '--session'], short: ['-r'] });
}

/** Whether Grok's command line resumes a session without naming its UUID directly. */
export function grokResumedArgv(argv: readonly string[]): boolean {
  return hasArgvFlag(argv, ['--continue', '-c', '--resume', '-r']);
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
  if (p.pid <= 0 && argv) return { status: 'resolved', found: { id: argv, source: SessionFrom.Argv } };
  if (p.pid <= 0) return { status: 'none', found: null };
  const homes = await sessionHomes(r, p, 'GROK_HOME', r.grokHomes());
  const held = await heldLog(r, homes, p.pid, signal, openGrokUpdates);
  if (signal.aborted) return { status: 'none', found: null };
  if (held) return held;
  if (argv) return { status: 'resolved', found: { id: argv, source: SessionFrom.Argv } };
  if (p.cwd === '') return { status: 'none', found: null };
  const start = await r.startOf(p.pid);
  if (start === null) return { status: 'none', found: null };
  if (r.peers(kind, p.cwd) > 0) return { status: 'ambiguous', found: null, reason: 'peers' };

  const resumed = grokResumedArgv(p.argv);
  const rows = await grokCandidates(r, p, signal, start);
  return byStartTime(rows, resumed);
}

export async function grokCandidates(r: Resolver, p: Proc, signal: AbortSignal, started?: number): Promise<Candidate[]> {
  if (!p.cwd) return [];
  const start = started ?? (await r.startOf(p.pid));
  const since = start === null ? Infinity : start - TIMING.startSlackMs;
  const homes = await sessionHomes(r, p, 'GROK_HOME', r.grokHomes());
  const encodedDirs = await grokEncodedDirs(r, p.cwd);
  const seen = new Set<string>();
  const out: Candidate[] = [];

  for (const h of homes) {
    if (signal.aborted) return [];
    const root = await resolvedRoot(r, posix.join(h, 'sessions'));
    if (!root) continue;
    for (const enc of encodedDirs) {
      const projDir = posix.join(root, enc);
      for (const e of await r.files.readDir(projDir, LIMITS.entries)) {
        if (signal.aborted) return [];
        if (!e.isDirectory() || !validSessionId(e.name) || seen.has(e.name)) continue;
        const st = await r.files.lstatOwn(posix.join(projDir, e.name, 'updates.jsonl'));
        if (!st) continue;
        const mod = mtimeOf(st);
        seen.add(e.name);
        out.push({
          id: e.name,
          reason: mod >= since ? CandidateReason.Active : CandidateReason.Recent,
          cwd: p.cwd,
          started: null,
          modified: mod,
        });
      }
    }
  }

  return out;
}

/** Cheap fingerprint of the session files. */
export async function grokStamp(r: Resolver, p: Proc, last: Found, out: string[]): Promise<void> {
  const homes = await sessionHomes(r, p, 'GROK_HOME', r.grokHomes());
  if (await stampHeldLog(r, homes, p.pid, last, openGrokUpdates, out)) return;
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
