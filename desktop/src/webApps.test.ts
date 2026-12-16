// Desktop Web Apps partition whitelist, cleanup, and favicon cache tests (PLAN.md §13 Step 2):
// - Strict profile whitelist synced from built-in Hub `/api/web-apps`.
// - Refuses unknown and deleted profiles; allows default `persist:browser`.
// - Deleting a profile clears its partition (callback + `<userData>/Partitions/profile-<id>`).
// - Startup preserves unlisted partitions. Explicit deletion checks identity before and after clearing.
// - Favicon cache enforces max 64 icons and max 32 KiB per icon with LRU eviction on memory & disk.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { APP_ORIGIN } from './origin';
import { BROWSER_PARTITION } from './policy';
import {
  FaviconCache,
  MAX_FAVICON_BYTES,
  MAX_FAVICON_ICONS,
  parseWebAppsApps,
  parseWebAppsProfileIds,
  profileUserAgentModes,
  ProfileWhitelist,
} from './webApps';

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

test('parseWebAppsProfileIds validates IDs and enforces 64-profile cap', () => {
  assert.deepEqual(
    parseWebAppsProfileIds({
      version: 1,
      profiles: [
        { id: 'work', name: 'Work', color: 'blue' },
        { id: 'personal_1', name: 'Personal', color: '#09f' },
      ],
    }),
    ['work', 'personal_1'],
  );
  assert.equal(parseWebAppsProfileIds({ profiles: [{ id: '../evil', name: 'Bad', color: 'red' }] }), undefined);
  assert.equal(parseWebAppsProfileIds({ profiles: [{ id: '', name: 'Bad', color: 'red' }] }), undefined);
  assert.equal(parseWebAppsProfileIds({ profiles: [{ id: 'a' }, { id: 'a' }] }), undefined);
  const tooMany = Array.from({ length: 65 }, (_, i) => ({ id: `p${i}`, name: `P${i}`, color: 'blue' }));
  assert.equal(parseWebAppsProfileIds({ profiles: tooMany }), undefined);
});

test(
  'ProfileWhitelist syncs from /api/web-apps, refuses unknown/deleted profiles, retains unlisted partitions on startup, and clears deleted partitions',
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
    let hubOk = false;
    let hubProfiles = ['work', 'personal'];
    const removedCallbacks: string[] = [];

    const wl = new ProfileWhitelist({
      hub: {
        fetch: async (path) => {
          assert.equal(path, '/api/web-apps?cleanup=explicit');
          if (!hubOk) return { ok: false, json: async () => ({}) };
          return {
            ok: true,
            json: async () => ({
              version: 1,
              removedProfile,
              removalId: 'a'.repeat(64),
              apps: [],
              profiles: hubProfiles.map((id) => ({ id, name: id, color: 'blue' })),
            }),
          };
        },
      },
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
    assert.deepEqual(await wl.sync(), { ok: false, profiles: [] });
    assert.equal(existsSync(join(partDir, 'profile-orphan')), true);

    // Successful startup sync populates whitelist without deleting partitions.
    hubOk = true;
    assert.deepEqual(await wl.sync(), { ok: true, profiles: ['personal', 'work'] });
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

    // deletePartition refuses while profile is still active in /api/web-apps.
    assert.equal(await wl.deletePartition('work', 'a'.repeat(64)), false);
    assert.equal(existsSync(join(partDir, 'profile-work')), true);

    // After removing `work` from /api/web-apps, deletePartition clears its partition and marks it deleted.
    hubProfiles = ['personal'];
    await wl.sync();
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
      hub: {
        fetch: async () => ({ ok: true, json: async () => ({ version: 1, apps: [], profiles: [], removedProfile: 'work', removalId }) }),
      },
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
      hub: {
        fetch: async () => ({
          ok: true,
          json: async () => ({ version: 1, apps: [], profiles, removedProfile: 'work', removalId: 'a'.repeat(64) }),
        }),
      },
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
        hub: {
          fetch: async () => {
            if (++reads === 1 && phase === 'read') replace();
            return {
              ok: true,
              json: async () => ({ version: 1, apps: [], profiles: [], removedProfile: phase, removalId: 'a'.repeat(64) }),
            };
          },
        },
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

test('parseWebAppsApps keeps id, address, profile, user agent and whether the icon is detected; fails closed on what does not read', () => {
  const apps = parseWebAppsApps({
    apps: [
      { id: 'chat', name: 'Chat', url: 'https://chatgpt.com/', profile: 'work', userAgent: 'embedded' },
      { id: 'mail', name: 'Mail', url: 'https://mail.example.com/', icon: { kind: 'lucide', name: 'mail' } },
      { id: 'docs', name: 'Docs', url: 'https://docs.example.com/', icon: { kind: 'auto' } },
    ],
  });
  assert.deepEqual(apps, [
    { id: 'chat', url: 'https://chatgpt.com/', profile: 'work', userAgent: 'embedded', autoIcon: true },
    { id: 'mail', url: 'https://mail.example.com/', userAgent: 'standard', autoIcon: false },
    { id: 'docs', url: 'https://docs.example.com/', userAgent: 'standard', autoIcon: true },
  ]);
  assert.deepEqual(parseWebAppsApps({ profiles: [] }), []);
  for (const bad of [
    { apps: [{ id: '../x', url: 'https://x.example.com/' }] },
    { apps: [{ id: 'a', url: 'https://x.example.com/', userAgent: 'chrome' }] },
    { apps: [{ id: 'a', url: 'https://x.example.com/', profile: 'a/b' }] },
    { apps: [{ id: 'a', url: 42 }] },
    {
      apps: [
        { id: 'a', url: 'https://a.example.com/' },
        { id: 'a', url: 'https://b.example.com/' },
      ],
    },
    { apps: Array.from({ length: 65 }, (_, i) => ({ id: `a${i}`, url: 'https://x.example.com/' })) },
    { apps: 'x' },
  ]) {
    assert.equal(parseWebAppsApps(bad), undefined, JSON.stringify(bad).slice(0, 80));
  }
  // A profile's mode is its apps'; the Default partition is never in the map.
  assert.deepEqual([...profileUserAgentModes(apps!)], [['work', 'embedded']]);
});

test("ProfileWhitelist reports each partition's user agent mode (Default always standard) and the synced apps", async () => {
  let reply: unknown = {
    version: 1,
    profiles: [
      { id: 'work', name: 'Work', color: 'blue' },
      { id: 'home', name: 'Home', color: 'red' },
    ],
    apps: [{ id: 'chat', url: 'https://chatgpt.com/', profile: 'work', userAgent: 'embedded' }],
  };
  const synced: string[][] = [];
  const wl = new ProfileWhitelist({
    hub: { fetch: async () => ({ ok: true, json: async () => reply }) },
    userDataDir: '',
    onAppsSynced: (apps) => synced.push(apps.map((a) => a.id)),
  });
  assert.equal(wl.userAgentMode('work'), 'standard', 'nothing known before the first sync');
  await wl.sync();
  assert.equal(wl.userAgentMode(), 'standard');
  assert.equal(wl.userAgentMode('work'), 'embedded');
  assert.equal(wl.userAgentMode('home'), 'standard');
  assert.deepEqual(
    wl.apps().map((a) => a.id),
    ['chat'],
  );
  assert.deepEqual(synced, [['chat']]);

  // A sync whose apps do not read fails closed and keeps the previous state.
  reply = { profiles: [{ id: 'work', name: 'Work', color: 'blue' }], apps: [{ id: 'chat', url: 'https://chatgpt.com/', userAgent: 'x' }] };
  assert.equal((await wl.sync()).ok, false);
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

test("clears the site data of the Default profile or a profile the hub's list names, nothing else", async () => {
  const catalog = { digest: 'a'.repeat(64), rev: 1 };
  const target = { profileId: 'work', ...catalog };
  const wl = new ProfileWhitelist({
    hub: {
      fetch: async () => ({
        ok: true,
        json: async () => ({ version: 1, apps: [], profiles: [{ id: 'work', name: 'Work', color: 'blue' }], ...catalog }),
      }),
    },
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
  assert.equal(await wl.clearData({ ...target, profileId: 'home' }, clear), false, 'a profile the hub does not list');
  assert.equal(await wl.clearData({ ...target, profileId: '../work' }, clear), false, 'not a profile id');
  assert.equal(await wl.clearData({ ...target, digest: 'b'.repeat(64) }, clear), false, 'catalog changed');
  catalog.rev += 2;
  assert.equal(await wl.clearData(target, clear), false, 'an identical profile was recreated');
  assert.deepEqual(cleared, ['persist:browser', 'persist:profile-work']);
});

test('a second sync during a pending profile read rechecks the whitelist', async () => {
  const { promise: pending, resolve: release } = Promise.withResolvers<void>();
  let calls = 0;
  const published: string[][] = [];
  const wl = new ProfileWhitelist({
    userDataDir: '',
    onAppsSynced: () => {
      published.push(wl.list());
    },
    hub: {
      fetch: async () => {
        const first = ++calls === 1;
        if (first) await pending;
        return {
          ok: true,
          json: async () => ({ version: 1, apps: [], profiles: first ? [{ id: 'work', name: 'Work', color: 'blue' }] : [] }),
        };
      },
    },
  });
  const first = wl.sync();
  const latest = wl.sync();
  release();
  await Promise.all([first, latest]);
  assert.equal(calls, 2);
  assert.deepEqual(published, [[]]);
  assert.equal(wl.resolve('work').ok, false);
});

test(
  'a failed refresh disables live profiles without clearing their storage and recovery permits new views',
  withTempDir(async (dir) => {
    let valid = true;
    const disabled: string[] = [];
    const cleared: string[] = [];
    const wl = new ProfileWhitelist({
      userDataDir: dir,
      hub: { fetch: async () => ({ ok: true, json: async () => ({ version: valid ? 1 : 2, profiles: [{ id: 'work' }], apps: [] }) }) },
      onProfileDisabled: (id) => disabled.push(id),
      onProfileRemoved: (id) => {
        cleared.push(id);
      },
    });
    await wl.sync();
    assert.equal(wl.resolve('work').ok, true);
    valid = false;
    await wl.sync();
    await wl.sync();
    assert.equal(wl.resolve('work').ok, false);
    assert.deepEqual(disabled, ['work']);
    assert.deepEqual(cleared, []);
    valid = true;
    await wl.sync();
    assert.equal(wl.resolve('work').ok, true);
  }),
);
