import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';

// Reading a file must not invalidate it (atime). A replacement or a
// timestamp-preserving write can still change its inode or change time.
// A stat hint for cache invalidation only. Saves compare the original bytes.
export function fileStamp(st: Stats): string {
  return createHash('sha256').update([st.dev, st.ino, st.ctimeMs, st.mtimeMs, st.size].join(':')).digest('hex').slice(0, 32);
}
