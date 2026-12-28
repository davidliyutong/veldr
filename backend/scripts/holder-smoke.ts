// Exercise both entry points of the exact bytes recovered from a package.
// The verifier owns a disposable home and never opens a product instance.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { HOLDER_BIN } from '../shared/lib/brand.ts';
import { waitForResult } from '../shared/lib/wait.ts';

async function pipe(path: string, cwd: string, env: Record<string, string>) {
  const script = 'test ! -t 0 && test ! -t 1 && test ! -t 2 && read line && echo "$line $$" && echo diagnostic >&2 && exit 29';
  const child = spawn(path, ['--pipe', '--', '/bin/sh', '-c', script], {
    cwd,
    env,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
  });
  const control = child.stdio[3] as Writable;
  const events = child.stdio[4] as Readable;
  const deadline = AbortSignal.timeout(15000);
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  let stdout = '',
    stderr = '';
  child.stdout!.on('data', (chunk) => (stdout += chunk));
  child.stderr!.on('data', (chunk) => (stderr += chunk));
  const lines = createInterface({ input: events });
  const input = lines[Symbol.asyncIterator]();
  const read = async () => {
    const line = await waitForResult(input.next(), deadline);
    if (line.done) throw Error('holder closed its event pipe before exit');
    return line.value;
  };
  try {
    const pid = Number(/^pid (\d+)$/.exec(await read())?.[1]);
    assert.ok(pid > 1 && pid !== child.pid, 'missing agent identity');
    control.write(Buffer.of(1));
    assert.equal(await read(), 'ready');
    child.stdin!.end('payload\n');
    assert.equal(await read(), 'exit 29 0');
    control.end(Buffer.of(255));
    assert.equal(await waitForResult(exited, deadline), 0);
    assert.equal(stdout, 'payload ' + pid + '\n');
    assert.equal(stderr, 'diagnostic\n');
  } finally {
    lines.close();
    control.destroy();
    child.stdin?.destroy();
    await waitForResult(exited, AbortSignal.timeout(5000));
  }
}

export async function smokeHolder(bytes: Buffer) {
  const home = mkdtempSync('/tmp/hie-holder-');
  try {
    const path = join(home, HOLDER_BIN);
    writeFileSync(path, bytes, { mode: 0o700, flag: 'wx' });
    const env = { HOME: home, PATH: '/usr/bin:/bin', TERM: 'xterm' };
    const result = spawnSync(
      path,
      [
        '--sock',
        join(home, 'p.sock'),
        '--terminal',
        '--cols',
        '89',
        '--rows',
        '27',
        '--cwd',
        home,
        '--exit-grace-ms',
        '20',
        '--',
        '/bin/sh',
        '-c',
        'test -t 0 && test -t 1 && test -t 2 && stty size > size && exit 23',
      ],
      { cwd: home, env, timeout: 15000 },
    );
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr.toString());
    assert.equal(readFileSync(join(home, 'size'), 'utf8').trim(), '27 89');
    assert.match(readFileSync(join(home, 'p.exit'), 'utf8').trim(), /^23 0 [1-9][0-9]*$/);
    await pipe(path, home, env);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
