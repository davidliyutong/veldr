// The folders workspaces were made in, per machine, newest first, and the
// machine the last one was made on: the New Workspace dialog offers the
// folders under its folder field (PathInput's recent folders, each of which
// can be removed there) and chooses that machine first. Kept in this browser
// (lib/persistentState.ts): at most MAX_RECENT_DIRS folders a machine, and
// only for machines the hub still has, checked whenever they are written.

import { readPersistent, writePersistent } from '@workspace/ui/persistentState';
import { machinePreferences } from './machinePreferences';
import { useStore } from './store';

const MACHINE_KEY = 'workspace.lastMachine';
/** At most this many folders are kept for a machine. */
export const MAX_RECENT_DIRS = 10;

const folders = machinePreferences('workspace.recentDirs', (list) =>
  Array.isArray(list) ? list.filter((d): d is string => typeof d === 'string' && !!d).slice(0, MAX_RECENT_DIRS) : [],
);

/** The folders workspaces of machine m were made in, newest first. */
export const recentDirs = folders.get;

/** Remembers that a workspace of machine m was made in dir (an absolute
 * folder): first in its list, once. */
export function rememberDir(m: string, dir: string) {
  if (dir) folders.update(m, (old) => [dir, ...old.filter((d) => d !== dir)].slice(0, MAX_RECENT_DIRS));
}

/** Removes a folder from machine m's list. */
export function forgetDir(m: string, dir: string) {
  folders.update(m, (old) => {
    const kept = old.filter((d) => d !== dir);
    return kept.length ? kept : undefined;
  });
}

/** The machine the last workspace was made on, when it is still one a
 * workspace can be made on (connected, not refused by the hub). */
export function lastWorkspaceMachine(): string | undefined {
  const m = readPersistent(MACHINE_KEY, null);
  const st = typeof m === 'string' ? useStore.getState().machines[m] : undefined;
  return st && !st.code && st.status === 'ready' ? st.id : undefined;
}

/** Remembers the machine a workspace was made on. */
export function rememberWorkspaceMachine(m: string) {
  writePersistent(MACHINE_KEY, m);
}
