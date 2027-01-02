import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Header } from 'tar';
import { MACHINE_KEYS } from '../kernel/machines/transport/builds.ts';
import { NAME, SLUG } from '../shared/lib/brand.ts';
import { syntheticCore } from './test-host.ts';
import { REPO } from './native.ts';
import {
  checkTransitionRepo,
  inspectMacSigning,
  desktopReceipt,
  parseSha256Sums,
  verifyReleaseDir,
  type CommandResult,
  type CommandRunner,
} from './release-verify.ts';
import { createTestRepo, type RepoFiles } from './test-repo.ts';

const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');

interface TarMember {
  path: string;
  body?: string | Buffer;
  type?: 'File' | 'Directory' | 'SymbolicLink' | 'Link';
  linkpath?: string;
  paxPath?: string;
}

function encodeTarBlock(header: Header, body: Buffer): Buffer {
  const h = Buffer.alloc(512);
  header.encode(h, 0);
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512);
  return Buffer.concat([h, body, pad]);
}

function buildTarGz(members: readonly TarMember[]): Buffer {
  const parts: Buffer[] = [];
  for (const m of members) {
    if (m.paxPath) {
      const recBody = `path=${m.paxPath}\n`;
      let len = recBody.length + 2;
      while (`${len} ${recBody}`.length !== len) len = `${len} ${recBody}`.length;
      const paxPayload = Buffer.from(`${len} ${recBody}`, 'utf8');
      parts.push(
        encodeTarBlock(
          new Header({
            path: 'PaxHeader/entry',
            type: 'ExtendedHeader',
            mode: 0o644,
            size: paxPayload.length,
            mtime: new Date(1_000_000_000_000),
          }),
          paxPayload,
        ),
      );
    }
    const body = Buffer.isBuffer(m.body) ? m.body : Buffer.from(m.body ?? '', 'utf8');
    parts.push(
      encodeTarBlock(
        new Header({
          path: m.path,
          type: m.type ?? 'File',
          mode: 0o755,
          size: body.length,
          ...(m.linkpath ? { linkpath: m.linkpath } : {}),
          mtime: new Date(1_000_000_000_000),
        }),
        body,
      ),
    );
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}

async function buildSyntheticRelease(
  opts: {
    withDesktop?: boolean;
    withAiRuntimeZip?: boolean;
    slug?: string;
    productName?: string;
    version?: string;
    omitInstallers?: readonly string[];
    extraInstallers?: readonly string[];
  } = {},
) {
  const slug = opts.slug ?? SLUG;
  const productName = opts.productName ?? NAME;
  const version = opts.version ?? '1.0.0';
  const files: RepoFiles = {};
  const sumLines: string[] = [];

  for (const key of MACHINE_KEYS) {
    const base = `${slug}-${key}`;
    const exeBody = await syntheticCore(slug, key);
    const gz = buildTarGz([
      { path: `${base}/${slug}`, body: exeBody },
      { path: `${base}/README.txt`, body: `release ${key}\n` },
    ]);
    const archive = `${base}.tar.gz`;
    files[archive] = gz;
    sumLines.push(`${sha256(gz)}  ${archive}`);
    sumLines.push(`${sha256(exeBody)}  ${base}/${slug}`);
  }

  if (opts.withDesktop) {
    files['search-1.0.0.zip'] = Buffer.from('plugin-zip');
    sumLines.push(`${sha256(files['search-1.0.0.zip'])}  search-1.0.0.zip`);
  }
  if (opts.withAiRuntimeZip) {
    const name = `${slug}-ai-runtime-windows-amd64.zip`;
    const body = Buffer.from('ai-runtime-zip');
    files[name] = body;
    sumLines.push(`${sha256(body)}  ${name}`);
  }

  if (opts.withDesktop) {
    const omit = new Set(opts.omitInstallers ?? []);
    const installers = [
      `${productName}-${version}-mac-arm64.dmg`,
      `${productName}-${version}-mac-x64.dmg`,
      `${productName}-${version}-mac-arm64.zip`,
      `${productName}-${version}-mac-x64.zip`,
      `${productName}-${version}-win-x64.exe`,
      `${productName}-${version}-win-arm64.exe`,
      `${productName}-${version}-linux-amd64.deb`,
      `${productName}-${version}-linux-arm64.deb`,
      `${productName}-${version}-linux-x86_64.AppImage`,
      `${productName}-${version}-linux-arm64.AppImage`,
      ...(opts.extraInstallers ?? []),
    ].filter((file) => !omit.has(file));
    for (const file of installers) {
      const body = Buffer.from(`installer:${file}`);
      files[file] = body;
      files[`evidence/${file}.json`] = desktopReceipt(file, sha256(body), parseSha256Sums(sumLines.join('\n')).entries, slug);
      sumLines.push(`${sha256(body)}  ${file}`);
    }
  }

  files['SHA256SUMS'] = `${sumLines.join('\n')}\n`;
  return createTestRepo(files, { prefix: 'release-verify-' });
}

function makeFakeRunner(responses: Record<string, CommandResult>): CommandRunner {
  return (cmd, args) => {
    const key = cmd === 'codesign' ? `${cmd} ${args[0]}` : cmd;
    const hit = responses[key];
    if (!hit) throw new Error(`unexpected command: ${cmd} ${args.join(' ')}`);
    return hit;
  };
}

describe('checkTransitionRepo', () => {
  test('real repository passes all transition release invariants', () => {
    const res = checkTransitionRepo(REPO);
    expect(res.errors).toEqual([]);
    expect(res.ok).toBe(true);
  });

  test('detects missing workflow desktop matrix targets', () => {
    const repo = createTestRepo(
      {
        'native/scripts/toolchains.env': readFileSync(join(REPO, 'native/scripts/toolchains.env'), 'utf8'),
        'native/rust/Cargo.toml': readFileSync(join(REPO, 'native/rust/Cargo.toml'), 'utf8'),
        'native/rust/Cargo.lock': readFileSync(join(REPO, 'native/rust/Cargo.lock'), 'utf8'),
        'licenses/native-rust/CRATES': readFileSync(join(REPO, 'licenses/native-rust/CRATES'), 'utf8'),
        '.github/workflows/release.yml': [
          'jobs:',
          '  desktop:',
          '    strategy:',
          '      matrix:',
          '        include:',
          '          - { os: macos-26, platform: mac, arch: arm64 }',
        ].join('\n'),
      },
      { prefix: 'release-repo-' },
    );
    const res = checkTransitionRepo(repo.root);
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes('mac/x64'))).toBe(true);
    expect(res.errors.some((e) => e.includes('win/x64'))).toBe(true);
    expect(res.errors.some((e) => e.includes('win/arm64'))).toBe(true);
    expect(res.errors.some((e) => e.includes('linux/x64'))).toBe(true);
    expect(res.errors.some((e) => e.includes('linux/arm64'))).toBe(true);
  });
});

describe('parseSha256Sums', () => {
  test('parses valid entries and rejects malformed, duplicate, or unsafe paths', () => {
    const h = 'a'.repeat(64);
    const good = parseSha256Sums(`${h.toUpperCase()}  foo.tar.gz\n${h} *bar/baz\n`);
    expect(good.errors).toEqual([]);
    expect(good.entries.get('foo.tar.gz')).toBe(h);
    expect(good.entries.get('bar/baz')).toBe(h);

    const bad = parseSha256Sums(
      ['not-a-line', `${h}  ../escape.tar.gz`, `${h}  /abs.tar.gz`, `${h}  dup.tar.gz`, `${h}  dup.tar.gz`].join('\n'),
    );
    expect(bad.errors.length).toBe(4);
    expect(parseSha256Sums('').errors[0]).toMatch(/empty/);
  });
});

describe('verifyReleaseDir', () => {
  test('verifies Stage 1 archives and their executables', async () => {
    const repo = await buildSyntheticRelease({ withAiRuntimeZip: true });
    const res = await verifyReleaseDir(repo.root);
    expect(res.errors).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.verifiedFiles.length).toBe(7);
    expect(res.verifiedMembers.length).toBe(6);
  });

  test('verifies all 10 desktop installers and rejects missing mac zip or unlisted files even when ai-runtime zip exists', async () => {
    const full = await buildSyntheticRelease({ withDesktop: true, withAiRuntimeZip: true });
    const ok = await verifyReleaseDir(full.root, { expectDesktop: true });
    expect(ok.errors).toEqual([]);
    expect(ok.ok).toBe(true);
    expect(ok.desktopInstallers.length).toBe(10);

    const changed = ok.desktopInstallers[0]!;
    full.write('evidence/' + changed + '.json', '{}');
    const mismatch = await verifyReleaseDir(full.root, { expectDesktop: true });
    expect(mismatch.errors.some((e) => e.includes(changed) && e.includes('evidence'))).toBe(true);

    const noDesktop = await buildSyntheticRelease({ withDesktop: false, withAiRuntimeZip: true });
    const missingAll = await verifyReleaseDir(noDesktop.root, { expectDesktop: true });
    expect(missingAll.ok).toBe(false);
    expect(missingAll.errors.some((e) => e.includes('no desktop installers'))).toBe(true);

    const missingMacZip = await buildSyntheticRelease({
      withDesktop: true,
      withAiRuntimeZip: true,
      omitInstallers: [`${NAME}-1.0.0-mac-arm64.zip`],
    });
    const missingZipRes = await verifyReleaseDir(missingMacZip.root, { expectDesktop: true });
    expect(missingZipRes.ok).toBe(false);
    expect(missingZipRes.errors.some((e) => e.includes(`${NAME}-1.0.0-mac-arm64.zip`))).toBe(true);

    // Extra desktop installer on disk not listed in SHA256SUMS is rejected.
    full.write(`${NAME}-1.0.0-extra.dmg`, 'unlisted');
    const unlisted = await verifyReleaseDir(full.root, { expectDesktop: true });
    expect(unlisted.ok).toBe(false);
    expect(unlisted.errors.some((e) => e.includes('not listed in SHA256SUMS'))).toBe(true);
  });

  test('rejects missing per-target desktop installers individually', async () => {
    const noMacX64Dmg = await buildSyntheticRelease({
      withDesktop: true,
      omitInstallers: [`${NAME}-1.0.0-mac-x64.dmg`],
    });
    const macRes = await verifyReleaseDir(noMacX64Dmg.root, { expectDesktop: true });
    expect(macRes.ok).toBe(false);
    expect(macRes.errors.some((e) => e.includes('mac-x64.dmg'))).toBe(true);

    const noLinuxArmDeb = await buildSyntheticRelease({
      withDesktop: true,
      omitInstallers: [`${NAME}-1.0.0-linux-arm64.deb`],
    });
    const linuxRes = await verifyReleaseDir(noLinuxArmDeb.root, { expectDesktop: true });
    expect(linuxRes.ok).toBe(false);
    expect(linuxRes.errors.some((e) => e.includes('linux-arm64.deb'))).toBe(true);

    const noWinArmExe = await buildSyntheticRelease({
      withDesktop: true,
      omitInstallers: [`${NAME}-1.0.0-win-arm64.exe`],
    });
    const winArmRes = await verifyReleaseDir(noWinArmExe.root, { expectDesktop: true });
    expect(winArmRes.ok).toBe(false);
    expect(winArmRes.errors.some((e) => e.includes('win-arm64.exe'))).toBe(true);
  });

  test('rejects mixed desktop installer versions', async () => {
    const mixed = await buildSyntheticRelease({
      withDesktop: true,
      extraInstallers: [`${NAME}-2.0.0-mac-arm64.dmg`],
    });
    const res = await verifyReleaseDir(mixed.root, { expectDesktop: true });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes('1.0.0') && e.includes('2.0.0'))).toBe(true);
  });

  test('rejects non-standard desktop installer filename alongside a complete 10-installer set', async () => {
    const stale = `${NAME}-0.9.0-linux-x64.AppImage`;
    const repo = await buildSyntheticRelease({
      withDesktop: true,
      withAiRuntimeZip: true,
      version: '1.0.0',
      extraInstallers: [stale],
    });
    const res = await verifyReleaseDir(repo.root, { expectDesktop: true });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes(stale))).toBe(true);
  });

  test('detects tampered archive member, symlink member, duplicate member, and PAX path entries', async () => {
    const repo = await buildSyntheticRelease();
    const key = 'linux-amd64';
    const base = `${SLUG}-${key}`;

    // Replace one archive with a PAX-overridden path for the executable and valid digests: should pass.
    const exeBody = await syntheticCore(SLUG, key);
    const paxGz = buildTarGz([{ path: 'short-placeholder', paxPath: `${base}/${SLUG}`, body: exeBody }]);
    repo.write(`${base}.tar.gz`, paxGz);
    const updatedSums = repo
      .read('SHA256SUMS')
      .split('\n')
      .map((line) => {
        if (line.endsWith(`  ${base}.tar.gz`)) return `${sha256(paxGz)}  ${base}.tar.gz`;
        if (line.endsWith(`  ${base}/${SLUG}`)) return `${sha256(exeBody)}  ${base}/${SLUG}`;
        return line;
      })
      .join('\n');
    repo.write('SHA256SUMS', updatedSums);
    const paxRes = await verifyReleaseDir(repo.root);
    expect(paxRes.errors).toEqual([]);
    expect(paxRes.ok).toBe(true);

    // Symlink in place of executable must fail.
    const symGz = buildTarGz([{ path: `${base}/${SLUG}`, type: 'SymbolicLink', linkpath: '/bin/sh' }]);
    repo.write(`${base}.tar.gz`, symGz);
    repo.write('SHA256SUMS', updatedSums.replace(new RegExp(`[0-9a-f]{64}  ${base}\\.tar\\.gz`), `${sha256(symGz)}  ${base}.tar.gz`));
    const symRes = await verifyReleaseDir(repo.root);
    expect(symRes.ok).toBe(false);
    expect(symRes.errors.some((e) => e.includes('not a regular file'))).toBe(true);

    // Duplicate executable entry must fail.
    const dupGz = buildTarGz([
      { path: `${base}/${SLUG}`, body: exeBody },
      { path: `${base}/${SLUG}`, body: 'evil-override' },
    ]);
    repo.write(`${base}.tar.gz`, dupGz);
    repo.write('SHA256SUMS', updatedSums.replace(new RegExp(`[0-9a-f]{64}  ${base}\\.tar\\.gz`), `${sha256(dupGz)}  ${base}.tar.gz`));
    const dupRes = await verifyReleaseDir(repo.root);
    expect(dupRes.ok).toBe(false);
    expect(dupRes.errors.some((e) => e.includes('duplicate archive member'))).toBe(true);
  });

  test('rejects empty top-level files listed in SHA256SUMS even when checksums match', async () => {
    const repo = await buildSyntheticRelease({ withDesktop: true, withAiRuntimeZip: true });
    const emptyDigest = sha256('');
    const emptyInstaller = `${NAME}-1.0.0-win-x64.exe`;
    const emptyAiZip = `${SLUG}-ai-runtime-windows-amd64.zip`;

    const replaceSum = (filename: string, digest: string) => {
      const updated = repo
        .read('SHA256SUMS')
        .split('\n')
        .map((line) => (line.endsWith(`  ${filename}`) ? `${digest}  ${filename}` : line))
        .join('\n');
      repo.write('SHA256SUMS', updated);
    };

    repo.write(emptyInstaller, '');
    replaceSum(emptyInstaller, emptyDigest);

    const installerRes = await verifyReleaseDir(repo.root, { expectDesktop: true });
    expect(installerRes.ok).toBe(false);
    expect(installerRes.errors.some((e) => e.includes(emptyInstaller) && e.includes('empty'))).toBe(true);
    expect(installerRes.errors.some((e) => e.includes(`desktop installer ${emptyInstaller} failed verification`))).toBe(true);
    expect(installerRes.desktopInstallers).not.toContain(emptyInstaller);
    expect(installerRes.verifiedFiles).not.toContain(emptyInstaller);

    const restoredInstaller = Buffer.from(`installer:${emptyInstaller}`);
    repo.write(emptyInstaller, restoredInstaller);
    replaceSum(emptyInstaller, sha256(restoredInstaller));

    repo.write(emptyAiZip, '');
    replaceSum(emptyAiZip, emptyDigest);

    const aiRes = await verifyReleaseDir(repo.root, { expectDesktop: true });
    expect(aiRes.ok).toBe(false);
    expect(aiRes.errors.some((e) => e.includes(emptyAiZip) && e.includes('empty'))).toBe(true);
    expect(aiRes.verifiedFiles).not.toContain(emptyAiZip);
    expect(aiRes.desktopInstallers).toContain(emptyInstaller);
  });
});

describe('inspectMacSigning', () => {
  test('accepts Developer ID + notarized app under all requirement flags', () => {
    const runner = makeFakeRunner({
      'codesign --verify': { exitCode: 0, stdout: '', stderr: '' },
      'codesign -dvv': {
        exitCode: 0,
        stdout: '',
        stderr: [
          'Executable=/tmp/App.app/Contents/MacOS/App',
          'Authority=Developer ID Application: Example Corp (TEAM123456)',
          'Authority=Developer ID Certification Authority',
          'TeamIdentifier=TEAM123456',
        ].join('\n'),
      },
      spctl: { exitCode: 0, stdout: '', stderr: '/tmp/App.app: accepted\nsource=Notarized Developer ID' },
      xcrun: { exitCode: 0, stdout: 'The validate action worked!', stderr: '' },
    });

    const res = inspectMacSigning('/tmp/App.app', { requireDeveloperId: true, requireNotarized: true }, runner);
    expect(res.ok).toBe(true);
    expect(res.signature).toBe('developer-id');
    expect(res.authority).toBe('Developer ID Application: Example Corp (TEAM123456)');
    expect(res.teamId).toBe('TEAM123456');
    expect(res.codesignVerifyOk).toBe(true);
    expect(res.gatekeeperOk).toBe(true);
    expect(res.stapled).toBe(true);
    expect(res.errors).toEqual([]);
  });

  test('a local Gatekeeper override cannot certify a notarized distribution', () => {
    const runner = makeFakeRunner({
      'codesign --verify': { exitCode: 0, stdout: '', stderr: '' },
      'codesign -dvv': {
        exitCode: 0,
        stdout: '',
        stderr: 'Authority=Developer ID Application: Example (TEAM123456)\nTeamIdentifier=TEAM123456',
      },
      spctl: { exitCode: 0, stdout: '', stderr: '/tmp/App.app: accepted\noverride=security disabled' },
      xcrun: { exitCode: 0, stdout: 'The validate action worked!', stderr: '' },
    });
    const result = inspectMacSigning('/tmp/App.app', { requireNotarized: true }, runner);
    expect(result.ok).toBe(false);
    expect(result.gatekeeperOk).toBe(false);
  });

  test('distinguishes Developer ID without notarization', () => {
    const runner = makeFakeRunner({
      'codesign --verify': { exitCode: 0, stdout: '', stderr: '' },
      'codesign -dvv': {
        exitCode: 0,
        stdout: '',
        stderr: 'Authority=Developer ID Application: Example Corp (TEAM123456)\nTeamIdentifier=TEAM123456\n',
      },
      spctl: { exitCode: 3, stdout: '', stderr: '/tmp/App.app: rejected\nsource=Unnotarized Developer ID' },
      xcrun: { exitCode: 65, stdout: '', stderr: 'The staple and validate action failed! Error 65.' },
    });

    expect(inspectMacSigning('/tmp/App.app', { requireDeveloperId: true }, runner).ok).toBe(true);
    const notarized = inspectMacSigning('/tmp/App.app', { requireDeveloperId: true, requireNotarized: true }, runner);
    expect(notarized.ok).toBe(false);
    expect(notarized.errors.some((e) => e.includes('spctl'))).toBe(true);
    expect(notarized.errors.some((e) => e.includes('stapler'))).toBe(true);
  });

  test('accepts valid ad-hoc signature by default and rejects it when Developer ID is required', () => {
    const adhocRunner = makeFakeRunner({
      'codesign --verify': { exitCode: 0, stdout: '', stderr: '' },
      'codesign -dvv': { exitCode: 0, stdout: '', stderr: 'Signature=adhoc\nTeamIdentifier=not set\n' },
      spctl: { exitCode: 3, stdout: '', stderr: 'rejected' },
      xcrun: { exitCode: 65, stdout: '', stderr: 'no ticket' },
    });
    const adhocFree = inspectMacSigning('/tmp/App.app', {}, adhocRunner);
    expect(adhocFree.ok).toBe(true);
    expect(adhocFree.signature).toBe('ad-hoc');
    expect(adhocFree.teamId).toBeUndefined();
    const adhocStrict = inspectMacSigning('/tmp/App.app', { requireDeveloperId: true }, adhocRunner);
    expect(adhocStrict.ok).toBe(false);
    expect(adhocStrict.errors.some((e) => e.includes('found ad-hoc'))).toBe(true);
  });

  test('rejects unsigned target, unreadable codesign info, and non-Developer-ID authority even without flags', () => {
    const unsignedRunner = makeFakeRunner({
      'codesign --verify': { exitCode: 1, stdout: '', stderr: '/tmp/App.app: code object is not signed at all' },
      'codesign -dvv': { exitCode: 1, stdout: '', stderr: '/tmp/App.app: code object is not signed at all' },
      spctl: { exitCode: 3, stdout: '', stderr: 'rejected' },
      xcrun: { exitCode: 65, stdout: '', stderr: 'no ticket' },
    });
    const unsignedFree = inspectMacSigning('/tmp/App.app', {}, unsignedRunner);
    expect(unsignedFree.ok).toBe(false);
    expect(unsignedFree.signature).toBe('unsigned');
    expect(unsignedFree.errors.some((e) => e.includes('unsigned'))).toBe(true);

    const toolFailRunner = makeFakeRunner({
      'codesign --verify': { exitCode: 127, stdout: '', stderr: 'spawnSync codesign ENOENT' },
      'codesign -dvv': { exitCode: 127, stdout: '', stderr: 'spawnSync codesign ENOENT' },
      spctl: { exitCode: 127, stdout: '', stderr: 'spawnSync spctl ENOENT' },
      xcrun: { exitCode: 127, stdout: '', stderr: 'spawnSync xcrun ENOENT' },
    });
    const toolFail = inspectMacSigning('/tmp/App.app', {}, toolFailRunner);
    expect(toolFail.ok).toBe(false);
    expect(toolFail.signature).toBe('unknown');
    expect(toolFail.errors.some((e) => e.includes('cannot read code signature'))).toBe(true);

    const otherAuthorityRunner = makeFakeRunner({
      'codesign --verify': { exitCode: 0, stdout: '', stderr: '' },
      'codesign -dvv': {
        exitCode: 0,
        stdout: '',
        stderr: 'Authority=Apple Development: Example Dev (DEV1234567)\nTeamIdentifier=DEV1234567\n',
      },
      spctl: { exitCode: 3, stdout: '', stderr: 'rejected' },
      xcrun: { exitCode: 65, stdout: '', stderr: 'no ticket' },
    });
    const otherRes = inspectMacSigning('/tmp/App.app', {}, otherAuthorityRunner);
    expect(otherRes.ok).toBe(false);
    expect(otherRes.signature).toBe('other');
    expect(otherRes.errors.some((e) => e.includes('found other'))).toBe(true);
  });

  test('fails on corrupted signature even without Developer ID requirement', () => {
    const brokenRunner = makeFakeRunner({
      'codesign --verify': { exitCode: 1, stdout: '', stderr: 'a sealed resource is missing or invalid' },
      'codesign -dvv': { exitCode: 0, stdout: '', stderr: 'Signature=adhoc\n' },
      spctl: { exitCode: 3, stdout: '', stderr: 'rejected' },
      xcrun: { exitCode: 65, stdout: '', stderr: 'no ticket' },
    });
    const res = inspectMacSigning('/tmp/App.app', {}, brokenRunner);
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes('codesign --verify'))).toBe(true);
  });
});
