import { installation } from '../host/executable.ts';
// Pure Node/Bun loader for the core Rust N-API addon (`<slug>-native.node`).
// Uses Node built-ins only (zero `bun:` imports or `Bun.*` references) so the
// same module runs in Electron Main (Node V8) and in the Bun extension hosts.
//
// Resolution order:
//   1. Explicit `addonPath` option or `${ENV_PREFIX}NATIVE_ADDON`
//   2. Sibling `<slug>-native.node` beside `process.execPath` or Electron
//      `Contents/Helpers/` (macOS) / `resources/bin/` (Linux & Windows)
//   3. Embedded `native.node.gz` (compiled standalone executable only),
//      atomically extracted and SHA-256 verified at
//      `<hostDir>/<slug>-native-<sha16>.node`
//   4. Repository `dist/native/native-<platform>.node` (source runs only)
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
import { gunzipSync } from 'node:zlib';
import { dirsFor, ensurePrivateDirSync } from '../host/hostdirs.ts';
import { env as brandEnv, SLUG } from '../lib/brand.ts';
import { nativeDevDir } from '../lib/nativedev.ts';
import { nativeDevFile } from '../lib/nativefile.ts';
import { isNativeAddon, NATIVE_ABI_VERSION, type NativeAddon } from './types.ts';

export * from './types.ts';

/** Embedded asset name inside compiled executables (`backend/scripts/build.ts`). */
export const NATIVE_ADDON_EMBED_NAME = 'native.node.gz';
/** Embedded JSON manifest mapping gzipped embedded asset names to their
 * uncompressed lowercase 64-hex SHA-256 digests (`backend/scripts/build.ts`).
 * Uses `.bin` (like `plugin-rpc.bin`) because `bun build --compile` treats
 * `.json` inputs as JS modules instead of placing them in `Bun.embeddedFiles`. */
export const EMBEDDED_DIGESTS_NAME = 'embedded-digests.bin';
/** Upper bound on unpacked native addon size (64 MiB). */
export const MAX_NATIVE_ADDON_BYTES = 64 << 20;
/** Stale atomic extraction temp files older than this are pruned. */
const STAGING_RETENTION_MS = 60 * 60_000;
const HEX64_RE = /^[0-9a-f]{64}$/;

export type NativeAddonSource = 'explicit' | 'env' | 'sibling' | 'embedded' | 'dev';

export interface ResolvedNativeAddon {
  readonly path: string;
  readonly source: NativeAddonSource;
  readonly digest?: string;
}

export interface EmbeddedAddonFile {
  readonly name?: string;
  arrayBuffer(): Promise<ArrayBuffer>;
}

interface StandaloneRuntime {
  readonly isStandaloneExecutable?: boolean;
  readonly embeddedFiles?: readonly EmbeddedAddonFile[];
}

export type DlopenFn = (module: { exports: unknown }, filename: string) => void;

export interface ResolveNativeAddonOptions {
  /** Explicit path override (takes precedence over everything else). */
  readonly addonPath?: string;
  /** Environment variables (checked for `${ENV_PREFIX}NATIVE_ADDON`). */
  readonly env?: NodeJS.ProcessEnv;
  /** Running executable path (defaults to `process.execPath`). */
  readonly execPath?: string;
  /** Optional sibling hub executable path (Electron Main checking beside the bundled hub). */
  readonly hubBin?: string;
  /** Electron `process.resourcesPath` when running inside a packaged desktop app. */
  readonly resourcesPath?: string | null;
  /** Host-private directory for SHA-256 verified embedded extraction. */
  readonly hostDir?: string;
  /** Hub/node instance name used to derive `hostDir` if not passed explicitly. */
  readonly instance?: string;
  /** Repository `dist/native` directory for source runs (`null` disables dev lookup). */
  readonly devDir?: string | null;
  /** Target platform (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform;
  /** Target CPU architecture (defaults to `process.arch`). */
  readonly arch?: string;
  /** Override Linux musl detection (defaults to runtime probe on Linux). */
  readonly isMusl?: boolean;
  /** Override standalone compiled-executable detection. */
  readonly standalone?: boolean;
  /** Explicit gzipped embedded addon bytes or reader (tests / custom host embedding). */
  readonly embeddedGz?: Uint8Array | (() => Uint8Array | null | Promise<Uint8Array | null>) | null;
  /** Pre-known uncompressed SHA-256 digest of the embedded addon (tests / embedded-digests.bin). */
  readonly embeddedExpectedDigest?: string | null;
  /** Injectable embedded files list (tests). */
  readonly embeddedFiles?: readonly EmbeddedAddonFile[];
  /** Regular-file check (injectable for tests). */
  readonly exists?: (path: string) => boolean;
}

export interface LoadNativeAddonOptions extends ResolveNativeAddonOptions {
  /** Native module loader (defaults to `process.dlopen`). */
  readonly dlopen?: DlopenFn;
  /** Bypass the process-wide resolved-path cache. */
  readonly bypassCache?: boolean;
}

function runtimeHandle(): StandaloneRuntime | undefined {
  return (globalThis as { Bun?: StandaloneRuntime }).Bun;
}

/** Whether the current process is a compiled standalone executable. */
export function isStandaloneProcess(override?: boolean): boolean {
  if (override !== undefined) return override;
  return runtimeHandle()?.isStandaloneExecutable === true;
}

let embeddedDigestsCache: Promise<ReadonlyMap<string, string>> | null = null;

/** Clears the cached `embedded-digests.bin` map (tests only). */
export function resetEmbeddedDigestsCache(): void {
  embeddedDigestsCache = null;
}

async function loadEmbeddedDigests(files: readonly EmbeddedAddonFile[] | undefined): Promise<ReadonlyMap<string, string>> {
  const map = new Map<string, string>();
  if (!Array.isArray(files)) return map;
  const entry = files.find((f) => f?.name === EMBEDDED_DIGESTS_NAME);
  if (!entry) return map;
  try {
    const raw = Buffer.from(await entry.arrayBuffer()).toString('utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'string' && HEX64_RE.test(v)) map.set(k, v);
      }
    }
  } catch {
    // Malformed digest table: fall back to unpacking.
  }
  return map;
}

/** Reads and caches the embedded uncompressed SHA-256 digest for `name` from
 * `embedded-digests.bin` in compiled standalone executables. */
export async function embeddedDigest(
  name: string,
  opts?: { readonly standalone?: boolean; readonly embeddedFiles?: readonly EmbeddedAddonFile[] },
): Promise<string | undefined> {
  if (!isStandaloneProcess(opts?.standalone)) return undefined;
  if (opts?.embeddedFiles !== undefined) {
    return (await loadEmbeddedDigests(opts.embeddedFiles)).get(name);
  }
  embeddedDigestsCache ??= loadEmbeddedDigests(runtimeHandle()?.embeddedFiles);
  return (await embeddedDigestsCache).get(name);
}

/** Detects whether the current Linux process runs against musl libc (vs glibc)
 * without spawning subprocesses or using runtime-specific APIs. */
export function detectLinuxMusl(opts?: { readonly platform?: NodeJS.Platform; readonly readMaps?: () => string | null }): boolean {
  const platform = opts?.platform ?? process.platform;
  if (platform !== 'linux') return false;

  const maps =
    opts?.readMaps !== undefined
      ? opts.readMaps()
      : (() => {
          try {
            return readFileSync('/proc/self/maps', 'utf8');
          } catch {
            return null;
          }
        })();
  if (maps) {
    if (/ld-musl-[^/\s]+\.so/.test(maps)) return true;
    if (/ld-linux-[^/\s]+\.so|\/libc\.so\.6\b/.test(maps)) return false;
  }
  return false;
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Candidate sibling `<slug>-native.node` paths beside `execPath` and inside
 * Electron app bundles (`Contents/Helpers/` on macOS, `resources/bin/` on
 * Linux/Windows). */
export function siblingAddonCandidates(opts: {
  readonly execPath?: string;
  readonly hubBin?: string;
  readonly resourcesPath?: string | null;
  readonly platform?: NodeJS.Platform;
}): string[] {
  const platform = opts.platform ?? process.platform;
  const pathMod = platform === 'win32' ? win32 : posix;
  const filename = `${SLUG}-native.node`;
  const out: string[] = [];
  const add = (p: string) => {
    if (p && !out.includes(p)) out.push(p);
  };

  const hubBin = opts.hubBin?.trim();
  if (hubBin) {
    add(pathMod.join(pathMod.dirname(hubBin), filename));
  }

  const execPath = opts.execPath?.trim();
  if (execPath) {
    const execDir = pathMod.dirname(execPath);
    add(pathMod.join(execDir, filename));
    if (platform === 'darwin') {
      // Electron Main executable lives in Contents/MacOS/<Name>; native helpers live in Contents/Helpers/.
      add(pathMod.join(execDir, '..', 'Helpers', filename));
    }
  }

  const resources = opts.resourcesPath?.trim();
  if (resources) {
    if (platform === 'darwin') {
      add(pathMod.join(resources, '..', 'Helpers', filename));
    } else {
      add(pathMod.join(resources, 'bin', filename));
    }
  }

  return out;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function verifyExistingAddon(path: string, expectedDigest: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') {
    try {
      const st = lstatSync(path);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_NATIVE_ADDON_BYTES) return false;
      const raw = readFileSync(path);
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
    if (!st.isFile() || st.size > MAX_NATIVE_ADDON_BYTES) return false;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    if ((st.mode & 0o022) !== 0) return false;
    const raw = readFileSync(fd);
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

const EXTRACTED_ADDON_RE = new RegExp(`^${SLUG.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-native-[0-9a-f]{16}\\.node$`);

function pruneSupersededAddons(hostDir: string, keepFilename: string, graceMs = STAGING_RETENTION_MS): void {
  try {
    const now = Date.now();
    for (const entry of readdirSync(hostDir)) {
      if (entry === keepFilename || !EXTRACTED_ADDON_RE.test(entry)) continue;
      const p = join(hostDir, entry);
      try {
        const st = lstatSync(p);
        // Honor a grace window so a concurrent build/takeover sharing hostDir
        // never has its freshly extracted `.node` unlinked before `dlopen`.
        if (st.isFile() && now - st.mtimeMs >= graceMs) rmSync(p, { force: true });
      } catch {
        // Ignore racing removal or busy file on Windows.
      }
    }
  } catch {
    // Best-effort pruning of superseded addon digests.
  }
}

function tryReuseExistingAddon(
  hostDir: string,
  expectedDigest: string,
  opts?: { readonly platform?: NodeJS.Platform; readonly pruneGraceMs?: number },
): { readonly path: string; readonly digest: string; readonly extracted: false } | null {
  if (!HEX64_RE.test(expectedDigest)) return null;
  const platform = opts?.platform ?? process.platform;
  const pruneGraceMs = opts?.pruneGraceMs ?? STAGING_RETENTION_MS;
  const filename = `${SLUG}-native-${expectedDigest.slice(0, 16)}.node`;
  const dest = join(hostDir, filename);

  // Always verify/create private hostDir before checking or reusing `dest`.
  if (platform === 'win32') {
    mkdirSync(hostDir, { recursive: true });
  } else {
    ensurePrivateDirSync(hostDir, 'native addon host directory');
  }

  if (!verifyExistingAddon(dest, expectedDigest, platform)) return null;
  try {
    const now = new Date();
    utimesSync(dest, now, now);
  } catch {
    // Best-effort touch so active builds stay within grace window.
  }
  pruneSupersededAddons(hostDir, filename, pruneGraceMs);
  return { path: dest, digest: expectedDigest, extracted: false };
}

/** Atomically extracts a gzip-compressed embedded addon into
 * `<hostDir>/<slug>-native-<sha16>.node`, verifying parent directory ownership,
 * mode, and full SHA-256 digest both before reuse and after atomic rename. */
export function extractEmbeddedAddon(
  gzBytes: Uint8Array,
  hostDir: string,
  opts?: { readonly platform?: NodeJS.Platform; readonly pruneGraceMs?: number; readonly expectedDigest?: string },
): { readonly path: string; readonly digest: string; readonly extracted: boolean } {
  const platform = opts?.platform ?? process.platform;
  const pruneGraceMs = opts?.pruneGraceMs ?? STAGING_RETENTION_MS;
  if (!gzBytes.length) throw new Error('Embedded native addon payload is empty');
  if (opts?.expectedDigest) {
    const reused = tryReuseExistingAddon(hostDir, opts.expectedDigest, opts);
    if (reused) return reused;
  }
  const raw = gunzipSync(gzBytes, { maxOutputLength: MAX_NATIVE_ADDON_BYTES });
  if (!raw.length) throw new Error('Unpacked native addon payload is empty');
  const digest = sha256Hex(raw);
  if (opts?.expectedDigest && digest !== opts.expectedDigest) {
    throw new Error(`Embedded native addon digest mismatch: expected ${opts.expectedDigest}, got ${digest}`);
  }
  const sha16 = digest.slice(0, 16);
  const filename = `${SLUG}-native-${sha16}.node`;
  const dest = join(hostDir, filename);

  // Always verify/create private hostDir before checking or reusing `dest`.
  if (platform === 'win32') {
    mkdirSync(hostDir, { recursive: true });
  } else {
    ensurePrivateDirSync(hostDir, 'native addon host directory');
  }

  if (verifyExistingAddon(dest, digest, platform)) {
    try {
      const now = new Date();
      utimesSync(dest, now, now);
    } catch {
      // Best-effort touch so active builds stay within grace window.
    }
    pruneSupersededAddons(hostDir, filename, pruneGraceMs);
    return { path: dest, digest, extracted: false };
  }

  const tmpPrefix = `.${SLUG}-native-`;
  try {
    for (const entry of readdirSync(hostDir)) {
      if (!entry.startsWith(tmpPrefix) || !entry.includes('.tmp-')) continue;
      const p = join(hostDir, entry);
      try {
        const st = lstatSync(p);
        if (Date.now() - st.mtimeMs > STAGING_RETENTION_MS) rmSync(p, { force: true });
      } catch {
        // Ignore racing removal.
      }
    }
  } catch {
    // Best-effort pruning of stale temp files.
  }

  const tmp = join(hostDir, `${tmpPrefix}${sha16}.tmp-${process.pid}-${randomUUID()}`);
  try {
    writeFileSync(tmp, raw, { flag: 'wx', mode: 0o700 });
    if (platform !== 'win32') chmodSync(tmp, 0o700);
    try {
      renameSync(tmp, dest);
    } catch (err) {
      // On Windows, a concurrent process may already have renamed or loaded the same file.
      if (!verifyExistingAddon(dest, digest, platform)) throw err;
    }
  } finally {
    rmSync(tmp, { force: true });
  }

  if (!verifyExistingAddon(dest, digest, platform)) {
    throw new Error(`Extracted native addon at ${dest} failed SHA-256 verification`);
  }
  pruneSupersededAddons(hostDir, filename, pruneGraceMs);
  return { path: dest, digest, extracted: true };
}

function defaultResourcesPath(): string | undefined {
  const rp = (process as { resourcesPath?: unknown }).resourcesPath;
  return typeof rp === 'string' && rp.trim() ? rp : undefined;
}

async function readEmbeddedGzAsync(opts: ResolveNativeAddonOptions, standalone: boolean): Promise<Uint8Array | null> {
  if (opts.embeddedGz === null) return null;
  if (opts.embeddedGz instanceof Uint8Array) return opts.embeddedGz;
  if (typeof opts.embeddedGz === 'function') return await opts.embeddedGz();
  if (!standalone) return null;
  const files = opts.embeddedFiles ?? runtimeHandle()?.embeddedFiles;
  if (!Array.isArray(files)) return null;
  const entry = files.find((f) => f?.name === NATIVE_ADDON_EMBED_NAME);
  if (!entry) return null;
  return new Uint8Array(await entry.arrayBuffer());
}

function resolveBeforeEmbedded(opts: ResolveNativeAddonOptions): ResolvedNativeAddon | null {
  // A packaged host only loads its verified payload. On Windows the
  // desktop installer provides the sibling addon alongside the outer core.
  const compiled = runtimeHandle()?.isStandaloneExecutable === true;
  if (compiled && process.platform !== 'win32') return null;
  const packaged = compiled || opts.standalone === true;
  const explicit = !packaged && opts.addonPath?.trim();
  if (explicit) return { path: explicit, source: 'explicit' };

  const env = opts.env ?? process.env;
  const fromEnv = env[brandEnv('NATIVE_ADDON')]?.trim();
  if (!packaged && fromEnv) return { path: fromEnv, source: 'env' };

  const exists = opts.exists ?? isRegularFile;
  const platform = opts.platform ?? process.platform;
  const resourcesPath = opts.resourcesPath === undefined ? defaultResourcesPath() : (opts.resourcesPath ?? undefined);
  const candidates = siblingAddonCandidates({
    execPath: opts.execPath ?? installation(),
    hubBin: opts.hubBin,
    resourcesPath,
    platform,
  });
  for (const candidate of candidates) {
    if (exists(candidate)) return { path: candidate, source: 'sibling' };
  }
  return null;
}

function resolveDev(opts: ResolveNativeAddonOptions, standalone: boolean): ResolvedNativeAddon | null {
  if (standalone) return null;
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const musl = opts.isMusl ?? detectLinuxMusl({ platform });
  const file = nativeDevFile('native', platform, arch, musl);
  const devDir = opts.devDir === undefined ? nativeDevDir(false) : opts.devDir;
  if (!file || !devDir) return null;
  const pathMod = platform === 'win32' ? win32 : posix;
  const candidate = pathMod.join(devDir, file);
  const exists = opts.exists ?? isRegularFile;
  return exists(candidate) ? { path: candidate, source: 'dev' } : null;
}

/** Resolves the core native addon path asynchronously across all 4 tiers
 * (including SHA-256 verified atomic extraction of embedded payloads in
 * compiled executables). Returns `null` if no addon binary is present. */
export async function resolveNativeAddon(opts: ResolveNativeAddonOptions = {}): Promise<ResolvedNativeAddon | null> {
  const early = resolveBeforeEmbedded(opts);
  if (early) return early;

  const standalone = isStandaloneProcess(opts.standalone);
  const files = opts.embeddedFiles ?? runtimeHandle()?.embeddedFiles;
  const hasEmbedded =
    opts.embeddedGz !== null &&
    (opts.embeddedGz !== undefined || (standalone && Array.isArray(files) && files.some((f) => f?.name === NATIVE_ADDON_EMBED_NAME)));
  const expectedDigest =
    opts.embeddedExpectedDigest !== undefined
      ? (opts.embeddedExpectedDigest ?? undefined)
      : opts.embeddedGz === undefined && hasEmbedded
        ? await embeddedDigest(NATIVE_ADDON_EMBED_NAME, { standalone, embeddedFiles: opts.embeddedFiles })
        : undefined;
  if (expectedDigest && hasEmbedded) {
    const hostDir = opts.hostDir ?? dirsFor(opts.instance ?? '').host;
    const reused = tryReuseExistingAddon(hostDir, expectedDigest);
    if (reused) return { path: reused.path, source: 'embedded', digest: reused.digest };
  }

  const gz = await readEmbeddedGzAsync(opts, standalone);
  if (gz) {
    const hostDir = opts.hostDir ?? dirsFor(opts.instance ?? '').host;
    // Extraction writes and verifies real files on the current host OS.
    const extracted = extractEmbeddedAddon(gz, hostDir, expectedDigest ? { expectedDigest } : undefined);
    return { path: extracted.path, source: 'embedded', digest: extracted.digest };
  }

  return resolveDev(opts, standalone);
}

/** Synchronous counterpart to `resolveNativeAddon`. Supports embedded
 * extraction when `embeddedGz` is provided as a `Uint8Array` or synchronous
 * factory; use `resolveNativeAddon` when reading from compiled standalone
 * `embeddedFiles`. */
export function resolveNativeAddonSync(opts: ResolveNativeAddonOptions = {}): ResolvedNativeAddon | null {
  const early = resolveBeforeEmbedded(opts);
  if (early) return early;

  const standalone = isStandaloneProcess(opts.standalone);
  const expectedDigest = opts.embeddedExpectedDigest ?? undefined;
  if (expectedDigest && opts.embeddedGz !== null && opts.embeddedGz !== undefined) {
    const hostDir = opts.hostDir ?? dirsFor(opts.instance ?? '').host;
    const reused = tryReuseExistingAddon(hostDir, expectedDigest);
    if (reused) return { path: reused.path, source: 'embedded', digest: reused.digest };
  }

  let gz: Uint8Array | null = null;
  if (opts.embeddedGz instanceof Uint8Array) {
    gz = opts.embeddedGz;
  } else if (typeof opts.embeddedGz === 'function') {
    const maybe = opts.embeddedGz();
    if (maybe instanceof Uint8Array) gz = maybe;
  }
  if (gz) {
    const hostDir = opts.hostDir ?? dirsFor(opts.instance ?? '').host;
    // Extraction writes and verifies real files on the current host OS.
    const extracted = extractEmbeddedAddon(gz, hostDir, expectedDigest ? { expectedDigest } : undefined);
    return { path: extracted.path, source: 'embedded', digest: extracted.digest };
  }

  return resolveDev(opts, standalone);
}

const loadedByPath = new Map<string, NativeAddon>();

/** Clears the cached loaded addon instances (tests only). */
export function resetNativeAddonCache(): void {
  loadedByPath.clear();
  preloadedAddon = null;
  embeddedDigestsCache = null;
}

/** Loads the native N-API addon at `addonPath` via `process.dlopen` and checks
 * that its exported ABI version matches `NATIVE_ABI_VERSION`. */
export function loadNativeAddonAt(addonPath: string, opts?: { readonly dlopen?: DlopenFn; readonly bypassCache?: boolean }): NativeAddon {
  const fullPath = isAbsolute(addonPath) ? addonPath : resolve(addonPath);
  if (!opts?.bypassCache) {
    const cached = loadedByPath.get(fullPath);
    if (cached) return cached;
  }

  const dlopen = opts?.dlopen ?? (process.dlopen as DlopenFn);
  const mod: { exports: unknown } = { exports: {} };
  dlopen(mod, fullPath);
  if (!isNativeAddon(mod.exports)) {
    throw new Error(`Native addon at ${fullPath} does not export required ping/abiVersion symbols`);
  }
  const gotAbi = mod.exports.abiVersion();
  if (gotAbi !== NATIVE_ABI_VERSION) {
    throw new Error(`Native addon ABI mismatch at ${fullPath}: expected ${NATIVE_ABI_VERSION}, got ${gotAbi}`);
  }
  if (!opts?.bypassCache) loadedByPath.set(fullPath, mod.exports);
  return mod.exports;
}

/** Resolves and loads the core native addon asynchronously. Throws when no
 * addon binary can be located or if ABI validation fails. */
export async function loadNativeAddon(opts: LoadNativeAddonOptions = {}): Promise<NativeAddon> {
  const resolved = await resolveNativeAddon(opts);
  if (!resolved) {
    throw new Error(`Native addon not found (set ${brandEnv('NATIVE_ADDON')} or run native/build.sh release native)`);
  }
  return loadNativeAddonAt(resolved.path, { dlopen: opts.dlopen, bypassCache: opts.bypassCache });
}

/** Resolves and loads the core native addon synchronously (non-embedded or
 * pre-extracted paths). */
export function loadNativeAddonSync(opts: LoadNativeAddonOptions = {}): NativeAddon {
  const resolved = resolveNativeAddonSync(opts);
  if (!resolved) {
    throw new Error(`Native addon not found (set ${brandEnv('NATIVE_ADDON')} or run native/build.sh release native)`);
  }
  return loadNativeAddonAt(resolved.path, { dlopen: opts.dlopen, bypassCache: opts.bypassCache });
}

/** Resolves and loads the core native addon synchronously, returning `null`
 * only when no addon binary is present on disk. Still throws if a binary is
 * present but fails `dlopen` or ABI validation. */
export function tryLoadNativeAddonSync(opts: LoadNativeAddonOptions = {}): NativeAddon | null {
  const resolved = resolveNativeAddonSync(opts);
  if (!resolved) return null;
  return loadNativeAddonAt(resolved.path, { dlopen: opts.dlopen, bypassCache: opts.bypassCache });
}

/** Extracts an embedded native addon (when running as a compiled standalone
 * executable) into `hostDir` and loads it into the process-wide cache so later
 * synchronous callers (`tryLoadNativeAddonSync`) find it immediately. */
let preloadedAddon: NativeAddon | null = null;

export async function preloadNativeAddon(opts: LoadNativeAddonOptions = {}): Promise<NativeAddon | null> {
  const resolved = await resolveNativeAddon(opts);
  if (!resolved) return null;
  const addon = loadNativeAddonAt(resolved.path, { dlopen: opts.dlopen, bypassCache: opts.bypassCache });
  if (!opts.bypassCache) preloadedAddon = addon;
  return addon;
}

/** Returns true when `preloadNativeAddon` or `getLoadedNativeAddonSync` has
 * already loaded the native addon into this process (side-effect-free). */
export function hasPreloadedNativeAddon(): boolean {
  return preloadedAddon !== null;
}

/** Returns the preloaded addon (if `preloadNativeAddon` succeeded earlier in
 * this process) or resolves and loads synchronously. */
export function getLoadedNativeAddonSync(opts: LoadNativeAddonOptions = {}): NativeAddon | null {
  if (!opts.bypassCache && !opts.addonPath && preloadedAddon) return preloadedAddon;
  const addon = tryLoadNativeAddonSync(opts);
  if (addon && !opts.bypassCache && !opts.addonPath) preloadedAddon = addon;
  return addon;
}
