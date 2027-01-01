import { CLAUDE_SDK } from '../../../../../backend/shared/artifacts/pins/claude-sdk.ts';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { extended } from '../../../../../backend/shared/testdata/extended.ts';
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test';
import { chatSpec } from '../../../../../backend/shared/agents/kinds.ts';
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import { testHosts, eventually, text, Client } from './testing.ts';
import { chatHostCommand } from '../../../../../backend/hosts/machine/chathost.ts';
import { chatAdapters } from '../../../../../backend/hosts/machine/features.ts';
import { detectHostRuntime } from '../../host/host.ts';
import { tempDir } from '../../../../../backend/shared/testdata/tempdir.ts';
import { mkdirSync } from 'node:fs';

setDefaultTimeout(30_000);

const { create: createHost, cleanup } = testHosts();
afterEach(cleanup);

test('the host has every adapter; a kind without a chat is refused, the host goes on', async () => {
  const h = createHost();
  h.o = { ...h.o, adapters: chatAdapters({ base: h.base }), spec: chatSpec };
  await h.serve();
  // Every adapter is there: Claude Code's, Codex's and the ACP kinds'
  // (their programs are not installed here; the test host looks in the
  // system's PATH only).
  const agents = await h.request({ op: chat.Op.Agents, kinds: ['claude', 'codex', 'agy', 'kimi', 'opencode'] });
  expect(agents.agents).toEqual([
    { kind: 'claude', available: false, reason: 'not_found' },
    { kind: 'codex', available: false, reason: 'not_found' },
    { kind: 'agy', available: false, reason: 'not_found' },
    { kind: 'kimi', available: false, reason: 'not_found' },
    { kind: 'opencode', available: false, reason: 'unsupported' },
  ]);
  expect((await h.request({ op: chat.Op.New, kind: 'opencode', cwd: h.cwd })).error).toEqual({
    code: 'unsupported',
    message: 'the kind has no chat',
  });
  // Claude Code's sessions are its transcripts (none in the test's home).
  expect((await h.request({ op: chat.Op.Sessions, kind: 'claude', cwd: h.cwd })).sessions ?? []).toEqual([]);
  expect((await h.request({ op: chat.Op.Chats })).chats).toEqual([]);
});

test('a Claude Code chat on a machine without the Agent SDK fails with sdk_unavailable, before anything runs; the host goes on', async () => {
  const h = createHost();
  // A program for the kind that is there, which nothing runs: the SDK is
  // loaded first, from the host's data directory, where none was installed.
  const spec = (id: string) => (id === 'claude' ? { ...chatSpec('claude')!, argv: ['/bin/sh', '-c', 'exit 3'] } : chatSpec(id));
  h.o = { ...h.o, adapters: chatAdapters({ base: h.base }), spec };
  await h.serve();
  const res = await h.request({ op: chat.Op.New, kind: 'claude', cwd: h.cwd });
  const id = res.chat!.id;
  await eventually('failed', () => h.chat(id).r.chat.state === chat.State.Failed);
  expect(h.chat(id).r.chat.error?.code).toBe(chat.Code.SdkUnavailable);
  expect(h.chat(id).r.chat.error?.message).toContain(`${CLAUDE_SDK.name} ${CLAUDE_SDK.version} is not on this machine`);
  expect((await h.request({ op: chat.Op.Chats })).chats?.map((c) => c.id)).toEqual([id]);
});

test('chat-host: a wrong command line is status 2', async () => {
  const write = process.stderr.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    expect(await chatHostCommand([])).toBe(2);
    expect(await chatHostCommand(['--base', '/b'])).toBe(2);
    expect(await chatHostCommand(['--base', '/b', '--run', '/r', 'extra'])).toBe(2);
    expect(await chatHostCommand(['--base', '/b', '--run', '/r', '--host', ''])).toBe(2);
    expect(await chatHostCommand(['--base', '/b', '--run', '/r', '--host', 'relative/host'])).toBe(2);
    expect(await chatHostCommand(['--nope'])).toBe(2);
  } finally {
    process.stderr.write = write;
  }
});

test('detectHostRuntime derives builtin, bun, and node metadata accurately and serveHost surfaces Hello.runtime', async () => {
  expect(detectHostRuntime({ bun: '1.3.11', node: '22.14.0' }, true)).toEqual({ kind: 'builtin', version: '1.3.11' });
  expect(detectHostRuntime({ bun: '1.4.2', node: '22.14.0' }, false)).toEqual({ kind: 'bun', version: '1.4.2' });
  expect(detectHostRuntime({ node: '22.14.0' }, false)).toEqual({ kind: 'node', version: '22.14.0' });

  const h = createHost();
  h.o = { ...h.o, runtime: { kind: 'node', version: '22.14.0' } };
  await h.serve();
  const c = await Client.dial(h.sock);
  try {
    expect(c.hello?.runtime).toEqual({ kind: 'node', version: '22.14.0' });
    expect(h.log.some((l) => l.includes('runtime node 22.14.0'))).toBe(true);
  } finally {
    c.close();
  }
});

test.skipIf(process.platform === 'win32')('chatHostCommand reports Hello.runtime on chat.sock', async () => {
  const run = tempDir('/tmp/chcmd');
  const root = tempDir('chcmd-base-');
  const base = join(root, 'base');
  const host = join(root, 'host');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  mkdirSync(host, { recursive: true, mode: 0o700 });
  const sock = join(run, chat.SOCKET_NAME);

  const running = chatHostCommand(['--base', base, '--run', run, '--host', host]);
  let c: Client | undefined;
  try {
    await eventually('chatHostCommand serves', async () => {
      try {
        c = await Client.dial(sock);
        return true;
      } catch {
        return false;
      }
    });
    expect(c!.hello?.runtime).toEqual(detectHostRuntime(process.versions, Bun.isStandaloneExecutable));
    await c!.send({ op: chat.Op.Shutdown });
    expect(await c!.next()).toEqual({ ok: true });
    c!.close();
    c = undefined;
    expect(await running).toBe(0);
  } finally {
    c?.close();
  }
});

const piBin = process.env.PI_TEST_BIN;
if (piBin)
  extended(
    'Pi via the real host preserves context across restart and removes its own files after revocation',
    async () => {
      const { localModel } = await import('../pi/testdata/model.ts');
      const t = createHost();
      const dir = join(t.home, 'agent');
      const model = localModel(dir);
      const env = {
        PATH: process.env.PATH!,
        HOME: t.home,
        PI_CODING_AGENT_DIR: dir,
        PI_OFFLINE: '1',
        PI_SKIP_VERSION_CHECK: '1',
        CI: 'true',
      };
      t.o = {
        ...t.o,
        adapters: chatAdapters({ base: t.base }),
        spec: (k) => (k === 'pi' ? { ...chatSpec(k)!, argv: [piBin] } : chatSpec(k)),
        environ: async () => env,
        hostEnv: env,
      };
      const policy = async (allowFull: boolean) =>
        expect((await t.request({ op: chat.Op.Configure, settings: { allowFull } })).ok).toBe(true);
      const create = { op: chat.Op.New, kind: 'pi', cwd: t.cwd, options: { mode: 'full' } };
      try {
        await t.serve();
        expect((await t.request(create)).error?.code).toBe('not_allowed');
        await policy(true);
        expect((await t.request({ ...create, resume: randomUUID() })).error?.code).toBe('unsupported');
        const res = await t.request(create);
        expect(res.ok).toBe(true);
        const id = res.chat!.id;
        await eventually('Pi starting', () => t.chat(id).r.chat.state !== 'starting');
        expect(t.chat(id).r.chat.error).toBeUndefined();
        const turn = async (prompt: string, count: number) => {
          const a = await t.attach(id);
          try {
            expect(await a.command({ op: 'prompt', content: text(prompt) })).toBeUndefined();
            await eventually('Pi answer', () => model.requests.length === count && t.chat(id).r.chat.state === 'idle');
            expect((await a.command({ op: 'handoff' }))?.code).toBe('unsupported');
          } finally {
            a.close();
          }
        };
        await turn('Host turn one', 1);
        const state = t.chat(id).r.chat;
        const file = join(t.base, 'pi-chat', id, state.sessionId + '.jsonl');
        expect(existsSync(file)).toBe(true);
        await t.restart();
        await policy(true);
        await turn('Host turn two', 2);
        expect(model.requests[1]!.body).toContain('Host turn one');
        expect(t.chat(id).r.chat.sessionId).toBe(state.sessionId);
        await policy(false);
        expect((await t.request({ op: chat.Op.Delete, chat: id })).ok).toBe(true);
        expect(existsSync(file)).toBe(false);
        expect(existsSync(join(dir, 'auth.json'))).toBe(true);
        expect(t.log.join(' ')).not.toContain(model.token);
      } finally {
        await model.close();
      }
    },
    45000,
  );
