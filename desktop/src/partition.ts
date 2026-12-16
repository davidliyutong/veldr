// Only an explicit, committed removal authorizes cleanup. Capture the
// directory before any asynchronous checks, and verify it at each use.
import { lstatSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { HUB_DIR_PREFIX } from './origin';
import { PROFILE_DIR_PREFIX, isValidHubId, isValidProfileId } from './policy';

function identity(path: string) {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (stat.isDirectory() && stat.ino) return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
  } catch {
    // Missing and unreadable paths both lack evidence for cleanup.
  }
  return undefined;
}

export function capturePartition(root: string, kind: 'hub' | 'profile', id: string) {
  if (!root || !(kind === 'hub' ? isValidHubId(id) : isValidProfileId(id))) return undefined;
  const parent = resolve(join(root, 'Partitions'));
  const target = resolve(parent, (kind === 'hub' ? HUB_DIR_PREFIX : PROFILE_DIR_PREFIX) + id);
  if (!target.startsWith(parent + sep)) return undefined;
  const base = identity(parent);
  if (!base) return undefined;
  const original = identity(target);
  if (!original) return undefined;
  const current = () => identity(parent) === base && identity(target) === original;
  return {
    current,
    remove(): boolean {
      if (!current()) return false;
      try {
        rmSync(target, { recursive: true, force: true });
        return true;
      } catch {
        return false;
      }
    },
  };
}
