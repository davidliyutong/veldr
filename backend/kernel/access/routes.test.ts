import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discard } from '#shared/lib/log.ts';
import { channelPair, CloseCode } from '../channel.ts';
import { Keybindings } from '../config/keybindings/index.ts';
import { Settings } from '../config/settings/index.ts';
import { createHub } from '../hub.ts';
import { Guard } from '../http/guard.ts';
import { defineFeature, type FeatureContext } from '../feature.ts';
import type { Peer } from '../http/env.ts';
import { checkGuarded, localSpec, memoryAudit, sshSpec, testHub, testMachines, waitFor } from '../testing.ts';
import { hostRoutes } from '#hosts/common/compose.ts';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { keyFingerprint, normalizePairingCode, PairingErrorCode } from '#shared/proto/hublink/pairing.ts';
import { PAIRING_OFFER_SCHEME, parsePairingOffer } from '#shared/proto/pairing/offer.ts';
import { ephemeralHubIdentity } from '../devices/index.ts';
import type { OfferEndpoints, RemoteStatus } from '../hublink/remote-types.ts';
import { Access, type ApprovedPairDevice, type DeviceClass, type Grant } from './index.ts';
import { accessRoutes } from './routes.ts';

const dirs: string[] = [];
const temp = () => {
  const d = fs.mkdtempSync(join(tmpdir(), 'access-routes-'));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

function setupAccessHub(
  opts: {
    grants?: readonly Grant[];
    dbPath?: string;
    now?: () => number;
    onPairApproved?: (d: ApprovedPairDevice) => void | Promise<void> | { deviceId: string };
    /** Where pairing offers say the hub is reached; absent: not published. */
    endpoints?: () => OfferEndpoints;
  } = {},
) {
  const audit = memoryAudit();
  const access = opts.dbPath
    ? Access.open(opts.dbPath, { now: opts.now, onPairApproved: opts.onPairApproved })
    : new Access(opts.grants ?? [{ subject: '*', tag: '*', level: 'admin' }], {
        now: opts.now,
        onPairApproved: opts.onPairApproved,
      });
  const machines = testMachines([localSpec(), sshSpec('gpu-1'), sshSpec('prod-1')]);
  /** The demo features' contexts, by id: what they tell the pages. */
  const plugins = new Map<string, FeatureContext>();
  const demo = defineFeature({
    id: 'files',
    toggle: false,
    setup(ctx) {
      plugins.set(ctx.id, ctx);
      ctx.machineApi.get('/read', (c) => c.json({ ok: true, machine: c.var.machine.id, level: c.var.level }));
      ctx.machineApi.post('/write', ctx.mutating('write'), (c) => c.json({ ok: true, machine: c.var.machine.id }));
    },
  });
  const chatDemo = defineFeature({
    id: 'chat',
    toggle: false,
    setup(ctx) {
      plugins.set(ctx.id, ctx);
      ctx.machineApi.get('/list', (c) => c.json({ ok: true, level: c.var.level }));
      ctx.machineApi.post('/send', ctx.mutating('send'), (c) => c.json({ ok: true }));
    },
  });
  // Plugins that only tell the pages things: of a machine (git, the agents'
  // attention) or of the hub's own (the whiteboards).
  const quiet = ['git', 'agents', 'whiteboard'].map((id) =>
    defineFeature({ id, toggle: false, setup: (ctx) => void plugins.set(ctx.id, ctx) }),
  );
  const hub = createHub({
    guard: new Guard({ allowedOrigins: ['https://ide.example.com'] }),
    audit: audit.audit,
    access,
    logger: discard,
    machines,
    settings: new Settings('', { modules: [] }),
    features: [demo, chatDemo, ...quiet],
  });
  const identity = ephemeralHubIdentity();
  const endpoints = opts.endpoints;
  const stop = hostRoutes(hub, {
    settings: new Settings('', { modules: [] }),
    keybindings: new Keybindings(''),
    sshLogin: true,
    pluginIds: ['files', 'chat', 'git'],
    identity,
    ...(endpoints ? { remote: { status: () => ({ hubId: identity.hubId }) as RemoteStatus, offerEndpoints: endpoints } } : {}),
  });
  const req = (
    method: string,
    path: string,
    r: {
      user?: string;
      peerUser?: string;
      headers?: Record<string, string>;
      deviceClass?: DeviceClass;
      desktop?: boolean;
      body?: unknown;
      origin?: string;
      upgrade?: Peer['upgrade'];
    } = {},
  ) => {
    const headers = new Headers({ Host: '127.0.0.1:7780', ...r.headers });
    if (r.origin) headers.set('Origin', r.origin);
    if (r.body !== undefined) headers.set('Content-Type', 'application/json');
    const request = new Request(`http://127.0.0.1:7780${path}`, {
      method,
      headers,
      body: r.body === undefined ? undefined : JSON.stringify(r.body),
    });
    return hub.fetch(request, {
      remote: r.desktop ? undefined : '127.0.0.1',
      desktop: r.desktop ?? false,
      user: r.peerUser ?? r.user,
      deviceClass: r.deviceClass,
      upgrade: r.upgrade,
    });
  };
  return { hub, access, audit, req, stop, identity, plugins };
}

describe('access REST routes & live authorization', () => {
  test('all mutating access routes are guarded against cross-origin and viewers', async () => {
    const rw = testHub({ features: [] });
    const viewer = testHub({ features: [], level: 'view' });
    const stop1 = accessRoutes(rw.hub.http, { access: rw.hub.http.options.access, pages: rw.hub.pages });
    const stop2 = accessRoutes(viewer.hub.http, { access: viewer.hub.http.options.access, pages: viewer.hub.pages });
    try {
      const { problems, checked } = await checkGuarded(rw, viewer, { machine: 'local' });
      expect(problems).toEqual([]);
      expect(checked.length).toBeGreaterThanOrEqual(8);
      expect(checked).toEqual(
        expect.arrayContaining([
          'POST /api/access/pair-codes',
          'POST /api/access/pair-codes/:cid/approve',
          'DELETE /api/access/pair-codes/:cid',
        ]),
      );
    } finally {
      stop1();
      stop2();
    }
  });

  test('non-admin users (view and operate) are refused admin endpoints while allowed /api/access/capabilities', async () => {
    const { req, stop } = setupAccessHub({
      grants: [
        { subject: 'viewer', tag: '*', level: 'view' },
        { subject: 'operator', tag: '*', level: 'operate' },
        { subject: 'boss', tag: '*', level: 'admin' },
      ],
    });
    try {
      for (const user of ['viewer', 'operator']) {
        expect((await req('GET', '/api/access', { user })).status).toBe(403);
        expect((await req('GET', '/api/access/users', { user })).status).toBe(403);
        expect((await req('GET', '/api/access/grants', { user })).status).toBe(403);
        expect((await req('GET', '/api/access/tags', { user })).status).toBe(403);
        expect((await req('GET', '/api/access/pair-requests', { user })).status).toBe(403);
        expect((await req('POST', '/api/access/users', { user, body: { id: 'x' } })).status).toBe(403);
        expect((await req('PUT', '/api/access/grants', { user, body: { subject: 'x', tag: '*', level: 'view' } })).status).toBe(403);
        expect((await req('PUT', '/api/access/tags', { user, body: { kind: 'machine', resourceId: 'local', tags: ['gpu'] } })).status).toBe(
          403,
        );

        const capRes = await req('GET', '/api/access/capabilities', { user });
        expect(capRes.status).toBe(200);
        const caps = (await capRes.json()) as { user: string; level: string; canAdmin: boolean };
        expect(caps.user).toBe(user);
        expect(caps.level).toBe(user === 'viewer' ? 'view' : 'operate');
        expect(caps.canAdmin).toBe(false);
      }

      const adminRes = await req('GET', '/api/access', { user: 'boss' });
      expect(adminRes.status).toBe(200);
      const desktopRes = await req('GET', '/api/access', { desktop: true });
      expect(desktopRes.status).toBe(200);
    } finally {
      stop();
    }
  });

  test('full CRUD lifecycle via HTTP takes effect immediately and records audit entries', async () => {
    const dbPath = join(temp(), 'routes.db');
    const approved: ApprovedPairDevice[] = [];
    const { req, access, audit, stop } = setupAccessHub({
      dbPath,
      onPairApproved: (d) => void approved.push(d),
    });
    try {
      // Remove wildcard admin grant and establish boss as admin.
      expect(
        (await req('POST', '/api/access/users', { desktop: true, body: { id: 'boss', name: 'Boss', defaultLevel: 'admin' } })).status,
      ).toBe(201);
      expect((await req('DELETE', '/api/access/grants?subject=*&tag=*', { desktop: true })).status).toBe(200);

      // Create alice with no default level, tag gpu-1 with ['gpu', 'prod'], grant alice operate on 'gpu,prod'.
      expect((await req('POST', '/api/access/users', { user: 'boss', body: { id: 'alice', name: 'Alice' } })).status).toBe(201);
      expect(
        (
          await req('PUT', '/api/access/tags', {
            user: 'boss',
            body: { kind: 'machine', resourceId: 'gpu-1', tags: ['gpu', 'prod'] },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await req('PUT', '/api/access/grants', {
            user: 'boss',
            body: { subject: 'alice', tag: 'prod, gpu', level: 'operate' },
          })
        ).status,
      ).toBe(200);

      // Immediate effect: alice can read & write gpu-1, is denied prod-1, and sees accurate capabilities!
      expect((await req('GET', '/api/m/gpu-1/p/files/read', { user: 'alice' })).status).toBe(200);
      expect((await req('POST', '/api/m/gpu-1/p/files/write', { user: 'alice' })).status).toBe(200);
      expect((await req('GET', '/api/m/prod-1/p/files/read', { user: 'alice' })).status).toBe(403);
      expect((await req('POST', '/api/m/prod-1/p/files/write', { user: 'alice' })).status).toBe(403);

      const capRes = await req('GET', '/api/access/capabilities?tags=gpu,prod', { user: 'alice' });
      expect(capRes.status).toBe(200);
      const caps = (await capRes.json()) as {
        level: string | null;
        machines: Record<string, { level: string | null; canOperate: boolean; tags: string[] }>;
        tags: { level: string | null; canOperate: boolean };
      };
      expect(caps.level).toBeNull();
      expect(caps.machines['gpu-1']).toMatchObject({ level: 'operate', canOperate: true, tags: ['gpu', 'prod'] });
      // A machine it holds no level on is none it knows of; one it names, it
      // is told it holds none on.
      expect(caps.machines['prod-1']).toBeUndefined();
      const named = (await (await req('GET', '/api/access/capabilities?machine=prod-1', { user: 'alice' })).json()) as typeof caps;
      expect(named.machines['prod-1']).toMatchObject({ level: null, canOperate: false, tags: [] });
      expect(caps.tags).toMatchObject({ level: 'operate', canOperate: true });

      // /api/config embeds capabilities for bootstrap.
      const cfgRes = await req('GET', '/api/config', { user: 'alice' });
      expect(cfgRes.status).toBe(200);
      const cfg = (await cfgRes.json()) as { user: string; device_class: string; capabilities: { machines: Record<string, unknown> } };
      expect(cfg.user).toBe('alice');
      expect(cfg.device_class).toBe('desktop');
      expect(cfg.capabilities.machines['gpu-1']).toBeDefined();

      // Disable alice -> immediately refused everywhere!
      expect((await req('PATCH', '/api/access/users/alice', { user: 'boss', body: { disabled: true } })).status).toBe(200);
      expect((await req('GET', '/api/m/gpu-1/p/files/read', { user: 'alice' })).status).toBe(403);
      expect((await req('GET', '/api/access/capabilities', { user: 'alice' })).status).toBe(403);

      // Re-enable alice and test pending pairing request approval & rejection via HTTP.
      expect((await req('PATCH', '/api/access/users/alice', { user: 'boss', body: { disabled: false } })).status).toBe(200);
      const pr1 = access.submitPairRequest({ pubkey: 'pk_device_01_' + 'x'.repeat(32), deviceName: 'Alice Mac', deviceClass: 'desktop' });
      const pr2 = access.submitPairRequest({ pubkey: 'pk_device_02_' + 'y'.repeat(32), deviceName: 'Stranger', deviceClass: 'mobile' });

      const listPr = await req('GET', '/api/access/pair-requests', { user: 'boss' });
      expect(listPr.status).toBe(200);
      expect(((await listPr.json()) as { requests: unknown[] }).requests).toHaveLength(2);

      const appRes = await req('POST', `/api/access/pair-requests/${pr1.id}/approve`, { user: 'boss', body: { user: 'alice' } });
      expect(appRes.status).toBe(200);
      expect(approved).toHaveLength(1);
      expect(approved[0].userId).toBe('alice');

      const rejRes = await req('DELETE', `/api/access/pair-requests/${pr2.id}`, { user: 'boss' });
      expect(rejRes.status).toBe(200);

      // Delete resource tags & delete user.
      expect((await req('DELETE', '/api/access/tags?kind=machine&resourceId=gpu-1&tag=prod', { user: 'boss' })).status).toBe(200);
      expect((await req('GET', '/api/m/gpu-1/p/files/read', { user: 'alice' })).status).toBe(403);
      expect((await req('DELETE', '/api/access/users/alice', { user: 'boss' })).status).toBe(200);

      // Check audit events recorded for every admin mutation & denial.
      const events = audit.records().map((r) => r.event);
      expect(events).toContain('access.user_create');
      expect(events).toContain('access.user_update');
      expect(events).toContain('access.user_delete');
      expect(events).toContain('access.grant_set');
      expect(events).toContain('access.grant_delete');
      expect(events).toContain('access.tags_set');
      expect(events).toContain('access.tags_delete');
      expect(events).toContain('access.pair_approve');
      expect(events).toContain('access.pair_reject');
      expect(events).toContain('denied.access');
    } finally {
      stop();
    }
  });

  test('deviceClass enforcement on HTTP routes blocks excluded operations on mobile and audits denied.device_class', async () => {
    const { req, audit, stop } = setupAccessHub({
      grants: [{ subject: 'alice', tag: '*', level: 'admin' }],
    });
    try {
      // Authenticated paired mobile session (Peer.user is authoritative; proxy headers are ignored).
      expect(
        (await req('GET', '/api/m/local/p/chat/list', { peerUser: 'alice', headers: { 'Remote-User': 'spoofed' }, deviceClass: 'mobile' }))
          .status,
      ).toBe(200);
      expect((await req('POST', '/api/m/local/p/chat/send', { peerUser: 'alice', deviceClass: 'mobile' })).status).toBe(200);

      const filesRes = await req('GET', '/api/m/local/p/files/read', { peerUser: 'alice', deviceClass: 'mobile' });
      expect(filesRes.status).toBe(403);
      expect(await filesRes.json()).toMatchObject({ error: 'device_class_denied' });

      const accessRes = await req('GET', '/api/access', { peerUser: 'alice', deviceClass: 'mobile' });
      expect(accessRes.status).toBe(403);
      expect(await accessRes.json()).toMatchObject({ error: 'device_class_denied' });
      // A phone neither issues pairing codes nor reads the hub's publishing, even as an admin.
      for (const [method, path] of [
        ['GET', '/api/access/pair-codes'],
        ['POST', '/api/access/pair-codes'],
        ['POST', '/api/access/pair-codes/x/approve'],
        ['GET', '/api/remote'],
      ] as const) {
        const res = await req(method, path, { peerUser: 'alice', deviceClass: 'mobile', body: { deviceClass: 'mobile' } });
        expect([path, res.status]).toEqual([path, 403]);
        expect(await res.json()).toMatchObject({ error: 'device_class_denied' });
      }

      const capRes = await req('GET', '/api/access/capabilities', { peerUser: 'alice', deviceClass: 'mobile' });
      expect(capRes.status).toBe(200);
      expect(await capRes.json()).toMatchObject({
        user: 'alice',
        deviceClass: 'mobile',
        canAdmin: false,
        operations: expect.objectContaining({ chat: true, terminal: true, attention: true, files: false, vault: false, access: false }),
      });

      const denied = audit.records().filter((r) => r.event === 'denied.device_class');
      expect(denied.length).toBe(6);
      expect(denied[0]).toMatchObject({ user: 'alice', device_class: 'mobile', operation: 'files' });
    } finally {
      stop();
    }
  });

  // A plugin's message on /ws reaches the pages whose caller may read what it
  // is of, as a request to the plugin's routes would be let through: of a
  // machine, its user's grants there; of the hub's own, the plugin's; on a
  // phone, only the categories a phone reaches (attention, chats). A grant
  // taken away stops them on the page already open.
  test("plugin messages on /ws by the page's grants and device class, live", async () => {
    const { req, access, plugins, stop } = setupAccessHub({
      grants: [
        { subject: 'boss', tag: '*', level: 'admin' },
        { subject: 'alice', tag: 'machine:local', level: 'operate' },
        { subject: 'alice', tag: 'machine:prod-1', level: 'view' },
        { subject: 'bob', tag: 'machine:gpu-1', level: 'operate' },
      ],
    });
    try {
      const open = async (user: string, deviceClass: DeviceClass) => {
        const got: Array<Record<string, unknown>> = [];
        let closed = false;
        const { a, b } = channelPair();
        const res = await req('GET', '/ws', {
          peerUser: user,
          deviceClass,
          upgrade: (opened) => {
            b.adopt(opened);
            return new Response(null);
          },
        });
        expect([user, res.status]).toEqual([user, 200]);
        a.adopt(() => ({
          message: (m) => void got.push(JSON.parse(m as string) as Record<string, unknown>),
          close: () => void (closed = true),
        }));
        // What the page heard of the plugins, as "plugin:machine".
        return { heard: () => got.filter((m) => m.t === 'plugin').map((m) => `${m.plugin}:${m.m}`), closed: () => closed };
      };
      const alice = await open('alice', 'desktop');
      const bob = await open('bob', 'desktop');
      const phone = await open('boss', 'mobile');
      const desk = await open('boss', 'desktop');
      const tell = () => {
        for (const [plugin, m] of [
          ['chat', 'local'],
          ['chat', 'gpu-1'],
          ['chat', 'prod-1'],
          ['git', 'local'],
          ['files', 'gpu-1'],
          ['agents', 'gpu-1'],
          ['whiteboard', ''],
          ['files', ''],
        ] as const)
          plugins.get(plugin)!.broadcast({ n: 1 }, m);
      };
      tell();
      await waitFor('the pages to hear', () => desk.heard().length === 8);
      expect(alice.heard()).toEqual(['chat:local', 'chat:prod-1', 'git:local']);
      expect(bob.heard()).toEqual(['chat:gpu-1', 'files:gpu-1', 'agents:gpu-1']);
      expect(phone.heard()).toEqual(['chat:local', 'chat:gpu-1', 'chat:prod-1', 'agents:gpu-1']);

      // Alice's grant on local goes; her page stays (she holds another) and
      // hears nothing more of local.
      expect((await req('DELETE', '/api/access/grants?subject=alice&tag=machine:local', { user: 'boss' })).status).toBe(200);
      tell();
      await waitFor('the pages to hear again', () => desk.heard().length === 16);
      expect([alice.closed(), alice.heard()]).toEqual([false, ['chat:local', 'chat:prod-1', 'git:local', 'chat:prod-1']]);
      // Bob's last one goes: his page closes.
      expect(access.listGrants().filter((g) => g.subject === 'bob')).toHaveLength(1);
      expect((await req('DELETE', '/api/access/grants?subject=bob&tag=machine:gpu-1', { user: 'boss' })).status).toBe(200);
      await waitFor("bob's page to close", () => bob.closed());
    } finally {
      stop();
    }
  });

  test('live grant downgrade updates open /ws page level and broadcasts {t: access}; disabling user closes /ws immediately', async () => {
    const { hub, access, req, stop } = setupAccessHub({
      grants: [
        { subject: 'boss', tag: '*', level: 'admin' },
        { subject: 'alice', tag: '*', level: 'operate' },
      ],
    });
    try {
      access.createUser({ id: 'alice', name: 'Alice' });
      const { a, b } = channelPair();
      const got: Array<Record<string, unknown>> = [];
      let closeCode: number | undefined;
      b.adopt(() => ({
        message: (m) => void got.push(JSON.parse(m as string) as Record<string, unknown>),
        close: (code) => {
          closeCode = code;
        },
      }));
      let capturedPageLevel: string | undefined;
      hub.pages.on('check', (p) => {
        capturedPageLevel = p.level;
      });
      a.adopt((ch) => hub.pages.connect(ch, { client: 'remote', level: 'operate', who: { user: 'alice' } }));

      b.send(JSON.stringify({ t: 'check' }));
      await waitFor('initial check', () => capturedPageLevel === 'operate');

      // Downgrade alice from operate to view -> immediate level update + {t: 'access'} push!
      expect((await req('PUT', '/api/access/grants', { user: 'boss', body: { subject: 'alice', tag: '*', level: 'view' } })).status).toBe(
        200,
      );
      await waitFor('access push', () => got.some((m) => m.t === 'access' && m.level === 'view'));

      b.send(JSON.stringify({ t: 'check' }));
      await waitFor('downgraded level', () => capturedPageLevel === 'view');

      // Disable alice -> open /ws channel closed immediately with PolicyViolation (1008)!
      expect((await req('PATCH', '/api/access/users/alice', { user: 'boss', body: { disabled: true } })).status).toBe(200);
      await waitFor('ws closed', () => closeCode !== undefined);
      expect(closeCode).toBe(CloseCode.PolicyViolation);
    } finally {
      stop();
    }
  });

  test('pairing codes: issued with an offer only where the hub is published, claimed, approved, and pushed on /ws', async () => {
    let endpoints: OfferEndpoints = {};
    const { hub, access, audit, req, stop, identity } = setupAccessHub({
      grants: [{ subject: '*', tag: '*', level: 'admin' }],
      onPairApproved: () => ({ deviceId: 'dev-1' }),
      endpoints: () => endpoints,
    });
    try {
      const got: Array<Record<string, unknown>> = [];
      const { a, b } = channelPair();
      b.adopt(() => ({ message: (m) => void got.push(JSON.parse(m as string) as Record<string, unknown>), close: () => {} }));
      a.adopt((ch) => hub.pages.connect(ch, { client: 'remote', level: 'admin', who: { user: 'boss' } }));

      // Nothing published: no code. SSH alone: a desktop code, never a phone's.
      const issue = (deviceClass: DeviceClass, user?: string) =>
        req('POST', '/api/access/pair-codes', { desktop: true, body: { deviceClass, ...(user ? { user } : {}) } });
      expect(await (await issue('desktop')).json()).toMatchObject({ error: PairingErrorCode.RemoteNotPublished });
      endpoints = { ssh: { user: 'ann', host: 'hub.example', instance: 'dev', bin: '/opt/veldr/veldr' } };
      const phone = await issue('mobile');
      expect(phone.status).toBe(409);
      expect(await phone.json()).toMatchObject({ error: PairingErrorCode.RemoteNotPublished });
      expect(access.pairCodes.list()).toEqual([]);
      expect((await issue('desktop', 'nobody')).status).toBe(404);

      const pin = 'sha256/' + Buffer.alloc(32, 7).toString('base64');
      endpoints = { wss: [{ url: 'wss://hub.example:8443/hublink', pin }], ...endpoints };
      const res = await issue('mobile');
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        rev: number;
        code: { id: string; state: string; user: string; issuedBy: string };
        secret: string;
        offer: string;
        level: string | null;
        defaultGrant: boolean;
      };
      expect(body.code).toMatchObject({ state: 'waiting', user: 'owner', issuedBy: 'desktop' });
      expect(body.level).toBe('admin');
      expect(body.defaultGrant).toBe(true);
      const offer = parsePairingOffer(body.offer, Date.now());
      expect(offer).toMatchObject({
        hub: identity.hubId,
        key: Buffer.from(identity.staticKeyPair.publicKey).toString('base64url'),
        code: normalizePairingCode(body.secret),
        cls: 'mobile',
        wss: [{ url: 'wss://hub.example:8443/hublink', pin }],
      });
      // A phone gets no SSH target; the offer's text form is what the QR code holds.
      expect(offer.ssh).toBeUndefined();
      expect(body.offer).toStartWith(PAIRING_OFFER_SCHEME);
      expect(body).not.toHaveProperty('link');
      await waitFor('pair_code push', () => got.some((m) => m.t === 'access' && m.kind === 'pair_code'));

      const listed = (await (await req('GET', '/api/access/pair-codes', { desktop: true })).json()) as {
        codes: unknown[];
        limits: { max: number; ttlMs: number };
      };
      expect(listed.codes).toHaveLength(1);
      expect(listed.limits).toMatchObject({ max: 4, ttlMs: 5 * 60_000 });

      const cid = body.code.id;
      expect((await req('POST', `/api/access/pair-codes/${cid}/approve`, { desktop: true })).status).toBe(409);
      const kp = generateX25519KeyPair();
      access.claimPairCode({
        code: body.secret,
        pubkey: Buffer.from(kp.publicKey).toString('hex'),
        deviceName: 'Phone',
        deviceClass: 'mobile',
        transport: 'wss',
        limitKey: '192.0.2.1',
      });
      const one = (await (await req('GET', `/api/access/pair-codes/${cid}`, { desktop: true })).json()) as {
        code: { claim: { fingerprint: string } };
      };
      expect(one.code.claim.fingerprint).toBe(keyFingerprint(kp.publicKey));
      const approved = await req('POST', `/api/access/pair-codes/${cid}/approve`, { desktop: true });
      expect(approved.status).toBe(200);
      expect(await approved.json()).toMatchObject({
        approved: { deviceId: 'dev-1', userId: 'owner', via: 'pair_code' },
        code: { state: 'approved' },
      });
      expect((await req('DELETE', `/api/access/pair-codes/${cid}`, { desktop: true })).status).toBe(404);

      const second = (await (await issue('desktop')).json()) as { code: { id: string }; offer: string };
      expect(parsePairingOffer(second.offer, Date.now()).ssh).toEqual({
        user: 'ann',
        host: 'hub.example',
        instance: 'dev',
        bin: '/opt/veldr/veldr',
      });
      const cancelled = await req('DELETE', `/api/access/pair-codes/${second.code.id}`, { desktop: true });
      expect(await cancelled.json()).toMatchObject({ code: { state: 'cancelled' } });

      const events = audit.records().map((r) => r.event);
      for (const e of ['access.pair_code_issue', 'access.pair_code_approve', 'access.pair_code_cancel']) expect(events).toContain(e);
      // The code itself is never audited.
      expect(JSON.stringify(audit.records())).not.toContain(normalizePairingCode(body.secret));
    } finally {
      stop();
    }
  });
});
