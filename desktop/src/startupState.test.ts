import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DEFAULT_MATERIAL } from './material';
import {
  createStartupStateStore,
  MAIN_MIN_HEIGHT,
  MAIN_MIN_WIDTH,
  parseStartupState,
  readStartupState,
  resolveStartupBounds,
  STARTUP_BOUNDS_DEBOUNCE_MS,
  STARTUP_STATE_FILE,
  writeStartupState,
  type StartupState,
} from './startupState';

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'startup-state-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function fakeTimers() {
  let nextId = 1;
  const active = new Map<number, { fn: () => void; ms: number }>();
  const setTimer = (fn: () => void, ms: number) => {
    const id = nextId++;
    active.set(id, { fn, ms });
    return () => {
      active.delete(id);
    };
  };
  return {
    setTimer,
    count: () => active.size,
    delays: () => [...active.values()].map((t) => t.ms),
    fireAll() {
      const pending = [...active.entries()];
      active.clear();
      for (const [, entry] of pending) entry.fn();
    },
  };
}

test('writeStartupState and readStartupState round-trip atomically with 0600 permissions off Windows', () => {
  withTempDir((dir) => {
    const file = join(dir, STARTUP_STATE_FILE);
    const state: StartupState = {
      theme: 'light',
      material: 'glass',
      zoom: 1.25,
      uiFontSize: 15,
      language: 'zh-CN',
      bounds: { x: 120, y: 80, width: 1400, height: 880 },
      maximized: false,
    };

    assert.equal(readStartupState(file), undefined);
    assert.equal(writeStartupState(file, state), true);
    assert.deepEqual(readStartupState(file), state);
    // Atomic rename leaves no staging temp files behind.
    assert.deepEqual(readdirSync(dir), [STARTUP_STATE_FILE]);
    if (process.platform !== 'win32') {
      assert.equal(statSync(file).mode & 0o777, 0o600);
    }

    // Overwriting atomically replaces previous content cleanly.
    const updated: StartupState = { ...state, theme: 'dark', maximized: true };
    assert.equal(writeStartupState(file, updated), true);
    assert.deepEqual(readStartupState(file), updated);
    assert.deepEqual(readdirSync(dir), [STARTUP_STATE_FILE]);
  });
});

test('readStartupState ignores missing, malformed, oversized, and symlink files; write refuses symlinks', () => {
  withTempDir((dir) => {
    const file = join(dir, STARTUP_STATE_FILE);
    for (const raw of ['{not json', 'null', '[]', '"string"', '42']) {
      writeFileSync(file, raw, 'utf8');
      assert.equal(readStartupState(file), undefined, raw);
    }
    // Oversized file (> 16 KiB) is rejected.
    writeFileSync(file, JSON.stringify({ theme: 'dark', pad: 'x'.repeat(20_000) }), 'utf8');
    assert.equal(readStartupState(file), undefined);

    if (process.platform !== 'win32') {
      const outside = join(dir, 'outside.json');
      writeFileSync(outside, JSON.stringify({ theme: 'light' }), 'utf8');
      chmodSync(outside, 0o600);
      const link = join(dir, 'link.json');
      symlinkSync(outside, link);
      assert.equal(readStartupState(link), undefined);
      assert.equal(
        writeStartupState(link, { theme: 'dark', material: DEFAULT_MATERIAL, zoom: 1, uiFontSize: 13, language: 'auto' }),
        false,
      );
      assert.equal(JSON.parse(readFileSync(outside, 'utf8')).theme, 'light');

      // Symlinked parent directory is refused on both read and write.
      const realDir = join(dir, 'real-dir');
      mkdirSync(realDir, { mode: 0o700 });
      const realFile = join(realDir, STARTUP_STATE_FILE);
      writeFileSync(realFile, JSON.stringify({ theme: 'light' }), { mode: 0o600 });
      const linkDir = join(dir, 'link-dir');
      symlinkSync(realDir, linkDir);
      const viaLinkDir = join(linkDir, STARTUP_STATE_FILE);
      assert.equal(readStartupState(viaLinkDir), undefined);
      assert.equal(
        writeStartupState(viaLinkDir, { theme: 'dark', material: DEFAULT_MATERIAL, zoom: 1, uiFontSize: 13, language: 'auto' }),
        false,
      );
      assert.equal(JSON.parse(readFileSync(realFile, 'utf8')).theme, 'light');
    }
  });
});

test('parseStartupState sanitizes invalid fields while keeping valid ones', () => {
  assert.equal(parseStartupState(null), undefined);
  assert.equal(parseStartupState(['bad']), undefined);
  assert.deepEqual(
    parseStartupState({
      theme: 'neon',
      material: '../evil',
      zoom: 99,
      uiFontSize: 3,
      language: 'en;rm -rf',
      bounds: { x: NaN, y: 0, width: 1000, height: 800 },
      maximized: 'yes',
    }),
    {
      theme: 'system',
      material: DEFAULT_MATERIAL,
      zoom: 1,
      uiFontSize: 13,
      language: 'auto',
    },
  );
  assert.deepEqual(
    parseStartupState({
      theme: 'dark',
      material: 'glass',
      zoom: 1.5,
      uiFontSize: 16,
      language: 'en',
      bounds: { x: 10.6, y: 20.2, width: 1200.4, height: 800.7 },
      maximized: true,
    }),
    {
      theme: 'dark',
      material: 'glass',
      zoom: 1.5,
      uiFontSize: 16,
      language: 'en',
      bounds: { x: 11, y: 20, width: 1200, height: 801 },
      maximized: true,
    },
  );
});

test('resolveStartupBounds clamps disconnected monitors and oversized windows onto workArea', () => {
  const primary = { x: 0, y: 25, width: 1728, height: 1080 };
  // Normal in-bounds window stays unchanged.
  assert.deepEqual(resolveStartupBounds({ x: 100, y: 80, width: 1440, height: 900 }, primary), {
    x: 100,
    y: 80,
    width: 1440,
    height: 900,
  });
  // Disconnected monitor to the right clamps back onto primary workArea.
  assert.deepEqual(resolveStartupBounds({ x: 3200, y: 120, width: 1440, height: 900 }, primary), {
    x: 288,
    y: 120,
    width: 1440,
    height: 900,
  });
  // Disconnected monitor to the left clamps to workArea origin.
  assert.deepEqual(resolveStartupBounds({ x: -2400, y: -300, width: 1440, height: 900 }, primary), {
    x: 0,
    y: 25,
    width: 1440,
    height: 900,
  });
  // Still-connected secondary monitor to the left preserves negative x.
  const leftMonitor = { x: -1920, y: 0, width: 1920, height: 1080 };
  assert.deepEqual(resolveStartupBounds({ x: -1700, y: 90, width: 1440, height: 900 }, leftMonitor), {
    x: -1700,
    y: 90,
    width: 1440,
    height: 900,
  });
  // Larger than current laptop screen clamps down to workArea dimensions.
  const laptop = { x: 0, y: 25, width: 1280, height: 775 };
  assert.deepEqual(resolveStartupBounds({ x: 50, y: 50, width: 2400, height: 1400 }, laptop), {
    x: 0,
    y: 25,
    width: 1280,
    height: 775,
  });
  // Below main window minimum grows to MAIN_MIN_WIDTH × MAIN_MIN_HEIGHT when display fits.
  assert.deepEqual(resolveStartupBounds({ x: 50, y: 50, width: 300, height: 200 }, primary), {
    x: 50,
    y: 50,
    width: MAIN_MIN_WIDTH,
    height: MAIN_MIN_HEIGHT,
  });
});

test('createStartupStateStore debounces geometry updates, flushes settings immediately, and skips unchanged writes', () => {
  const writes: StartupState[] = [];
  const timers = fakeTimers();
  const base: StartupState = {
    theme: 'dark',
    material: 'glass',
    zoom: 1,
    uiFontSize: 13,
    language: 'en',
    bounds: { x: 10, y: 20, width: 1440, height: 900 },
    maximized: false,
  };
  const store = createStartupStateStore('/tmp/ignored.json', base, {
    persisted: true,
    write: (_file, st) => {
      writes.push(st);
      return true;
    },
    setTimer: timers.setTimer,
  });

  // Identical settings or geometry produce zero writes and zero timers.
  store.updateSettings({ theme: 'dark', material: 'glass', zoom: 1, uiFontSize: 13, language: 'en' });
  store.noteWindow({ x: 10, y: 20, width: 1440, height: 900 }, false);
  store.flush();
  assert.equal(writes.length, 0);
  assert.equal(timers.count(), 0);

  // Rapid resize/move bursts coalesce into a single debounced write after 300ms.
  store.noteWindow({ x: 20, y: 20, width: 1440, height: 900 }, false);
  store.noteWindow({ x: 30, y: 40, width: 1500, height: 920 }, false);
  assert.equal(writes.length, 0);
  assert.deepEqual(timers.delays(), [STARTUP_BOUNDS_DEBOUNCE_MS]);
  timers.fireAll();
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].bounds, { x: 30, y: 40, width: 1500, height: 920 });

  // Settings change persists immediately and cancels any pending geometry debounce.
  store.noteWindow({ x: 50, y: 60, width: 1600, height: 950 }, true);
  assert.equal(timers.count(), 1);
  store.updateSettings({ theme: 'light', material: 'opaque', zoom: 1.2, uiFontSize: 14, language: 'zh-CN' });
  assert.equal(timers.count(), 0);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1], {
    theme: 'light',
    material: 'opaque',
    zoom: 1.2,
    uiFontSize: 14,
    language: 'zh-CN',
    bounds: { x: 50, y: 60, width: 1600, height: 950 },
    maximized: true,
  });

  // Flush writes immediately on close/before-quit and clears pending timer.
  store.noteWindow({ x: 80, y: 90, width: 1600, height: 950 }, false);
  assert.equal(timers.count(), 1);
  store.flush({ x: 85, y: 95, width: 1600, height: 950 }, false);
  assert.equal(timers.count(), 0);
  assert.equal(writes.length, 3);
  assert.deepEqual(writes[2].bounds, { x: 85, y: 95, width: 1600, height: 950 });

  // Dispose cancels pending timer without writing.
  store.noteWindow({ x: 100, y: 100, width: 1600, height: 950 }, false);
  assert.equal(timers.count(), 1);
  store.dispose();
  assert.equal(timers.count(), 0);
  assert.equal(writes.length, 3);
});
