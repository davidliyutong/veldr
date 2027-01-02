// Copies, moves and removals of trees backed by Rust `machine-io`. A removal
// never follows a link: each directory is opened relative to its parent
// without following one (machine-sys open_dir_at), links are removed as links,
// so a link swapped in meanwhile leads nowhere outside the tree. Copies and
// removals check their signal between entries and chunks: one the hub gave up
// on stops.
import { lstatSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { errCode } from '../../../backend/machine/guard.ts';
import {
  copyFile as nativeCopyFile,
  copyTree as nativeCopyTree,
  moveNoReplace as nativeMoveNoReplace,
  removeTree as nativeRemoveTree,
} from '../../../backend/machine/io.ts';
import { renameNoReplace } from '../../../backend/machine/sys/fs.ts';

/** Copies the file src to dst (which must not exist) with mode, checking
 * signal between chunks. */
export async function copyFile(signal: AbortSignal, src: string, dst: string, mode: number): Promise<void> {
  return nativeCopyFile(src, dst, mode, signal);
}

/** Copies src to dst (which must not exist): files with their mode,
 * directories with their contents, links as links; sockets, devices and
 * pipes are left out. made tells whether it created dst. */
export async function copyTree(signal: AbortSignal, src: string, dst: string): Promise<{ made: boolean; error?: unknown }> {
  return nativeCopyTree(src, dst, signal);
}

/** Renames src to dst, failing when dst exists. A rename across file
 * systems (EXDEV) copies src (never over something at dst) and removes it
 * once copied; a copy that fails leaves src as it was and removes what it
 * made. */
export async function moveNoReplace(signal: AbortSignal, src: string, dst: string, rename = renameNoReplace): Promise<void> {
  if (rename === renameNoReplace) {
    return nativeMoveNoReplace(src, dst, signal);
  }
  try {
    rename(src, dst);
    return;
  } catch (e) {
    if (errCode(e) !== 'EXDEV') throw e;
  }
  const { made, error } = await copyTree(signal, src, dst);
  if (error) {
    if (made) await rm(dst, { recursive: true, force: true });
    throw error;
  }
  // Copied: the source goes whole, whatever the hub does meanwhile.
  await removeTree(new AbortController().signal, src);
}

/** Removes p and, for a directory, everything below it. */
export async function removeTree(signal: AbortSignal, p: string): Promise<void> {
  return nativeRemoveTree(p, signal);
}

/** Whether something is at p, not following a link. */
export function exists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}
