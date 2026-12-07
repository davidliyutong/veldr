// The hub's remote publishing (publisher.ts): the status the settings page
// shows, the authorized_keys options of a restricted key, the URLs pairing
// offers name, flags that fix the settings, and the endpoints following
// the remote.* settings (client.sock in a temporary directory, the WSS
// endpoint on 127.0.0.1, a free port).
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import type { NetworkInterfaceInfo } from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discard } from '#shared/lib/log.ts';
import { keyFingerprint } from '#shared/proto/hublink/pairing.ts';
import { generateSelfSignedCert } from '#shared/proto/hublink-transports/cert.ts';
import { connectWssTransport } from '#shared/proto/hublink-transports/wss.ts';
import { describedFeatures, hostRoutes } from '#hosts/common/compose.ts';
import { Access, DEFAULT_GRANTS } from '../access/index.ts';
import { auditLog } from '../audit.ts';
import { Keybindings } from '../config/keybindings/index.ts';
import { hubModules } from '../config/registry.ts';
import { RemoteKey } from '../config/remote.ts';
import { Settings } from '../config/settings/index.ts';
import { PairedDevices, ephemeralHubIdentity } from '../devices/index.ts';
import { createHub } from '../hub.ts';
import { Guard } from '../http/guard.ts';
import { Machines } from '../machines/manager.ts';
import { Registry } from '../machines/registry.ts';
import { authorizedKeysPrefix, HubPublisher, offerUrlsFor, type PublisherHost, type PublisherSystem } from './publisher.ts';
import { RemoteErrorCode } from './remote-types.ts';
import { HublinkServer } from './server.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'hl-pub-'));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

const features = describedFeatures();

function rig(o: { flags?: Record<string, string>; host?: Partial<PublisherHost>; system?: Partial<PublisherSystem> } = {}) {
  const records: Array<Record<string, unknown>> = [];
  const audit = auditLog((line) => records.push(JSON.parse(line) as Record<string, unknown>));
  const access = new Access(DEFAULT_GRANTS);
  const identity = ephemeralHubIdentity();
  const devices = new PairedDevices();
  const settings = new Settings('', { modules: hubModules(features), flags: o.flags ?? {} });
  const hub = createHub({
    guard: new Guard({ allowedOrigins: [], logger: discard }),
    audit,
    access,
    logger: discard,
    machines: new Machines({ specs: [], registry: Registry.memory(), logger: discard, dial: () => Promise.reject(new Error('offline')) }),
    settings,
    features,
  });
  const hublink = new HublinkServer({ hub, identity, devices, access, audit, settings, logger: discard });
  const dir = tempDir();
  const publisher = new HubPublisher({
    hublink,
    settings,
    access,
    audit,
    logger: discard,
    identity,
    host: { nodeInstance: 'dev', selfSignedFile: join(dir, 'hub-wss.json'), headless: false, strictFlags: false, ...o.host },
    system: {
      platform: 'linux',
      execPath: '/opt/veldr/veldr',
      env: {},
      interfaces: () => ({}),
      hostname: () => 'hub.example',
      username: () => 'ann',
      socketPath: join(dir, 'client.sock'),
      ...o.system,
    },
  });
  const stopRoutes = hostRoutes(hub, {
    settings,
    keybindings: new Keybindings(''),
    identity,
    devices,
    remote: publisher,
    online: () => hublink.onlineDeviceIds(),
    sshLogin: false,
  });
  cleanups.push(async () => {
    await publisher.close();
    await hublink.close();
    stopRoutes();
  });
  return { access, identity, settings, hublink, publisher, records, dir };
}

/** How OpenSSH reads a quoted option of authorized_keys (auth-options.c
 * opt_dequote): `\"` is a quote, every other character is kept. */
function opensshDequote(quoted: string): string {
  if (!quoted.startsWith('"')) throw new Error('missing start quote');
  let out = '';
  let i = 1;
  for (; i < quoted.length && quoted[i] !== '"'; i++) {
    if (quoted[i] === '\\' && quoted[i + 1] === '"') i++;
    out += quoted[i];
  }
  if (quoted[i] !== '"') throw new Error('missing end quote');
  return out;
}

describe('a restricted key', () => {
  test('authorized_keys runs exactly the dial command, and nothing else is allowed', () => {
    for (const command of [
      `exec /bin/sh -c 'unset "$v"; exec '"'"'/opt/veldr/veldr'"'"' dial'`,
      'a\\"b\\\\c "d"',
      "sed -n 's/^\\(X\\)=.*/\\1/p'",
    ]) {
      const prefix = authorizedKeysPrefix(command);
      expect(prefix).toEndWith('",restrict');
      expect(opensshDequote(prefix.slice('command='.length, -',restrict'.length))).toBe(command);
    }
  });

  test('the status gives the dial command of this binary and instance, and the line to add', () => {
    const { publisher } = rig();
    const ssh = publisher.status().ssh;
    expect(ssh).toMatchObject({ binary: '/opt/veldr/veldr', binaryStable: true, instance: 'dev' });
    expect(ssh.dialCommand).toStartWith('exec /bin/sh -c ');
    expect(ssh.dialCommand).toContain("dial --instance '\"'\"'dev'\"'\"'");
    expect(opensshDequote(ssh.authorizedKeysPrefix.slice('command='.length, -',restrict'.length))).toBe(ssh.dialCommand);
    expect(ssh.pairExample).toBe('/opt/veldr/veldr pair --instance dev --pubkey <public key> --name <device name> --device-class desktop');
  });

  test('a binary run from where updates move it, or not the hub binary, is not stable', () => {
    for (const [execPath, env, binary, stable] of [
      ['/private/var/folders/x/AppTranslocation/1/d/Veldr.app/Contents/Resources/veldr', {}, '', false],
      ['/tmp/.mount_VeldrAbc/resources/veldr', {}, '', false],
      ['/home/ann/Veldr/veldr', { APPIMAGE: '/home/ann/Veldr.AppImage' }, '', false],
      ['/usr/local/bin/bun', {}, 'veldr', false],
      ['/Applications/Veldr.app/Contents/Resources/hub/veldr', {}, '', true],
    ] as const) {
      const { publisher } = rig({ system: { execPath, env } });
      expect([execPath, publisher.status().ssh.binary, publisher.status().ssh.binaryStable]).toEqual([
        execPath,
        binary || execPath,
        stable,
      ]);
    }
  });
});

describe('the status', () => {
  test('names the hub, its endpoints and its pairing, nothing published by default on the built-in hub', async () => {
    const r = rig();
    await r.publisher.start();
    const st = r.publisher.status();
    expect(st).toEqual({
      hubId: r.identity.hubId,
      pubkey: r.identity.publicKeyHex,
      fingerprint: keyFingerprint(r.identity.staticKeyPair.publicKey),
      name: 'hub.example',
      defaultName: 'hub.example',
      host: 'hub.example',
      user: 'ann',
      platform: 'linux',
      headless: false,
      ssh: expect.objectContaining({
        setting: 'auto',
        supported: true,
        enabled: false,
        listening: false,
        socket: join(r.dir, 'client.sock'),
      }),
      wss: { listen: '', locked: false, listening: false, activeSessions: 0, urls: [] },
      pairing: { code: true, requests: true, codeTtlMs: 300_000, maxCodes: 4, liveCodes: 0, pendingRequests: 0 },
      cloud: {
        url: '',
        locked: false,
        publish: false,
        signedIn: false,
        published: false,
        connected: false,
        activeSessions: 0,
        rtcAvailable: expect.any(Boolean),
      },
    });
    expect(st.ssh.error).toBeUndefined();
    expect(r.hublink.policy).toEqual({ relay: false, pairingRequests: true, pairingCode: true });
    expect(r.publisher.offerEndpoints()).toEqual({});
  });

  test('on Windows SSH is not supported: no client.sock, ssh_unsupported_platform', async () => {
    const r = rig({ system: { platform: 'win32', socketPath: '' }, host: { headless: true } });
    await r.publisher.start();
    expect(r.publisher.status().ssh).toMatchObject({
      supported: false,
      enabled: false,
      listening: false,
      socket: '',
      error: RemoteErrorCode.SshUnsupportedPlatform,
    });
    expect(r.hublink.socketPath).toBeUndefined();
  });

  test('a flag fixes its setting: locked, and the settings cannot change it', async () => {
    const r = rig({ flags: { 'wss-listen': '', 'cloud-url': 'https://cloud.example.com' } });
    await r.publisher.start();
    expect(r.publisher.status().wss).toMatchObject({ listen: '', locked: true, listening: false });
    expect(r.publisher.status().cloud).toMatchObject({ url: 'https://cloud.example.com', locked: true, publish: false, signedIn: false });
    expect(() => r.settings.set(RemoteKey.WssListen, '', '127.0.0.1:0')).toThrow(expect.objectContaining({ code: 'locked' }));
    expect(() => r.settings.set(RemoteKey.CloudUrl, '', 'https://other.example.com')).toThrow(expect.objectContaining({ code: 'locked' }));
  });
});

describe('the URLs pairing offers name', () => {
  const ifaces = (): NodeJS.Dict<NetworkInterfaceInfo[]> => ({
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true, netmask: '', mac: '', cidr: null }],
    en0: [
      { address: '192.168.1.20', family: 'IPv4', internal: false, netmask: '', mac: '', cidr: null },
      { address: 'fe80::1', family: 'IPv6', internal: false, netmask: '', mac: '', cidr: null, scopeid: 4 },
      { address: '2001:db8::20', family: 'IPv6', internal: false, netmask: '', mac: '', cidr: null, scopeid: 0 },
    ],
  });

  test('remote.wss.advertise first; else the bound address; else certificate names, then interfaces', () => {
    const base = { port: 8443, dnsNames: [] as string[], advertise: [] as string[], interfaces: ifaces() };
    expect(
      offerUrlsFor({ ...base, host: '0.0.0.0', advertise: ['hub.tail1234.ts.net', 'wss://edge.example/x', '[2001:db8::1]:9000'] }),
    ).toEqual(['wss://hub.tail1234.ts.net:8443/hublink', 'wss://edge.example/x', 'wss://[2001:db8::1]:9000/hublink']);
    expect(offerUrlsFor({ ...base, host: '127.0.0.1' })).toEqual(['wss://127.0.0.1:8443/hublink']);
    expect(offerUrlsFor({ ...base, host: '0.0.0.0', dnsNames: ['hub.example', '*.example'] })).toEqual([
      'wss://hub.example:8443/hublink',
      'wss://192.168.1.20:8443/hublink',
    ]);
    expect(offerUrlsFor({ ...base, host: '::' })).toEqual(['wss://192.168.1.20:8443/hublink', 'wss://[2001:db8::20]:8443/hublink']);
    const many = Array.from({ length: 6 }, (_, i) => `h${i}.example`);
    expect(offerUrlsFor({ ...base, host: '0.0.0.0', dnsNames: many })).toHaveLength(4);
  });

  test('the settings refuse what an offer cannot carry', () => {
    const { settings } = rig();
    for (const bad of [['ftp://x'], ['wss://u:p@x'], ['a b'], ['x', 'y', 'z', 'w', 'v'], [`wss://${'a'.repeat(260)}.example`]]) {
      expect(() => settings.set(RemoteKey.WssAdvertise, '', bad)).toThrow(expect.objectContaining({ code: 'invalid' }));
    }
    for (const bad of [':8443', '8443', 'host']) {
      expect(() => settings.set(RemoteKey.WssListen, '', bad)).toThrow(expect.objectContaining({ code: 'invalid' }));
    }
    expect(() => settings.set(RemoteKey.WssCert, '', 'relative/cert.pem')).toThrow(expect.objectContaining({ code: 'invalid' }));
    for (const badCloud of ['http://cloud.example.com', 'https://u:p@cloud.example.com', 'https://cloud.example.com?q=1', 'ftp://x']) {
      expect(() => settings.set(RemoteKey.CloudUrl, '', badCloud)).toThrow(expect.objectContaining({ code: 'invalid' }));
    }
    settings.set(RemoteKey.CloudUrl, '', 'http://127.0.0.1:8787');
    expect(settings.get(RemoteKey.CloudUrl)).toBe('http://127.0.0.1:8787');
  });
});

describe('the endpoints follow the settings', () => {
  test.skipIf(process.platform === 'win32')('SSH of the built-in hub: client.sock while on, removed when off', async () => {
    const r = rig();
    await r.publisher.start();
    const sock = join(r.dir, 'client.sock');
    expect(existsSync(sock)).toBe(false);

    r.settings.set(RemoteKey.Ssh, '', 'on');
    await r.publisher.reconcile();
    expect(r.hublink.socketPath).toBe(sock);
    expect(r.hublink.policy.relay).toBe(true);
    expect(r.publisher.offerEndpoints()).toEqual({ ssh: { user: 'ann', host: 'hub.example', instance: 'dev', bin: '/opt/veldr/veldr' } });

    r.settings.set(RemoteKey.Ssh, '', 'off');
    await r.publisher.reconcile();
    expect(r.hublink.socketPath).toBeUndefined();
    expect(existsSync(sock)).toBe(false);
    expect(r.publisher.offerEndpoints()).toEqual({});
    expect(r.records.filter((x) => x.event === 'remote.publish').map((x) => x.state)).toEqual(['listening', 'stopped']);
  });

  test.skipIf(process.platform === 'win32')('SSH of a headless hub: client.sock always; off refuses relays', async () => {
    const r = rig({ host: { headless: true } });
    await r.publisher.start();
    expect(r.publisher.status().ssh).toMatchObject({ setting: 'auto', enabled: true, listening: true });
    r.settings.set(RemoteKey.Ssh, '', 'off');
    await r.publisher.reconcile();
    expect(r.publisher.status().ssh).toMatchObject({ enabled: false, listening: true });
    expect(r.hublink.policy.relay).toBe(false);
  });

  test('pairing settings set the hublink policy; codes turned off withdraw the live ones; each change is a remote event', async () => {
    const r = rig();
    await r.publisher.start();
    const kinds: string[] = [];
    r.access.onChange((ev) => kinds.push(ev.kind));
    const { view } = r.access.issuePairCode({ user: 'owner', deviceClass: 'desktop', issuer: 'x' });
    r.settings.set(RemoteKey.PairingCode, '', false);
    r.settings.set(RemoteKey.PairingRequests, '', false);
    await r.publisher.reconcile();
    expect(r.hublink.policy).toMatchObject({ pairingCode: false, pairingRequests: false });
    expect(r.access.pairCodes.get(view.id)?.state).toBe('cancelled');
    expect(kinds).toContain('remote');
    expect(r.publisher.status().pairing).toMatchObject({ code: false, requests: false, liveCodes: 0 });
  });

  test('WSS starts, restarts with an operator certificate, and stops as remote.wss.* change', async () => {
    const r = rig();
    await r.publisher.start();
    r.settings.set(RemoteKey.WssListen, '', '127.0.0.1:0');
    await r.publisher.reconcile();
    const on = r.publisher.status().wss;
    expect(on).toMatchObject({
      listen: '127.0.0.1:0',
      listening: true,
      selfSigned: true,
      cert: { subject: expect.stringContaining('hublink-wss') },
    });
    expect(on.bound).toMatch(/^wss:\/\/127\.0\.0\.1:\d+\/hublink$/);
    expect(on.urls).toEqual([on.bound!]);
    expect(on.spkiPin).toMatch(/^sha256\//);
    expect(r.publisher.status().ssh.activeSessions).toBe(0);
    expect(on.activeSessions).toBe(0);
    // The pin the offer carries is the endpoint's.
    expect(r.publisher.offerEndpoints().wss).toEqual([{ url: on.bound!, pin: on.spkiPin! }]);
    expect(r.publisher.endpoint()).toEqual({ url: on.bound!, spkiPin: on.spkiPin!, selfSigned: true });
    (await connectWssTransport({ url: on.bound!, tls: { mode: 'pinned', pinnedSpkiSha256: on.spkiPin! } })).close();

    // An operator certificate: no pin in the status or the offer.
    const cert = generateSelfSignedCert({ dnsNames: ['hub.example'] });
    writeFileSync(join(r.dir, 'cert.pem'), cert.certPem);
    writeFileSync(join(r.dir, 'key.pem'), cert.keyPem);
    r.settings.set(RemoteKey.WssCert, '', join(r.dir, 'cert.pem'));
    await r.publisher.reconcile();
    expect(r.publisher.status().wss.error).toBe(RemoteErrorCode.WssCertKeyPair);
    expect(r.publisher.status().wss.listening).toBe(false);
    r.settings.set(RemoteKey.WssKey, '', join(r.dir, 'key.pem'));
    await r.publisher.reconcile();
    const operator = r.publisher.status().wss;
    expect(operator).toMatchObject({ listening: true, selfSigned: false, cert: { dnsNames: ['hub.example'] } });
    expect(operator.spkiPin).toBeUndefined();
    expect(operator.error).toBeUndefined();
    expect(r.publisher.offerEndpoints().wss).toEqual([{ url: operator.bound! }]);

    r.settings.reset(RemoteKey.WssListen, '');
    await r.publisher.reconcile();
    expect(r.publisher.status().wss).toMatchObject({ listen: '', listening: false, urls: [] });
    await expect(connectWssTransport({ url: operator.bound!, tls: { mode: 'system', ca: cert.certPem } })).rejects.toThrow();
  });

  test('a changed certificate starts the endpoint again on its port, audited as cert_reloaded', async () => {
    const r = rig({ system: { certCheckMs: 10 } });
    r.settings.set(RemoteKey.WssListen, '', '127.0.0.1:0');
    await r.publisher.start();
    const url = r.publisher.status().wss.bound!;
    const reloaded = () => r.records.filter((x) => x.event === 'remote.publish' && x.state === 'cert_reloaded');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reloaded()).toEqual([]);
    // The certificate files changed (wss.ts certChanged): Bun's TLS server
    // cannot swap it, so the endpoint starts again.
    const internals = r.publisher as unknown as { wss: { certChanged(): boolean } };
    const first = internals.wss;
    let changed = 1;
    first.certChanged = () => changed-- > 0;
    for (let i = 0; i < 200 && reloaded().length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(internals.wss).not.toBe(first);
    expect(r.publisher.status().wss).toMatchObject({ listening: true, bound: url });
    expect(reloaded()).toEqual([
      expect.objectContaining({
        endpoint: 'wss',
        state: 'cert_reloaded',
        address: url,
        self_signed: true,
        pin: r.publisher.status().wss.spkiPin,
      }),
    ]);
    const transport = await connectWssTransport({ url, tls: { mode: 'pinned', pinnedSpkiSha256: r.publisher.status().wss.spkiPin! } });
    transport.close('done');
  });

  test('an address in use: serve (strict) does not start when a flag asked for it, the built-in hub reports it', async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => blocker.close(() => resolve())));
    const listen = `127.0.0.1:${(blocker.address() as AddressInfo).port}`;

    const strict = rig({
      flags: { 'wss-listen': listen },
      host: { headless: true, strictFlags: true },
      system: { platform: 'win32', socketPath: '' },
    });
    await expect(strict.publisher.start()).rejects.toThrow('--wss-listen');

    const lenient = rig({ flags: { 'wss-listen': listen } });
    await lenient.publisher.start();
    expect(lenient.publisher.status().wss).toMatchObject({
      listen,
      locked: true,
      listening: false,
      error: RemoteErrorCode.WssAddressInUse,
    });
  });

  test('cert monitor is armed only while WSS is active, and operator cert file edits reload event-driven', async () => {
    const r = rig();
    await r.publisher.start();
    // Default hub with WSS disabled: no cert renewal timer or file watcher armed.
    expect(r.publisher.hasCertMonitor).toBe(false);

    // Self-signed WSS arms the single-shot renewal timer; stopping WSS clears it.
    r.settings.set(RemoteKey.WssListen, '', '127.0.0.1:0');
    await r.publisher.reconcile();
    expect(r.publisher.hasCertMonitor).toBe(true);
    r.settings.reset(RemoteKey.WssListen, '');
    await r.publisher.reconcile();
    expect(r.publisher.hasCertMonitor).toBe(false);

    // Operator cert/key files: watchFiles reloads the endpoint when cert files change on disk.
    const cert1 = generateSelfSignedCert({ dnsNames: ['first.example'] });
    const certPath = join(r.dir, 'op-cert.pem');
    const keyPath = join(r.dir, 'op-key.pem');
    writeFileSync(certPath, cert1.certPem);
    writeFileSync(keyPath, cert1.keyPem);
    r.settings.set(RemoteKey.WssCert, '', certPath);
    r.settings.set(RemoteKey.WssKey, '', keyPath);
    r.settings.set(RemoteKey.WssListen, '', '127.0.0.1:0');
    await r.publisher.reconcile();
    expect(r.publisher.status().wss.cert?.dnsNames).toEqual(['first.example']);
    expect(r.publisher.hasCertMonitor).toBe(true);

    const cert2 = generateSelfSignedCert({ dnsNames: ['second.example'] });
    writeFileSync(certPath, cert2.certPem);
    writeFileSync(keyPath, cert2.keyPem);
    const deadline = Date.now() + 3000;
    while (r.publisher.status().wss.cert?.dnsNames[0] !== 'second.example' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(r.publisher.status().wss.cert?.dnsNames).toEqual(['second.example']);

    await r.publisher.close();
    expect(r.publisher.hasCertMonitor).toBe(false);
  });
});
