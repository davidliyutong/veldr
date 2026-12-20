import { posix } from 'node:path';
import { Fail } from '#shared/lib/fail.ts';

/** p with "~" resolved and made absolute relative to the home directory. */
export function expandPath(home: string, p: string): string {
  if (!p || p.includes('\0')) throw new Fail('bad_params', 400, 'empty path');
  if (p === '~') return home;
  if (p.startsWith('~/')) return posix.join(home, p.slice(2));
  if (!p.startsWith('/')) return posix.join(home, p);
  return posix.normalize(p).replace(/(.)\/+$/, '$1');
}
