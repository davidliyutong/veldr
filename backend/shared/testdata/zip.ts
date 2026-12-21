import { text } from 'node:stream/consumers';
import { fromBufferPromise } from 'yauzl';

/** Inspect small text fixtures in archive order, before applying any extraction rules. */
export async function zipEntries(bytes: Buffer) {
  const zip = await fromBufferPromise(bytes);
  const entries = [];
  try {
    for await (const entry of zip.eachEntry()) {
      entries.push({
        name: entry.fileName,
        mode: entry.externalFileAttributes >>> 16,
        method: entry.compressionMethod,
        body: await text(await zip.openReadStreamPromise(entry)),
      });
    }
    return entries;
  } finally {
    zip.close();
  }
}
