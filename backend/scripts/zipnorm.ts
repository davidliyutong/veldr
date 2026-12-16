// Rewrites a zip archive with its entries sorted by name and a fixed
// modification time (1980-01-01, the earliest a zip can hold), so that
// packaging the same files twice gives identical bytes (the VS Code bridge
// VSIX the hub's executable embeds; scripts/build.sh).
//
//   bun backend/scripts/zipnorm.ts FILE
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { buffer } from 'node:stream/consumers';
import { fromBufferPromise } from 'yauzl';
import { ZipFile } from 'yazl';

/** The time every entry gets: the DOS date's epoch, whatever the time zone. */
const EPOCH = new Date(1980, 0, 1, 0, 0, 0);

interface Entry {
  name: string;
  compressed: boolean;
  mode: number;
  body: Buffer;
}

/** The entries of the zip archive zip, decompressed. */
async function read(bytes: Buffer): Promise<Entry[]> {
  const zip = await fromBufferPromise(bytes);
  const entries: Entry[] = [];
  try {
    for await (const e of zip.eachEntry()) {
      const directory = e.fileName.endsWith('/');
      const unix = e.versionMadeBy >> 8 === 3 && e.externalFileAttributes >>> 16 !== 0;
      entries.push({
        name: e.fileName,
        mode: unix ? e.externalFileAttributes >>> 16 : directory ? 0o40755 : 0o100644,
        compressed: !directory && e.compressionMethod !== 0,
        body: directory ? Buffer.alloc(0) : await buffer(await zip.openReadStreamPromise(e)),
      });
    }
    return entries;
  } finally {
    zip.close();
  }
}

/** entries as a zip archive in the order given. */
function write(entries: Entry[]): Promise<Buffer> {
  const z = new ZipFile();
  for (const e of entries) {
    const o = { mtime: EPOCH, mode: e.mode, forceDosTimestamp: true };
    if (e.name.endsWith('/')) z.addEmptyDirectory(e.name, o);
    else z.addBuffer(e.body, e.name, { ...o, compress: e.compressed });
  }
  z.end();
  return buffer(z.outputStream);
}

/** The archive zip normalized. */
export async function normalize(zip: Buffer): Promise<Buffer> {
  const entries = await read(zip);
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return write(entries);
}

if (import.meta.main) {
  const [file, ...rest] = process.argv.slice(2);
  if (!file || rest.length > 0) {
    console.error('usage: bun backend/scripts/zipnorm.ts FILE');
    process.exit(2);
  }
  try {
    const out = await normalize(readFileSync(file));
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, out, { mode: 0o644 });
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
  } catch (e) {
    console.error(`zipnorm: ${(e as Error).message}`);
    process.exit(1);
  }
}
