// Shared filesystem, digest, and CLI exit helpers for backend/scripts/*.ts.
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, linkSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Returns the lowercase hex SHA-256 digest of bytes or UTF-8 text. */
export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Allocates a unique sibling temporary path for atomic rename onto targetPath. */
export function tempSiblingPath(targetPath: string): string {
  return `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
}

/** Replaces path with data through a sibling temporary file and atomic rename. */
export function writeFileAtomic(path: string, data: Uint8Array | string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = tempSiblingPath(path);
  try {
    writeFileSync(tmp, data, { mode, flag: 'wx' });
    chmodSync(tmp, mode);
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Atomically stages src at dest via hardlink (falling back to copy across filesystems). */
export function linkOrCopyAtomic(src: string, dest: string): void {
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = tempSiblingPath(dest);
  try {
    try {
      linkSync(src, tmp);
    } catch {
      copyFileSync(src, tmp);
    }
    renameSync(tmp, dest);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Runs an async writer against a sibling temporary file, then chmods and renames it
 * into place only if the writer succeeds. Always cleans up the temporary file on error. */
export async function withAtomicTempFile<T>(
  targetPath: string,
  fn: (tmpPath: string) => Promise<T>,
  opts: { mode?: number } = {},
): Promise<T> {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmp = tempSiblingPath(targetPath);
  const mode = opts.mode ?? 0o644;
  try {
    const result = await fn(tmp);
    chmodSync(tmp, mode);
    renameSync(tmp, targetPath);
    return result;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Executes a script's main body, formatting any thrown Error to stderr and exiting 1. */
export async function runScriptMain(fn: () => void | Promise<void>, opts: { prefix?: string } = {}): Promise<void> {
  try {
    await fn();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(opts.prefix ? `${opts.prefix}: ${msg}` : msg);
    process.exit(1);
  }
}
