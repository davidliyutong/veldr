// The app's signed helper and its machine archives have distinct identities.
// Exercise both through the desktop protocol with a busy agent on a disposable SSH machine.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { smokeDesktop, type DesktopChannel, type DesktopProbe } from '../../backend/scripts/desktop-smoke.ts';
import { inspectMacSigning } from '../../backend/scripts/release-verify.ts';
import { sha256File } from '../../backend/shared/host/checksum.ts';
import { dataDir, HUB_BIN } from '../../backend/shared/lib/brand.ts';
import { waitForResult } from '../../backend/shared/lib/wait.ts';
import { olderVersion, parseVersion } from '../../backend/shared/proto/agentproto/proto.ts';
import { BASE_SETTINGS } from '../harness/home.ts';
import { ALIAS, HOME, SSHMachine, sshUnavailable } from '../harness/sshd.ts';
import { waitFor } from '../harness/wait.ts';

type Request = Parameters<DesktopProbe>[1];
type Machine = { id: string; status: string; info?: { version?: string } };
type Host = { machine: string; pid: number; version: string; sessions?: { chat: string; sessionId: string; pid: number }[] };
type Chat = { id: string; sessionId: string; state: string };

function prepare(home: string, env: NodeJS.ProcessEnv, ssh = home) {
  const data = join(home, dataDir('dev'));
  mkdirSync(data, { mode: 0o700, recursive: true });
  const settings = { ...BASE_SETTINGS, 'machines.download': false, 'machines.transport': 'yamux' };
  writeFileSync(join(data, 'settings.json'), JSON.stringify(settings), { mode: 0o600 });
  if (home !== ssh) {
    // Each hub's generated SSH configuration includes its own HOME's config.
    // The fixture's identity file is an absolute path in the first home.
    mkdirSync(join(home, '.ssh'), { mode: 0o700 });
    copyFileSync(join(ssh, '.ssh', 'config'), join(home, '.ssh', 'config'));
    copyFileSync(join(ssh, dataDir('dev'), 'known_hosts'), join(data, 'known_hosts'));
  }
  env.PATH = ssh + ':/usr/bin:/bin';
}

async function app(path: string) {
  const dir = resolve(path);
  const signature = inspectMacSigning(dir);
  assert.deepEqual(signature.errors, []);
  const core = join(dir, 'Contents', 'Helpers', HUB_BIN);
  const machines = join(dir, 'Contents', 'Resources', 'machines');
  const version = execFileSync(core, ['version'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 20000,
    env: { HOME: '/var/empty', PATH: '/usr/bin:/bin' },
  })
    .trim()
    .split(/\s+/)
    .at(-1)!;
  assert.ok(parseVersion(version));
  const digest = await sha256File(core, { noFollow: true });
  return { core, machines, version, digest, signing: signature.signature };
}

async function connect(request: Request, version: string) {
  async function api<T>(path: string, body?: object): Promise<T> {
    const response = await request(body ? 'POST' : 'GET', '/api/' + path, body && Buffer.from(JSON.stringify(body)), [
      ['content-type', 'application/json'],
    ]);
    if (!response.ok) throw Error(path + ' returned ' + response.status + ' ' + ((await response.json()) as { error?: string }).error);
    return response.json() as Promise<T>;
  }
  await api('machines', { target: ALIAS, label: 'test' });
  const id = await waitFor(
    async () => (await api<Machine[]>('machines')).find((m) => m.id !== 'local' && m.status === 'ready' && m.info?.version === version)?.id,
    { what: 'desktop SSH machine on ' + version, timeout: 60000 },
  );
  const root = 'm/' + id + '/p/chat/';
  return {
    id,
    startCore: () => api('m/' + id + '/hc/start', {}),
    stateCore: () => api<{ running: boolean }>('m/' + id + '/hc'),
    host: async () => (await api<{ hosts: Host[] }>('p/chat/hosts?refresh=1')).hosts.find((h) => h.machine === id),
    create: async () => (await api<{ chat: Chat }>(root + 'new', { kind: 'kimi', cwd: HOME })).chat.id,
    chats: async () => (await api<{ chats: Chat[] }>(root + 'chats')).chats,
    upgrade: () => api(root + 'agents?refresh=1', {}),
  };
}

async function command(open: DesktopChannel, signal: AbortSignal, m: string, chat: string, cmd: object) {
  const ack = Promise.withResolvers<void>();
  const send = (frame: object) => channel.send(JSON.stringify(frame));
  const channel = open('/api/p/chat/ws', {
    open: () => send({ op: 'attach', sub: 's1', m, chat }),
    close: () => ack.reject(Error('chat closed')),
    message(raw) {
      if (typeof raw !== 'string') return;
      const msg = JSON.parse(raw);
      if (msg.error) ack.reject(Error(msg.error.code));
      else if (msg.t === 'attached') send({ op: 'command', id: 'c1', m, chat, cmd });
      else if (msg.t === 'ack' && msg.id === 'c1') ack.resolve();
    },
  });
  try {
    await waitForResult(ack.promise, signal);
  } finally {
    channel.close();
  }
}

const [from, to] = process.argv.slice(2);
assert.ok(from && to && process.platform === 'darwin', 'pass two unpacked macOS app paths');
assert.equal(sshUnavailable(), undefined);
const old = await app(from);
const next = await app(to);
assert.ok(olderVersion(old.version, next.version));
const before: DesktopProbe = async (home, request, signal, open) => {
  const sshd = await SSHMachine.start({ home, name: 'dev', bin: home });
  try {
    const hub = await connect(request, old.version);
    await hub.startCore();
    const chat = await hub.create();
    await command(open, signal, hub.id, chat, { op: 'prompt', clientId: 'before-upgrade', content: [{ type: 'text', text: 'hold' }] });
    const busy = await waitFor(async () => (await hub.chats()).find((c) => c.id === chat && c.sessionId && c.state === 'working'), {
      what: 'busy chat',
    });
    const host = await hub.host();
    const agent = host?.sessions?.find((s) => s.chat === chat);
    assert.ok(host && host.pid > 1 && agent && agent.pid > 1);
    assert.equal(host.version, old.version);
    const after: DesktopProbe = async (_, req, stop, channel) => {
      const newer = await connect(req, next.version);
      // No visible terminal or subscriber to start the core on behalf of the chat.
      assert.ok((await newer.stateCore()).running, 'the hidden terminal lost its core');
      await newer.upgrade();
      const current = await newer.host();
      assert.equal(current?.pid, host.pid);
      assert.equal(current?.sessions?.find((s) => s.chat === chat)?.pid, agent.pid);
      const active = (await newer.chats()).find((c) => c.id === chat);
      assert.equal(active?.sessionId, busy.sessionId);
      assert.equal(active?.state, 'working');
      await command(channel, stop, newer.id, chat, { op: 'cancel' });
      await waitFor(
        async () => {
          const replacement = await newer.host();
          return replacement?.version === next.version && replacement.pid > 1 && replacement.pid !== host.pid;
        },
        { what: 'replacement after idle', timeout: 30000, interval: 400 },
      );
      assert.equal((await newer.chats()).find((c) => c.id === chat)?.sessionId, busy.sessionId);
    };
    await smokeDesktop(next.core, next.machines, after, undefined, (dir, env) => prepare(dir, env, home));
  } finally {
    await sshd.remove();
  }
};
await smokeDesktop(old.core, old.machines, before, undefined, prepare);
const identity = ({ version, digest, signing }: typeof old) => ({ version, digest, signing });
console.log(JSON.stringify({ from: identity(old), to: identity(next), sameAgent: true, sameSession: true, deferred: true }));
