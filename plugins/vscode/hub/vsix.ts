import { createHash } from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import { fromBufferPromise, type Entry } from '../../../backend/shared/vendor/yauzl.ts';

// Machines retain the digest in their bridge install marker. Hash raw names
// in byte order, including directory entries, so a rebuild with new ZIP
// metadata keeps the marker valid.
export async function vsixContentHash(vsix: Uint8Array): Promise<string> {
  const bytes = Buffer.from(vsix.buffer, vsix.byteOffset, vsix.byteLength);
  let hash = createHash('sha256');
  let zip;
  try {
    zip = await fromBufferPromise(bytes, { decodeStrings: false });
    const entries: Entry[] = [];
    for await (const entry of zip.eachEntry()) entries.push(entry);
    entries.sort((a, b) => Buffer.compare(a.fileNameRaw, b.fileNameRaw));
    for (const entry of entries) {
      // Skip unreadable entries without hashing even a partial name or body.
      const data = await zip
        .openReadStreamPromise(entry)
        .then(buffer)
        .catch(() => null);
      if (data) hash.update(entry.fileNameRaw).update('\0').update(data);
    }
  } catch {
    // An unreadable central directory has always used the raw archive digest.
    hash = createHash('sha256').update(bytes);
  } finally {
    zip?.close();
  }
  return hash.digest('hex').slice(0, 16);
}
