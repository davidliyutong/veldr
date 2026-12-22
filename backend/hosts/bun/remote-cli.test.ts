import { afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION, type Hello } from '#shared/proto/hublink/hello.ts';
import { openClientSession } from '#shared/proto/hublink/session.ts';
import { byteStreamTransport } from '#shared/proto/hublink/framing.ts';
import { sendHublinkRequest } from '#shared/proto/hublink/bridge.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { local, testHublink } from '#kernel/hublink/testing.ts';
import { EXIT_HUB_NOT_RUNNING, EXIT_OK, EXIT_UNSUPPORTED, EXIT_USAGE, devicesCommand, dialCommand, pairCommand } from './remote-cli.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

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
  // Simultaneous pairings are listed by id when their timestamps tie.
  const rig = testHublink({ now: () => 1700000000000, specs: [local] });
  cleanups.push(rig.mount());
  await rig.server.listen(sockPath);
  return rig;
}

describe('remote CLI: dial, pair, devices', () => {
  test.skipIf(process.platform === 'win32')('returns exit code 3 and hub_not_running when no hub listens on client.sock', async () => {
    const missing = join(tempDir('cli-hl-test-'), 'missing.sock');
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

  test.skipIf(process.platform === 'win32')(
    'pair (flags & stdin), devices list, dial Noise IK session, and devices revoke disconnect live session',
    async () => {
      const sockPath = join(tempDir('cli-hl-test-'), 'client.sock');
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
      expect(rig.devices.get(paired1.device.id)?.createdAt).toBe(rig.devices.get(paired2.device.id)?.createdAt);
      expect(listed.devices.map((d) => d.id)).toEqual([paired1.device.id, paired2.device.id].sort());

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
    },
  );
});
