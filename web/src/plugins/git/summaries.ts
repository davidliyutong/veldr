// The changes counted of the repositories the file explorer shows only as
// collapsed rows (follow.ts chooses them): read with the machine's
// summaries, MAX_SUMMARY_BATCH repositories a request, one request at a
// time and through the machine's read gate, again every SUMMARY_MS while
// the page is visible and at once when the explorer is refreshed. A
// repository a component watches (state.ts) is left out: its status is
// read anyway. An agent of an earlier release, without summaries, is
// remembered for UNSUPPORTED_MS; follow.ts then watches those repositories
// as before.

import { create } from 'zustand';
import { onAgentActivity } from '../../lib/machine';
import { useTerms } from '../../state/terms';
import { directoryOf, type TerminalRecord } from '../../term/protocol';
import { FileDecorationsService, serviceRegistry } from '../platform';
import { gitApi, isAbortError, limitGitRead, unknownAction, type Summary } from './api';
import { NUDGE_MS, onForgetRepos, onGitExternalActivity, repoKey, watching } from './state';

/** How often a collapsed repository's changes are counted again. */
export const SUMMARY_MS = 30_000;
/** The repositories one request counts at most (the machine's bound). */
export const MAX_SUMMARY_BATCH = 64;
/** How long a machine whose agent has no summaries is not asked again. */
export const UNSUPPORTED_MS = 10 * 60_000;
/** How long new repositories wait to be counted together. */
const GATHER_MS = 50;
/** The summaries kept at most (the oldest go first). */
const MAX_KEPT = 2048;

export interface RepoSummary extends Summary {
  /** When it was read (unix milliseconds). */
  at: number;
}

/** The summaries read, by repoKey. */
export const useSummaries = create<{ repos: Readonly<Record<string, RepoSummary>> }>(() => ({ repos: {} }));

/** The machine and repositories to count. */
let want: { m?: string; repos: readonly string[] } = { repos: [] };
/** When each repository was last asked about, by repoKey. */
const asked = new Map<string, number>();
const unsupported = new Map<string, number>();
const unsupportedListeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
let running: AbortController | undefined;
let again = false;

const visible = () => typeof document === 'undefined' || document.visibilityState === 'visible';

/** Whether machine m's agent counts changes (not known otherwise). */
export function summariesSupported(m: string): boolean {
  const at = unsupported.get(m);
  if (at === undefined) return true;
  if (Date.now() - at < UNSUPPORTED_MS) return false;
  unsupported.delete(m);
  return true;
}

/** Runs fn when a machine turns out to have no summaries. */
export function onSummariesUnsupported(fn: () => void): () => void {
  unsupportedListeners.add(fn);
  return () => unsupportedListeners.delete(fn);
}

/** Counts the changes of repos of machine m from now on (none: stops). */
export function followSummaries(m: string | undefined, repos: readonly string[]) {
  if (want.m === m && want.repos.length === repos.length && want.repos.every((r, i) => r === repos[i])) return;
  if (want.m !== m) running?.abort();
  want = { m, repos: [...repos] };
  schedule(GATHER_MS);
}

/** Counts every repository followed again, now (the explorer's Refresh). */
export function refreshSummaries() {
  asked.clear();
  schedule(0);
}

const withinPath = (p: string, dir: string) => p === dir || p.startsWith(dir === '/' ? '/' : dir + '/');

/** Nudges collapsed repository summaries on machine m overlapping path. */
export function nudgeSummariesPath(m: string, path: string) {
  if (want.m !== m || !want.repos.length) return;
  let hit = false;
  for (const r of want.repos) {
    if (withinPath(path, r) || withinPath(r, path)) {
      asked.delete(repoKey(m, r));
      hit = true;
    }
  }
  if (hit) schedule(NUDGE_MS);
}

/** Nudges all collapsed repository summaries on machine m. */
export function nudgeSummariesMachine(m: string) {
  if (want.m !== m || !want.repos.length) return;
  for (const r of want.repos) asked.delete(repoKey(m, r));
  schedule(NUDGE_MS);
}

/** The repositories counted (tests). */
export const followedSummaries = (): { m?: string; repos: readonly string[] } => want;

/** Notes that a repository was asked about now (the latest last). */
function mark(k: string) {
  asked.delete(k);
  asked.set(k, Date.now());
}

function schedule(ms: number) {
  clearTimeout(timer);
  timer = undefined;
  if (!want.m || !want.repos.length) return;
  timer = setTimeout(() => void run(), ms);
}

/** The next read: when the first repository followed is due. */
function scheduleNext() {
  if (!want.m) return;
  const now = Date.now();
  let next = SUMMARY_MS;
  for (const r of want.repos) next = Math.min(next, (asked.get(repoKey(want.m, r)) ?? 0) + SUMMARY_MS - now);
  schedule(Math.max(GATHER_MS, next));
}

async function run() {
  timer = undefined;
  if (running) {
    again = true;
    return;
  }
  const m = want.m;
  if (!m) return;
  // Hidden: counted again once shown (visibilitychange).
  if (!visible() || !summariesSupported(m)) return schedule(SUMMARY_MS);
  const now = Date.now();
  const due: string[] = [];
  for (const r of want.repos) {
    const k = repoKey(m, r);
    if (now - (asked.get(k) ?? -Infinity) < SUMMARY_MS) continue;
    // One a component watches has its status read anyway.
    if (watching(m, r)) mark(k);
    else due.push(r);
  }
  const ac = new AbortController();
  running = ac;
  try {
    for (let i = 0; i < due.length && !ac.signal.aborted; i += MAX_SUMMARY_BATCH) {
      const batch = due.slice(i, i + MAX_SUMMARY_BATCH);
      for (const r of batch) mark(repoKey(m, r));
      const got = await limitGitRead(m, () => gitApi.summaries(m, batch, ac.signal), ac.signal);
      if (!ac.signal.aborted) keep(m, Array.isArray(got) ? got : []);
    }
  } catch (e) {
    if (!isAbortError(e) && !ac.signal.aborted && unknownAction(e)) {
      unsupported.set(m, Date.now());
      for (const fn of unsupportedListeners) fn();
    }
    // Any other failure (offline, busy, timeout): asked again in SUMMARY_MS.
  } finally {
    if (running === ac) running = undefined;
    if (asked.size > MAX_KEPT) for (const k of [...asked.keys()].slice(0, asked.size - MAX_KEPT)) asked.delete(k);
    if (again) {
      again = false;
      schedule(0);
    } else scheduleNext();
  }
}

/** Keeps what a read counted (the oldest beyond MAX_KEPT go), and the
 * explorer draws again: a summary newer than a status it had replaces it. */
function keep(m: string, got: readonly Summary[]) {
  const at = Date.now();
  const repos: Record<string, RepoSummary> = { ...useSummaries.getState().repos };
  for (const s of got) {
    if (typeof s?.repo !== 'string') continue;
    const k = repoKey(m, s.repo);
    delete repos[k];
    repos[k] = { ...s, at };
  }
  const keys = Object.keys(repos);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_KEPT))) delete repos[k];
  useSummaries.setState({ repos });
  if (got.length) serviceRegistry.peek(FileDecorationsService)?.refresh();
}

/** How a summary shows in the explorer, as a folder with these changes
 * inside: a conflict, a change (staged or not), untracked files; none for
 * a clean repository or one that could not be counted. */
export function markOfSummary(s: Summary): 'conflict' | 'modified' | 'untracked' | undefined {
  if (s.error) return undefined;
  if (s.conflicted > 0) return 'conflict';
  if (s.staged > 0 || s.unstaged > 0) return 'modified';
  if (s.untracked > 0) return 'untracked';
  return undefined;
}

/** Forgets every summary and what was asked (forgetRepos, tests). */
export function forgetSummaries() {
  running?.abort();
  asked.clear();
  unsupported.clear();
  useSummaries.setState({ repos: {} });
}
onForgetRepos(forgetSummaries);

onGitExternalActivity((m, path) => {
  if (path) nudgeSummariesPath(m, path);
  else nudgeSummariesMachine(m);
});

onAgentActivity((m, ev) => {
  if (ev.agent_status !== 'done' && ev.agent_status !== 'blocked') return;
  const r = ev.terminal ? useTerms.getState().machines[m]?.terminals?.[ev.terminal] : undefined;
  const dir = r ? directoryOf(r) : undefined;
  if (dir) nudgeSummariesPath(m, dir);
  else nudgeSummariesMachine(m);
});

function summaryMoment(r: TerminalRecord): string {
  const fg = r.foreground as { pid?: unknown; name?: unknown } | null | undefined;
  const st = r.status as { state?: unknown } | null | undefined;
  return JSON.stringify([fg?.pid, fg?.name, r.state, r.agent_status, r.turn, st?.state]);
}

let summaryMoments = new Map<string, string>();
useTerms.subscribe((s, prev) => {
  if (s.machines === prev.machines) return;
  const next = new Map<string, string>();
  for (const [m, mt] of Object.entries(s.machines)) {
    for (const r of Object.values(mt.terminals ?? {})) {
      const key = `${m}\u0000${r.address}`;
      const now = summaryMoment(r);
      next.set(key, now);
      const was = summaryMoments.get(key);
      if (was === undefined || was === now) continue;
      const dir = directoryOf(r);
      if (dir) nudgeSummariesPath(m, dir);
    }
  }
  summaryMoments = next;
});

if (typeof document !== 'undefined')
  document.addEventListener('visibilitychange', () => {
    if (visible()) scheduleNext();
  });

if (typeof window !== 'undefined')
  window.addEventListener('focus', () => {
    if (!visible() || !want.m || !want.repos.length) return;
    const now = Date.now();
    let hit = false;
    for (const r of want.repos) {
      const k = repoKey(want.m, r);
      const at = asked.get(k);
      if (at !== undefined && now - at >= 5_000) {
        asked.delete(k);
        hit = true;
      }
    }
    if (hit) schedule(NUDGE_MS);
  });
