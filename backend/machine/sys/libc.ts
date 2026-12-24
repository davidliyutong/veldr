// Platform helpers, native addon access, and POSIX SysError reconstruction
// backed by the core Rust N-API addon (`machine-sys`).
import { readFileSync } from 'node:fs';
import { constants } from 'node:os';
import { getLoadedNativeAddonSync, type NativeAddon } from '#shared/native/index.ts';

export const linux = process.platform === 'linux';
export const darwin = process.platform === 'darwin';

/** The C library this process has mapped (/proc/self/maps): musl's loader
 * (`/lib/ld-musl-<arch>.so.1`), else glibc's `libc.so.6`. Used to advertise
 * the host's libc (`Info.libc`) so the hub picks the right Linux encoder. */
export function libcPath(maps: string | null = readMaps()): string {
  if (darwin) return 'libSystem.B.dylib';
  for (const line of (maps ?? '').split('\n')) {
    const path = line.slice(line.indexOf('/'));
    const name = path.slice(path.lastIndexOf('/') + 1);
    if (line.includes('/') && /^ld-musl-[^/]+\.so(\.\d+)*$/.test(name)) return path.trim();
  }
  return 'libc.so.6';
}

/** Whether this process runs on musl libc (its loader is mapped). */
export const onMusl = (maps?: string | null): boolean => linux && libcPath(maps) !== 'libc.so.6';

function readMaps(): string | null {
  try {
    return readFileSync('/proc/self/maps', 'utf8');
  } catch {
    return null;
  }
}

const errnoNames = new Map<number, string>(Object.entries(constants.errno).map(([k, v]) => [v as number, k]));
const errnoByCode = constants.errno as Record<string, number | undefined>;

/** An error as Node's fs reports one: code (ENOENT…), errno (negative), the
 * call and the path. */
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

/** The errno of name on this system (constants.errno). */
export const E = (name: keyof typeof constants.errno): number => constants.errno[name] as number;

/** Returns the loaded core native addon synchronously, throwing if unavailable. */
export function requireNativeAddon(): NativeAddon {
  const addon = getLoadedNativeAddonSync();
  if (!addon) throw new SysError(E('ENOSYS'), 'native-addon');
  return addon;
}

const SYS_ERR_RE = /^\[sys:(-?\d+):([A-Z0-9_]+):([^\]]+)\]\s*(.*)$/;
const PATH_QUOTE_RE = /'([^']*)'$/;

/** Decodes a structured `[sys:<errno>:<code>:<syscall>] ...` error thrown across
 * the N-API boundary into a Node-compatible `SysError`, or returns `err` as-is. */
export function decodeSysError(err: unknown, fallbackSyscall?: string, fallbackPath?: string): unknown {
  if (err instanceof SysError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  const m = SYS_ERR_RE.exec(msg);
  if (!m) return err;
  const rawErrno = Number(m[1]);
  const code = m[2]!;
  const syscall = m[3] || fallbackSyscall || 'syscall';
  const body = m[4] ?? '';
  const pathMatch = PATH_QUOTE_RE.exec(body);
  const path = pathMatch ? pathMatch[1] : fallbackPath;
  const num = errnoByCode[code] ?? (Number.isFinite(rawErrno) && rawErrno > 0 ? rawErrno : E('EIO'));
  return new SysError(num, syscall, path);
}

/** Rethrows `err` decoded as `SysError` whenever it came from `machine-sys` / `machine-io`. */
export function rethrowSysError(err: unknown, fallbackSyscall?: string, fallbackPath?: string): never {
  throw decodeSysError(err, fallbackSyscall, fallbackPath);
}
