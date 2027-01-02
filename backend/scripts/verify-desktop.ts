// Run in Stage 2 before unpacking, before signing and on the signed files.
// Signing may replace the outer Mach-O signature. It must preserve the
// embedded runtime and cannot change the identity used by machine archives.
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { SLUG, NAME, HUB_BIN } from '../shared/lib/brand.ts';
import { sha256File } from '../shared/host/checksum.ts';
import { getLoadedNativeAddonSync } from '../shared/native/index.ts';
import { archiveMember, archiveName, MACHINE_KEYS } from '../kernel/machines/transport/builds.ts';
import { verifyHost } from './host-package.ts';
import { verifyBinary } from './binary.ts';
import { smokeHolder } from './holder-smoke.ts';
import { verifyInstallers } from './verify-installers.ts';
import { inspectMacSigning, parseSha256Sums } from './release-verify.ts';
import { smokeDesktop } from './desktop-smoke.ts';

const os = process.env.DESKTOP_OS;
const arch = process.env.DESKTOP_ARCH;
if (!os || !arch || !['mac', 'win', 'linux'].includes(os) || !['arm64', 'x64'].includes(arch)) throw Error('expected a desktop target');
const key = (os === 'mac' ? 'darwin' : os === 'win' ? 'windows' : 'linux') + '-' + (arch === 'x64' ? 'amd64' : arch);
const stage = resolve('dist/desktop-stage');
const suffix = arch === 'x64' ? '' : '-' + arch;
const mode = process.argv[2];
const unpacked = resolve('dist/desktop', os + suffix + (os === 'mac' ? '' : '-unpacked'));
const extracted = mode === 'extracted';
const dir = extracted ? resolve(process.argv[3]!) : unpacked;
const contents = join(dir, NAME + '.app', 'Contents');
const resources = os === 'mac' ? join(contents, 'Resources') : join(dir, 'resources');
const packed = mode === 'packaged' || extracted;
const machines = join(packed ? resources : stage, 'machines');
const sums = readFileSync(join(machines, 'SHA256SUMS'), 'utf8');
const { entries, errors } = parseSha256Sums(sums);
if (errors.length) throw Error(errors.join('\n'));
if (mode === 'archives' || packed) {
  if (packed && sums !== readFileSync(join(stage, 'machines', 'SHA256SUMS'), 'utf8'))
    throw Error('machine inventory changed during packaging');
  for (const platform of MACHINE_KEYS) {
    const name = archiveName(platform);
    if (!entries.has(archiveMember(platform)) || (await sha256File(join(machines, name))) !== entries.get(name))
      throw Error('invalid machine archive ' + name);
  }
}
if (mode === 'installers') {
  await verifyInstallers(os, arch, process.argv[3] ?? '', entries, import.meta.path);
} else if (mode === 'stage' || packed) {
  const bin = packed ? (os === 'mac' ? join(contents, 'Helpers') : join(resources, 'bin')) : join(stage, 'bin');
  const name = HUB_BIN + (os === 'win' ? '.exe' : '');
  const path = join(bin, name);
  const addon = join(bin, SLUG + '-native.node');
  verifyBinary(readFileSync(addon), key, 'desktop transport', 'addon');
  if (extracted) {
    const appRoot = os === 'mac' ? join(contents, 'MacOS', NAME) : join(dir, os === 'win' ? NAME + '.exe' : SLUG);
    for (const file of [appRoot, path, addon, join(resources, 'app.asar')]) {
      const expected = join(unpacked, file.slice(dir.length));
      if ((await sha256File(file, { noFollow: true })) !== (await sha256File(expected, { noFollow: true })))
        throw Error('installer payload mismatch: ' + file);
    }
    if (os === 'mac') {
      const signing = inspectMacSigning(join(dir, NAME + '.app'), { requireNotarized: process.env.REQUIRE_MACOS_NOTARIZATION === '1' });
      if (!signing.ok) throw Error(signing.errors.join('\n'));
    }
  }
  const runtime = await verifyHost(readFileSync(path), SLUG, key, true, packed ? smokeHolder : undefined);
  if (os !== 'win' && (statSync(path).mode & 0o100) === 0) throw Error('core is not executable');
  if (!packed && os !== 'win' && (await sha256File(path)) !== entries.get(archiveMember(key)))
    throw Error('staged core differs from machine release');
  if (packed) {
    if (runtime !== (await verifyHost(readFileSync(join(stage, 'bin', name)), SLUG, key, true)))
      throw Error('runtime changed during packaging');
    // On Apple Silicon the Intel helper runs under Rosetta. The verifier's
    // own transport must match its Bun, while the app carries the x64 one.
    const local = arch === process.arch;
    if (!getLoadedNativeAddonSync(local ? { hubBin: path, standalone: true, resourcesPath: resources } : {}))
      throw Error('missing desktop transport');
    await smokeDesktop(path, machines);
    if (extracted && os === 'linux') {
      const musl = key + '-musl';
      const core = execFileSync('tar', ['-xOzf', join(machines, archiveName(musl)), archiveMember(musl)], { maxBuffer: 256 << 20 });
      await verifyHost(core, SLUG, musl, true, smokeHolder);
    }
  }
} else if (mode !== 'archives') throw Error('unknown desktop verification mode');
