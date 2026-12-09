// Temporary directories of the tests, removed when the test run ends: the
// run's preload (preload.ts, named by bunfig.toml) removes everything
// tempDir made and removeAtEnd was given after the last test file ran, so a
// directory that a test file's tests or a helper's callers share stays while
// they run. A run that is killed leaves them behind.
import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const made = new Set<string>();

/** A new directory named prefix and six random characters in the system's
 * temporary directory (in the directory an absolute prefix names),
 * removed when the test run ends. */
export function tempDir(prefix: string): string {
  return removeAtEnd(mkdtempSync(isAbsolute(prefix) ? prefix : join(tmpdir(), prefix)));
}

/** Has path (a file or a directory a test made) removed when the test run
 * ends; path. */
export function removeAtEnd(path: string): string {
  made.add(path);
  return path;
}

/** Lets the owner change every directory under path, so that what a test
 * left read-only can be removed. */
function writable(path: string): void {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return;
  chmodSync(path, 0o700);
  for (const name of readdirSync(path)) writable(join(path, name));
}

/** Removes everything tempDir made and removeAtEnd was given; what cannot be
 * removed stays. */
export function removeTempDirs(): void {
  for (const path of made) {
    try {
      rmSync(path, { recursive: true, force: true });
    } catch {
      try {
        writable(path);
        rmSync(path, { recursive: true, force: true });
      } catch {
        // Another user's file, or one the system holds: it stays.
      }
    }
  }
  made.clear();
}
