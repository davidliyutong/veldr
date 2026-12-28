// Only the packaged core spawned by the fixture may be targeted. The two
// children are the workspace and the local machine's Rust dial process.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { smokeDesktop, waitForLocal, type DesktopProbe } from '../../backend/scripts/desktop-smoke.ts';

export function children(parent: number) {
  const lines = execFileSync('ps', ['-axo', 'ppid=,pid=,comm='], { encoding: 'utf8' }).trim().split('\n');
  return lines
    .map((l) => /^(\d+)\s+(\d+)\s+(.+)$/.exec(l.trim()))
    .filter((m) => m && Number(m[1]) === parent)
    .map((m) => ({ pid: Number(m![2]), exe: m![3] }));
}

export async function replace(core: Parameters<DesktopProbe>[4]) {
  const info = await core.report();
  console.log(JSON.stringify(info.traffic));
  const list = children(core.pid);
  const original = list.filter((c) => /(^|\/)runtime$/.test(c.exe));
  assert.equal(original.length, 1, JSON.stringify(list));
  const dials = list.filter((c) => c !== original[0]);
  assert.equal(dials.length, 1, JSON.stringify(list));
  assert.equal(info.workspace, original[0].pid);
  const ready = core.nextReady(original[0].pid);
  process.kill(original[0].pid, 'SIGKILL');
  return ready.then(() => {
    const current = children(core.pid);
    assert.ok(
      current.some((c) => c.pid === dials[0].pid),
      'machine transport was replaced',
    );
    assert.ok(
      current.some((c) => c.exe === original[0].exe && c.pid !== original[0].pid),
      'missing replacement workspace',
    );
    return dials[0].pid;
  });
}

export { waitForLocal } from '../../backend/scripts/desktop-smoke.ts';

const check: DesktopProbe = async (_home, request, signal, _channel, core) => {
  await waitForLocal(request, signal);
  const dial = await replace(core);
  await waitForLocal(request, signal);
  assert.ok(
    children(core.pid).some((c) => c.pid === dial),
    'lost machine after manifest negotiation',
  );
  if (process.argv.includes('--exhaust')) {
    assert.ok(core.recovery);
    for (let i = 1; i < 3; i++) {
      assert.equal(await replace(core), dial);
      await waitForLocal(request, signal);
    }
    const { workspace } = await core.report();
    assert.ok(workspace && children(core.pid).some((c) => c.pid === workspace && /(^|\/)runtime$/.test(c.exe)));
    process.kill(workspace, 'SIGKILL');
    while (core.recovery.paused === undefined) await delay(50, undefined, { signal });
    const generation = core.recovery.paused;
    assert.equal((await core.report()).state, 'paused');
    core.recovery.restart(generation - 1);
    await delay(300, undefined, { signal });
    assert.equal((await core.report()).state, 'paused', 'a stale request restarted the workspace');
    const ready = core.nextReady(workspace);
    core.recovery.restart(generation);
    await ready;
    assert.equal(core.recovery.paused, undefined);
    await waitForLocal(request, signal);
    assert.ok(children(core.pid).some((c) => c.pid === dial));
    console.log(JSON.stringify({ generation, manualRestart: true }));
  }
  const config = await request('GET', '/api/backend/config');
  assert.equal(((await config.json()) as { client: string }).client, 'desktop');
  console.log(JSON.stringify({ connectionPreserved: true, localReady: true, identity: true }));
};
if (import.meta.main) {
  if (!process.argv[2]) throw Error('missing core');
  await smokeDesktop(process.argv[2], undefined, check);
}
