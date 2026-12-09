import { afterAll, afterEach, describe, expect, jest, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extended } from '#shared/testdata/extended.ts';
import { hooks, poll, read, sameSig, stat, watchFile, watchFiles, write } from './userfile.ts';

const dirs: string[] = [];
const temp = () => {
  const d = fs.mkdtempSync(join(tmpdir(), 'userfile-'));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});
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
    expect(got.sig.size).toBe(sig.size);
    expect(sameSig(got.sig, sig)).toBe(true);
  }
  expect(fs.readdirSync(dir)).toHaveLength(1);
  const gone = read(join(dir, 'missing.json'));
  expect(gone.data).toBeNull();
  expect(gone.sig.exists).toBe(false);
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
  expect(fs.readdirSync(dir)).toHaveLength(1);
});

// A directory that cannot be flushed does not fail a write that replaced
// the file.
test('a directory not flushed', () => {
  const path = join(temp(), 'machines.json');
  hooks.syncDir = () => {
    throw new Error('EIO');
  };
  expect(write(path, '{}').exists).toBe(true);
  expect(fs.readFileSync(path, 'utf8')).toBe('{}');
});

// A signature changes with a write of another size or time, and a file that
// cannot be read counts as missing.
test('signatures', () => {
  const path = join(temp(), 'k.json');
  expect(stat(path).exists).toBe(false);
  const a = write(path, '[]');
  const b = write(path, '[1]');
  expect(sameSig(a, b)).toBe(false);
  expect(sameSig(stat(path), b)).toBe(true);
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
  test('shares one directory watcher across sibling files, filters filenames, and closes on abort', async () => {
    jest.useFakeTimers();
    const dir = temp();
    const a = join(dir, 'a.json');
    const b = join(dir, 'b.json');
    write(a, '{"v":1}');
    write(b, '{"v":1}');

    let opened = 0;
    let closed = 0;
    let emit!: (event: string, filename: string | null) => void;
    hooks.watch = (_d, _o, listener) => {
      opened++;
      emit = (ev, name) => listener(ev, name);
      const ee = Object.assign(new EventEmitter(), {
        close() {
          closed++;
        },
        ref() {
          return this;
        },
        unref() {
          return this;
        },
      });
      return ee as unknown as fs.FSWatcher;
    };

    const ac = new AbortController();
    let checks = 0;
    const done = watchFiles(ac.signal, [a, b], () => checks++, { debounceMs: 15, fallbackPollMs: 5000 });
    expect(opened).toBe(1);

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
    expect(closed).toBe(1);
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

      const ac = new AbortController();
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
    let emit!: (event: string, filename: string | null) => void;
    let closed = 0;
    hooks.watch = (_d, _o, listener) => {
      emit = (ev, name) => listener(ev, name);
      const ee = Object.assign(new EventEmitter(), {
        close() {
          closed++;
        },
        ref() {
          return this;
        },
        unref() {
          return this;
        },
      });
      return ee as unknown as fs.FSWatcher;
    };

    const ac = new AbortController();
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
    expect(closed).toBe(1);
  });

  test('falls back to poll when fs.watch throws, emits error, parent dir is missing, or forcePoll is true', async () => {
    jest.useFakeTimers();
    // 1. Synchronous throw (e.g. ENOSPC).
    const dir = temp();
    const file = join(dir, 'a.json');
    hooks.watch = () => {
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    };
    {
      const ac = new AbortController();
      let checks = 0;
      const done = watchFile(
        ac.signal,
        file,
        () => {
          if (++checks >= 2) ac.abort();
        },
        { fallbackPollMs: 5 },
      );
      jest.advanceTimersByTime(15);
      await done;
      expect(checks).toBe(2);
    }

    // 2. Async error event from watcher.
    let fake!: EventEmitter & { close: () => void };
    let closed = 0;
    hooks.watch = () => {
      fake = Object.assign(new EventEmitter(), {
        close() {
          closed++;
        },
        ref() {
          return this;
        },
        unref() {
          return this;
        },
      });
      return fake as unknown as fs.FSWatcher;
    };
    {
      const ac = new AbortController();
      let checks = 0;
      const done = watchFile(
        ac.signal,
        file,
        () => {
          if (++checks >= 2) ac.abort();
        },
        { fallbackPollMs: 5 },
      );
      fake.emit('error', new Error('watcher died'));
      jest.advanceTimersByTime(15);
      await done;
      expect(closed).toBe(1);
      expect(checks).toBe(2);
    }

    // 3. Missing parent directory falls back and upgrades once dir exists.
    let upgradedWatch = 0;
    let upgradedEmit!: (event: string, filename: string | null) => void;
    hooks.watch = (_d, _o, listener) => {
      upgradedWatch++;
      upgradedEmit = (ev, name) => listener(ev, name);
      return Object.assign(new EventEmitter(), {
        close() {},
        ref() {
          return this;
        },
        unref() {
          return this;
        },
      }) as unknown as fs.FSWatcher;
    };
    const missingDir = join(temp(), 'not-yet');
    const missingFile = join(missingDir, 'cfg.json');
    {
      const ac = new AbortController();
      let checks = 0;
      const done = watchFile(
        ac.signal,
        missingFile,
        () => {
          checks++;
        },
        { fallbackPollMs: 10, debounceMs: 10 },
      );
      jest.advanceTimersByTime(15);
      expect(checks).toBe(1);
      expect(upgradedWatch).toBe(0);
      write(missingFile, '{"ok":true}');
      jest.advanceTimersByTime(15);
      expect(checks).toBe(2);
      expect(upgradedWatch).toBe(1);
      // Upgraded watcher now delivers events without fallback polling.
      upgradedEmit('change', 'cfg.json');
      jest.advanceTimersByTime(15);
      expect(checks).toBe(3);
      ac.abort();
      await done;
    }

    // 4. forcePoll skips fs.watch entirely.
    let watchCalls = 0;
    hooks.watch = (...args) => {
      watchCalls++;
      return original.watch(...args);
    };
    {
      const ac = new AbortController();
      let checks = 0;
      const done = watchFile(
        ac.signal,
        file,
        () => {
          if (++checks >= 2) ac.abort();
        },
        { fallbackPollMs: 5, forcePoll: true },
      );
      jest.advanceTimersByTime(15);
      await done;
      expect(watchCalls).toBe(0);
      expect(checks).toBe(2);
    }
  });

  test('post-attach settle check catches an immediate write missed during async watcher startup without extra checks when idle', async () => {
    jest.useFakeTimers();
    const dir = temp();
    const file = join(dir, 'keybindings.json');
    // Simulate a watcher that attaches cleanly but drops events occurring right after open (like macOS FSEvents startup).
    hooks.watch = () => {
      const ee = Object.assign(new EventEmitter(), {
        close() {},
        ref() {
          return this;
        },
        unref() {
          return this;
        },
      });
      return ee as unknown as fs.FSWatcher;
    };

    const ac = new AbortController();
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
    expect(fs.readdirSync(dir)).toHaveLength(1);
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
});
