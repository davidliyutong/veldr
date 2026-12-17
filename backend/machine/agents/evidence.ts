// Evidence shared by the on-disk session drivers. A file descriptor can
// belong to a launcher's child. Keep that process with the match so polling
// checks the same owner even after the result has been copied.
import { posix } from 'node:path';
import { validSessionId } from '#shared/agents/kinds.ts';
import { SessionFrom } from '#shared/proto/agentproto/index.ts';
import { uniq, type FileSession, type Found, type Proc, type ResolutionResult } from './common.ts';
import type { Resolver } from './sessions.ts';

export interface ArgvFlagSpec {
  /** Long flags matching `--name <val>` and `--name=<val>`. */
  readonly long?: readonly string[];
  /** Short flags matching `-x <val>` (and `-x<val>` when `attachedShort` is true). */
  readonly short?: readonly string[];
  /** When true, short flags also accept attached values like `-S<val>`. */
  readonly attachedShort?: boolean;
}

/** Extracts the value attached to or following a CLI option at `argv[i]`, or
 * `undefined` when `argv[i]` does not match `spec`. */
export function matchArgvFlag(argv: readonly string[], i: number, spec: ArgvFlagSpec): string | undefined {
  const a = argv[i]!;
  if (spec.long) {
    for (const f of spec.long) {
      if (a === f) return argv[i + 1] ?? '';
      if (a.startsWith(f + '=')) return a.slice(f.length + 1);
    }
  }
  if (spec.short) {
    for (const f of spec.short) {
      if (a === f) return argv[i + 1] ?? '';
      if (spec.attachedShort && a.startsWith(f) && a.length > f.length) return a.slice(f.length);
    }
  }
  return undefined;
}

/** First string value of an option in `argv` before `--`; `''` when absent. */
export function firstArgvOption(argv: readonly string[], spec: ArgvFlagSpec): string {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--') break;
    const v = matchArgvFlag(argv, i, spec);
    if (v !== undefined) return v;
  }
  return '';
}

/** First valid session id named by `spec` in `argv` before `--`; `''` for none.
 * Does not skip `argv[i + 1]` on invalid values so sequences like
 * `--resume --session <id>` still inspect the following flag. */
export function firstArgvSession(
  argv: readonly string[],
  spec: ArgvFlagSpec,
  normalize: (raw: string) => string = (raw) => (validSessionId(raw) ? raw : ''),
): string {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--') break;
    const v = matchArgvFlag(argv, i, spec);
    if (v === undefined) continue;
    const id = normalize(v);
    if (id) return id;
  }
  return '';
}

/** Whether `argv` contains any of `flags` before `--`. */
export function hasArgvFlag(argv: readonly string[], flags: readonly string[]): boolean {
  for (const a of argv) {
    if (a === '--') break;
    if (flags.includes(a)) return true;
  }
  return false;
}

export async function sessionHomes(r: Resolver, p: Proc, variable: string, defaults: string[]): Promise<string[]> {
  const env = p.pid > 0 ? await r.procs.environ(p.pid) : null;
  const own = env ? r.expand(env.get(variable) ?? '', p.cwd) : '';
  if (own && !(await r.trustedDir(own, defaults))) return [];
  return uniq(own, ...defaults);
}

// /proc reports resolved paths. Keep the named directory as well.
export async function sessionDirs(r: Resolver, homes: readonly string[], name: string): Promise<string[]> {
  const out: string[] = [];
  for (const home of homes) {
    const path = posix.join(home, name);
    out.push(path);
    const real = await r.files.realpath(path);
    if (real) out.push(posix.normalize(real));
  }
  return uniq(...out);
}

export function sessionLock(target: string, roots: readonly string[]): string {
  const name = posix.basename(target);
  if (!name.endsWith('.lock')) return '';
  const id = name.slice(0, -'.lock'.length);
  return validSessionId(id) && roots.includes(posix.dirname(target)) ? id : '';
}

export function heldSession(id: string, ownerPid: number): FileSession {
  return { id, ownerPid, source: SessionFrom.FD };
}

export function newestHeld(files: ReadonlyMap<string, number>, ownerPid: number): FileSession | null {
  let best = '';
  let at = -Infinity;
  for (const [id, mtime] of files) if (mtime > at || (mtime === at && id > best)) [best, at] = [id, mtime];
  if (!best) return null;
  return { id: best, ownerPid, source: files.size === 1 ? SessionFrom.FD : SessionFrom.Recent };
}

type FileMatcher = (target: string, roots: readonly string[]) => string;

export async function heldLog(
  r: Resolver,
  homes: string[],
  pid: number,
  signal: AbortSignal,
  match: FileMatcher,
): Promise<FileSession | null> {
  if (!r.procs.readsFiles || signal.aborted) return null;
  const roots = await sessionDirs(r, homes, 'sessions');
  const read = async (owner: number) => {
    for (const target of (await r.procs.fds(owner)) ?? []) {
      const id = match(target, roots);
      if (id) return heldSession(id, owner);
    }
    return null;
  };
  if (signal.aborted) return null;
  const direct = await read(pid);
  if (direct || signal.aborted) return direct;
  for (const child of await r.candidates(pid)) {
    if (signal.aborted) break;
    if (child === pid) continue;
    const found = await read(child);
    if (found) return found;
  }
  return null;
}

export async function stampHeldLog(r: Resolver, homes: string[], last: Found, match: FileMatcher, out: string[]): Promise<boolean> {
  if (last.source !== SessionFrom.FD || !r.procs.readsFiles) return false;
  const roots = await sessionDirs(r, homes, 'sessions');
  const files = (await r.procs.fds(last.ownerPid))?.filter((path) => !!match(path, roots));
  if (!files?.length) return false;
  out.push(...files.sort());
  return true;
}

/** Stamps held session files (locks/rollouts/dbs) for drivers that track
 * both FD and Recent mtimes (Codex, Antigravity). Returns true when the
 * held-file stamp is sufficient and broader directory/DB stamps can be skipped. */
export async function stampHeldFiles(
  r: Resolver,
  last: Found,
  pid: number,
  heldFiles: (ownerPid: number) => Promise<string[]>,
  out: string[],
): Promise<boolean> {
  if (!r.procs.readsFiles) return false;
  const held = (await heldFiles('ownerPid' in last ? last.ownerPid : pid)).sort();
  for (const f of held) {
    out.push(`${f}\n`);
    if (last.source === SessionFrom.Recent) await r.stampFile(out, f);
  }
  return held.length > 0 && (last.source === SessionFrom.FD || last.source === SessionFrom.Recent);
}

// A resumed process can have only stale matches. Even a single one needs
// the user's choice unless it was written since the process started.
export function byStartTime(fresh: readonly string[], resumed: number): ResolutionResult {
  if (fresh.length === 1) return { status: 'resolved', found: { id: fresh[0]!, source: SessionFrom.Start } };
  const candidates = fresh.length || resumed;
  return candidates ? { status: 'ambiguous', found: null, reason: 'multiple_sessions', candidates } : { status: 'none', found: null };
}

export function withoutMatch(r: Resolver, kind: string, p: Proc): ResolutionResult {
  return p.pid > 0 && p.cwd && r.peers(kind, p.cwd) > 0
    ? { status: 'ambiguous', found: null, reason: 'peers' }
    : { status: 'none', found: null };
}
