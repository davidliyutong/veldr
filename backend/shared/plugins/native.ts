// Unified pure-Node loader and verified extractor for plugin native Rust
// N-API addons (`<plugin-id>-<platform>.node`). Both first-party built-in
// plugins and third-party packaged ZIP plugins use this exact mechanism
// (AGENTS.md Principle 2): zero `bun:` imports so the same code runs in
// Bun (machine workers, hub CLI) and Node (Electron / Extension Host).
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, posix, resolve, win32 } from 'node:path';
import { ensurePrivateDirSync } from '../host/hostdirs.ts';
import { env as brandEnv } from '../lib/brand.ts';
import { nativeDevDir } from '../lib/nativedev.ts';
import { detectLinuxMusl, isStandaloneProcess, type DlopenFn } from '../native/index.ts';
import { pluginId as pluginIdSchema, type NativeTarget } from './manifest.ts';

/** POSIX platforms supported by machine-side plugin native addons. */
export const MACHINE_NATIVE_PLATFORMS = [
  'darwin-arm64',
  'darwin-amd64',
  'linux-amd64',
  'linux-arm64',
  'linux-amd64-musl',
  'linux-arm64-musl',
] as const;

/** All platforms supported by hub-side plugin native addons (POSIX + Windows). */
export const HUB_NATIVE_PLATFORMS = [...MACHINE_NATIVE_PLATFORMS, 'windows-amd64', 'windows-arm64'] as const;

export type MachineNativePlatform = (typeof MACHINE_NATIVE_PLATFORMS)[number];
export type NativePlatform = (typeof HUB_NATIVE_PLATFORMS)[number];

export function isMachineNativePlatform(platform: NativePlatform): platform is MachineNativePlatform {
  return !platform.startsWith('windows-');
}

/** Upper bound on a single plugin native addon binary (16 MiB). */
export const MAX_PLUGIN_NATIVE_BYTES = 16 << 20;

/** Retention grace window for superseded extracted plugin addons and stale
 * staging files (1 hour, matching `backend/shared/native/index.ts`). */
export const PLUGIN_NATIVE_RETENTION_MS = 60 * 60_000;

export interface VerifiedPluginNative {
  readonly path: string;
  readonly integrity: string;
  readonly size: number;
}

export interface PluginNativeLoaderOptions {
  readonly pluginId: string;
  /** Verified on-disk artifact installed from a plugin package (always used
   * exclusively when present: fails closed on any tamper or mismatch). */
  readonly installed?: VerifiedPluginNative;
  /** Explicit path override (tests only; ignored when `installed` is set). */
  readonly addonPath?: string;
  /** Environment variables (checked for `${ENV_PREFIX}PLUGIN_NATIVE_<ID>`). */
  readonly env?: NodeJS.ProcessEnv;
  /** Repository `dist/native` directory for source runs (`null` disables). */
  readonly devDir?: string | null;
  /** Target platform (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform;
  /** Target CPU architecture (defaults to `process.arch`). */
  readonly arch?: string;
  /** Override Linux musl detection. */
  readonly isMusl?: boolean;
  /** Override standalone compiled-executable detection. */
  readonly standalone?: boolean;
  /** Custom `dlopen` implementation (tests). */
  readonly dlopen?: DlopenFn;
  /** Bypass the process-wide loaded addon cache. */
  readonly bypassCache?: boolean;
}

/** Platforms a plugin declaring `targets` builds native binaries for: all 8
 * when `hub` is targeted, or the 6 POSIX targets for `machine`-only plugins. */
export function nativePlatformsFor(targets: readonly NativeTarget[]): readonly NativePlatform[] {
  return targets.includes('hub') ? HUB_NATIVE_PLATFORMS : MACHINE_NATIVE_PLATFORMS;
}

/** Build output filename in `dist/native/` (no product name). */
export function pluginNativeFile(id: string, platform: NativePlatform): string {
  return `${pluginIdSchema.parse(id)}-${platform}.node`;
}

/** Canonical ZIP entry path inside a plugin package archive. */
export function pluginNativeZipPath(id: string, platform: NativePlatform): string {
  return `native/${pluginNativeFile(id, platform)}`;
}

/** Extracted on-disk filename inside a plugin's private native cache dir. */
export function pluginNativeExtractedFilename(id: string, integrity: string): string {
  return `${pluginIdSchema.parse(id)}-${integrity.slice(0, 16)}.node`;
}

/** Resolves the current runtime's `NativePlatform` tag, or `null` if unsupported. */
export function currentNativePlatform(opts?: {
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly isMusl?: boolean;
}): NativePlatform | null {
  const platform = opts?.platform ?? process.platform;
  const arch = opts?.arch ?? process.arch;
  const a = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : '';
  if (!a) return null;
  if (platform === 'darwin') return a === 'arm64' ? 'darwin-arm64' : 'darwin-amd64';
  if (platform === 'linux') {
    const musl = opts?.isMusl ?? detectLinuxMusl({ platform });
    if (a === 'amd64') return musl ? 'linux-amd64-musl' : 'linux-amd64';
    return musl ? 'linux-arm64-musl' : 'linux-arm64';
  }
  if (platform === 'win32') return a === 'arm64' ? 'windows-arm64' : 'windows-amd64';
  return null;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Verifies an on-disk plugin native addon without following a final symlink:
 * checks regular file type, bounded size, owner uid and mode (`0o022 === 0` on
 * POSIX), optional exact byte size, and full SHA-256 digest. */
export function verifyPluginNativeFile(
  path: string,
  expectedDigest: string,
  expectedSize?: number,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!/^[0-9a-f]{64}$/.test(expectedDigest)) return false;
  if (expectedSize !== undefined && (!Number.isSafeInteger(expectedSize) || expectedSize <= 0 || expectedSize > MAX_PLUGIN_NATIVE_BYTES)) {
    return false;
  }
  if (platform === 'win32') {
    try {
      const st = lstatSync(path);
      if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_PLUGIN_NATIVE_BYTES) return false;
      if (expectedSize !== undefined && st.size !== expectedSize) return false;
      const raw = readFileSync(path);
      if (expectedSize !== undefined && raw.length !== expectedSize) return false;
      return sha256Hex(raw) === expectedDigest;
    } catch {
      return false;
    }
  }
  let fd: number | undefined;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    fd = openSync(path, flags);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_PLUGIN_NATIVE_BYTES) return false;
    if (expectedSize !== undefined && st.size !== expectedSize) return false;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    if ((st.mode & 0o022) !== 0) return false;
    const raw = readFileSync(fd);
    if (raw.length !== st.size) return false;
    return sha256Hex(raw) === expectedDigest;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function extractedPattern(id: string): RegExp {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped}-[0-9a-f]{16}\\.node$`);
}

/** Prunes superseded extracted plugin addons older than `graceMs`, keeping
 * `keepFilename` and any recently touched sibling so concurrent workers never
 * lose a binary before `dlopen`. */
export function pruneSupersededPluginAddons(
  targetDir: string,
  id: string,
  keepFilename: string,
  graceMs = PLUGIN_NATIVE_RETENTION_MS,
): void {
  const pattern = extractedPattern(pluginIdSchema.parse(id));
  try {
    const now = Date.now();
    for (const entry of readdirSync(targetDir)) {
      if (entry === keepFilename || !pattern.test(entry)) continue;
      const p = join(targetDir, entry);
      try {
        const st = lstatSync(p);
        if (st.isFile() && now - st.mtimeMs >= graceMs) rmSync(p, { force: true });
      } catch {
        // Ignore racing removal or busy file on Windows.
      }
    }
  } catch {
    // Best-effort pruning.
  }
}

/** Atomically extracts a verified plugin native addon into
 * `<targetDir>/<id>-<sha16>.node`, enforcing private permissions (`0700`),
 * `O_NOFOLLOW` verification before reuse and after rename, and grace-window
 * pruning of superseded digests. */
export function extractPluginNativeAddon(
  bytes: Uint8Array,
  targetDir: string,
  id: string,
  expectedDigest: string,
  opts?: { readonly platform?: NodeJS.Platform; readonly pruneGraceMs?: number },
): { readonly path: string; readonly integrity: string; readonly size: number; readonly extracted: boolean } {
  const safeId = pluginIdSchema.parse(id);
  const platform = opts?.platform ?? process.platform;
  const pruneGraceMs = opts?.pruneGraceMs ?? PLUGIN_NATIVE_RETENTION_MS;
  if (!bytes.length || bytes.length > MAX_PLUGIN_NATIVE_BYTES) {
    throw new Error(`Plugin native addon for "${safeId}" has invalid size (${bytes.length} bytes)`);
  }
  const actual = sha256Hex(bytes);
  if (actual !== expectedDigest) {
    throw new Error(`Plugin native addon SHA-256 mismatch for "${safeId}": expected ${expectedDigest}, got ${actual}`);
  }
  const filename = pluginNativeExtractedFilename(safeId, expectedDigest);
  const dest = join(targetDir, filename);

  if (platform === 'win32') {
    mkdirSync(targetDir, { recursive: true });
  } else {
    ensurePrivateDirSync(targetDir, `plugin "${safeId}" native addon directory`);
  }

  if (verifyPluginNativeFile(dest, expectedDigest, bytes.length, platform)) {
    try {
      const now = new Date();
      utimesSync(dest, now, now);
    } catch {
      // Best-effort touch so active builds stay within grace window.
    }
    pruneSupersededPluginAddons(targetDir, safeId, filename, pruneGraceMs);
    return { path: dest, integrity: expectedDigest, size: bytes.length, extracted: false };
  }

  const tmpPrefix = `.${safeId}-native-`;
  try {
    for (const entry of readdirSync(targetDir)) {
      if (!entry.startsWith(tmpPrefix) || !entry.includes('.tmp-')) continue;
      const p = join(targetDir, entry);
      try {
        const st = lstatSync(p);
        if (Date.now() - st.mtimeMs > PLUGIN_NATIVE_RETENTION_MS) rmSync(p, { force: true });
      } catch {
        // Ignore racing removal.
      }
    }
  } catch {
    // Best-effort pruning of stale temp files.
  }

  const tmp = join(targetDir, `${tmpPrefix}${expectedDigest.slice(0, 16)}.tmp-${process.pid}-${randomUUID()}`);
  try {
    writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o700 });
    if (platform !== 'win32') chmodSync(tmp, 0o700);
    try {
      renameSync(tmp, dest);
    } catch (err) {
      if (!verifyPluginNativeFile(dest, expectedDigest, bytes.length, platform)) throw err;
    }
  } finally {
    rmSync(tmp, { force: true });
  }

  if (!verifyPluginNativeFile(dest, expectedDigest, bytes.length, platform)) {
    throw new Error(`Extracted plugin native addon for "${safeId}" at ${dest} failed SHA-256 verification`);
  }
  pruneSupersededPluginAddons(targetDir, safeId, filename, pruneGraceMs);
  return { path: dest, integrity: expectedDigest, size: bytes.length, extracted: true };
}

function readDevSum(devDir: string, filename: string): string | undefined {
  const sumsPath = join(devDir, 'SHA256SUMS');
  let text: string;
  try {
    text = readFileSync(sumsPath, 'utf8');
  } catch {
    return undefined;
  }
  for (const line of text.split('\n')) {
    const m = /^([0-9a-f]{64}) {2}([A-Za-z0-9._-]+)$/.exec(line);
    if (m && m[2] === filename) return m[1]!;
  }
  return undefined;
}

const loadedPluginAddons = new Map<string, unknown>();

/** Clears the cached plugin native addons (tests only). */
export function resetPluginNativeAddonCache(): void {
  loadedPluginAddons.clear();
}

/** Loads a plugin native N-API addon at `addonPath` via `process.dlopen`,
 * optionally verifying its full SHA-256 digest and size on disk (`O_NOFOLLOW`,
 * regular file, owner uid, mode) before opening. */
export function loadPluginNativeAddonAt<T = Record<string, unknown>>(
  addonPath: string,
  opts?: {
    readonly integrity?: string;
    readonly size?: number;
    readonly platform?: NodeJS.Platform;
    readonly dlopen?: DlopenFn;
    readonly bypassCache?: boolean;
  },
): T {
  const fullPath = isAbsolute(addonPath) ? addonPath : resolve(addonPath);
  const cacheKey = `${fullPath}:${opts?.integrity ?? ''}`;
  if (!opts?.bypassCache) {
    const cached = loadedPluginAddons.get(cacheKey);
    if (cached !== undefined) return cached as T;
  }

  if (opts?.integrity !== undefined) {
    if (!verifyPluginNativeFile(fullPath, opts.integrity, opts.size, opts.platform)) {
      throw new Error(`Plugin native addon at ${fullPath} failed SHA-256 verification`);
    }
  }

  const dlopen = opts?.dlopen ?? (process.dlopen as DlopenFn);
  const mod: { exports: unknown } = { exports: {} };
  dlopen(mod, fullPath);
  if (!mod.exports || typeof mod.exports !== 'object') {
    throw new Error(`Plugin native addon at ${fullPath} did not export an object`);
  }
  if (!opts?.bypassCache) loadedPluginAddons.set(cacheKey, mod.exports);
  return mod.exports as T;
}

/** Resolves and loads a plugin's native N-API addon. Packaged plugins always
 * resolve strictly through `opts.installed` (failing closed on tamper); source
 * runs resolve from `dist/native/<id>-<platform>.node` (verifying against
 * `SHA256SUMS` when recorded). */
export function loadPluginNativeAddon<T = Record<string, unknown>>(opts: PluginNativeLoaderOptions): T {
  const id = pluginIdSchema.parse(opts.pluginId);
  const platform = opts.platform ?? process.platform;

  if (opts.installed) {
    return loadPluginNativeAddonAt<T>(opts.installed.path, {
      integrity: opts.installed.integrity,
      size: opts.installed.size,
      platform,
      dlopen: opts.dlopen,
      bypassCache: opts.bypassCache,
    });
  }

  const explicit = opts.addonPath?.trim();
  if (explicit) {
    return loadPluginNativeAddonAt<T>(explicit, { platform, dlopen: opts.dlopen, bypassCache: opts.bypassCache });
  }

  const env = opts.env ?? process.env;
  const envKey = brandEnv(`PLUGIN_NATIVE_${id.toUpperCase()}`);
  const fromEnv = env[envKey]?.trim();
  if (fromEnv) {
    return loadPluginNativeAddonAt<T>(fromEnv, { platform, dlopen: opts.dlopen, bypassCache: opts.bypassCache });
  }

  const standalone = isStandaloneProcess(opts.standalone);
  const plat = currentNativePlatform({ platform, arch: opts.arch, isMusl: opts.isMusl });
  if (!standalone && plat) {
    const devDir = opts.devDir === undefined ? nativeDevDir(false) : opts.devDir;
    if (devDir) {
      const filename = pluginNativeFile(id, plat);
      const pathMod = platform === 'win32' ? win32 : posix;
      const candidate = pathMod.join(devDir, filename);
      if (isRegularFile(candidate)) {
        const expected = readDevSum(devDir, filename);
        return loadPluginNativeAddonAt<T>(candidate, {
          integrity: expected,
          platform,
          dlopen: opts.dlopen,
          bypassCache: opts.bypassCache,
        });
      }
    }
  }

  throw new Error(
    `Native addon for plugin "${id}" not found for platform ${plat ?? `${platform}-${opts.arch ?? process.arch}`} (run native/build.sh release ${id})`,
  );
}

/** Creates the standard `loadNativeAddon()` context helper exposed to both
 * built-in and packaged plugins on machine and hub hosts. */
export function createPluginNativeLoader(opts: PluginNativeLoaderOptions): <T = Record<string, unknown>>() => T {
  return <T = Record<string, unknown>>() => loadPluginNativeAddon<T>(opts);
}
