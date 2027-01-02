import { afterEach, describe, expect, test } from 'bun:test';
import { SLUG } from '#shared/lib/brand.ts';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION } from '#shared/proto/hublink/hello.ts';
import { createMemoryTransportPair } from '#shared/proto/hublink/memory.ts';
import { openClientSession, type HublinkSession } from '#shared/proto/hublink/session.ts';
import type { DeviceClass } from '../access/index.ts';
import { sendHublinkRequest } from '#shared/proto/hublink/bridge.ts';
import { gpu, local, testHublink } from './testing.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** A hub of every feature over machines that never connect (local and m1),
 * behind a hublink server. */
function rig() {
  const link = testHublink({ specs: [local, gpu] });
  link.settings.set('plugins.collab.enabled', '', true);
  cleanups.push(link.mount());
  const { identity, devices, server } = link;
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
  return { pair, send };
}

describe('paired devices over hublink', () => {
  test("paired devices can manage Collaboration but cannot impersonate each other's sessions", async () => {
    const r = rig();
    const phone = await r.pair('Phone', 'mobile');
    const other = await r.pair('Other phone', 'desktop');

    // Machine offline: refused by the route, not the device class.
    const stop = await r.send(phone, 'POST', '/api/m/m1/hc/stop');
    expect(stop.status).not.toBe(403);
    expect((await r.send(phone, 'GET', '/api/p/collab/sessions')).status).toBe(200);

    const reg = await r.send(phone, 'POST', '/api/p/collab/sessions', {
      sessionId: 's_phone',
      nodeId: 'm1',
      workspaceId: 'ws',
      agentKind: 'claude',
      cwd: '/w',
    });
    expect(reg.status).toBe(200);
    expect((await r.send(phone, 'PUT', '/api/p/collab/workspaces/m1/ws', { mcpEnabled: true })).status).toBe(200);
    const whoami = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } };
    const text = (res: { json: Record<string, unknown> }) =>
      JSON.parse((res.json.result as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>;

    const own = await r.send(phone, 'POST', '/api/p/collab/mcp', whoami, { 'X-Collab-Session': 's_phone' });
    expect(text(own)).toMatchObject({ sessionId: 's_phone', nodeId: 'm1' });
    const theirs = await r.send(other, 'POST', '/api/p/collab/mcp', whoami, { 'X-Collab-Session': 's_phone' });
    expect(text(theirs)).toMatchObject({ error: 'session_principal_mismatch' });
    const forged = await r.send(other, 'POST', '/api/p/collab/mcp', whoami, { 'X-Collab-Session': 's_phone', 'X-Collab-Node': 'm1' });
    expect([forged.status, forged.error]).toEqual([403, 'node_identity_refused']);
  });
});
