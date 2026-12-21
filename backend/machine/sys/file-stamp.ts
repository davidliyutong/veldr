import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';

// Reading a file must not invalidate it (atime). A replacement, mode change,
// or timestamp-preserving write can still change its inode, mode, or change time.
// A stat hint for cache invalidation only. Saves compare the original bytes.
export function fileStamp(st: Stats): string {
  return createHash('sha256').update([st.dev, st.ino, st.mode, st.ctimeMs, st.mtimeMs, st.size].join(':')).digest('hex').slice(0, 32);
}
