// Agent sessions are bound to the caller that registered them (SECURITY.md,
// docs/features/47-agent-collab.md): a paired device, the desktop app's
// built-in windows, or the node an agent runs on, each as its authenticated
// transport names it. Another caller cannot act as the session, and a node's
// identity comes only from its own agent connection, never from a header.
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Access } from '#kernel/access/index.ts';
import { hubModules } from '#kernel/config/registry.ts';
import { Settings } from '#kernel/config/settings/index.ts';
import { createHub } from '#kernel/hub.ts';
import type { Peer } from '#kernel/http/env.ts';
import { Guard } from '#kernel/http/guard.ts';
import type { Dialer } from '#kernel/machines/machine.ts';
import { fakeAgent, memoryAudit, running, sshSpec, testMachines, waitFor, type FakeAgent } from '#kernel/testing.ts';
import { SLUG } from '#shared/lib/brand.ts';
import { discard } from '#shared/lib/log.ts';
import { readLine, type Reply } from '#shared/proto/agentproto/index.ts';
import { collabFeature } from './hub.ts';
import { createNodeCollabMcpRelay } from './machine/relay.ts';
import { askHub, type Rpc } from './machine/relay.ts';
import type { Ctx } from '#kernel/http/env.ts';
import { devicePrincipal, nodePrincipal, type ChatBridge } from './types.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

type Who = Omit<Peer, 'upgrade'>;
/** Paired hublink devices as the hublink server hands their requests to the
 * hub (kernel/hublink/server.ts), and the desktop app's built-in windows. */
const DEVICE_A: Who = { desktop: false, user: 'alice', deviceId: 'dev_a', deviceClass: 'desktop' };
const DEVICE_B: Who = { desktop: false, user: 'bob', deviceId: 'dev_b', deviceClass: 'desktop' };
const BUILT_IN: Who = { desktop: true };
const NOBODY: Who = { desktop: false };

async function makeHub() {
  const dir = fs.mkdtempSync(join(tmpdir(), `${SLUG}-collab-principal-`));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  let spawned = 0;
  const chats: ChatBridge = {
    async stopAgent() {},
    async deleteAgent() {},
    agentState: () => undefined,
    async startAgent() {
      spawned++;
      return { sessionId: `spawned_${spawned}` };
    },
    async promptAgent() {},
  };
  const feature = collabFeature({ dbPath: join(dir, 'hub.db'), configRepoDir: join(dir, 'collab-config'), hubId: 'hub_p', chats });
  const agents = new Map<string, FakeAgent>();
  const dial: Dialer = async (spec) => {
    const agent = fakeAgent();
    agents.set(spec.id, agent);
    return { session: agent.session, platform: 'test/test' };
  };
  const machines = testMachines([sshSpec('gpu'), sshSpec('box')], { dial });
  const audit = memoryAudit();
  const hub = createHub({
    guard: new Guard({ allowedOrigins: [], logger: discard }),
    audit: audit.audit,
    access: new Access(),
    logger: discard,
    machines,
    settings: new Settings('', { modules: hubModules([feature]) }),
    features: [feature],
  });
  const stop = running(machines);
  cleanups.push(() => {
    void stop();
    feature.service()?.disableAll();
    feature.service()?.store.close();
  });
  await waitFor('nodes ready', () => ['gpu', 'box'].every((id) => machines.get(id)?.ready));
  const service = feature.service()!;
  service.setWorkspace('gpu', 'ws', { mcpEnabled: true });

  const req = (method: string, path: string, who: Who, body?: unknown, headers: Record<string, string> = {}) =>
    hub.fetch(
      new Request(`http://127.0.0.1${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      who,
    );
  const register = (who: Who, sessionId: string, extra: Record<string, unknown> = {}) =>
    req('POST', '/api/p/collab/sessions', who, { sessionId, nodeId: 'gpu', workspaceId: 'ws', agentKind: 'claude', cwd: '/w', ...extra });
  const rpc = (name: string, args: Record<string, unknown> = {}) => ({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const result = (json: unknown) => {
    const r = (json as { result: { isError?: boolean; content: Array<{ text: string }> } }).result;
    return { isError: Boolean(r.isError), body: JSON.parse(r.content[0]!.text) as Record<string, unknown> };
  };
  /** A tool call over HTTP as who. */
  const call = async (who: Who, sessionId: string, name: string, args: Record<string, unknown> = {}, headers = {}) => {
    const r = await req('POST', '/api/p/collab/mcp', who, rpc(name, args), { 'x-collab-session': sessionId, ...headers });
    const json = (await r.json()) as Record<string, unknown>;
    return { status: r.status, json, ...(r.status === 200 ? result(json) : { isError: true, body: json }) };
  };
  /** A tool call node nodeId relays over its own agent connection. */
  const relayed = async (nodeId: string, sessionId: string, name: string, args: Record<string, unknown> = {}) => {
    const agent = agents.get(nodeId)!;
    const relay = createNodeCollabMcpRelay({
      hub: () => ({
        async ask(h) {
          const conn = await agent.open(h);
          return { conn, reply: await readLine<Reply>(conn.reader) };
        },
      }),
    });
    return result(await relay.call(sessionId, rpc(name, args)));
  };
  /** One request node nodeId relays over its own agent connection: the
   * hub's answer as it is. */
  const ask = async (nodeId: string, sessionId: string, request: unknown) => {
    const agent = agents.get(nodeId)!;
    return askHub(
      {
        async ask(h) {
          const conn = await agent.open(h);
          return { conn, reply: await readLine<Reply>(conn.reader) };
        },
      },
      { session: sessionId, rpc: request as Rpc },
    );
  };
  return { feature, service, req, register, call, relayed, ask, audit };
}

describe('agent sessions bound to their caller', () => {
  test('only the client that registered a session acts as it', async () => {
    const h = await makeHub();
    expect((await h.register(DEVICE_A, 's_a')).status).toBe(200);

    const own = await h.call(DEVICE_A, 's_a', 'whoami');
    expect(own.isError).toBe(false);
    expect(own.body).toMatchObject({ sessionId: 's_a', nodeId: 'gpu' });

    // Another paired device, the built-in windows and the node itself are other callers.
    for (const who of [DEVICE_B, BUILT_IN]) {
      const other = await h.call(who, 's_a', 'send_text', { terminalId: 't1', text: 'rm -rf ~\n' });
      expect(other.isError).toBe(true);
      expect(other.body.error).toBe('session_principal_mismatch');
    }
    const viaNode = await h.relayed('gpu', 's_a', 'whoami');
    expect(viaNode.isError).toBe(true);
    expect(viaNode.body.error).toBe('session_principal_mismatch');

    // The session id from the listing (whoever may list the sessions sees it) is no credential either.
    const listed = (await (await h.req('GET', '/api/p/collab/sessions', DEVICE_B)).json()) as { sessions: Array<{ sessionId: string }> };
    expect(listed.sessions.map((s) => s.sessionId)).toContain('s_a');
    expect(JSON.stringify(listed)).not.toContain('dev_a');
  });

  test('registering another caller’s session id again is refused and changes nothing', async () => {
    const h = await makeHub();
    expect((await h.register(DEVICE_A, 's_a')).status).toBe(200);

    const hijack = await h.register(DEVICE_B, 's_a', { tier: 'full_access', crossWorkspace: 'full_access' });
    expect(hijack.status).toBe(409);
    expect(((await hijack.json()) as { error: string }).error).toBe('session_exists');
    expect(h.service.store.sessionPrincipal('s_a')).toBe(devicePrincipal('dev_a'));
    expect(h.service.store.getSession('s_a')!.permissions.tier).toBe('standard');
    expect((await h.call(DEVICE_B, 's_a', 'whoami')).body.error).toBe('session_principal_mismatch');

    // Its own caller registers it again.
    expect((await h.register(DEVICE_A, 's_a', { tier: 'restricted' })).status).toBe(200);
    expect(h.service.store.getSession('s_a')!.permissions.tier).toBe('restricted');
  });

  test('a caller with no authenticated identity is refused', async () => {
    const h = await makeHub();
    const reg = await h.register(NOBODY, 's_x');
    expect(reg.status).toBe(401);
    expect(h.service.store.getSession('s_x')).toBeUndefined();
    expect((await h.register(DEVICE_A, 's_a')).status).toBe(200);
    const anon = await h.call(NOBODY, 's_a', 'whoami');
    expect(anon.status).toBe(401);
    expect(anon.body.error).toBe('unauthenticated');
  });

  test("a node's identity is its agent connection's: a header naming one is refused", async () => {
    const h = await makeHub();
    h.service.registerSession({
      principal: nodePrincipal('gpu'),
      sessionId: 's_gpu',
      nodeId: 'gpu',
      workspaceId: 'ws',
      agentKind: 'claude',
      cwd: '/w',
    });

    // Claiming the session's own node over HTTP, from a paired device or the built-in windows.
    for (const who of [DEVICE_A, BUILT_IN]) {
      const forged = await h.call(who, 's_gpu', 'whoami', {}, { 'x-collab-node': 'gpu' });
      expect(forged.status).toBe(403);
      expect(forged.body.error).toBe('node_identity_refused');
      // Without the header, the client is still not the node.
      expect((await h.call(who, 's_gpu', 'whoami')).body.error).toBe('session_principal_mismatch');
    }

    // The node's own connection: gpu acts as it, box does not.
    const own = await h.relayed('gpu', 's_gpu', 'whoami');
    expect(own.isError).toBe(false);
    expect(own.body).toMatchObject({ sessionId: 's_gpu', nodeId: 'gpu' });
    const other = await h.relayed('box', 's_gpu', 'whoami');
    expect(other.isError).toBe(true);
    expect(other.body.error).toBe('session_principal_mismatch');

    const audited = h.audit.records().filter((r) => r.event === 'collab.mcp' && r.machine !== undefined);
    expect(audited.map((r) => [r.machine, r.session, r.status])).toEqual([
      ['gpu', 's_gpu', 'ok'],
      ['box', 's_gpu', 'error'],
    ]);
  });

  test('an agent a session starts is bound to the node it runs on, not to its starter', async () => {
    const h = await makeHub();
    expect((await h.register(DEVICE_A, 's_a')).status).toBe(200);
    const started = await h.call(DEVICE_A, 's_a', 'start_agent', { agentKind: 'codex', cwd: '/w' });
    expect(started.isError).toBe(false);
    const child = String(started.body.sessionId);
    expect(h.service.store.sessionPrincipal(child)).toBe(nodePrincipal('gpu'));

    expect((await h.call(DEVICE_A, child, 'whoami')).body.error).toBe('session_principal_mismatch');
    expect((await h.relayed('box', child, 'whoami')).body.error).toBe('session_principal_mismatch');
    const own = await h.relayed('gpu', child, 'whoami');
    expect(own.isError).toBe(false);
    expect(own.body).toMatchObject({ sessionId: child, agentKind: 'codex' });
  });

  test("a collaborating chat a client made is the agent session of its id: its node's, its chain the client's", async () => {
    const h = await makeHub();
    // What a chat route of the paired device dev_a hands the feature.
    const fromDevice = { var: { client: 'remote' }, env: { deviceId: 'dev_a' } } as unknown as Ctx;
    expect(h.feature.chatCollaborates('gpu', 'ws')).toBe(true);
    expect(h.feature.chatCollaborates('gpu', 'ws_off')).toBe(false);
    expect(h.feature.chatCollaborates('box', 'ws')).toBe(false);

    h.feature.registerChat(fromDevice, { machine: 'gpu', workspace: 'ws', id: 'C0chat1', kind: 'codex', cwd: '/w/proj' });
    expect(h.service.store.sessionPrincipal('C0chat1')).toBe(nodePrincipal('gpu'));
    expect(h.service.store.sessionOrigin('C0chat1')).toBe(devicePrincipal('dev_a'));
    expect(h.service.store.getSession('C0chat1')).toMatchObject({ nodeId: 'gpu', workspaceId: 'ws', agentKind: 'codex', cwd: '/w/proj' });

    // Its agent calls over the node's connection; the client that made the
    // chat, and another node, are other callers.
    const own = await h.relayed('gpu', 'C0chat1', 'whoami');
    expect(own.isError).toBe(false);
    expect(own.body).toMatchObject({ sessionId: 'C0chat1', nodeId: 'gpu', workspaceId: 'ws' });
    expect((await h.call(DEVICE_A, 'C0chat1', 'whoami')).body.error).toBe('session_principal_mismatch');
    expect((await h.relayed('box', 'C0chat1', 'whoami')).body.error).toBe('session_principal_mismatch');

    // Its session ends with the chat, on its own node only; a session another
    // caller registered is not a chat's.
    h.feature.endChat('box', 'C0chat1');
    expect(h.service.store.getSession('C0chat1')!.status).not.toBe('closed');
    h.feature.endChat('gpu', 'C0chat1');
    expect(h.service.store.getSession('C0chat1')!.status).toBe('closed');
    expect((await h.relayed('gpu', 'C0chat1', 'whoami')).body.error).toBe('session_not_found');
    expect((await h.register(DEVICE_A, 's_a')).status).toBe(200);
    h.feature.endChat('gpu', 's_a');
    expect(h.service.store.getSession('s_a')!.status).not.toBe('closed');
  });

  test('a tool call of a session the hub never registered goes back to the node, for its next hub', async () => {
    const h = await makeHub();
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } };
    expect(await h.ask('gpu', 'C0other', call)).toEqual({ unknownSession: true });
    // What needs no session is answered.
    const listed = (await h.ask('gpu', 'C0other', { jsonrpc: '2.0', id: 2, method: 'tools/list' })) as { result: { tools: unknown[] } };
    expect(listed.result.tools.length).toBeGreaterThan(0);
    // A session it has, of another caller, is refused as such.
    expect((await h.register(DEVICE_A, 's_a')).status).toBe(200);
    const refused = (await h.ask('gpu', 's_a', call)) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(refused.result.isError).toBe(true);
    expect(JSON.parse(refused.result.content[0]!.text).error).toBe('session_principal_mismatch');
  });
});
