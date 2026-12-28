// Reuse the SSH handover scenario with two *different distributions*.
// Only the isolated hub changes. The fake agent, UI and test keys are the
// same for each run. The harness owns both temporary homes and the container.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sha256File } from '../../backend/shared/host/checksum.ts';
import { parseSha256Sums } from '../../backend/scripts/release-verify.ts';
import { archiveMember, archiveName, bareName } from '../../backend/kernel/machines/transport/builds.ts';
import { olderVersion, parseVersion } from '../../backend/shared/proto/agentproto/proto.ts';

const [from, to] = process.argv.slice(2);
if (!from || !to) throw Error('pass two directories containing Stage 1 archives and SHA256SUMS');
const fixtures = resolve(process.env.E2E_DIR ?? 'dist/e2e');
const arch = (a: string) => (/^(x64|amd64|x86_64)$/.test(a) ? 'amd64' : 'arm64');
const local = process.platform + '-' + arch(process.arch);
const remote = 'linux-' + arch(execFileSync('docker', ['info', '--format', '{{.Architecture}}'], { encoding: 'utf8' }).trim());
const out = mkdtempSync('/tmp/hie-upgrade-');
async function prepare(root: string, suffix: string) {
  const dir = resolve(root);
  const { entries, errors } = parseSha256Sums(readFileSync(join(dir, 'SHA256SUMS'), 'utf8'));
  assert.deepEqual(errors, []);
  const origin = join(out, 'machines' + suffix);
  mkdirSync(origin, { mode: 0o700 });
  copyFileSync(join(dir, 'SHA256SUMS'), join(origin, 'SHA256SUMS'));
  const exe = join(out, 'hub' + suffix);
  for (const key of new Set([local, remote, remote + '-musl'])) {
    const archive = archiveName(key);
    assert.equal(await sha256File(join(dir, archive)), entries.get(archive), archive);
    const member = archiveMember(key);
    const target = key === local ? exe : join(origin, bareName(key));
    const fd = openSync(target, 'wx', 0o700);
    try {
      execFileSync('tar', ['-xOzf', join(dir, archive), member], { stdio: ['ignore', fd, 'inherit'] });
    } finally {
      closeSync(fd);
    }
    assert.equal(await sha256File(target), entries.get(member));
    if (key === local) copyFileSync(exe, join(origin, bareName(key)));
  }
  const digest = await sha256File(exe);
  const version = execFileSync(exe, ['version'], { cwd: out, env: { HOME: out, PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 20_000 })
    .trim()
    .split(/\s+/)
    .at(-1)!;
  assert.ok(parseVersion(version), version);
  console.log(JSON.stringify({ version, digest, machine: entries.get(archiveMember(remote + '-musl')) }));
  return version;
}
try {
  for (const dir of ['ui', 'mobile', 'fakebin', 'hc', 'plugin-hub', 'payload', remote]) {
    const src = join(fixtures, dir);
    if (existsSync(src)) symlinkSync(src, join(out, dir));
  }
  const initial = await prepare(from, '');
  const newer = await prepare(to, '-newer');
  assert.ok(olderVersion(initial, newer), 'candidate version must be newer than the baseline');
  const result = spawnSync(
    'scripts/e2e.sh',
    [
      '--workers=1',
      'plugins/machines/tests/ssh.spec.ts',
      'plugins/machines/tests/nodes.spec.ts',
      '-g',
      'node upgrade (keeps a live PTY|leaves an explicitly stopped terminal core)',
    ],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        E2E_DIR: out,
        E2E_INITIAL_VERSION: initial,
        E2E_NEWER_VERSION: newer,
        SKIP_BUILD: '1',
        E2E_REQUIRE_DOCKER: '1',
        E2E_REQUIRE_DESKTOP: '1',
      },
    },
  );
  assert.equal(result.status, 0);
} finally {
  rmSync(out, { recursive: true, force: true });
}
