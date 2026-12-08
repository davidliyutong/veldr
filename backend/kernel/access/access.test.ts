import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openShared } from '#shared/store/index.ts';
import {
  Access,
  atLeast,
  DEFAULT_GRANTS,
  deviceClassAllows,
  levelAllows,
  MAX_PENDING_PAIR_REQUESTS,
  MOBILE_OPERATIONS_V1,
  normalizeTagSelector,
  OPERATIONS,
  PAIR_REQUEST_TTL_MS,
  sanitizeDeviceName,
  sanitizeRemote,
  VIEW_OPERATIONS,
  type ApprovedPairDevice,
  type Grant,
  type Operation,
} from './index.ts';
import { AccessStore, loadGrants } from './store.ts';

const dirs: string[] = [];
const temp = () => {
  const d = fs.mkdtempSync(join(tmpdir(), 'access-'));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

describe('levels', () => {
  test('are ordered view < operate < admin; none allows nothing', () => {
    expect(atLeast('admin', 'operate')).toBe(true);
    expect(atLeast('operate', 'operate')).toBe(true);
    expect(atLeast('view', 'operate')).toBe(false);
    expect(atLeast('view', 'view')).toBe(true);
    expect(atLeast(undefined, 'view')).toBe(false);
  });
});

describe('Access evaluation & tag selectors', () => {
  test('the default grant makes every user admin', () => {
    const a = new Access(DEFAULT_GRANTS);
    expect(a.levelOf({}, 'remote')).toBe('admin');
    expect(a.levelOf({ user: 'ann' }, 'remote')).toBe('admin');
  });

  test("the desktop app's windows are admin whatever the grants or disabled users", () => {
    const a = new Access([]);
    a.createUser({ id: 'ann', disabled: true });
    expect(a.levelOf({}, 'desktop')).toBe('admin');
    expect(a.levelOf({ user: 'ann' }, 'desktop')).toBe('admin');
    expect(new Access([{ subject: '*', tag: '*', level: 'view' }]).levelOf({}, 'desktop')).toBe('admin');
    expect(a.evaluate({ user: 'ann', client: 'desktop', requiredLevel: 'admin', operation: 'access' })).toEqual({
      allowed: true,
      level: 'admin',
    });
  });

  test('without a grant that applies a browser has no level', () => {
    expect(new Access([]).levelOf({ user: 'ann' }, 'remote')).toBeUndefined();
    expect(new Access([{ subject: 'bob', tag: '*', level: 'admin' }]).levelOf({ user: 'ann' }, 'remote')).toBeUndefined();
    expect(new Access([{ subject: 'ann', tag: '*', level: 'admin' }]).levelOf({}, 'remote')).toBeUndefined();
  });

  test('the highest level among the grants of the user and of every user on the tags applies', () => {
    const grants: Grant[] = [
      { subject: '*', tag: '*', level: 'view' },
      { subject: 'ann', tag: 'gpu', level: 'operate' },
      { subject: 'ann', tag: 'prod', level: 'admin' },
    ];
    const a = new Access(grants);
    expect(a.levelOf({ user: 'ann' }, 'remote')).toBe('view');
    expect(a.levelOf({ user: 'ann' }, 'remote', ['gpu'])).toBe('operate');
    expect(a.levelOf({ user: 'ann' }, 'remote', ['gpu', 'prod'])).toBe('admin');
    expect(a.levelOf({ user: 'bob' }, 'remote', ['gpu', 'prod'])).toBe('view');
  });

  test('multi-tag conjunction selectors require all listed tags and canonicalize tag order', () => {
    expect(normalizeTagSelector(' prod , gpu ')).toBe('gpu,prod');
    expect(normalizeTagSelector('gpu,gpu')).toBe('gpu');
    expect(normalizeTagSelector('*,gpu')).toBeNull();
    expect(normalizeTagSelector('   ')).toBeNull();

    const a = new Access([{ subject: '*', tag: '*', level: 'view' }]);
    const saved = a.setGrant({ subject: 'ann', tag: 'prod, gpu', level: 'operate' });
    expect(saved).toEqual({ subject: 'ann', tag: 'gpu,prod', level: 'operate' });

    expect(a.levelOf({ user: 'ann' }, 'remote', ['gpu'])).toBe('view');
    expect(a.levelOf({ user: 'ann' }, 'remote', ['prod'])).toBe('view');
    expect(a.levelOf({ user: 'ann' }, 'remote', ['gpu', 'prod'])).toBe('operate');
    expect(a.levelOf({ user: 'ann' }, 'remote', ['gpu', 'prod', 'us-east'])).toBe('operate');
    expect(a.levelOf({ user: 'bob' }, 'remote', ['gpu', 'prod'])).toBe('view');
  });

  test('implicit resource tags and custom resource tags evaluate across machines, workspaces and plugins', () => {
    const a = new Access([{ subject: '*', tag: '*', level: 'view' }]);
    a.setResourceTags('machine', 'gpu-1', ['gpu', 'prod']);
    a.setResourceTags('workspace', 'gpu-1/train', ['ml']);
    a.setResourceTags('plugin', 'git', ['vcs']);

    a.setGrant({ subject: 'ann', tag: 'gpu,prod', level: 'operate' });
    a.setGrant({ subject: 'ann', tag: 'ml', level: 'admin' });
    a.setGrant({ subject: 'ann', tag: 'plugin:git', level: 'operate' });
    a.setGrant({ subject: 'bob', tag: 'machine:*', level: 'operate' });

    const annCaps = a.capabilitiesFor({ user: 'ann' }, 'remote', {
      machineIds: ['local', 'gpu-1'],
      workspaceIds: ['gpu-1/train'],
      pluginIds: ['git', 'files'],
      requestedTags: ['gpu', 'prod'],
    });
    expect(annCaps.level).toBe('view');
    expect(annCaps.canAdmin).toBe(false);
    expect(annCaps.machines['local']).toEqual({ level: 'view', tags: [], canView: true, canOperate: false, canAdmin: false });
    expect(annCaps.machines['gpu-1']).toEqual({
      level: 'operate',
      tags: ['gpu', 'prod'],
      canView: true,
      canOperate: true,
      canAdmin: false,
    });
    expect(annCaps.workspaces['gpu-1/train']).toEqual({
      level: 'admin',
      tags: ['ml'],
      canView: true,
      canOperate: true,
      canAdmin: true,
    });
    // A plugin's capability names its operation category: a level of view
    // offers only viewOperations (git and files are not among them).
    expect(annCaps.plugins['git']).toEqual({
      level: 'operate',
      tags: ['vcs'],
      canView: true,
      canOperate: true,
      canAdmin: false,
      operation: 'git',
    });
    expect(annCaps.plugins['files']).toEqual({
      level: 'view',
      tags: [],
      canView: true,
      canOperate: false,
      canAdmin: false,
      operation: 'files',
    });
    expect(annCaps.viewOperations.sort()).toEqual(['attention', 'chat', 'hub', 'terminal']);
    expect(annCaps.tags).toEqual({
      requested: ['gpu', 'prod'],
      level: 'operate',
      canView: true,
      canOperate: true,
      canAdmin: false,
    });

    const bobCaps = a.capabilitiesFor({ user: 'bob' }, 'remote', { machineIds: ['local', 'gpu-1'] });
    expect(bobCaps.machines['local']?.canOperate).toBe(true);
    expect(bobCaps.machines['gpu-1']?.canOperate).toBe(true);
  });

  test('a grant of an unknown level is ignored', () => {
    expect(new Access([{ subject: '*', tag: '*', level: 'root' as never }]).levelOf({}, 'remote')).toBeUndefined();
  });

  test('hasNamedSubjects distinguishes wildcard-only from per-user grants and access_users', () => {
    expect(new Access(DEFAULT_GRANTS).hasNamedSubjects()).toBe(false);
    expect(new Access([{ subject: '*', tag: '*', level: 'view' }]).hasNamedSubjects()).toBe(false);
    expect(new Access([{ subject: 'ann', tag: '*', level: 'admin' }]).hasNamedSubjects()).toBe(true);

    const withUser = new Access([{ subject: '*', tag: '*', level: 'view' }]);
    withUser.createUser({ id: 'ann', defaultLevel: 'operate' });
    expect(withUser.hasNamedSubjects()).toBe(true);
  });
});

describe('access_users CRUD & live effect', () => {
  test('CRUD operations persist in SQLite and take effect immediately without restart', () => {
    const dbPath = join(temp(), 'hub.db');
    let now = 1_700_000_000_000;
    const access = Access.open(dbPath, { now: () => now });
    const events: Array<{ rev: number; kind: string }> = [];
    const off = access.onChange((ev) => events.push(ev));

    // Create user with defaultLevel operate and remove wildcard grant.
    const created = access.createUser({ id: 'alice', name: 'Alice Chen', defaultLevel: 'operate' });
    expect(created).toEqual({
      id: 'alice',
      name: 'Alice Chen',
      defaultLevel: 'operate',
      disabled: false,
      createdAt: now,
      updatedAt: now,
    });
    expect(() => access.createUser({ id: 'alice' })).toThrow('already exists');
    expect(() => access.createUser({ id: '*' })).toThrow('invalid user id');

    access.deleteGrant('*', '*');
    expect(access.levelOf({ user: 'alice' }, 'remote')).toBe('operate');
    expect(access.levelOf({ user: 'bob' }, 'remote')).toBeUndefined();

    // Update user to disabled -> immediately denied even if a wildcard grant exists!
    access.setGrant({ subject: '*', tag: '*', level: 'admin' });
    expect(access.levelOf({ user: 'alice' }, 'remote')).toBe('admin');

    now += 1000;
    const disabled = access.updateUser('alice', { disabled: true, name: 'Alice (Disabled)' });
    expect(disabled.disabled).toBe(true);
    expect(disabled.name).toBe('Alice (Disabled)');
    expect(disabled.updatedAt).toBe(now);
    expect(access.levelOf({ user: 'alice' }, 'remote')).toBeUndefined();
    expect(access.hasAnyGrant({ user: 'alice' }, 'remote')).toBe(false);
    expect(access.evaluate({ user: 'alice', requiredLevel: 'view' })).toEqual({
      allowed: false,
      level: undefined,
      reason: 'user_disabled',
    });

    // Re-enable -> immediate recovery.
    access.updateUser('alice', { disabled: false, defaultLevel: 'view' });
    access.deleteGrant('*', '*');
    expect(access.levelOf({ user: 'alice' }, 'remote')).toBe('view');

    // Add a tag grant for alice, then delete alice -> removes alice's grants atomically.
    access.setGrant({ subject: 'alice', tag: 'gpu', level: 'admin' });
    expect(access.levelOf({ user: 'alice' }, 'remote', ['gpu'])).toBe('admin');

    // Reopen from disk to confirm full persistence before delete.
    const reopened = Access.open(dbPath);
    expect(reopened.listUsers()).toHaveLength(1);
    expect(reopened.levelOf({ user: 'alice' }, 'remote', ['gpu'])).toBe('admin');

    access.deleteUser('alice');
    expect(access.getUser('alice')).toBeUndefined();
    expect(access.listGrants().filter((g) => g.subject === 'alice')).toEqual([]);
    expect(access.levelOf({ user: 'alice' }, 'remote', ['gpu'])).toBeUndefined();

    // External DB edit picked up by reload() immediately.
    const db = openShared(dbPath);
    db.run(`INSERT INTO access_grants (subject, tag, level) VALUES ('charlie', 'prod', 'operate')`);
    db.close();
    expect(access.levelOf({ user: 'charlie' }, 'remote', ['prod'])).toBeUndefined();
    access.reload();
    expect(access.levelOf({ user: 'charlie' }, 'remote', ['prod'])).toBe('operate');

    expect(events.map((e) => e.kind)).toEqual(['user', 'grant', 'grant', 'user', 'user', 'grant', 'grant', 'user', 'reload']);
    off();
  });
});

describe('device class policy (desktop vs mobile)', () => {
  test('desktop permits all operations while mobile restricts to v1 allowlist', () => {
    for (const op of OPERATIONS) {
      expect(deviceClassAllows('desktop', op)).toBe(true);
      expect(deviceClassAllows('mobile', op)).toBe(MOBILE_OPERATIONS_V1.has(op));
    }
    expect([...MOBILE_OPERATIONS_V1].sort()).toEqual(['attention', 'chat', 'hub', 'terminal']);
    // A request of no category is refused to mobile clients (fails closed).
    expect(deviceClassAllows('mobile', undefined)).toBe(false);
    expect(deviceClassAllows('desktop', undefined)).toBe(true);
  });

  test('evaluate combines user, deviceClass, resourceTags, requiredLevel and operation', () => {
    const a = new Access([
      { subject: 'alice', tag: 'gpu', level: 'operate' },
      { subject: 'admin', tag: '*', level: 'admin' },
    ]);

    // Mobile client with operate on gpu: chat & terminal allowed, files & vault denied.
    expect(
      a.evaluate({ user: 'alice', deviceClass: 'mobile', resourceTags: ['gpu'], requiredLevel: 'operate', operation: 'chat' }),
    ).toEqual({ allowed: true, level: 'operate' });
    expect(
      a.evaluate({ user: 'alice', deviceClass: 'mobile', resourceTags: ['gpu'], requiredLevel: 'operate', operation: 'terminal' }),
    ).toEqual({ allowed: true, level: 'operate' });
    expect(
      a.evaluate({ user: 'alice', deviceClass: 'mobile', resourceTags: ['gpu'], requiredLevel: 'view', operation: 'attention' }),
    ).toEqual({ allowed: true, level: 'operate' });
    expect(a.evaluate({ user: 'alice', deviceClass: 'mobile', resourceTags: ['gpu'], requiredLevel: 'view', operation: 'files' })).toEqual({
      allowed: false,
      level: 'operate',
      reason: 'device_class_denied',
    });
    expect(a.evaluate({ user: 'alice', deviceClass: 'mobile', resourceTags: ['gpu'], requiredLevel: 'view', operation: 'vault' })).toEqual({
      allowed: false,
      level: 'operate',
      reason: 'device_class_denied',
    });
    expect(a.evaluate({ user: 'alice', deviceClass: 'mobile', resourceTags: ['gpu'], requiredLevel: 'view', operation: 'vscode' })).toEqual(
      { allowed: false, level: 'operate', reason: 'device_class_denied' },
    );
    expect(a.evaluate({ user: 'alice', deviceClass: 'mobile', resourceTags: ['gpu'], requiredLevel: 'view', operation: 'gui' })).toEqual({
      allowed: false,
      level: 'operate',
      reason: 'device_class_denied',
    });
    expect(
      a.evaluate({ user: 'alice', deviceClass: 'mobile', resourceTags: ['gpu'], requiredLevel: 'view', operation: 'forward' }),
    ).toEqual({ allowed: false, level: 'operate', reason: 'device_class_denied' });

    // Even an admin user on mobile cannot perform admin-only hub management or excluded operations.
    expect(a.evaluate({ user: 'admin', deviceClass: 'mobile', requiredLevel: 'admin', operation: 'access' })).toEqual({
      allowed: false,
      level: 'admin',
      reason: 'device_class_denied',
    });
    expect(a.capabilitiesFor({ user: 'admin' }, 'remote', { deviceClass: 'mobile' }).canAdmin).toBe(false);

    // Same user on desktop is allowed.
    expect(a.evaluate({ user: 'admin', deviceClass: 'desktop', requiredLevel: 'admin', operation: 'access' })).toEqual({
      allowed: true,
      level: 'admin',
    });
    expect(
      a.evaluate({ user: 'alice', deviceClass: 'desktop', resourceTags: ['gpu'], requiredLevel: 'operate', operation: 'files' }),
    ).toEqual({ allowed: true, level: 'operate' });

    // Insufficient level vs no grant.
    expect(
      a.evaluate({ user: 'alice', deviceClass: 'desktop', resourceTags: ['gpu'], requiredLevel: 'admin', operation: 'files' }),
    ).toEqual({ allowed: false, level: 'operate', reason: 'insufficient_level' });
    expect(a.evaluate({ user: 'alice', deviceClass: 'desktop', resourceTags: ['prod'], requiredLevel: 'view', operation: 'chat' })).toEqual(
      { allowed: false, level: undefined, reason: 'no_grant' },
    );
  });
});

describe('level policy (an observer: view)', () => {
  // A level of view uses the hub's shell, the terminals, the agents' state
  // and the chats only; operate and admin every operation. A request of no
  // category is refused to view (fails closed).
  test('view is allowed exactly hub, attention, chat and terminal; operate and admin every operation', () => {
    expect([...VIEW_OPERATIONS].sort()).toEqual(['attention', 'chat', 'hub', 'terminal']);
    const a = new Access([
      { subject: 'vic', tag: '*', level: 'view' },
      { subject: 'olga', tag: '*', level: 'operate' },
      { subject: 'ada', tag: '*', level: 'admin' },
    ]);
    const ops: Array<Operation | undefined> = [...OPERATIONS, undefined];
    for (const op of ops) {
      const viewer = op !== undefined && VIEW_OPERATIONS.has(op);
      expect([op, levelAllows('view', op), levelAllows('operate', op), levelAllows('admin', op), levelAllows(undefined, op)]).toEqual([
        op,
        viewer,
        true,
        true,
        false,
      ]);
      expect([op, a.evaluate({ user: 'vic', requiredLevel: 'view', operation: op })]).toEqual([
        op,
        viewer ? { allowed: true, level: 'view' } : { allowed: false, level: 'view', reason: 'insufficient_level' },
      ]);
      for (const [user, level] of [
        ['olga', 'operate'],
        ['ada', 'admin'],
      ] as const) {
        expect([op, a.evaluate({ user, requiredLevel: 'operate', operation: op })]).toEqual([op, { allowed: true, level }]);
      }
      // The desktop app's own windows are admin whatever the grants.
      expect([op, a.evaluate({ user: 'vic', client: 'desktop', requiredLevel: 'view', operation: op })]).toEqual([
        op,
        { allowed: true, level: 'admin' },
      ]);
    }
  });
});

describe('names devices give themselves', () => {
  test('lose control and format characters (bidi overrides, isolates, zero-width), so they read as written', () => {
    expect(sanitizeDeviceName('Ann\u202Egnp.exe\u202C Laptop')).toBe('Anngnp.exe Laptop');
    expect(sanitizeDeviceName('\u2066Admin\u2069\u200B\uFEFF Phone\u0085\u0007')).toBe('Admin Phone');
    expect(sanitizeDeviceName('Pixel 9 \u{1F4F1}')).toBe('Pixel 9 \u{1F4F1}');
    expect(sanitizeRemote('\u202E1.2.3.4:5\u0000')).toBe('1.2.3.4:5');
  });
});

describe('pending pairing requests (cap 16, 24h TTL, approve/reject hooks)', () => {
  const pubkey = (i: number) => `pk_${String(i).padStart(2, '0')}_${'a'.repeat(40)}`;

  test('enforces 16-item cap, idempotent resubmission without TTL extension, and 24h TTL expiry', () => {
    const dbPath = join(temp(), 'pair.db');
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

  test('approve validates user, runs onPairApproved hook atomically, and reject deletes request', async () => {
    const dbPath = join(temp(), 'pair-approve.db');
    let now = 1_700_000_000_000;
    const approvedDevices: ApprovedPairDevice[] = [];
    const access = Access.open(dbPath, {
      now: () => now,
      onPairApproved: (d) => {
        approvedDevices.push(d);
      },
    });
    access.createUser({ id: 'alice', name: 'Alice', defaultLevel: 'operate' });
    access.createUser({ id: 'disabled-user', disabled: true });

    const req1 = access.submitPairRequest({ pubkey: pubkey(1), deviceName: 'MacBook', deviceClass: 'desktop' });
    const req2 = access.submitPairRequest({ pubkey: pubkey(2), deviceName: 'Phone', deviceClass: 'mobile' });

    // Unknown user or disabled user refused; pending request stays intact.
    await expect(access.approvePairRequest(req1.id, 'nobody')).rejects.toThrow('unknown user');
    await expect(access.approvePairRequest(req1.id, 'disabled-user')).rejects.toThrow('disabled');
    expect(access.listPendingPairRequests()).toHaveLength(2);

    // If hook throws (e.g. paired_devices at cap), pending request is preserved.
    await expect(
      access.approvePairRequest(req1.id, 'alice', () => {
        throw new Error('paired_devices full');
      }),
    ).rejects.toThrow('paired_devices full');
    expect(access.listPendingPairRequests()).toHaveLength(2);

    // Successful approve calls hook and removes pending request from memory and SQLite.
    now += 5000;
    const approved = await access.approvePairRequest(req1.id, 'alice');
    expect(approved).toEqual({
      requestId: req1.id,
      pubkey: pubkey(1),
      deviceName: 'MacBook',
      deviceClass: 'desktop',
      userId: 'alice',
      approvedAt: now,
      via: 'pair_request',
    });
    expect(approvedDevices).toEqual([approved]);
    expect(access.listPendingPairRequests().map((r) => r.id)).toEqual([req2.id]);

    // Reject deletes req2.
    access.rejectPairRequest(req2.id);
    expect(access.listPendingPairRequests()).toEqual([]);
    expect(() => access.rejectPairRequest(req2.id)).toThrow('not found');

    // Expired request cannot be approved.
    const req3 = access.submitPairRequest({ pubkey: pubkey(3), deviceName: 'Late', deviceClass: 'desktop' });
    now += PAIR_REQUEST_TTL_MS + 1;
    await expect(access.approvePairRequest(req3.id, 'alice')).rejects.toThrow('not found or expired');
  });

  test('approve rejects concurrent duplicate approval so onPairApproved runs at most once', async () => {
    const access = new Access();
    access.createUser({ id: 'alice', name: 'Alice', defaultLevel: 'operate' });
    const req = access.submitPairRequest({ pubkey: pubkey(10), deviceName: 'Mac', deviceClass: 'desktop' });

    let hookCalls = 0;
    let releaseHook!: () => void;
    const gate = new Promise<void>((r) => {
      releaseHook = r;
    });
    const slowHook = async () => {
      hookCalls++;
      await gate;
    };

    const first = access.approvePairRequest(req.id, 'alice', slowHook);
    const second = access.approvePairRequest(req.id, 'alice', slowHook);
    await expect(second).rejects.toThrow('already in progress');
    expect(() => access.rejectPairRequest(req.id)).toThrow('approval is in progress');

    releaseHook();
    const approved = await first;
    expect(approved.userId).toBe('alice');
    expect(hookCalls).toBe(1);
    expect(access.listPendingPairRequests()).toEqual([]);

    // Failed hook releases the in-flight lock so a subsequent approval can succeed.
    const req2 = access.submitPairRequest({ pubkey: pubkey(11), deviceName: 'RetryMac', deviceClass: 'desktop' });
    await expect(
      access.approvePairRequest(req2.id, 'alice', async () => {
        throw new Error('transient');
      }),
    ).rejects.toThrow('transient');
    const retried = await access.approvePairRequest(req2.id, 'alice');
    expect(retried.requestId).toBe(req2.id);
  });

  test('approve on a read-only newer database fails before invoking onPairApproved hook', async () => {
    const dbPath = join(temp(), 'pair-ro.db');
    const writable = Access.open(dbPath);
    writable.createUser({ id: 'alice', name: 'Alice', defaultLevel: 'operate' });
    const req = writable.submitPairRequest({ pubkey: pubkey(20), deviceName: 'Box', deviceClass: 'desktop' });

    const db = openShared(dbPath);
    db.run(`UPDATE store_features SET version = 9 WHERE feature = 'access'`);
    db.close();

    let hookCalls = 0;
    const ro = Access.open(dbPath, {
      onPairApproved: () => {
        hookCalls++;
      },
    });
    expect(ro.readOnly).toBe(true);
    await expect(ro.approvePairRequest(req.id, 'alice')).rejects.toThrow('read-only');
    expect(hookCalls).toBe(0);
    expect(ro.listPendingPairRequests()).toHaveLength(1);
  });
});

describe('loadGrants & SQLite migrations', () => {
  test('a new database holds the default grant, and keeps what is in it', () => {
    const p = join(temp(), 'hub.db');
    expect(loadGrants(p)).toEqual([...DEFAULT_GRANTS]);
    const db = openShared(p);
    db.run(`UPDATE access_grants SET level = 'view'`);
    db.run(`INSERT INTO access_grants (subject, tag, level) VALUES ('ann', 'gpu', 'operate'), ('bob', '*', 'root')`);
    db.close();
    expect(loadGrants(p)).toEqual([
      { subject: '*', tag: '*', level: 'view' },
      { subject: 'ann', tag: 'gpu', level: 'operate' },
    ]);
  });

  test('upgrades a v1 database with only access_grants cleanly to v2 preserving grants', () => {
    const p = join(temp(), 'v1.db');
    const db = openShared(p);
    db.migrate('access', [
      `CREATE TABLE access_grants (
        subject TEXT NOT NULL,
        tag TEXT NOT NULL,
        level TEXT NOT NULL,
        PRIMARY KEY (subject, tag)
      );
      INSERT INTO access_grants (subject, tag, level) VALUES ('ann', 'gpu', 'operate');`,
    ]);
    db.close();

    const access = Access.open(p);
    expect(access.listGrants()).toEqual([{ subject: 'ann', tag: 'gpu', level: 'operate' }]);
    access.createUser({ id: 'ann', name: 'Ann' });
    expect(access.listUsers().map((u) => u.id)).toEqual(['ann']);
  });

  test('grants a newer program migrated further are read and writes are refused', () => {
    const p = join(temp(), 'hub.db');
    loadGrants(p);
    const db = openShared(p);
    db.run(`UPDATE store_features SET version = 9 WHERE feature = 'access'`);
    db.close();
    expect(loadGrants(p)).toEqual([...DEFAULT_GRANTS]);

    const store = AccessStore.open(p);
    expect(store.readOnly).toBe(true);
    expect(store.loadSnapshot().grants).toEqual([...DEFAULT_GRANTS]);
    expect(() => store.createUser({ id: 'ann' })).toThrow('read-only');
  });
});
