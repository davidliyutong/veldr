// Pure node:* replacement for #machine/sys/libc.ts used only inside the
// standalone ESM chat-host.mjs bundle (compatible with Node >= 22.13.0 and Bun >= 1.4.0).
import { readFileSync } from 'node:fs';
import { constants } from 'node:os';

export const linux = process.platform === 'linux';
export const darwin = process.platform === 'darwin';

function readMaps(): string | null {
  try {
    return readFileSync('/proc/self/maps', 'utf8');
  } catch {
    return null;
  }
}

export function libcPath(maps: string | null = readMaps()): string {
  if (darwin) return 'libSystem.B.dylib';
  for (const line of (maps ?? '').split('\n')) {
    const path = line.slice(line.indexOf('/'));
    const name = path.slice(path.lastIndexOf('/') + 1);
    if (line.includes('/') && /^ld-musl-[^/]+\.so(\.\d+)*$/.test(name)) return path.trim();
  }
  return 'libc.so.6';
}

export const onMusl = (maps?: string | null): boolean => linux && libcPath(maps) !== 'libc.so.6';

const errnoNames = new Map<number, string>(Object.entries(constants.errno).map(([k, v]) => [v as number, k]));

export class SysError extends Error {
  readonly code: string;
  readonly errno: number;
  readonly syscall: string;
  readonly path?: string;

  constructor(e: number, syscall: string, path?: string) {
    const code = errnoNames.get(e) ?? `E${e}`;
    super(`${code}: ${syscall}${path === undefined ? '' : ` '${path}'`}`);
    this.code = code;
    this.errno = -e;
    this.syscall = syscall;
    this.path = path;
  }
}

export const E = (name: keyof typeof constants.errno): number => constants.errno[name] as number;
export const cstr = (s: string): Buffer => Buffer.from(s + '\0', 'utf8');
