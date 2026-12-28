import { join } from 'node:path';
import { HOLDER_BIN } from './brand.ts';
import { nativeDevDir } from './nativedev.ts';

/** Source runs use the same native build as the terminal integration tests. */
export function developmentHolder(): string {
  const dir = nativeDevDir();
  if (!dir) throw Error('missing packaged process holder');
  return process.env.HOLDER_BIN || join(dir, HOLDER_BIN + '-' + process.platform + '-' + (process.arch === 'x64' ? 'amd64' : process.arch));
}
