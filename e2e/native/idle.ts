// A full local desktop workload in a disposable, networkless Linux container.
// The client that takes the snapshots has a separate HOME and is not counted.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { smokeDesktop, type DesktopProbe } from '../../backend/scripts/desktop-smoke.ts';
import { waitForLocal } from './workspace.ts';

const [exe, seconds] = process.argv.slice(2);
const duration = Number(seconds);
assert.ok(exe && [1, 90].includes(duration) && process.platform === 'linux');
const bin = resolve('agents');
assert.ok(existsSync(join(bin, 'codex')));
process.env.PATH = bin + ':/usr/bin:/bin';
process.env.SHELL = '/bin/bash';

interface ProcessInfo {
  pid: number;
  parent: number;
  name: string;
  cpuTicks: number;
  start: number;
}
interface State {
  hosts: {
    machine: string;
    pid?: number;
    liveAgents: number;
    sessions?: { chat: string; pid?: number; state: string; sessionId: string }[];
  }[];
}

function snapshot(home: string): ProcessInfo[] {
  return JSON.parse(execFileSync('/usr/bin/python3', ['-B', 'dial.py', '--snapshot', home], { encoding: 'utf8' }));
}

async function startTerminal(home: string, open: Parameters<DesktopProbe>[3], signal: AbortSignal) {
  const ready = Promise.withResolvers<void>();
  const finish = () => ready.reject(Error('terminal startup failed'));
  signal.addEventListener('abort', finish, { once: true });
  let started = false;
  const send = (o: object) => channel.send(JSON.stringify(o));
  const channel = open('/api/v1/term', {
    open() {
      send({ t: 'sub', m: 'local' });
    },
    close: finish,
    message(raw) {
      if (typeof raw !== 'string') return;
      const message = JSON.parse(raw);
      if (message.error) return finish();
      if (message.t === 'backend' && message.state === 'ready' && !started) {
        started = true;
        send({ t: 'call', rid: 1, m: 'local', method: 'terminal.run', params: { argv: ['/bin/cat'], cwd: home } });
      } else if (message.t === 'res' && message.rid === 1) {
        if (message.result?.address) ready.resolve();
        else finish();
      }
    },
  });
  try {
    await ready.promise;
  } finally {
    signal.removeEventListener('abort', finish);
    channel.close();
  }
}

const measure: DesktopProbe = async (home, request, signal, channel, core) => {
  for (const name of ['.bashrc', '.bash_profile']) writeFileSync(join(home, name), 'export PATH="' + process.env.PATH + '"\n');
  await waitForLocal(request, signal);
  await startTerminal(home, channel, signal);
  const state = async () => {
    const res = await request('GET', '/api/p/chat/hosts?refresh=1');
    assert.equal(res.status, 200);
    const row = ((await res.json()) as State).hosts.find((h) => h.machine === 'local');
    assert.ok(row);
    return row;
  };
  const ids = new Set<string>();
  for (let i = 1; i <= 4; i++) {
    const res = await request('POST', '/api/m/local/p/chat/new', Buffer.from(JSON.stringify({ kind: 'codex', cwd: home })), [
      ['content-type', 'application/json'],
    ]);
    const reply = (await res.json()) as { chat?: { id?: string }; error?: string };
    assert.ok(res.ok && reply.chat?.id, 'new chat: ' + res.status + ' ' + reply.error);
    ids.add(reply.chat.id);
    const until = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    for (;;) {
      const row = await state();
      for (const s of row.sessions ?? []) assert.notEqual(s.state, 'failed', 'scripted agent startup failed');
      if (
        row.liveAgents === i &&
        row.sessions?.length === i &&
        row.sessions.every((s) => s.state === 'idle' && s.pid && s.sessionId && ids.has(s.chat))
      )
        break;
      await delay(200, undefined, { signal: until });
    }
  }
  const before = await state();
  const agents = before.sessions!.map((s) => s.pid!).sort((a, b) => a - b);
  assert.equal(new Set(agents).size, 4);
  const initial = snapshot(home);
  const begin = performance.now();
  await delay(duration * 1000, undefined, { signal });
  const elapsedMs = performance.now() - begin;
  const tree = snapshot(home);
  const after = await state();
  assert.equal(after.pid, before.pid);
  assert.equal(after.liveAgents, 4);
  assert.deepEqual(
    after.sessions!.map((s) => s.pid!).sort((a, b) => a - b),
    agents,
  );
  let idleTicks = 0;
  for (const row of tree) {
    const old = initial.find((p) => p.pid === row.pid && p.start === row.start);
    assert.ok(old, 'unexpected replacement ' + row.name);
    idleTicks += row.cpuTicks - old.cpuTicks;
  }
  for (const id of [core.pid, after.pid, ...agents])
    assert.ok(
      tree.some((p) => p.pid === id),
      'missing owner ' + id,
    );
  assert.equal(tree.filter((p) => p.name === 'codex').length, 4);
  assert.equal(tree.filter((p) => p.name === 'cat').length, 1);
  assert.equal(tree.filter((p) => p.name === 'termcore').length, 1);
  const candidate = process.argv.includes('--candidate');
  const holders = tree.filter((p) => p.name.endsWith(candidate ? '-holder' : '-pty'));
  assert.equal(holders.length, candidate ? 6 : 2, JSON.stringify(tree));
  for (const pid of agents) {
    const parent = tree.find((p) => p.pid === pid)!.parent;
    assert.equal(candidate ? holders.find((p) => p.pid === parent)?.parent : parent, after.pid);
  }
  assert.ok(elapsedMs >= duration * 1000 - 5);
  console.log(JSON.stringify({ tree, agents, hub: core.pid, chatHost: after.pid, idleTicks, elapsedMs }));
};

await smokeDesktop(exe, undefined, measure);
