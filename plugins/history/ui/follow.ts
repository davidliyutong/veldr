// @state history-preludes | Window, machine, terminal address and snapshot identity | program replacement, list refresh or connection change | keep shown bytes until a fresh list decides | clear on capture disablement, plugin disposal or explicit removal | Terminal scrollback before the running shell
// @state-input history-snapshots | Captures rotate or move between generations
// @state-input plugin-activation | Deactivation ends all requests and drops the displayed bytes
// Only the snapshot identity survives rotation from current to previous.
// The list and outstanding work belong to one connection.

import { intervalSeconds } from '../shared/contract.ts';
import { useEffect } from 'react';
import { locale, t } from '@host/i18n';
import { builtinDefaults, useSettings, type SettingState } from '@host/settings';
import { setPrelude } from '@workspace/terminal/preludes';

import { useTerms } from '@host/terminals';
import * as L from '@host/layout';
import { isLive, runningProgram, type RunningProgram, type TerminalRecord } from '@workspace/terminal/protocol';
import {
  adoptHistory,
  HistoryError,
  listHistory,
  readHistory,
  type Generation,
  type HistoryEntry,
  type HistoryBytes,
  type HistorySnapshot,
} from './api';
import { ClientCode } from '@host/http';

/** The setting that has a machine keep snapshots. */
export const CAPTURE = 'history.capture';
/** Lists of a machine's snapshots are read at least this far apart. */
export const LIST_GAP_MS = 5000;
/** A list asked for waits this long for the changes that come with the
 * one that asked (a core that started again restarts every terminal). */
export const LIST_SETTLE_MS = 250;
/** The setting of the seconds between a machine's captures. */
export const INTERVAL = 'history.interval';
/** How often the list is read again for a choice that waits for a capture. */
export const CAPTURE_WAITS = 3;
/** A failed list, read or adoption is tried again this long after its
 * first failure, twice as long after each next one, at most RETRY_MAX_MS. */
export const RETRY_MIN_MS = 2000;
export const RETRY_MAX_MS = 60_000;
/** Maximum concurrent snapshot reads / adoptions per machine so a restart
 * with many terminals does not burst-fetch every snapshot simultaneously. */
export const MAX_CONCURRENT_READS = 4;
export const MAX_CONCURRENT_ADOPTIONS = 4;

/** How long the nth failure in a row waits before the next try. */
export const retryAfter = (failures: number): number => Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.max(0, failures - 1));

/** The seconds between machine m's captures (history.interval). */
export function intervalOf(m: string, values: Record<string, SettingState> = useSettings.getState().values): number {
  const s = values[INTERVAL];
  const v = s?.machines?.[m] ?? s?.value ?? builtinDefaults[INTERVAL];
  return typeof v === 'number' && Number.isFinite(v)
    ? Math.min(Math.max(v, intervalSeconds.min), intervalSeconds.max)
    : intervalSeconds.default;
}

/** Whether machine m keeps snapshots: its own value of history.capture,
 * else the user's. */
export function captureOn(m: string, values: Record<string, SettingState> = useSettings.getState().values): boolean {
  const s = values[CAPTURE];
  const v = s?.machines?.[m] ?? s?.value ?? builtinDefaults[CAPTURE];
  return v === true;
}

/** A snapshot to show above a terminal: of the terminal itself or of the
 * one it replaced, and which generation. */
export interface Choice {
  terminal: string;
  generation: Generation;
  snapshot: HistorySnapshot;
}

export type SnapshotId = Pick<HistorySnapshot, 'pid' | 'at'>;

/** Which snapshot holds what a terminal's leaf showed before, if any:
 *
 * - its own terminal's newest generation of another program than the one
 *   running, when the core gave it a new one: the previous generation, or
 *   the current one while the machine has not yet captured the new program
 *   (it makes the current one previous then); but none where the terminal
 *   core showed the old screen above the new shell itself. The terminal's
 *   record does not tell (the core clears a kept terminal's reason when it
 *   is live again), its snapshots do: once the machine captured the new
 *   program, its current generation says whether the core's line was there
 *   (`restored`); until then, the core's restore_screen is the best guess
 *   (it restores nothing after a power loss), and the next capture decides:
 *   the prelude comes or goes with the pane's next attach. Neither counts
 *   for `adopted`, a snapshot the page moved to the terminal from the one
 *   it took the place of (adoptHistory): the core never shows another
 *   terminal's screen;
 * - else, for a leaf whose terminal took the place of another (`before`),
 *   that one's current generation, or its previous one when it has none.
 *   The core never shows another terminal's screen, so restore_screen
 *   does not matter here. */
export function chooseSnapshot(
  leaf: L.TerminalLeaf,
  record: TerminalRecord | undefined,
  entries: ReadonlyMap<string, HistoryEntry>,
  restoreScreen: boolean,
  adopted?: SnapshotId,
): Choice | undefined {
  const own = ownBefore(leaf, record, entries);
  if (own) {
    const { snapshot } = own;
    const moved = !!adopted && snapshot.pid === adopted.pid && snapshot.at === adopted.at;
    if (!moved && (own.captured ? own.restored : restoreScreen)) return undefined;
    return { terminal: leaf.terminal, generation: own.generation, snapshot };
  }
  const before = leaf.before;
  if (!L.isAddress(before) || before === leaf.terminal) return undefined;
  const e = entries.get(before);
  if (e && e.at > 0) return { terminal: before, generation: 'current', snapshot: e };
  if (e?.previous) return { terminal: before, generation: 'previous', snapshot: e.previous };
  return undefined;
}

/** A leaf's own terminal's generation of another program than the one
 * running, and whether the machine captured the running one already. */
function ownBefore(leaf: L.TerminalLeaf, record: TerminalRecord | undefined, entries: ReadonlyMap<string, HistoryEntry>) {
  const entry = entries.get(leaf.terminal);
  if (!entry || !record || !isLive(record) || typeof record.pid !== 'number') return;
  const current = entry.at > 0;
  if (current && entry.pid !== record.pid) return { generation: 'current' as const, snapshot: entry, captured: false };
  if (entry.previous && entry.previous.pid !== record.pid)
    return { generation: 'previous' as const, snapshot: entry.previous, captured: current, restored: entry.restored };
}

/** Whether a leaf's choice of its own terminal's snapshot waits for the
 * machine to capture the program running (chooseSnapshot). */
export function awaitsCapture(
  leaf: L.TerminalLeaf,
  record: TerminalRecord | undefined,
  entries: ReadonlyMap<string, HistoryEntry>,
): boolean {
  const own = ownBefore(leaf, record, entries);
  return own !== undefined && !own.captured;
}

/** When a snapshot was taken, as the user's locale writes a time. */
export function savedAt(at: number): string {
  return new Date(at).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
}

/** The line below a snapshot shown above a terminal. */
export const noteOf = (at: number): string => t('history.note', { time: savedAt(at) });

type Timer = ReturnType<typeof setTimeout>;
type Listing = { phase: 'idle' | 'deferred' } | { phase: 'scheduled'; at: number; timer: Timer } | { phase: 'loading'; again: boolean };

type Transfer = { phase: 'pending' } | { phase: 'backoff'; timer: Timer } | { phase: 'due'; failures: number };
type Read = Transfer | { phase: 'refused' } | { phase: 'saved'; data: HistoryBytes };
type Adoption = { from: string } & (Transfer | { phase: 'done'; moved?: SnapshotId });

interface Display {
  shown: Map<string, string>;
}
interface Paused extends Display {
  phase: 'paused';
  reads: ReadonlyMap<string, Extract<Read, { phase: 'saved' }>>;
  adoptions: ReadonlyMap<string, Extract<Adoption, { phase: 'done' }>>;
}
interface Watched extends Display {
  reads: Map<string, Read>;
  adoptions: Map<string, Adoption>;

  phase: 'active';
  ac: AbortController;
  programs: Map<string, RunningProgram>;
  list?: { entries: Map<string, HistoryEntry>; restoreScreen: boolean };
  listing: Listing;
  listedAt: number;
  listFailures: number;
  waitTimer?: Timer;
  waits: number;
}

const watched = new Map<string, Watched | Paused>();

let starts = 0;
let stopFollowing: (() => void) | undefined;

const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

/** Codes of failures a later try may not have: the machine away or busy,
 * the network, a reply not understood, the hub's own failure. */
const TRANSIENT: ReadonlySet<string> = new Set([ClientCode.Network, 'offline', 'busy', 'timeout', 'transport', 'bad_reply', 'failed']);

/** Whether a failure is the machine's or the network's for the moment,
 * as opposed to a malformed request, a missing snapshot or a size limit. */
function transient(e: unknown): boolean {
  if (!(e instanceof HistoryError)) return true;
  return TRANSIENT.has(e.code) || /^http_(5\d\d|408|429)$/.test(e.code);
}

function livePrograms(terminals: Record<string, TerminalRecord>) {
  const programs = new Map<string, RunningProgram>();
  for (const r of Object.values(terminals)) {
    const program = runningProgram(r);
    if (program) programs.set(r.address, program);
  }
  return programs;
}

// A new child in the foreground does not replace the terminal's shell.
function newPrograms(was: Map<string, RunningProgram>, now: Map<string, RunningProgram>): boolean {
  for (const [address, program] of now) {
    const prior = was.get(address);
    if (prior?.pid !== program.pid || prior.started !== program.started) return true;
  }
  return false;
}

function terminalLeaves(layout: L.Layout): L.TerminalLeaf[] {
  return layout.workspaces.flatMap((ws) => ws.tabs.flatMap((tab) => L.leavesOf(tab.root).filter(L.isTerminalLeaf)));
}

/** A snapshot's identity: its terminal, program and time, whichever
 * generation the machine keeps it as now; one the page moved to another
 * terminal keeps the one of the terminal it came from, whose bytes it has. */
function snapshotKey(w: Watched, c: Choice): string {
  const a = w.adoptions.get(c.terminal);
  const from = a?.phase === 'done' && a.moved && a.moved.pid === c.snapshot.pid && a.moved.at === c.snapshot.at ? a.from : c.terminal;
  return `${from}\n${c.snapshot.pid}\n${c.snapshot.at}`;
}

// Normal refreshes coalesce within a listing gap. A failed request has
// one backoff timer, replaced if a new program needs an earlier refresh.
function askList(m: string, w: Watched, delay?: number) {
  const current = w.listing;
  if (w.ac.signal.aborted) return;
  if (current.phase === 'loading') {
    current.again = true;
    return;
  }
  const now = Date.now();
  const wait = delay ?? Math.max(LIST_SETTLE_MS, w.listedAt + LIST_GAP_MS - now);
  const at = now + wait;
  if (current.phase === 'scheduled') {
    if (current.at <= at) return;
    clearTimeout(current.timer);
  }
  if (hidden()) {
    w.listing = { phase: 'deferred' };
    return;
  }
  w.listing = { phase: 'scheduled', at, timer: setTimeout(() => void readList(m, w), wait) };
}

async function readList(m: string, w: Watched) {
  const { signal } = w.ac;
  if (signal.aborted) return;
  if (hidden()) {
    w.listing = { phase: 'deferred' };
    return;
  }
  const request: Listing = { phase: 'loading', again: false };
  w.listing = request;
  w.listedAt = Date.now();
  try {
    const { terminals, restoreScreen } = await listHistory(m, signal);
    if (signal.aborted) return;
    w.list = { entries: new Map(terminals.map((e) => [e.terminal, e])), restoreScreen };
    w.listFailures = 0;
    for (const [key, read] of w.reads) if (read.phase === 'refused') w.reads.delete(key);
  } catch {
    if (signal.aborted) return;
    w.listFailures++;
  }
  w.listing = { phase: 'idle' };
  if (w.listFailures) askList(m, w, retryAfter(w.listFailures));
  if (request.again) askList(m, w);
  apply(m, w);
}

function hide(m: string, w: Display, address: string) {
  if (w.shown.delete(address)) setPrelude(m, address, undefined);
}

function pending(states: Iterable<Read | Adoption>) {
  let count = 0;
  for (const state of states) if (state.phase === 'pending') count++;
  return count;
}

function backoff(m: string, w: Watched, failures: number, resume: (next: Transfer) => void): Transfer {
  const timer = setTimeout(() => {
    if (w.ac.signal.aborted) return;
    resume({ phase: 'due', failures });
    apply(m, w);
  }, retryAfter(failures));
  return { phase: 'backoff', timer };
}

// One slot follows one snapshot across list refreshes. A refusal waits
// for a new list. Only transport failures schedule a retry.
async function read(m: string, w: Watched, c: Choice, key: string, failures: number) {
  const { signal } = w.ac;
  if (signal.aborted) return;
  w.reads.set(key, { phase: 'pending' });
  try {
    const data = await readHistory(m, c.terminal, c.generation, signal);
    if (signal.aborted) return;
    if (data.pid === c.snapshot.pid && data.at === c.snapshot.at) w.reads.set(key, { phase: 'saved', data });
    else {
      w.reads.set(key, { phase: 'refused' });
      askList(m, w);
    }
  } catch (e) {
    if (signal.aborted) return;
    w.reads.set(key, transient(e) ? backoff(m, w, failures + 1, (next) => w.reads.set(key, next)) : { phase: 'refused' });
    if (e instanceof HistoryError && e.code === 'not_found') askList(m, w);
  }
  apply(m, w);
}

// Moving consumes the source on the machine. Wait for its bytes before
// starting, and keep the original cache key when the snapshot changes address.
async function adopt(m: string, w: Watched, from: string, to: string, newest: SnapshotId, failures: number) {
  const { signal } = w.ac;
  if (signal.aborted) return;
  const request: Adoption = { from, phase: 'pending' };
  w.adoptions.set(to, request);
  try {
    const moved = await adoptHistory(m, from, to, signal);
    if (signal.aborted || w.adoptions.get(to) !== request) return;
    w.adoptions.set(to, { from, phase: 'done', moved: moved ? { pid: newest.pid, at: newest.at } : undefined });
    askList(m, w);
  } catch (e) {
    if (signal.aborted || w.adoptions.get(to) !== request) return;
    const state = transient(e) ? backoff(m, w, failures + 1, (next) => w.adoptions.set(to, { from, ...next })) : { phase: 'done' as const };
    w.adoptions.set(to, { from, ...state });
  }
  apply(m, w);
}

function show(m: string, w: Watched, address: string, key: string, c: Choice, saved: HistoryBytes) {
  const grid = saved.cols && saved.rows ? saved : c.snapshot;
  w.shown.set(address, key);
  setPrelude(m, address, saved.bytes, noteOf(c.snapshot.at), { cols: grid.cols, rows: grid.rows });
}

// Keep shown history when the machine's snapshot is incomplete. A change
// of layout alone never retires an in-flight request before it releases its slot.
function apply(m: string, w: Watched) {
  const mt = useTerms.getState().machines[m];
  if (!w.list || !mt?.layout || mt.backend?.phase !== 'ready' || w.ac.signal.aborted) return;
  const { entries, restoreScreen } = w.list;
  const keep = new Set<string>();
  const keys = new Set<string>();
  let waiting = false;
  let reading = pending(w.reads.values());
  let adopting = pending(w.adoptions.values());
  for (const leaf of terminalLeaves(mt.layout)) {
    if (w.ac.signal.aborted) return;
    const { terminal: to, before: from } = leaf;
    const record = mt.terminals[to];
    const shown = w.shown.get(to);
    keep.add(to);
    if (!record) {
      if (shown) keys.add(shown);
      continue;
    }
    const prior = w.adoptions.get(to);
    const choice = chooseSnapshot(leaf, record, entries, restoreScreen, prior?.phase === 'done' ? prior.moved : undefined);
    waiting ||= awaitsCapture(leaf, record, entries);
    if (!choice) hide(m, w, to);
    else {
      const key = snapshotKey(w, choice);
      keys.add(key);
      if (shown !== key) {
        const value = w.reads.get(key);
        if (value?.phase === 'saved') show(m, w, to, key, choice, value.data);
        else if (value?.phase === 'refused' || value?.phase === 'backoff') hide(m, w, to);
        else {
          if ((!value || value.phase === 'due') && reading < MAX_CONCURRENT_READS) {
            reading++;
            void read(m, w, choice, key, value?.failures ?? 0);
          }
          continue;
        }
      }
    }
    if (adopting >= MAX_CONCURRENT_ADOPTIONS || !L.isAddress(from) || from === to || !isLive(record)) continue;
    if (prior?.phase === 'pending' || (prior?.from === from && prior.phase !== 'due')) continue;
    const source = entries.get(from);
    const newest = source && source.at > 0 ? source : source?.previous;
    if (!newest) continue;
    if (prior?.phase === 'backoff') clearTimeout(prior.timer);
    adopting++;
    void adopt(m, w, from, to, newest, prior?.from === from && prior.phase === 'due' ? prior.failures : 0);
  }
  if (w.ac.signal.aborted) return;
  awaitCapture(m, w, waiting);
  for (const address of w.shown.keys()) if (!keep.has(address)) hide(m, w, address);
  for (const [key, state] of w.reads) {
    if (keys.has(key) || state.phase === 'pending') continue;
    if (state.phase === 'backoff') clearTimeout(state.timer);
    w.reads.delete(key);
  }
  for (const [to, state] of w.adoptions) {
    if (keep.has(to) || state.phase === 'pending') continue;
    if (state.phase === 'backoff') clearTimeout(state.timer);
    w.adoptions.delete(to);
  }
}

/** While a choice waits for the machine to capture a terminal's program,
 * asks for the list again one capture interval (and a list's gap) later,
 * at most CAPTURE_WAITS times. */
function awaitCapture(m: string, w: Watched, waiting: boolean) {
  if (!waiting) {
    clearTimeout(w.waitTimer);
    w.waitTimer = undefined;
    return;
  }
  if (w.waitTimer !== undefined || w.waits >= CAPTURE_WAITS) return;
  w.waits++;
  w.waitTimer = setTimeout(
    () => {
      w.waitTimer = undefined;
      if (watched.get(m) === w) askList(m, w);
    },
    intervalOf(m) * 1000 + LIST_GAP_MS,
  );
}

// Retain only completed work. A fresh connection has no usable list until
// its first own response, even when an earlier list contained the same PIDs.
function pause(w: Watched): Paused {
  w.ac.abort();
  if (w.listing.phase === 'scheduled') clearTimeout(w.listing.timer);
  clearTimeout(w.waitTimer);
  const reads = new Map<string, Extract<Read, { phase: 'saved' }>>();
  const adoptions = new Map<string, Extract<Adoption, { phase: 'done' }>>();
  for (const [key, state] of w.reads) {
    if (state.phase === 'backoff') clearTimeout(state.timer);
    if (state.phase === 'saved') reads.set(key, state);
  }
  for (const [to, state] of w.adoptions) {
    if (state.phase === 'backoff') clearTimeout(state.timer);
    if (state.phase === 'done') adoptions.set(to, state);
  }
  return { phase: 'paused', reads, shown: w.shown, adoptions };
}

function resume(m: string, programs: Map<string, RunningProgram>, previous?: Paused, listedAt = 0) {
  const w: Watched = {
    phase: 'active',
    ac: new AbortController(),
    programs,
    listedAt,
    listing: { phase: 'idle' },
    listFailures: 0,
    waits: 0,
    shown: previous?.shown ?? new Map(),
    reads: new Map(previous?.reads),
    adoptions: new Map(previous?.adoptions),
  };
  watched.set(m, w);
  askList(m, w);
}

function forget(m: string) {
  const w = watched.get(m);
  if (!w) return;
  watched.delete(m);
  if (w.phase === 'active') pause(w);
  for (const address of w.shown.keys()) hide(m, w, address);
}

function sync() {
  const machines = useTerms.getState().machines;
  const values = useSettings.getState().values;
  for (const m of watched.keys()) if (!machines[m] || !captureOn(m, values)) forget(m);
  for (const [m, mt] of Object.entries(machines)) {
    if (!captureOn(m, values)) continue;
    const w = watched.get(m);
    if (mt.backend?.phase !== 'ready') {
      if (w?.phase === 'active') watched.set(m, pause(w));
      continue;
    }
    const programs = livePrograms(mt.terminals);
    if (!w || w.phase === 'paused') {
      resume(m, programs, w);
      continue;
    }
    if (newPrograms(w.programs, programs)) {
      w.waits = 0;
      askList(m, w);
    }
    w.programs = programs;
    apply(m, w);
  }
}

function visibility() {
  if (hidden()) return;
  for (const [m, w] of watched) if (w.phase === 'active' && w.listing.phase === 'deferred') askList(m, w);
}

/** Starts following (the plugin is on); returns what stops it, which
 * takes every prelude it gave away. Started again while it runs, it is
 * counted: it stops once each start was stopped. */
export function startHistory(): () => void {
  if (starts++ === 0) {
    const offTerms = useTerms.subscribe((s, prev) => s.machines !== prev.machines && sync());
    const offSettings = useSettings.subscribe((s, prev) => s.values !== prev.values && sync());
    document.addEventListener('visibilitychange', visibility);
    stopFollowing = () => {
      offTerms();
      offSettings();
      document.removeEventListener('visibilitychange', visibility);
      for (const m of [...watched.keys()]) forget(m);
    };
    sync();
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    if (--starts === 0) {
      stopFollowing?.();
      stopFollowing = undefined;
    }
  };
}

/** The snapshots of machine m were removed: the preludes made of them go
 * now, and the list is read again. */
export function historyCleared(m: string) {
  const w = watched.get(m);
  if (!w) return;
  forget(m);
  // Clearing can notify a pane synchronously. Keep any replacement watch.
  if (w.phase === 'paused' || !starts || watched.has(m) || !captureOn(m)) return;
  const mt = useTerms.getState().machines[m];
  if (mt?.backend?.phase === 'ready') resume(m, livePrograms(mt.terminals), undefined, w.listedAt);
}

/** What follows the snapshots while the plugin is on: mounted with its
 * status bar items, it draws nothing. */
export function HistoryFollower() {
  useEffect(() => startHistory(), []);
  return null;
}
