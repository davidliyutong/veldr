// serve's CLI contract: download URL safety, removal of browser/TCP/proxy-auth
// flags, and verifying headless `serve` starts WITHOUT binding any TCP port
// and serves only `client.sock`.
import { describe, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { runDir } from '#shared/host/hostdirs.ts';
import { dataDir } from '#shared/lib/brand.ts';
import { extended } from '#shared/testdata/extended.ts';
import { removeAtEnd, tempDir } from '#shared/testdata/tempdir.ts';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION } from '#shared/proto/hublink/hello.ts';
import { openClientSession } from '#shared/proto/hublink/session.ts';
import { connectWssTransport } from '#shared/proto/hublink-transports/wss.ts';
import { connectSocket } from '#shared/proto/hublink/socket.ts';
import { hubModules } from '#kernel/config/registry.ts';
import { RemoteKey } from '#kernel/config/remote.ts';
import { settingFlags } from '#kernel/config/settings/index.ts';
import { sendHublinkRequest } from '#kernel/hublink/bridge.ts';
import type { RemoteStatus } from '#kernel/hublink/remote-types.ts';
import { callSocketOwner } from '#kernel/hublink/socket-owner.ts';
import { describedFeatures } from '#hosts/common/compose.ts';
import { cloudFlagsRefusal, OPTIONS, urlFlagsRefusal, wssFlagsRefusal } from './serve.ts';

/** A home for serve's instances; it and their runtime directories (outside
 * the home when its path is long: runDir) are removed when the test run
 * ends. */
function serveHome(prefix: string, ...instances: string[]): string {
  const home = tempDir(prefix);
  for (const inst of instances) removeAtEnd(runDir(join(home, dataDir(inst))));
  return home;
}

/** Starts `serve` on a new instance in home and resolves with its ready line. */
function startServe(
  home: string,
  inst: string,
  extra: string[] = [],
): { child: ChildProcessWithoutNullStreams; ready: Promise<Record<string, unknown>> } {
  const child = spawn(process.execPath, [join(import.meta.dir, 'main.ts'), 'serve', '--instance', inst, '--parent-stdio', ...extra], {
    env: { PATH: process.env.PATH ?? '', HOME: home },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => (stderr += chunk));
  const ready = new Promise<Record<string, unknown>>((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ready; stderr:\n${stderr}`)), 30_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
        } catch (e) {
          reject(e);
        }
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`serve exited early with ${code}; stderr:\n${stderr}`));
    });
  });
  return { child, ready };
}

/** Stops a serve started by startServe: its stdin closes. */
async function stopServe(child: ChildProcessWithoutNullStreams): Promise<void> {
  child.stdin.end();
  await new Promise<void>((resolve) => {
    if (child.exitCode !== null) return resolve();
    const t = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 10_000);
    child.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
  });
}

describe('serve', () => {
  test('browser/TCP/proxy-auth CLI flags are removed', () => {
    const keys = Object.keys(OPTIONS);
    for (const removed of ['listen', 'local-only', 'allowed-origin', 'user-header', 'proxy-secret-file', 'insecure-listen', 'web-dir']) {
      expect(keys).not.toContain(removed);
    }
    // serve.ts itself never invokes Bun.serve (no TCP HTTP listener).
    const src = readFileSync(join(import.meta.dir, 'serve.ts'), 'utf8');
    expect(src).not.toContain('Bun.serve');
  });

  test('--npm-registry and --code-server-url hold no user information, query or fragment', () => {
    expect(urlFlagsRefusal({})).toBe('');
    expect(urlFlagsRefusal({ 'npm-registry': '', 'code-server-url': undefined })).toBe('');
    expect(
      urlFlagsRefusal({
        'npm-registry': 'https://npm.example/registry/',
        'code-server-url': 'https://mirror.example/code-server/v{version}/{file}',
      }),
    ).toBe('');
    for (const flag of ['npm-registry', 'code-server-url'])
      for (const url of ['https://u:p@mirror.example/npm', 'https://mirror.example/npm?x', 'https://mirror.example/npm#y', 'ftp://m/x']) {
        const why = urlFlagsRefusal({ [flag]: url });
        expect(why).toStartWith(`--${flag}: `);
        expect(why).toContain('--seed-dir');
        // The refusal does not repeat what may be a secret.
        expect(why).not.toContain('u:p');
      }
  });

  test("the WSS flags are the remote.wss settings' (off by default): an address, a certificate with its key or neither", () => {
    // They set and lock their settings; serve's own flags do not hold them.
    const flags = settingFlags(hubModules(describedFeatures()));
    for (const [name, key] of [
      ['wss-listen', RemoteKey.WssListen],
      ['wss-cert', RemoteKey.WssCert],
      ['wss-key', RemoteKey.WssKey],
    ]) {
      expect(flags.find((f) => f.name === name)).toMatchObject({ key, default: '' });
      expect(Object.keys(OPTIONS)).not.toContain(name);
    }
    expect(wssFlagsRefusal({})).toBe('');
    expect(wssFlagsRefusal({ 'wss-listen': '', 'wss-cert': '', 'wss-key': '' })).toBe('');
    expect(wssFlagsRefusal({ 'wss-listen': '127.0.0.1:8443' })).toBe('');
    expect(wssFlagsRefusal({ 'wss-listen': '[::]:8443', 'wss-cert': 'c.pem', 'wss-key': 'k.pem' })).toBe('');
    // A certificate may be given while the address is an administrator's setting.
    expect(wssFlagsRefusal({ 'wss-cert': 'c.pem', 'wss-key': 'k.pem' })).toBe('');
    expect(wssFlagsRefusal({ 'wss-listen': ':8443' })).toStartWith('--wss-listen ');
    expect(wssFlagsRefusal({ 'wss-listen': '8443' })).toStartWith('--wss-listen ');
    expect(wssFlagsRefusal({ 'wss-listen': '127.0.0.1:8443', 'wss-cert': 'c.pem' })).toContain('go together');

    // --cloud-url sets and locks remote.cloud.url, accepting https:// or loopback http:// only.
    expect(flags.find((f) => f.name === 'cloud-url')).toMatchObject({ key: RemoteKey.CloudUrl, default: '' });
    expect(cloudFlagsRefusal({})).toBe('');
    expect(cloudFlagsRefusal({ 'cloud-url': '' })).toBe('');
    expect(cloudFlagsRefusal({ 'cloud-url': 'https://cloud.example.com' })).toBe('');
    expect(cloudFlagsRefusal({ 'cloud-url': 'http://127.0.0.1:8787' })).toBe('');
    expect(cloudFlagsRefusal({ 'cloud-url': 'http://localhost:8787' })).toBe('');
    expect(cloudFlagsRefusal({ 'cloud-url': 'http://cloud.example.com' })).toStartWith('--cloud-url: ');
    const credRefusal = cloudFlagsRefusal({ 'cloud-url': 'https://user:secret@cloud.example.com' });
    expect(credRefusal).toStartWith('--cloud-url: ');
    expect(credRefusal).not.toContain('secret');
  });

  // The executable refuses to start with credentials in a download URL or with removed browser flags.
  test('the hub refuses credentials in download URLs and removed browser flags', () => {
    const home = serveHome('serve-url-', 'e2e-serve-url', 'e2e-serve-flag');
    try {
      for (const args of [
        ['--npm-registry', 'https://u:p@mirror.example/npm'],
        ['--npm-registry', 'https://mirror.example/npm?token=x'],
        ['--npm-registry', 'https://mirror.example/npm#y'],
        ['--code-server-url', 'https://u:p@mirror.example/v{version}/{file}'],
      ]) {
        const r = spawnSync(process.execPath, [join(import.meta.dir, 'main.ts'), 'serve', '--instance', 'e2e-serve-url', ...args], {
          env: { PATH: process.env.PATH ?? '', HOME: home },
          encoding: 'utf8',
          timeout: 30_000,
        });
        expect([args[1], r.status]).toEqual([args[1], 1]);
        expect(r.stderr).toContain(`${args[0]}: `);
        expect(r.stderr).not.toContain('u:p');
      }
      for (const flag of ['--listen=127.0.0.1:7780', '--local-only', '--user-header=Remote-User', '--allowed-origin=https://a.test']) {
        const r = spawnSync(process.execPath, [join(import.meta.dir, 'main.ts'), 'serve', '--instance', 'e2e-serve-flag', flag], {
          env: { PATH: process.env.PATH ?? '', HOME: home },
          encoding: 'utf8',
          timeout: 30_000,
        });
        expect([flag, r.status]).toEqual([flag, 1]);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);

  test.skipIf(process.platform === 'win32')(
    'headless serve binds only client.sock (0600) with no TCP listener',
    async () => {
      const inst = `e2e-sock-${process.pid}`;
      const home = serveHome('serve-sock-', inst);
      const child = spawn(process.execPath, [join(import.meta.dir, 'main.ts'), 'serve', '--instance', inst, '--parent-stdio'], {
        env: { PATH: process.env.PATH ?? '', HOME: home },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => (stderr += chunk));
      try {
        const ready = await new Promise<Record<string, unknown>>((resolve, reject) => {
          let buf = '';
          const timer = setTimeout(() => reject(new Error(`timed out waiting for ready; stderr:\n${stderr}`)), 15_000);
          child.stdout.setEncoding('utf8');
          child.stdout.on('data', (chunk: string) => {
            buf += chunk;
            const nl = buf.indexOf('\n');
            if (nl >= 0) {
              clearTimeout(timer);
              try {
                resolve(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
              } catch (e) {
                reject(e);
              }
            }
          });
          child.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`serve exited early with ${code}; stderr:\n${stderr}`));
          });
        });

        expect(ready.event).toBe('ready');
        expect(ready.url).toBeUndefined();
        expect(typeof ready.socket).toBe('string');
        expect(String(ready.socket)).toEndWith('client.sock');
        expect(typeof ready.hubId).toBe('string');
        expect(String(ready.pubkey)).toMatch(/^[0-9a-f]{64}$/);

        // client.sock exists with 0600 permissions and answers socket-owner commands.
        const sockPath = String(ready.socket);
        expect(statSync(sockPath).mode & 0o777).toBe(0o600);
        const listed = await callSocketOwner(sockPath, { op: 'devices', action: 'list' });
        expect(listed).toMatchObject({ ok: true, hubId: ready.hubId, devices: [] });

        // Verify the hub process has zero listening TCP sockets when lsof is available.
        const lsof = spawnSync('lsof', ['-nP', '-a', '-p', String(child.pid), '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8' });
        if (!lsof.error) {
          expect(lsof.stdout.trim()).toBe('');
        }
      } finally {
        child.stdin.end();
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            child.kill('SIGKILL');
            resolve();
          }, 5_000);
          child.once('exit', () => {
            clearTimeout(t);
            resolve();
          });
        });
        rmSync(home, { recursive: true, force: true });
      }
    },
    30_000,
  );

  // The production entry of the paired phones on the network: serve with
  // --wss-listen, a device paired as `mobile` on client.sock (as `pair
  // --device-class mobile` does), its Noise IK session over WSS and the
  // Hub's answers to it. No machine is connected (--machine names none), so
  // nothing is started on this host.
  extended(
    'with --wss-listen a paired mobile device reaches the hub over WSS, the only TCP port it binds',
    async () => {
      if (process.platform === 'win32') return; // pairing goes through client.sock
      const inst = `e2e-wss-${process.pid}`;
      const home = serveHome('serve-wss-', inst);
      const { child, ready } = startServe(home, inst, ['--wss-listen', '127.0.0.1:0', '--machine', 'none']);
      let firstPin = '';
      try {
        const r = await ready;
        const w = r.wss as { url: string; spkiPin: string };
        firstPin = w.spkiPin;
        expect(w.url).toMatch(/^wss:\/\/127\.0\.0\.1:\d+\/hublink$/);
        expect(w.spkiPin).toMatch(/^sha256\//);
        // The self-signed certificate is the namespace's, private to the user.
        const certFile = join(home, dataDir(inst), 'hub-wss.json');
        expect(existsSync(certFile)).toBe(true);
        expect(statSync(certFile).mode & 0o777).toBe(0o600);
        // Its only TCP listener is the endpoint.
        const lsof = spawnSync('lsof', ['-nP', '-a', '-p', String(child.pid), '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8' });
        if (!lsof.error) {
          const listening = lsof.stdout.trim().split('\n').slice(1);
          expect(listening.length).toBe(1);
          expect(listening[0]).toContain(`127.0.0.1:${new URL(w.url).port}`);
        }

        const kp = generateX25519KeyPair();
        const paired = await callSocketOwner(String(r.socket), {
          op: 'pair',
          pubkey: Buffer.from(kp.publicKey).toString('hex'),
          name: 'Phone',
          deviceClass: 'mobile',
        });
        expect(paired).toMatchObject({ ok: true, hubId: r.hubId });

        const session = await openClientSession(
          await connectWssTransport({ url: w.url, tls: { mode: 'pinned', pinnedSpkiSha256: w.spkiPin } }),
          {
            hello: {
              proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
              api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
              caps: [],
              build: 'test',
            },
            staticKeyPair: kp,
            serverStaticPubKey: Buffer.from(String(r.pubkey), 'hex'),
          },
        );
        try {
          expect(session.mode).toBe('normal');
          const host = `${String(r.hubId)}.hub.localhost`;
          const states = await sendHublinkRequest(session, {
            method: 'GET',
            url: `https://${host}/api/p/chat/states`,
            headers: { Host: host },
          });
          expect(states.status).toBe(200);
          const files = await sendHublinkRequest(session, {
            method: 'GET',
            url: `https://${host}/api/m/local/list?path=/`,
            headers: { Host: host },
          });
          expect(files.status).toBe(403);
          expect(((await files.json()) as { error: string }).error).toBe('device_class_denied');
        } finally {
          session.close();
        }
      } finally {
        await stopServe(child);
      }

      // Started again, the hub serves the same certificate key: the pin stays.
      const again = startServe(home, inst, ['--wss-listen', '127.0.0.1:0', '--machine', 'none']);
      try {
        const r2 = await again.ready;
        expect((r2.wss as { spkiPin: string }).spkiPin).toBe(firstPin);
      } finally {
        await stopServe(again.child);
        rmSync(home, { recursive: true, force: true });
      }

      // Bad WSS flags: the hub does not start.
      const bad = spawnSync(process.execPath, [join(import.meta.dir, 'main.ts'), 'serve', '--instance', inst, '--wss-listen', ':8443'], {
        env: { PATH: process.env.PATH ?? '', HOME: home },
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain('--wss-listen');
    },
    90_000,
  );

  // An administrator publishes the WSS endpoint of a running hub from a
  // paired desktop device (over a dial relay on client.sock): the setting
  // starts it, /api/remote reports it, a paired phone reaches it, and
  // clearing the setting stops it. --wss-listen= fixes it off.
  extended(
    'an administrator turns the WSS endpoint on and off with PUT /api/backend/settings',
    async () => {
      if (process.platform === 'win32') return; // pairing goes through client.sock
      const inst = `e2e-remote-${process.pid}`;
      const home = serveHome('serve-remote-', inst);
      const hello = {
        proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
        api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
        caps: [],
        build: 'test',
      };
      const { child, ready } = startServe(home, inst, ['--machine', 'none']);
      try {
        const r = await ready;
        expect(r.wss).toBeUndefined();
        const sock = String(r.socket);
        const pair = async (deviceClass: 'desktop' | 'mobile') => {
          const kp = generateX25519KeyPair();
          const paired = await callSocketOwner(sock, {
            op: 'pair',
            pubkey: Buffer.from(kp.publicKey).toString('hex'),
            name: deviceClass,
            deviceClass,
          });
          expect(paired).toMatchObject({ ok: true });
          return kp;
        };
        const admin = await openClientSession(await connectSocket(sock, { relayed: true }), {
          hello,
          staticKeyPair: await pair('desktop'),
          serverStaticPubKey: Buffer.from(String(r.pubkey), 'hex'),
        });
        const host = `${String(r.hubId)}.hub.localhost`;
        const call = (method: string, path: string, body?: unknown) =>
          sendHublinkRequest(admin, {
            method,
            url: `https://${host}${path}`,
            headers: { Host: host, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
        const status = async () => (await (await call('GET', '/api/remote')).json()) as RemoteStatus;
        try {
          expect((await status()).wss).toMatchObject({ listen: '', listening: false, locked: false });
          const put = await call('PUT', '/api/backend/settings', { key: RemoteKey.WssListen, value: '127.0.0.1:0' });
          expect(put.status).toBe(200);
          const on = await status();
          expect(on.wss).toMatchObject({ listen: '127.0.0.1:0', listening: true, selfSigned: true });
          expect(on.wss.bound).toMatch(/^wss:\/\/127\.0\.0\.1:\d+\/hublink$/);
          expect(on.wss.urls).toEqual([on.wss.bound!]);

          const phone = await openClientSession(
            await connectWssTransport({ url: on.wss.bound!, tls: { mode: 'pinned', pinnedSpkiSha256: on.wss.spkiPin! } }),
            { hello, staticKeyPair: await pair('mobile'), serverStaticPubKey: Buffer.from(String(r.pubkey), 'hex') },
          );
          expect(phone.mode).toBe('normal');
          phone.close();

          expect((await call('DELETE', `/api/backend/settings?key=${RemoteKey.WssListen}`)).status).toBe(200);
          expect((await status()).wss).toMatchObject({ listen: '', listening: false });
          await expect(
            connectWssTransport({ url: on.wss.bound!, tls: { mode: 'pinned', pinnedSpkiSha256: on.wss.spkiPin! } }),
          ).rejects.toThrow();
        } finally {
          admin.close();
        }
      } finally {
        await stopServe(child);
      }

      // --wss-listen= fixes the endpoint off: the setting cannot turn it on.
      const locked = startServe(home, inst, ['--machine', 'none', '--wss-listen=']);
      try {
        const r = await locked.ready;
        expect(r.wss).toBeUndefined();
        const kp = generateX25519KeyPair();
        await callSocketOwner(String(r.socket), { op: 'pair', pubkey: Buffer.from(kp.publicKey).toString('hex'), name: 'Desk' });
        const admin = await openClientSession(await connectSocket(String(r.socket), { relayed: true }), {
          hello,
          staticKeyPair: kp,
          serverStaticPubKey: Buffer.from(String(r.pubkey), 'hex'),
        });
        try {
          const host = `${String(r.hubId)}.hub.localhost`;
          const put = await sendHublinkRequest(admin, {
            method: 'PUT',
            url: `https://${host}/api/backend/settings`,
            headers: { Host: host, 'Content-Type': 'application/json' },
            body: JSON.stringify({ key: RemoteKey.WssListen, value: '127.0.0.1:0' }),
          });
          expect(put.status).toBe(409);
          expect(((await put.json()) as { error: string }).error).toBe('locked');
        } finally {
          admin.close();
        }
      } finally {
        await stopServe(locked.child);
        rmSync(home, { recursive: true, force: true });
      }
    },
    90_000,
  );
});
