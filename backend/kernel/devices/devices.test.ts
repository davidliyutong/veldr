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
import {
  MAX_PAIRED_DEVICES,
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
    expect(access.levelOf({ user: 'owner' }, 'browser', [])).toBeUndefined();

    ensureOwnerRecovery(access);
    expect(access.getUser('owner')?.disabled).toBe(false);
    expect(access.levelOf({ user: 'owner' }, 'browser', [])).toBe('admin');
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
      guard: new Guard({ allowedOrigins: [], proxySecret: '', logger: discard }),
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
    const stop = hostRoutes(hub, { settings, keybindings: new Keybindings(''), identity, devices, sshLogin: false, web: null });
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
