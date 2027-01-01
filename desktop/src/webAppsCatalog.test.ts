// This computer's Web Apps & Profiles catalog (webAppsCatalog.ts): what it
// accepts and stores, its guards against stale saves and hand edits, and the
// receipt that lets the whitelist delete a removed profile's partition.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { extended } from './extended';
import { hooks as userfileHooks } from '../../backend/shared/host/userfile';
import { SLUG } from '../../backend/shared/lib/brand';
import { MAX_WEB_APP_ICON_BYTES, MAX_WEB_APPS, MAX_WEB_PROFILES, WEB_APP_ICON_NAMES } from '@workspace/desktop-contract/contract/webApps';
import { ProfileWhitelist } from './webApps';
import { isWebAppIconDataUrl, parseWebAppsDoc, webAppUrl, WebAppsCatalog, type WebAppsDoc } from './webAppsCatalog';

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'webapps-catalog-'));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

const work = { id: 'work', name: 'Work', color: 'blue' };

test(
  'rejects an oversized encoded URL before replacing a readable catalog',
  withTempDir((dir) => {
    const catalog = new WebAppsCatalog(join(dir, 'web-apps.json'));
    const base = saveOver(catalog, { apps: [], profiles: [work] });
    const apps = [{ id: 'a', name: 'A', url: 'https://example.com/' + '汉'.repeat(240) }];
    assert.deepEqual(catalog.saveFor({ ...base, apps }), { ok: false, error: 'bad_request' });
    assert.deepEqual(catalog.snapshot(), base);
  }),
);

/** Saves doc over what the catalog holds now (its digest and revision). */
function saveOver(catalog: WebAppsCatalog, doc: Omit<WebAppsDoc, 'version'> & { deleteProfile?: string }) {
  const { digest, rev } = catalog.snapshot();
  return catalog.save({ version: 1, ...doc, digest, rev });
}

/** The refusal's code of what fn throws. */
function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
}

/** Changes the file's timestamps so that a same-size rewrite reads as an edit. */
function touch(file: string, seconds: number) {
  const at = new Date(Date.now() + seconds * 1000);
  utimesSync(file, at, at);
}

test('a Web App starts at an http(s) address without credentials, never the app’s own', () => {
  for (const url of [
    'https://example.com/',
    'https://github.com/org/repo?tab=issues#top',
    'http://localhost:3000/dashboard',
    'http://127.0.0.1:5173/',
    'http://[::1]:7780/',
  ])
    assert.equal(webAppUrl(url), new URL(url).href, url);
  for (const bad of [
    '',
    '/api/backend/settings',
    'http:/relative',
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
    'file:///etc/passwd',
    'mailto:user@example.com',
    'ws://example.com/ws',
    'https://user:pass@example.com/',
    'https://@example.com/',
    'https://example.com/\npath',
    'https://exa\u200bmple.com/',
    ' https://example.com/',
    `https://example.com/${'a'.repeat(2050)}`,
    `https://${SLUG}.localhost/`,
    `http://${SLUG}.localhost:8080/api`,
    `https://${SLUG.toUpperCase()}.LOCALHOST./`,
    `https://hub1.hub.${SLUG}.localhost/`,
    `https://m1.code.hub1.${SLUG}.localhost/`,
  ])
    assert.equal(webAppUrl(bad), undefined, JSON.stringify(bad));
});

test(
  'persists web-apps.json with mode 0600, follows hand edits and fails closed on one that does not read',
  withTempDir((dir) => {
    const file = join(dir, 'web-apps.json');
    const catalog = new WebAppsCatalog(file);
    catalog.load();
    assert.deepEqual({ ...catalog.snapshot(), digest: '' }, { version: 1, apps: [], profiles: [], rev: 0, digest: '' });
    const changed: number[] = [];
    catalog.onChange((rev) => changed.push(rev));

    const saved = saveOver(catalog, {
      profiles: [{ id: 'work', name: 'Work', color: '#3b82f6' }],
      apps: [
        { id: 'gh', name: 'GitHub', url: 'https://github.com', profile: 'work' },
        { id: 'docs', name: 'Docs', url: 'https://example.com/docs' },
      ],
    });
    const stored = {
      version: 1,
      profiles: [{ id: 'work', name: 'Work', color: '#3b82f6' }],
      apps: [
        { id: 'gh', name: 'GitHub', url: 'https://github.com/', profile: 'work' },
        { id: 'docs', name: 'Docs', url: 'https://example.com/docs' },
      ],
    };
    assert.deepEqual({ ...saved, digest: '' }, { ...stored, rev: 1, digest: '' });
    assert.deepEqual(changed, [1]);
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), stored);

    // Another instance reads what was saved.
    const second = new WebAppsCatalog(file);
    second.load();
    assert.equal(second.snapshot().digest, saved.digest);

    // A hand edit is a new revision; one that does not read makes the catalog
    // unavailable until it is repaired.
    writeFileSync(file, JSON.stringify({ version: 1, apps: [], profiles: [] }));
    touch(file, 60);
    assert.deepEqual(catalog.snapshot().profiles, []);
    assert.deepEqual(changed, [1, 2]);
    for (const [bad, at] of [
      ['{ broken json', 120],
      ['{"version":2,"profiles":[],"apps":[]}', 180],
      [Buffer.from([0x7b, 0xff, 0xfe, 0x7d]), 240],
    ] as const) {
      writeFileSync(file, bad);
      touch(file, at);
      assert.equal(
        codeOf(() => catalog.snapshot()),
        'web_apps_unavailable',
      );
      assert.deepEqual(catalog.read(), { ok: false, error: 'web_apps_unavailable' });
      assert.equal(
        codeOf(() => catalog.save({ version: 1, apps: [], profiles: [], digest: 'f'.repeat(64) })),
        'web_apps_unavailable',
      );
      assert.deepEqual(readFileSync(file), Buffer.from(bad));
      writeFileSync(file, JSON.stringify({ version: 1, apps: [], profiles: [] }));
      touch(file, at + 30);
      assert.equal(catalog.read().ok, true, 'recovers without a restart');
    }
    // A file that disappears cannot tell that its profiles were removed.
    rmSync(file);
    assert.equal(
      codeOf(() => catalog.snapshot()),
      'web_apps_unavailable',
    );
  }),
);

extended(
  'watch follows hand edits as they happen and stops on abort',
  withTempDir(async (dir) => {
    const file = join(dir, 'web-apps.json');
    const catalog = new WebAppsCatalog(file);
    catalog.load();
    const ac = new AbortController();
    const changed = new Promise<number>((resolve) => {
      const off = catalog.onChange((rev) => {
        off();
        resolve(rev);
      });
    });
    const done = catalog.watch(ac.signal, 10);
    // The watcher itself intentionally does not keep Node alive.
    const deadline = setTimeout(() => ac.abort(), 15_000);
    try {
      writeFileSync(file, JSON.stringify({ version: 1, profiles: [], apps: [{ id: 'a1', name: 'A1', url: 'https://example.com/' }] }));
      assert.equal(await Promise.race([changed, done]), 1);
      assert.deepEqual(
        catalog.snapshot().apps.map((a) => a.id),
        ['a1'],
      );
    } finally {
      clearTimeout(deadline);
      ac.abort();
      await done;
    }
  }),
);

test('limits and the rules of names, ids, profiles and colors', () => {
  const profiles = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `Profile ${i}`, color: 'blue' }));
  const apps = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `a${i}`, name: `App ${i}`, url: `https://app${i}.example.com` }));
  const full = parseWebAppsDoc({ version: 1, profiles: profiles(MAX_WEB_PROFILES), apps: apps(MAX_WEB_APPS) });
  assert.deepEqual([full.profiles.length, full.apps.length], [MAX_WEB_PROFILES, MAX_WEB_APPS]);
  for (const doc of [
    { version: 1, profiles: [], apps: apps(MAX_WEB_APPS + 1) },
    { version: 1, profiles: profiles(MAX_WEB_PROFILES + 1), apps: [] },
    { version: 2, apps: [], profiles: [] },
    { version: 1, apps: [], profiles: [{ id: '../evil', name: 'Bad', color: 'blue' }] },
    { version: 1, apps: [], profiles: [{ id: 'a/b', name: 'Bad', color: 'blue' }] },
    { version: 1, apps: [], profiles: [work, { ...work, name: 'Two' }] },
    {
      version: 1,
      profiles: [],
      apps: [
        { id: 'dup', name: 'One', url: 'https://one.example.com' },
        { id: 'dup', name: 'Two', url: 'https://two.example.com' },
      ],
    },
    { version: 1, profiles: [], apps: [{ id: 'a1', name: 'App', url: 'https://example.com', profile: 'missing' }] },
    { version: 1, profiles: [], apps: [{ id: 'a1', name: 'App', url: `https://${SLUG}.localhost/api/backend/settings?secret=leak` }] },
    { version: 1, profiles: [{ id: 'p1', name: 'Work', color: 'red;background:url(x)' }], apps: [] },
    { version: 1, profiles: [{ id: 'p1', name: 'Bad\nName', color: '#fff' }], apps: [] },
    { version: 1, profiles: [{ id: 'p1', name: '   ', color: '#fff' }], apps: [] },
  ]) {
    let message = '';
    assert.throws(
      () => parseWebAppsDoc(doc),
      (e: Error & { code?: string }) => ((message = e.message), e.code === 'bad_request'),
      JSON.stringify(doc).slice(0, 120),
    );
    assert.ok(!message.includes('leak'), 'a refusal never names an address');
  }
});

test('user agent: embedded needs a profile of its own, apps of one profile agree, standard is stored as nothing', () => {
  const profiles = [work, { id: 'home', name: 'Home', color: 'red' }];
  const saved = parseWebAppsDoc({
    version: 1,
    profiles,
    apps: [
      { id: 'chat', name: 'Chat', url: 'https://chat.example.com', profile: 'work', userAgent: 'embedded' },
      { id: 'mail', name: 'Mail', url: 'https://mail.example.com', profile: 'work', userAgent: 'embedded' },
      { id: 'docs', name: 'Docs', url: 'https://docs.example.com', profile: 'home', userAgent: 'standard' },
      { id: 'web', name: 'Web', url: 'https://example.com', userAgent: null, profile: null },
    ],
  });
  assert.deepEqual(
    saved.apps.map((a) => [a.id, a.userAgent]),
    [
      ['chat', 'embedded'],
      ['mail', 'embedded'],
      ['docs', undefined],
      ['web', undefined],
    ],
  );
  assert.equal('userAgent' in saved.apps[2]!, false);
  assert.equal('profile' in saved.apps[3]!, false);
  const one = (app: Record<string, unknown>) => () => parseWebAppsDoc({ version: 1, profiles, apps: [app] });
  // The Default profile (persist:browser) keeps one user agent: embedded needs a profile.
  assert.throws(one({ id: 'x', name: 'X', url: 'https://x.example.com', userAgent: 'embedded' }), /needs a profile/);
  assert.throws(one({ id: 'x', name: 'X', url: 'https://x.example.com', profile: 'work', userAgent: 'chrome' }), /invalid user agent/);
  // Apps of one profile share its partition, so they share its user agent.
  assert.throws(
    () =>
      parseWebAppsDoc({
        version: 1,
        profiles,
        apps: [
          { id: 'a', name: 'A', url: 'https://a.example.com', profile: 'work', userAgent: 'embedded' },
          { id: 'b', name: 'B', url: 'https://b.example.com', profile: 'work' },
        ],
      }),
    /differs from app 1/,
  );
});

test('newTabMenu: only false is stored (absent lists the app in the new-tab menu)', () => {
  const saved = parseWebAppsDoc({
    version: 1,
    profiles: [],
    apps: [
      { id: 'a', name: 'A', url: 'https://a.example.com', newTabMenu: false },
      { id: 'b', name: 'B', url: 'https://b.example.com', newTabMenu: true },
      { id: 'c', name: 'C', url: 'https://c.example.com', newTabMenu: null },
    ],
  });
  assert.deepEqual(
    saved.apps.map((a) => a.newTabMenu),
    [false, undefined, undefined],
  );
  assert.throws(() =>
    parseWebAppsDoc({ version: 1, profiles: [], apps: [{ id: 'x', name: 'X', url: 'https://x.example.com', newTabMenu: 'no' }] }),
  );
});

test('icon: auto is stored as nothing, lucide names are curated, images are bounded raster data URLs of the type they declare', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  const pngUrl = `data:image/png;base64,${png.toString('base64')}`;
  const saved = parseWebAppsDoc({
    version: 1,
    profiles: [],
    apps: [
      { id: 'a', name: 'A', url: 'https://a.example.com', icon: { kind: 'auto' } },
      { id: 'b', name: 'B', url: 'https://b.example.com', icon: { kind: 'lucide', name: WEB_APP_ICON_NAMES[1] } },
      { id: 'c', name: 'C', url: 'https://c.example.com', icon: { kind: 'image', data: pngUrl } },
    ],
  });
  assert.deepEqual(
    saved.apps.map((a) => a.icon),
    [undefined, { kind: 'lucide', name: WEB_APP_ICON_NAMES[1] }, { kind: 'image', data: pngUrl }],
  );

  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const tooBig = Buffer.concat([png, Buffer.alloc(MAX_WEB_APP_ICON_BYTES)]);
  for (const icon of [
    { kind: 'lucide', name: 'not-an-icon' },
    { kind: 'lucide', name: 'globe', extra: 1 },
    { kind: 'image', data: `data:image/svg+xml;base64,${svg.toString('base64')}` },
    { kind: 'image', data: `data:image/png;base64,${svg.toString('base64')}` },
    { kind: 'image', data: `data:image/png;base64,${jpeg.toString('base64')}` },
    { kind: 'image', data: `data:image/gif;base64,${png.toString('base64')}` },
    { kind: 'image', data: `data:image/png;base64,${tooBig.toString('base64')}` },
    { kind: 'image', data: 'data:image/png;base64,' },
    { kind: 'image', data: 'https://example.com/icon.png' },
    { kind: 'other' },
    'globe',
    [],
  ])
    assert.throws(
      () => parseWebAppsDoc({ version: 1, profiles: [], apps: [{ id: 'x', name: 'X', url: 'https://x.example.com', icon }] }),
      /app 1: invalid icon/,
      JSON.stringify(icon).slice(0, 80),
    );
  // The ICO spellings are one type.
  const ico = Buffer.from([0, 0, 1, 0, 1, 0, 16, 16]);
  assert.equal(isWebAppIconDataUrl(`data:image/vnd.microsoft.icon;base64,${ico.toString('base64')}`), true);
  assert.equal(isWebAppIconDataUrl(`data:image/x-icon;base64,${ico.toString('base64')}`), true);
});

test('stale saves never drop a profile another window created, and a removal needs its name and the revision seen', () => {
  const catalog = new WebAppsCatalog();
  const base = catalog.snapshot();
  const saved = catalog.save({ ...base, profiles: [work] });
  // A save over what was read before is refused, whatever it changes.
  const stale = { ...base, apps: [{ id: 'a', name: 'A', url: 'https://example.com/' }] };
  assert.equal(
    codeOf(() => catalog.save(stale)),
    'web_apps_conflict',
  );
  assert.deepEqual(catalog.snapshot().profiles, [work]);
  // Removing a profile names it and carries the revision it was read at.
  assert.equal(
    codeOf(() => catalog.save({ ...saved, profiles: [] })),
    'web_apps_conflict',
  );
  assert.equal(
    codeOf(() => catalog.save({ ...saved, rev: undefined, profiles: [], deleteProfile: 'work' })),
    'web_apps_conflict',
  );
  const removed = catalog.save({ ...saved, profiles: [], deleteProfile: 'work' });
  assert.match(removed.removalId ?? '', /^[0-9a-f]{64}$/);
  assert.equal(removed.removedProfile, 'work');
  assert.equal(catalog.snapshot().removalId, removed.removalId);
  // Recreating it restores the digest, but not the receipt.
  const restored = catalog.save({ ...removed, profiles: [work] });
  assert.equal(restored.removalId, undefined);
  assert.equal(restored.digest, saved.digest);
  assert.equal(
    codeOf(() => catalog.save({ ...saved, profiles: [], deleteProfile: 'work' })),
    'web_apps_conflict',
    'the revision moved on',
  );
  const again = catalog.save({ ...restored, profiles: [], deleteProfile: 'work' });
  assert.match(again.removalId ?? '', /^[0-9a-f]{64}$/);
  assert.notEqual(again.removalId, removed.removalId);
  // A page is given the refusal's code.
  assert.deepEqual(catalog.saveFor({ ...saved, profiles: [] }), { ok: false, error: 'web_apps_conflict' });
  assert.deepEqual(catalog.saveFor({ ...again, apps: [{ id: '../x', name: 'X', url: 'https://x.example.com' }] }), {
    ok: false,
    error: 'bad_request',
  });
});

test(
  'an edit of the file while a save is written refuses the save without clobbering it or issuing a receipt',
  withTempDir((dir) => {
    const file = join(dir, 'web-apps.json');
    const catalog = new WebAppsCatalog(file);
    catalog.load();
    const saved = saveOver(catalog, { apps: [], profiles: [work] });
    const external = { version: 1, apps: [], profiles: [work, { id: 'ext', name: 'External', color: 'green' }] };
    const syncFile = userfileHooks.syncFile;
    let injected = false;
    userfileHooks.syncFile = (fd, path) => {
      syncFile(fd, path);
      if (injected) return;
      injected = true;
      // Another writer replaces web-apps.json after the save read it and before it is published.
      writeFileSync(file, JSON.stringify(external));
      touch(file, 60);
    };
    try {
      assert.equal(
        codeOf(() => catalog.save({ ...saved, profiles: [], deleteProfile: 'work' })),
        'web_apps_conflict',
      );
    } finally {
      userfileHooks.syncFile = syncFile;
    }
    const after = catalog.snapshot();
    assert.equal(after.removalId, undefined);
    assert.deepEqual(
      after.profiles.map((p) => p.id),
      ['work', 'ext'],
    );
  }),
);

test(
  'a replaced file withdraws a pending receipt even with the same contents, and a case alias suppresses the receipt',
  withTempDir((dir) => {
    const file = join(dir, 'web-apps.json');
    const catalog = new WebAppsCatalog(file);
    catalog.load();
    const upper = { id: 'Work', name: 'Work Upper', color: 'red' };
    const both = saveOver(catalog, { apps: [], profiles: [work, upper] });
    // Electron lowercases partition directories: Work still uses work's.
    const droppedLower = catalog.save({ ...both, profiles: [upper], deleteProfile: 'work' });
    assert.equal(droppedLower.removalId, undefined);
    assert.equal(droppedLower.removedProfile, undefined);
    const droppedLast = catalog.save({ ...droppedLower, profiles: [], deleteProfile: 'Work' });
    assert.equal(droppedLast.removedProfile, 'Work');
    assert.match(droppedLast.removalId ?? '', /^[0-9a-f]{64}$/);
    // A backup restored over it, identical once normalized, still is another file.
    writeFileSync(file, readFileSync(file, 'utf8'));
    touch(file, 120);
    const after = catalog.snapshot();
    assert.equal(after.removalId, undefined);
    assert.equal(after.removedProfile, undefined);
  }),
);

test(
  'a profile a save removed has its partition deleted with the receipt of that save',
  withTempDir(async (dir) => {
    const userData = join(dir, 'userData');
    const partition = join(userData, 'Partitions', 'profile-work');
    mkdirSync(partition, { recursive: true });
    const catalog = new WebAppsCatalog(join(dir, 'web-apps.json'));
    catalog.load();
    const disabled: string[] = [];
    const whitelist = new ProfileWhitelist({ catalog, userDataDir: userData, onProfileDisabled: (id) => disabled.push(id) });
    catalog.onChange(() => whitelist.sync());
    const saved = saveOver(catalog, {
      apps: [{ id: 'mail', name: 'Mail', url: 'https://mail.example.com', profile: 'work' }],
      profiles: [work],
    });
    assert.deepEqual(whitelist.resolve('work'), { ok: true, partition: 'persist:profile-work', profile: 'work' });
    const removed = catalog.save({ ...saved, apps: [], profiles: [], deleteProfile: 'work' });
    assert.deepEqual(disabled, ['work'], 'the save disabled its views before it answered');
    assert.equal(await whitelist.deletePartition('work', 'f'.repeat(64)), false, 'another receipt');
    assert.equal(existsSync(partition), true);
    assert.equal(await whitelist.deletePartition('work', removed.removalId!), true);
    assert.equal(existsSync(partition), false);
    assert.deepEqual(whitelist.resolve('work'), { ok: false, error: 'deleted_profile' });
  }),
);
