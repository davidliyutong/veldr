import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { withShared } from '#shared/store/index.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { Access, MAX_PENDING_PAIR_REQUESTS, PAIR_REQUEST_TTL_MS, sanitizeDeviceName, sanitizeRemote } from './index.ts';

describe('names devices give themselves', () => {
  test('lose control and format characters (bidi overrides, isolates, zero-width), so they read as written', () => {
    expect(sanitizeDeviceName('Ann\u202Egnp.exe\u202C Laptop')).toBe('Anngnp.exe Laptop');
    expect(sanitizeDeviceName('\u2066Admin\u2069\u200B\uFEFF Phone\u0085\u0007')).toBe('Admin Phone');
    expect(sanitizeDeviceName('Pixel 9 \u{1F4F1}')).toBe('Pixel 9 \u{1F4F1}');
    expect(sanitizeRemote('\u202E1.2.3.4:5\u0000')).toBe('1.2.3.4:5');
  });
});

describe('pending pairing requests', () => {
  const pubkey = (i: number) => i.toString(16).padStart(64, '0');

  test('enforces 16-item cap, idempotent resubmission without TTL extension, and 24h TTL expiry', () => {
    const dbPath = join(tempDir('pair-'), 'pair.db');
    let now = 1_700_000_000_000;
    const access = Access.open(dbPath, { now: () => now });

    const created: string[] = [];
    for (let i = 0; i < MAX_PENDING_PAIR_REQUESTS; i++) {
      const req = access.submitPairRequest({
        pubkey: pubkey(i),
        deviceName: `Laptop ${i}`,
        deviceClass: i % 2 === 0 ? 'desktop' : 'mobile',
        remote: `10.0.0.${i + 1}`,
      });
      created.push(req.id);
      expect(req.expiresAt).toBe(now + PAIR_REQUEST_TTL_MS);
    }
    expect(access.listPendingPairRequests()).toHaveLength(16);

    // 17th distinct device is rejected with pair_requests_full (429).
    expect(() =>
      access.submitPairRequest({
        pubkey: pubkey(99),
        deviceName: 'Overflow Device',
        deviceClass: 'desktop',
      }),
    ).toThrow('at most 16 pending pairing requests');

    // Re-submitting with an existing pubkey updates deviceName without taking a new slot or extending expiresAt.
    const originalExpires = access.listPendingPairRequests()[0].expiresAt;
    now += 60 * 60 * 1000; // +1 hour
    const updated = access.submitPairRequest({
      pubkey: pubkey(0),
      deviceName: 'Renamed Laptop 0',
      deviceClass: 'desktop',
    });
    expect(updated.id).toBe(created[0]);
    expect(updated.deviceName).toBe('Renamed Laptop 0');
    expect(updated.expiresAt).toBe(originalExpires);
    expect(access.listPendingPairRequests()).toHaveLength(16);

    // Advance past 24h TTL -> all 16 expire and are pruned automatically; new submission succeeds!
    now = originalExpires + 1;
    expect(access.listPendingPairRequests()).toEqual([]);
    const fresh = access.submitPairRequest({
      pubkey: pubkey(99),
      deviceName: 'Fresh Device',
      deviceClass: 'mobile',
    });
    expect(fresh.deviceClass).toBe('mobile');
    expect(fresh.expiresAt).toBe(now + PAIR_REQUEST_TTL_MS);

    // Verify persistence across reopen.
    const reopened = Access.open(dbPath, { now: () => now });
    expect(reopened.listPendingPairRequests()).toEqual([fresh]);
  });

  test('approval, rejection and expiry each consume a pending request once', () => {
    const dbPath = join(tempDir('pair-'), 'pair-approve.db');
    let now = 1_700_000_000_000;
    const access = Access.open(dbPath, { now: () => now });
    const req1 = access.submitPairRequest({ pubkey: pubkey(1), deviceName: 'MacBook', deviceClass: 'desktop' });
    const req2 = access.submitPairRequest({ pubkey: pubkey(2), deviceName: 'Phone', deviceClass: 'mobile' });

    // A failed dequeue must not leave a key usable in memory or after restart.
    withShared(dbPath, (db) => {
      db.exec(
        "CREATE TRIGGER block_consumption BEFORE DELETE ON access_pending_pair_requests BEGIN SELECT RAISE(ABORT, 'dequeue failed'); END;",
      );
      expect(() => access.approvePairRequest(req1.id)).toThrow('database_unavailable');
      expect(access.listPendingPairRequests().map((r) => r.id)).toContain(req1.id);
      expect(access.devices.size).toBe(0);
      expect(Access.open(dbPath, { now: () => now }).devices.size).toBe(0);
      db.exec('DROP TRIGGER block_consumption');
    });
    now += 5000;
    const approved = access.approvePairRequest(req1.id);
    expect(approved).toMatchObject({ requestId: req1.id, userId: 'owner', approvedAt: now, via: 'pair_request' });
    expect(Access.open(dbPath, { now: () => now }).devices.get(approved.deviceId)?.pubkey).toBe(req1.pubkey);
    expect(() => access.approvePairRequest(req1.id)).toThrow('not found');
    expect(access.listPendingPairRequests().map((r) => r.id)).toEqual([req2.id]);

    // Reject deletes req2.
    access.rejectPairRequest(req2.id);
    expect(access.listPendingPairRequests()).toEqual([]);
    expect(() => access.rejectPairRequest(req2.id)).toThrow('not found');

    // Expired request cannot be approved.
    const req3 = access.submitPairRequest({ pubkey: pubkey(3), deviceName: 'Late', deviceClass: 'desktop' });
    now += PAIR_REQUEST_TTL_MS + 1;
    expect(() => access.approvePairRequest(req3.id)).toThrow('not found or expired');
  });

  test('an access upgrade protects pending requests on both live and reopened stores', () => {
    const dbPath = join(tempDir('pair-'), 'pair-ro.db');
    let now = 1_700_000_000_000;
    const live = Access.open(dbPath, { now: () => now });
    const req = live.submitPairRequest({ pubkey: pubkey(20), deviceName: 'Box', deviceClass: 'desktop' });
    withShared(dbPath, (db) => {
      db.run("UPDATE store_features SET version = 9 WHERE feature = 'access'");
      for (const access of [live, Access.open(dbPath, { now: () => now })]) {
        expect(access.readOnly).toBe(true);
        expect(() => access.approvePairRequest(req.id)).toThrow('read-only');
        expect(() => access.rejectPairRequest(req.id)).toThrow('read-only');
        expect(access.listPendingPairRequests()).toEqual([req]);
      }
      // Device-only writes are still possible. A registration which also
      // consumes a request must check access on its own transaction handle.
      const input = { pubkey: req.pubkey, name: req.deviceName };
      expect(() => live.devices.registerConsumingPending(input)).toThrow('read-only');
      expect(live.devices.size).toBe(0);
      expect(db.all('SELECT id FROM paired_devices')).toEqual([]);
      expect(live.devices.register({ ...input, pubkey: pubkey(21) }).name).toBe('Box');

      now = req.expiresAt;
      expect(live.listPendingPairRequests()).toEqual([]);
      expect(() => live.submitPairRequest(req)).toThrow('read-only');
      expect(db.all('SELECT id FROM access_pending_pair_requests')).toEqual([{ id: req.id }]);
    });
  });

  test('listPendingPairRequests is read-only and does not take a write lock or delete expired rows', () => {
    const dbPath = join(tempDir('pair-'), 'pair-read.db');
    let now = 1_700_000_000_000;
    const access = Access.open(dbPath, { now: () => now });
    const req = access.submitPairRequest({ pubkey: pubkey(30), deviceName: 'Reader', deviceClass: 'desktop' });
    now = req.expiresAt + 1;

    // Hold a shared handle open so openShared reuses the connection without
    // re-running PRAGMA journal_mode = WAL, and hold an external write lock:
    // listPendingPairRequests must neither take a write lock nor delete rows.
    withShared(dbPath, () => {
      const writer = new DatabaseSync(dbPath, { timeout: 100 });
      try {
        writer.exec('BEGIN IMMEDIATE');
        expect(access.listPendingPairRequests()).toEqual([]);
        expect(writer.prepare('SELECT id FROM access_pending_pair_requests').all()).toEqual([{ id: req.id }]);
      } finally {
        writer.exec('ROLLBACK');
        writer.close();
      }
    });

    // The next durable submission prunes the expired row.
    const fresh = access.submitPairRequest({ pubkey: pubkey(31), deviceName: 'Fresh', deviceClass: 'mobile' });
    withShared(dbPath, (db) => {
      expect(db.all('SELECT id FROM access_pending_pair_requests')).toEqual([{ id: fresh.id }]);
    });
  });

  test('approvePairRequest uses a single timestamp without clock drift and approvePairCode tolerates expired or absent pending rows', () => {
    const dbPath = join(tempDir('pair-atomic-'), 'pair-atomic.db');
    let tick = 1_700_000_000_000;
    // Ticking clock: every call to now() advances by 1000ms.
    const access = Access.open(dbPath, { now: () => (tick += 1000) });

    const req = access.submitPairRequest({ pubkey: pubkey(40), deviceName: 'Atomic', deviceClass: 'desktop' });
    const approved = access.approvePairRequest(req.id);
    const saved = access.devices.get(approved.deviceId)!;
    // Single timestamp across expiry check, device creation, lastSeen, and approvedAt.
    expect(approved.approvedAt).toBe(saved.createdAt);
    expect(approved.approvedAt).toBe(saved.lastSeen);
    expect(access.listPendingPairRequests()).toEqual([]);

    // Persistent approvePairCode: consumes matching pending request atomically.
    const events: string[] = [];
    access.onChange((ev) => events.push(ev.kind));
    const pkWithPending = pubkey(41);
    access.submitPairRequest({ pubkey: pkWithPending, deviceName: 'Phone Pending', deviceClass: 'mobile' });
    const issued1 = access.issuePairCode({ deviceClass: 'mobile', issuer: 'admin' });
    access.claimPairCode({
      code: issued1.secret,
      pubkey: pkWithPending,
      deviceName: 'Phone Code',
      deviceClass: 'mobile',
      transport: 'wss',
      limitKey: '127.0.0.1',
    });
    events.length = 0;
    const res1 = access.approvePairCode(issued1.view.id);
    expect(res1.approved.pubkey).toBe(pkWithPending);
    expect(access.listPendingPairRequests()).toEqual([]);
    expect(events).toContain('pair_request');

    // Persistent approvePairCode: when pending row expired right before approval,
    // registration STILL succeeds (no 404 expiry race) and cleans up the stale row.
    const pkExpiredPending = pubkey(42);
    const expReq = access.submitPairRequest({ pubkey: pkExpiredPending, deviceName: 'Stale', deviceClass: 'mobile' });
    withShared(dbPath, (db) => {
      db.run('UPDATE access_pending_pair_requests SET expires_at = 1 WHERE id = ?', expReq.id);
    });
    const issued2 = access.issuePairCode({ deviceClass: 'mobile', issuer: 'admin' });
    access.claimPairCode({
      code: issued2.secret,
      pubkey: pkExpiredPending,
      deviceName: 'Fresh Phone',
      deviceClass: 'mobile',
      transport: 'wss',
      limitKey: '127.0.0.1',
    });
    const res2 = access.approvePairCode(issued2.view.id);
    expect(res2.approved.pubkey).toBe(pkExpiredPending);
    withShared(dbPath, (db) => {
      expect(db.all('SELECT id FROM access_pending_pair_requests WHERE id = ?', expReq.id)).toEqual([]);
    });

    // Persistent approvePairCode with no pending request does not emit a spurious pair_request event.
    const pkNoPending = pubkey(43);
    const issued3 = access.issuePairCode({ deviceClass: 'mobile', issuer: 'admin' });
    access.claimPairCode({
      code: issued3.secret,
      pubkey: pkNoPending,
      deviceName: 'Clean Phone',
      deviceClass: 'mobile',
      transport: 'wss',
      limitKey: '127.0.0.1',
    });
    events.length = 0;
    const res3 = access.approvePairCode(issued3.view.id);
    expect(res3.approved.pubkey).toBe(pkNoPending);
    expect(events).not.toContain('pair_request');
  });
});
