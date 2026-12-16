// Processes the runner's tests wait for.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '../../../../../backend/shared/testdata/tempdir.ts';

/** Start a shell and a child in the same group. Wait for both complete PID
 * files before interrupting either a request or its server process. */
export function commandProbe() {
  const cwd = tempDir('mcp-');
  const command = 'sleep 300 & echo $! > bg; echo $$ > sh; wait';
  const request = {
    jsonrpc: '2.0',
    // Raw requests stay outside the in-process client's numeric ID sequence.
    id: 'process-probe',
    method: 'tools/call',
    params: { name: 'run_with_env', arguments: { command, names: ['V'], cwd } },
  };
  async function pids() {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const ids = ['bg', 'sh'].map((name) => {
        const file = join(cwd, name);
        const value = existsSync(file) ? readFileSync(file, 'utf8') : '';
        return value.endsWith('\n') ? Number(value) : NaN;
      });
      if (ids.every((pid) => Number.isSafeInteger(pid) && pid > 1)) return ids;
      if (Date.now() > deadline) throw new Error(`no process ids in ${cwd}`);
      await Bun.sleep(10);
    }
  }
  return { cwd, request, pids };
}

/** Whether process pid is gone: no such process, or a zombie a killed
 * group left for init to reap. */
export function goneOrZombie(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  try {
    return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' })
      .trim()
      .startsWith('Z');
  } catch {
    return true;
  }
}

/** Waits up to 10 s for the processes to end; the ones still there are
 * killed and returned. */
export async function survivors(pids: number[]): Promise<number[]> {
  const left: number[] = [];
  for (const pid of pids) {
    const deadline = Date.now() + 10_000;
    while (!goneOrZombie(pid) && Date.now() < deadline) await Bun.sleep(10);
    if (!goneOrZombie(pid)) {
      left.push(pid);
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // gone meanwhile
      }
    }
  }
  return left;
}
