// Computes and checks SHA-256 digests of downloaded files.
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { readRegularStream } from './regular.ts';

/** The lowercase hex SHA-256 digest of the regular file at path, opened
 * without blocking on FIFOs/devices and read as a stream. */
export async function file(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of await readRegularStream(path)) h.update(chunk as Buffer);
  return h.digest('hex');
}

/** Alias for file, matching callers that name the algorithm explicitly. */
export const sha256File = file;

/** Rejects unless the file at path has the digest want. */
export async function verify(path: string, want: string): Promise<void> {
  const got = await file(path);
  if (got !== want) throw new Error(`${basename(path)}: sha256 ${got} does not match expected ${want}`);
}
