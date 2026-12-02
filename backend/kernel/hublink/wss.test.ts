// The WSS direct endpoint (wss.ts): its address and certificate, and a
// paired device's hublink session through it, as a hub with --wss-listen
// serves it (on loopback, a free port, files in a temporary directory).
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discard } from '#shared/lib/log.ts';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { createMemoryTransportPair } from '#shared/proto/hublink/memory.ts';
import { HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION, type Hello } from '#shared/proto/hublink/hello.ts';
import { openClientSession } from '#shared/proto/hublink/session.ts';
import { computeSpkiSha256, formatSpkiPin, generateSelfSignedCert } from '#shared/proto/hublink-transports/cert.ts';
import { connectWssTransport } from '#shared/proto/hublink-transports/wss.ts';
import { describedFeatures, hostRoutes } from '#hosts/common/compose.ts';
import { Access } from '../access/index.ts';
import { auditLog } from '../audit.ts';
import { Keybindings } from '../config/keybindings/index.ts';
import { hubModules } from '../config/registry.ts';
import { Settings } from '../config/settings/index.ts';
import { PairedDevices, ephemeralHubIdentity } from '../devices/index.ts';
import { createHub } from '../hub.ts';
import { Guard } from '../http/guard.ts';
import { Machines } from '../machines/manager.ts';
import { Registry } from '../machines/registry.ts';
import { waitFor } from '../testing.ts';
import { DEFAULT_MAX_HANDSHAKES_PER_REMOTE, DEFAULT_MAX_SESSIONS, HublinkCloseReason, HublinkServer, sendHublinkRequest } from './index.ts';
import { RENEW_BEFORE_DAYS, SELF_SIGNED_VALID_DAYS, loadOrCreateSelfSignedCert, parseListenAddress, startWssEndpoint } from './wss.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'hl-wss-'));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

const hello = (build: string): Hello => ({
  proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
  api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
  caps: [],
  build,
});

function rig() {
  const records: Array<Record<string, unknown>> = [];
  const audit = auditLog((line) => records.push(JSON.parse(line) as Record<string, unknown>));
  const access = new Access();
  const identity = ephemeralHubIdentity();
  const devices = new PairedDevices();
  const features = describedFeatures();
  const settings = new Settings('', { modules: hubModules(features) });
  const hub = createHub({
    guard: new Guard({ allowedOrigins: [], logger: discard }),
    audit,
    access,
    logger: discard,
    machines: new Machines({
      specs: [{ id: 'm1', label: 'GPU Box', kind: 'ssh', target: 'gpu.example', enabled: true }],
      registry: Registry.memory(),
      logger: discard,
      dial: () => Promise.reject(new Error('offline')),
    }),
    settings,
    features,
  });
  const stopRoutes = hostRoutes(hub, { settings, keybindings: new Keybindings(''), identity, devices, sshLogin: false, web: null });
  const server = new HublinkServer({ hub, identity, devices, access, audit, settings, logger: discard });
  cleanups.push(async () => {
    await server.close();
    stopRoutes();
  });
  return { identity, devices, server, records };
}

describe('the WSS endpoint address', () => {
  test('is host:port or [ipv6]:port, the host written out', () => {
    expect(parseListenAddress('127.0.0.1:0')).toEqual({ host: '127.0.0.1', port: 0 });
    expect(parseListenAddress('0.0.0.0:8443')).toEqual({ host: '0.0.0.0', port: 8443 });
    expect(parseListenAddress('[::1]:8443')).toEqual({ host: '::1', port: 8443 });
    expect(parseListenAddress('hub.lan:443')).toEqual({ host: 'hub.lan', port: 443 });
    for (const bad of ['', '8443', ':8443', '127.0.0.1', '127.0.0.1:65536', '::1:8443', '[hub.lan]:1', 'a b:1', 'host:-1']) {
      expect(() => parseListenAddress(bad)).toThrow();
    }
  });
});

describe('the self-signed certificate', () => {
  test('is kept private, reused, and renewed with the same key so its pin stays', () => {
    const file = join(tempDir(), 'hub-wss.json');
    const first = loadOrCreateSelfSignedCert(file);
    expect(first.renewed).toBe(false);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    const pin = formatSpkiPin(computeSpkiSha256(first.certPem));

    const again = loadOrCreateSelfSignedCert(file);
    expect(again.certPem).toBe(first.certPem);

    // Within RENEW_BEFORE_DAYS of its end: a new certificate of the same key.
    const later = Date.now() + (SELF_SIGNED_VALID_DAYS - RENEW_BEFORE_DAYS + 1) * 86_400_000;
    const renewed = loadOrCreateSelfSignedCert(file, [], later);
    expect(renewed.renewed).toBe(true);
    expect(renewed.certPem).not.toBe(first.certPem);
    expect(formatSpkiPin(computeSpkiSha256(renewed.certPem))).toBe(pin);
    expect(JSON.parse(readFileSync(file, 'utf8')).certPem).toBe(renewed.certPem);

    // A file that is not one: a new key.
    writeFileSync(file, 'not json');
    expect(formatSpkiPin(computeSpkiSha256(loadOrCreateSelfSignedCert(file).certPem))).not.toBe(pin);
  });
});

describe('a paired device over the WSS endpoint', () => {
  test('a mobile device gets a Noise IK session whose requests the Hub routes and gates by device class', async () => {
    const r = rig();
    const ep = await startWssEndpoint(r.server, {
      listen: '127.0.0.1:0',
      selfSignedFile: join(tempDir(), 'hub-wss.json'),
      logger: discard,
    });
    cleanups.push(() => ep.close());
    expect(ep.url).toMatch(/^wss:\/\/127\.0\.0\.1:\d+\/hublink$/);
    expect(ep.selfSigned).toBe(true);

    const kp = generateX25519KeyPair();
    const dev = r.devices.register({ pubkey: kp.publicKey, name: 'Phone', user: 'owner', deviceClass: 'mobile' });
    const transport = await connectWssTransport({ url: ep.url, tls: { mode: 'pinned', pinnedSpkiSha256: ep.spkiPin } });
    const session = await openClientSession(transport, {
      hello: hello('mobile-test'),
      staticKeyPair: kp,
      serverStaticPubKey: r.identity.staticKeyPair.publicKey,
    });
    cleanups.push(() => session.close());
    expect(session.mode).toBe('normal');

    const host = `${r.identity.hubId}.hub.localhost`;
    const states = await sendHublinkRequest(session, { method: 'GET', url: `https://${host}/api/p/chat/states`, headers: { Host: host } });
    expect(states.status).toBe(200);
    const files = await sendHublinkRequest(session, {
      method: 'GET',
      url: `https://${host}/api/m/m1/list?path=/`,
      headers: { Host: host },
    });
    expect(files.status).toBe(403);
    expect(((await files.json()) as { error: string }).error).toBe('device_class_denied');

    const opened = r.records.find((x) => x.event === 'hublink.session_open');
    expect(opened).toMatchObject({ device: dev.id, device_class: 'mobile', transport: 'wss' });
    expect(String(opened?.remote)).toMatch(/^(127\.0\.0\.1|\[::ffff:127\.0\.0\.1\]):\d+$/);
  });

  test('a device the Hub does not know is refused, or with pairing codes on gets the pairing mode only, and a wrong pin no TLS session', async () => {
    const r = rig();
    const ep = await startWssEndpoint(r.server, { listen: '127.0.0.1:0', logger: discard });
    cleanups.push(() => ep.close());

    const stranger = generateX25519KeyPair();
    const open = async () =>
      openClientSession(await connectWssTransport({ url: ep.url, tls: { mode: 'pinned', pinnedSpkiSha256: ep.spkiPin } }), {
        hello: hello('stranger'),
        staticKeyPair: stranger,
        serverStaticPubKey: r.identity.staticKeyPair.publicKey,
      });
    await expect(open()).rejects.toMatchObject({ code: 'device_unknown' });

    r.server.setPolicy({ pairingCode: true });
    const session = await open();
    cleanups.push(() => session.close());
    expect(session.mode).toBe('pairing');

    const other = formatSpkiPin(computeSpkiSha256(generateSelfSignedCert().certPem));
    await expect(connectWssTransport({ url: ep.url, tls: { mode: 'pinned', pinnedSpkiSha256: other } })).rejects.toMatchObject({
      code: 'tls_pin_mismatch',
    });
  });

  test('never runs socket-owner commands: a JSON command over WSS gets no answer and the connection ends', async () => {
    const r = rig();
    const ep = await startWssEndpoint(r.server, { listen: '127.0.0.1:0', logger: discard });
    cleanups.push(() => ep.close());
    const before = r.devices.list().length;

    const t = await connectWssTransport({ url: ep.url, tls: { mode: 'pinned', pinnedSpkiSha256: ep.spkiPin } });
    const answers: Uint8Array[] = [];
    t.lanes.control.onMessage((m) => answers.push(m));
    const closed = new Promise<string>((resolve) => t.onClose(resolve));
    const pair = { op: 'pair', pubkey: Buffer.from(generateX25519KeyPair().publicKey).toString('hex'), name: 'Intruder', user: 'owner' };
    t.lanes.control.send(new Uint8Array(Buffer.from(JSON.stringify(pair), 'utf8')));
    await closed;
    expect(answers).toEqual([]);
    expect(r.devices.list().length).toBe(before);
    expect(r.records.some((x) => x.event === 'device.pair')).toBe(false);
  });

  test("network peers' idle connections never keep a device relayed by dial from connecting", async () => {
    const r = rig();
    const ep = await startWssEndpoint(r.server, {
      listen: '127.0.0.1:0',
      selfSignedFile: join(tempDir(), 'hub-wss.json'),
      logger: discard,
    });
    cleanups.push(() => ep.close());
    const kp = generateX25519KeyPair();
    r.devices.register({ pubkey: kp.publicKey, name: 'Desk', user: 'owner' });
    const relayedSession = async () => {
      const { client, server } = createMemoryTransportPair();
      const accepted = r.server.acceptTransport(server, { relayed: true });
      const session = await openClientSession(client, {
        hello: hello('desk'),
        staticKeyPair: kp,
        serverStaticPubKey: r.identity.staticKeyPair.publicKey,
        handshakeTimeoutMs: 2000,
      });
      await accepted;
      cleanups.push(() => session.close());
      return session;
    };

    // Eight WSS connections from one address that never start Noise IK:
    // that address holds at most two handshakes, the rest are closed.
    const idle = await Promise.all(
      Array.from({ length: 8 }, () => connectWssTransport({ url: ep.url, tls: { mode: 'pinned', pinnedSpkiSha256: ep.spkiPin } })),
    );
    let closed = 0;
    for (const t of idle) {
      t.onClose(() => closed++);
      cleanups.push(() => t.close());
    }
    await waitFor('the extra connections closed', () => closed === 8 - DEFAULT_MAX_HANDSHAKES_PER_REMOTE);
    expect((await relayedSession()).mode).toBe('normal');

    // Network peers of many addresses fill the network's handshake budget:
    // connections over client.sock have their own.
    const peers = Array.from({ length: DEFAULT_MAX_SESSIONS }, () => createMemoryTransportPair());
    peers.forEach(({ client, server }, i) => {
      cleanups.push(() => client.close());
      void r.server.acceptTransport(server, { remote: `198.51.100.${i + 1}:4000` });
    });
    const { client: late, server: lateServer } = createMemoryTransportPair();
    const refused = new Promise<string>((resolve) => lateServer.onClose(resolve));
    void r.server.acceptTransport(lateServer, { remote: '203.0.113.9:4000' });
    expect(await refused).toBe(HublinkCloseReason.MaxSessions);
    late.close();
    expect((await relayedSession()).mode).toBe('normal');
  });

  test('serves a certificate the operator gives, which clients verify the usual way', async () => {
    const r = rig();
    const dir = tempDir();
    const cert = generateSelfSignedCert({ dnsNames: ['localhost'] });
    writeFileSync(join(dir, 'cert.pem'), cert.certPem);
    writeFileSync(join(dir, 'key.pem'), cert.keyPem);
    const ep = await startWssEndpoint(r.server, {
      listen: '127.0.0.1:0',
      certFile: join(dir, 'cert.pem'),
      keyFile: join(dir, 'key.pem'),
      logger: discard,
    });
    cleanups.push(() => ep.close());
    expect(ep.selfSigned).toBe(false);
    expect(ep.spkiPin).toBe(cert.spkiPin);
    const t = await connectWssTransport({ url: ep.url, tls: { mode: 'system', ca: cert.certPem } });
    t.close();
    await expect(startWssEndpoint(r.server, { listen: '127.0.0.1:0', certFile: join(dir, 'cert.pem'), logger: discard })).rejects.toThrow(
      'needs its key',
    );
  });

  test("says when the operator's certificate files changed", async () => {
    const r = rig();
    const dir = tempDir();
    const first = generateSelfSignedCert({ dnsNames: ['localhost'] });
    writeFileSync(join(dir, 'cert.pem'), first.certPem);
    writeFileSync(join(dir, 'key.pem'), first.keyPem);
    const ep = await startWssEndpoint(r.server, {
      listen: '127.0.0.1:0',
      certFile: join(dir, 'cert.pem'),
      keyFile: join(dir, 'key.pem'),
      logger: discard,
    });
    cleanups.push(() => ep.close());
    expect(ep.certChanged()).toBe(false);
    const renewed = generateSelfSignedCert({ dnsNames: ['localhost'] });
    writeFileSync(join(dir, 'cert.pem'), renewed.certPem);
    writeFileSync(join(dir, 'key.pem'), renewed.keyPem);
    expect(ep.certChanged()).toBe(true);
    // A key that does not go with the certificate: the one served stays.
    writeFileSync(join(dir, 'key.pem'), first.keyPem);
    expect(() => ep.certChanged()).toThrow();
    expect(ep.spkiPin).toBe(first.spkiPin);
  });
});
