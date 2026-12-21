import { afterEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { CONFIG_SETTLE_MS, watchConfigFolders } from '../configWatch.ts';

interface FakeWatcherEntry {
  readonly dir: string;
  readonly listener: (event: string, filename: string | Buffer | null) => void;
  readonly emitter: EventEmitter;
  closed: number;
}

function mockFsWatch(opts: { failDir?: string } = {}) {
  const active = new Map<string, FakeWatcherEntry>();
  const all: FakeWatcherEntry[] = [];
  const spy = spyOn(fs, 'watch').mockImplementation(((dir: fs.PathLike, _options: unknown, listener?: unknown) => {
    const abs = String(dir);
    if (opts.failDir && abs === opts.failDir) {
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    }
    const cb = (typeof _options === 'function' ? _options : listener) as (event: string, filename: string | Buffer | null) => void;
    const emitter = new EventEmitter();
    const entry: FakeWatcherEntry = { dir: abs, listener: cb, emitter, closed: 0 };
    const watcher = Object.assign(emitter, {
      close: () => {
        entry.closed++;
        if (active.get(abs) === entry) active.delete(abs);
      },
      ref() {
        return this;
      },
      unref() {
        return this;
      },
    }) as unknown as fs.FSWatcher;
    active.set(abs, entry);
    all.push(entry);
    return watcher;
  }) as typeof fs.watch);
  return {
    spy,
    active,
    all,
    emit: (dir: string, filename: string | null) => {
      const entry = active.get(dir);
      if (!entry) throw new Error(`no active watcher for ${dir}`);
      entry.listener('rename', filename);
    },
    fail: (dir: string) => {
      const entry = active.get(dir);
      if (!entry) throw new Error(`no active watcher for ${dir}`);
      entry.emitter.emit('error', new Error('watch failed'));
    },
  };
}

let spies: Array<{ mockRestore(): void }> = [];
let stops: Array<() => void> = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  for (const s of spies.splice(0)) s.mockRestore();
  jest.useRealTimers();
});

describe('watchConfigFolders', () => {
  test('filters root events, settles bursts, re-walks added/removed folders, and discards late events after stop', () => {
    jest.useFakeTimers();
    const dir = join(tempDir('collab-watch-'), 'repo');
    const skills = join(dir, 'skills');
    const nested = join(skills, 'deep');
    fs.mkdirSync(skills, { recursive: true });
    fs.mkdirSync(join(dir, '.git'), { recursive: true });

    const mock = mockFsWatch();
    spies.push(mock.spy);

    let changes = 0;
    const stop = watchConfigFolders(dir, () => changes++);
    stops.push(stop);

    // Watches root and existing managed category folder, not .git.
    expect([...mock.active.keys()].sort()).toEqual([dir, skills].sort());

    // Non-managed root entries are ignored.
    mock.emit(dir, '.git');
    mock.emit(dir, 'README.md');
    jest.advanceTimersByTime(CONFIG_SETTLE_MS * 2);
    expect(changes).toBe(0);

    // Burst of edits within settle window resets timer and emits once.
    const rootEntry = mock.active.get(dir)!;
    fs.mkdirSync(nested, { recursive: true });
    mock.emit(skills, 'a.md');
    jest.advanceTimersByTime(CONFIG_SETTLE_MS - 50);
    expect(changes).toBe(0);
    mock.emit(skills, 'b.md');
    jest.advanceTimersByTime(CONFIG_SETTLE_MS - 50);
    expect(changes).toBe(0);
    jest.advanceTimersByTime(50);
    expect(changes).toBe(1);
    // Re-walk picked up newly created nested directory.
    expect(mock.active.has(nested)).toBe(true);

    // Removing the nested directory unregisters its watcher on next settle.
    fs.rmSync(nested, { recursive: true, force: true });
    mock.emit(skills, 'deep');
    jest.advanceTimersByTime(CONFIG_SETTLE_MS);
    expect(changes).toBe(2);
    expect(mock.active.has(nested)).toBe(false);

    // Watcher error closes that single watcher cleanly.
    mock.fail(skills);
    expect(mock.active.has(skills)).toBe(false);

    // Stop cancels pending timer, closes remaining watchers once, and drops late events.
    mock.emit(dir, 'rules');
    stop();
    expect(mock.active.size).toBe(0);
    for (const entry of mock.all) expect(entry.closed).toBe(1);

    rootEntry.listener('rename', 'skills');
    jest.advanceTimersByTime(CONFIG_SETTLE_MS * 2);
    expect(changes).toBe(2);
  });

  test('throws and cleans up when the repository root itself cannot be watched', () => {
    const dir = join(tempDir('collab-watch-fail-'), 'repo');
    const mock = mockFsWatch({ failDir: dir });
    spies.push(mock.spy);

    expect(() => watchConfigFolders(dir, () => {})).toThrow('ENOSPC');
    expect(mock.active.size).toBe(0);
  });
});
