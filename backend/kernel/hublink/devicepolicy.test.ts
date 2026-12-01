// What paired devices reach over real hublink sessions (Noise IK against
// paired_devices, as hublink.test.ts sets them up), with every feature the
// hub composes: a mobile device gets only the mobile operation set (the
// shell, the attention inbox, chats, the terminal protocol), never the
// terminal core's or chat host's lifecycle, Collaboration or a route of no
// category, even as an admin; a desktop device's Collaboration session is its
// own (docs/features/08, docs/features/47, SECURITY.md).
import { afterEach, describe, expect, test } from 'bun:test';
import { SLUG } from '#shared/lib/brand.ts';
import { discard } from '#shared/lib/log.ts';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION } from '#shared/proto/hublink/hello.ts';
import { createMemoryTransportPair } from '#shared/proto/hublink/memory.ts';
import { openClientSession, type HublinkSession } from '#shared/proto/hublink/session.ts';
import { describedFeatures, hostRoutes } from '#hosts/common/compose.ts';
import { Access, type DeviceClass } from '../access/index.ts';
import { auditLog } from '../audit.ts';
import { Keybindings } from '../config/keybindings/index.ts';
import { hubModules } from '../config/registry.ts';
import { Settings } from '../config/settings/index.ts';
import { PairedDevices, ephemeralHubIdentity } from '../devices/index.ts';
import { createHub } from '../hub.ts';
import { Guard } from '../http/guard.ts';
import { Machines } from '../machines/manager.ts';
import { Registry } from '../machines/registry.ts';
import { HublinkServer, sendHublinkRequest } from './index.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** A hub of every feature over machines that never connect (local and m1),
 * behind a hublink server, where alice is admin everywhere. */
function rig() {
  const records: Array<Record<string, unknown>> = [];
  const audit = auditLog((line) => records.push(JSON.parse(line) as Record<string, unknown>));
  const access = new Access([{ subject: 'alice', tag: '*', level: 'admin' }]);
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
      specs: [
        { id: 'local', label: 'Local', kind: 'local', enabled: true },
        { id: 'm1', label: 'GPU Box', kind: 'ssh', target: 'gpu.example', enabled: true },
      ],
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
  const host = `${identity.hubId}.hub.${SLUG}.localhost`;

  /** A session of a device paired for alice with deviceClass. */
  const pair = async (name: string, deviceClass: DeviceClass) => {
    const kp = generateX25519KeyPair();
    devices.register({ pubkey: kp.publicKey, name, user: 'alice', deviceClass });
    const { client, server: end } = createMemoryTransportPair();
    const accepted = server.acceptTransport(end, { relayed: true });
    const session = await openClientSession(client, {
      hello: {
        proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
        api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
        caps: [],
        build: `${deviceClass}-test`,
      },
      staticKeyPair: kp,
      serverStaticPubKey: identity.staticKeyPair.publicKey,
    });
    await accepted;
    cleanups.push(() => session.close());
    return session;
  };

  const send = async (session: HublinkSession, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await sendHublinkRequest(session, {
      method,
      url: `https://${host}${path}`,
      headers: { Host: host, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // not JSON
    }
    return { status: res.status, error: typeof json.error === 'string' ? json.error : undefined, json };
  };
  return { pair, send, records };
}

/** What a phone may not do, and the category each is refused as. */
const REFUSED_TO_MOBILE: Array<[method: string, path: string, body: unknown, operation: string]> = [
  // The terminal core's status and lifecycle: a stop ends every program of it.
  ['POST', '/api/m/m1/hc/stop', undefined, 'machines'],
  ['POST', '/api/m/m1/hc/restart', undefined, 'machines'],
  ['POST', '/api/m/m1/hc/start', undefined, 'machines'],
  ['GET', '/api/m/m1/hc', undefined, 'machines'],
  ['GET', '/api/m/m1/privacy', undefined, 'machines'],
  // The chat host's lifecycle: a stop ends every chat's agent on the machine.
  ['POST', '/api/m/m1/p/chat/host/stop', {}, 'machines'],
  // Collaboration: its management and its MCP endpoint.
  ['GET', '/api/p/collab', undefined, 'collab'],
  ['GET', '/api/p/collab/sessions', undefined, 'collab'],
  ['POST', '/api/p/collab/sessions', { nodeId: 'm1', workspaceId: 'ws', agentKind: 'claude', cwd: '/w' }, 'collab'],
  ['PUT', '/api/p/collab/workspaces/m1/ws', { mcpEnabled: true, crossWorkspaceMode: 'full_access' }, 'collab'],
  ['PUT', '/api/p/collab/sessions/s1/permissions', { tier: 'full_access' }, 'collab'],
  ['POST', '/api/p/collab/approvals/a1', { decision: 'approve' }, 'collab'],
  ['POST', '/api/p/collab/config/publish', { files: [] }, 'collab'],
  ['POST', '/api/p/collab/config/activate', { nodeIds: ['m1'] }, 'collab'],
  ['POST', '/api/p/collab/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'collab'],
];

describe('paired devices over hublink', () => {
  test("a mobile device is refused the terminal core's and chat host's lifecycle, Collaboration and routes of no category", async () => {
    const r = rig();
    const phone = await r.pair('Phone', 'mobile');
    for (const [method, path, body] of REFUSED_TO_MOBILE) {
      const res = await r.send(phone, method, path, body);
      expect([method, path, res.status, res.error]).toEqual([method, path, 403, 'device_class_denied']);
    }
    // A path no route serves fails closed for it (a desktop gets its 404).
    expect((await r.send(phone, 'GET', '/api/p/unknownplugin/x')).error).toBe('device_class_denied');
    expect((await r.send(phone, 'POST', '/api/m/m1/unknown')).error).toBe('device_class_denied');

    const denied = r.records.filter((x) => x.event === 'denied.device_class');
    expect(denied.length).toBe(REFUSED_TO_MOBILE.length + 2);
    expect(denied.map((x) => x.operation)).toEqual([...REFUSED_TO_MOBILE.map((x) => x[3]), undefined, undefined]);
    expect(denied.every((x) => x.user === 'alice' && x.device_class === 'mobile')).toBe(true);

    // What it may do still passes the device check: the shell, chats, the terminal protocol.
    expect((await r.send(phone, 'GET', '/api/machines')).status).toBe(200);
    expect((await r.send(phone, 'GET', '/api/backend/config')).status).toBe(200);
    for (const [method, path] of [
      ['GET', '/api/v1/term'],
      ['GET', '/api/p/chat/states'],
      ['GET', '/api/m/m1/p/chat/chats'],
      ['GET', '/api/m/m1/p/agents/resolve'],
    ]) {
      expect([path, (await r.send(phone, method, path)).error]).not.toEqual([path, 'device_class_denied']);
    }
    const caps = await r.send(phone, 'GET', '/api/access/capabilities');
    expect(caps.status).toBe(200);
    expect(caps.json).toMatchObject({
      deviceClass: 'mobile',
      canAdmin: false,
      operations: expect.objectContaining({ hub: true, terminal: true, chat: true, attention: true, machines: false, collab: false }),
    });
  });

  test("the same user's desktop device passes the device check; its Collaboration session is its own", async () => {
    const r = rig();
    const laptop = await r.pair('Laptop', 'desktop');
    const other = await r.pair('Other laptop', 'desktop');

    // Machine offline: refused by the route, not the device class.
    const stop = await r.send(laptop, 'POST', '/api/m/m1/hc/stop');
    expect(stop.status).not.toBe(403);
    expect((await r.send(laptop, 'GET', '/api/p/collab/sessions')).status).toBe(200);

    const reg = await r.send(laptop, 'POST', '/api/p/collab/sessions', {
      sessionId: 's_laptop',
      nodeId: 'm1',
      workspaceId: 'ws',
      agentKind: 'claude',
      cwd: '/w',
    });
    expect(reg.status).toBe(200);
    expect((await r.send(laptop, 'PUT', '/api/p/collab/workspaces/m1/ws', { mcpEnabled: true })).status).toBe(200);
    const whoami = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } };
    const text = (res: { json: Record<string, unknown> }) =>
      JSON.parse((res.json.result as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>;

    const own = await r.send(laptop, 'POST', '/api/p/collab/mcp', whoami, { 'X-Collab-Session': 's_laptop' });
    expect(text(own)).toMatchObject({ sessionId: 's_laptop', nodeId: 'm1' });
    const theirs = await r.send(other, 'POST', '/api/p/collab/mcp', whoami, { 'X-Collab-Session': 's_laptop' });
    expect(text(theirs)).toMatchObject({ error: 'session_principal_mismatch' });
    const forged = await r.send(other, 'POST', '/api/p/collab/mcp', whoami, { 'X-Collab-Session': 's_laptop', 'X-Collab-Node': 'm1' });
    expect([forged.status, forged.error]).toEqual([403, 'node_identity_refused']);
  });
});
