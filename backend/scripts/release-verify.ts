// Verifies release repository invariants, packaged release archives /
// SHA256SUMS, and macOS Developer ID signing & notarization
// (RELEASING.md#terminal-core-transition).
//
// Use the same package reader as installation, including in publish jobs.
//
// Usage:
//   bun backend/scripts/release-verify.ts --check-repo [--root DIR]
//   bun backend/scripts/release-verify.ts --release-dir dist/release [--expect-desktop]
//   bun backend/scripts/release-verify.ts --macos-target path/to/App.app [--require-developer-id] [--require-notarized]
//   bun backend/scripts/release-verify.ts ... [--json]
import { packageIds } from '../hosts/common/distributions.ts';
import { spawnSync } from 'node:child_process';
import { createHash, type Hash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createGunzip } from 'node:zlib';
import { MACHINE_KEYS } from '../kernel/machines/transport/builds.ts';
import { NAME, HOLDER_BIN, SLUG } from '../shared/lib/brand.ts';
import { forPlatform as hcForPlatform, PLATFORMS as HC_PLATFORMS } from './hcdist.ts';
import { verifyHost } from './host-package.ts';
import { checkNative, NATIVE_PLATFORMS, REPO } from './native.ts';

const HEX_64 = /^[0-9a-f]{64}$/;
const SUM_LINE = /^([0-9a-fA-F]{64}) [ *](.+)$/;
const REQUIRED_HC_PLATFORMS = ['linux/amd64', 'linux/arm64', 'darwin/amd64', 'darwin/arm64'] as const;
interface DesktopArtifactSpec {
  readonly archToken: string;
  readonly ext: string;
}

interface DesktopTargetSpec {
  readonly platform: 'mac' | 'win' | 'linux';
  readonly arch: 'arm64' | 'x64';
  readonly artifacts: readonly DesktopArtifactSpec[];
}

// Single source of truth for the 6 desktop CI targets and their 10 electron-builder
// installers (`${productName}-${version}-${platform}-${archToken}.${ext}`, matching
// desktop/electron-builder.cjs artifactName and electron-builder's Linux arch tokens).
export const REQUIRED_DESKTOP_MATRIX: readonly DesktopTargetSpec[] = [
  {
    platform: 'mac',
    arch: 'arm64',
    artifacts: [
      { archToken: 'arm64', ext: 'dmg' },
      { archToken: 'arm64', ext: 'zip' },
    ],
  },
  {
    platform: 'mac',
    arch: 'x64',
    artifacts: [
      { archToken: 'x64', ext: 'dmg' },
      { archToken: 'x64', ext: 'zip' },
    ],
  },
  {
    platform: 'win',
    arch: 'x64',
    artifacts: [{ archToken: 'x64', ext: 'exe' }],
  },
  {
    platform: 'win',
    arch: 'arm64',
    artifacts: [{ archToken: 'arm64', ext: 'exe' }],
  },
  {
    platform: 'linux',
    arch: 'x64',
    artifacts: [
      { archToken: 'amd64', ext: 'deb' },
      { archToken: 'x86_64', ext: 'AppImage' },
    ],
  },
  {
    platform: 'linux',
    arch: 'arm64',
    artifacts: [
      { archToken: 'arm64', ext: 'deb' },
      { archToken: 'arm64', ext: 'AppImage' },
    ],
  },
] as const;

const REQUIRED_DESKTOP_SUFFIXES: readonly string[] = REQUIRED_DESKTOP_MATRIX.flatMap((t) =>
  t.artifacts.map((a) => `-${t.platform}-${a.archToken}.${a.ext}`),
);

export interface RepoCheckResult {
  ok: boolean;
  root: string;
  errors: string[];
}

export interface ReleaseDirResult {
  ok: boolean;
  dir: string;
  verifiedFiles: string[];
  verifiedMembers: string[];
  desktopInstallers: string[];
  errors: string[];
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (cmd: string, args: readonly string[]) => CommandResult;

export type MacSignatureKind = 'developer-id' | 'ad-hoc' | 'other' | 'unsigned' | 'unknown';

export interface MacSigningOptions {
  requireDeveloperId?: boolean;
  requireNotarized?: boolean;
}

export interface MacSigningResult {
  ok: boolean;
  target: string;
  signature: MacSignatureKind;
  authority?: string;
  teamId?: string;
  codesignVerifyOk: boolean;
  gatekeeperOk: boolean;
  stapled: boolean;
  errors: string[];
  details: {
    verify: string;
    info: string;
    spctl: string;
    stapler: string;
  };
}

/** Verifies transition-release repository invariants: veldr-holder target coverage,
 * pinned herdr-core archives, native helper pins, and release workflow wiring. */
export function checkTransitionRepo(root = REPO): RepoCheckResult {
  const errors: string[] = [];

  // 1. All POSIX machine targets have veldr-holder and termcore entries in NATIVE_PLATFORMS.
  const holderPlatforms = new Set(NATIVE_PLATFORMS[HOLDER_BIN]);
  const corePlatforms = new Set(NATIVE_PLATFORMS.termcore);
  for (const key of MACHINE_KEYS) {
    if (!holderPlatforms.has(key)) {
      errors.push(`NATIVE_PLATFORMS[HOLDER_BIN] is missing machine target ${key}`);
    }
    if (!corePlatforms.has(key)) {
      errors.push(`NATIVE_PLATFORMS['termcore'] is missing machine target ${key}`);
    }
  }

  // 2. hcdist.ts pins all 4 herdr-core platforms with valid 64-hex SHA-256 digests.
  const hcSet = new Set(HC_PLATFORMS);
  for (const plat of REQUIRED_HC_PLATFORMS) {
    if (!hcSet.has(plat)) {
      errors.push(`hcdist.ts is missing pinned platform ${plat}`);
      continue;
    }
    const art = hcForPlatform(plat);
    if (!HEX_64.test(art.sha256)) {
      errors.push(`hcdist.ts: ${plat} has invalid SHA-256 "${art.sha256}"`);
    }
  }

  // 3. Native toolchain pins, Rust crate notices, and built dist/native (if present).
  try {
    errors.push(...checkNative(root));
  } catch (e) {
    errors.push(`checkNative failed: ${(e as Error).message}`);
  }

  // 4. Release workflow desktop matrix covers all 6 targets.
  const wfPath = join(root, '.github', 'workflows', 'release.yml');
  if (!existsSync(wfPath)) {
    errors.push('.github/workflows/release.yml is missing');
  } else {
    try {
      const parsed = Bun.YAML.parse(readFileSync(wfPath, 'utf8')) as {
        jobs?: { desktop?: { strategy?: { matrix?: { include?: Array<{ platform?: unknown; arch?: unknown }> } } } };
      };
      const include = parsed?.jobs?.desktop?.strategy?.matrix?.include;
      const present = new Set(
        Array.isArray(include)
          ? include.filter((e) => typeof e?.platform === 'string' && typeof e?.arch === 'string').map((e) => `${e.platform}/${e.arch}`)
          : [],
      );
      for (const { platform, arch } of REQUIRED_DESKTOP_MATRIX) {
        if (!present.has(`${platform}/${arch}`)) {
          errors.push(`.github/workflows/release.yml desktop matrix is missing ${platform}/${arch}`);
        }
      }
    } catch (e) {
      errors.push(`.github/workflows/release.yml could not be parsed: ${(e as Error).message}`);
    }
  }

  return { ok: errors.length === 0, root, errors };
}

/** Parses a SHA256SUMS manifest into path -> lowercase hex digest, rejecting malformed or duplicate entries. */
export function parseSha256Sums(content: string, source = 'SHA256SUMS'): { entries: Map<string, string>; errors: string[] } {
  const entries = new Map<string, string>();
  const errors: string[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line === '') continue;
    const m = SUM_LINE.exec(line);
    if (!m) {
      errors.push(`${source}:${i + 1}: malformed line "${line}"`);
      continue;
    }
    const digest = m[1]!.toLowerCase();
    const rawPath = m[2]!;
    if (
      rawPath.startsWith('/') ||
      rawPath.includes('\\') ||
      rawPath.includes('\0') ||
      rawPath.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
    ) {
      errors.push(`${source}:${i + 1}: unsafe path "${rawPath}"`);
      continue;
    }
    if (entries.has(rawPath)) {
      errors.push(`${source}:${i + 1}: duplicate entry "${rawPath}"`);
      continue;
    }
    entries.set(rawPath, digest);
  }
  if (entries.size === 0 && errors.length === 0) {
    errors.push(`${source}: empty checksum manifest`);
  }
  return { entries, errors };
}

function hashFileStream(filePath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const rs = createReadStream(filePath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('error', rejectHash);
    rs.on('end', () => resolveHash(hash.digest('hex')));
  });
}

function readTarString(buf: Buffer, offset: number, length: number): string {
  const end = buf.indexOf(0, offset);
  const stop = end >= offset && end < offset + length ? end : offset + length;
  return buf.subarray(offset, stop).toString('utf8');
}

function readTarSize(buf: Buffer, offset: number, length: number): number {
  const first = buf[offset]!;
  // GNU base-256 encoding when the high bit is set.
  if ((first & 0x80) !== 0) {
    let val = first & 0x7f;
    for (let i = 1; i < length; i++) val = val * 256 + buf[offset + i]!;
    return val;
  }
  const raw = readTarString(buf, offset, length).trim();
  if (raw === '') return 0;
  if (!/^[0-7]+$/.test(raw)) throw new Error(`invalid octal size "${raw}"`);
  return Number.parseInt(raw, 8);
}

function verifyTarHeaderChecksum(block: Buffer): void {
  const raw = readTarString(block, 148, 8).trim();
  if (!/^[0-7]+$/.test(raw)) throw new Error(`invalid tar header checksum "${raw}"`);
  const want = Number.parseInt(raw, 8);
  let unsignedSum = 0;
  for (let i = 0; i < 512; i++) {
    unsignedSum += i >= 148 && i < 156 ? 0x20 : block[i]!;
  }
  if (unsignedSum !== want) throw new Error(`tar header checksum mismatch (got ${unsignedSum}, expected ${want})`);
}

function parsePaxRecords(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let pos = 0;
  while (pos < buf.length) {
    const sp = buf.indexOf(0x20, pos);
    if (sp < 0) break;
    const len = Number.parseInt(buf.subarray(pos, sp).toString('ascii'), 10);
    if (!Number.isFinite(len) || len <= 0 || pos + len > buf.length) break;
    const rec = buf
      .subarray(sp + 1, pos + len)
      .toString('utf8')
      .replace(/\n$/, '');
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    pos += len;
  }
  return out;
}

function normalizeTarPath(p: string): string {
  return p.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
}

/** Streams a .tar.gz archive and computes SHA-256 digests for the requested regular-file members. */
async function hashTarGzMembers(
  archivePath: string,
  wanted: ReadonlySet<string>,
  slug: string,
): Promise<{ digests: Map<string, string>; errors: string[] }> {
  const digests = new Map<string, string>();
  const errors: string[] = [];
  const seen = new Set<string>();

  const stream = createReadStream(archivePath).pipe(createGunzip());
  const blockBuf = Buffer.alloc(512);
  let blockFill = 0;

  type State = 'header' | 'body' | 'pad';
  let state: State = 'header';
  let remaining = 0;
  let padRemaining = 0;
  let zeroBlocks = 0;
  let activeHash: Hash | null = null;
  let activePath = '';
  let core: Buffer | undefined;
  let activeMetaKind: 'pax' | 'gnu-longname' | null = null;
  let metaChunks: Buffer[] = [];
  let nextPaxPath: string | undefined;
  let nextPaxSize: number | undefined;
  let nextGnuLongName: string | undefined;

  const isZeroBlock = (b: Buffer): boolean => {
    for (let i = 0; i < 512; i++) if (b[i] !== 0) return false;
    return true;
  };

  const finishBody = async () => {
    if (activeHash) {
      if (core) {
        await verifyHost(core, slug, activePath.slice(slug.length + 1, -slug.length - 1), true);
        core = undefined;
      }
      digests.set(activePath, activeHash.digest('hex'));
      activeHash = null;
      activePath = '';
    } else if (activeMetaKind) {
      const data = Buffer.concat(metaChunks);
      if (activeMetaKind === 'pax') {
        const pax = parsePaxRecords(data);
        if (pax.path) nextPaxPath = pax.path;
        if (pax.size && /^\d+$/.test(pax.size)) nextPaxSize = Number.parseInt(pax.size, 10);
      } else if (activeMetaKind === 'gnu-longname') {
        const nul = data.indexOf(0);
        nextGnuLongName = (nul >= 0 ? data.subarray(0, nul) : data).toString('utf8');
      }
      activeMetaKind = null;
      metaChunks = [];
    }
    state = padRemaining > 0 ? 'pad' : 'header';
  };

  try {
    for await (const rawChunk of stream) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      let off = 0;
      while (off < chunk.length) {
        if (state === 'header') {
          const take = Math.min(512 - blockFill, chunk.length - off);
          chunk.copy(blockBuf, blockFill, off, off + take);
          blockFill += take;
          off += take;
          if (blockFill < 512) continue;
          blockFill = 0;

          if (isZeroBlock(blockBuf)) {
            zeroBlocks++;
            if (zeroBlocks >= 2) {
              // Consume remaining stream bytes cleanly without error.
              off = chunk.length;
              break;
            }
            continue;
          }
          zeroBlocks = 0;
          verifyTarHeaderChecksum(blockBuf);

          const typeflag = String.fromCharCode(blockBuf[156]!);
          const nameField = readTarString(blockBuf, 0, 100);
          const magic = blockBuf.subarray(257, 263).toString('ascii');
          const prefixField = magic === 'ustar\0' || magic === 'ustar ' ? readTarString(blockBuf, 345, 155) : '';
          const headerPath = prefixField ? `${prefixField}/${nameField}` : nameField;
          const rawSize = readTarSize(blockBuf, 124, 12);

          if (typeflag === 'x') {
            activeMetaKind = 'pax';
            metaChunks = [];
            remaining = rawSize;
            padRemaining = (512 - (rawSize % 512)) % 512;
            state = remaining > 0 ? 'body' : padRemaining > 0 ? 'pad' : 'header';
            continue;
          }
          if (typeflag === 'L') {
            activeMetaKind = 'gnu-longname';
            metaChunks = [];
            remaining = rawSize;
            padRemaining = (512 - (rawSize % 512)) % 512;
            state = remaining > 0 ? 'body' : padRemaining > 0 ? 'pad' : 'header';
            continue;
          }
          if (typeflag === 'g') {
            // Skip PAX global extended header.
            remaining = rawSize;
            padRemaining = (512 - (rawSize % 512)) % 512;
            state = remaining > 0 ? 'body' : padRemaining > 0 ? 'pad' : 'header';
            continue;
          }

          const effectivePath = normalizeTarPath(nextPaxPath ?? nextGnuLongName ?? headerPath);
          const effectiveSize = nextPaxSize ?? rawSize;
          nextPaxPath = undefined;
          nextPaxSize = undefined;
          nextGnuLongName = undefined;

          if (wanted.has(effectivePath)) {
            const regular = typeflag === '\0' || typeflag === '0' || typeflag === '7';
            if (seen.has(effectivePath)) {
              errors.push(`${archivePath}: duplicate archive member "${effectivePath}"`);
            } else if (!regular) {
              errors.push(`${archivePath}: archive member "${effectivePath}" is not a regular file (type "${typeflag}")`);
            } else if (effectiveSize === 0) {
              errors.push(`${archivePath}: archive member "${effectivePath}" is empty`);
            } else {
              activeHash = createHash('sha256');
              activePath = effectivePath;
              if (MACHINE_KEYS.some((key) => effectivePath === `${slug}-${key}/${slug}`)) {
                if (effectiveSize > 512 << 20 || !(readTarSize(blockBuf, 100, 8) & 0o100))
                  throw new Error('invalid executable size or mode');
                core = Buffer.allocUnsafe(effectiveSize);
              }
            }
            seen.add(effectivePath);
          }

          remaining = effectiveSize;
          padRemaining = (512 - (effectiveSize % 512)) % 512;
          if (remaining > 0) state = 'body';
          else await finishBody();
        } else if (state === 'body') {
          const take = Math.min(remaining, chunk.length - off);
          const slice = chunk.subarray(off, off + take);
          if (core) slice.copy(core, core.length - remaining);
          if (activeHash) activeHash.update(slice);
          else if (activeMetaKind) metaChunks.push(Buffer.from(slice));
          remaining -= take;
          off += take;
          if (remaining === 0) await finishBody();
        } else {
          const take = Math.min(padRemaining, chunk.length - off);
          padRemaining -= take;
          off += take;
          if (padRemaining === 0) state = 'header';
        }
      }
    }
    if (blockFill !== 0 || state !== 'header') {
      errors.push(`${archivePath}: truncated tar stream`);
    }
  } catch (e) {
    errors.push(`${archivePath}: failed to read archive (${(e as Error).message})`);
  }

  return { digests, errors };
}

function isDesktopInstaller(name: string, slug: string): boolean {
  if (
    name.startsWith(`${slug}-ai-runtime-`) ||
    (packageIds.includes(name.split('-')[0]!) && /^[a-z][a-z0-9]*-\d+\.\d+\.\d+(?:[-+][\w.+-]+)?\.zip$/.test(name))
  )
    return false;
  return name.endsWith('.dmg') || name.endsWith('.exe') || name.endsWith('.deb') || name.endsWith('.AppImage') || name.endsWith('.zip');
}

function parseDesktopInstallerVersion(filename: string, productName: string, slug: string): string | null {
  if (filename.startsWith(`${slug}-ai-runtime-`)) return null;
  const prefix = `${productName}-`;
  if (!filename.startsWith(prefix)) return null;
  for (const suffix of REQUIRED_DESKTOP_SUFFIXES) {
    if (filename.endsWith(suffix)) {
      const version = filename.slice(prefix.length, filename.length - suffix.length);
      if (version.length > 0) return version;
    }
  }
  return null;
}

/** A platform runner writes this only after extracting and running the
 * installer payload. Bind it to the final installer and the same set of
 * machine archives in the publish job. Other release assets can change. */
export function desktopReceipt(file: string, installer: string, entries: ReadonlyMap<string, string>, slug = SLUG) {
  const archives = MACHINE_KEYS.map((key) => {
    const name = `${slug}-${key}.tar.gz`;
    const sha256 = entries.get(name);
    if (!sha256 || !HEX_64.test(sha256)) throw Error('missing archive digest for ' + name);
    return { name, sha256 };
  });
  return JSON.stringify({ v: 1, file, sha256: installer, archives }) + '\n';
}

/** Verifies a release directory's SHA256SUMS, all 6 POSIX machine archives and
 * their executables, and optionally all 10 desktop installers. */
export async function verifyReleaseDir(
  releaseDir: string,
  opts: { slug?: string; productName?: string; expectDesktop?: boolean } = {},
): Promise<ReleaseDirResult> {
  const slug = opts.slug ?? SLUG;
  const productName = opts.productName ?? NAME;
  const verifiedFiles: string[] = [];
  const verifiedMembers: string[] = [];
  const desktopInstallers: string[] = [];
  const errors: string[] = [];

  const sumsPath = join(releaseDir, 'SHA256SUMS');
  if (!existsSync(sumsPath)) {
    return {
      ok: false,
      dir: releaseDir,
      verifiedFiles,
      verifiedMembers,
      desktopInstallers,
      errors: [`${sumsPath} is missing`],
    };
  }

  const parsed = parseSha256Sums(readFileSync(sumsPath, 'utf8'), sumsPath);
  errors.push(...parsed.errors);
  const { entries } = parsed;

  // Group archive members by archive filename so each .tar.gz is read once.
  const membersByArchive = new Map<string, Map<string, string>>();
  const topFiles: Array<[string, string]> = [];
  for (const [entryPath, digest] of entries) {
    const slash = entryPath.indexOf('/');
    if (slash < 0) {
      topFiles.push([entryPath, digest]);
    } else {
      const archiveFile = `${entryPath.slice(0, slash)}.tar.gz`;
      let map = membersByArchive.get(archiveFile);
      if (!map) {
        map = new Map();
        membersByArchive.set(archiveFile, map);
      }
      map.set(entryPath, digest);
    }
  }

  // 1. Verify every top-level file listed in SHA256SUMS.
  for (const [name, want] of topFiles) {
    const full = join(releaseDir, name);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st || !st.isFile()) {
      errors.push(`${name}: listed in SHA256SUMS but missing or not a regular file`);
      continue;
    }
    if (st.size === 0) {
      errors.push(`${name}: empty file listed in SHA256SUMS`);
      continue;
    }
    const got = await hashFileStream(full);
    if (got !== want) {
      errors.push(`${name}: SHA-256 mismatch (got ${got}, expected ${want})`);
      continue;
    }
    verifiedFiles.push(name);
    if (isDesktopInstaller(name, slug)) desktopInstallers.push(name);
  }

  // 2. Verify every archive member listed in SHA256SUMS.
  for (const [archiveFile, wantedMap] of membersByArchive) {
    const full = join(releaseDir, archiveFile);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st || !st.isFile()) {
      errors.push(`${archiveFile}: archive missing for SHA256SUMS member(s) ${[...wantedMap.keys()].join(', ')}`);
      continue;
    }
    const res = await hashTarGzMembers(full, new Set(wantedMap.keys()), slug);
    errors.push(...res.errors);
    for (const [memberPath, want] of wantedMap) {
      const got = res.digests.get(memberPath);
      if (!got) {
        if (!res.errors.some((e) => e.includes(`"${memberPath}"`))) {
          errors.push(`${archiveFile}: missing archive member "${memberPath}" listed in SHA256SUMS`);
        }
        continue;
      }
      if (got !== want) {
        errors.push(`${memberPath}: SHA-256 mismatch (got ${got}, expected ${want})`);
        continue;
      }
      verifiedMembers.push(memberPath);
    }
  }

  // 3. Ensure all 6 POSIX machine archives and their executables are covered.
  for (const key of MACHINE_KEYS) {
    const base = `${slug}-${key}`;
    const archive = `${base}.tar.gz`;
    if (!entries.has(archive)) errors.push(`SHA256SUMS is missing machine archive ${archive}`);
    if (!entries.has(`${base}/${slug}`)) errors.push(`SHA256SUMS is missing archive member ${base}/${slug}`);
  }

  // 4. When publishing desktop installers, ensure every on-disk release file is checksummed,
  // exactly one desktop version is present, and all 10 expected per-target installers pass verification.
  if (opts.expectDesktop) {
    const versions = new Set<string>();
    for (const file of readdirSync(releaseDir)) {
      if (file === 'SHA256SUMS') continue;
      const st = lstatSync(join(releaseDir, file), { throwIfNoEntry: false });
      if (!st || !st.isFile()) continue;
      const installer = isDesktopInstaller(file, slug);
      if (!entries.has(file)) {
        const label = installer ? 'desktop installer' : 'release file';
        errors.push(`${label} ${file} is not listed in SHA256SUMS`);
      }
      if (installer) {
        const ver = parseDesktopInstallerVersion(file, productName, slug);
        if (ver === null) {
          errors.push(`unexpected desktop installer filename ${file} (expected ${productName}-<version>-<target>)`);
        } else {
          versions.add(ver);
        }
      }
    }

    if (versions.size === 0) {
      errors.push(`no desktop installers matching ${productName}-<version>-<target> found in ${releaseDir}`);
    } else if (versions.size > 1) {
      errors.push(`multiple desktop installer versions found in ${releaseDir}: ${[...versions].sort().join(', ')}`);
    } else {
      const [version] = versions;
      const verifiedSet = new Set(verifiedFiles);
      for (const suffix of REQUIRED_DESKTOP_SUFFIXES) {
        const expected = `${productName}-${version}${suffix}`;
        if (!entries.has(expected)) {
          errors.push(`SHA256SUMS is missing desktop installer ${expected}`);
        } else if (!verifiedSet.has(expected)) {
          errors.push(`desktop installer ${expected} failed verification`);
        } else {
          try {
            const receipt = join(releaseDir, 'evidence', expected + '.json');
            const stat = lstatSync(receipt);
            if (
              !stat.isFile() ||
              stat.size > 4096 ||
              readFileSync(receipt, 'utf8') !== desktopReceipt(expected, entries.get(expected)!, entries, slug)
            ) {
              errors.push(`desktop installer ${expected} does not match its verification evidence`);
            }
          } catch {
            errors.push(`desktop installer ${expected} has no valid verification evidence`);
          }
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    dir: releaseDir,
    verifiedFiles: verifiedFiles.sort(),
    verifiedMembers: verifiedMembers.sort(),
    desktopInstallers: desktopInstallers.sort(),
    errors,
  };
}

function defaultRunner(cmd: string, args: readonly string[]): CommandResult {
  const res = spawnSync(cmd, [...args], { encoding: 'utf8' });
  return {
    exitCode: res.status ?? (res.error ? 127 : 1),
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? (res.error ? res.error.message : ''),
  };
}

function combineOutput(r: CommandResult): string {
  return [r.stdout, r.stderr]
    .map((s) => s.trim())
    .filter(Boolean)
    .join('\n');
}

/** Verifies macOS signing (`codesign --verify --deep --strict`, `codesign -dvv`, requiring at least
 * a valid ad-hoc or Developer ID signature), Gatekeeper (`spctl --assess --type execute`), and
 * notarization ticket (`xcrun stapler validate`). */
export function inspectMacSigning(targetPath: string, opts: MacSigningOptions = {}, runner?: CommandRunner): MacSigningResult {
  const errors: string[] = [];
  if (!runner && !existsSync(targetPath)) {
    return {
      ok: false,
      target: targetPath,
      signature: 'unknown',
      codesignVerifyOk: false,
      gatekeeperOk: false,
      stapled: false,
      errors: [`macOS target does not exist: ${targetPath}`],
      details: { verify: '', info: '', spctl: '', stapler: '' },
    };
  }

  const run = runner ?? defaultRunner;
  const verifyRes = run('codesign', ['--verify', '--deep', '--strict', targetPath]);
  const infoRes = run('codesign', ['-dvv', targetPath]);
  const spctlRes = run('spctl', ['--assess', '--type', 'execute', '-vv', targetPath]);
  const staplerRes = run('xcrun', ['stapler', 'validate', targetPath]);

  const verifyOut = combineOutput(verifyRes);
  const infoOut = combineOutput(infoRes);
  const spctlOut = combineOutput(spctlRes);
  const staplerOut = combineOutput(staplerRes);

  const authorities = [...infoOut.matchAll(/^Authority=(.+)$/gm)].map((m) => m[1]!.trim());
  const teamMatch = /^TeamIdentifier=(.+)$/m.exec(infoOut)?.[1]?.trim();
  const teamId = teamMatch && teamMatch !== 'not set' ? teamMatch : undefined;
  const authority = authorities[0];

  const codesignVerifyOk = verifyRes.exitCode === 0;
  // spctl returns success when assessment is disabled on the builder.
  const gatekeeperOk = spctlRes.exitCode === 0 && !/^override=/im.test(spctlOut);
  const stapled = staplerRes.exitCode === 0;

  let signature: MacSignatureKind;
  if (infoRes.exitCode !== 0) {
    signature = /not signed at all/i.test(infoOut) ? 'unsigned' : 'unknown';
    errors.push(`cannot read code signature (codesign -dvv): ${infoOut || `exit ${infoRes.exitCode}`}`);
  } else if (/^Signature=adhoc\b/m.test(infoOut) || /\(adhoc\)/i.test(infoOut)) {
    signature = 'ad-hoc';
  } else if (authorities.some((a) => /^Developer ID (?:Application|Installer):/.test(a))) {
    signature = 'developer-id';
  } else {
    signature = 'other';
  }

  if (!codesignVerifyOk) {
    errors.push(`codesign --verify --deep --strict failed: ${verifyOut || `exit ${verifyRes.exitCode}`}`);
  }
  if (opts.requireDeveloperId || opts.requireNotarized) {
    if (signature !== 'developer-id') {
      errors.push(`Developer ID signature required, found ${signature}`);
    }
  } else if (signature !== 'ad-hoc' && signature !== 'developer-id') {
    errors.push(`valid ad-hoc or Developer ID signature required, found ${signature}`);
  }
  if (opts.requireNotarized) {
    if (!gatekeeperOk) {
      errors.push(`spctl --assess --type execute failed: ${spctlOut || `exit ${spctlRes.exitCode}`}`);
    }
    if (!stapled) {
      errors.push(`xcrun stapler validate failed: ${staplerOut || `exit ${staplerRes.exitCode}`}`);
    }
  }

  return {
    ok: errors.length === 0,
    target: targetPath,
    signature,
    ...(authority ? { authority } : {}),
    ...(teamId ? { teamId } : {}),
    codesignVerifyOk,
    gatekeeperOk,
    stapled,
    errors,
    details: { verify: verifyOut, info: infoOut, spctl: spctlOut, stapler: staplerOut },
  };
}

const USAGE = `usage: bun backend/scripts/release-verify.ts [options]

Options:
  --check-repo               Verify repository transition invariants (veldr-holder matrix, hcdist pins, native checks, desktop matrix)
  --root DIR                 Repository root for --check-repo (default: repository root)
  --release-dir DIR          Verify SHA256SUMS, all 6 POSIX machine archives and embedded executables
  --expect-desktop           With --release-dir, require all 10 installers and their platform verification evidence
  --macos-target PATH        Verify macOS target has a valid ad-hoc or Developer ID signature (codesign, spctl, stapler)
  --require-developer-id     With --macos-target, fail unless signed with Developer ID
  --require-notarized        With --macos-target, fail unless Developer ID signed, Gatekeeper accepted and stapled
  --json                     Print structured JSON output
  -h, --help                 Show this help`;

if (import.meta.main) {
  const { values: o } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      'check-repo': { type: 'boolean', default: false },
      root: { type: 'string' },
      'release-dir': { type: 'string' },
      'expect-desktop': { type: 'boolean', default: false },
      'macos-target': { type: 'string' },
      'require-developer-id': { type: 'boolean', default: false },
      'require-notarized': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  if (o.help) {
    console.log(USAGE);
    process.exit(0);
  }

  if (!o['check-repo'] && !o['release-dir'] && !o['macos-target']) {
    console.error(USAGE);
    process.exit(2);
  }

  const report: {
    ok: boolean;
    repo?: RepoCheckResult;
    release?: ReleaseDirResult;
    macos?: MacSigningResult;
  } = { ok: true };

  if (o['check-repo']) {
    report.repo = checkTransitionRepo(o.root ? resolve(o.root) : REPO);
    if (!report.repo.ok) report.ok = false;
  }
  if (o['release-dir']) {
    report.release = await verifyReleaseDir(resolve(o['release-dir']), { expectDesktop: o['expect-desktop'] });
    if (!report.release.ok) report.ok = false;
  }
  if (o['macos-target']) {
    report.macos = inspectMacSigning(resolve(o['macos-target']), {
      requireDeveloperId: o['require-developer-id'],
      requireNotarized: o['require-notarized'],
    });
    if (!report.macos.ok) report.ok = false;
  }

  if (o.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    if (report.repo) {
      console.log(`repo: ${report.repo.ok ? 'ok' : `FAILED (${report.repo.errors.length})`}`);
      for (const e of report.repo.errors) console.error(`  - ${e}`);
    }
    if (report.release) {
      console.log(
        `release (${report.release.verifiedFiles.length} files, ${report.release.verifiedMembers.length} archive members, ${report.release.desktopInstallers.length} desktop installers): ${report.release.ok ? 'ok' : 'FAILED'}`,
      );
      for (const e of report.release.errors) console.error(`  - ${e}`);
    }
    if (report.macos) {
      console.log(
        `macos (${report.macos.target}): signature=${report.macos.signature} verify=${report.macos.codesignVerifyOk} gatekeeper=${report.macos.gatekeeperOk} stapled=${report.macos.stapled} -> ${report.macos.ok ? 'ok' : 'FAILED'}`,
      );
      for (const e of report.macos.errors) console.error(`  - ${e}`);
    }
  }

  process.exit(report.ok ? 0 : 1);
}
