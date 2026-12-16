import { describe, expect, spyOn, test } from 'bun:test';
import childProcess, { type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { extended } from '#shared/testdata/extended.ts';
import { NODE_READY_FD_ENV, nodeReadyFail, parseNodeReadyLine, startDetachedNode, takeNodeReadyFd } from './nodestart.ts';

describe('nodestart ready_fd', () => {
  test('takeNodeReadyFd reads and strips the env var', () => {
    const env: NodeJS.ProcessEnv = { [NODE_READY_FD_ENV]: '3', OTHER: '1' };
    expect(takeNodeReadyFd(env)).toBe(3);
    expect(NODE_READY_FD_ENV in env).toBe(false);
    expect(env.OTHER).toBe('1');
    expect(takeNodeReadyFd({ [NODE_READY_FD_ENV]: '2' })).toBeUndefined();
    expect(takeNodeReadyFd({ [NODE_READY_FD_ENV]: 'bad' })).toBeUndefined();
  });

  test('parseNodeReadyLine parses ready and redacted structured error payloads', () => {
    expect(parseNodeReadyLine('{"ok":true}')).toEqual({ kind: 'ready' });
    const res = parseNodeReadyLine(JSON.stringify({ ok: false, code: 'no_space', detail: 'ENOSPC with Bearer secret_token_1234567890' }));
    expect(res?.kind).toBe('error');
    if (res?.kind === 'error') {
      expect(res.code).toBe('no_space');
      expect(res.detail).not.toContain('secret_token_1234567890');
      expect(res.detail).toContain('[key]');
    }
    expect(parseNodeReadyLine('not json')).toBeNull();
  });

  test('nodeReadyFail preserves system errors and detail', () => {
    for (const [code, detail, status] of [
      ['no_space', 'ENOSPC: no space left on device', 507],
      ['read_only_fs', 'EROFS', 403],
      ['denied', 'EACCES', 403],
      ['busy', 'EBUSY', 503],
      ['not_found', 'ENOENT', 404],
    ] as const) {
      expect(nodeReadyFail(code, detail)).toMatchObject({ code, status, detail });
    }
  });

  function launch(hostDir: string, exe = join(hostDir, 'does-not-exist-bin')) {
    return startDetachedNode({ command: [exe], instance: 'test', hostDir, takeover: false });
  }

  test('a synchronous spawn failure closes the shared stdout and stderr descriptor once', async () => {
    const dir = tempDir('nodestart-log-');
    const spawn = spyOn(childProcess, 'spawn').mockImplementationOnce(() => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    });
    const close = spyOn(fs, 'closeSync');
    let launched;
    try {
      launched = launch(dir);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      close.mockRestore();
      spawn.mockRestore();
    }
    expect(await launched.ready).toMatchObject({ kind: 'error', code: 'denied' });
  });

  function launching(pid?: number) {
    const dir = tempDir('nodestart-pipe-');
    const pipe = new PassThrough();
    const child = Object.assign(new EventEmitter(), { pid, unref() {}, stdio: [null, null, null, pipe] });
    const spawn = spyOn(childProcess, 'spawn').mockReturnValueOnce(child as unknown as ChildProcess);
    try {
      return { child, pipe, launched: launch(dir) };
    } finally {
      spawn.mockRestore();
    }
  }

  test('exit drains the ready pipe and releases only the launcher’s listeners', async () => {
    const { child, pipe, launched } = launching(123);
    const onClose = () => {};
    pipe.on('close', onClose);
    const line = Buffer.from('{"ok":false,"code":"no_space","detail":"disk full — ENOSPC"}\n');
    const split = line.indexOf('—') + 1;
    pipe.emit('data', line.subarray(0, split));
    child.emit('exit', 1, null);
    pipe.emit('data', line.subarray(split));
    launched.dispose();
    expect(await launched.ready).toEqual({ kind: 'error', code: 'no_space', detail: 'disk full — ENOSPC' });
    expect(child.eventNames()).toEqual([]);
    expect(pipe.listeners('close')).toContain(onClose);
    expect(pipe.listenerCount('data')).toBe(0);
    expect(pipe.destroyed).toBe(true);
  });

  test('disposing before spawn failure tolerates the late error and closes fd 3 once', async () => {
    const { child, pipe, launched } = launching();
    const destroy = spyOn(pipe, 'destroy');
    try {
      launched.dispose();
      launched.dispose();
      expect(destroy).toHaveBeenCalledTimes(1);
    } finally {
      destroy.mockRestore();
    }
    child.emit('error', new Error('ENOENT'));
    expect(await launched.ready).toEqual({ kind: 'eof' });
    expect(child.eventNames()).toEqual([]);
  });

  test('startDetachedNode fails fast on ENOENT executable without waiting', async () => {
    const dir = tempDir('nodestart-enoent-');
    const t0 = performance.now();
    const launched = launch(dir);
    const res = await launched.ready;
    launched.dispose();
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(res).toMatchObject({ kind: 'error', code: 'not_found' });
  });

  extended('startDetachedNode returns no_space over fd 3 immediately instead of polling 15s', async () => {
    if (process.platform === 'win32') return;
    const dir = tempDir('nodestart-fd3-');
    const fakeBin = join(dir, 'fake-node.sh');
    fs.writeFileSync(fakeBin, `#!/bin/sh\nprintf '{"ok":false,"code":"no_space","detail":"ENOSPC: disk full"}\\n' >&3\nexit 1\n`, {
      mode: 0o755,
    });
    fs.chmodSync(fakeBin, 0o755);
    const t0 = performance.now();
    const launched = launch(dir, fakeBin);
    const res = await launched.ready;
    launched.dispose();
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(500);
    expect(res).toEqual({ kind: 'error', code: 'no_space', detail: 'ENOSPC: disk full' });
  });
});
