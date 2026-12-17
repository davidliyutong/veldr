// The managed config's folders on the hub's disk, followed by the hub
// itself (docs/features/47-agent-collab.md, "the managed config is edited as
// files"): a save of a file there makes a version whether or not a page
// shows the panel. Each directory of the four folders (skills/, agents/,
// rules/, mcp/ and those under them) is watched on its own, which every
// platform's fs.watch does alike (a recursive watch is not on every one);
// the set is read again after each change, so a folder made later is
// followed too.
import * as fs from 'node:fs';
import { join } from 'node:path';
import { WatchScope } from '../../../backend/shared/lib/watch-scheduler.ts';
import { ALLOWED_CONFIG_CATEGORIES } from '../shared/managedConfig.ts';

/** How long the folders must be still after a change before it counts: an
 * editor's save may write more than once (a temporary file renamed into
 * place). */
export const CONFIG_SETTLE_MS = 500;

/** The most directories followed: the configuration holds at most 256
 * files (managedConfig.ts), and a deeper tree than this is no
 * configuration. */
const MAX_DIRS = 128;

/** Starts following a repository's folders; the returned function stops. */
export type ConfigWatch = (dir: string, onChange: () => void) => () => void;

/** The directories of the four folders under dir that exist, the folders
 * first (none under .git: a folder of the four holds none). */
function foldersOf(dir: string): string[] {
  const out: string[] = [dir];
  const walk = (abs: string) => {
    if (out.length >= MAX_DIRS) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    out.push(abs);
    for (const e of entries) if (e.isDirectory() && e.name !== '.git') walk(join(abs, e.name));
  };
  for (const root of ALLOWED_CONFIG_CATEGORIES) walk(join(dir, root));
  return out.slice(0, MAX_DIRS);
}

/** Follows the four folders of the repository dir (made when absent, 0700,
 * as the repository is): onChange once they have been still CONFIG_SETTLE_MS
 * after a change. Throws when the platform refuses to watch dir itself. */
export const watchConfigFolders: ConfigWatch = (dir, onChange) => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const scope = new WatchScope();
  const watchers = new Map<string, () => void>();
  const settle = scope.debounce(
    () => {
      follow();
      onChange();
    },
    { delayMs: CONFIG_SETTLE_MS, unref: true },
  );
  const watch = (abs: string) => {
    const w = fs.watch(
      abs,
      { persistent: false },
      scope.guard((_event, name) => {
        // The repository's own files (.git) and those beside the folders are
        // no part of a version.
        if (abs === dir && name !== null && !(ALLOWED_CONFIG_CATEGORIES as readonly string[]).includes(String(name))) return;
        settle.trigger();
      }),
    );
    const dispose = scope.addDisposer(() => w.close());
    if (!dispose) return;
    w.on(
      'error',
      scope.guard(() => {
        watchers.delete(abs);
        dispose();
      }),
    );
    watchers.set(abs, dispose);
  };
  /** Watches the directories there are now, and no more those that are
   * gone. */
  const follow = () => {
    if (!scope.active) return;
    const now = new Set(foldersOf(dir));
    for (const [abs, dispose] of watchers) {
      if (now.has(abs)) continue;
      watchers.delete(abs);
      dispose();
    }
    for (const abs of now) {
      if (watchers.has(abs)) continue;
      try {
        watch(abs);
      } catch (e) {
        // The repository's own directory must be followed; a folder that
        // went away meanwhile is followed once it is back.
        if (abs === dir) throw e;
      }
    }
  };
  try {
    follow();
  } catch (e) {
    scope.close();
    throw e;
  }
  return () => {
    watchers.clear();
    scope.close();
  };
};
