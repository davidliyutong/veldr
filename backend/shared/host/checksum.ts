import { createHash } from 'node:crypto';
import { readRegularStream } from './regular.ts';

/** The lowercase hex SHA-256 digest of the regular file at path, opened
 * without blocking on FIFOs/devices and read as a stream. */
export async function sha256File(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of await readRegularStream(path)) h.update(chunk as Buffer);
  return h.digest('hex');
}
