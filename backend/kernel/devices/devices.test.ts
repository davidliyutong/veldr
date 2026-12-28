import { describe, expect, test } from 'bun:test';
import { chmodSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { hooks } from '#shared/host/userfile.ts';
import { testHublink } from '../hublink/testing.ts';
import { memoryAudit } from '../testingMachines.ts';
import { Access } from '../access/index.ts';
import { loadNativeAddonSync } from '#shared/native/index.ts';
import { NewerError, withShared, type DB } from '#shared/store/index.ts';
import { canonical } from '#shared/store/service.ts';
import { MAX_PAIRED_DEVICES, PairedDevices, loadOrCreateHubIdentity, normalizeX25519Pubkey } from './index.ts';

const randPubHex = () => Buffer.from(generateX25519KeyPair().publicKey).toString('hex');

describe('HubIdentity', () => {
  test('generates, persists with 0600 permissions, and reloads identically', () => {
    const dir = tempDir('dev-test-');
    const path = join(dir, 'hub-identity.json');
    const a = loadOrCreateHubIdentity(path);
    expect(a.hubId).toMatch(/^[0-9a-f]{32}$/);
    expect(a.publicKeyHex).toMatch(/^[0-9a-f]{64}$/);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);

    const b = loadOrCreateHubIdentity(path);
    expect(b.hubId).toBe(a.hubId);
    expect(b.publicKeyHex).toBe(a.publicKeyHex);
    expect(Buffer.from(b.staticKeyPair.privateKey).equals(Buffer.from(a.staticKeyPair.privateKey))).toBe(true);

    const shared = join(dir, 'shared.json');
    const { syncFile } = hooks;
    try {
      hooks.syncFile = (fd, temp) => {
        syncFile(fd, temp);
        writeFileSync(shared, readFileSync(path), { flag: 'wx', mode: 0o600 });
      };
      expect(loadOrCreateHubIdentity(shared).publicKeyHex).toBe(a.publicKeyHex);
    } finally {
      hooks.syncFile = syncFile;
    }
    expect(readFileSync(shared)).toEqual(readFileSync(path));
  });

  test('tightens loose permissions, rejects symlinks and corrupted keypairs', () => {
    const dir = tempDir('dev-test-');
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
    // A decoding failure is not an absent identity. Keep the file and never echo its contents.
    const broken = Buffer.from([0x22, 0xff, 0x22]);
    writeFileSync(badPath, broken);
    expect(() => loadOrCreateHubIdentity(badPath)).toThrow(new Error(`${badPath}: invalid JSON`));
    expect(readFileSync(badPath)).toEqual(broken);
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
    const dir = tempDir('dev-test-');
    const db = join(dir, 'hub.db');
    let now = 1_700_000_000_000;
    const devices = PairedDevices.open(db, { now: () => now });

    const ids: string[] = [];
    let firstPub = '';
    for (let i = 0; i < MAX_PAIRED_DEVICES; i++) {
      now += 1000;
      const pk = randPubHex();
      if (i === 0) firstPub = pk;
      const d = devices.register({ pubkey: pk, name: `laptop-${i}`, user: 'legacy' });
      ids.push(d.id);
    }
    expect(devices.size).toBe(MAX_PAIRED_DEVICES);

    // 33rd new pubkey fails with limit_exceeded.
    expect(() => devices.register({ pubkey: randPubHex(), name: 'overflow', user: 'owner' })).toThrow(/at most 32/);

    // Updating an existing pubkey at cap succeeds without consuming a new slot.
    const updated = devices.register({ pubkey: firstPub, name: 'laptop-0-renamed', user: 'owner' });
    expect(updated).toMatchObject({ id: ids[0], name: 'laptop-0-renamed', user: 'legacy' });
    expect(PairedDevices.open(db).findByPubkey(firstPub)).toEqual(updated);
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
    expect(repaired).toMatchObject({ pubkey: firstPub, user: 'owner' });
    expect(repaired.id).not.toBe(updated.id);
  });

  test('approval keeps the paired identity and leaves requests pending on registration failure', () => {
    const dir = tempDir('dev-test-');
    const db = join(dir, 'hub.db');
    const { audit, records } = memoryAudit();
    const access = Access.open(db, { audit });
    const { devices } = access;

    const pubA = randPubHex();
    const pending = access.submitPairRequest({ pubkey: pubA, deviceName: 'Alice MacBook', deviceClass: 'desktop' });

    const historical = devices.register({ pubkey: pubA, name: 'Old laptop', user: 'alice' });
    const approved = access.approvePairRequest(pending.id);
    expect(approved.userId).toBe('alice');
    expect(access.listPendingPairRequests()).toHaveLength(0);
    const paired = devices.findByPubkey(pubA);
    expect(paired).toMatchObject({ id: historical.id, user: 'alice', deviceClass: 'desktop' });
    expect(records().find((r) => r.event === 'device.pair')).toMatchObject({ subject: 'alice', device: historical.id });

    // Fill to 32 devices and verify failed approval keeps pending request intact.
    for (let i = devices.size; i < MAX_PAIRED_DEVICES; i++) {
      devices.register({ pubkey: randPubHex(), name: `d-${i}`, user: 'owner' });
    }
    const pubB = randPubHex();
    const pendingB = access.submitPairRequest({ pubkey: pubB, deviceName: 'Alice iPhone', deviceClass: 'mobile' });
    expect(() => access.approvePairRequest(pendingB.id)).toThrow(/at most 32/);
    expect(access.listPendingPairRequests().some((r) => r.id === pendingB.id)).toBe(true);
    expect(devices.findByPubkey(pubB)).toBeUndefined();
  });

  test('GET /api/devices and DELETE /api/devices/:did allow a paired phone to manage devices and audit revocation', async () => {
    const rig = testHublink();
    const { hub, devices, identity, records } = rig;
    const dev = devices.register({ pubkey: randPubHex(), name: 'Studio', user: 'op1', deviceClass: 'desktop' });

    const stop = rig.mount();
    try {
      const call = (method: string, path: string) =>
        hub.fetch(new Request(`http://localhost:7780${path}`, { method, headers: { Host: 'localhost:7780' } }), {
          desktop: false,
          remote: '127.0.0.1',
          user: 'viewer1',
          deviceId: 'phone',
          deviceClass: 'mobile',
        });

      const listRes = await call('GET', '/api/devices');
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as { hubId: string; pubkey: string; devices: Array<{ id: string }> };
      expect(listed.hubId).toBe(identity.hubId);
      expect(listed.pubkey).toBe(identity.publicKeyHex);
      expect(listed.devices.map((d) => d.id)).toEqual([dev.id]);

      const delRes = await call('DELETE', `/api/devices/${dev.id}`);
      expect(delRes.status).toBe(200);
      const delBody = (await delRes.json()) as { revoked: string; disconnected: number };
      expect(delBody.revoked).toBe(dev.id);
      expect(devices.list()).toHaveLength(0);
      expect(records().some((r) => r.event === 'device.revoke' && r.device === dev.id && r.subject === 'op1' && r.via === 'http')).toBe(
        true,
      );
    } finally {
      await stop();
    }
  });
});

const randPushB64 = () => Buffer.from(generateX25519KeyPair().publicKey).toString('base64url');

const FIRST_RELEASE_DEVICES_V1 = [
  `CREATE TABLE paired_devices (
    id TEXT PRIMARY KEY,
    pubkey TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    user TEXT NOT NULL,
    device_class TEXT NOT NULL DEFAULT 'desktop',
    created_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL
  );
  CREATE INDEX paired_devices_user ON paired_devices (user);`,
];

const FIRST_RELEASE_ACCESS_V1 = [
  `CREATE TABLE access_grants (
    subject TEXT NOT NULL,
    tag TEXT NOT NULL,
    level TEXT NOT NULL,
    PRIMARY KEY (subject, tag)
  );
  INSERT INTO access_grants (subject, tag, level) VALUES ('*', '*', 'admin');`,
];

describe('push targets of Cloud-paired phones', () => {
  function firstReleaseDevice(db: DB) {
    const pubkey = randPubHex();
    db.migrate('devices', FIRST_RELEASE_DEVICES_V1);
    db.run("INSERT INTO paired_devices VALUES ('d1', ?, 'iPhone', 'owner', 'mobile', 1, 1)", pubkey);
    return pubkey;
  }

  test('a replacement with a newer layout keeps the first device and access schemas readable', () => {
    const dir = tempDir('pair-swap-');
    const path = join(dir, 'hub.db');
    const original = join(dir, 'original.db');
    const live = Access.open(path);
    const first = live.devices.register({ pubkey: randPubHex(), name: 'First' });
    renameSync(path, original);
    const pubkey = withShared(path, (db) => {
      db.migrate('access', FIRST_RELEASE_ACCESS_V1);
      const key = firstReleaseDevice(db);
      db.exec('PRAGMA user_version = 99');
      return key;
    });
    expect(live.readOnly).toBe(true);
    expect(live.listPendingPairRequests()).toEqual([]);
    live.devices.reload();
    expect(live.devices.get('d1')?.pubkey).toBe(pubkey);
    expect(live.devices.get(first.id)).toBeUndefined();
    expect(live.devices.pushTargets()).toEqual([]);
    expect(() => live.devices.setPushKey('d1', randPushB64())).toThrow('read-only');
    expect(() => live.devices.revoke('d1')).toThrow('read-only');

    renameSync(path, join(dir, 'newer.db'));
    renameSync(original, path);
    live.devices.reload();
    expect(live.readOnly).toBe(false);
    expect(live.devices.revoke(first.id).device).toEqual(first);
  });

  test('a live device upgrade blocks metadata writes and a failed reload leaves the registry intact', () => {
    const path = join(tempDir('pair-schema-'), 'hub.db');
    let now = 1_700_000_000_000;
    const devices = PairedDevices.open(path, { now: () => now });
    const d = devices.register({ pubkey: randPubHex(), name: 'Phone', deviceClass: 'mobile' });
    const push = devices.setPushKey(d.id, randPushB64());
    withShared(path, (db) => {
      db.run("UPDATE store_features SET version = 9 WHERE feature = 'devices'");
      expect(devices.readOnly).toBe(true);
      expect(() => devices.setPushRoute(d.id, 'new')).toThrow('read-only');
      now += 120_000;
      devices.touchLastSeen(d.id);
      expect(db.get('SELECT last_seen, routing_id FROM paired_devices')).toEqual({ last_seen: d.lastSeen, routing_id: null });
      const rev = devices.rev;
      db.exec('ALTER TABLE paired_devices RENAME COLUMN push_pubkey TO new_push_key');
      expect(() => devices.reload()).toThrow();
      expect(devices.rev).toBe(rev);
      expect(devices.findByPubkey(d.pubkey)?.id).toBe(d.id);
      expect(devices.pushOf(d.id)).toEqual(push);
    });
  });

  test('a database of the first release migrates its devices, and push targets persist and go with a revoked device', () => {
    const db = join(tempDir('dev-test-'), 'hub.db');
    withShared(db, firstReleaseDevice);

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
    const rig = testHublink();
    const { hub, devices, records } = rig;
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

    const stop = rig.mount();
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
      expect(records().some((r) => r.event === 'device.push' && r.device === phoneA.id && r.state === 'set' && r.status === 200)).toBe(
        true,
      );
      expect(JSON.stringify(records())).not.toContain('rt_A');

      // The phone reports its target again on every connection: the same
      // one is answered and not audited again; a target the Cloud disabled
      // and the phone reports again is enabled again, and audited.
      const auditedA = () => records().filter((r) => r.event === 'device.push' && r.device === phoneA.id).length;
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
      expect(
        records()
          .filter((r) => r.event === 'device.push' && r.device === phoneA.id)
          .slice(refused),
      ).toEqual([expect.objectContaining({ status: 409, error: 'push_key_mismatch' })]);
      expect(devices.pushOf(phoneB.id)?.routingId).toBeNull();
      expect(devices.pushOf(phoneA.id)?.routingId).toBe('rt_A');

      // Other phones set their own targets.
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
      expect(desk.status).toBe(409);
      expect((await call('PUT', { routingId: 'rt_W', pushPubkey: keyA }, { desktop: true })).status).toBe(403);
      expect(
        (await call('PUT', { routingId: 'rt_U', pushPubkey: keyA }, { deviceId: 'unknown', user: 'op1', deviceClass: 'mobile' })).status,
      ).toBe(403);
      expect((await call('PUT', { routingId: 'rt_N', pushPubkey: keyA }, { user: 'op1', deviceClass: 'mobile' })).status).toBe(403);

      // Clearing leaves the key, drops the route; clearing again changes nothing and is not audited.
      expect((await call('DELETE', undefined, asA)).status).toBe(200);
      expect(devices.pushOf(phoneA.id)).toEqual({ pushPubkey: keyA, routingId: null, enabled: false });
      const cleared = auditedA();
      expect(records().at(-1)).toMatchObject({ event: 'device.push', device: phoneA.id, state: 'cleared', status: 200 });
      expect((await call('DELETE', undefined, asA)).status).toBe(200);
      expect(auditedA()).toBe(cleared);
      expect(devices.pushOf(phoneB.id)?.routingId).toBe('rt_B');
      expect((await call('DELETE', undefined, { deviceId: laptop.id, user: 'op1', deviceClass: 'desktop' })).status).toBe(409);
    } finally {
      await stop();
    }
  });

  test("PUT /api/push/presence sets the calling phone's own session's presence, and is not audited", async () => {
    const rig = testHublink();
    const { hub, devices, records } = rig;
    const phone = devices.register({ pubkey: randPubHex(), name: 'A', user: 'op1', deviceClass: 'mobile' });
    const phoneT = devices.register({ pubkey: randPubHex(), name: 'T', user: 'tagged', deviceClass: 'mobile' });
    const laptop = devices.register({ pubkey: randPubHex(), name: 'Laptop', user: 'op1', deviceClass: 'desktop' });
    const stop = rig.mount();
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
      expect(desk.status).toBe(409);
      expect(((await desk.json()) as { error: string }).error).toBe('push_unavailable');
      expect((await call({ foreground: false }, { desktop: true })).status).toBe(403);
      expect((await call({ foreground: false }, { deviceId: 'unknown', user: 'op1', deviceClass: 'mobile' })).status).toBe(403);
      expect((await call({ foreground: false }, { ...asPhone, session: false })).status).toBe(403);
      expect(told).toHaveLength(3);

      // Reported at every change of the page, it is never audited.
      expect(records().filter((r) => String(r.path ?? '').includes('presence') || String(r.event).startsWith('device.'))).toEqual([]);
    } finally {
      await stop();
    }
  });
});

describe('Rust device-registry / TypeScript validation parity & schema errors', () => {
  test('Rust and TS agree on pubkey normalization, trailing base64 bits, sanitization, user validation, SetPush, and legacy normalization', () => {
    const dir = tempDir('pair-contract-');
    const path = join(dir, 'hub.db');
    const devices = PairedDevices.open(path);
    const addon = loadNativeAddonSync();
    const rawCall = (cmd: object) => JSON.parse(addon.deviceRegistry(canonical(path), JSON.stringify(cmd)));

    const kp = generateX25519KeyPair();
    const hex = Buffer.from(kp.publicKey).toString('hex');
    const b64 = Buffer.from(kp.publicKey).toString('base64');
    const b64url = Buffer.from(kp.publicKey).toString('base64url');

    // Legacy non-canonical base64 row in SQLite is updated & normalized in place without duplicates.
    withShared(path, (db) => {
      db.run(
        "INSERT INTO paired_devices(id,pubkey,name,user,device_class,created_at,last_seen) VALUES('legacy1', ?, 'Old', 'alice', 'mobile', 10, 10)",
        b64,
      );
    });
    const repaired = devices.register({
      pubkey: `\uFEFF ${hex.toUpperCase()} \uFEFF`,
      name: '\u202EMy\u200B Phone\u0007 ',
      user: 'owner',
      deviceClass: 'mobile',
    });
    expect(repaired).toMatchObject({ id: 'legacy1', user: 'alice', pubkey: hex, name: 'My Phone' });
    withShared(path, (db) => {
      expect(db.all('SELECT id, pubkey FROM paired_devices')).toEqual([{ id: 'legacy1', pubkey: hex }]);
    });

    // Cross-language check: every 43rd base64 char (trailing bits), U+FEFF vs U+0085.
    const prefix = 'A'.repeat(42);
    const validLast = new Set('AEIMQUYcgkosw048');
    for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/') {
      const candidate = `${prefix}${ch}`;
      const tsOk = normalizeX25519Pubkey(candidate) !== null;
      expect(tsOk).toBe(validLast.has(ch));
      if (!tsOk) {
        expect(() =>
          rawCall({
            op: 'register',
            pubkey: candidate,
            name: 'X',
            user: 'owner',
            deviceClass: 'desktop',
            now: 1,
          }),
        ).toThrow('invalid');
      }
    }
    expect(normalizeX25519Pubkey(`\u0085${hex}`)).toBeNull();
    expect(() => rawCall({ op: 'register', pubkey: `\u0085${hex}`, name: 'X', user: 'owner', deviceClass: 'desktop', now: 1 })).toThrow(
      'invalid',
    );

    // Rust rejects invisible-only names and invalid users identically to TS.
    expect(() =>
      rawCall({ op: 'register', pubkey: randPubHex(), name: '\u202E\u200B\uFEFF', user: 'owner', deviceClass: 'desktop', now: 1 }),
    ).toThrow('invalid');
    for (const badUser of ['', '*', 'a b', 'a\x1fb', 'a\x7fb', 'x'.repeat(129)]) {
      expect(() => rawCall({ op: 'register', pubkey: randPubHex(), name: 'Ok', user: badUser, deviceClass: 'desktop', now: 1 })).toThrow(
        'invalid',
      );
    }

    // SetPush validates device existence, mobile class, key, routingId, and enabled consistency.
    const desk = devices.register({ pubkey: randPubHex(), name: 'Desk', deviceClass: 'desktop' });
    expect(() => rawCall({ op: 'setPush', id: 'missing', enabled: false })).toThrow('not_found');
    expect(() => rawCall({ op: 'setPush', id: desk.id, pushPubkey: b64url, enabled: false })).toThrow('push_unavailable');
    expect(() => rawCall({ op: 'setPush', id: 'legacy1', pushPubkey: 'bad', enabled: false })).toThrow('invalid');
    expect(() => rawCall({ op: 'setPush', id: 'legacy1', routingId: 'rt_ok', enabled: false })).toThrow('invalid');
    expect(() => rawCall({ op: 'setPush', id: 'legacy1', pushPubkey: b64url, enabled: true })).toThrow('invalid');
    expect(() => rawCall({ op: 'setPush', id: 'legacy1', pushPubkey: b64url, routingId: 'bad/id', enabled: true })).toThrow('invalid');
    rawCall({ op: 'setPush', id: 'legacy1', pushPubkey: hex, routingId: 'rt_ok-1', enabled: true });
    withShared(path, (db) => {
      expect(db.get("SELECT push_pubkey, routing_id, push_enabled FROM paired_devices WHERE id = 'legacy1'")).toEqual({
        push_pubkey: b64url,
        routing_id: 'rt_ok-1',
        push_enabled: 1,
      });
    });
  });

  test('newer layout without devices v1 throws NewerError, while missing store_features throws database_unavailable', () => {
    const dir = tempDir('pair-schema-err-');
    const newerPath = join(dir, 'newer.db');
    withShared(newerPath, (db) => {
      db.exec('PRAGMA user_version = 99');
    });
    expect(() => PairedDevices.open(newerPath)).toThrow(NewerError);

    const corruptPath = join(dir, 'corrupt.db');
    withShared(corruptPath, (db) => {
      db.exec('DROP TABLE store_features');
    });
    expect(() => PairedDevices.open(corruptPath)).toThrow('database_unavailable');
  });
});
