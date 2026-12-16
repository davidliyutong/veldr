// A workspace's collaboration as the user runs it
// (docs/features/47-agent-collab.md): whether each chat's agent has its
// collaboration server, as its node's relayed requests tell the hub;
// stopping a workspace's collaboration, which ends what it started there;
// removing it; and the managed config edited as files, a save making a
// version.
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { hubModules } from '../../../../backend/kernel/config/registry.ts';
import {
  Settings,
  defineModule,
  int as intSetting,
  number as numSetting,
  text as textSetting,
} from '../../../../backend/kernel/config/settings/index.ts';
import { createHub } from '../../../../backend/kernel/hub.ts';
import type { Peer } from '../../../../backend/kernel/http/env.ts';
import { Fail } from '../../../../backend/kernel/fail.ts';
import { Guard } from '../../../../backend/kernel/http/guard.ts';
import type { Dialer } from '../../../../backend/kernel/machines/machine.ts';
import { fakeAgent, memoryAudit, running, sshSpec, testMachines, waitFor, type FakeAgent } from '../../../../backend/kernel/testing.ts';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { readLine, type Reply } from '../../../../backend/shared/proto/agentproto/index.ts';
import { extended } from '../../../../backend/shared/testdata/extended.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { watchConfigFolders, type ConfigWatch } from '../configWatch.ts';
import { collabFeature, type CollabOptions } from '../index.ts';
import { askHub, relayToHubs, type Rpc } from '../../machine/relay.ts';
import { ManagedConfigRepo } from '../../shared/managedConfig.ts';
import { KNOWN_SESSION } from '../../protocol.ts';
import { DESKTOP_PRINCIPAL, nodePrincipal, type ChatBridge, type TerminalBridge } from '../../shared/types.ts';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

type Who = Omit<Peer, 'upgrade'>;
const BUILT_IN: Who = { desktop: true };

const GRACE_MS = 10;

async function makeHub(o: { watchConfig?: ConfigWatch; feature?: Partial<CollabOptions> } = {}) {
  const dir = tempDir('collab-setup-');
  const chats = new Map<string, { state: string }>();
  const calls: string[] = [];
  let follow: Parameters<NonNullable<ChatBridge['onStates']>>[0] | undefined;
  const bridge: ChatBridge = {
    async startAgent() {
      return { sessionId: 'unused' };
    },
    async promptAgent() {},
    async stopAgent(o) {
      if (o.sessionId === 'stuck') throw new Error('the chat host is away');
      calls.push(`stop ${o.sessionId}`);
      chats.set(o.sessionId, { state: 'closed' });
    },
    async stopManagedChats(o) {
      calls.push(`stopManaged ${o.nodeId}:${o.workspaceId ?? '*'}`);
      return [];
    },
    async deleteAgent() {},
    agentState: (_node, id) => chats.get(id),
    onStates: (fn) => {
      follow = fn;
      return () => (follow = undefined);
    },
  };
  const terminals: TerminalBridge = {
    list: async () => [],
    readScreen: async () => ({ text: '' }),
    sendText: async () => {},
    sendKeys: async () => {},
    spawn: async () => ({ terminalId: 't_new' }),
    close: async (_node, id) => void calls.push(`close ${id}`),
  };
  let t = 1_000_000;
  const feature = collabFeature({
    dbPath: join(dir, 'hub.db'),
    configRepoDir: join(dir, 'collab-config'),
    hubId: 'hub_s',
    chats: bridge,
    terminals,
    now: () => t,
    mcpAttachGraceMs: GRACE_MS,
    ...(o.watchConfig ? { watchConfig: o.watchConfig } : {}),
    ...o.feature,
  });
  const agents = new Map<string, FakeAgent>();
  const dial: Dialer = async (spec) => {
    const agent = fakeAgent();
    agents.set(spec.id, agent);
    return { session: agent.session, platform: 'test/test' };
  };
  const machines = testMachines([sshSpec('gpu')], { dial });
  const testChatModule = defineModule({
    sections: [{ id: 'chat', order: 1 }],
    settings: {
      'chat.contextWindowTokens': intSetting({
        owner: 'backend',
        default: 0,
        min: 0,
        max: 10_000_000,
        scope: 'machine',
        section: 'chat',
        order: 1,
      }),
      'chat.autoCompactRatio': numSetting({
        owner: 'backend',
        default: 0,
        min: 0,
        max: 0.99,
        scope: 'machine',
        section: 'chat',
        order: 2,
      }),
      'chat.globalInstructions': textSetting({ owner: 'backend', default: '', scope: 'machine', section: 'chat', order: 3 }),
      'purpose.chat.codex': textSetting({ owner: 'backend', default: 'codex/', scope: 'app', section: 'chat', order: 4 }),
      'purpose.chat.claude': textSetting({ owner: 'backend', default: 'claude/', scope: 'app', section: 'chat', order: 5 }),
      'chat.lastModel.codex': textSetting({ owner: 'backend', default: '', scope: 'app', section: 'chat', order: 6 }),
    },
  });
  const settings = new Settings('', {
    modules: [...hubModules([feature]), testChatModule],
  });
  const hub = createHub({
    guard: new Guard({ allowedOrigins: [], logger: discard }),
    audit: memoryAudit().audit,
    logger: discard,
    machines,
    settings,
    features: [feature],
  });
  // The hub's services (following the managed config's folders) run only
  // when a test follows them; the hub's end then ends the collaboration.
  const stop = o.watchConfig ? running(hub) : running(machines);
  cleanups.push(async () => {
    if (o.watchConfig) return stop();
    void stop();
    feature.service()?.disableAll();
    feature.service()?.dispose();
    feature.service()?.store.close();
  });
  await waitFor('the node', () => machines.get('gpu')?.ready === true);
  const service = feature.service()!;
  const told: Record<string, unknown>[] = [];
  const inner = (service as unknown as { broadcastFn: (d: Record<string, unknown>, m?: string) => void }).broadcastFn;
  (service as unknown as { broadcastFn: typeof inner }).broadcastFn = (d, m) => {
    told.push(d);
    inner(d, m);
  };
  service.setWorkspace('gpu', 'ws', { mcpEnabled: true });

  const req = (method: string, path: string, body?: unknown) =>
    hub.fetch(
      new Request(`http://127.0.0.1${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      BUILT_IN,
    );
  /** One request the node relays over its own agent connection. */
  const node = {
    async ask(h: Parameters<FakeAgent['open']>[0]) {
      const conn = await agents.get('gpu')!.open(h);
      return { conn, reply: await readLine<Reply>(conn.reader) };
    },
  };
  const relay = (sessionId: string, method: string, params?: unknown) =>
    askHub(node, { session: sessionId, rpc: { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) } as Rpc }) as Promise<Rpc>;
  /** A chat made in the workspace: its session registered as the chat
   * routes do, its state told by its machine. */
  const chat = (id: string, state: string, startedBy?: string) => {
    chats.set(id, { state });
    // start_agent binds the chat to its starter before its session is registered.
    if (startedBy) {
      service.store.bindObject({
        objectId: id,
        objectKind: 'agent',
        nodeId: 'gpu',
        workspaceId: 'ws',
        owner: 'agent',
        createdBySession: startedBy,
      });
    }
    service.registerSession({
      sessionId: id,
      principal: nodePrincipal('gpu'),
      nodeId: 'gpu',
      workspaceId: 'ws',
      agentKind: 'codex',
      cwd: '/w',
    });
  };
  const states = (o: { full?: boolean; stale?: boolean } = {}) =>
    follow!(
      'gpu',
      [...chats].map(([id, st]) => ({ id, state: st.state })),
      { full: o.full ?? false, stale: o.stale ?? false },
    );
  const view = (id: string) => service.agentViews().find((s) => s.sessionId === id);
  return { dir, service, settings, req, relay, node, chat, chats, states, view, calls, told, advance: (ms: number) => (t += ms) };
}

describe("whether a chat's agent has its collaboration server", () => {
  test('pending until its agent asks for its tools, injected then, pending again once the agent stopped', async () => {
    const h = await makeHub();
    h.chat('c1', 'starting');
    h.states();
    expect(h.view('c1')?.mcp).toEqual({ status: 'pending', reason: 'agent_starting' });

    // The agent lists its server's tools through its node: the hub that
    // has the session says so, and knows the agent has the server.
    const listed = await h.relay('c1', 'tools/list');
    expect((listed.result as { _meta: Record<string, unknown> })._meta[KNOWN_SESSION]).toBe(true);
    expect(h.view('c1')?.mcp).toMatchObject({ status: 'injected' });
    expect(h.told.findLast((d) => d.kind === 'session_updated')?.session).toMatchObject({ sessionId: 'c1', mcp: { status: 'injected' } });

    // Its agent ends (idle long, closed): the next start gets the server anew.
    h.chats.set('c1', { state: 'sleeping' });
    h.states();
    expect(h.view('c1')?.mcp).toEqual({ status: 'pending', reason: 'agent_not_running' });
    expect(h.told.findLast((d) => d.kind === 'agent_state')).toMatchObject({ sessionId: 'c1', mcp: { status: 'pending' } });
    h.chats.set('c1', { state: 'idle' });
    h.states();
    expect(h.view('c1')?.mcp).toEqual({ status: 'pending', reason: 'agent_starting' });
    // A tool call tells as much as a listing.
    await h.relay('c1', 'tools/call', { name: 'whoami', arguments: {} });
    expect(h.view('c1')?.mcp).toMatchObject({ status: 'injected' });
  });

  test('failed once its agent runs without having asked in time; a late request mends it', async () => {
    const h = await makeHub();
    h.chat('c1', 'idle');
    h.states();
    h.advance(GRACE_MS - 1);
    expect(h.view('c1')?.mcp?.status).toBe('pending');
    h.advance(1);
    expect(h.view('c1')?.mcp).toEqual({ status: 'failed', reason: 'not_attached' });
    // The pages are told when the time is up, without a request.
    await waitFor('the pages told', () =>
      h.told.some((d) => d.kind === 'session_updated' && (d.session as { mcp?: { status: string } }).mcp?.status === 'failed'),
    );
    await h.relay('c1', 'tools/list');
    expect(h.view('c1')?.mcp?.status).toBe('injected');
    // States the hub read before the machine went away say nothing of it.
    h.chats.set('c1', { state: 'sleeping' });
    h.states({ stale: true });
    expect(h.service.store.mcpAttachedAt('c1')).toBeGreaterThan(0);
  });

  test('an agent that asked before its chat was registered counts, and another hub’s session is told so', async () => {
    const h = await makeHub();
    // The chat host starts the agent before the hub's route registered the chat.
    const early = await h.relay('c_new', 'tools/list');
    expect((early.result as { _meta: Record<string, unknown> })._meta[KNOWN_SESSION]).toBe(false);
    h.chat('c_new', 'idle');
    h.states();
    expect(h.view('c_new')?.mcp?.status).toBe('injected');

    // A node of two hubs lists through the hub that has the session.
    h.chat('c2', 'idle');
    const stranger = {
      async ask() {
        throw new Error('away');
      },
    };
    const res = await relayToHubs([stranger, h.node], { session: 'c2', rpc: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    expect((res.result as { tools: unknown[] }).tools.length).toBeGreaterThan(0);
    expect(h.view('c2')?.mcp?.status).toBe('injected');
  });

  test('off while the workspace’s collaboration is off; no state for a session that is no chat', async () => {
    const h = await makeHub();
    h.chat('c1', 'idle');
    await h.relay('c1', 'tools/list');
    h.service.registerSession({
      sessionId: 'ext',
      principal: DESKTOP_PRINCIPAL,
      nodeId: 'gpu',
      workspaceId: 'ws',
      agentKind: 'claude',
      cwd: '/w',
    });
    expect(h.view('ext')?.mcp).toBeUndefined();
    h.told.length = 0;
    h.service.setWorkspace('gpu', 'ws', { mcpEnabled: false });
    expect(h.view('c1')?.mcp).toEqual({ status: 'off', reason: 'collab_mcp_disabled' });
    expect(h.told.some((d) => d.kind === 'session_updated' && (d.session as { sessionId: string }).sessionId === 'c1')).toBe(true);
    h.service.setWorkspace('gpu', 'ws', { mcpEnabled: true });
    expect(h.view('c1')?.mcp?.status).toBe('injected');
  });
});

describe("stopping and removing a workspace's collaboration", () => {
  test('stop turns it off and ends what agents started there, leaving the user’s chats', async () => {
    const h = await makeHub();
    h.chat('mine', 'working');
    h.chat('worker', 'working', 'mine');
    h.chat('done', 'closed', 'mine');
    h.service.store.bindObject({
      objectId: 't_agent',
      objectKind: 'terminal',
      nodeId: 'gpu',
      workspaceId: 'ws',
      owner: 'agent',
      createdBySession: 'mine',
    });
    h.service.store.bindObject({ objectId: 't_user', objectKind: 'terminal', nodeId: 'gpu', workspaceId: 'ws', owner: 'user' });
    h.service.store.setAgentStopped('worker', true);

    const r = await h.req('POST', '/api/p/collab/workspaces/gpu/ws/stop');
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({
      workspace: { mcpEnabled: false },
      stoppedAgents: ['worker'],
      closedTerminals: ['t_agent'],
      failed: [],
    });
    expect(h.calls.sort()).toEqual(['close t_agent', 'stop worker']);
    // It is the user who stopped the worker: no message resumes it.
    expect(h.service.store.agentStopped('worker')).toBe(false);
    expect(h.service.store.getObject('t_agent')).toBeUndefined();
    expect(h.service.store.getObject('t_user')).toBeDefined();
    // The workspace stays configured, off, and its calls are refused.
    expect(h.service.store.listWorkspaces()).toMatchObject([{ workspaceId: 'ws', mcpEnabled: false }]);
    const refused = (await h.relay('mine', 'tools/call', { name: 'whoami', arguments: {} })) as {
      result: { content: Array<{ text: string }> };
    };
    expect(JSON.parse(refused.result.content[0]!.text)).toMatchObject({ error: 'collab_mcp_disabled' });
  });

  test('remove stops it, ends its sessions and forgets its switches', async () => {
    const h = await makeHub();
    h.chat('mine', 'idle');
    h.chat('worker', 'idle', 'mine');
    h.service.setWorkspace('gpu', 'other', { mcpEnabled: true });
    const r = await h.req('DELETE', '/api/p/collab/workspaces/gpu/ws');
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({
      removed: true,
      stoppedAgents: ['worker'],
      endedSessions: expect.arrayContaining(['mine', 'worker']),
    });
    expect(h.service.store.listWorkspaces().map((w) => w.workspaceId)).toEqual(['other']);
    expect(h.service.agentViews()).toEqual([]);
    expect(h.told.findLast((d) => d.kind === 'workspace_removed')).toMatchObject({ nodeId: 'gpu', workspaceId: 'ws' });
    // Unset again, it has the defaults.
    expect(h.service.getWorkspace('gpu', 'ws')).toMatchObject({ explicit: false, mcpEnabled: false });
  });

  test('nothing is removed while an agent it started could not be stopped', async () => {
    const h = await makeHub();
    h.chat('mine', 'idle');
    h.chat('stuck', 'working', 'mine');
    const r = await h.req('DELETE', '/api/p/collab/workspaces/gpu/ws');
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ error: 'workspace_busy', detail: expect.stringContaining('agent stuck') });
    // Off, but still there with its sessions, for the user to end what is left.
    expect(h.service.store.listWorkspaces()).toMatchObject([{ workspaceId: 'ws', mcpEnabled: false }]);
    expect(h.view('stuck')).toBeDefined();
  });

  test('a machine the user removed takes its setups with it', async () => {
    const h = await makeHub();
    h.chat('mine', 'idle');
    h.service.setWorkspace('gpu', 'other', { mcpEnabled: true });
    h.service.setWorkspace('elsewhere', 'ws', { mcpEnabled: true });
    h.service.forgetNode('gpu');
    expect(h.service.store.listWorkspaces().map((w) => `${w.nodeId}/${w.workspaceId}`)).toEqual(['elsewhere/ws']);
    expect(h.service.agentViews()).toEqual([]);
    expect(h.told.filter((d) => d.kind === 'workspace_removed').map((d) => d.workspaceId)).toEqual(['other', 'ws']);
  });

  test('an invalid workspace is refused', async () => {
    const h = await makeHub();
    expect((await h.req('DELETE', '/api/p/collab/workspaces/gpu/bad%20id')).status).toBe(400);
  });
});

describe('the managed config edited as files', () => {
  const write = (dir: string, path: string, text: string) => {
    const abs = join(dir, 'collab-config', ...path.split('/'));
    fs.mkdirSync(join(abs, '..'), { recursive: true });
    fs.writeFileSync(abs, text);
  };
  const save = async (h: Awaited<ReturnType<typeof makeHub>>, body: Record<string, unknown> = {}) => {
    const r = await h.req('POST', '/api/p/collab/config/save', body);
    return { status: r.status, json: (await r.json()) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };

  extended('a save makes a version of the folders as they are, and none when nothing changed', async () => {
    const h = await makeHub();
    expect((await save(h)).json).toMatchObject({ status: 'unchanged' });
    write(h.dir, 'rules/safety.md', '# Be careful\n');
    write(h.dir, 'rules/.DS_Store', 'x');
    write(h.dir, 'notes.txt', 'outside the four folders');
    const shown = (await (await h.req('GET', '/api/p/collab/config')).json()) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(shown.working).toEqual({ files: [{ path: 'rules/safety.md', state: 'added' }], removed: [], problems: [], dirty: true });

    const first = await save(h);
    expect(first.json).toMatchObject({ status: 'published', release: { fileCount: 1, summary: 'rules/safety.md' } });
    expect(first.json.working).toMatchObject({ files: [{ path: 'rules/safety.md', state: 'same' }], dirty: false });
    // The file on disk is the one the user wrote: an editor showing it sees no change.
    expect(fs.readFileSync(join(h.dir, 'collab-config', 'rules', 'safety.md'), 'utf8')).toBe('# Be careful\n');
    expect(h.told.some((d) => d.kind === 'config_published')).toBe(true);
    expect((await save(h)).json).toMatchObject({ status: 'unchanged' });

    // A change and a removal make the next version.
    write(h.dir, 'skills/review/SKILL.md', 'Review.\n');
    fs.rmSync(join(h.dir, 'collab-config', 'rules', 'safety.md'));
    const second = await save(h, { summary: 'Skills instead of rules' });
    expect(second.json).toMatchObject({ status: 'published', release: { fileCount: 1, summary: 'Skills instead of rules' } });
    const files = await new ManagedConfigRepo(join(h.dir, 'collab-config')).readFiles('HEAD');
    expect(files.map((f) => f.path)).toEqual(['skills/review/SKILL.md']);
    const releases = ((await (await h.req('GET', '/api/p/collab/config')).json()) as Record<string, any>).releases; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(releases).toHaveLength(2);
  });

  extended('a file with a problem makes no version, and the answer says which and why', async () => {
    const h = await makeHub();
    write(h.dir, 'rules/ok.md', 'fine\n');
    await save(h);
    write(h.dir, 'mcp/tools.json', '{ not json');
    write(h.dir, 'mcp/notes.txt', 'x');
    write(h.dir, 'rules/keys.md', 'OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789\n');
    const bad = await save(h);
    expect(bad.status).toBe(200);
    expect(bad.json.status).toBe('invalid');
    expect(bad.json.working.dirty).toBe(false);
    const problems = bad.json.working.problems as Array<{ path: string; code: string; reason?: string; key?: string }>;
    // What is wrong and why, by codes the page says in its language; the
    // credential's field or variable by its name, never its value.
    expect(problems).toEqual(
      expect.arrayContaining([
        { path: 'mcp/notes.txt', code: 'invalid_config_path', reason: 'mcp_not_json' },
        { path: 'mcp/tools.json', code: 'invalid_mcp_json', reason: 'invalid_json' },
        { path: 'rules/keys.md', code: 'credentials_forbidden', reason: 'openai_or_anthropic_key' },
        { path: 'rules/keys.md', code: 'credentials_forbidden', reason: 'credential_assignment', key: 'OPENAI_API_KEY' },
      ]),
    );
    expect(problems.every((p) => !('detail' in p))).toBe(true);
    // No secret's value in what is told.
    expect(JSON.stringify(bad.json)).not.toContain('sk-proj-');
    expect(h.told.findLast((d) => d.kind === 'config_working')).toMatchObject({ working: { dirty: false } });
    expect(((await (await h.req('GET', '/api/p/collab/config')).json()) as Record<string, any>).releases).toHaveLength(1); // eslint-disable-line @typescript-eslint/no-explicit-any

    // Mended, the save goes through.
    fs.rmSync(join(h.dir, 'collab-config', 'mcp'), { recursive: true });
    write(h.dir, 'rules/keys.md', 'Keys come from the vault.\n');
    expect((await save(h)).json).toMatchObject({ status: 'published', release: { fileCount: 2 } });
  });

  extended('an executable MCP server saved is confirmed by its digest first', async () => {
    const h = await makeHub();
    write(h.dir, 'mcp/tools.json', JSON.stringify({ mcpServers: { lint: { command: 'npx', args: ['lint-mcp'] } } }));
    const asked = await save(h);
    expect(asked.status).toBe(409);
    expect(asked.json).toMatchObject({
      error: 'executable_mcp_confirmation_required',
      executableMcp: [{ serverName: 'lint', command: 'npx' }],
    });
    expect((await save(h, { confirmExecutableMcp: true, confirmationToken: 'cfm_wrong' })).status).toBe(409);
    const done = await save(h, { confirmExecutableMcp: true, confirmationToken: asked.json.confirmationToken });
    expect(done.json).toMatchObject({ status: 'published', release: { hasExecutableMcp: true, confirmed: true } });
  });

  extended('a new file is made for the editor, in the four folders only, never over another', async () => {
    const h = await makeHub();
    const made = await h.req('POST', '/api/p/collab/config/file', { path: 'mcp/tools.json' });
    expect(made.status).toBe(200);
    const body = (await made.json()) as { path: string; file: string };
    expect(body.file).toBe(join(h.dir, 'collab-config', 'mcp', 'tools.json'));
    expect(JSON.parse(fs.readFileSync(body.file, 'utf8'))).toEqual({ mcpServers: {} });
    expect((await h.req('POST', '/api/p/collab/config/file', { path: 'mcp/tools.json' })).status).toBe(409);
    expect((await h.req('POST', '/api/p/collab/config/file', { path: '../settings.json' })).status).toBe(400);
    expect((await h.req('POST', '/api/p/collab/config/file', { path: 'other/x.md' })).status).toBe(400);
    expect((await h.req('POST', '/api/p/collab/config/folders')).status).toBe(200);
    expect(fs.existsSync(join(h.dir, 'collab-config', 'skills'))).toBe(true);
  });

  extended('the hub makes a version as a file is saved, with no page open; one to confirm waits for a page', async () => {
    let changed: (() => void) | undefined;
    const h = await makeHub({
      watchConfig: (_dir, onChange) => {
        changed = onChange;
        return () => (changed = undefined);
      },
    });
    await waitFor('the folders followed', () => changed !== undefined);
    const shown = (await (await h.req('GET', '/api/p/collab/config')).json()) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(shown.autoVersion).toBe(true);

    write(h.dir, 'rules/safety.md', '# Be careful\n');
    changed!();
    await waitFor('a version', () => h.told.some((d) => d.kind === 'config_published'));
    expect(h.service.store.listConfigReleases()).toMatchObject([{ fileCount: 1, summary: 'rules/safety.md', publisher: '' }]);
    // Saved twice, or saved by a page too: one version, the others unchanged.
    changed!();
    expect(await h.service.configChanged()).toBe('unchanged');
    expect(h.service.store.listConfigReleases()).toHaveLength(1);

    // An executable MCP server waits for confirmation:
    // the pages are told so, and nothing is made.
    write(h.dir, 'mcp/tools.json', JSON.stringify({ mcpServers: { lint: { command: 'npx', args: ['lint-mcp'] } } }));
    h.told.length = 0;
    expect(await h.service.configChanged()).toBe('confirmation_required');
    expect(h.told.find((d) => d.kind === 'config_working')).toMatchObject({ confirm: true, working: { dirty: true } });
    expect(h.service.store.listConfigReleases()).toHaveLength(1);
  });

  extended(
    'the hub follows the folders on disk: a file saved makes a version',
    async () => {
      const h = await makeHub({ watchConfig: watchConfigFolders });
      write(h.dir, 'skills/review/SKILL.md', 'Review.\n');
      await waitFor('a version', () => h.service.store.listConfigReleases().length === 1, 15_000);
      // A folder made later is followed too.
      write(h.dir, 'agents/new/AGENT.md', 'An agent.\n');
      await waitFor('the next version', () => h.service.store.listConfigReleases().length === 2, 15_000);
    },
    45_000,
  );
});

describe('a version activated, then deactivated', () => {
  extended('a node stops injecting its version and keeps the versions; every page is told', async () => {
    const pushed: string[] = [];
    const h = await makeHub({
      feature: {
        pushConfigToNode: async (nodeId, bundle) => {
          pushed.push(`${nodeId} ${bundle.version}`);
          return { activeVersion: bundle.version, activePath: `/n/${bundle.version}`, retainedVersions: [bundle.version] };
        },
        deactivateOnNode: async (nodeId) => {
          if (nodeId === 'old') throw new Fail('outdated', 409, 'no such action');
          return { activeVersion: null, activePath: null, retainedVersions: ['v1'] };
        },
      },
    });
    fs.mkdirSync(join(h.dir, 'collab-config', 'rules'), { recursive: true });
    fs.writeFileSync(join(h.dir, 'collab-config', 'rules', 'a.md'), 'A.\n');
    const saved = (await (await h.req('POST', '/api/p/collab/config/save', {})).json()) as { release: { version: string } };
    expect((await h.req('POST', '/api/p/collab/config/activate', { nodeIds: ['gpu'] })).status).toBe(200);
    expect(pushed).toEqual([`gpu ${saved.release.version}`]);

    const r = await h.req('POST', '/api/p/collab/config/deactivate', { nodeIds: ['gpu'] });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({
      activations: [{ nodeId: 'gpu', activeVersion: null, activePath: null, retainedVersions: ['v1'] }],
    });
    expect(h.service.store.listNodeActivations()).toMatchObject([{ nodeId: 'gpu', activeVersion: null }]);
    expect(h.told.findLast((d) => d.kind === 'config_activated')).toMatchObject({ activation: { nodeId: 'gpu', activeVersion: null } });
    // A node of an earlier build cannot: said by its code.
    const old = await h.req('POST', '/api/p/collab/config/deactivate', { nodeIds: ['old'] });
    expect(old.status).toBe(409);
    expect(await old.json()).toMatchObject({ error: 'outdated' });
  });
});

describe('a version taken off the list', () => {
  extended(
    'only one no machine runs or keeps and not the newest; its commit stays',
    async () => {
      const h = await makeHub({
        feature: {
          pushConfigToNode: async (_nodeId, bundle) => ({
            activeVersion: bundle.version,
            activePath: `/n/${bundle.version}`,
            retainedVersions: [],
          }),
        },
      });
      const rule = (text: string) => {
        fs.mkdirSync(join(h.dir, 'collab-config', 'rules'), { recursive: true });
        fs.writeFileSync(join(h.dir, 'collab-config', 'rules', 'a.md'), text);
      };
      const save = async (text: string) => {
        rule(text);
        return (
          (await (await h.req('POST', '/api/p/collab/config/save', {})).json()) as { release: { version: string; commitSha: string } }
        ).release;
      };
      const v1 = await save('One.\n');
      const v2 = await save('Two.\n');
      expect((await h.req('POST', '/api/p/collab/config/activate', { nodeIds: ['gpu'], version: v2.version })).status).toBe(200);
      const v3 = await save('Three.\n');
      const del = (v: string) => h.req('DELETE', `/api/p/collab/config/releases/${encodeURIComponent(v)}`);
      // The newest, and the one gpu runs, stay.
      for (const v of [v3.version, v2.version]) {
        const r = await del(v);
        expect([r.status, ((await r.json()) as { error: string }).error]).toEqual([409, 'release_in_use']);
      }
      expect((await del('v404')).status).toBe(404);
      const r = await del(v1.version);
      expect([r.status, await r.json()]).toEqual([200, { removed: true }]);
      expect(
        h.service.store
          .listConfigReleases()
          .map((x) => x.version)
          .sort(),
      ).toEqual([v2.version, v3.version]);
      // Its commit is still in the repository.
      const kept = await new ManagedConfigRepo(join(h.dir, 'collab-config')).readFiles(v1.commitSha);
      expect(kept.map((f) => [f.path, f.content])).toEqual([['rules/a.md', 'One.\n']]);
    },
    30_000,
  );
});

describe('a message the user withdraws', () => {
  test('one still queued is withdrawn, its sender told; one delivered is not', async () => {
    const h = await makeHub();
    h.chat('a', 'idle');
    h.chat('b', 'working');
    const send = (body: string) =>
      h.service.store.sendMessage({
        chainId: 'chain_1',
        fromSessionId: 'a',
        fromWorkspaceKey: 'hub_s/gpu/ws',
        toSessionId: 'b',
        toWorkspaceKey: 'hub_s/gpu/ws',
        subject: 'Task',
        body,
      }).message;
    const queued = send('Run the tests');
    const r = await h.req('POST', `/api/p/collab/messages/${queued.id}/withdraw`);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ message: { id: queued.id, status: 'withdrawn' } });
    expect(h.told.findLast((d) => d.kind === 'message')).toMatchObject({ message: { id: queued.id, status: 'withdrawn' } });
    const again = await h.req('POST', `/api/p/collab/messages/${queued.id}/withdraw`);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: 'not_withdrawable' });
    expect((await h.req('POST', '/api/p/collab/messages/msg_nope/withdraw')).status).toBe(404);
  });
});

describe('managed config hub authority & harnessReports', () => {
  extended(
    'disabling workspace managedConfig or deactivating a node immediately stops running managed chats; GET /config exposes harnessReports',
    async () => {
      const h = await makeHub({
        feature: {
          pushConfigToNode: async (_n, b) => ({
            activeVersion: b.version,
            activePath: `/tmp/${b.version}`,
            retainedVersions: [b.version],
          }),
          deactivateOnNode: async () => ({
            activeVersion: null,
            activePath: null,
            retainedVersions: [],
          }),
        },
      });
      const pub = await h.req('POST', '/api/p/collab/config/publish', {
        files: [{ path: 'rules/style.md', content: '# Style\nBe concise.\n' }],
        summary: 'v1',
      });
      expect(pub.status).toBe(200);
      const ver = ((await pub.json()) as { release: { version: string } }).release.version;

      // Configure core harness settings + purpose.chat.<kind> models and verify
      // GET /config passes resolved models to compileHarnessPreview (not stuck at unknown_model_max_window).
      h.settings.set('chat.contextWindowTokens', '', 1_000_000);
      h.settings.set('chat.autoCompactRatio', '', 0.8);
      h.settings.set('purpose.chat.codex', '', 'codex/gpt-5.4');
      h.settings.set('purpose.chat.claude', '', 'claude/claude-opus-4-6');

      // GET /config includes harnessReports for every agent kind.
      const cfgRes = await h.req('GET', '/api/p/collab/config');
      expect(cfgRes.status).toBe(200);
      const cfgJson = (await cfgRes.json()) as {
        harnessReports: Record<string, Array<{ feature: string; status: string; detail?: string }>>;
      };
      expect(Object.keys(cfgJson.harnessReports)).toEqual(
        expect.arrayContaining(['claude', 'codex', 'agy', 'kimi', 'grok', 'opencode', 'gemini']),
      );
      expect(cfgJson.harnessReports.claude!.find((i) => i.feature === 'rules')?.status).toBe('native');
      expect(cfgJson.harnessReports.claude!.find((i) => i.feature === 'context_window')).toEqual({
        feature: 'context_window',
        status: 'native',
        detail: 'claude-opus-4-6[1m]',
      });
      expect(cfgJson.harnessReports.codex!.find((i) => i.feature === 'context_window')).toEqual({
        feature: 'context_window',
        status: 'native',
        detail: '1000000',
      });
      expect(cfgJson.harnessReports.codex!.find((i) => i.feature === 'auto_compact')).toEqual({
        feature: 'auto_compact',
        status: 'native',
        detail: '800000',
      });
      expect(cfgJson.harnessReports.agy!.find((i) => i.feature === 'rules')?.status).toBe('preamble_injected');

      // Before enabling workspace & activating node, managedConfigState fails closed.
      expect(h.service.managedConfigState('gpu', 'ws1')).toEqual({ enabled: false, version: '' });

      expect((await h.req('POST', '/api/p/collab/config/activate', { nodeIds: ['gpu'], version: ver })).status).toBe(200);
      expect(h.service.managedConfigState('gpu', 'ws1')).toEqual({ enabled: false, version: '' });

      expect((await h.req('PUT', '/api/p/collab/workspaces/gpu/ws1', { managedConfigEnabled: true })).status).toBe(200);
      expect(h.service.managedConfigState('gpu', 'ws1')).toEqual({ enabled: true, version: ver });

      // Turning Managed Config OFF stops running managed chats for (gpu, ws1) before replying!
      expect((await h.req('PUT', '/api/p/collab/workspaces/gpu/ws1', { managedConfigEnabled: false })).status).toBe(200);
      expect(h.service.managedConfigState('gpu', 'ws1')).toEqual({ enabled: false, version: '' });
      expect(h.calls).toContain('stopManaged gpu:ws1');

      // Deactivating the node stops all running managed chats on gpu!
      expect((await h.req('POST', '/api/p/collab/config/deactivate', { nodeIds: ['gpu'] })).status).toBe(200);
      expect(h.calls).toContain('stopManaged gpu:*');
    },
  );
});
