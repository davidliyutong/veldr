import { describe, expect, test } from 'bun:test';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

  test('nodeReadyFail maps system error codes to classified HTTP statuses', () => {
    const noSpace = nodeReadyFail('no_space', 'ENOSPC: no space left on device');
    expect(noSpace.code).toBe('no_space');
    expect(noSpace.status).toBe(507);
    expect(noSpace.detail).toContain('ENOSPC');

    const rofs = nodeReadyFail('read_only_fs', 'EROFS');
    expect(rofs.code).toBe('read_only_fs');
    expect(rofs.status).toBe(403);

    const denied = nodeReadyFail('denied', 'EACCES');
    expect(denied.code).toBe('denied');
    expect(denied.status).toBe(403);

    const busy = nodeReadyFail('busy', 'EBUSY');
    expect(busy.code).toBe('busy');
    expect(busy.status).toBe(503);

    const notFound = nodeReadyFail('not_found', 'ENOENT');
    expect(notFound.code).toBe('not_found');
    expect(notFound.status).toBe(404);
  });

  test('startDetachedNode fails fast on ENOENT executable without waiting', async () => {
    const dir = tempDir('nodestart-enoent-');
    const t0 = performance.now();
    const launched = startDetachedNode({
      command: [join(dir, 'does-not-exist-bin')],
      instance: 'test',
      hostDir: dir,
      takeover: false,
    });
    const res = await launched.ready;
    launched.dispose();
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(res.kind).toBe('error');
    if (res.kind === 'error') {
      expect(res.code).toBe('not_found');
    }
  });

  extended('startDetachedNode returns no_space over fd 3 immediately instead of polling 15s', async () => {
    if (process.platform === 'win32') return;
    const dir = tempDir('nodestart-fd3-');
    const fakeBin = join(dir, 'fake-node.sh');
    writeFileSync(fakeBin, `#!/bin/sh\nprintf '{"ok":false,"code":"no_space","detail":"ENOSPC: disk full"}\\n' >&3\nexit 1\n`, {
      mode: 0o755,
    });
    chmodSync(fakeBin, 0o755);
    const t0 = performance.now();
    const launched = startDetachedNode({
      command: [fakeBin],
      instance: 'test',
      hostDir: dir,
      takeover: false,
    });
    const res = await launched.ready;
    launched.dispose();
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(500);
    expect(res).toEqual({ kind: 'error', code: 'no_space', detail: 'ENOSPC: disk full' });
  });
});
