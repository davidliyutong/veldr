// Exercise the real collaboration routes for desktop, paired and anonymous
// peers. Keep the node relay separate so its identity comes from the stream.
import { afterEach } from 'bun:test';
import { join } from 'node:path';
import { catalogModules } from '../../../../backend/kernel/config/registry.ts';
import { Settings } from '../../../../backend/kernel/config/settings/index.ts';
import { createHub } from '../../../../backend/kernel/hub.ts';
import type { Peer } from '../../../../backend/kernel/http/env.ts';
import { Guard } from '../../../../backend/kernel/http/guard.ts';
import type { Machines } from '../../../../backend/kernel/machines/manager.ts';
import {
  withDependencies,
  fakeAgent,
  localSpec,
  memoryAudit,
  running,
  sshSpec,
  testMachines,
  waitFor,
  type FakeAgent,
} from '../../../../backend/kernel/testing.ts';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { readLine, type Reply } from '../../../../backend/shared/proto/agentproto/index.ts';
import { collabPlugin, type CollabOptions } from '../index.ts';
import { askHub, type Rpc } from '../../machine/relay.ts';
import { DESKTOP_PRINCIPAL } from '../../shared/types.ts';

export type Who = Omit<Peer, 'upgrade'>;

export const pairedPeer = (user: string, deviceId: string, deviceClass: Who['deviceClass'] = 'desktop') =>
  ({ desktop: false, remote: '127.0.0.1', user, deviceId, deviceClass }) satisfies Who;

export const phone = pairedPeer('owner', 'dev_phone', 'mobile');

type Cleanup = () => void | Promise<void>;

export function cleanAfterEach() {
  const stack: Cleanup[] = [];
  afterEach(async () => {
    while (stack.length) await stack.pop()!();
  });
  return stack;
}

const rpc = (name: string, args: Record<string, unknown>): Rpc => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name, arguments: args },
});
function toolResult(raw: unknown) {
  const { result } = raw as { result: { isError?: boolean; content: Array<{ text: string }> } };
  return { isError: !!result.isError, body: JSON.parse(result.content[0]!.text) };
}

export async function collabHub(cleanups: Cleanup[], options: CollabOptions, machines?: Machines) {
  const dir = tempDir('collab-hub-');
  const configRepoDir = join(dir, 'collab-config');
  const feature = collabPlugin({ dbPath: join(dir, 'hub.db'), configRepoDir, ...options });
  const features = withDependencies([feature]);
  const settings = new Settings('', { catalog: catalogModules(features) });
  settings.set('plugins.collab.enabled', '', true);
  settings.set('plugins.chat.enabled', '', false);
  const audit = memoryAudit();
  const hub = createHub({
    guard: new Guard({ allowedOrigins: [], logger: discard }),
    audit: audit.audit,
    logger: discard,
    machines: machines ?? testMachines([localSpec('Local'), sshSpec('gpu', 'gpu-host', 'GPU Box')]),
    settings,
    catalog: features,
  });
  cleanups.push(async () => {
    await hub.plugins.shutdown(AbortSignal.timeout(2000));
    hub.presence.close();
  });
  await hub.ready;
  const service = feature.service()!;
  const req = (path: string, init: RequestInit = {}, peer: Who = { desktop: true }) =>
    hub.fetch(new Request('http://127.0.0.1' + path, init), { remote: '127.0.0.1', ...peer });
  const json = (method: string, path: string, who: Who, body?: unknown, headers: Record<string, string> = {}) =>
    req(path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }, who);
  const call = async (who: Who, sessionId: string, name: string, args: Record<string, unknown> = {}, headers = {}) => {
    const r = await json('POST', '/api/p/collab/mcp', who, rpc(name, args), { 'x-collab-session': sessionId, ...headers });
    const raw = await r.json();
    return { status: r.status, ...(r.status === 200 ? toolResult(raw) : { isError: true, body: raw }) };
  };
  const mcp = (sessionId: string, name: string, args?: Record<string, unknown>, peer: Who = { desktop: true }) =>
    call(peer, sessionId, name, args);
  return { hub, audit, feature, service, settings, configRepoDir, req, json, call, mcp };
}

export function registerLocal(
  service: Awaited<ReturnType<typeof collabHub>>['service'],
  sessionId: string,
  agentKind = 'claude',
  principal: string = DESKTOP_PRINCIPAL,
) {
  service.registerSession({ principal, sessionId, nodeId: 'local', workspaceId: 'ws1', agentKind, cwd: '/repo' });
}

export function relayNodes() {
  const agents = new Map<string, FakeAgent>();
  const ids = ['gpu', 'box'];
  const machines = testMachines(
    ids.map((id) => sshSpec(id)),
    {
      dial: async (spec) => {
        const agent = fakeAgent();
        agents.set(spec.id, agent);
        return { session: agent.session, platform: 'test/test' };
      },
    },
  );
  const node = (id: string) => ({
    async ask(h: Parameters<FakeAgent['open']>[0]) {
      const conn = await agents.get(id)!.open(h);
      return { conn, reply: await readLine<Reply>(conn.reader) };
    },
  });
  const ask = (id: string, session: string, request: unknown) => askHub(node(id), { session, rpc: request as Rpc });
  const relayed = async (id: string, session: string, name: string, args: Record<string, unknown> = {}) =>
    toolResult(await ask(id, session, rpc(name, args)));
  const start = (cleanups: Cleanup[]) => {
    cleanups.push(running(machines));
    return waitFor('nodes ready', () => ids.every((id) => machines.get(id)?.ready));
  };
  return { machines, start, ask, relayed };
}
