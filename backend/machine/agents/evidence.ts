// Evidence shared by the on-disk session drivers. A file descriptor can
// belong to a launcher's child. Keep that process with the match so polling
// checks the same owner even after the result has been copied.
import { posix } from 'node:path';
import { validSessionId } from '#shared/agents/kinds.ts';
import { CandidateReason, SessionFrom } from '#shared/proto/agentproto/index.ts';
import { mtimeOf, uniq, type Candidate, type Found, type Proc, type ResolutionResult } from './common.ts';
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

/** Consider the whole foreground job. A launcher can have several children
 * holding different roots. The most recent one is only a suggestion. */
export class HeldSessions {
  private readonly roots = new Map<string, { ownerPid: number; modified: number }>();
  private readonly children = new Set<string>();

  add(id: string, ownerPid: number, modified: number, parent = ''): void {
    if (parent) {
      this.children.add(id);
      if (!validSessionId(parent)) return;
      id = parent;
    }
    const before = this.roots.get(id);
    if (!before || modified > before.modified) this.roots.set(id, { ownerPid, modified });
  }

  result(): ResolutionResult | null {
    for (const id of this.children) this.roots.delete(id);
    const best = [...this.roots].sort(([a, x], [b, y]) => y.modified - x.modified || (a < b ? 1 : -1))[0];
    if (!best) return null;
    const found = { id: best[0], ownerPid: best[1].ownerPid };
    return this.roots.size === 1
      ? { status: 'resolved', found: { ...found, source: SessionFrom.FD } }
      : { status: 'resolved', found: { ...found, source: SessionFrom.Recent }, seen: [...this.roots.keys()] };
  }
}

type FileMatcher = (target: string, roots: readonly string[]) => string;

export async function heldLog(
  r: Resolver,
  homes: string[],
  pid: number,
  signal: AbortSignal,
  match: FileMatcher,
): Promise<ResolutionResult | null> {
  if (!r.procs.readsFiles || signal.aborted) return null;
  const roots = await sessionDirs(r, homes, 'sessions');
  const held = new HeldSessions();
  for (const owner of await r.candidates(pid)) {
    if (signal.aborted) return null;
    for (const target of (await r.procs.fds(owner)) ?? []) {
      const id = match(target, roots);
      if (!id) continue;
      const st = await r.files.lstat(target);
      held.add(id, owner, st ? mtimeOf(st) : 0);
    }
  }
  return held.result();
}

export async function stampHeldLog(
  r: Resolver,
  homes: string[],
  pid: number,
  last: Found,
  match: FileMatcher,
  out: string[],
): Promise<boolean> {
  const roots = await sessionDirs(r, homes, 'sessions');
  return stampHeldFiles(r, last, pid, async (owner) => ((await r.procs.fds(owner)) ?? []).filter((path) => !!match(path, roots)), out);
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
  if (!r.procs.readsFiles || pid <= 0) return false;
  const before = out.length;
  for (const owner of await r.candidates(pid)) {
    for (const f of (await heldFiles(owner)).sort()) {
      out.push(`${owner}:${f}\n`);
      if (last.source === SessionFrom.Recent) await r.stampFile(out, f);
    }
  }
  return out.length > before && (last.source === SessionFrom.FD || last.source === SessionFrom.Recent);
}

// A resumed process can have only stale matches. Even a single one needs
// the user's choice unless it was written since the process started.
export function byStartTime(rows: readonly Candidate[], resumed: boolean): ResolutionResult {
  const seen = rows.filter((c) => c.reason === CandidateReason.Active).map((c) => c.id);
  if (seen.length === 1) return { status: 'resolved', found: { id: seen[0]!, source: SessionFrom.Start }, seen };
  const candidates = seen.length || (resumed ? rows.length : 0);
  return candidates
    ? { status: 'ambiguous', found: null, reason: 'multiple_sessions', candidates, seen }
    : { status: 'none', found: null, seen };
}

export function withoutMatch(r: Resolver, kind: string, p: Proc): ResolutionResult {
  return p.pid > 0 && p.cwd && r.peers(kind, p.cwd) > 0
    ? { status: 'ambiguous', found: null, reason: 'peers' }
    : { status: 'none', found: null };
}
