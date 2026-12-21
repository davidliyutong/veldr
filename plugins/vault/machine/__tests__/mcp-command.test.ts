import { describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { initialize } from '../../../../backend/machine/testdata/mcp.ts';
import { writeLine } from '../../../../backend/shared/lib/streamio.ts';
import { captureStderr } from '../../../../backend/shared/testdata/console-guard.ts';
import { extended } from '../../../../backend/shared/testdata/extended.ts';
import { commandProbe, survivors } from './testdata/procs.ts';
import { mcpCommand } from '../../../../backend/hosts/machine/mcp.ts';

const helper = join(import.meta.dir, 'testdata', 'mcpserver.ts');

describe('the mcp command', () => {
  test('a wrong command line is refused with status 2', async () => {
    for (const args of [['--nope'], ['extra'], ['--instance', 'Not Valid']]) {
      const { result, stderr } = await captureStderr(() => mcpCommand('mcp', args));
      expect(result).toBe(2);
      expect(stderr).toContain(args[0] === '--instance' ? '--instance' : 'usage:');
    }
  });

  // TestSignalEndsCommands: a server ended by a signal kills the commands
  // it runs, and the programs they left in the background: SIGTERM (as
  // SIGINT and SIGHUP) ends it in order, and SIGKILL, which it cannot see,
  // ends them through the watcher in their group.
  for (const sig of ['SIGTERM', 'SIGHUP', 'SIGKILL'] as const)
    extended(`${sig} ends the server and the commands it runs`, async () => {
      // The hub's temporary socket also goes away if SIGKILL prevents cleanup.
      const probe = commandProbe();
      const srv = spawn(process.execPath, [helper], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, TMPDIR: probe.cwd } });
      try {
        const exited = new Promise<{ code: number | null; signal: string | null }>((res) =>
          srv.on('exit', (code, signal) => res({ code, signal })),
        );
        await writeLine(srv.stdin!, { jsonrpc: '2.0', id: 1, method: 'initialize', params: initialize() });
        await writeLine(srv.stdin!, probe.request);
        const pids = await probe.pids();
        srv.kill(sig);
        const end = await Promise.race([exited, Bun.sleep(10_000).then(() => null)]);
        expect(end).not.toBeNull();
        // A signal it handles ends it in order, once its commands are
        // killed.
        if (sig !== 'SIGKILL') expect(end).toEqual({ code: 0, signal: null });
        expect(await survivors(pids)).toEqual([]);
      } finally {
        srv.kill('SIGKILL');
      }
    });
});
