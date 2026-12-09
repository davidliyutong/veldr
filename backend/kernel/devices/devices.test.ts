import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discard } from '#shared/lib/log.ts';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { Access } from '../access/index.ts';
import { auditLog } from '../audit.ts';
import { Keybindings } from '../config/keybindings/index.ts';
import { hubModules } from '../config/registry.ts';
import { Settings } from '../config/settings/index.ts';
import { createHub } from '../hub.ts';
import { Guard } from '../http/guard.ts';
import { Machines } from '../machines/manager.ts';
import { Registry } from '../machines/registry.ts';
import { describedFeatures, hostRoutes } from '#hosts/common/compose.ts';
import { openShared } from '#shared/store/index.ts';
import {
  MAX_PAIRED_DEVICES,
  MIGRATIONS,
  PairedDevices,
  ensureOwnerRecovery,
  ephemeralHubIdentity,
  loadOrCreateHubIdentity,
  normalizeX25519Pubkey,
} from './index.ts';

const dirs: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'veldr-dev-test-'));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const randPubHex = () => Buffer.from(generateX25519KeyPair().publicKey).toString('hex');

describe('HubIdentity', () => {
  test('generates, persists with 0600 permissions, and reloads identically', () => {
    const dir = tempDir();
    const path = join(dir, 'hub-identity.json');
    const a = loadOrCreateHubIdentity(path);
    expect(a.hubId).toMatch(/^[0-9a-f]{32}$/);
    expect(a.publicKeyHex).toMatch(/^[0-9a-f]{64}$/);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);

    const b = loadOrCreateHubIdentity(path);
    expect(b.hubId).toBe(a.hubId);
    expect(b.publicKeyHex).toBe(a.publicKeyHex);
    expect(Buffer.from(b.staticKeyPair.privateKey).equals(Buffer.from(a.staticKeyPair.privateKey))).toBe(true);
  });

  test('tightens loose permissions, rejects symlinks and corrupted keypairs', () => {
    const dir = tempDir();
    const path = join(dir, 'hub-identity.json');
    const id = loadOrCreateHubIdentity(path);
    if (process.platform !== 'win32') {
      chmodSync(path, 0o644);
      expect(loadOrCreateHubIdentity(path).hubId).toBe(id.hubId);
    }
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    if (process.platform !== 'win32') {
      const link = join(dir, 'link.json');
      symlinkSync(path, link);
      expect(() => loadOrCreateHubIdentity(link)).toThrow(/not a regular file/);
    }

    const bad = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    bad.publicKey = '00'.repeat(32);
    const badPath = join(dir, 'bad.json');
    writeFileSync(badPath, JSON.stringify(bad), { mode: 0o600 });
    expect(() => loadOrCreateHubIdentity(badPath)).toThrow(/does not match/);
  });

  test('normalizeX25519Pubkey accepts bytes, hex, base64, base64url and rejects invalid inputs', () => {
    const kp = generateX25519KeyPair();
    const hex = Buffer.from(kp.publicKey).toString('hex');
    const b64 = Buffer.from(kp.publicKey).toString('base64');
    const b64url = Buffer.from(kp.publicKey).toString('base64url');
    expect(normalizeX25519Pubkey(kp.publicKey)).toBe(hex);
    expect(normalizeX25519Pubkey(hex.toUpperCase())).toBe(hex);
    expect(normalizeX25519Pubkey(b64)).toBe(hex);
    expect(normalizeX25519Pubkey(b64url)).toBe(hex);
    expect(normalizeX25519Pubkey('short')).toBeNull();
    expect(normalizeX25519Pubkey(new Uint8Array(31))).toBeNull();
  });
});

describe('PairedDevices SQLite store, 32-device cap, revocation & Access wiring', () => {
  test('persists across restarts, enforces 32-device cap, and deletes immediately on revoke', () => {
    const dir = tempDir();
    const db = join(dir, 'hub.db');
    let now = 1_700_000_000_000;
    const devices = PairedDevices.open(db, { now: () => now });

    const ids: string[] = [];
    let firstPub = '';
    for (let i = 0; i < MAX_PAIRED_DEVICES; i++) {
      now += 1000;
      const pk = randPubHex();
      if (i === 0) firstPub = pk;
      const d = devices.register({ pubkey: pk, name: `laptop-${i}`, user: 'owner', deviceClass: 'desktop' });
      ids.push(d.id);
    }
    expect(devices.size).toBe(MAX_PAIRED_DEVICES);

    // 33rd new pubkey fails with limit_exceeded.
    expect(() => devices.register({ pubkey: randPubHex(), name: 'overflow', user: 'owner' })).toThrow(/at most 32/);

    // Updating an existing pubkey at cap succeeds without consuming a new slot.
    const updated = devices.register({ pubkey: firstPub, name: 'laptop-0-renamed', user: 'owner' });
    expect(updated.id).toBe(ids[0]);
    expect(updated.name).toBe('laptop-0-renamed');
    expect(devices.size).toBe(MAX_PAIRED_DEVICES);

    // Revoking deletes immediately, marks pubkey revoked in-memory, and invokes revoke listeners.
    let listenerSaw = '';
    devices.onRevoke((dev) => {
      listenerSaw = dev.id;
      return 2;
    });
    const rev = devices.revoke(ids[0]!);
    expect(rev.device.id).toBe(ids[0]);
    expect(rev.disconnected).toBe(2);
    expect(listenerSaw).toBe(ids[0]);
    expect(devices.isRevoked(firstPub)).toBe(true);
    expect(devices.findByPubkey(firstPub)).toBeUndefined();
    expect(devices.size).toBe(MAX_PAIRED_DEVICES - 1);

    // Reopening from SQLite reflects persistence and deletion.
    const reopened = PairedDevices.open(db);
    expect(reopened.size).toBe(MAX_PAIRED_DEVICES - 1);
    expect(reopened.findByPubkey(firstPub)).toBeUndefined();

    // Free slot allows registering a new device; re-pairing clears revoked marker.
    const repaired = devices.register({ pubkey: firstPub, name: 'laptop-0-back', user: 'owner' });
    expect(devices.isRevoked(firstPub)).toBe(false);
    expect(repaired.pubkey).toBe(firstPub);
  });

  test('wires Access.setOnPairApproved atomically and preserves pending request on cap failure', async () => {
    const dir = tempDir();
    const db = join(dir, 'hub.db');
    const access = Access.open(db);
    const devices = PairedDevices.open(db);
    const records: Array<Record<string, unknown>> = [];
    const audit = auditLog((line) => records.push(JSON.parse(line) as Record<string, unknown>));
    devices.wireAccessApproval(access, audit);

    access.createUser({ id: 'alice', name: 'Alice', defaultLevel: 'operate' });
    const pubA = randPubHex();
    const pending = access.submitPairRequest({ pubkey: pubA, deviceName: 'Alice MacBook', deviceClass: 'desktop' });

    const approved = await access.approvePairRequest(pending.id, 'alice');
    expect(approved.userId).toBe('alice');
    expect(access.listPendingPairRequests()).toHaveLength(0);
    const paired = devices.findByPubkey(pubA);
    expect(paired).toBeDefined();
    expect(paired!.user).toBe('alice');
    expect(paired!.deviceClass).toBe('desktop');
    expect(records.some((r) => r.event === 'device.pair' && r.subject === 'alice' && r.device === paired!.id)).toBe(true);

    // Fill to 32 devices and verify failed approval keeps pending request intact.
    for (let i = devices.size; i < MAX_PAIRED_DEVICES; i++) {
      devices.register({ pubkey: randPubHex(), name: `d-${i}`, user: 'owner' });
    }
    const pubB = randPubHex();
    const pendingB = access.submitPairRequest({ pubkey: pubB, deviceName: 'Alice iPhone', deviceClass: 'mobile' });
    await expect(access.approvePairRequest(pendingB.id, 'alice')).rejects.toThrow(/at most 32/);
    expect(access.listPendingPairRequests().some((r) => r.id === pendingB.id)).toBe(true);
    expect(devices.findByPubkey(pubB)).toBeUndefined();
  });

  test('ensureOwnerRecovery restores disabled owner and missing global admin grant', () => {
    const access = new Access([]);
    access.createUser({ id: 'owner', name: 'Owner', disabled: true });
    expect(access.levelOf({ user: 'owner' }, 'remote', [])).toBeUndefined();

    ensureOwnerRecovery(access);
    expect(access.getUser('owner')?.disabled).toBe(false);
    expect(access.levelOf({ user: 'owner' }, 'remote', [])).toBe('admin');
  });

  test('GET /api/devices and DELETE /api/devices/:did enforce admin & device class and audit', async () => {
    const records: Array<Record<string, unknown>> = [];
    const audit = auditLog((line) => records.push(JSON.parse(line) as Record<string, unknown>));
    const access = new Access([
      { subject: 'admin1', tag: '*', level: 'admin' },
      { subject: 'op1', tag: '*', level: 'operate' },
      { subject: 'viewer1', tag: '*', level: 'view' },
    ]);
    const identity = ephemeralHubIdentity();
    const devices = new PairedDevices();
    const dev = devices.register({ pubkey: randPubHex(), name: 'Studio', user: 'op1', deviceClass: 'desktop' });

    const features = describedFeatures();
    const settings = new Settings('', { modules: hubModules(features) });
    const hub = createHub({
      guard: new Guard({ allowedOrigins: [], logger: discard }),
      audit,
      access,
      logger: discard,
      machines: new Machines({
        specs: [],
        registry: Registry.memory(),
        logger: discard,
        dial: () => Promise.reject(new Error('no machines')),
      }),
      settings,
      features,
    });
    const stop = hostRoutes(hub, { settings, keybindings: new Keybindings(''), identity, devices, sshLogin: false });
    try {
      const call = (method: string, path: string, peer: { user: string; deviceClass?: 'desktop' | 'mobile' }) =>
        hub.fetch(new Request(`http://localhost:7780${path}`, { method, headers: { Host: 'localhost:7780' } }), {
          desktop: false,
          remote: '127.0.0.1',
          user: peer.user,
          deviceClass: peer.deviceClass ?? 'desktop',
        });

      expect((await call('GET', '/api/devices', { user: 'viewer1' })).status).toBe(403);
      expect((await call('GET', '/api/devices', { user: 'op1' })).status).toBe(403);
      expect((await call('GET', '/api/devices', { user: 'admin1', deviceClass: 'mobile' })).status).toBe(403);

      const listRes = await call('GET', '/api/devices', { user: 'admin1' });
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as { hubId: string; pubkey: string; devices: Array<{ id: string }> };
      expect(listed.hubId).toBe(identity.hubId);
      expect(listed.pubkey).toBe(identity.publicKeyHex);
      expect(listed.devices.map((d) => d.id)).toEqual([dev.id]);

      expect((await call('DELETE', `/api/devices/${dev.id}`, { user: 'op1' })).status).toBe(403);
      const delRes = await call('DELETE', `/api/devices/${dev.id}`, { user: 'admin1' });
      expect(delRes.status).toBe(200);
      const delBody = (await delRes.json()) as { revoked: string; disconnected: number };
      expect(delBody.revoked).toBe(dev.id);
      expect(devices.list()).toHaveLength(0);
      expect(records.some((r) => r.event === 'device.revoke' && r.device === dev.id && r.subject === 'op1' && r.via === 'http')).toBe(true);
    } finally {
      stop();
    }
  });
});

const randPushB64 = () => Buffer.from(generateX25519KeyPair().publicKey).toString('base64url');

describe('push targets of Cloud-paired phones', () => {
  test('a database of the first release migrates its devices, and push targets persist and go with a revoked device', () => {
    const dir = tempDir();
    const db = join(dir, 'hub.db');
    const old = openShared(db);
    old.migrate('devices', MIGRATIONS.slice(0, 1));
    old.run(
      "INSERT INTO paired_devices (id, pubkey, name, user, device_class, created_at, last_seen) VALUES ('d1', ?, 'iPhone', 'owner', 'mobile', 1, 1)",
      randPubHex(),
    );
    old.close();

    const devices = PairedDevices.open(db);
    expect(devices.get('d1')?.name).toBe('iPhone');
    expect(devices.pushOf('d1')).toBeUndefined();
    expect(devices.pushTargets()).toEqual([]);

    const key = randPushB64();
    // A key in hex is kept as base64url; a route needs one.
    expect(devices.setPushKey('d1', Buffer.from(key, 'base64url').toString('hex'))).toEqual({
      pushPubkey: key,
      routingId: null,
      enabled: false,
    });
    expect(devices.pushTargets()).toEqual([]);
    expect(() => devices.setPushRoute('d1', 'rt bad/id')).toThrow(/routing id/);
    devices.setPushRoute('d1', 'rt_abc-123');
    expect(devices.pushTargets().map((t) => [t.device.id, t.routingId, t.pushPubkey])).toEqual([['d1', 'rt_abc-123', key]]);

    const reopened = PairedDevices.open(db);
    expect(reopened.pushOf('d1')).toEqual({ pushPubkey: key, routingId: 'rt_abc-123', enabled: true });

    // The Cloud reports the subscription gone: disabled, unless the phone reported another since.
    reopened.disablePush('d1', 'rt_other');
    expect(reopened.pushOf('d1')?.enabled).toBe(true);
    reopened.disablePush('d1', 'rt_abc-123');
    expect(reopened.pushTargets()).toEqual([]);
    reopened.setPushRoute('d1', 'rt_new');
    expect(reopened.pushTargets()).toHaveLength(1);

    // A new key from a new Cloud pairing drops the old key's routing id.
    reopened.setPushKey('d1', randPushB64());
    expect(reopened.pushOf('d1')?.routingId).toBeNull();
    reopened.setPushRoute('d1', 'rt_again');

    reopened.revoke('d1');
    expect(reopened.pushOf('d1')).toBeUndefined();
    expect(reopened.pushTargets()).toEqual([]);
    expect(PairedDevices.open(db).pushOf('d1')).toBeUndefined();
  });

  test('only mobile devices with a valid 32-byte key get one', () => {
    const devices = new PairedDevices();
    const desk = devices.register({ pubkey: randPubHex(), name: 'Laptop', deviceClass: 'desktop' });
    const phone = devices.register({ pubkey: randPubHex(), name: 'Phone', deviceClass: 'mobile' });
    expect(() => devices.setPushKey(desk.id, randPushB64())).toThrow(/mobile/);
    expect(() => devices.setPushKey(phone.id, 'AAAA')).toThrow(/32-byte/);
    expect(() => devices.setPushRoute(phone.id, 'rt_1')).toThrow(/no push key/);
  });

  test("PUT and DELETE /api/push/target write only the calling phone's own record", async () => {
    const access = new Access([
      { subject: 'op1', tag: '*', level: 'operate' },
      { subject: 'viewer1', tag: '*', level: 'view' },
      // A user with a grant on one machine only sets its phone's target too.
      { subject: 'tagged', tag: 'machine:m1', level: 'view' },
    ]);
    const identity = ephemeralHubIdentity();
    const devices = new PairedDevices();
    const phoneA = devices.register({ pubkey: randPubHex(), name: 'A', user: 'op1', deviceClass: 'mobile' });
    const phoneB = devices.register({ pubkey: randPubHex(), name: 'B', user: 'viewer1', deviceClass: 'mobile' });
    const phoneT = devices.register({ pubkey: randPubHex(), name: 'T', user: 'tagged', deviceClass: 'mobile' });
    const direct = devices.register({ pubkey: randPubHex(), name: 'Direct', user: 'op1', deviceClass: 'mobile' });
    const laptop = devices.register({ pubkey: randPubHex(), name: 'Laptop', user: 'op1', deviceClass: 'desktop' });
    const keyA = randPushB64();
    const keyB = randPushB64();
    const keyT = randPushB64();
    devices.setPushKey(phoneA.id, keyA);
    devices.setPushKey(phoneB.id, keyB);
    devices.setPushKey(phoneT.id, keyT);

    const records: Array<Record<string, unknown>> = [];
    const features = describedFeatures();
    const settings = new Settings('', { modules: hubModules(features) });
    const hub = createHub({
      guard: new Guard({ allowedOrigins: [], logger: discard }),
      audit: auditLog((line) => records.push(JSON.parse(line) as Record<string, unknown>)),
      access,
      logger: discard,
      machines: new Machines({
        specs: [],
        registry: Registry.memory(),
        logger: discard,
        dial: () => Promise.reject(new Error('no machines')),
      }),
      settings,
      features,
    });
    const stop = hostRoutes(hub, { settings, keybindings: new Keybindings(''), identity, devices, sshLogin: false });
    try {
      const call = (
        method: string,
        body: unknown,
        peer: { deviceId?: string; user?: string; deviceClass?: 'desktop' | 'mobile'; desktop?: boolean },
      ) =>
        hub.fetch(
          new Request('http://localhost:7780/api/push/target', {
            method,
            headers: { Host: 'localhost:7780', 'Content-Type': 'application/json' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
          { desktop: peer.desktop ?? false, remote: '127.0.0.1', user: peer.user, deviceClass: peer.deviceClass, deviceId: peer.deviceId },
        );
      const asA = { deviceId: phoneA.id, user: 'op1', deviceClass: 'mobile' as const };

      const ok = await call('PUT', { routingId: 'rt_A', pushPubkey: keyA }, asA);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ enabled: true });
      expect(devices.pushOf(phoneA.id)?.routingId).toBe('rt_A');
      expect(records.some((r) => r.event === 'device.push' && r.device === phoneA.id && r.state === 'set' && r.status === 200)).toBe(true);
      expect(JSON.stringify(records)).not.toContain('rt_A');

      // The phone reports its target again on every connection: the same
      // one is answered and not audited again; a target the Cloud disabled
      // and the phone reports again is enabled again, and audited.
      const auditedA = () => records.filter((r) => r.event === 'device.push' && r.device === phoneA.id).length;
      const once = auditedA();
      const again = await call('PUT', { routingId: 'rt_A', pushPubkey: keyA }, asA);
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual({ enabled: true });
      expect(auditedA()).toBe(once);
      devices.disablePush(phoneA.id, 'rt_A');
      expect(await (await call('PUT', { routingId: 'rt_A', pushPubkey: keyA }, asA)).json()).toEqual({ enabled: true });
      expect(auditedA()).toBe(once + 1);

      // The device is the session's: a body naming another is refused, and B's record is untouched.
      expect((await call('PUT', { routingId: 'rt_X', pushPubkey: keyB, deviceId: phoneB.id }, asA)).status).toBe(400);
      // A's session cannot take B's key either, and the refusal is audited.
      const refused = auditedA();
      const mismatch = await call('PUT', { routingId: 'rt_X', pushPubkey: keyB }, asA);
      expect(mismatch.status).toBe(409);
      expect(((await mismatch.json()) as { error: string }).error).toBe('push_key_mismatch');
      expect(records.filter((r) => r.event === 'device.push' && r.device === phoneA.id).slice(refused)).toEqual([
        expect.objectContaining({ status: 409, error: 'push_key_mismatch' }),
      ]);
      expect(devices.pushOf(phoneB.id)?.routingId).toBeNull();
      expect(devices.pushOf(phoneA.id)?.routingId).toBe('rt_A');

      // A view user's phone and a tag-scoped user's phone set their own.
      expect(
        (await call('PUT', { routingId: 'rt_B', pushPubkey: keyB }, { deviceId: phoneB.id, user: 'viewer1', deviceClass: 'mobile' }))
          .status,
      ).toBe(200);
      expect(
        (await call('PUT', { routingId: 'rt_T', pushPubkey: keyT }, { deviceId: phoneT.id, user: 'tagged', deviceClass: 'mobile' })).status,
      ).toBe(200);

      // Format: a routing id of the Cloud's alphabet, a key that is one.
      expect((await call('PUT', { routingId: 'rt A/../x', pushPubkey: keyA }, asA)).status).toBe(400);
      expect((await call('PUT', { routingId: 'rt_A' }, asA)).status).toBe(400);

      // A phone paired without the Cloud has no key; desktop devices, the desktop app's windows and unknown sessions are refused.
      const noKey = await call(
        'PUT',
        { routingId: 'rt_D', pushPubkey: randPushB64() },
        { deviceId: direct.id, user: 'op1', deviceClass: 'mobile' },
      );
      expect(noKey.status).toBe(409);
      expect(((await noKey.json()) as { error: string }).error).toBe('push_unavailable');
      const desk = await call('PUT', { routingId: 'rt_L', pushPubkey: keyA }, { deviceId: laptop.id, user: 'op1', deviceClass: 'desktop' });
      expect(desk.status).toBe(403);
      expect((await call('PUT', { routingId: 'rt_W', pushPubkey: keyA }, { desktop: true })).status).toBe(403);
      expect(
        (await call('PUT', { routingId: 'rt_U', pushPubkey: keyA }, { deviceId: 'unknown', user: 'op1', deviceClass: 'mobile' })).status,
      ).toBe(403);
      expect((await call('PUT', { routingId: 'rt_N', pushPubkey: keyA }, { user: 'op1', deviceClass: 'mobile' })).status).toBe(403);

      // Clearing leaves the key, drops the route; clearing again changes nothing and is not audited.
      expect((await call('DELETE', undefined, asA)).status).toBe(200);
      expect(devices.pushOf(phoneA.id)).toEqual({ pushPubkey: keyA, routingId: null, enabled: false });
      const cleared = auditedA();
      expect(records.at(-1)).toMatchObject({ event: 'device.push', device: phoneA.id, state: 'cleared', status: 200 });
      expect((await call('DELETE', undefined, asA)).status).toBe(200);
      expect(auditedA()).toBe(cleared);
      expect(devices.pushOf(phoneB.id)?.routingId).toBe('rt_B');
      expect((await call('DELETE', undefined, { deviceId: laptop.id, user: 'op1', deviceClass: 'desktop' })).status).toBe(403);
    } finally {
      stop();
    }
  });

  test("PUT /api/push/presence sets the calling phone's own session's presence, and is not audited", async () => {
    const access = new Access([
      { subject: 'op1', tag: '*', level: 'operate' },
      { subject: 'tagged', tag: 'machine:m1', level: 'view' },
    ]);
    const devices = new PairedDevices();
    const phone = devices.register({ pubkey: randPubHex(), name: 'A', user: 'op1', deviceClass: 'mobile' });
    const phoneT = devices.register({ pubkey: randPubHex(), name: 'T', user: 'tagged', deviceClass: 'mobile' });
    const laptop = devices.register({ pubkey: randPubHex(), name: 'Laptop', user: 'op1', deviceClass: 'desktop' });
    const records: Array<Record<string, unknown>> = [];
    const features = describedFeatures();
    const settings = new Settings('', { modules: hubModules(features) });
    const hub = createHub({
      guard: new Guard({ allowedOrigins: [], logger: discard }),
      audit: auditLog((line) => records.push(JSON.parse(line) as Record<string, unknown>)),
      access,
      logger: discard,
      machines: new Machines({
        specs: [],
        registry: Registry.memory(),
        logger: discard,
        dial: () => Promise.reject(new Error('no machines')),
      }),
      settings,
      features,
    });
    const stop = hostRoutes(hub, {
      settings,
      keybindings: new Keybindings(''),
      identity: ephemeralHubIdentity(),
      devices,
      sshLogin: false,
    });
    try {
      // What each session was told, as the hublink server keeps it (Peer.presence).
      const told: Array<[string, boolean]> = [];
      const call = (
        body: unknown,
        peer: { deviceId?: string; user?: string; deviceClass?: 'desktop' | 'mobile'; desktop?: boolean; session?: boolean },
      ) =>
        hub.fetch(
          new Request('http://localhost:7780/api/push/presence', {
            method: 'PUT',
            headers: { Host: 'localhost:7780', 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
          {
            desktop: peer.desktop ?? false,
            remote: '127.0.0.1',
            user: peer.user,
            deviceClass: peer.deviceClass,
            deviceId: peer.deviceId,
            ...(peer.session === false ? {} : { presence: (fg: boolean) => void told.push([peer.deviceId ?? '', fg]) }),
          },
        );
      const asPhone = { deviceId: phone.id, user: 'op1', deviceClass: 'mobile' as const };

      const hidden = await call({ foreground: false }, asPhone);
      expect(hidden.status).toBe(200);
      expect(await hidden.json()).toEqual({ foreground: false });
      expect((await call({ foreground: true }, asPhone)).status).toBe(200);
      // A tag-scoped user's phone too.
      expect((await call({ foreground: false }, { deviceId: phoneT.id, user: 'tagged', deviceClass: 'mobile' })).status).toBe(200);
      expect(told).toEqual([
        [phone.id, false],
        [phone.id, true],
        [phoneT.id, false],
      ]);

      // The body is the state alone: naming a device, or anything else, is refused.
      expect((await call({ foreground: false, deviceId: phoneT.id }, asPhone)).status).toBe(400);
      expect((await call({ foreground: 'no' }, asPhone)).status).toBe(400);
      // Desktop devices, the desktop app's windows, unknown devices and requests of no session are refused.
      const desk = await call({ foreground: false }, { deviceId: laptop.id, user: 'op1', deviceClass: 'desktop' });
      expect(desk.status).toBe(403);
      expect(((await desk.json()) as { error: string }).error).toBe('device_class_denied');
      expect((await call({ foreground: false }, { desktop: true })).status).toBe(403);
      expect((await call({ foreground: false }, { deviceId: 'unknown', user: 'op1', deviceClass: 'mobile' })).status).toBe(403);
      expect((await call({ foreground: false }, { ...asPhone, session: false })).status).toBe(403);
      expect(told).toHaveLength(3);

      // Reported at every change of the page, it is never audited.
      expect(records.filter((r) => String(r.path ?? '').includes('presence') || String(r.event).startsWith('device.'))).toEqual([]);
    } finally {
      stop();
    }
  });
});
