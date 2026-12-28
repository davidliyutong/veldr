// Compare the same isolated host, ledger, fake protocol and four roots.
// Use the source of the build under test. A CPU tick is SC_CLK_TCK on the
// benchmark host. The protocol only echoes a nonce, never a provider call.
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { AgentProcesses, type AgentProcess } from '../../plugins/chat/machine/agentproc.ts';
import { GROUPS_DIR, GroupLedger } from '../../plugins/chat/machine/groups.ts';

function resources(pid: number) {
  const dir = '/proc/' + pid;
  const mem = readFileSync(join(dir, 'smaps_rollup'), 'utf8');
  const stat = readFileSync(join(dir, 'stat'), 'utf8').split(') ')[1]!.split(' ');
  return {
    rssKiB: Number(/^Rss:\s+(\d+)/m.exec(mem)![1]),
    pssKiB: Number(/^Pss:\s+(\d+)/m.exec(mem)![1]),
    cpuTicks: Number(stat[11]) + Number(stat[12]),
    fds: readdirSync(join(dir, 'fd')).length,
  };
}
const home = process.env.HOME!;
const holder = process.argv[2];
const ledger = new GroupLedger({ dir: join(home, GROUPS_DIR), logger: (s) => console.error(s), lookMs: 30000 });
const registry = new AgentProcesses({ ledger, holder: async () => resolve(holder!) });
const active: AgentProcess[] = [];
const snapshots: unknown[] = [];
try {
  snapshots.push({ host: resources(process.pid), agents: [] });
  for (let i = 1; i <= 4; i++) {
    const t = performance.now();
    const agent = await registry.spawn(['/bin/cat'], { cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin' } });
    active.push(agent);
    const write = agent.stdin.getWriter(),
      read = agent.stdout.getReader();
    try {
      const bytes = Buffer.from('nonce' + i + '\n');
      await write.write(bytes);
      assert.ok(Buffer.from((await read.read()).value!).equals(bytes));
    } finally {
      write.releaseLock();
      read.releaseLock();
    }
    const startMs = performance.now() - t;
    assert.equal(registry.size, i);
    snapshots.push({
      host: resources(process.pid),
      startMs,
      agents: active.map((a) => {
        assert.equal(Boolean(a.supervisor), Boolean(holder));
        return { root: resources(a.pid), holder: a.supervisor ? resources(a.supervisor) : undefined };
      }),
    });
  }
} finally {
  await Promise.all(active.map((p) => p.stop({ grace: 1000, term: 1000 })));
  await registry.close();
}
assert.equal(registry.size, 0);
console.log(JSON.stringify(snapshots));
