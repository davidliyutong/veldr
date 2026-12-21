// Staged payloads have data files only. The clock and directory iteration
// order must not become part of the executable's release digest.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { create } from 'tar';

export function writePayloadArchive(stage: string, entries: Readonly<Record<string, Uint8Array>>): string {
  const file = join(stage, 'payload.tar');
  const cwd = join(stage, 'members');
  const paths = Object.keys(entries).sort();
  for (const path of paths) {
    const member = join(cwd, path);
    mkdirSync(dirname(member), { recursive: true });
    writeFileSync(member, entries[path]!);
    chmodSync(member, 0o644);
  }
  create({ file, cwd, sync: true, portable: true, mtime: new Date(0) }, paths);
  return file;
}
