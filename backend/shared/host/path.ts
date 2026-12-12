// Executable lookup on PATH (POSIX semantics with Windows fallback so
// Layer 1 modules stay cross-platform and Node-safe).
import { accessSync, constants, statSync } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join, posix } from 'node:path';

export interface LookPathOptions {
  /** Additional absolute directories searched after PATH entries. */
  extraDirs?: readonly string[];
}

const WIN32 = process.platform === 'win32';
const isAbs = (p: string): boolean => (WIN32 ? isAbsolute(p) : posix.isAbsolute(p));
const joinPath = (dir: string, name: string): string => (WIN32 ? join(dir, name) : posix.join(dir, name));
const hasSeparator = (name: string): boolean => name.includes('/') || (WIN32 && name.includes('\\'));

/** Whether p is a regular file the current user may execute (following
 * symlinks). */
export async function isExecutable(p: string): Promise<boolean> {
  try {
    const st = await stat(p);
    if (!st.isFile()) return false;
    if (WIN32) {
      await access(p, constants.F_OK);
      return true;
    }
    if ((st.mode & 0o111) === 0) return false;
    await access(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Synchronous counterpart to isExecutable. */
export function isExecutableSync(p: string): boolean {
  try {
    const st = statSync(p);
    if (!st.isFile()) return false;
    if (WIN32) {
      accessSync(p, constants.F_OK);
      return true;
    }
    if ((st.mode & 0o111) === 0) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolves a program in PATH's absolute directories (plus any absolute
 * extraDirs): a name containing a path separator is accepted only if it is
 * an absolute path to an executable file; non-absolute PATH entries are
 * skipped. Returns the executable's absolute path, or null when not found. */
export async function lookPath(name: string, pathStr = process.env.PATH ?? '', opts?: LookPathOptions): Promise<string | null> {
  if (!name || name === '.' || name === '..' || name.includes('\0')) return null;
  if (hasSeparator(name)) return isAbs(name) && (await isExecutable(name)) ? name : null;
  for (const dir of pathStr.split(delimiter)) {
    if (!dir || !isAbs(dir)) continue;
    const candidate = joinPath(dir, name);
    if (await isExecutable(candidate)) return candidate;
  }
  if (opts?.extraDirs) {
    for (const dir of opts.extraDirs) {
      if (!dir || !isAbs(dir)) continue;
      const candidate = joinPath(dir, name);
      if (await isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

/** Synchronous counterpart to lookPath. */
export function lookPathSync(name: string, pathStr = process.env.PATH ?? '', opts?: LookPathOptions): string | null {
  if (!name || name === '.' || name === '..' || name.includes('\0')) return null;
  if (hasSeparator(name)) return isAbs(name) && isExecutableSync(name) ? name : null;
  for (const dir of pathStr.split(delimiter)) {
    if (!dir || !isAbs(dir)) continue;
    const candidate = joinPath(dir, name);
    if (isExecutableSync(candidate)) return candidate;
  }
  if (opts?.extraDirs) {
    for (const dir of opts.extraDirs) {
      if (!dir || !isAbs(dir)) continue;
      const candidate = joinPath(dir, name);
      if (isExecutableSync(candidate)) return candidate;
    }
  }
  return null;
}
