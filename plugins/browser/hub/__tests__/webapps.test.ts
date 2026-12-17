import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SLUG } from '../../../../backend/shared/lib/brand.ts';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { REPO_ROOT } from '../../../../backend/shared/lib/repo.ts';
import { Http } from '../../../../backend/kernel/http/app.ts';
import { Guard } from '../../../../backend/kernel/http/guard.ts';
import { Pages } from '../../../../backend/kernel/pages.ts';
import { memoryAudit } from '../../../../backend/kernel/testing.ts';
import { hooks as userfileHooks } from '../../../../backend/shared/host/userfile.ts';
import {
  isHubAddress,
  isWebAppIconDataUrl,
  MAX_WEB_APP_ICON_BYTES,
  MAX_WEB_APPS,
  MAX_WEB_PROFILES,
  safeWebUrl,
  WEB_APP_ICON_NAMES,
  WebApps,
  WEBAPPS_MAX_BODY,
  webAppsRoutes,
  WEBAPPS_ROUTE_OWNER,
} from '../webapps/index.ts';

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempFile(name = 'web-apps.json'): string {
  const dir = mkdtempSync(join(tmpdir(), 'webapps-test-'));
  temps.push(dir);
  return join(dir, name);
}

describe('safeWebUrl', () => {
  const desktopOrigin = `https://${SLUG}.localhost`;
  const desktopCtx = { host: `${SLUG}.localhost`, origins: [desktopOrigin] };
  const remoteCtx = { host: `${SLUG}.localhost`, origins: [`https://hub1.hub.${SLUG}.localhost`] };

  test('accepts safe http(s) URLs, loopback ones included: no hub has a loopback address', () => {
    for (const url of [
      'https://example.com/',
      'https://github.com/org/repo?tab=issues#top',
      'http://localhost:3000/dashboard',
      'http://127.0.0.1:5173/',
      'http://127.0.0.1:7780/',
      'http://[::1]:7780/',
      'http://localhost/',
    ]) {
      expect(safeWebUrl(url, desktopCtx)).toBe(new URL(url).href);
      expect(safeWebUrl(url, remoteCtx)).toBe(new URL(url).href);
      expect(safeWebUrl(url)).toBe(new URL(url).href);
    }
  });

  test('rejects non-http(s) schemes, relative URLs, credentials, control chars, and oversized URLs', () => {
    for (const bad of [
      '',
      '/api/settings',
      'http:/relative',
      'http:relative',
      'javascript:alert(1)',
      'data:text/html,<h1>x</h1>',
      'file:///etc/passwd',
      'blob:https://example.com/1',
      'about:blank',
      'mailto:user@example.com',
      'ftp://example.com/file',
      'ws://example.com/ws',
      'https://user:pass@example.com/',
      'https://user@example.com/',
      'https://:pass@example.com/',
      'https://@example.com/',
      'https://example.com/\npath',
      'ht\ttp://example.com/',
      ' https://example.com/',
      `https://example.com/${'a'.repeat(2050)}`,
    ]) {
      expect([bad, safeWebUrl(bad, desktopCtx)]).toEqual([bad, undefined]);
    }
  });

  test("rejects URLs pointing to the app's origin, the hub's own", () => {
    for (const own of [
      `https://${SLUG}.localhost/`,
      `http://${SLUG}.localhost/api/settings`,
      `http://${SLUG}.localhost:8080/`,
      `https://${SLUG}.localhost./`,
      `https://${SLUG.toUpperCase()}.LOCALHOST/api`,
      `https://hub1.hub.${SLUG}.localhost/`,
      `https://m1.code.hub1.${SLUG}.localhost/`,
    ]) {
      for (const ctx of [desktopCtx, remoteCtx, undefined]) expect([own, safeWebUrl(own, ctx)]).toEqual([own, undefined]);
    }
    // An origin the request names is the app's own too.
    expect(safeWebUrl('https://ide.example.com/x', { origins: ['https://ide.example.com'] })).toBeUndefined();
    expect(safeWebUrl('http://ide.example.com/x', { origins: ['https://ide.example.com'] })).toBe('http://ide.example.com/x');
  });

  test('takes the app’s own address as the UI and the desktop shell do (spec/vectors/app-address.json)', () => {
    const vectors = JSON.parse(readFileSync(join(REPO_ROOT, 'spec/vectors/app-address.json'), 'utf8')) as {
      windows: { origin: string; own: string[]; other: string[] }[];
    };
    const fill = (s: string) => s.replaceAll('{slug}', SLUG).replaceAll('{SLUG}', SLUG.toUpperCase());
    for (const w of vectors.windows) {
      const ctx = { origins: [fill(w.origin)] };
      for (const url of w.own) expect([w.origin, url, isHubAddress(new URL(fill(url)), ctx)]).toEqual([w.origin, url, true]);
      for (const url of w.other) expect([w.origin, url, isHubAddress(new URL(fill(url)), ctx)]).toEqual([w.origin, url, false]);
    }
  });
});

describe('WebApps store', () => {
  test('persists web-apps.json with mode 0600 and reloads cleanly', () => {
    const file = tempFile();
    const store = new WebApps(file);
    store.load();
    expect(store.state()).toEqual({ version: 1, apps: [], profiles: [], rev: 0 });

    const saved = store.set({
      version: 1,
      profiles: [{ id: 'work', name: 'Work', color: '#3b82f6' }],
      apps: [
        { id: 'gh', name: 'GitHub', url: 'https://github.com', profile: 'work' },
        { id: 'docs', name: 'Docs', url: 'https://example.com/docs' },
      ],
    });
    expect(saved).toEqual({
      version: 1,
      profiles: [{ id: 'work', name: 'Work', color: '#3b82f6' }],
      apps: [
        { id: 'gh', name: 'GitHub', url: 'https://github.com/', profile: 'work' },
        { id: 'docs', name: 'Docs', url: 'https://example.com/docs' },
      ],
      rev: 1,
    });

    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    const onDisk = JSON.parse(readFileSync(file, 'utf8'));
    expect(onDisk).toEqual({
      version: 1,
      profiles: [{ id: 'work', name: 'Work', color: '#3b82f6' }],
      apps: [
        { id: 'gh', name: 'GitHub', url: 'https://github.com/', profile: 'work' },
        { id: 'docs', name: 'Docs', url: 'https://example.com/docs' },
      ],
    });

    // Reload in a fresh store instance.
    const second = new WebApps(file);
    second.load();
    expect(second.state()).toEqual({ ...saved, rev: 0 });

    // External hand edit applies on reload(); corrupt edit keeps previous good state.
    const changed: number[] = [];
    second.onChange((rev) => changed.push(rev));
    writeFileSync(file, JSON.stringify({ version: 1, apps: [], profiles: [] }));
    const future = new Date(Date.now() + 60_000);
    utimesSync(file, future, future);
    second.reload();
    expect(second.state()).toEqual({ version: 1, apps: [], profiles: [], rev: 1 });
    expect(changed).toEqual([1]);

    writeFileSync(file, '{ broken json');
    const later = new Date(Date.now() + 120_000);
    utimesSync(file, later, later);
    second.reload();
    expect(second.state()).toEqual({ version: 1, apps: [], profiles: [], rev: 2 });
    expect(() => second.snapshot()).toThrow();
    expect(changed).toEqual([1, 2]);
  });

  test('watch reloads event-driven on external file edit and stops cleanly on abort', async () => {
    const file = tempFile();
    const store = new WebApps(file);
    store.load();
    const ac = new AbortController();
    const changed = new Promise<number>((resolve) => {
      const off = store.onChange((rev) => {
        off();
        resolve(rev);
      });
    });
    const done = store.watch(ac.signal, 10);
    writeFileSync(file, JSON.stringify({ version: 1, profiles: [], apps: [{ id: 'a1', name: 'A1', url: 'https://example.com/' }] }));
    expect(await changed).toBe(1);
    expect(store.state().apps.map((a) => a.id)).toEqual(['a1']);
    ac.abort();
    await done;
  });

  test('enforces 64 apps / 64 profiles limits and schema validation', () => {
    const store = new WebApps('');
    const makeProfiles = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `Profile ${i}`, color: 'blue' }));
    const makeApps = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ id: `a${i}`, name: `App ${i}`, url: `https://app${i}.example.com` }));

    // Exactly 64 profiles and 64 apps succeeds.
    const full = store.set({ version: 1, profiles: makeProfiles(MAX_WEB_PROFILES), apps: makeApps(MAX_WEB_APPS) });
    expect([full.profiles.length, full.apps.length]).toEqual([64, 64]);

    // 65 apps or 65 profiles rejected.
    expect(() => store.set({ version: 1, profiles: [], apps: makeApps(MAX_WEB_APPS + 1) })).toThrow(/at most 64 apps/);
    expect(() => store.set({ version: 1, profiles: makeProfiles(MAX_WEB_PROFILES + 1), apps: [] })).toThrow(/at most 64 profiles/);

    // Invalid version, ids (path traversal), duplicates, unknown profile, bad color, control chars.
    const invalidDocs: unknown[] = [
      { version: 2, apps: [], profiles: [] },
      { version: 1, apps: [], profiles: [{ id: '../evil', name: 'Bad', color: 'blue' }] },
      { version: 1, apps: [], profiles: [{ id: 'a/b', name: 'Bad', color: 'blue' }] },
      {
        version: 1,
        apps: [],
        profiles: [
          { id: 'dup', name: 'One', color: 'blue' },
          { id: 'dup', name: 'Two', color: 'rose' },
        ],
      },
      {
        version: 1,
        profiles: [],
        apps: [
          { id: 'dup', name: 'One', url: 'https://one.example.com' },
          { id: 'dup', name: 'Two', url: 'https://two.example.com' },
        ],
      },
      { version: 1, profiles: [], apps: [{ id: 'a1', name: 'App', url: 'https://example.com', profile: 'missing' }] },
      { version: 1, profiles: [{ id: 'p1', name: 'Work', color: 'red;background:url(x)' }], apps: [] },
      { version: 1, profiles: [{ id: 'p1', name: 'Bad\nName', color: '#fff' }], apps: [] },
    ];
    for (const doc of invalidDocs) {
      expect(() => store.set(doc)).toThrow();
    }
  });

  test('user agent: embedded needs a profile of its own, apps of one profile agree, standard is stored as nothing', () => {
    const store = new WebApps('');
    const profiles = [
      { id: 'work', name: 'Work', color: 'blue' },
      { id: 'home', name: 'Home', color: 'red' },
    ];
    const saved = store.set({
      version: 1,
      profiles,
      apps: [
        { id: 'chat', name: 'Chat', url: 'https://chat.example.com', profile: 'work', userAgent: 'embedded' },
        { id: 'mail', name: 'Mail', url: 'https://mail.example.com', profile: 'work', userAgent: 'embedded' },
        { id: 'docs', name: 'Docs', url: 'https://docs.example.com', profile: 'home', userAgent: 'standard' },
        { id: 'web', name: 'Web', url: 'https://example.com', userAgent: null },
      ],
    });
    expect(saved.apps.map((a) => [a.id, a.userAgent])).toEqual([
      ['chat', 'embedded'],
      ['mail', 'embedded'],
      ['docs', undefined],
      ['web', undefined],
    ]);
    expect('userAgent' in saved.apps[2]!).toBe(false);

    // The Default profile (persist:browser) keeps one user agent: embedded needs a profile.
    expect(() =>
      store.set({ version: 1, profiles, apps: [{ id: 'x', name: 'X', url: 'https://x.example.com', userAgent: 'embedded' }] }),
    ).toThrow(/needs a profile/);
    // Apps of one profile share its partition, so they share its user agent.
    expect(() =>
      store.set({
        version: 1,
        profiles,
        apps: [
          { id: 'a', name: 'A', url: 'https://a.example.com', profile: 'work', userAgent: 'embedded' },
          { id: 'b', name: 'B', url: 'https://b.example.com', profile: 'work' },
        ],
      }),
    ).toThrow(/differs from app 1/);
    expect(() =>
      store.set({
        version: 1,
        profiles,
        apps: [{ id: 'x', name: 'X', url: 'https://x.example.com', profile: 'work', userAgent: 'chrome' }],
      }),
    ).toThrow(/invalid user agent/);
  });

  test('newTabMenu: only false is stored (absent lists the app in the new-tab menu), other values are refused', () => {
    const store = new WebApps('');
    const saved = store.set({
      version: 1,
      profiles: [],
      apps: [
        { id: 'a', name: 'A', url: 'https://a.example.com', newTabMenu: false },
        { id: 'b', name: 'B', url: 'https://b.example.com', newTabMenu: true },
        { id: 'c', name: 'C', url: 'https://c.example.com' },
      ],
    });
    expect(saved.apps.map((a) => a.newTabMenu)).toEqual([false, undefined, undefined]);
    expect('newTabMenu' in saved.apps[1]!).toBe(false);
    expect(() =>
      store.set({ version: 1, profiles: [], apps: [{ id: 'x', name: 'X', url: 'https://x.example.com', newTabMenu: 'no' }] }),
    ).toThrow();
  });

  test('icon: auto is stored as nothing, lucide names are curated, images are bounded raster data URLs of the type they declare', () => {
    const store = new WebApps('');
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    const pngUrl = `data:image/png;base64,${png.toString('base64')}`;
    const saved = store.set({
      version: 1,
      profiles: [],
      apps: [
        { id: 'a', name: 'A', url: 'https://a.example.com', icon: { kind: 'auto' } },
        { id: 'b', name: 'B', url: 'https://b.example.com', icon: { kind: 'lucide', name: WEB_APP_ICON_NAMES[1] } },
        { id: 'c', name: 'C', url: 'https://c.example.com', icon: { kind: 'image', data: pngUrl } },
      ],
    });
    expect(saved.apps.map((a) => a.icon)).toEqual([
      undefined,
      { kind: 'lucide', name: WEB_APP_ICON_NAMES[1] },
      { kind: 'image', data: pngUrl },
    ]);
    expect(isWebAppIconDataUrl(pngUrl)).toBe(true);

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
      { kind: 'image', data: `data:image/png,${png.toString('base64')}` },
      { kind: 'image', data: 'https://example.com/icon.png' },
      { kind: 'other' },
      'globe',
      [],
    ]) {
      let message = '';
      try {
        store.set({ version: 1, profiles: [], apps: [{ id: 'x', name: 'X', url: 'https://x.example.com', icon }] });
      } catch (e) {
        message = (e as Error).message;
      }
      expect([icon, message]).toEqual([icon, 'app 1: invalid icon']);
    }
    // The ICO spellings are one type.
    const ico = Buffer.from([0, 0, 1, 0, 1, 0, 16, 16]);
    expect(isWebAppIconDataUrl(`data:image/vnd.microsoft.icon;base64,${ico.toString('base64')}`)).toBe(true);
    expect(isWebAppIconDataUrl(`data:image/x-icon;base64,${ico.toString('base64')}`)).toBe(true);

    // 64 apps with the largest icons fit in one PUT body.
    const largest = Buffer.concat([png, Buffer.alloc(MAX_WEB_APP_ICON_BYTES - png.byteLength)]);
    const data = `data:image/png;base64,${largest.toString('base64')}`;
    expect(isWebAppIconDataUrl(data)).toBe(true);
    const doc = {
      version: 1,
      profiles: [],
      apps: Array.from({ length: MAX_WEB_APPS }, (_, i) => ({
        id: `a${i}`,
        name: 'N'.repeat(64),
        url: `https://app${i}.example.com/${'p'.repeat(2000)}`,
        icon: { kind: 'image', data },
        newTabMenu: false,
      })),
    };
    expect(store.set(doc).apps).toHaveLength(MAX_WEB_APPS);
    expect(JSON.stringify(doc).length).toBeLessThan(WEBAPPS_MAX_BODY);
  });
});

describe('/api/web-apps routes', () => {
  function setupRoutes() {
    const file = tempFile();
    const webApps = new WebApps(file);
    const audit = memoryAudit();
    const desktopOrigin = `https://${SLUG}.localhost`;
    const http = new Http({
      guard: new Guard({ allowedOrigins: [desktopOrigin] }),
      audit: audit.audit,
      logger: discard,
      machine: () => undefined,
    });
    const pages = new Pages({ logger: discard, audit: audit.audit });
    const desktopEvents: Array<Record<string, unknown>> = [];
    const remoteEvents: Array<Record<string, unknown>> = [];
    pages.connect(
      { send: (d) => void desktopEvents.push(JSON.parse(d as string) as Record<string, unknown>), buffered: 0, close() {} },
      { client: 'desktop', who: {} },
    );
    pages.connect(
      { send: (d) => void remoteEvents.push(JSON.parse(d as string) as Record<string, unknown>), buffered: 0, close() {} },
      { client: 'remote', who: {} },
    );
    const stop = webAppsRoutes(http, { webApps, pages });
    const req = async (method: string, opts: { desktop?: boolean; body?: unknown; host?: string; origin?: string; path?: string } = {}) => {
      const desktop = opts.desktop ?? true;
      const host = opts.host ?? `${SLUG}.localhost`;
      const origin = opts.origin ?? desktopOrigin;
      const headers: Record<string, string> = { Host: host, Origin: origin };
      let body: string | undefined;
      if (opts.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
      }
      const res = await http.app.request(
        opts.path ?? (method === 'GET' ? '/api/web-apps?cleanup=explicit' : '/api/web-apps'),
        { method, headers, body },
        desktop ? { desktop } : { desktop, remote: '127.0.0.1', deviceId: 'dev-1' },
      );
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    return { file, webApps, audit, desktopEvents, remoteEvents, req, stop };
  }

  test('owner is ui and remote clients always receive 404', async () => {
    expect(WEBAPPS_ROUTE_OWNER).toBe('ui');
    const s = setupRoutes();
    const getRes = await s.req('GET', { desktop: false });
    expect([getRes.status, getRes.body.error]).toEqual([404, 'not_found']);
    const putRes = await s.req('PUT', { desktop: false, body: { version: 1, apps: [], profiles: [] } });
    expect([putRes.status, putRes.body.error]).toEqual([404, 'not_found']);
    s.stop();
  });

  test('a legacy reader cannot use an empty or incomplete list to sweep unlisted profiles', async () => {
    const s = setupRoutes();
    try {
      for (const profiles of [[], [{ id: 'work', name: 'Work', color: 'blue' }]]) {
        writeFileSync(s.file, JSON.stringify({ version: 1, profiles, apps: [] }));
        for (const path of ['/api/web-apps', '/api/web-apps?cleanup=sweep']) {
          const legacy = await s.req('GET', { path });
          expect(legacy.status).toBe(409);
          expect(legacy.body.profiles).toBeUndefined();
        }
        expect((await s.req('GET')).body.profiles).toEqual(profiles);
      }
    } finally {
      s.stop();
    }
  });

  test('unreadable catalogs fail closed and recover without a restart', async () => {
    for (const bad of ['{', '{"version":2,"profiles":[],"apps":[]}']) {
      const s = setupRoutes();
      writeFileSync(s.file, bad);
      expect(() => s.webApps.load()).toThrow();
      expect((await s.req('GET')).status).toBe(503);
      expect((await s.req('PUT', { body: { version: 1, profiles: [], apps: [] } })).status).toBe(503);
      expect(readFileSync(s.file, 'utf8')).toBe(bad);
      writeFileSync(s.file, JSON.stringify({ version: 1, profiles: [], apps: [] }));
      expect((await s.req('GET')).status).toBe(200);
      rmSync(s.file);
      expect((await s.req('GET')).status).toBe(503);
      s.stop();
    }
  });

  test('stale app edits never drop a profile created by another window', async () => {
    const s = setupRoutes();
    const base = (await s.req('GET')).body;
    const profile = { id: 'work', name: 'Work', color: 'blue' };
    const saved = await s.req('PUT', { body: { ...base, profiles: [profile] } });
    expect(saved.status).toBe(200);
    const stale = await s.req('PUT', { body: { ...base, apps: [{ id: 'a', name: 'A', url: 'https://example.com/' }] } });
    expect(stale.status).toBe(409);
    expect((await s.req('GET')).body.profiles).toEqual([profile]);
    expect((await s.req('PUT', { body: { ...saved.body, profiles: [] } })).status).toBe(409);
    const removed = await s.req('PUT', { body: { ...saved.body, profiles: [], deleteProfile: 'work' } });
    expect(removed.status).toBe(200);
    expect(removed.body.removalId).toMatch(/^[a-f0-9]{64}$/);
    expect((await s.req('GET')).body).toMatchObject({ removedProfile: 'work', removalId: removed.body.removalId });
    const restored = await s.req('PUT', { body: { ...removed.body, profiles: [profile] } });
    expect(restored.status).toBe(200);
    expect(restored.body.removalId).toBeUndefined();
    expect(restored.body.digest).toBe(saved.body.digest);
    expect((await s.req('PUT', { body: { ...saved.body, profiles: [], deleteProfile: 'work' } })).status).toBe(409);
    expect((await s.req('PUT', { body: { ...restored.body, rev: undefined, profiles: [], deleteProfile: 'work' } })).status).toBe(409);
    const again = await s.req('PUT', { body: { ...restored.body, profiles: [], deleteProfile: 'work' } });
    expect(again.status).toBe(200);
    expect(again.body.removalId).toMatch(/^[a-f0-9]{64}$/);
    expect(again.body.removalId).not.toBe(removed.body.removalId);
    s.stop();
  });

  test('desktop GET/PUT persists, validates safeWebUrl, audits webapps.set without URLs, and broadcasts {t:"webApps", rev} to desktop windows only', async () => {
    const s = setupRoutes();
    const secretUrl = 'https://internal-secret.example.com/app?token=supersecret123';

    let r = await s.req('GET');
    expect([r.status, r.body]).toEqual([200, { version: 1, apps: [], profiles: [], rev: 0, digest: expect.any(String) }]);

    r = await s.req('PUT', {
      body: {
        digest: r.body.digest,
        version: 1,
        profiles: [{ id: 'work', name: 'Work', color: '#2563eb' }],
        apps: [{ id: 'portal', name: 'Portal', url: secretUrl, profile: 'work' }],
      },
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      digest: expect.any(String),
      version: 1,
      profiles: [{ id: 'work', name: 'Work', color: '#2563eb' }],
      apps: [{ id: 'portal', name: 'Portal', url: secretUrl, profile: 'work' }],
      rev: 1,
    });
    if (process.platform !== 'win32') expect(statSync(s.file).mode & 0o777).toBe(0o600);

    // Broadcast goes ONLY to desktop windows with {t:'webApps', rev}.
    expect(s.desktopEvents).toEqual([{ t: 'webApps', rev: 1 }]);
    expect(s.remoteEvents).toEqual([]);

    // Audit records webapps.set with counts ONLY and MUST NOT log any URL.
    const putAudit = s.audit.records().filter((a) => a.event === 'webapps.set');
    expect(putAudit).toHaveLength(1);
    expect(putAudit[0]).toMatchObject({ event: 'webapps.set', apps: 1, profiles: 1, status: 200 });
    expect(s.audit.text()).not.toContain(secretUrl);
    expect(s.audit.text()).not.toContain('internal-secret.example.com');
    expect(s.audit.text()).not.toContain('supersecret123');

    // Rejects URL pointing to hub origin and leaks neither URL in audit nor error body.
    const hubUrl = `https://${SLUG}.localhost/api/settings?secret=leakcheck`;
    const badRes = await s.req('PUT', {
      body: {
        version: 1,
        profiles: [],
        apps: [{ id: 'self', name: 'Hub', url: hubUrl }],
      },
    });
    expect([badRes.status, badRes.body.error]).toEqual([400, 'bad_request']);
    expect(JSON.stringify(badRes.body)).not.toContain('leakcheck');
    expect(s.audit.text()).not.toContain('leakcheck');

    // Rejects oversized body with 413 too_large.
    const big = await s.req('PUT', { body: 'x'.repeat(WEBAPPS_MAX_BODY + 1) });
    expect([big.status, big.body.error]).toEqual([413, 'too_large']);

    // Subsequent GET returns the persisted state.
    r = await s.req('GET');
    expect([r.status, r.body.rev]).toEqual([200, 1]);
    s.stop();
  });

  test('external file modification during PUT fails with 409 conflict without clobbering or issuing a removal receipt', async () => {
    const s = setupRoutes();
    try {
      const base = (await s.req('GET')).body;
      const saved = await s.req('PUT', {
        body: { ...base, profiles: [{ id: 'work', name: 'Work', color: 'blue' }] },
      });
      expect(saved.status).toBe(200);

      const externalDoc = JSON.stringify({
        version: 1,
        apps: [],
        profiles: [
          { id: 'work', name: 'Work', color: 'blue' },
          { id: 'ext', name: 'External', color: 'green' },
        ],
      });
      const origSyncFile = userfileHooks.syncFile;
      let injected = false;
      userfileHooks.syncFile = (fd, path) => {
        origSyncFile(fd, path);
        if (!injected) {
          injected = true;
          // Another writer replaces web-apps.json after snapshot() read it and before atomic publish.
          writeFileSync(s.file, externalDoc);
          const future = new Date(Date.now() + 60_000);
          utimesSync(s.file, future, future);
        }
      };
      try {
        const conflict = await s.req('PUT', {
          body: { ...saved.body, profiles: [], deleteProfile: 'work' },
        });
        expect([conflict.status, conflict.body.error]).toEqual([409, 'web_apps_conflict']);
      } finally {
        userfileHooks.syncFile = origSyncFile;
      }

      const after = await s.req('GET');
      expect(after.status).toBe(200);
      expect(after.body.removalId).toBeUndefined();
      expect((after.body.profiles as Array<{ id: string }>).map((p) => p.id)).toEqual(['work', 'ext']);
    } finally {
      s.stop();
    }
  });

  test('external file replacement clears pending removalId even with identical JSON, invalid UTF-8 fails closed, and case aliases suppress removalId', async () => {
    const s = setupRoutes();
    try {
      const base = (await s.req('GET')).body;
      const withTwo = await s.req('PUT', {
        body: {
          ...base,
          profiles: [
            { id: 'work', name: 'Work', color: 'blue' },
            { id: 'Work', name: 'Work Upper', color: 'red' },
          ],
        },
      });
      expect(withTwo.status).toBe(200);

      // Deleting work while case-alias Work still shares Electron's lowercased partition suppresses removalId.
      const droppedLower = await s.req('PUT', {
        body: { ...withTwo.body, profiles: [{ id: 'Work', name: 'Work Upper', color: 'red' }], deleteProfile: 'work' },
      });
      expect(droppedLower.status).toBe(200);
      expect(droppedLower.body.removalId).toBeUndefined();
      expect(droppedLower.body.removedProfile).toBeUndefined();

      // Deleting the last remaining Work issues a valid removalId.
      const droppedLast = await s.req('PUT', {
        body: { ...droppedLower.body, profiles: [], deleteProfile: 'Work' },
      });
      expect(droppedLast.status).toBe(200);
      expect(droppedLast.body.removedProfile).toBe('Work');
      expect(droppedLast.body.removalId).toMatch(/^[a-f0-9]{64}$/);

      // Replacing web-apps.json externally (e.g., backup restore) with identical normalized JSON clears removalId.
      const sameContent = readFileSync(s.file, 'utf8');
      writeFileSync(s.file, sameContent);
      const future = new Date(Date.now() + 120_000);
      utimesSync(s.file, future, future);
      const afterExternal = await s.req('GET');
      expect(afterExternal.status).toBe(200);
      expect(afterExternal.body.removalId).toBeUndefined();
      expect(afterExternal.body.removedProfile).toBeUndefined();

      // Corrupt non-UTF-8 bytes in web-apps.json fail closed with 503.
      writeFileSync(s.file, Buffer.from([0x7b, 0xff, 0xfe, 0x7d]));
      const badUtf8 = await s.req('GET');
      expect(badUtf8.status).toBe(503);
    } finally {
      s.stop();
    }
  });
});
