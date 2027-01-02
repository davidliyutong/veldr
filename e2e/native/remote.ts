// Real installed Hub, local machine, WSS and loopback Cloud. The client
// exercises both the native session and the Mobile PWA's TS implementation.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { startLocalCloudServer } from '../../cloud/local/server.ts';
import { MobileCloudClient } from '../../mobile/src/auth/cloudClient.ts';
import { authenticatedDevice } from '../../backend/shared/cloud/routes.ts';
import { claimQrPairing, parseQrPairingPayload } from '../../mobile/src/auth/pairing.ts';
import { MemoryIndexedDbDriver, MobileNamespaceStore } from '../../mobile/src/storage/idb.ts';
import { openMobileHublinkSession } from '../../mobile/src/transport/hublink.ts';
import { connectLoopbackMobileRtc, CookieJar } from './cloud-loopback.ts';
import { callSocketOwner, workspaceReport } from '../../backend/kernel/hublink/socket-client.ts';
import { type CloudOwnerCommand } from '../../backend/kernel/hublink/socket-owner.ts';
import { nativeDevFile } from '../../backend/shared/lib/nativefile.ts';
import { generateX25519KeyPair } from '../../backend/shared/proto/hublink/crypto.ts';
import { checkForward } from './forward.ts';
import { FORWARD_CAPABILITY, HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION } from '../../backend/shared/proto/hublink/hello.ts';
import { openClientSession } from '../../backend/shared/proto/hublink/session.ts';
import { connectWssTransport } from '../../backend/shared/proto/hublink-transports/wss.ts';
import { openHublinkChannel, sendHublinkRequest, type StreamOpener } from '../../backend/shared/proto/hublink/bridge.ts';
import { smokeEnvironment, type DesktopProbe } from '../../backend/scripts/desktop-smoke.ts';
import { children } from './workspace.ts';
import { check as files } from './bridge.ts';
import { impaired, interrupt } from './reconnect.ts';
import { check as terminal } from './terminal.ts';

const signal = AbortSignal.timeout(120000);
async function until(predicate: () => Promise<boolean>, label: string) {
  const deadline = Date.now() + 20000;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw Error('timed out: ' + label);
    await delay(100, undefined, { signal });
  }
}
type Visitor = (link: 'wss' | 'rtc') => DesktopProbe;
interface DesktopFixture {
  home: string;
  ready: { hubId: string; pubkey: string; socket: string; wss: { url: string; spkiPin: string } };
  url: string;
  accountId: string;
  cookie: string;
  json: (path: string, body?: object) => Promise<unknown>;
}

export async function runRemote(executable: string, home: string, visit?: Visitor, desktop?: (input: DesktopFixture) => Promise<void>) {
  await smokeEnvironment(executable, home);
  const env = { HOME: home, PATH: '/usr/bin:/bin', LANG: 'C', SHELL: '/bin/sh' };
  const service = spawn(
    executable,
    [
      'serve',
      '--instance',
      'dev',
      ...(process.argv.includes('--wss-only') ? ['--offline'] : []),
      '--agent-dir',
      home,
      '--parent-stdio',
      '--wss-listen',
      '127.0.0.1:0',
    ],
    { cwd: home, env, stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const exit = once(service, 'exit');
  const stop = () => service.kill();
  signal.addEventListener('abort', stop);
  try {
    const lines = createInterface({ input: service.stdout });
    const [line] = await Promise.race([
      once(lines, 'line'),
      exit.then(() => {
        throw Error('no Hub');
      }),
    ]);
    const ready = JSON.parse(line) as { hubId: string; pubkey: string; socket: string; wss: { url: string; spkiPin: string } };
    const keys = generateX25519KeyPair();
    const pair = await callSocketOwner(ready.socket, {
      op: 'pair',
      pubkey: Buffer.from(keys.publicKey).toString('hex'),
      name: 'Probe',
      deviceClass: 'desktop',
    });
    assert.ok(pair.ok);
    const openWss = async (identity = keys) =>
      openClientSession(await connectWssTransport({ url: ready.wss.url, tls: { mode: 'pinned', pinnedSpkiSha256: ready.wss.spkiPin } }), {
        staticKeyPair: identity,
        serverStaticPubKey: Buffer.from(ready.pubkey, 'hex'),
        hello: {
          proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
          api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
          caps: [FORWARD_CAPABILITY],
          build: 'test',
        },
      });
    let wss = await openWss();
    assert.equal(wss.mode, 'normal');
    const host = ready.hubId + '.hub.localhost';
    const origin = 'https://' + host;
    const headers: [string, string][] = [
      ['host', host],
      ['origin', origin],
    ];
    const request: Parameters<DesktopProbe>[1] = (method, path, body, extra = [], cancel) =>
      sendHublinkRequest(wss, {
        method,
        url: origin + path,
        body,
        headers: [...headers, ...extra],
        signal: cancel ? AbortSignal.any([cancel, signal]) : signal,
      });
    const channel =
      (stream: StreamOpener): Parameters<DesktopProbe>[3] =>
      (path, events) =>
        openHublinkChannel(
          stream,
          { url: origin + path, headers: [...headers, ['upgrade', 'websocket'], ['connection', 'Upgrade']] },
          events,
        );
    const report = (details = false) => workspaceReport(ready.socket, details);
    const core = {
      pid: service.pid!,
      report,
      nextReady: (previous: number) =>
        until(async () => {
          const current = await report();
          return current.state === 'ready' && current.workspace !== previous;
        }, 'replacement workspace'),
    };
    const json = async (path: string, body?: object) => {
      const r = await request(body ? 'POST' : 'GET', path, body ? Buffer.from(JSON.stringify(body)) : undefined, [
        ['Content-Type', 'application/json'],
      ]);
      if (!r.ok) throw Error(path + ' returned ' + r.status);
      return r.json();
    };
    async function selfRevoke(client: typeof request, mux: Pick<typeof wss.mux, 'closed' | 'peerGoaway'>, id: string) {
      const response = await client('DELETE', '/api/devices/' + encodeURIComponent(id)).catch(() => undefined);
      assert.ok(
        response?.status === 200 || mux.peerGoaway === 'device_revoked',
        'no authenticated revocation receipt, status ' + response?.status + ', reason ' + mux.peerGoaway,
      );
      await until(async () => mux.closed, 'self revocation');
      assert.equal(mux.peerGoaway, 'device_revoked');
    }
    try {
      if (impaired) {
        const resume = await interrupt('wss', wss, ready.hubId, home, 'local', signal);
        wss.close('connection_lost');
        wss = await openWss();
        await resume(wss);
      }
      if (visit) await visit('wss')(home, request, signal, channel(wss), core);
      else {
        await files(home, request, signal, channel(wss), core);
        console.log(JSON.stringify({ wss: true, active: (await report()).sessions.length }));
      }
      assert.ok(wss.caps.includes(FORWARD_CAPABILITY));
      const forward = await checkForward(wss, ready.hubId, pair.device.id);
      let forwardNodes;
      if (!visit || process.argv.includes('--candidate')) {
        const { traffic, nodes } = await report(true);
        assert.equal(traffic.forward, forward.sent + forward.received);
        assert.ok(nodes?.some((n) => n.traffic?.forward === traffic.forward));
        forwardNodes = nodes;
        if (!visit) console.log(JSON.stringify({ forward, nodes }));
      }
      if (!process.argv.includes('--wss-only')) {
        const cloud = await startLocalCloudServer({
          hostname: '127.0.0.1',
          port: 0,
          dbPath: ':memory:',
          webDistDir: null,
          config: { deviceCodePollIntervalMs: 100, turnUrls: [], turnSharedSecret: '' },
        });
        try {
          const jar = new CookieJar();
          const admin = jar.createFetch();
          const setup = await admin(cloud.url + '/api/setup', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              secret: cloud.bootstrapSecret,
              username: 'admin',
              password: randomBytes(24).toString('hex') + 'Ab1!',
              email: 'admin@example.com',
            }),
          });
          assert.equal(setup.status, 201);
          const accountId = ((await setup.json()) as { user: { id: string } }).user.id;
          async function owner(command: CloudOwnerCommand) {
            const result = await callSocketOwner(ready.socket, { op: 'cloud', command });
            if (!result.ok) throw Error(result.error);
            return result.cloud;
          }
          const login = await owner({ action: 'login', url: cloud.url });
          assert.ok(login.pendingLogin);
          assert.equal(
            (
              await admin(cloud.url + '/api/device-code/' + encodeURIComponent(login.pendingLogin.userCode) + '/approve', {
                method: 'POST',
              })
            ).status,
            204,
          );
          await until(async () => (await owner({ action: 'status' })).signedIn, 'login');
          await owner({ action: 'publish' });
          await until(async () => (await owner({ action: 'status' })).connected, 'publish');
          await desktop?.({ home, ready, url: cloud.url, accountId, cookie: jar.header(), json });
          const mobile = new MobileCloudClient({ baseUrl: cloud.url, fetchImpl: admin });
          const created = (await json('/api/remote/cloud/pair', { deviceClass: 'mobile' })) as { sessionId: string; qrText: string };
          const qr = parseQrPairingPayload(created.qrText);
          const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
          const claimed = await claimQrPairing({ cloud: mobile, store, qr, accountId, deviceName: 'Probe' });
          const path = '/api/remote/cloud/pair/' + encodeURIComponent(created.sessionId);
          assert.equal(((await json(path)) as { status: string }).status, 'claimed');
          const confirmed = (await json(path + '/confirm', {
            deviceClass: 'mobile',
            expectedDevicePubkey: claimed.deviceKeys.noisePublicKeyB64Url,
          })) as { session: { confirmedDeviceId: string } };
          let resume: Awaited<ReturnType<typeof interrupt>> | undefined;
          for (const drop of impaired ? [true, false] : [false]) {
            const rtc = await connectLoopbackMobileRtc({
              hubId: ready.hubId,
              deviceId: confirmed.session.confirmedDeviceId,
              cloud: mobile,
              addonPath: resolve('dist/native', nativeDevFile('native')),
            });
            try {
              const session = await openMobileHublinkSession(rtc.transport, {
                staticKeyPair: { privateKey: claimed.deviceKeys.noisePrivateKey, publicKey: claimed.deviceKeys.noisePublicKeyRaw },
                pinnedHubPubkey: qr.hubPubkey,
                handshakeTimeoutMs: 15000,
              });
              try {
                assert.equal(session.transportKind, 'rtc');
                assert.equal(session.noise.mode, 'normal');
                await rtc.iceRestart();
                const stream = session.mux;
                const viaRtc: typeof request = (method, path, body, extra = []) =>
                  sendHublinkRequest(stream, { method, url: origin + path, body, headers: [...headers, ...extra], signal });
                if (drop) {
                  resume = await interrupt('rtc', stream, ready.hubId, home, 'local', signal);
                  continue;
                }
                await resume?.(stream);
                await (visit ? visit('rtc') : terminal)(home, viaRtc, signal, channel(stream), core);
                const response = await viaRtc('GET', '/api/machines');
                assert.ok(response.ok);
                await response.json();
                if (!visit) {
                  const listed = await viaRtc('GET', '/api/devices');
                  const device = authenticatedDevice(await listed.json(), ready.hubId, claimed.deviceKeys.noisePublicKeyRaw);
                  assert.ok(device);
                  await selfRevoke(viaRtc, stream, device);
                }
                if (!visit) console.log(JSON.stringify({ webrtc: true, iceRestart: true, active: (await report()).sessions.length }));
              } finally {
                session.close('done');
              }
            } finally {
              await rtc.close();
            }
          }
          await owner({ action: 'logout' });
        } finally {
          await cloud.close();
        }
      }
      if (!visit && process.argv.includes('--admission')) {
        const other = generateX25519KeyPair();
        const temporary = await callSocketOwner(ready.socket, {
          op: 'pair',
          pubkey: Buffer.from(other.publicKey).toString('hex'),
          name: 'Revoked',
          deviceClass: 'desktop',
        });
        assert.ok(temporary.ok);
        const revoke = await callSocketOwner(ready.socket, { op: 'devices', action: 'revoke', id: temporary.device.id });
        assert.ok(revoke.ok);
        let last = 0;
        for (let i = 0; i < 4; i++) {
          const state = await report();
          if (state.state === 'paused') break;
          assert.equal(state.state, 'ready');
          const pid = state.workspace;
          assert.ok(pid && children(core.pid).some((c) => c.pid === pid && /(^|\/)runtime$/.test(c.exe)));
          last = pid;
          process.kill(pid, 'SIGKILL');
          await until(async () => {
            const current = await report();
            return current.state === 'paused' || (current.state === 'ready' && current.workspace !== pid);
          }, 'retire workspace');
        }
        assert.equal((await report()).state, 'paused');
        const before = wss;
        try {
          wss = await openWss();
          assert.equal(wss.mode, 'normal');
          await wss.ping(new Uint8Array(), 3000);
          await assert.rejects(openWss(other), { code: 'device_revoked' });
          await assert.rejects(openWss(generateX25519KeyPair()), { code: 'device_unknown' });
          const blocked = await request('GET', '/api/devices').catch(() => undefined);
          assert.ok(!blocked?.ok);
          assert.equal((await report()).state, 'paused');
          assert.equal(wss.mux.closed, false);
          service.kill('SIGUSR1');
          await core.nextReady(last);
          const listed = await json('/api/devices');
          assert.equal(authenticatedDevice(listed, ready.hubId, keys.publicKey), pair.device.id);
          console.log(JSON.stringify({ freshDuringPause: true, revocationHeld: true, reattached: true }));
          await selfRevoke(request, wss.mux, pair.device.id);
          await until(async () => before.mux.closed, 'revocation of all connections');
          assert.equal(before.mux.peerGoaway, 'device_revoked');
        } finally {
          before.close('done');
        }
      } else if (!visit) await selfRevoke(request, wss.mux, pair.device.id);
      else {
        const revoke = await callSocketOwner(ready.socket, { op: 'devices', action: 'revoke', id: pair.device.id });
        assert.ok(revoke.ok);
        await until(async () => wss.mux.closed, 'revocation');
      }
      return { ...forward, nodes: forwardNodes };
    } finally {
      wss.close('done');
    }
  } finally {
    service.stdin.end();
    await exit;
    signal.removeEventListener('abort', stop);
    assert.equal(
      spawnSync(executable, ['node', 'stop', '--terminal-core', '--instance', 'dev'], { cwd: home, env, timeout: 20000 }).status,
      0,
    );
  }
}
if (import.meta.main) {
  if (!process.argv[2]) throw Error('missing core');
  const home = mkdtempSync('/tmp/hie-rem-');
  try {
    await runRemote(resolve(process.argv[2]), home);
  } finally {
    rmSync(home, { force: true, recursive: true });
  }
}
