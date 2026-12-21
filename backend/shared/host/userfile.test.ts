import { afterEach, describe, expect, jest, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { join } from 'node:path';
import { extended } from '#shared/testdata/extended.ts';
import { COMMIT_LOCK_NAME } from './filelock.ts';
import {
  changedOnDisk,
  hooks,
  missing,
  poll,
  read,
  readPrivateJson,
  remove,
  sameSig,
  stat,
  watchFile,
  watchFiles,
  write,
} from './userfile.ts';

const temp = () => tempDir('userfile-');
const original = { ...hooks };
afterEach(() => {
  jest.useRealTimers();
  Object.assign(hooks, original);
});

// A written file is replaced whole and read back; no temporary file is
// left beside it. The permissions are checked on Linux and macOS.
test('a write replaces the file', () => {
  const dir = join(temp(), 'conf', 'app');
  const path = join(dir, 'settings.json');
  for (const body of ['{"a":1}', '{"a":22}']) {
    const sig = write(path, body);
    expect(sig.exists).toBe(true);
    expect(sig.size).toBe(body.length);
    const got = read(path);
    expect(got.data?.toString()).toBe(body);
    expect(got.sig).toEqual(sig);
  }
  expect(fs.readdirSync(dir).sort()).toEqual([COMMIT_LOCK_NAME, 'settings.json']);
  const gone = read(join(dir, 'missing.json'));
  expect(gone.data).toBeNull();
  expect(gone.sig.exists).toBe(false);
});

test('creating a file never replaces a concurrent winner, even after validation', () => {
  const dir = temp();
  const path = join(dir, 'private.key');
  const beforeCommit = () => write(path, 'first', { mode: 'create' });
  expect(() => write(path, 'second', { mode: 'create', beforeCommit })).toThrow(expect.objectContaining({ code: 'EEXIST' }));
  expect(() => write(path, 'second', { expected: missing })).toThrow('file changed');
  expect(fs.readFileSync(path, 'utf8')).toBe('first');
  expect(fs.readdirSync(dir).sort()).toEqual([COMMIT_LOCK_NAME, 'private.key']);
});

test('creation neither publishes nor unlinks a substitute at the staging path', () => {
  const dir = temp();
  const path = join(dir, 'private.key');
  const beforeCommit = () => {
    const staged = join(
      dir,
      fs.readdirSync(dir).find((name) => name.startsWith('.private.key-') && !name.endsWith('.lock'))!,
    );
    fs.renameSync(staged, join(dir, 'moved'));
    fs.writeFileSync(staged, 'substitute');
  };
  expect(() => write(path, 'original', { mode: 'create', beforeCommit })).toThrow('staged file changed');
  expect(fs.existsSync(path)).toBe(false);
  expect(
    fs
      .readdirSync(dir)
      .filter((name) => name !== COMMIT_LOCK_NAME)
      .map((name) => fs.readFileSync(join(dir, name), 'utf8'))
      .sort(),
  ).toEqual(['original', 'substitute']);
});

// The new content is flushed to disk before it replaces the file, and the
// directory after the rename; a content that cannot be flushed replaces
// nothing and leaves no temporary file.
test('a write is durable', () => {
  const dir = join(temp(), 'conf');
  const path = join(dir, 'vault.json');
  const order: string[] = [];
  hooks.syncFile = (fd, tmp) => {
    if (fs.existsSync(path)) expect(fs.readFileSync(path, 'utf8')).toBe('{"a":1}');
    order.push('file:' + tmp.slice(dir.length + 1));
    original.syncFile(fd, tmp);
  };
  hooks.syncDir = (d) => {
    expect(fs.readFileSync(path, 'utf8')).not.toBe(''); // flushed after the rename
    order.push('dir:' + d);
    original.syncDir(d);
  };
  write(path, '{"a":1}');
  expect(order).toHaveLength(2);
  expect(order[0].startsWith('file:.vault.json-')).toBe(true);
  expect(order[1]).toBe('dir:' + dir);

  hooks.syncFile = () => {
    throw new Error('EINVAL');
  };
  expect(() => write(path, '{"a":2}')).toThrow('EINVAL');
  expect(read(path).data?.toString()).toBe('{"a":1}');
  expect(fs.readdirSync(dir).sort()).toEqual([COMMIT_LOCK_NAME, 'vault.json']);
});

// A directory that cannot be flushed does not fail a write that replaced
// the file.
test('a directory not flushed', () => {
  const path = join(temp(), 'machines.json');
  hooks.syncDir = () => {
    fs.writeFileSync(path, '{"changed":true}');
    throw new Error('EIO');
  };
  const installed = write(path, '{}');
  expect(installed.size).toBe(2);
  expect(changedOnDisk(path, installed)).toBe(true);
  expect(fs.readFileSync(path, 'utf8')).toBe('{"changed":true}');
});

test('a replacement can retain size and mtime, including during validation', () => {
  const dir = temp();
  const path = join(dir, 'k.json');
  expect(stat(path)).toEqual(missing);
  const a = write(path, '[]', { expected: missing });
  const b = write(path, '[1]', { expected: a });
  expect(sameSig(a, b)).toBe(false);
  expect(sameSig(b, { ...b, ctimeNs: b.ctimeNs + 1n })).toBe(false);
  expect(sameSig(stat(path), b)).toBe(true);
  const copy = join(dir, 'incoming');
  const time = new Date('2026-01-01T12:00:00Z');
  fs.writeFileSync(copy, '[2]');
  for (const file of [path, copy]) fs.utimesSync(file, time, time);
  const { sig: expected } = read(path);
  const beforeCommit = () => fs.renameSync(copy, path);
  expect(() => write(path, '[3]', { expected, beforeCommit, changed: () => new Error('stale') })).toThrow('stale');
  expect(sameSig(stat(path), expected)).toBe(false);
  expect(read(path).data?.toString()).toBe('[2]');
  expect(fs.readdirSync(dir).sort()).toEqual([COMMIT_LOCK_NAME, 'k.json']);
});

// poll calls check until its signal ends.
test('poll', async () => {
  jest.useFakeTimers();
  const ac = new AbortController();
  let n = 0;
  const done = poll(ac.signal, 5, () => {
    if (++n === 3) ac.abort();
  });
  jest.advanceTimersByTime(15);
  await done;
  const after = n;
  jest.advanceTimersByTime(50);
  expect(n).toBe(after);
  expect(after).toBe(3);
});

describe('watchFiles / watchFile', () => {
  let ac = new AbortController();
  afterEach(() => {
    ac.abort();
    ac = new AbortController();
  });

  function fakeWatch() {
    const counts = { opened: 0, closed: 0 };
    let notify!: Parameters<typeof hooks.watch>[2];
    let watcher!: fs.FSWatcher;
    hooks.watch = (_dir, _options, listener) => {
      counts.opened++;
      notify = listener;
      watcher = Object.assign(new EventEmitter(), {
        close: () => {
          counts.closed++;
        },
        ref() {
          return this;
        },
        unref() {
          return this;
        },
      }) as fs.FSWatcher;
      return watcher;
    };
    return {
      counts,
      emit: (event: string, filename: string | null) => notify(event, filename),
      fail: () => watcher.emit('error', new Error('watcher died')),
    };
  }

  test.skipIf(process.platform === 'win32')('unreadable targets remain observable without being treated as missing', async () => {
    jest.useFakeTimers();
    const dir = temp();
    const file = join(dir, 'link');
    fs.symlinkSync(file, file);
    expect(() => stat(file)).toThrow();
    expect(() => read(file)).toThrow();
    const { emit } = fakeWatch();
    let checks = 0;
    const done = watchFile(ac.signal, file, () => checks++, { debounceMs: 0 });
    jest.advanceTimersByTime(100);
    expect(checks).toBe(1);
    fs.unlinkSync(file);
    const target = join(dir, 'ordinary.json');
    const sig = write(target, '{}');
    fs.symlinkSync(target, file);
    emit('rename', 'link');
    expect(checks).toBe(2);
    expect(read(file)).toEqual({ data: Buffer.from('{}'), sig });
    expect(() => readPrivateJson(file)).toThrow();
    ac.abort();
    await done;
  });

  test('shares one directory watcher across sibling files, filters filenames, and closes on abort', async () => {
    jest.useFakeTimers();
    const dir = temp();
    const a = join(dir, 'a.json');
    const b = join(dir, 'b.json');
    write(a, '{"v":1}');
    write(b, '{"v":1}');

    const { emit, counts } = fakeWatch();
    let checks = 0;
    const done = watchFiles(ac.signal, [a, b], () => checks++, { debounceMs: 15, fallbackPollMs: 5000 });
    expect(counts.opened).toBe(1);

    // Let post-attach settle timer pass cleanly with no drift.
    jest.advanceTimersByTime(100);
    expect(checks).toBe(0);

    // Unrelated file changes in the same directory do not trigger check.
    emit('rename', 'other.json');
    jest.advanceTimersByTime(50);
    expect(checks).toBe(0);

    // Rename on sibling a triggers check.
    emit('rename', 'a.json');
    jest.advanceTimersByTime(20);
    expect(checks).toBe(1);

    // Rename on sibling b triggers check too.
    emit('rename', 'b.json');
    jest.advanceTimersByTime(20);
    expect(checks).toBe(2);

    ac.abort();
    await done;
    expect(counts.closed).toBe(1);
    emit('rename', 'a.json');
    jest.advanceTimersByTime(50);
    expect(checks).toBe(2);
  });

  extended(
    'real fs.watch shares one directory watcher across sibling files, detects atomic renames, and ignores unrelated files',
    async () => {
      const waitUntil = async (cond: () => boolean, timeoutMs = 2000) => {
        const deadline = Date.now() + timeoutMs;
        while (!cond()) {
          if (Date.now() > deadline) throw new Error('timed out waiting for watch event');
          await new Promise((r) => setTimeout(r, 10));
        }
      };
      const dir = temp();
      const a = join(dir, 'a.json');
      const b = join(dir, 'b.json');
      const unrelated = join(dir, 'other.json');
      write(a, '{"v":1}');
      write(b, '{"v":1}');

      let opened = 0;
      let closed = 0;
      hooks.watch = (d, o, listener) => {
        opened++;
        const real = original.watch(d, o, listener);
        const origClose = real.close.bind(real);
        real.close = () => {
          closed++;
          return origClose();
        };
        return real;
      };

      let checks = 0;
      const done = watchFiles(ac.signal, [a, b], () => checks++, { debounceMs: 15, fallbackPollMs: 5000 });
      expect(opened).toBe(1);

      // Wait briefly so any pre-watch macOS FSEvents from initial fixture writes settle.
      await new Promise((r) => setTimeout(r, 80));
      const beforeUnrelated = checks;

      // Unrelated file changes in the same directory do not trigger check.
      fs.writeFileSync(unrelated, 'noise');
      await new Promise((r) => setTimeout(r, 60));
      expect(checks).toBe(beforeUnrelated);

      // Atomic rename replacement (userfile.write) on a triggers check.
      write(a, '{"v":2}');
      await waitUntil(() => checks > beforeUnrelated);
      const afterA = checks;

      // Atomic rename replacement on b triggers check too.
      write(b, '{"v":2}');
      await waitUntil(() => checks > afterA);

      ac.abort();
      await done;
      expect(closed).toBe(1);
      const afterAbort = checks;
      write(a, '{"v":3}');
      await new Promise((r) => setTimeout(r, 60));
      expect(checks).toBe(afterAbort);
    },
  );

  test('triggers check when platform emits null filename and coalesces bursts', async () => {
    jest.useFakeTimers();
    const dir = temp();
    const a = join(dir, 'settings.json');
    const { emit, counts } = fakeWatch();
    let checks = 0;
    const done = watchFile(ac.signal, a, () => checks++, { debounceMs: 20 });
    emit('change', null);
    emit('rename', 'settings.json');
    emit('change', 'settings.json');
    jest.advanceTimersByTime(25);
    expect(checks).toBe(1);
    jest.advanceTimersByTime(100);
    expect(checks).toBe(1);

    // Unrelated filename is ignored.
    emit('rename', '.settings.json-tmp123');
    jest.advanceTimersByTime(50);
    expect(checks).toBe(1);

    ac.abort();
    await done;
    expect(counts.closed).toBe(1);
  });

  test.each(['throws', 'error', 'forcePoll'])('polls instead of watching on %s', async (reason) => {
    jest.useFakeTimers();
    const { counts, fail } = fakeWatch();
    if (reason === 'throws') {
      hooks.watch = () => {
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      };
    }
    let checks = 0;
    const done = watchFile(
      ac.signal,
      join(temp(), 'a.json'),
      () => {
        if (++checks >= 2) ac.abort();
      },
      { fallbackPollMs: 5, forcePoll: reason === 'forcePoll' },
    );
    if (reason === 'error') fail();
    jest.advanceTimersByTime(15);
    await done;
    expect(checks).toBe(2);
    expect(counts.closed).toBe(reason === 'error' ? 1 : 0);
    if (reason === 'forcePoll') expect(counts.opened).toBe(0);
  });

  test('a missing directory switches from polling to events once created', async () => {
    jest.useFakeTimers();
    const { emit, counts } = fakeWatch();
    const file = join(temp(), 'not-yet', 'cfg.json');
    let checks = 0;
    const done = watchFile(ac.signal, file, () => checks++, { fallbackPollMs: 10, debounceMs: 10 });
    jest.advanceTimersByTime(15);
    expect(checks).toBe(1);
    expect(counts.opened).toBe(0);
    write(file, '{"ok":true}');
    jest.advanceTimersByTime(15);
    expect(checks).toBe(2);
    expect(counts.opened).toBe(1);
    emit('change', 'cfg.json');
    jest.advanceTimersByTime(15);
    expect(checks).toBe(3);
    ac.abort();
    await done;
    expect(counts.closed).toBe(1);
  });

  test('post-attach settle check catches an immediate write missed during async watcher startup without extra checks when idle', async () => {
    jest.useFakeTimers();
    const dir = temp();
    const file = join(dir, 'keybindings.json');
    // The watcher misses a write during startup.
    fakeWatch();
    let checks = 0;
    const done = watchFile(ac.signal, file, () => checks++, { debounceMs: 10, fallbackPollMs: 5000 });
    fs.writeFileSync(file, '[]');
    jest.advanceTimersByTime(90);
    expect(checks).toBe(1);
    // Once settled, no further checks fire while idle.
    jest.advanceTimersByTime(500);
    expect(checks).toBe(1);
    ac.abort();
    await done;
  });
});

describe.skipIf(process.platform === 'win32')('unix', () => {
  // A written file is private (0600) and replaced whole: no temporary file
  // is left beside it, and a reader holding the old file keeps the old
  // content.
  test('a write is private and atomic', () => {
    const dir = join(temp(), 'conf', 'app');
    const path = join(dir, 'settings.json');
    const sig = write(path, '{"a":1}');
    expect(sig.exists).toBe(true);
    expect(sig.size).toBe(7);
    expect(fs.statSync(path).mode & 0o777).toBe(0o600);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    const old = fs.openSync(path, 'r');
    try {
      fs.chmodSync(path, 0o644); // edited by hand with another mode
      write(path, '{"a":2}');
      expect(read(path).data?.toString()).toBe('{"a":2}');
      expect(fs.statSync(path).mode & 0o777).toBe(0o600);
      const buf = Buffer.alloc(16);
      const n = fs.readSync(old, buf);
      expect(buf.subarray(0, n).toString()).toBe('{"a":1}');
    } finally {
      fs.closeSync(old);
    }
    expect(fs.readdirSync(dir).sort()).toEqual([COMMIT_LOCK_NAME, 'settings.json']);
    expect(read(join(dir, 'missing.json')).data).toBeNull();
  });

  // A directory of the user's that others may read is made 0700 by the
  // next write; a link to a directory is left as it is.
  test('a write tightens its directory', () => {
    const base = temp();
    const dir = join(base, 'app');
    fs.mkdirSync(dir);
    fs.chmodSync(dir, 0o755);
    write(join(dir, 'keybindings.json'), '[]');
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);

    const target = join(base, 'elsewhere');
    fs.mkdirSync(target);
    fs.chmodSync(target, 0o755);
    const link = join(base, 'linked');
    fs.symlinkSync(target, link);
    write(join(link, 'machines.json'), '{}');
    expect(fs.statSync(target).mode & 0o777).toBe(0o755);
    expect(fs.statSync(join(target, 'machines.json')).mode & 0o777).toBe(0o600);
  });

  test('private stat, changedOnDisk, write, and remove detect symlink swaps even to the same inode', () => {
    const dir = temp();
    const secret = join(dir, 'secret.json');
    const moved = join(dir, 'moved.json');
    const sig = write(secret, '{"k":1}', { private: true });
    expect(changedOnDisk(secret, sig, { private: true })).toBe(false);

    // Move the file aside and put a symlink pointing back to the exact same inode.
    fs.renameSync(secret, moved);
    fs.symlinkSync(moved, secret);

    // Ordinary stat follows the symlink; private stat & changedOnDisk refuse/detect it.
    expect(() => stat(secret, { private: true })).toThrow(expect.objectContaining({ code: 'ELOOP' }));
    expect(changedOnDisk(secret, sig, { private: true })).toBe(true);
    expect(() => write(secret, '{"k":2}', { expected: sig, private: true })).toThrow(/non-regular file/);
    expect(() => remove(secret, { private: true })).toThrow(/non-regular file/);
    expect(fs.readFileSync(moved, 'utf8')).toBe('{"k":1}');

    // Restoring a regular file allows conditional remove and rejects stale expected Sig.
    fs.unlinkSync(secret);
    const sig2 = write(secret, '{"k":3}', { private: true });
    expect(() => remove(secret, { private: true, expected: sig })).toThrow('file changed');
    expect(remove(secret, { private: true, expected: sig2 })).toBe(true);
    expect(fs.existsSync(secret)).toBe(false);
    expect(remove(secret, { private: true })).toBe(false);
  });

  test('read enforces optional maxBytes bound', () => {
    const dir = temp();
    const path = join(dir, 'bounded.json');
    write(path, '0123456789');
    expect(read(path, { maxBytes: 10 }).data?.toString()).toBe('0123456789');
    expect(() => read(path, { maxBytes: 5 })).toThrow(/larger than 5 bytes/);
  });
});
