// The folders workspaces were made in, per machine, newest first, and the
// machine the last one was made on: the New Workspace dialog offers the
// folders under its folder field (PathInput's recent folders, each of which
// can be removed there) and chooses that machine first. Kept in this browser
// (lib/persistentState.ts): at most MAX_RECENT_DIRS folders a machine, and
// only for machines the hub still has, checked whenever they are written.

import { readPersistent, writePersistent } from '../lib/persistentState';
import { useStore } from './store';

const DIRS_KEY = 'workspace.recentDirs';
const MACHINE_KEY = 'workspace.lastMachine';
/** At most this many folders are kept for a machine. */
export const MAX_RECENT_DIRS = 10;

type Recent = Record<string, string[]>;

function readAll(): Recent {
  const raw = readPersistent<unknown>(DIRS_KEY, {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Recent = {};
  for (const [m, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    const dirs = list.filter((d): d is string => typeof d === 'string' && d !== '').slice(0, MAX_RECENT_DIRS);
    if (dirs.length) out[m] = dirs;
  }
  return out;
}

/** Writes the folders, without those of machines the hub no longer has
 * (none dropped while it has told no machines yet). */
function writeAll(all: Recent) {
  const known = useStore.getState().machines;
  const kept = Object.keys(known).length ? Object.fromEntries(Object.entries(all).filter(([m]) => m in known)) : all;
  writePersistent(DIRS_KEY, Object.keys(kept).length ? kept : undefined);
}

/** The folders workspaces of machine m were made in, newest first. */
export function recentDirs(m: string): string[] {
  return readAll()[m] ?? [];
}

/** Remembers that a workspace of machine m was made in dir (an absolute
 * folder): first in its list, once. */
export function rememberDir(m: string, dir: string) {
  if (!dir) return;
  const all = readAll();
  all[m] = [dir, ...(all[m] ?? []).filter((d) => d !== dir)].slice(0, MAX_RECENT_DIRS);
  writeAll(all);
}

/** Removes a folder from machine m's list. */
export function forgetDir(m: string, dir: string) {
  const all = readAll();
  if (!all[m]?.includes(dir)) return;
  all[m] = all[m].filter((d) => d !== dir);
  if (!all[m].length) delete all[m];
  writeAll(all);
}

/** The machine the last workspace was made on, when it is still one a
 * workspace can be made on (connected, not refused by the hub). */
export function lastWorkspaceMachine(): string | undefined {
  const m = readPersistent<unknown>(MACHINE_KEY, null);
  const st = typeof m === 'string' ? useStore.getState().machines[m] : undefined;
  return st && !st.code && st.status === 'ready' ? st.id : undefined;
}

/** Remembers the machine a workspace was made on. */
export function rememberWorkspaceMachine(m: string) {
  writePersistent(MACHINE_KEY, m);
}
