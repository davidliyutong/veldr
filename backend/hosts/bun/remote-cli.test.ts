import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { discard } from '#shared/lib/log.ts';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION, type Hello } from '#shared/proto/hublink/hello.ts';
import { openClientSession } from '#shared/proto/hublink/session.ts';
import { byteStreamTransport } from '#shared/proto/hublink/framing.ts';
import { Access } from '#kernel/access/index.ts';
import { noAudit } from '#kernel/audit.ts';
import { Keybindings } from '#kernel/config/keybindings/index.ts';
import { hubModules } from '#kernel/config/registry.ts';
import { Settings } from '#kernel/config/settings/index.ts';
import { PairedDevices, ephemeralHubIdentity } from '#kernel/devices/index.ts';
import { createHub } from '#kernel/hub.ts';
import { Guard } from '#kernel/http/guard.ts';
import { HublinkServer, sendHublinkRequest } from '#kernel/hublink/index.ts';
import { Machines } from '#kernel/machines/manager.ts';
import { Registry } from '#kernel/machines/registry.ts';
import { describedFeatures, hostRoutes } from '#hosts/common/compose.ts';
import { EXIT_HUB_NOT_RUNNING, EXIT_OK, EXIT_UNSUPPORTED, EXIT_USAGE, devicesCommand, dialCommand, pairCommand } from './remote-cli.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'cli-hl-test-'));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

function makeBuffers() {
  const outChunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.on('data', (c: Buffer) => outChunks.push(Buffer.from(c)));
  stderr.on('data', (c: Buffer) => errChunks.push(Buffer.from(c)));
  return {
    stdout,
    stderr,
    out: () => Buffer.concat(outChunks).toString('utf8'),
    err: () => Buffer.concat(errChunks).toString('utf8'),
  };
}

async function startTestHub(sockPath: string) {
  const access = new Access();
  const identity = ephemeralHubIdentity();
  const devices = new PairedDevices();
  const features = describedFeatures();
  const settings = new Settings('', { modules: hubModules(features) });
  const hub = createHub({
    guard: new Guard({ allowedOrigins: [], proxySecret: '', logger: discard }),
    audit: noAudit,
    access,
    logger: discard,
    machines: new Machines({
      specs: [{ id: 'local', label: 'Local', kind: 'local', enabled: true }],
      registry: Registry.memory(),
      logger: discard,
      dial: () => Promise.reject(new Error('offline')),
    }),
    settings,
    features,
  });
  const stopRoutes = hostRoutes(hub, { settings, keybindings: new Keybindings(''), identity, devices, sshLogin: false, web: null });
  const server = new HublinkServer({ hub, identity, devices, access, audit: noAudit, settings, logger: discard });
  await server.listen(sockPath);
  cleanups.push(async () => {
    await server.close();
    stopRoutes();
  });
  return { hub, access, identity, devices, server };
}

describe('remote CLI: dial, pair, devices', () => {
  test('returns exit code 3 and hub_not_running when no hub listens on client.sock', async () => {
    if (process.platform === 'win32') return;
    const missing = join(tempDir(), 'missing.sock');
    const kp = generateX25519KeyPair();
    const pub = Buffer.from(kp.publicKey).toString('hex');

    for (const run of [
      (io: ReturnType<typeof makeBuffers>) => dialCommand([], { ...io, socketPath: missing, stdin: new PassThrough() }),
      (io: ReturnType<typeof makeBuffers>) => pairCommand(['--pubkey', pub, '--name', 'Mac'], { ...io, socketPath: missing }),
      (io: ReturnType<typeof makeBuffers>) => devicesCommand(['list', '--json'], { ...io, socketPath: missing }),
    ]) {
      const io = makeBuffers();
      const code = await run(io);
      expect(code).toBe(EXIT_HUB_NOT_RUNNING);
      expect(JSON.parse(io.err()).error).toBe('hub_not_running');
    }
  });

  test('returns exit code 4 on win32 and exit code 2 on invalid flags', async () => {
    const io1 = makeBuffers();
    expect(await dialCommand([], { ...io1, platform: 'win32' })).toBe(EXIT_UNSUPPORTED);
    expect(JSON.parse(io1.err()).error).toBe('unsupported_platform');

    const io2 = makeBuffers();
    expect(await dialCommand(['--instance', 'BAD_NAME'], { ...io2, platform: 'linux' })).toBe(EXIT_USAGE);
    expect(JSON.parse(io2.err()).error).toBe('invalid_instance');

    const io3 = makeBuffers();
    expect(await devicesCommand(['unknown-sub'], { ...io3, platform: 'linux' })).toBe(EXIT_USAGE);
  });

  test('pair (flags & stdin), devices list, dial Noise IK session, and devices revoke disconnect live session', async () => {
    if (process.platform === 'win32') return;
    const sockPath = join(tempDir(), 'client.sock');
    const rig = await startTestHub(sockPath);

    // 1. `pair` via flags
    const kp1 = generateX25519KeyPair();
    const pub1 = Buffer.from(kp1.publicKey).toString('hex');
    const pairIo1 = makeBuffers();
    expect(await pairCommand(['--pubkey', pub1, '--name', 'MacBook Pro'], { ...pairIo1, socketPath: sockPath })).toBe(EXIT_OK);
    const paired1 = JSON.parse(pairIo1.out()) as { hubId: string; pubkey: string; device: { id: string; user: string } };
    expect(paired1.hubId).toBe(rig.identity.hubId);
    expect(paired1.pubkey).toBe(rig.identity.publicKeyHex);
    expect(paired1.device.user).toBe('owner');

    // 2. `pair` via JSON on stdin
    const kp2 = generateX25519KeyPair();
    const pub2 = Buffer.from(kp2.publicKey).toString('hex');
    const stdin2 = new PassThrough();
    stdin2.end(JSON.stringify({ pubkey: pub2, name: 'Linux Studio' }));
    const pairIo2 = makeBuffers();
    expect(await pairCommand([], { ...pairIo2, stdin: stdin2, socketPath: sockPath })).toBe(EXIT_OK);
    const paired2 = JSON.parse(pairIo2.out()) as { device: { id: string } };

    // 3. `devices list --json`
    const listIo = makeBuffers();
    expect(await devicesCommand(['list', '--json'], { ...listIo, socketPath: sockPath })).toBe(EXIT_OK);
    const listed = JSON.parse(listIo.out()) as { devices: Array<{ id: string }> };
    expect(listed.devices.map((d) => d.id)).toEqual([paired1.device.id, paired2.device.id]);

    // 4. `dial` pipes stdio to client.sock with DIAL_RELAY_MAGIC and establishes a real Noise IK session!
    const toDial = new PassThrough();
    const fromDial = new PassThrough();
    const dialErr = new PassThrough();
    const dialPromise = dialCommand([], {
      stdin: toDial,
      stdout: fromDial,
      stderr: dialErr,
      socketPath: sockPath,
    });

    const clientTransport = byteStreamTransport(fromDial, toDial, { kind: 'ssh' });
    const hello: Hello = {
      proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
      api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
      caps: ['forward.stream'],
      build: 'cli-test-1',
    };
    const session = await openClientSession(clientTransport, {
      hello,
      staticKeyPair: kp1,
      serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
    });
    expect(session.mode).toBe('normal');
    expect(rig.server.activeSessionCount).toBe(1);

    const host = `${rig.identity.hubId}.hub.localhost`;
    const res = await sendHublinkRequest(session, {
      method: 'GET',
      url: `https://${host}/api/backend/config`,
      headers: { Host: host },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { user: string }).user).toBe('owner');

    // 5. `devices revoke <id> --json` immediately tears down the live `dial` session!
    const revokeIo = makeBuffers();
    expect(await devicesCommand(['revoke', paired1.device.id, '--json'], { ...revokeIo, socketPath: sockPath })).toBe(EXIT_OK);
    const revOut = JSON.parse(revokeIo.out()) as { revoked: string; disconnected: number };
    expect(revOut.revoked).toBe(paired1.device.id);
    expect(revOut.disconnected).toBe(1);

    const dialExit = await dialPromise;
    expect(dialExit).toBe(EXIT_OK);
    expect(rig.server.activeSessionCount).toBe(0);
  });
});
