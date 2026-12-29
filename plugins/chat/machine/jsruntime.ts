// @state chat-js-runtime | Machine data directory, host directory and pinned JS runtime | runtime probe, pin change or staging mismatch | resolve Tier 1 external node/bun, Tier 2 managed js-runtime, or Tier 3 built-in fallback | prune unused managed runtime versions and staging leftovers | Resolved chat-host launch command
//
// 3-tier JS runtime resolution and managed `js-runtime` lifecycle for
// standalone ESM `chat-host.mjs`:
//   - Tier 1: Probe `${ENV_PREFIX}JS_RUNTIME`, `PATH`, and common user install
//     locations (`~/.bun/bin/bun`, `~/.nvm/versions/node/*/bin/node`,
//     `~/.fnm/node-versions/*/installation/bin/node`, `~/.volta/bin/node`,
//     `/opt/homebrew/bin/node`, `/usr/local/bin/node`) for `node >= 22.13.0`
//     or `bun >= 1.4.0` with working `node:sqlite` and `node:worker_threads`
//     via bounded `execFile` (no shell).
//   - Tier 2: Verify/install pinned `js-runtime` archive under
//     `<base>/deps/js-runtime/<version>/` via `#machine/artifacts.ts` (SHA-256
//     verified before unpack, safe yauzl ZIP extraction, atomic rename, 14-day
//     retention pruning) and launch `<runtime> <hostDir>/chat-host.mjs`.
//   - Tier 3: Immediate built-in `<slug> chat-host` fallback when
//     `chat-host.mjs` is not staged, no qualifying external/managed runtime
//     is available, or a runtime fails its startup readiness trial.
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { posix } from 'node:path';
import {
  JS_RUNTIME,
  JS_RUNTIME_BIN_NAME,
  JS_RUNTIME_DIR,
  JS_RUNTIME_MIN_BUN,
  JS_RUNTIME_MIN_NODE,
  JS_RUNTIME_PLATFORMS,
  MAX_JS_RUNTIME_ARCHIVE,
  MAX_JS_RUNTIME_UNPACKED,
  detectHostJsRuntimePlatform,
  isQualifiedRuntimeVersion,
  jsRuntimeBin,
  jsRuntimeDir,
  parseRuntimeVersionOutput,
  sortRuntimeVersionsDesc,
  type JsRuntimePlatform,
} from '../../../backend/shared/artifacts/pins/js-runtime.ts';
import { isSafeFilename, isValidSemver, isValidSha256 } from '../../../backend/shared/artifacts/manifest.ts';
import { ensurePrivateDir } from '../../../backend/shared/host/hostdirs.ts';
import { isExecutable } from '../../../backend/shared/host/path.ts';
import { read, write } from '../../../backend/shared/host/userfile.ts';
import { env as brandEnv } from '../../../backend/shared/lib/brand.ts';
import type { Logger } from '../../../backend/shared/lib/log.ts';
import {
  digestOf,
  download,
  prune,
  receive,
  staged,
  unpackZip,
  type ArtifactRoot,
  type Staged,
} from '../../../backend/machine/artifacts.ts';
import { carriedFile, type Carried } from '../../../backend/machine/exefile.ts';
import { cleanStart, runtimeArgv, type ExternalRuntimeKind } from '../shared/runtimecommand.ts';

/** Starts run under the transition lock, in a new launcher process each
 * time. Remember failed binaries across attempts without retaining paths. */
export function runtimeFailures(run: string) {
  const path = posix.join(run, 'chat.runtime-failures');
  const lifetime = 3_600_000;
  const key = (bin: string) => createHash('sha256').update(bin).digest('hex');
  const failures = new Map<string, number>();
  try {
    const { data } = read(path, { private: true, uid: process.getuid!(), maxBytes: 4096 });
    const now = Date.now();
    if (data) {
      for (const [hash, expiry] of Object.entries(JSON.parse(data.toString('utf8')))) {
        if (isValidSha256(hash) && typeof expiry === 'number' && expiry > now && expiry <= now + lifetime) failures.set(hash, expiry);
      }
    }
  } catch {
    // Failure history is optional. A broken record must never prevent startup.
  }
  return {
    avoid: (bin: string) => (failures.get(key(bin)) ?? 0) > Date.now(),
    record(bin: string) {
      failures.set(key(bin), Date.now() + lifetime);
      try {
        const recent = Object.fromEntries([...failures].slice(-16));
        write(path, JSON.stringify(recent), { private: true, lock: false });
      } catch {
        // The built-in runtime must still be available on a full disk.
      }
    },
  };
}

/** Environment variable naming an explicit external Node/Bun executable override. */
export const JS_RUNTIME_ENV = brandEnv('JS_RUNTIME');

/** Environment variable naming an explicit standalone `chat-host.mjs` bundle (dev/tests). */
export const CHAT_HOST_BUNDLE_ENV = brandEnv('CHAT_HOST_BUNDLE');

/** Embedded gzipped asset name inside compiled executables (`backend/scripts/build.ts`). */
export const CHAT_HOST_EMBED_NAME = 'chat-host.mjs.gz';

/** Staged filename inside `<hostDir>/` (protected by `backend/machine/housekeeping.ts`). */
export const CHAT_HOST_BUNDLE_NAME = 'chat-host.mjs';

/** Active overridden JS runtime pin file in `<base>` (outside `deps/js-runtime/` so prune keeps it). */
export const ACTIVE_JS_RUNTIME_PIN_FILE = 'js-runtime.pin.json';

/** Verification sidecar written inside `<base>/deps/js-runtime/<version>/` (mode 0600). */
const VERIFIED_META_FILE = '.verified.json';

const DAY = 24 * 60 * 60_000;
/** Unused managed runtime versions expire after 14 days. */
export const JS_RUNTIME_RETENTION_MS = 14 * DAY;
/** Interrupted staging directories/files expire after 24 hours. */
export const JS_RUNTIME_STAGING_MS = DAY;
/** Stale `<hostDir>/.chat-host.mjs.tmp-*` staging files expire after 1 hour. */
const BUNDLE_STAGING_MS = 60 * 60_000;
/** Maximum allowed size for a staged `chat-host.mjs` bundle (32 MiB). */
const MAX_CHAT_HOST_BUNDLE_BYTES = 32 << 20;
/** Default bounded timeout for `node --version` / `bun --version` probe. */
export const DEFAULT_PROBE_TIMEOUT_MS = 3000;

export interface ProbedRuntime {
  readonly kind: ExternalRuntimeKind;
  readonly bin: string;
  readonly version: string;
  readonly source: 'env' | 'path' | 'common';
}

export interface JsRuntimeWirePin {
  readonly version: string;
  readonly platform: JsRuntimePlatform;
  readonly file: string;
  readonly sha256: string;
  readonly sizeBytes?: number;
  readonly entry: string;
}

export type ExecVersionProbe = (bin: string, signal?: AbortSignal) => Promise<string | null>;
export type ExecCapabilityProbe = (bin: string, signal?: AbortSignal) => Promise<boolean>;

export interface ProbeJsRuntimeOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly home?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly logger?: Logger;
  /** Executables to leave out: a host did not start with them lately. */
  readonly avoid?: (bin: string) => boolean;
  /** Injectable executable check (tests). */
  readonly isExec?: (path: string) => Promise<boolean>;
  /** Injectable directory listing (tests). */
  readonly listDir?: (dir: string) => Promise<readonly string[]>;
  /** Injectable version execution probe (tests). */
  readonly execVersion?: ExecVersionProbe;
  /** Injectable capability check verifying `node:sqlite` + `node:worker_threads` (tests). */
  readonly execCapabilities?: ExecCapabilityProbe;
}

export interface RuntimeCandidate {
  readonly kind: ExternalRuntimeKind | 'auto';
  readonly bin: string;
  readonly source: 'env' | 'path' | 'common';
}

/** Validates and normalizes a wire/stored managed JS runtime pin, or undefined if invalid. */
export function normalizeJsRuntimePin(raw: unknown): JsRuntimeWirePin | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.version !== 'string' ||
    !isValidSemver(r.version) ||
    typeof r.platform !== 'string' ||
    !(JS_RUNTIME_PLATFORMS as readonly string[]).includes(r.platform) ||
    typeof r.file !== 'string' ||
    !isSafeFilename(r.file) ||
    typeof r.sha256 !== 'string' ||
    !isValidSha256(r.sha256)
  ) {
    return undefined;
  }
  const entry = r.entry === undefined ? JS_RUNTIME_BIN_NAME : r.entry;
  if (typeof entry !== 'string' || !isSafeFilename(entry)) return undefined;
  let sizeBytes: number | undefined;
  if (r.sizeBytes !== undefined) {
    if (typeof r.sizeBytes !== 'number' || !Number.isSafeInteger(r.sizeBytes) || r.sizeBytes <= 0 || r.sizeBytes > MAX_JS_RUNTIME_ARCHIVE) {
      return undefined;
    }
    sizeBytes = r.sizeBytes;
  }
  return Object.freeze({
    version: r.version,
    platform: r.platform as JsRuntimePlatform,
    file: r.file,
    sha256: r.sha256,
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    entry,
  });
}

/** Builds the default compiled JS runtime pin for `platform`, or null if unsupported. */
export function defaultJsRuntimePin(platform: JsRuntimePlatform | null = detectHostJsRuntimePlatform()): JsRuntimeWirePin | null {
  if (!platform) return null;
  const art = JS_RUNTIME.artifacts[platform];
  if (!art) return null;
  return Object.freeze({
    version: JS_RUNTIME.version,
    platform,
    file: art.name,
    sha256: art.sha256,
    ...(art.sizeBytes !== undefined ? { sizeBytes: art.sizeBytes } : {}),
    entry: JS_RUNTIME_BIN_NAME,
  });
}

export function sameJsRuntimePin(a: JsRuntimeWirePin, b: JsRuntimeWirePin): boolean {
  return (
    a.version === b.version &&
    a.platform === b.platform &&
    a.file === b.file &&
    a.sha256 === b.sha256 &&
    a.entry === b.entry &&
    a.sizeBytes === b.sizeBytes
  );
}

export function jsRuntimePinKey(pin: JsRuntimeWirePin): string {
  return JSON.stringify([pin.version, pin.platform, pin.file, pin.sha256, pin.entry]);
}

/** Records the active overridden JS runtime pin in `<base>` (or removes it when reverting to `defaultPin`). */
export async function writeActiveJsRuntimePin(
  base: string,
  pin: JsRuntimeWirePin,
  defaultPin: JsRuntimeWirePin | null = defaultJsRuntimePin(),
): Promise<void> {
  const dst = posix.join(base, ACTIVE_JS_RUNTIME_PIN_FILE);
  if (defaultPin && sameJsRuntimePin(pin, defaultPin)) {
    await rm(dst, { force: true }).catch(() => {});
    return;
  }
  await mkdir(base, { recursive: true, mode: 0o700 });
  const tmp = `${dst}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(pin) + '\n', { mode: 0o600, flag: 'wx' });
    if (process.platform !== 'win32') await chmod(tmp, 0o600).catch(() => {});
    await rename(tmp, dst);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

/** Reads the active overridden JS runtime pin from `<base>` if present and valid; else undefined. */
export async function readActiveJsRuntimePin(base: string): Promise<JsRuntimeWirePin | undefined> {
  const p = posix.join(base, ACTIVE_JS_RUNTIME_PIN_FILE);
  try {
    const st = await lstat(p);
    if (!st.isFile() || st.size > 16 << 10) return undefined;
    return normalizeJsRuntimePin(JSON.parse(await readFile(p, 'utf8')));
  } catch {
    return undefined;
  }
}

function defaultListDir(dir: string): Promise<readonly string[]> {
  return readdir(dir).catch(() => []);
}

function inferKindFromPath(bin: string): ExternalRuntimeKind | 'auto' {
  const base = posix.basename(bin).toLowerCase();
  if (base === 'bun' || base.startsWith('bun-') || base.startsWith('bun.')) return 'bun';
  if (base === 'node' || base.startsWith('node-') || base.startsWith('node.') || base.startsWith('nodejs')) return 'node';
  return 'auto';
}

/** Enumerates candidate external JS runtime paths in priority order:
 * 1. `${ENV_PREFIX}JS_RUNTIME` (explicit override)
 * 2. `PATH` directories (`node`, `bun`)
 * 3. Common user locations (`~/.bun/bin/bun`, `~/.nvm/versions/node/<ver>/bin/node`,
 *    `~/.fnm/node-versions/<ver>/installation/bin/node`, `~/.volta/bin/node`,
 *    `/opt/homebrew/bin/node`, `/usr/local/bin/node`). */
export async function candidateRuntimePaths(
  opts: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly home?: string;
    readonly listDir?: (dir: string) => Promise<readonly string[]>;
  } = {},
): Promise<RuntimeCandidate[]> {
  const env = opts.env ?? process.env;
  const home = opts.home ?? env.HOME ?? '';
  const listDir = opts.listDir ?? defaultListDir;
  const out: RuntimeCandidate[] = [];
  const seen = new Set<string>();
  const add = (bin: string, kind: ExternalRuntimeKind | 'auto', source: RuntimeCandidate['source']) => {
    const trimmed = bin.trim();
    if (!trimmed || trimmed.includes('\0') || !posix.isAbsolute(trimmed)) return;
    const norm = posix.normalize(trimmed);
    if (seen.has(norm)) return;
    seen.add(norm);
    out.push({ kind, bin: norm, source });
  };

  // 1. Explicit override `${ENV_PREFIX}JS_RUNTIME`.
  const override = env[JS_RUNTIME_ENV]?.trim();
  if (override) {
    add(override, inferKindFromPath(override), 'env');
  }

  // 2. PATH entries (absolute directories only).
  const pathStr = env.PATH ?? '';
  for (const dir of pathStr.split(':')) {
    if (!dir || !posix.isAbsolute(dir)) continue;
    add(posix.join(dir, 'node'), 'node', 'path');
    add(posix.join(dir, 'bun'), 'bun', 'path');
  }

  // 3. Common user & package manager locations.
  if (home && posix.isAbsolute(home)) {
    add(posix.join(home, '.bun', 'bin', 'bun'), 'bun', 'common');

    const nvmRoot = posix.join(home, '.nvm', 'versions', 'node');
    for (const ver of sortRuntimeVersionsDesc(await listDir(nvmRoot))) {
      if (!ver || ver === '.' || ver === '..' || ver.includes('/') || ver.includes('\0')) continue;
      add(posix.join(nvmRoot, ver, 'bin', 'node'), 'node', 'common');
    }

    const fnmRoot = posix.join(home, '.fnm', 'node-versions');
    for (const ver of sortRuntimeVersionsDesc(await listDir(fnmRoot))) {
      if (!ver || ver === '.' || ver === '..' || ver.includes('/') || ver.includes('\0')) continue;
      add(posix.join(fnmRoot, ver, 'installation', 'bin', 'node'), 'node', 'common');
    }

    add(posix.join(home, '.volta', 'bin', 'node'), 'node', 'common');
  }

  add('/opt/homebrew/bin/node', 'node', 'common');
  add('/usr/local/bin/node', 'node', 'common');

  return out;
}

const CAPABILITY_CHECK_CODE =
  "const s=require('node:sqlite');const w=require('node:worker_threads');if(typeof s.DatabaseSync!=='function'||typeof w.Worker!=='function')process.exit(1);";

function buildProbeEnv(opts?: { readonly home?: string; readonly env?: Readonly<Record<string, string | undefined>> }): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin',
    HOME: opts?.home ?? opts?.env?.HOME ?? process.env.HOME ?? '/tmp',
    LC_ALL: 'C',
  };
  if (opts?.env?.VOLTA_HOME) out.VOLTA_HOME = opts.env.VOLTA_HOME;
  return out;
}

/** Runs `bin --version` safely via `execFile` (no shell) with bounded timeout and output cap. */
export function execRuntimeVersion(
  bin: string,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  signal?: AbortSignal,
  envOpts?: { readonly home?: string; readonly env?: Readonly<Record<string, string | undefined>> },
): Promise<string | null> {
  if (!bin || !posix.isAbsolute(bin) || bin.includes('\0')) return Promise.resolve(null);
  return new Promise((resolve) => {
    const child = execFile(
      bin,
      ['--version'],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 4096,
        windowsHide: true,
        signal,
        env: buildProbeEnv(envOpts),
      },
      (err, stdout) => {
        if (err || typeof stdout !== 'string') return resolve(null);
        resolve(stdout);
      },
    );
    child.on('error', () => resolve(null));
  });
}

/** Verifies `bin` can load `node:sqlite` (`DatabaseSync`) and
 * `node:worker_threads` (`Worker`) when started as the host is (rejecting
 * `--without-sqlite` builds and a bun that lacks runtimeArgv's options). */
export function execRuntimeCapabilities(
  kind: ExternalRuntimeKind,
  bin: string,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  signal?: AbortSignal,
  envOpts?: { readonly home?: string; readonly env?: Readonly<Record<string, string | undefined>> },
): Promise<boolean> {
  if (!bin || !posix.isAbsolute(bin) || bin.includes('\0')) return Promise.resolve(false);
  const [file, ...args] = runtimeArgv(kind, bin, '-e', CAPABILITY_CHECK_CODE);
  return new Promise((resolve) => {
    const child = execFile(
      file!,
      args,
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 4096,
        windowsHide: true,
        signal,
        env: buildProbeEnv(envOpts),
      },
      (err) => {
        resolve(!err);
      },
    );
    child.on('error', () => resolve(false));
  });
}

function classifyVersionOutput(
  hint: ExternalRuntimeKind | 'auto',
  stdout: string,
): { readonly kind: ExternalRuntimeKind; readonly version: string } | null {
  if (hint === 'node' || hint === 'bun') {
    const version = parseRuntimeVersionOutput(hint, stdout);
    if (!version || !isQualifiedRuntimeVersion(hint, version)) return null;
    return { kind: hint, version };
  }
  const trimmed = stdout.trim();
  if (trimmed.startsWith('v')) {
    const version = parseRuntimeVersionOutput('node', trimmed);
    if (version && isQualifiedRuntimeVersion('node', version)) return { kind: 'node', version };
  }
  const bunVersion = parseRuntimeVersionOutput('bun', trimmed);
  if (bunVersion && isQualifiedRuntimeVersion('bun', bunVersion)) return { kind: 'bun', version: bunVersion };
  return null;
}

/** Tier 1: Probes for a qualifying existing external JS runtime (`node >= 22.13.0`
 * or `bun >= 1.4.0` with working `node:sqlite` + `node:worker_threads`) in
 * priority order (`${ENV_PREFIX}JS_RUNTIME` -> `PATH` -> common user locations).
 * Returns null when none qualifies. */
export async function probeJsRuntime(opts: ProbeJsRuntimeOptions = {}): Promise<ProbedRuntime | null> {
  const isExec = opts.isExec ?? isExecutable;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const envOpts = { home: opts.home, env: opts.env };
  const execVersion: ExecVersionProbe = opts.execVersion ?? ((bin, sig) => execRuntimeVersion(bin, timeoutMs, sig, envOpts));
  const candidates = await candidateRuntimePaths({
    env: opts.env,
    home: opts.home,
    listDir: opts.listDir,
  });

  for (const cand of candidates) {
    opts.signal?.throwIfAborted();
    if (opts.avoid?.(cand.bin) || !(await isExec(cand.bin))) continue;
    const stdout = await execVersion(cand.bin, opts.signal).catch(() => null);
    if (!stdout) {
      if (cand.source === 'env') opts.logger?.(`chat: ${JS_RUNTIME_ENV}=${cand.bin} failed version probe`);
      continue;
    }
    const matched = classifyVersionOutput(cand.kind, stdout);
    if (!matched) {
      if (cand.source === 'env') {
        opts.logger?.(
          `chat: ${JS_RUNTIME_ENV}=${cand.bin} does not meet minimum version (need node >= ${JS_RUNTIME_MIN_NODE} or bun >= ${JS_RUNTIME_MIN_BUN})`,
        );
      }
      continue;
    }
    const capable = await (
      opts.execCapabilities
        ? opts.execCapabilities(cand.bin, opts.signal)
        : opts.execVersion
          ? Promise.resolve(true)
          : execRuntimeCapabilities(matched.kind, cand.bin, timeoutMs, opts.signal, envOpts)
    ).catch(() => false);
    if (!capable) {
      if (cand.source === 'env') {
        opts.logger?.(`chat: ${JS_RUNTIME_ENV}=${cand.bin} lacks required node:sqlite or node:worker_threads support`);
      }
      continue;
    }
    return { kind: matched.kind, bin: cand.bin, version: matched.version, source: cand.source };
  }
  return null;
}

// ---- Tier 2: Managed js-runtime store (<base>/deps/js-runtime/<version>/) ----

interface VerifiedRuntimeMeta {
  readonly version: string;
  readonly file: string;
  readonly archiveSha256: string;
  readonly entry: string;
  readonly entrySha256: string;
}

async function readVerifiedMeta(dir: string): Promise<VerifiedRuntimeMeta | null> {
  const p = posix.join(dir, VERIFIED_META_FILE);
  try {
    const st = await lstat(p);
    if (!st.isFile() || st.size > 16 << 10) return null;
    const raw = JSON.parse(await readFile(p, 'utf8')) as Partial<VerifiedRuntimeMeta>;
    if (
      typeof raw.version !== 'string' ||
      typeof raw.file !== 'string' ||
      typeof raw.archiveSha256 !== 'string' ||
      !isValidSha256(raw.archiveSha256) ||
      typeof raw.entry !== 'string' ||
      !isSafeFilename(raw.entry) ||
      typeof raw.entrySha256 !== 'string' ||
      !isValidSha256(raw.entrySha256)
    ) {
      return null;
    }
    return raw as VerifiedRuntimeMeta;
  } catch {
    return null;
  }
}

export async function runtimeEntryOk(dir: string, pin: JsRuntimeWirePin): Promise<boolean> {
  try {
    const meta = await readVerifiedMeta(dir);
    if (!meta) return false;
    if (meta.version !== pin.version || meta.file !== pin.file || meta.archiveSha256 !== pin.sha256 || meta.entry !== pin.entry) {
      return false;
    }
    const bin = posix.join(dir, pin.entry);
    const st = await lstat(bin);
    if (!st.isFile() || (st.mode & 0o100) === 0) return false;
    return (await digestOf(bin)) === meta.entrySha256;
  } catch {
    return false;
  }
}

const versionLocks = new Map<string, Promise<void>>();

export interface JsRuntimeStoreOptions {
  /** Instance data directory (`<base>`). */
  readonly base: string;
  readonly logger: Logger;
  readonly pin: JsRuntimeWirePin;
  readonly downloadMs?: number;
  /** Optional smoke-check override for extracted runtime binary (tests). */
  readonly verifyExecutable?: (bin: string, signal?: AbortSignal) => Promise<void>;
}

/** Manages independently installed `js-runtime` versions under
 * `<base>/deps/js-runtime/<version>/` via the unified `#machine/artifacts.ts`
 * download, receive, ZIP extraction, and retention pipeline. */
export class JsRuntimeStore {
  readonly pin: JsRuntimeWirePin;
  readonly root: ArtifactRoot;
  readonly dir: string;
  readonly bin: string;
  private readonly logger: Logger;
  private readonly downloadMs: number;
  private readonly lockKey: string;
  private readonly verifyExecutable: (bin: string, signal?: AbortSignal) => Promise<void>;

  constructor(o: JsRuntimeStoreOptions) {
    this.pin = o.pin;
    this.root = { root: posix.join(o.base, JS_RUNTIME_DIR) };
    this.dir = jsRuntimeDir(o.base, this.pin.version);
    this.bin = jsRuntimeBin(o.base, this.pin.version, this.pin.entry);
    this.logger = o.logger;
    this.downloadMs = o.downloadMs ?? 10 * 60_000;
    this.lockKey = `${posix.normalize(o.base)}\0${this.pin.version}`;
    this.verifyExecutable =
      o.verifyExecutable ??
      (async (bin, signal) => {
        const out = await execRuntimeVersion(bin, 10_000, signal);
        if (!out) throw new Error(`managed js-runtime ${this.pin.version} failed to execute --version`);
        const parsed = classifyVersionOutput('auto', out);
        if (!parsed) throw new Error(`managed js-runtime ${this.pin.version} reported unsupported version: ${out.trim()}`);
        const capable = await execRuntimeCapabilities(parsed.kind, bin, 10_000, signal);
        if (!capable) throw new Error(`managed js-runtime ${this.pin.version} lacks required node:sqlite or node:worker_threads support`);
      });
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const prev = versionLocks.get(this.lockKey) ?? Promise.resolve();
    const run = prev.then(fn);
    const tail = run.then(
      () => {},
      () => {},
    );
    versionLocks.set(this.lockKey, tail);
    void tail.then(() => {
      if (versionLocks.get(this.lockKey) === tail) versionLocks.delete(this.lockKey);
    });
    return run;
  }

  /** Whether the pinned version is installed and verified on disk; touches its mtime on hit. */
  async installed(now = new Date()): Promise<boolean> {
    if (!(await runtimeEntryOk(this.dir, this.pin))) return false;
    await utimes(this.dir, now, now).catch(() => {});
    return true;
  }

  /** Downloads the pinned archive on the machine (curl/wget) and installs it; returns true if downloaded. */
  fetch(url: string, o: { env: Record<string, string>; signal: AbortSignal }): Promise<boolean> {
    return this.locked(async () => {
      if (await this.installed()) return false;
      await ensurePrivateDir(this.root.root, 'managed js-runtime directory');
      const s = await download(this.root, url, { env: o.env, signal: o.signal, max: MAX_JS_RUNTIME_ARCHIVE, timeoutMs: this.downloadMs });
      try {
        await this.install(s, undefined, o.signal);
      } finally {
        await rm(s.file, { force: true });
      }
      return true;
    });
  }

  /** Installs a Hub-uploaded archive received in chunks. */
  receive(chunks: AsyncIterable<Buffer>, signal?: AbortSignal): Promise<void> {
    return this.locked(async () => {
      await ensurePrivateDir(this.root.root, 'managed js-runtime directory');
      const s = await receive(this.root, chunks, MAX_JS_RUNTIME_ARCHIVE);
      try {
        await this.install(s, undefined, signal);
      } finally {
        await rm(s.file, { force: true });
      }
    });
  }

  /** Verifies SHA-256 of the staged ZIP before extraction, unpacks safely with
   * yauzl, smoke-checks `--version`, and atomically swaps `<base>/deps/js-runtime/<version>/`. */
  private async install(s: Staged, now = new Date(), signal?: AbortSignal): Promise<void> {
    if (s.digest !== this.pin.sha256) {
      throw new Error(`${this.pin.file}: sha256 ${s.digest} does not match pinned ${this.pin.sha256}`);
    }
    const tmp = staged(this.root, 'install');
    await mkdir(tmp, { mode: 0o700 });
    try {
      const keep = (rel: string) => rel === this.pin.entry;
      await unpackZip(s.file, tmp, MAX_JS_RUNTIME_UNPACKED, { strip: 1, keep, defaultFileMode: 0o700 });
      const binTmp = posix.join(tmp, this.pin.entry);
      const existsAfterStrip1 = await lstat(binTmp)
        .then((st) => st.isFile())
        .catch(() => false);
      if (!existsAfterStrip1) {
        // Fallback for flat archives with no top-level directory.
        await unpackZip(s.file, tmp, MAX_JS_RUNTIME_UNPACKED, { strip: 0, keep, defaultFileMode: 0o700 });
      }
      const binStat = await lstat(binTmp).catch(() => null);
      if (!binStat?.isFile()) throw new Error(`${this.pin.file}: archive does not contain ${this.pin.entry}`);
      if (process.platform !== 'win32') await chmod(binTmp, 0o700);
      await this.verifyExecutable(binTmp, signal);
      const entrySha256 = await digestOf(binTmp);
      const meta: VerifiedRuntimeMeta = {
        version: this.pin.version,
        file: this.pin.file,
        archiveSha256: this.pin.sha256,
        entry: this.pin.entry,
        entrySha256,
      };
      await writeFile(posix.join(tmp, VERIFIED_META_FILE), JSON.stringify(meta) + '\n', { mode: 0o600, flag: 'wx' });
      if (process.platform !== 'win32') {
        await chmod(posix.join(tmp, VERIFIED_META_FILE), 0o600);
        await chmod(tmp, 0o700);
      }
      await utimes(tmp, now, now);
      const old = staged(this.root, 'old');
      let moved = false;
      try {
        await rename(this.dir, old);
        moved = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
      try {
        await rename(tmp, this.dir);
      } catch (e) {
        if (moved) await rename(old, this.dir).catch(() => {});
        throw e;
      }
      if (moved) await rm(old, { recursive: true, force: true });
    } finally {
      await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
    this.logger(`chat: installed managed js-runtime ${this.pin.version} (${this.pin.platform})`);
    await this.prune(now, this.pin.version);
  }

  /** Removes unused managed runtime versions past 14 days (except `keep`) and stale staging after 24 hours. */
  prune(now: Date, keep = ''): Promise<void> {
    return prune(this.root, keep, now, {
      retentionMs: JS_RUNTIME_RETENTION_MS,
      stagingMs: JS_RUNTIME_STAGING_MS,
      logger: this.logger,
      what: 'chat: managed js-runtime',
    });
  }
}

// ---- Staging standalone chat-host.mjs into <hostDir>/chat-host.mjs (0600, atomic rename) ----

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function existingFileDigest(path: string): Promise<string> {
  try {
    const st = await lstat(path);
    if (!st.isFile() || st.size > MAX_CHAT_HOST_BUNDLE_BYTES) return '';
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) return '';
    return await digestOf(path);
  } catch {
    return '';
  }
}

async function writeBundleAtomically(dest: string, bytes: Uint8Array, digest: string, skipExistingCheck = false): Promise<string> {
  const dir = posix.dirname(dest);
  if (!skipExistingCheck) {
    await ensurePrivateDir(dir, 'chat-host bundle directory');

    if ((await existingFileDigest(dest)) === digest) {
      const now = new Date();
      await utimes(dest, now, now).catch(() => {});
      return dest;
    }
  }

  const tmpPrefix = `.${CHAT_HOST_BUNDLE_NAME}.tmp-`;
  try {
    for (const entry of await readdir(dir)) {
      if (!entry.startsWith(tmpPrefix)) continue;
      const p = posix.join(dir, entry);
      const st = await lstat(p).catch(() => null);
      if (st && Date.now() - st.mtimeMs > BUNDLE_STAGING_MS) await rm(p, { force: true }).catch(() => {});
    }
  } catch {
    // best-effort stale temp cleanup
  }

  const tmp = posix.join(dir, `${tmpPrefix}${process.pid}-${randomBytes(6).toString('hex')}`);
  const fh = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    let off = 0;
    while (off < bytes.byteLength) {
      const { bytesWritten } = await fh.write(bytes, off, bytes.byteLength - off);
      if (bytesWritten <= 0) throw new Error('short write staging chat-host.mjs');
      off += bytesWritten;
    }
    await fh.sync();
    await fh.close();
    if (process.platform !== 'win32') await chmod(tmp, 0o600);
    await rename(tmp, dest);
  } catch (e) {
    await fh.close().catch(() => {});
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }

  if ((await existingFileDigest(dest)) !== digest) {
    throw new Error(`staged ${dest} failed SHA-256 verification`);
  }
  return dest;
}

export interface StageChatHostBundleOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Injectable carried embedded file reader (tests). */
  readonly carried?: () => Promise<Carried | null>;
  /** Optional source/dev bundle path to stage if not running compiled. */
  readonly devBundlePath?: string;
}

/** Stages standalone ESM `chat-host.mjs` into `<hostDir>/chat-host.mjs`
 * (mode `0600`, atomic rename, SHA-256 verified) and returns its absolute path,
 * or `null` when no standalone bundle is available (dev/unbuilt source fallback). */
export async function stageChatHostBundle(hostDir: string, opts: StageChatHostBundleOptions = {}): Promise<string | null> {
  const env = opts.env ?? process.env;
  const dest = posix.join(hostDir, CHAT_HOST_BUNDLE_NAME);

  // 1. Explicit env override `${ENV_PREFIX}CHAT_HOST_BUNDLE` (dev/tests).
  const envPath = env[CHAT_HOST_BUNDLE_ENV]?.trim();
  if (envPath && posix.isAbsolute(envPath)) {
    const st = await stat(envPath).catch(() => null);
    if (st?.isFile() && st.size > 0 && st.size <= MAX_CHAT_HOST_BUNDLE_BYTES) {
      const bytes = await readFile(envPath);
      return writeBundleAtomically(dest, bytes, sha256Hex(bytes));
    }
  }

  // 2. Compiled executable's embedded `chat-host.mjs.gz`.
  const c = await (opts.carried ? opts.carried() : carriedFile(CHAT_HOST_EMBED_NAME));
  if (c) {
    await ensurePrivateDir(hostDir, 'chat-host bundle directory');
    if ((await existingFileDigest(dest)) === c.digest) {
      const now = new Date();
      await utimes(dest, now, now).catch(() => {});
      return dest;
    }
    const gz = typeof c.gz === 'function' ? await c.gz() : c.gz;
    const { gunzipSync } = await import('node:zlib');
    const raw = gunzipSync(gz, { maxOutputLength: MAX_CHAT_HOST_BUNDLE_BYTES });
    const digest = sha256Hex(raw);
    if (digest !== c.digest) throw new Error('embedded chat-host.mjs.gz digest mismatch');
    return writeBundleAtomically(dest, raw, digest, true);
  }

  // 3. Optional dev/source pre-built bundle path (e.g. dist/chat-host.mjs).
  if (opts.devBundlePath && posix.isAbsolute(opts.devBundlePath)) {
    const st = await stat(opts.devBundlePath).catch(() => null);
    if (st?.isFile() && st.size > 0 && st.size <= MAX_CHAT_HOST_BUNDLE_BYTES) {
      const bytes = await readFile(opts.devBundlePath);
      return writeBundleAtomically(dest, bytes, sha256Hex(bytes));
    }
  }

  return null;
}

// ---- 3-Tier Chat Host Launch Resolution ----

export type ChatHostRuntimeChoice =
  | {
      readonly tier: 1;
      readonly source: 'env' | 'system';
      readonly kind: ExternalRuntimeKind;
      readonly bin: string;
      readonly version: string;
    }
  | {
      readonly tier: 2;
      readonly source: 'managed';
      readonly kind: ExternalRuntimeKind;
      readonly bin: string;
      readonly version: string;
    }
  | {
      readonly tier: 3;
      readonly source: 'builtin';
      readonly kind: 'builtin';
      readonly reason: 'no_bundle' | 'no_runtime' | 'quarantined' | 'trial_failed';
    };

/** Formats a ChatHostRuntimeChoice into a single consistent startup log line. */
export function formatRuntimeChoice(choice: ChatHostRuntimeChoice): string {
  if (choice.tier === 3) {
    return `chat: runtime tier=3 source=builtin kind=builtin reason=${choice.reason}`;
  }
  return `chat: runtime tier=${choice.tier} source=${choice.source} kind=${choice.kind} version=${choice.version} bin=${choice.bin}`;
}

export type ManagedRuntimeState =
  | { readonly status: 'installed'; readonly kind: ExternalRuntimeKind; readonly bin: string; readonly version: string }
  | { readonly status: 'quarantined'; readonly bin: string; readonly version: string }
  | { readonly status: 'absent' };

/** Inspects whether the active/default Tier 2 managed js-runtime is installed,
 * quarantined after a recent failure, or absent. */
export async function inspectManagedRuntime(o: {
  readonly base: string;
  readonly logger: Logger;
  readonly managedPin?: JsRuntimeWirePin | null;
  readonly verifyExecutable?: (bin: string, signal?: AbortSignal) => Promise<void>;
  readonly avoid?: (bin: string) => boolean;
}): Promise<ManagedRuntimeState> {
  const pin = o.managedPin !== undefined ? o.managedPin : ((await readActiveJsRuntimePin(o.base)) ?? defaultJsRuntimePin());
  if (!pin) return { status: 'absent' };
  const store = new JsRuntimeStore({ base: o.base, logger: o.logger, pin, verifyExecutable: o.verifyExecutable });
  if (o.avoid?.(store.bin)) return { status: 'quarantined', bin: store.bin, version: pin.version };
  if (await store.installed()) {
    return {
      status: 'installed',
      kind: inferKindFromPath(pin.entry) === 'node' ? 'node' : 'bun',
      bin: store.bin,
      version: pin.version,
    };
  }
  return { status: 'absent' };
}

export type ResolvedChatHostLaunch =
  | {
      readonly choice: Extract<ChatHostRuntimeChoice, { readonly tier: 1 | 2 }>;
      readonly bundle: string;
      readonly argv: string[];
    }
  | {
      readonly choice: Extract<ChatHostRuntimeChoice, { readonly tier: 3 }>;
      readonly argv: string[];
    };

export interface ResolveLaunchOptions {
  readonly base: string;
  readonly host: string;
  readonly run: string;
  readonly home: string;
  readonly env: Record<string, string>;
  readonly logger: Logger;
  readonly signal?: AbortSignal;
  /** Built-in fallback command prefix (`selfCommand()`). */
  readonly builtinCommand: () => string[];
  /** Explicit bundle stager (defaults to `stageChatHostBundle`). */
  readonly stageBundle?: () => Promise<string | null>;
  /** Explicit Tier 1 prober (defaults to `probeJsRuntime`). */
  readonly probeRuntime?: (signal?: AbortSignal) => Promise<ProbedRuntime | null>;
  /** Explicit Tier 2 managed runtime pin (defaults to active pin -> compiled pin). */
  readonly managedPin?: JsRuntimeWirePin | null;
  /** Injectable verifyExecutable for Tier 2 store (tests). */
  readonly verifyExecutable?: (bin: string, signal?: AbortSignal) => Promise<void>;
  /** Runtimes a host did not start with lately. */
  readonly avoid?: (bin: string) => boolean;
}

/** Resolves the chat-host command across the intentional 3-tier order:
 *   - Tier 1: `${ENV_PREFIX}JS_RUNTIME` explicit override or probed system
 *     `node >= 22.13.0` / `bun >= 1.4.0` + `<hostDir>/chat-host.mjs`
 *   - Tier 2: Verified managed `js-runtime` in `<base>/deps/js-runtime/<version>/`
 *     + `<hostDir>/chat-host.mjs`
 *   - Tier 3: Immediate built-in `<slug> chat-host` fallback. */
export async function resolveChatHostLaunch(o: ResolveLaunchOptions): Promise<ResolvedChatHostLaunch> {
  const builtin = (reason: 'no_bundle' | 'no_runtime' | 'quarantined'): ResolvedChatHostLaunch => ({
    choice: { tier: 3, source: 'builtin', kind: 'builtin', reason },
    argv: [...o.builtinCommand(), 'chat-host', '--base', o.base, '--run', o.run, '--host', o.host],
  });

  let bundle: string | null = null;
  try {
    bundle = await (o.stageBundle ? o.stageBundle() : stageChatHostBundle(o.host, { env: o.env }));
  } catch (e) {
    o.logger(`chat: staging chat-host.mjs failed (${(e as Error).message}); falling back to built-in chat-host`);
    return builtin('no_bundle');
  }
  if (!bundle) return builtin('no_bundle');
  const script = bundle;
  const external = (kind: ExternalRuntimeKind, bin: string) => cleanStart(runtimeArgv(kind, bin, script, '--base', o.base, '--run', o.run));

  // Tier 1: Explicit `${ENV_PREFIX}JS_RUNTIME` override, then system node (>=22.13.0) / bun (>=1.4.0).
  const probed = await (o.probeRuntime
    ? o.probeRuntime(o.signal)
    : probeJsRuntime({ env: o.env, home: o.home, signal: o.signal, logger: o.logger, avoid: o.avoid }));
  if (probed && !o.avoid?.(probed.bin)) {
    return {
      choice: {
        tier: 1,
        source: probed.source === 'env' ? 'env' : 'system',
        kind: probed.kind,
        bin: probed.bin,
        version: probed.version,
      },
      bundle,
      argv: external(probed.kind, probed.bin),
    };
  }

  // Tier 2: Verified managed js-runtime in `<base>/deps/js-runtime/<version>/`.
  const managed = await inspectManagedRuntime(o);
  if (managed.status === 'quarantined') return builtin('quarantined');
  if (managed.status === 'installed') {
    return {
      choice: {
        tier: 2,
        source: 'managed',
        kind: managed.kind,
        bin: managed.bin,
        version: managed.version,
      },
      bundle,
      argv: external(managed.kind, managed.bin),
    };
  }

  // Tier 3: Immediate built-in `<slug> chat-host` fallback.
  return builtin('no_runtime');
}
