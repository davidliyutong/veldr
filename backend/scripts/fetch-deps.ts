// Fetches and verifies the pinned native submodule releases (deps.ts) into
// dist/deps/ and web/src/vt/:
//   - vt:         web/src/vt/{ghostty-vt.wasm,LICENSE}
//   - encoder:    dist/deps/encoder/encoder-linux-{amd64,arm64}.gz
//                 dist/deps/licenses/encoder/*
//   - gpupick:    dist/deps/gpupick/gpupick-linux-{amd64,arm64}.so + gpupick.sha256
//   - gui-helper: dist/deps/gui-helper/gui-helper-linux-{amd64,arm64} + gui-helper.sha256
//                 dist/deps/licenses/gui-helper/THIRD-PARTY-NOTICES
//   - ai-runtime: dist/deps/ai-runtime/<platform>/* (plus .staged-<platform>.json beside it)
//                 or dist/deps/ai-runtime-archives/<slug>-ai-runtime-<platform>.{tar.gz,zip}
//                 when --archives-only is passed
//
//   bun backend/scripts/fetch-deps.ts [--only vt,encoder,gpupick,gui-helper,ai-runtime] [--platform <plat|host|all>] [--archives-only]
//   bun backend/scripts/fetch-deps.ts --check
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  createReadStream,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { detectHostAiRuntimePlatform } from '../shared/ai-runtime/manifest.ts';
import { SLUG } from '../shared/lib/brand.ts';
import {
  ALL_SUBMODULES,
  ENCODER_LICENSES,
  MAX_AI_RUNTIME_ARCHIVE,
  MAX_DEP_ARCHIVE,
  MAX_DEP_BINARY,
  MAX_DEP_LICENSE,
  depUrlOf,
  type AiRuntimePlatform,
  type SubmoduleKind,
  type SubmoduleRelease,
} from './deps.ts';
import type { Artifact } from './hcdist.ts';

const REPO = join(import.meta.dir, '..', '..');
export const DEPS_DIR = join(REPO, 'dist', 'deps');
const CACHE_DIR = join(DEPS_DIR, 'cache');

export const CORE_SUBMODULES = ['vt', 'encoder', 'gpupick', 'gui-helper'] as const;
type CoreSubmoduleKind = (typeof CORE_SUBMODULES)[number];

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** Streams a file from disk into SHA-256 without buffering large archives in RAM. */
export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

function writeAtomic(path: string, data: Uint8Array, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, data, { mode });
    chmodSync(tmp, mode);
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function linkOrCopyAtomic(src: string, dest: string): void {
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  try {
    try {
      linkSync(src, tmp);
    } catch {
      copyFileSync(src, tmp);
    }
    renameSync(tmp, dest);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Returns the pinned AI runtime platform key for this host, or undefined if unsupported. */
export function hostAiRuntimePlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): AiRuntimePlatform | undefined {
  const isCustom = platform !== process.platform || arch !== process.arch;
  return detectHostAiRuntimePlatform({ platform, arch, ...(isCustom ? { musl: false } : {}) }) ?? undefined;
}

/** Resolves --platform (<plat|host|all|comma-list>) against the ai-runtime manifest. */
export function resolveAiRuntimePlatforms(
  spec: string | readonly string[] | undefined,
  rel: SubmoduleRelease,
  opts: { explicit?: boolean; hostPlatform?: NodeJS.Platform; hostArch?: string } = {},
): string[] {
  const available = Object.keys(rel.artifacts);
  if (Array.isArray(spec)) {
    for (const p of spec) {
      if (!(p in rel.artifacts)) throw new Error(`unknown ai-runtime platform "${p}" (expected ${available.join(', ')})`);
    }
    return [...spec];
  }
  const raw = (spec ?? '').trim();
  if (!raw || raw === 'host') {
    const host = hostAiRuntimePlatform(opts.hostPlatform, opts.hostArch);
    if (!host || !(host in rel.artifacts)) {
      if (opts.explicit) {
        throw new Error(
          `unsupported host platform for ai-runtime (${opts.hostPlatform ?? process.platform}/${opts.hostArch ?? process.arch}; expected ${available.join(', ')})`,
        );
      }
      return [];
    }
    return [host];
  }
  if (raw === 'all') return available;
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) return resolveAiRuntimePlatforms('host', rel, opts);
  const out: string[] = [];
  for (const p of items) {
    if (p === 'all') return available;
    if (p === 'host') {
      const h = resolveAiRuntimePlatforms('host', rel, opts);
      for (const x of h) if (!out.includes(x)) out.push(x);
      continue;
    }
    if (!(p in rel.artifacts)) throw new Error(`unknown ai-runtime platform "${p}" (expected ${available.join(', ')})`);
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

/** Streams a submodule release archive directly to disk while computing its
 * SHA-256 and enforcing maxBytes; never buffers the whole archive in memory. */
export async function fetchDepArchiveToFile(
  rel: SubmoduleRelease,
  a: Artifact,
  opts: {
    cacheDir?: string;
    maxBytes?: number;
    timeoutMs?: number;
    fetchFn?: typeof fetch;
  } = {},
): Promise<string> {
  const cacheDir = opts.cacheDir ?? CACHE_DIR;
  const maxBytes = opts.maxBytes ?? MAX_DEP_ARCHIVE;
  const timeoutMs = opts.timeoutMs ?? 15 * 60_000;
  const fetchFn = opts.fetchFn ?? fetch;
  const path = join(cacheDir, `${rel.repo}-v${rel.version}-${a.name}`);
  if (existsSync(path)) {
    if ((await sha256File(path)) === a.sha256) return path;
  }
  mkdirSync(cacheDir, { recursive: true });
  const url = depUrlOf(rel, a);
  const res = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`GET ${url}: ${res.status} ${res.statusText}`);
  const cl = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(cl) && cl > maxBytes) {
    await res.body.cancel().catch(() => {});
    throw new Error(`GET ${url}: more than ${maxBytes} bytes`);
  }
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const hash = createHash('sha256');
  let fd: number | undefined = openSync(tmp, 'w', 0o644);
  let n = 0;
  try {
    for await (const rawChunk of res.body) {
      const chunk = rawChunk instanceof Uint8Array ? rawChunk : Buffer.from(rawChunk);
      n += chunk.byteLength;
      if (n > maxBytes) throw new Error(`GET ${url}: more than ${maxBytes} bytes`);
      hash.update(chunk);
      let off = 0;
      while (off < chunk.byteLength) {
        off += writeSync(fd, chunk, off, chunk.byteLength - off);
      }
    }
    closeSync(fd);
    fd = undefined;
    const got = hash.digest('hex');
    if (got !== a.sha256) throw new Error(`${a.name}: sha256 ${got} does not match the pinned ${a.sha256}`);
    chmodSync(tmp, 0o644);
    renameSync(tmp, path);
    return path;
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
    }
    rmSync(tmp, { force: true });
    throw err;
  }
}

async function fetchDepArchive(rel: SubmoduleRelease, a: Artifact, cacheDir = CACHE_DIR, fetchFn?: typeof fetch): Promise<Buffer> {
  const path = await fetchDepArchiveToFile(rel, a, { cacheDir, maxBytes: MAX_DEP_ARCHIVE, timeoutMs: 5 * 60_000, fetchFn });
  return readFileSync(path);
}

/** Validates an archive member path before extraction. */
export function assertSafeArchiveEntry(rawPath: string, archiveName: string): void {
  const entry = rawPath.replace(/\r$/, '');
  if (!entry) return;
  if (entry.includes('\0')) throw new Error(`${archiveName}: entry contains NUL byte`);
  if (entry.startsWith('/') || entry.startsWith('\\') || /^[A-Za-z]:/.test(entry)) {
    throw new Error(`${archiveName}: absolute entry path "${entry}" is forbidden`);
  }
  const normalized = entry.replaceAll('\\', '/').replace(/^(\.\/)+/, '');
  if (!normalized || normalized === '.') return;
  for (const seg of normalized.split('/')) {
    if (seg === '..') throw new Error(`${archiveName}: path traversal entry "${entry}" is forbidden`);
  }
}

function execCapture(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 32 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
}

function listArchiveEntries(archivePath: string): string[] {
  if (archivePath.endsWith('.zip')) {
    try {
      return execCapture('unzip', ['-Z1', archivePath]).split('\n').filter(Boolean);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    try {
      return execCapture('tar', ['-tf', archivePath]).split('\n').filter(Boolean);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    return execCapture('python3', ['-c', 'import sys, zipfile; print("\\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))', archivePath])
      .split('\n')
      .filter(Boolean);
  }
  return execCapture('tar', ['-tzf', archivePath]).split('\n').filter(Boolean);
}

function unpackArchiveToDir(archivePath: string, destDir: string): void {
  if (archivePath.endsWith('.zip')) {
    try {
      execFileSync('unzip', ['-qo', archivePath, '-d', destDir], { stdio: ['ignore', 'pipe', 'pipe'] });
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    try {
      execFileSync('tar', ['-xf', archivePath, '-C', destDir], { stdio: ['ignore', 'pipe', 'pipe'] });
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    if (process.platform === 'win32') {
      execFileSync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `Expand-Archive -LiteralPath '${archivePath.replaceAll("'", "''")}' -DestinationPath '${destDir.replaceAll("'", "''")}' -Force`,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      return;
    }
    execFileSync('python3', ['-c', 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', archivePath, destDir], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return;
  }
  execFileSync('tar', ['-xzf', archivePath, '-C', destDir], { stdio: ['ignore', 'pipe', 'pipe'] });
}

interface WalkedTree {
  files: Record<string, string>;
  symlinks: Record<string, string>;
}

async function walkAndVerifyDir(rootDir: string, label: string): Promise<WalkedTree> {
  const realRoot = realpathSync(rootDir);
  const files: Record<string, string> = {};
  const symlinks: Record<string, string> = {};

  const visit = async (dir: string): Promise<void> => {
    const realDir = realpathSync(dir);
    if (realDir !== realRoot && !realDir.startsWith(realRoot + sep)) {
      throw new Error(`${label}: directory "${dir}" escapes extraction root`);
    }
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry);
      const rel = relative(rootDir, full).replaceAll('\\', '/');
      const st = lstatSync(full);
      if (st.isDirectory()) {
        await visit(full);
      } else if (st.isFile()) {
        files[rel] = await sha256File(full);
      } else if (st.isSymbolicLink()) {
        const target = readlinkSync(full);
        if (isAbsolute(target) || target.startsWith('\\') || /^[A-Za-z]:/.test(target)) {
          throw new Error(`${label}: symlink "${rel}" -> "${target}" uses an absolute target`);
        }
        const resolved = resolve(dirname(full), target);
        const relFromRoot = relative(rootDir, resolved);
        if (relFromRoot === '..' || relFromRoot.startsWith(`..${sep}`) || isAbsolute(relFromRoot)) {
          throw new Error(`${label}: symlink "${rel}" -> "${target}" escapes extraction root`);
        }
        symlinks[rel] = target;
      } else {
        throw new Error(`${label}: unsupported entry type at "${rel}"`);
      }
    }
  };

  await visit(rootDir);
  return { files, symlinks };
}

interface Stamp {
  pins: Record<string, string>;
  files: Record<string, string>;
}

interface AiRuntimeStamp {
  version: string;
  platform: string;
  archive: string;
  sha256: string;
  files: Record<string, string>;
  symlinks: Record<string, string>;
}

function pinMap(
  kinds: readonly CoreSubmoduleKind[],
  submodules: Record<SubmoduleKind, SubmoduleRelease> = ALL_SUBMODULES,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of kinds) {
    const rel = submodules[k];
    for (const [plat, a] of Object.entries(rel.artifacts)) out[`${k}:${plat}`] = `${rel.version}:${a.sha256}`;
  }
  return out;
}

function stampValid(
  stampPath: string,
  kinds: readonly CoreSubmoduleKind[],
  repoRoot: string,
  submodules: Record<SubmoduleKind, SubmoduleRelease> = ALL_SUBMODULES,
): boolean {
  if (!existsSync(stampPath)) return false;
  try {
    const stamp = JSON.parse(readFileSync(stampPath, 'utf8')) as Stamp;
    const wantPins = pinMap(kinds, submodules);
    for (const [k, v] of Object.entries(wantPins)) if (stamp.pins?.[k] !== v) return false;
    for (const [relPath, wantHash] of Object.entries(stamp.files ?? {})) {
      const full = join(repoRoot, relPath);
      if (!existsSync(full) || sha256(readFileSync(full)) !== wantHash) return false;
    }
    return Object.keys(stamp.files ?? {}).length > 0;
  } catch {
    return false;
  }
}

async function verifyStagedAiRuntimeDir(aiRootDir: string, plat: string, rel: SubmoduleRelease, a: Artifact): Promise<boolean> {
  const destDir = join(aiRootDir, plat);
  const stampPath = join(aiRootDir, `.staged-${plat}.json`);
  if (!existsSync(destDir) || !existsSync(stampPath)) return false;
  try {
    const stamp = JSON.parse(readFileSync(stampPath, 'utf8')) as AiRuntimeStamp;
    if (stamp.version !== rel.version || stamp.platform !== plat || stamp.archive !== a.name || stamp.sha256 !== a.sha256) {
      return false;
    }
    const wantFiles = stamp.files ?? {};
    const wantSymlinks = stamp.symlinks ?? {};
    if (Object.keys(wantFiles).length === 0) return false;
    const actual = await walkAndVerifyDir(destDir, `dist/deps/ai-runtime/${plat}`);
    const actualFileKeys = Object.keys(actual.files);
    const wantFileKeys = Object.keys(wantFiles);
    if (actualFileKeys.length !== wantFileKeys.length) return false;
    for (const k of wantFileKeys) if (actual.files[k] !== wantFiles[k]) return false;
    const actualSymKeys = Object.keys(actual.symlinks);
    const wantSymKeys = Object.keys(wantSymlinks);
    if (actualSymKeys.length !== wantSymKeys.length) return false;
    for (const k of wantSymKeys) if (actual.symlinks[k] !== wantSymlinks[k]) return false;
    return true;
  } catch {
    return false;
  }
}

export async function stageAiRuntime(
  platforms: readonly string[],
  opts: {
    repoRoot?: string;
    quiet?: boolean;
    submodules?: Record<SubmoduleKind, SubmoduleRelease>;
    archivesOnly?: boolean;
    fetchFn?: typeof fetch;
    maxBytes?: number;
  } = {},
): Promise<void> {
  if (platforms.length === 0) return;
  const root = opts.repoRoot ?? REPO;
  const submodules = opts.submodules ?? ALL_SUBMODULES;
  const rel = submodules['ai-runtime'];
  const depsDir = join(root, 'dist', 'deps');
  const cacheDir = join(depsDir, 'cache');
  const aiDir = join(depsDir, 'ai-runtime');
  const archivesDir = join(depsDir, 'ai-runtime-archives');

  for (const plat of platforms) {
    const a = rel.artifacts[plat];
    if (!a) throw new Error(`unknown ai-runtime platform "${plat}"`);
    const ext = plat.startsWith('windows-') ? 'zip' : 'tar.gz';

    if (opts.archivesOnly) {
      const archiveDest = join(archivesDir, `${SLUG}-ai-runtime-${plat}.${ext}`);
      if (existsSync(archiveDest) && (await sha256File(archiveDest)) === a.sha256) continue;
      const cached = await fetchDepArchiveToFile(rel, a, {
        cacheDir,
        maxBytes: opts.maxBytes ?? MAX_AI_RUNTIME_ARCHIVE,
        fetchFn: opts.fetchFn,
      });
      linkOrCopyAtomic(cached, archiveDest);
      if (!opts.quiet) console.log(`    ${rel.repo} ${rel.version} ${plat} (verified archive)`);
      continue;
    }

    if (await verifyStagedAiRuntimeDir(aiDir, plat, rel, a)) continue;
    const cached = await fetchDepArchiveToFile(rel, a, {
      cacheDir,
      maxBytes: opts.maxBytes ?? MAX_AI_RUNTIME_ARCHIVE,
      fetchFn: opts.fetchFn,
    });

    const entries = listArchiveEntries(cached);
    for (const e of entries) assertSafeArchiveEntry(e, a.name);

    mkdirSync(aiDir, { recursive: true });
    const destDir = join(aiDir, plat);
    const tmpDir = join(aiDir, `.${plat}.${process.pid}.${Date.now()}.tmp`);
    const oldDir = join(aiDir, `.${plat}.${process.pid}.${Date.now()}.old`);
    mkdirSync(tmpDir, { recursive: true });
    let swapped = false;
    try {
      unpackArchiveToDir(cached, tmpDir);
      const walked = await walkAndVerifyDir(tmpDir, a.name);
      if (Object.keys(walked.files).length === 0) throw new Error(`${a.name}: archive contains no regular files`);

      if (existsSync(destDir)) renameSync(destDir, oldDir);
      try {
        renameSync(tmpDir, destDir);
        swapped = true;
      } catch (err) {
        if (existsSync(oldDir) && !existsSync(destDir)) renameSync(oldDir, destDir);
        throw err;
      }
      rmSync(oldDir, { recursive: true, force: true });

      const stamp: AiRuntimeStamp = {
        version: rel.version,
        platform: plat,
        archive: a.name,
        sha256: a.sha256,
        files: walked.files,
        symlinks: walked.symlinks,
      };
      writeAtomic(join(aiDir, `.staged-${plat}.json`), Buffer.from(JSON.stringify(stamp, null, 2) + '\n'));
      if (!opts.quiet) {
        console.log(`    ${rel.repo} ${rel.version} ${plat} (verified, ${Object.keys(walked.files).length} files)`);
      }
    } finally {
      if (!swapped) rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

export async function stageDeps(
  kinds: readonly SubmoduleKind[] = [...CORE_SUBMODULES],
  opts: {
    repoRoot?: string;
    quiet?: boolean;
    submodules?: Record<SubmoduleKind, SubmoduleRelease>;
    aiRuntimePlatforms?: string | readonly string[];
    explicitAiRuntime?: boolean;
    archivesOnly?: boolean;
    fetchFn?: typeof fetch;
  } = {},
): Promise<void> {
  const root = opts.repoRoot ?? REPO;
  const submodules = opts.submodules ?? ALL_SUBMODULES;
  const coreKinds = kinds.filter((k): k is CoreSubmoduleKind => k !== 'ai-runtime');
  const wantsAiRuntime = kinds.includes('ai-runtime');

  if (coreKinds.length > 0) {
    const vt = submodules.vt;
    const encoder = submodules.encoder;
    const gpupick = submodules.gpupick;
    const guiHelper = submodules['gui-helper'];
    const depsDir = join(root, 'dist', 'deps');
    const cacheDir = join(depsDir, 'cache');
    const vtDir = join(root, 'web', 'src', 'vt');
    const stampPath = join(depsDir, `.staged-${coreKinds.slice().sort().join('_')}.json`);

    if (!stampValid(stampPath, coreKinds, root, submodules)) {
      const { extract } = await import('./fetch-hc.ts');
      const recordedFiles: Record<string, string> = {};
      const record = (absPath: string, data: Uint8Array, mode = 0o644) => {
        writeAtomic(absPath, data, mode);
        const rel = absPath.slice(root.length + 1).replaceAll('\\', '/');
        recordedFiles[rel] = sha256(data);
      };

      for (const kind of coreKinds) {
        if (kind === 'vt') {
          const a = vt.artifacts.wasm!;
          const archive = await fetchDepArchive(vt, a, cacheDir, opts.fetchFn);
          const wasm = await extract(a, archive, 'ghostty-vt.wasm', MAX_DEP_BINARY);
          const lic = await extract(a, archive, 'LICENSE', MAX_DEP_LICENSE);
          record(join(vtDir, 'ghostty-vt.wasm'), wasm);
          record(join(vtDir, 'LICENSE'), lic);
          if (!opts.quiet) console.log(`    ${vt.repo} ${vt.version} (verified, ${Math.floor(wasm.length / 1000)} kB wasm)`);
        } else if (kind === 'encoder') {
          for (const [i, arch] of (['amd64', 'arm64'] as const).entries()) {
            const key = `linux-${arch}`;
            const a = encoder.artifacts[key]!;
            const archive = await fetchDepArchive(encoder, a, cacheDir, opts.fetchFn);
            const bin = await extract(a, archive, 'encoder', MAX_DEP_BINARY);
            const gz = gzipSync(bin, { level: 9 });
            record(join(depsDir, 'encoder', `encoder-${key}.gz`), gz);
            if (i === 0) {
              for (const name of ENCODER_LICENSES) {
                const text = await extract(a, archive, name, MAX_DEP_LICENSE);
                record(join(depsDir, 'licenses', 'encoder', name), text);
              }
            }
            if (!opts.quiet) console.log(`    ${encoder.repo} ${encoder.version} ${key} (verified, ${Math.floor(gz.length / 1000)} kB gz)`);
          }
        } else if (kind === 'gpupick') {
          const lines: string[] = [];
          for (const arch of ['amd64', 'arm64'] as const) {
            const key = `linux-${arch}`;
            const a = gpupick.artifacts[key]!;
            const archive = await fetchDepArchive(gpupick, a, cacheDir, opts.fetchFn);
            const so = await extract(a, archive, 'gpupick.so', MAX_DEP_BINARY);
            const fileName = `gpupick-linux-${arch}.so`;
            record(join(depsDir, 'gpupick', fileName), so);
            lines.push(`${sha256(so)}  ${fileName}`);
          }
          record(join(depsDir, 'gpupick', 'gpupick.sha256'), Buffer.from(lines.join('\n') + '\n', 'utf8'));
          if (!opts.quiet) console.log(`    ${gpupick.repo} ${gpupick.version} linux-{amd64,arm64} (verified)`);
        } else if (kind === 'gui-helper') {
          const lines: string[] = [];
          for (const [i, arch] of (['amd64', 'arm64'] as const).entries()) {
            const key = `linux-${arch}`;
            const a = guiHelper.artifacts[key]!;
            const archive = await fetchDepArchive(guiHelper, a, cacheDir, opts.fetchFn);
            const bin = await extract(a, archive, 'gui-helper', MAX_DEP_BINARY);
            const fileName = `gui-helper-linux-${arch}`;
            record(join(depsDir, 'gui-helper', fileName), bin, 0o755);
            lines.push(`${sha256(bin)}  ${fileName}`);
            if (i === 0) {
              const notices = await extract(a, archive, 'THIRD-PARTY-NOTICES', MAX_DEP_LICENSE);
              record(join(depsDir, 'licenses', 'gui-helper', 'THIRD-PARTY-NOTICES'), notices);
            }
          }
          record(join(depsDir, 'gui-helper', 'gui-helper.sha256'), Buffer.from(lines.join('\n') + '\n', 'utf8'));
          if (!opts.quiet) console.log(`    ${guiHelper.repo} ${guiHelper.version} linux-{amd64,arm64} (verified)`);
        }
      }

      writeAtomic(
        stampPath,
        Buffer.from(JSON.stringify({ pins: pinMap(coreKinds, submodules), files: recordedFiles } satisfies Stamp, null, 2) + '\n'),
      );
    }
  }

  if (wantsAiRuntime) {
    const platforms = resolveAiRuntimePlatforms(opts.aiRuntimePlatforms, submodules['ai-runtime'], {
      explicit: opts.explicitAiRuntime ?? true,
    });
    await stageAiRuntime(platforms, {
      repoRoot: root,
      quiet: opts.quiet,
      submodules,
      archivesOnly: opts.archivesOnly,
      fetchFn: opts.fetchFn,
    });
  }
}

/** Verifies pinned manifest definitions and ensures staged vt Wasm, gpupick
 * libraries, GUI helpers, and any staged AI runtime directories/archives
 * match their pinned submodule releases. */
export async function checkDeps(
  opts: { repoRoot?: string; submodules?: Record<SubmoduleKind, SubmoduleRelease>; fetchFn?: typeof fetch } = {},
): Promise<void> {
  const root = opts.repoRoot ?? REPO;
  const submodules = opts.submodules ?? ALL_SUBMODULES;
  const vt = submodules.vt;
  const gpupick = submodules.gpupick;
  const guiHelper = submodules['gui-helper'];
  const aiRuntime = submodules['ai-runtime'];
  const depsDir = join(root, 'dist', 'deps');
  const cacheDir = join(depsDir, 'cache');
  const vtDir = join(root, 'web', 'src', 'vt');

  const hex64 = /^[0-9a-f]{64}$/;
  for (const [kind, rel] of Object.entries(submodules)) {
    if (!rel.version) throw new Error(`deps.ts: ${kind} has no version`);
    for (const [plat, a] of Object.entries(rel.artifacts)) {
      if (!hex64.test(a.sha256)) throw new Error(`deps.ts: ${kind} ${plat} has invalid sha256 "${a.sha256}"`);
    }
  }

  const { extract } = await import('./fetch-hc.ts');
  const requireFile = (fullPath: string, label: string): Buffer => {
    if (!existsSync(fullPath)) {
      throw new Error(`${label} is missing; run 'make deps' or 'bun backend/scripts/fetch-deps.ts'`);
    }
    return readFileSync(fullPath);
  };

  const wasmBuf = requireFile(join(vtDir, 'ghostty-vt.wasm'), 'web/src/vt/ghostty-vt.wasm');
  const licBuf = requireFile(join(vtDir, 'LICENSE'), 'web/src/vt/LICENSE');
  const vtArt = vt.artifacts.wasm!;
  const vtArchive = await fetchDepArchive(vt, vtArt, cacheDir, opts.fetchFn);
  const wantWasm = await extract(vtArt, vtArchive, 'ghostty-vt.wasm', MAX_DEP_BINARY);
  const wantLic = await extract(vtArt, vtArchive, 'LICENSE', MAX_DEP_LICENSE);
  if (sha256(wasmBuf) !== sha256(wantWasm) || sha256(licBuf) !== sha256(wantLic)) {
    throw new Error(`web/src/vt/ghostty-vt.wasm does not match pinned ${vt.repo} v${vt.version}; run 'make deps'`);
  }

  const gpuLines: string[] = [];
  for (const arch of ['amd64', 'arm64'] as const) {
    const key = `linux-${arch}`;
    const fileName = `gpupick-linux-${arch}.so`;
    const actual = requireFile(join(depsDir, 'gpupick', fileName), `dist/deps/gpupick/${fileName}`);
    const a = gpupick.artifacts[key]!;
    const archive = await fetchDepArchive(gpupick, a, cacheDir, opts.fetchFn);
    const want = await extract(a, archive, 'gpupick.so', MAX_DEP_BINARY);
    const wantDigest = sha256(want);
    if (sha256(actual) !== wantDigest) {
      throw new Error(`dist/deps/gpupick/${fileName} does not match pinned ${gpupick.repo} v${gpupick.version}; run 'make deps'`);
    }
    gpuLines.push(`${wantDigest}  ${fileName}`);
  }
  const gpuList = requireFile(join(depsDir, 'gpupick', 'gpupick.sha256'), 'dist/deps/gpupick/gpupick.sha256').toString('utf8');
  if (gpuList !== gpuLines.join('\n') + '\n') {
    throw new Error(`dist/deps/gpupick/gpupick.sha256 does not match pinned ${gpupick.repo} v${gpupick.version}; run 'make deps'`);
  }

  const guiLines: string[] = [];
  for (const [i, arch] of (['amd64', 'arm64'] as const).entries()) {
    const key = `linux-${arch}`;
    const fileName = `gui-helper-linux-${arch}`;
    const actual = requireFile(join(depsDir, 'gui-helper', fileName), `dist/deps/gui-helper/${fileName}`);
    const a = guiHelper.artifacts[key]!;
    const archive = await fetchDepArchive(guiHelper, a, cacheDir, opts.fetchFn);
    const want = await extract(a, archive, 'gui-helper', MAX_DEP_BINARY);
    const wantDigest = sha256(want);
    if (sha256(actual) !== wantDigest) {
      throw new Error(`dist/deps/gui-helper/${fileName} does not match pinned ${guiHelper.repo} v${guiHelper.version}; run 'make deps'`);
    }
    guiLines.push(`${wantDigest}  ${fileName}`);
    if (i === 0) {
      const actualNotices = requireFile(
        join(depsDir, 'licenses', 'gui-helper', 'THIRD-PARTY-NOTICES'),
        'dist/deps/licenses/gui-helper/THIRD-PARTY-NOTICES',
      );
      const wantNotices = await extract(a, archive, 'THIRD-PARTY-NOTICES', MAX_DEP_LICENSE);
      if (sha256(actualNotices) !== sha256(wantNotices)) {
        throw new Error(
          `dist/deps/licenses/gui-helper/THIRD-PARTY-NOTICES does not match pinned ${guiHelper.repo} v${guiHelper.version}; run 'make deps'`,
        );
      }
    }
  }
  const guiList = requireFile(join(depsDir, 'gui-helper', 'gui-helper.sha256'), 'dist/deps/gui-helper/gui-helper.sha256').toString('utf8');
  if (guiList !== guiLines.join('\n') + '\n') {
    throw new Error(
      `dist/deps/gui-helper/gui-helper.sha256 does not match pinned ${guiHelper.repo} v${guiHelper.version}; run 'make deps'`,
    );
  }

  // Verify any staged AI runtime platform directories on disk without forcing
  // a network download when not staged (e.g. in lightweight CI jobs).
  const aiDir = join(depsDir, 'ai-runtime');
  if (existsSync(aiDir)) {
    for (const entry of readdirSync(aiDir).sort()) {
      if (entry.startsWith('.')) continue;
      const full = join(aiDir, entry);
      if (!lstatSync(full).isDirectory()) continue;
      const a = aiRuntime.artifacts[entry];
      if (!a) continue;
      if (!(await verifyStagedAiRuntimeDir(aiDir, entry, aiRuntime, a))) {
        throw new Error(
          `dist/deps/ai-runtime/${entry} does not match pinned ${aiRuntime.repo} v${aiRuntime.version}; run 'bun backend/scripts/fetch-deps.ts --only ai-runtime --platform ${entry}'`,
        );
      }
    }
  }

  // Likewise verify any staged AI runtime release archives if present on disk.
  const aiArchivesDir = join(depsDir, 'ai-runtime-archives');
  if (existsSync(aiArchivesDir)) {
    for (const [plat, a] of Object.entries(aiRuntime.artifacts)) {
      const ext = plat.startsWith('windows-') ? 'zip' : 'tar.gz';
      const file = join(aiArchivesDir, `${SLUG}-ai-runtime-${plat}.${ext}`);
      if (!existsSync(file)) continue;
      if ((await sha256File(file)) !== a.sha256) {
        throw new Error(
          `dist/deps/ai-runtime-archives/${SLUG}-ai-runtime-${plat}.${ext} does not match pinned ${aiRuntime.repo} v${aiRuntime.version}; run 'bun backend/scripts/fetch-deps.ts --only ai-runtime --platform ${plat} --archives-only'`,
        );
      }
    }
  }
}

if (import.meta.main) {
  const { values: o } = parseArgs({
    options: {
      only: { type: 'string', default: '' },
      platform: { type: 'string', default: '' },
      'archives-only': { type: 'boolean', default: false },
      check: { type: 'boolean', default: false },
    },
  });
  try {
    if (o.check) {
      await checkDeps();
    } else {
      const explicitOnly = o.only.trim().length > 0;
      const skipAi = process.env.SKIP_AI_RUNTIME === '1';
      const kinds: SubmoduleKind[] = explicitOnly
        ? (o.only
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean) as SubmoduleKind[])
        : skipAi
          ? [...CORE_SUBMODULES]
          : [...CORE_SUBMODULES, 'ai-runtime'];
      for (const k of kinds) {
        if (!(k in ALL_SUBMODULES)) {
          throw new Error(`unknown submodule "${k}" (expected ${Object.keys(ALL_SUBMODULES).join(', ')})`);
        }
      }
      await stageDeps(kinds, {
        aiRuntimePlatforms: o.platform || 'host',
        explicitAiRuntime: explicitOnly && kinds.includes('ai-runtime'),
        archivesOnly: o['archives-only'],
      });
    }
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
