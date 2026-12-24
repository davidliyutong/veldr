// Pure node:* replacement for #machine/sys/dirnames.ts used only inside the
// standalone ESM chat-host.mjs bundle (compatible with Node >= 22.13.0 and Bun >= 1.4.0).
import { opendir } from 'node:fs/promises';

export type Kind = 'file' | 'dir' | 'link' | 'other' | 'unknown';

export interface Entry {
  readonly name: string;
  readonly kind: Kind;
}

export function kindOf(st: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): Kind {
  if (st.isFile()) return 'file';
  if (st.isDirectory()) return 'dir';
  if (st.isSymbolicLink()) return 'link';
  return 'other';
}

export interface DirPool {
  list(dir: string, max: number): Promise<Entry[]>;
}

export const folders: DirPool = {
  async list(dir: string, max: number): Promise<Entry[]> {
    const out: Entry[] = [];
    const handle = await opendir(dir);
    try {
      for await (const ent of handle) {
        if (out.length >= max) break;
        out.push({ name: ent.name, kind: kindOf(ent) });
      }
    } finally {
      await handle.close().catch(() => {});
    }
    return out;
  },
};
