// Desktop Web Apps partition whitelist, cleanup, and favicon cache tests:
// - Strict profile whitelist synced from this computer's catalog (webAppsCatalog.ts).
// - Refuses unknown and deleted profiles; allows default `persist:browser`.
// - Deleting a profile clears its partition (callback + `<userData>/Partitions/profile-<id>`).
// - Startup preserves unlisted partitions. Explicit deletion checks identity before and after clearing.
// - Favicon cache enforces max 64 icons and max 32 KiB per icon with LRU eviction on memory & disk.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { WebAppsCatalogSnapshot } from '@workspace/desktop-contract';
import { APP_ORIGIN } from './origin';
import { BROWSER_PARTITION } from './policy';
import { FaviconCache, MAX_FAVICON_BYTES, MAX_FAVICON_ICONS, profileUserAgentModes, ProfileWhitelist, syncedApps } from './webApps';

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'webapps-test-'));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

interface Listing {
  profiles?: Array<{ id: string }>;
  apps?: WebAppsCatalogSnapshot['apps'];
  digest?: string;
  rev?: number;
  removedProfile?: string;
  removalId?: string;
}

/** A catalog whose snapshot is what read() lists; undefined: the file does not read. */
function catalogOf(read: () => Listing | undefined) {
  return {
    snapshot(): WebAppsCatalogSnapshot {
      const l = read();
      if (!l) throw new Error('web_apps_unavailable');
      const { profiles = [], apps = [], digest = 'f'.repeat(64), rev = 0, ...removal } = l;
      return { version: 1, apps, profiles: profiles.map(({ id }) => ({ id, name: id, color: 'blue' })), digest, rev, ...removal };
    },
  };
}

test(
  'ProfileWhitelist syncs from the catalog, refuses unknown/deleted profiles, retains unlisted partitions on startup, and clears deleted partitions',
  withTempDir(async (userData) => {
    const partDir = join(userData, 'Partitions');
    mkdirSync(join(partDir, 'profile-work'), { recursive: true });
    mkdirSync(join(partDir, 'profile-orphan'), { recursive: true });
    mkdirSync(join(partDir, 'browser'), { recursive: true });
    mkdirSync(join(partDir, 'app'), { recursive: true });
    mkdirSync(join(partDir, 'code-local_local'), { recursive: true });
    // Symlink must never be followed or deleted.
    const outside = join(userData, 'outside-target');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(partDir, 'profile-symlink'), process.platform === 'win32' ? 'junction' : 'dir');

    let removedProfile: string | undefined;
    let readable = false;
    let listed = ['work', 'personal'];
    const removedCallbacks: string[] = [];

    const wl = new ProfileWhitelist({
      catalog: catalogOf(() =>
        readable
          ? { profiles: listed.map((id) => ({ id })), ...(removedProfile && { removedProfile, removalId: 'a'.repeat(64) }) }
          : undefined,
      ),
      userDataDir: userData,
      platform: 'linux',
      onProfileRemoved: (id) => {
        removedCallbacks.push(id);
      },
    });

    // Before sync: default partition works; named profiles are refused.
    assert.deepEqual(wl.resolve(undefined), { ok: true, partition: BROWSER_PARTITION });
    assert.deepEqual(wl.resolve(''), { ok: true, partition: BROWSER_PARTITION });
    assert.deepEqual(wl.resolve('work'), { ok: false, error: 'unknown_profile' });

    // Failed startup sync must NOT delete any directories!
    assert.deepEqual(wl.sync(), { ok: false, profiles: [] });
    assert.equal(existsSync(join(partDir, 'profile-orphan')), true);

    // Successful startup sync populates whitelist without deleting partitions.
    readable = true;
    assert.deepEqual(wl.sync(), { ok: true, profiles: ['personal', 'work'] });
    assert.deepEqual(wl.resolve('work'), { ok: true, partition: 'persist:profile-work', profile: 'work' });
    assert.deepEqual(wl.resolve('personal'), { ok: true, partition: 'persist:profile-personal', profile: 'personal' });
    assert.deepEqual(wl.resolve('unknown'), { ok: false, error: 'unknown_profile' });
    assert.deepEqual(wl.resolve('../escape'), { ok: false, error: 'unknown_profile' });

    assert.equal(existsSync(join(partDir, 'profile-work')), true);
    assert.equal(existsSync(join(partDir, 'profile-orphan')), true, 'absence alone cannot authorize deletion');
    assert.equal(existsSync(join(partDir, 'browser')), true, 'default browser dir preserved');
    assert.equal(existsSync(join(partDir, 'app')), true, 'app partition preserved');
    assert.equal(existsSync(join(partDir, 'code-local_local')), true, 'code partition preserved');
    assert.equal(existsSync(outside), true, 'symlink target untouched');

    // deletePartition refuses while profile is still listed.
    assert.equal(await wl.deletePartition('work', 'a'.repeat(64)), false);
    assert.equal(existsSync(join(partDir, 'profile-work')), true);

    // After removing `work` from the catalog, deletePartition clears its partition with the receipt and marks it deleted.
    listed = ['personal'];
    wl.sync();
    assert.deepEqual(removedCallbacks, []);
    assert.equal(existsSync(join(partDir, 'profile-work')), true);
    assert.equal(await wl.deletePartition('work', 'a'.repeat(64)), false);
    removedProfile = 'work';
    assert.equal(await wl.deletePartition('work', 'a'.repeat(64)), true);
    assert.deepEqual(wl.resolve('work'), { ok: false, error: 'deleted_profile' });
    assert.equal(existsSync(join(partDir, 'profile-work')), false);
    assert.deepEqual(removedCallbacks, ['work']);

    // Invalid profile IDs are rejected by deletePartition.
    assert.equal(await wl.deletePartition('../browser', 'a'.repeat(64)), false);
    assert.equal(existsSync(join(partDir, 'browser')), true);
  }),
);

test(
  'a completed cleanup cannot be replayed against a new directory with the same profile id',
  withTempDir(async (userData) => {
    const dir = join(userData, 'Partitions', 'profile-work');
    mkdirSync(dir, { recursive: true });
    let removalId = 'a'.repeat(64);
    const wl = new ProfileWhitelist({
      userDataDir: userData,
      catalog: catalogOf(() => ({ removedProfile: 'work', removalId })),
    });
    assert.equal(await wl.deletePartition('work', removalId), true);
    mkdirSync(dir);
    writeFileSync(join(dir, 'sentinel'), 'keep');
    assert.equal(await wl.deletePartition('work', removalId), false);
    assert.ok(existsSync(join(dir, 'sentinel')));
    const old = removalId;
    removalId = 'b'.repeat(64);
    assert.equal(await wl.deletePartition('work', old), false);
    assert.ok(existsSync(join(dir, 'sentinel')));
    assert.equal(await wl.deletePartition('work', removalId), true);
    assert.equal(existsSync(dir), false);
  }),
);

test(
  'a case alias or recreated profile blocks partition cleanup',
  withTempDir(async (userData) => {
    const dir = join(userData, 'Partitions', 'profile-work');
    mkdirSync(dir, { recursive: true });
    let profiles = [{ id: 'Work' }];
    const wl = new ProfileWhitelist({
      userDataDir: userData,
      platform: 'darwin',
      catalog: catalogOf(() => ({ profiles, removedProfile: 'work', removalId: 'a'.repeat(64) })),
      onProfileRemoved: () => {
        profiles = [{ id: 'work' }];
      },
    });
    assert.equal(await wl.deletePartition('work', 'a'.repeat(64)), false);
    profiles = [];
    assert.equal(await wl.deletePartition('work', 'a'.repeat(64)), false);
    assert.equal(existsSync(dir), true);
  }),
);

test(
  'profile deletion refuses a directory swapped while reading the catalog or clearing the session',
  withTempDir(async (userData) => {
    for (const phase of ['read', 'clear']) {
      const part = join(userData, 'Partitions', 'profile-' + phase);
      mkdirSync(part, { recursive: true });
      const replace = () => {
        renameSync(part, join(userData, 'previous-' + phase));
        mkdirSync(part);
        writeFileSync(join(part, 'sentinel'), 'retained');
      };
      let reads = 0,
        cleared = 0;
      const wl = new ProfileWhitelist({
        userDataDir: userData,
        catalog: catalogOf(() => {
          if (++reads === 1 && phase === 'read') replace();
          return { removedProfile: phase, removalId: 'a'.repeat(64) };
        }),
        onProfileRemoved: () => {
          cleared++;
          if (phase === 'clear') replace();
        },
      });
      assert.equal(await wl.deletePartition(phase, 'a'.repeat(64)), false);
      assert.equal(await wl.deletePartition(phase, 'a'.repeat(64)), false);
      assert.equal(cleared, phase === 'read' ? 0 : 1);
      assert.ok(existsSync(join(part, 'sentinel')));
    }
  }),
);

test(
  'FaviconCache enforces 32 KiB per-icon cap, 64-icon LRU bound on memory & disk, and safeWebUrl',
  withTempDir(async (dir) => {
    const cacheDir = join(dir, 'favicons');
    let t = 1000;
    const cache = new FaviconCache({ dir: cacheDir, now: () => ++t });

    const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // Exact 32 KiB accepted, 32 KiB + 1 rejected.
    const exact = new Uint8Array(MAX_FAVICON_BYTES);
    exact.set(pngHeader);
    const over = new Uint8Array(MAX_FAVICON_BYTES + 1);
    over.set(pngHeader);
    assert.ok(cache.put('https://example.com/exact.png', 'image/png', exact)?.startsWith('data:image/png;base64,'));
    assert.equal(cache.put('https://example.com/over.png', 'image/png', over), undefined);
    // Disallowed MIME rejected.
    assert.equal(cache.put('https://example.com/bad.html', 'text/html', new TextEncoder().encode('<script>')), undefined);

    // Unsafe URLs (Hub origin, file:) never fetched by capture().
    let fetchCalls = 0;
    const fetcher = async (url: string) => {
      fetchCalls++;
      if (url.endsWith('stream-big.png')) {
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array(20_000));
            c.enqueue(new Uint8Array(20_000));
            c.close();
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return new Response(pngHeader, { status: 200, headers: { 'content-type': 'image/png' } });
    };
    assert.equal(await cache.capture(`${APP_ORIGIN}/favicon.ico`, fetcher, APP_ORIGIN), '');
    assert.equal(await cache.capture('file:///tmp/icon.png', fetcher, APP_ORIGIN), '');
    assert.equal(fetchCalls, 0);

    // Streaming response exceeding 32 KiB without Content-Length is aborted & rejected.
    assert.equal(await cache.capture('https://example.com/stream-big.png', fetcher, APP_ORIGIN), '');
    assert.equal(fetchCalls, 1);

    // Valid inline data:image/png URL works without network fetch; oversized inline rejected.
    const smallData = `data:image/png;base64,${Buffer.from(pngHeader).toString('base64')}`;
    assert.equal(await cache.capture(smallData, fetcher, APP_ORIGIN), smallData);
    assert.equal(fetchCalls, 1);
    const bigData = `data:image/png;base64,${Buffer.from(over).toString('base64')}`;
    assert.equal(await cache.capture(bigData, fetcher, APP_ORIGIN), '');

    // Fill cache past 64 icons -> evicts oldest on memory & disk.
    for (let i = 0; i < MAX_FAVICON_ICONS + 10; i++) {
      assert.ok(cache.put(`https://site${i}.example.com/icon.png`, 'image/png', pngHeader));
    }
    assert.equal(cache.size, MAX_FAVICON_ICONS);
    assert.equal(readdirSync(cacheDir).filter((f) => f.endsWith('.json')).length, MAX_FAVICON_ICONS);
    assert.equal(cache.get('https://example.com/exact.png'), undefined, 'oldest evicted');
    assert.ok(cache.get(`https://site${MAX_FAVICON_ICONS + 9}.example.com/icon.png`), 'newest retained');

    // Reloading from disk restores bounded cache and ignores corrupt/oversized files.
    writeFileSync(join(cacheDir, 'deadbeefdeadbeefdeadbeefdeadbeef.json'), '{bad json');
    const reloaded = new FaviconCache({ dir: cacheDir, now: () => ++t });
    assert.equal(reloaded.size, MAX_FAVICON_ICONS);
    assert.ok(reloaded.get(`https://site${MAX_FAVICON_ICONS + 9}.example.com/icon.png`));
  }),
);

test('the main process keeps of an app its address, profile, user agent and whether its icon is detected', () => {
  const apps = syncedApps([
    { id: 'chat', name: 'Chat', url: 'https://chatgpt.com/', profile: 'work', userAgent: 'embedded' },
    { id: 'mail', name: 'Mail', url: 'https://mail.example.com/', icon: { kind: 'lucide', name: 'mail' } },
    { id: 'docs', name: 'Docs', url: 'https://docs.example.com/' },
  ]);
  assert.deepEqual(apps, [
    { id: 'chat', url: 'https://chatgpt.com/', profile: 'work', userAgent: 'embedded', autoIcon: true },
    { id: 'mail', url: 'https://mail.example.com/', userAgent: 'standard', autoIcon: false },
    { id: 'docs', url: 'https://docs.example.com/', userAgent: 'standard', autoIcon: true },
  ]);
  // A profile's mode is its apps'; the Default partition is never in the map.
  assert.deepEqual([...profileUserAgentModes(apps)], [['work', 'embedded']]);
});

test("ProfileWhitelist reports each partition's user agent mode (Default always standard) and the synced apps", () => {
  let listing: Listing | undefined = {
    profiles: [{ id: 'work' }, { id: 'home' }],
    apps: [{ id: 'chat', name: 'Chat', url: 'https://chatgpt.com/', profile: 'work', userAgent: 'embedded' }],
  };
  const synced: string[][] = [];
  const wl = new ProfileWhitelist({
    catalog: catalogOf(() => listing),
    userDataDir: '',
    onAppsSynced: (apps) => synced.push(apps.map((a) => a.id)),
  });
  assert.equal(wl.userAgentMode('work'), 'standard', 'nothing known before the first sync');
  wl.sync();
  assert.equal(wl.userAgentMode(), 'standard');
  assert.equal(wl.userAgentMode('work'), 'embedded');
  assert.equal(wl.userAgentMode('home'), 'standard');
  assert.deepEqual(
    wl.apps().map((a) => a.id),
    ['chat'],
  );
  assert.deepEqual(synced, [['chat']]);

  // A catalog that does not read fails closed and keeps the apps it last read.
  listing = undefined;
  assert.equal(wl.sync().ok, false);
  assert.equal(wl.resolve('work').ok, false);
  assert.equal(wl.userAgentMode('work'), 'embedded');
  assert.deepEqual(synced, [['chat']]);
});

test(
  'FaviconCache with iconsOnly keeps raster icons by their bytes (never SVG or GIF), records when each was stored, and forgets one',
  withTempDir(async (dir) => {
    let t = 5_000;
    const cache = new FaviconCache({ dir: join(dir, 'icons'), iconsOnly: true, now: () => t });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
    const pngUrl = `data:image/png;base64,${Buffer.from(png).toString('base64')}`;
    const gif = new TextEncoder().encode('GIF89a......');
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>');
    // The declared type does not matter: the bytes do.
    assert.equal(cache.put('k1', 'image/svg+xml', png), pngUrl);
    assert.equal(cache.put('k2', 'image/png', svg), undefined);
    assert.equal(cache.put('k3', 'image/gif', gif), undefined);
    const svgUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
    assert.equal(await cache.capture(svgUrl, async () => new Response(''), APP_ORIGIN), '');
    assert.deepEqual(cache.entry('k1'), { dataUrl: pngUrl, storedAt: 5_000 });
    t = 9_000;
    assert.equal(cache.entry('k1')?.storedAt, 5_000, 'reading does not change when it was stored');
    const reloaded = new FaviconCache({ dir: join(dir, 'icons'), iconsOnly: true, now: () => t });
    assert.equal(reloaded.entry('k1')?.storedAt, 5_000);
    reloaded.delete('k1');
    assert.equal(reloaded.entry('k1'), undefined);
    assert.equal(new FaviconCache({ dir: join(dir, 'icons'), iconsOnly: true }).size, 0, 'gone from disk too');
  }),
);

test('clears the site data of the Default profile or a profile the catalog names, nothing else', async () => {
  const catalog = { digest: 'a'.repeat(64), rev: 1 };
  const target = { profileId: 'work', ...catalog };
  const wl = new ProfileWhitelist({
    catalog: catalogOf(() => ({ profiles: [{ id: 'work' }], ...catalog })),
    userDataDir: '',
  });
  const cleared: string[] = [];
  const clear = async (part: string) => {
    cleared.push(part);
    return true;
  };
  assert.equal(await wl.clearData('', clear), true);
  assert.equal(await wl.clearData(target, clear), true);
  assert.equal(await wl.clearData(target, async () => false), false, 'session cleanup failed');
  assert.equal(await wl.clearData({ ...target, profileId: 'home' }, clear), false, 'a profile the catalog does not list');
  assert.equal(await wl.clearData({ ...target, profileId: '../work' }, clear), false, 'not a profile id');
  assert.equal(await wl.clearData({ ...target, digest: 'b'.repeat(64) }, clear), false, 'catalog changed');
  catalog.rev += 2;
  assert.equal(await wl.clearData(target, clear), false, 'an identical profile was recreated');
  assert.deepEqual(cleared, ['persist:browser', 'persist:profile-work']);
});

test(
  'a failed refresh disables live profiles without clearing their storage and recovery permits new views',
  withTempDir(async (dir) => {
    let valid = true;
    const disabled: string[] = [];
    const cleared: string[] = [];
    const wl = new ProfileWhitelist({
      userDataDir: dir,
      catalog: catalogOf(() => (valid ? { profiles: [{ id: 'work' }] } : undefined)),
      onProfileDisabled: (id) => disabled.push(id),
      onProfileRemoved: (id) => {
        cleared.push(id);
      },
    });
    wl.sync();
    assert.equal(wl.resolve('work').ok, true);
    valid = false;
    wl.sync();
    wl.sync();
    assert.equal(wl.resolve('work').ok, false);
    assert.deepEqual(disabled, ['work']);
    assert.deepEqual(cleared, []);
    // Neither a deletion nor a named clear goes ahead while the catalog does not read.
    assert.equal(await wl.deletePartition('work', 'a'.repeat(64)), false);
    assert.equal(await wl.clearData({ profileId: 'work', digest: 'f'.repeat(64), rev: 0 }, async () => true), false);
    assert.equal(await wl.clearData('', async (part) => part === BROWSER_PARTITION), true);
    valid = true;
    wl.sync();
    assert.equal(wl.resolve('work').ok, true);
  }),
);

test(
  'receipt replay stays blocked after intervening removals, and failed session clear retains the directory',
  withTempDir(async (userData) => {
    const partDir = join(userData, 'Partitions');
    const workDir = join(partDir, 'profile-work');
    const personalDir = join(partDir, 'profile-personal');
    mkdirSync(workDir, { recursive: true });
    mkdirSync(personalDir, { recursive: true });

    const r1 = '1'.repeat(64);
    const r2 = '2'.repeat(64);
    const r3 = '3'.repeat(64);
    let removal: { removedProfile: string; removalId: string } = { removedProfile: 'work', removalId: r1 };
    let failClear = false;
    const decisions: Array<{ outcome: string; count: number }> = [];

    const wl = new ProfileWhitelist({
      userDataDir: userData,
      catalog: catalogOf(() => removal),
      onProfileRemoved: async () => {
        if (failClear) return false;
      },
      onReclaimDecision: (d) => decisions.push(d),
    });

    assert.equal(await wl.deletePartition('work', r1), true);
    assert.equal(existsSync(workDir), false);

    // Intervening removal of another profile must not erase r1 from consumed receipts.
    removal = { removedProfile: 'personal', removalId: r2 };
    assert.equal(await wl.deletePartition('personal', r2), true);
    assert.equal(existsSync(personalDir), false);

    // Re-presenting r1 against a recreated work directory fails closed.
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(workDir, 'sentinel'), 'keep');
    removal = { removedProfile: 'work', removalId: r1 };
    assert.equal(await wl.deletePartition('work', r1), false);
    assert.equal(existsSync(join(workDir, 'sentinel')), true);

    // Failed session clear retains directory, returns false, marks deleted, and consumes r3.
    failClear = true;
    removal = { removedProfile: 'work', removalId: r3 };
    assert.equal(await wl.deletePartition('work', r3), false);
    assert.equal(existsSync(join(workDir, 'sentinel')), true);
    assert.deepEqual(wl.resolve('work'), { ok: false, error: 'deleted_profile' });
    failClear = false;
    assert.equal(await wl.deletePartition('work', r3), false, 'consumed receipt cannot retry after failed clear');
    assert.equal(existsSync(join(workDir, 'sentinel')), true);

    assert.deepEqual(
      decisions.map((d) => d.outcome),
      ['removed', 'removed', 'receipt_replayed', 'session_clear_failed', 'receipt_replayed'],
    );
  }),
);

test(
  'case-alias resolution and concurrent clearData / deletePartition are mutually excluded',
  withTempDir(async (userData) => {
    const workDir = join(userData, 'Partitions', 'profile-work');
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(workDir, 'sentinel'), 'keep');

    const digest = 'a'.repeat(64);
    const r1 = 'b'.repeat(64);
    const r2 = 'c'.repeat(64);
    let profiles: Array<{ id: string }> = [{ id: 'work' }, { id: 'Work' }];
    let removal: { removedProfile?: string; removalId?: string } = {};

    const { promise: holdRemove, resolve: releaseRemove } = Promise.withResolvers<void>();
    const { promise: enteredRemove, resolve: markEnteredRemove } = Promise.withResolvers<void>();

    const wl = new ProfileWhitelist({
      userDataDir: userData,
      catalog: catalogOf(() => ({ profiles, digest, rev: 1, ...removal })),
      onProfileRemoved: async () => {
        markEnteredRemove();
        await holdRemove;
      },
    });
    wl.sync();

    // 1. While clearData('work') is awaiting clear, deletePartition('work') fails closed.
    const { promise: holdClear, resolve: releaseClear } = Promise.withResolvers<void>();
    const { promise: enteredClear, resolve: markEnteredClear } = Promise.withResolvers<void>();
    const clearInflight = wl.clearData({ profileId: 'work', digest, rev: 1 }, async () => {
      markEnteredClear();
      await holdClear;
      return true;
    });
    await enteredClear;
    profiles = [];
    removal = { removedProfile: 'work', removalId: r1 };
    assert.equal(await wl.deletePartition('work', r1), false, 'deletePartition refused while clearData is active');
    assert.equal(existsSync(join(workDir, 'sentinel')), true);
    releaseClear();
    assert.equal(await clearInflight, true);

    // 2. While deletePartition('work', r1) is awaiting onProfileRemoved, case-alias
    //    resolve('Work'), deletePartition('Work'), and clearData('Work') are all blocked.
    const deleteInflight = wl.deletePartition('work', r1);
    await enteredRemove;
    profiles = [{ id: 'Work' }];
    // Even if 'Work' was in allowed, isReclaiming('Work') blocks resolve during reclamation.
    assert.equal(wl.resolve('Work').ok, false);
    assert.equal(await wl.deletePartition('Work', r2), false);
    assert.equal(await wl.clearData({ profileId: 'Work', digest, rev: 1 }, async () => true), false);
    releaseRemove();
    // Second confirm sees 'Work' (case alias) -> directory retained!
    assert.equal(await deleteInflight, false);
    assert.equal(existsSync(join(workDir, 'sentinel')), true);
  }),
);

test(
  'mixed-case profile deletion targets Electron lowercased partition and fails closed when the profile is recreated meanwhile',
  withTempDir(async (userData) => {
    const partDir = join(userData, 'Partitions');
    const lowerDir = join(partDir, 'profile-mixed');
    mkdirSync(lowerDir, { recursive: true });
    writeFileSync(join(lowerDir, 'sentinel'), 'keep');

    const r1 = 'd'.repeat(64);
    const r2 = 'e'.repeat(64);
    let removalId = r1;
    let reads = 0;
    const wl = new ProfileWhitelist({
      userDataDir: userData,
      // The confirmation after the session was cleared reads Mixed recreated.
      catalog: catalogOf(() => ({
        profiles: ++reads >= 2 && removalId === r1 ? [{ id: 'Mixed' }] : [],
        removedProfile: 'Mixed',
        removalId,
      })),
    });
    assert.equal(await wl.deletePartition('Mixed', r1), false, 'recreated profile retains partition');
    assert.equal(existsSync(join(lowerDir, 'sentinel')), true);

    // With a fresh receipt and no recreation, Mixed removes Electron's lowercased profile-mixed.
    removalId = r2;
    assert.equal(await wl.deletePartition('Mixed', r2), true);
    assert.equal(existsSync(lowerDir), false);
  }),
);

test(
  'an unreadable catalog or a superseded receipt during session clear retains the profile partition',
  withTempDir(async (userData) => {
    const partDir = join(userData, 'Partitions');

    // 1. Unreadable catalog on the second confirm (after the first confirm and clearSession) retains partition.
    {
      const dir = join(partDir, 'profile-unreadable');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'sentinel'), 'keep');
      const receipt = '1'.repeat(64);
      let reads = 0;
      const decisions: string[] = [];
      const wl = new ProfileWhitelist({
        userDataDir: userData,
        onReclaimDecision: (d) => decisions.push(d.outcome),
        catalog: catalogOf(() => (++reads === 1 ? { removedProfile: 'unreadable', removalId: receipt } : undefined)),
      });
      assert.equal(await wl.deletePartition('unreadable', receipt), false);
      assert.deepEqual(decisions, ['catalog_unavailable']);
      assert.equal(existsSync(join(dir, 'sentinel')), true);
    }

    // 2. Receipt superseded/cleared during session clear (even while profile remains absent) retains partition.
    {
      const dir = join(partDir, 'profile-superseded');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'sentinel'), 'keep');
      const r1 = '5'.repeat(64);
      const r2 = '6'.repeat(64);
      let removal: Listing = { removedProfile: 'superseded', removalId: r1 };
      const decisions: string[] = [];
      const wl = new ProfileWhitelist({
        userDataDir: userData,
        onReclaimDecision: (d) => decisions.push(d.outcome),
        catalog: catalogOf(() => removal),
        onProfileRemoved: () => {
          // Another profile removal or external edit supersedes r1 while profile stays unlisted.
          removal = { removedProfile: 'other', removalId: r2 };
        },
      });
      assert.equal(await wl.deletePartition('superseded', r1), false);
      assert.deepEqual(decisions, ['receipt_unconfirmed']);
      assert.equal(existsSync(join(dir, 'sentinel')), true);
    }
  }),
);
