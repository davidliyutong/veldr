// Whose a file is (owner_unix.go and owner_windows.go).
import { constants, type BigIntStats, type Stats } from 'node:fs';

const windows = process.platform === 'win32';

/** Whether the files' mode bits keep other users out: not on Windows,
 * which has no group and other mode bits; the user's profile's access
 * control list keeps its files the user's. */
export const MODE_BITS = !windows;

/** Makes an open of a link fail; 0 on Windows, which has no such flag and
 * where even O_CREAT with O_EXCL creates the target of a dangling link:
 * there the path is looked at first. */
export const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

/** Whether st is of a file of this user; on Windows, whether it is not a
 * link. */
export function owned(st: Stats | BigIntStats): boolean {
  if (windows) return !st.isSymbolicLink();
  return Number(st.uid) === process.getuid!();
}
