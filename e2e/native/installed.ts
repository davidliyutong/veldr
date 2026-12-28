// Install and replace a live CLI in a private prefix. Both versions consume
// only files verified against the supplied release inventories.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { env as brandEnv, SLUG } from '../../backend/shared/lib/brand.ts';
import { sha256File } from '../../backend/shared/host/checksum.ts';
import { archiveName, archiveMember, bareName } from '../../backend/kernel/machines/transport/builds.ts';
import { sendHublinkRequest } from '../../backend/shared/proto/hublink/bridge.ts';
import { parseSha256Sums } from '../../backend/scripts/release-verify.ts';
import type { PluginsDocument } from '../../packages/hub-contract/src/plugins.ts';
import { waitFor } from '../harness/wait.ts';
import { switchHot } from '../harness/settings.ts';

const [from, to] = process.argv.slice(2);
if (!from || !to || process.platform === 'win32') throw Error('pass the previous and candidate POSIX release directories');
const out = mkdtempSync('/tmp/hie-install-');
const key = process.platform + '-' + (process.arch === 'x64' ? 'amd64' : 'arm64');
const member = archiveMember(key),
  archive = archiveName(key);
const bin = join(out, 'bin'),
  exe = join(bin, SLUG);
const isolated = { HOME: out, TMPDIR: out, PATH: '/usr/bin:/bin', LANG: 'C' };
const version = (path: string) =>
  execFileSync(path, ['version'], { cwd: out, env: isolated, timeout: 30000, encoding: 'utf8' }).trim().split(/\s+/).at(-1)!;
async function prepare(dir: string, name: string) {
  const text = readFileSync(join(dir, 'SHA256SUMS'), 'utf8');
  const { entries, errors } = parseSha256Sums(text);
  assert.deepEqual(errors, []);
  const src = join(dir, archive);
  assert.equal(await sha256File(src), entries.get(archive));
  const target = join(out, name);
  const fd = openSync(target, 'wx', 0o700);
  try {
    execFileSync('tar', ['-xOzf', src, member], { stdio: ['ignore', fd, 'inherit'] });
  } finally {
    closeSync(fd);
  }
  const sha = await sha256File(target);
  assert.equal(sha, entries.get(member));
  return { version: version(target), text, dir, src, target, sha };
}

async function exercise() {
  const old = await prepare(resolve(from!), 'old');
  const next = await prepare(resolve(to!), 'next');
  let fault: 'truncated' | 'member' | undefined;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === '/SHA256SUMS') return new Response(fault === 'member' ? next.text.replace(next.sha, '0'.repeat(64)) : next.text);
      if (path !== '/' + archive) return new Response(null, { status: 404 });
      const file = Bun.file(next.src);
      return new Response(fault === 'truncated' ? file.slice(0, 8192) : file);
    },
  });
  async function install(dest: string) {
    const p = Bun.spawn(['/bin/sh', resolve('scripts/install.sh'), '--bin-dir', dest, '--version', next.version], {
      env: { ...isolated, [brandEnv('RELEASE_URL')]: server.url.origin },
      cwd: out,
      stdout: 'ignore',
      stderr: 'pipe',
      timeout: 120000,
    });
    const [status, diagnostic] = await Promise.all([p.exited, new Response(p.stderr).text()]);
    if (fault) {
      assert.notEqual(status, 0);
      assert.match(diagnostic, /SHA-256 mismatch/);
    } else assert.equal(status, 0, diagnostic);
  }
  try {
    const fresh = join(out, 'clean');
    await install(fresh);
    assert.equal(await sha256File(join(fresh, SLUG)), next.sha);
    mkdirSync(bin, { mode: 0o700 });
    copyFileSync(old.target, exe);
    process.env.E2E_DIR = out;
    const { Instance } = await import('../harness/instance.ts');
    const { TermClient } = await import('../harness/term.ts');
    const { generateX25519KeyPair } = await import('../harness/hublink.ts');
    const { paths } = await import('../harness/paths.ts');
    symlinkSync(exe, paths.hub);
    mkdirSync(paths.agents, { mode: 0o700 });
    mkdirSync(paths.fakeBin, { mode: 0o700 });
    const stage = (release: typeof old) => {
      copyFileSync(join(release.dir, 'SHA256SUMS'), join(paths.agents, 'SHA256SUMS'));
      copyFileSync(release.target, join(paths.agents, bareName(key)));
    };
    stage(old);
    const hub = await Instance.start({ args: ['--offline'] });
    let upgraded: typeof hub | undefined;
    try {
      const passphrase = randomBytes(24).toString('hex');
      const secret = randomBytes(16).toString('hex');
      const device = generateX25519KeyPair();
      const paired = await hub.pairDevice(Buffer.from(device.publicKey).toString('hex'), 'pinned');
      const client = await hub.openHublinkClient(device);
      await hub.api('POST', '/api/p/vault/passphrase', { passphrase });
      await hub.api('PUT', '/api/p/vault/vars/UPGRADE_TEST', { value: secret });
      await switchHot(hub, 'whiteboard', false);
      const term = new TermClient(hub);
      const terminal = await term.call<{ address: string; pid: number }>('terminal.run', {
        cwd: hub.work,
        argv: ['/bin/sh', '-c', 'echo READY; exec cat'],
      });
      await term.waitScreen(terminal.address, /READY/);
      assert.ok(terminal.pid > 1);
      for (fault of ['truncated', 'member'] as const) {
        await install(bin);
        assert.equal(await sha256File(exe), old.sha);
        assert.ok((await client.fetch('GET', '/api/machines')).ok);
      }
      fault = undefined;
      const file = join(hub.work, 'resumable.bin');
      const bytes = randomBytes((2 << 20) + 19);
      const id = 'upgrade-pending-1';
      const url = '/api/m/local/p/files/upload?' + new URLSearchParams({ path: file, uploadId: id, totalBytes: String(bytes.length) });
      const query = '/api/m/local/p/files/uploads/' + id;
      const appHost = SLUG + '.localhost';
      const signal = new AbortController();
      const partial = sendHublinkRequest(client.session, {
        url: 'https://' + appHost + url,
        method: 'POST',
        headers: { host: appHost, 'content-length': String(bytes.length) },
        signal: signal.signal,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes.subarray(0, 1 << 20));
          },
        }),
      }).then(
        (r) => r.status,
        () => 0,
      );
      try {
        await waitFor(async () => (await hub.api<{ offset: number }>('GET', query)).offset > 0, { what: 'staged upload', timeout: 25000 });
        await install(bin);
        assert.equal(await sha256File(exe), next.sha);
        assert.ok((await client.fetch('GET', '/api/machines')).ok);
        assert.equal(existsSync(file), false);
      } finally {
        // Lose the transport while a write is pending. A DELETE would
        // explicitly abandon the lease and is a different operation.
        client.close('upgrade');
        signal.abort();
        term.close();
      }
      assert.ok((await partial) !== 200);
      await hub.stopHub(false);
      stage(next);
      upgraded = await hub.again();
      assert.equal(upgraded.hubId, paired.hubId);
      assert.equal(upgraded.pubkey, paired.pubkey);
      const retained = await upgraded.openHublinkClient(device);
      try {
        const plugins = await retained.api<PluginsDocument>('GET', '/api/plugins');
        assert.equal(plugins.plugins.find((p) => p.id === 'whiteboard')?.state.kind, 'off');
        await retained.api('POST', '/api/p/vault/unlock', { passphrase });
        const revealed = await retained.api<{ value: string }>('POST', '/api/p/vault/vars/UPGRADE_TEST/reveal', {});
        assert.ok(revealed.value === secret, 'vault value changed');
        const now = new TermClient(upgraded);
        try {
          const record = await now.call<{ pid: number }>('terminal.get', { terminal: terminal.address });
          assert.equal(record.pid, terminal.pid);
          await now.waitScreen(terminal.address, /READY/);
        } finally {
          now.close();
        }
        const lease = await retained.api<{ offset: number }>('GET', query);
        assert.ok(lease.offset > 0 && lease.offset < bytes.length);
        assert.equal(existsSync(file), false);
        const remaining = bytes.subarray(lease.offset);
        await retained.api('POST', url + '&offset=' + lease.offset, remaining, { 'content-length': String(remaining.length) });
        assert.ok(readFileSync(file).equals(bytes));
        const receipt = await retained.api<{ commit: { state: string; path: string } }>('GET', query);
        assert.deepEqual(receipt.commit, { state: 'committed', path: file });
        await upgraded.revokeDevice(paired.device.id);
        await waitFor(() => retained.closed, { what: 'revoked connection' });
        await assert.rejects(upgraded.openHublinkClient(device));
        console.log(
          JSON.stringify({
            from: old.version,
            to: next.version,
            sha256: next.sha,
            clean: true,
            failedInstalls: 2,
            paired: true,
            revoked: true,
            vault: true,
            plugin: true,
            terminal: true,
            resumedAt: lease.offset,
          }),
        );
      } finally {
        retained.close('done');
      }
    } catch (e) {
      console.error((upgraded ?? hub).logs().slice(-2000));
      throw e;
    } finally {
      await upgraded?.stopHub(true);
      await hub.stop();
    }
  } finally {
    server.stop(true);
  }
}
try {
  await exercise();
} finally {
  rmSync(out, { recursive: true, force: true });
}
