// Browser pane, Port Forwards panel, and Step-2 Desktop Multi-Identity /
// Web Apps acceptance (PLAN.md §5.6):
//
// 1. Browser pane (remote mode): blank tab focuses address bar without scanning
//    ports, and Ports (in the pane's header) lazily probes `?probe=1` & opens Port Forwards panel.
// 2. Desktop app (offline local multi-identity test server on 127.0.0.1):
//    - Login including popup login (`window.open` + `window.opener` + `window.close()`),
//    - Daily action (creating & reading per-user notes),
//    - Login persistence across a full desktop app restart,
//    - Simultaneous 2-profile isolation (Alice & Bob logged in side-by-side with zero cross-leak),
//    - Unknown App ID & unknown profile ID placeholders that open the tab with another profile.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { Desktop, desktopUnavailable } from '../harness/desktop';
import { expect, test } from '../harness/fixtures';
import { waitFor } from '../harness/wait';

interface IdentitySite {
  baseUrl: string;
  port: number;
  close(): Promise<void>;
}

/** Local zero-network multi-identity web app with persistent session cookies,
 * popup OAuth login (`window.open` + `window.opener` + `window.close()`),
 * and a per-user notes daily action. */
async function startMultiIdentitySite(): Promise<IdentitySite> {
  const sessions = new Map<string, string>();
  const notes = new Map<string, string[]>();

  const cookieOf = (req: IncomingMessage, name: string): string | undefined => {
    const raw = req.headers.cookie ?? '';
    for (const part of raw.split(';')) {
      const i = part.indexOf('=');
      if (i < 0) continue;
      if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
    }
    return undefined;
  };

  const userOf = (req: IncomingMessage): string | undefined => {
    const sid = cookieOf(req, 'sid');
    return sid ? sessions.get(sid) : undefined;
  };

  const readForm = async (req: IncomingMessage): Promise<URLSearchParams> => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  };

  const sendHtml = (res: ServerResponse, html: string, headers: Record<string, string> = {}) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
    res.end(html);
  };

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/') {
      const user = userOf(req);
      const userNotes = user ? (notes.get(user) ?? []) : [];
      sendHtml(
        res,
        `<!doctype html><html><head><title>Identity Site</title></head><body>
          <div id="user">${user ?? 'anonymous'}</div>
          <ul id="notes">${userNotes.map((n) => `<li>${n}</li>`).join('')}</ul>
          <form id="direct-login" method="POST" action="/login">
            <input id="direct-user" name="user" value="" />
            <button id="direct-submit" type="submit">Direct Login</button>
          </form>
          <button id="popup-login" type="button" onclick="window.open('/oauth?user=' + encodeURIComponent(window.__popupUser || 'alice'), 'oauth', 'width=420,height=520')">Popup Login</button>
          <form id="note-form" method="POST" action="/notes">
            <input id="note-input" name="text" value="" />
            <button id="note-submit" type="submit">Add Note</button>
          </form>
          <script>
            window.addEventListener('message', (ev) => {
              if (ev.data && ev.data.type === 'oauth-done') location.reload();
            });
          </script>
        </body></html>`,
      );
      return;
    }

    if (req.method === 'POST' && url.pathname === '/login') {
      const form = await readForm(req);
      const user = (form.get('user') ?? '').trim();
      if (!user) {
        res.writeHead(400).end('missing user');
        return;
      }
      const sid = randomBytes(16).toString('hex');
      sessions.set(sid, user);
      res.writeHead(302, {
        Location: '/',
        'Set-Cookie': `sid=${encodeURIComponent(sid)}; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax`,
      });
      res.end();
      return;
    }

    if (req.method === 'GET' && url.pathname === '/oauth') {
      const user = (url.searchParams.get('user') ?? 'alice').trim();
      sendHtml(
        res,
        `<!doctype html><html><head><title>OAuth Popup</title></head><body>
          <div id="oauth-user">${user}</div>
          <button id="approve-oauth" type="button" onclick="approve()">Approve</button>
          <script>
            async function approve() {
              const r = await fetch('/oauth/approve?user=' + encodeURIComponent(${JSON.stringify(user)}), { method: 'POST' });
              if (r.ok) {
                if (window.opener) window.opener.postMessage({ type: 'oauth-done', user: ${JSON.stringify(user)} }, '*');
                window.close();
              }
            }
          </script>
        </body></html>`,
      );
      return;
    }

    if (req.method === 'POST' && url.pathname === '/oauth/approve') {
      const user = (url.searchParams.get('user') ?? '').trim();
      const sid = randomBytes(16).toString('hex');
      sessions.set(sid, user);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': `sid=${encodeURIComponent(sid)}; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax`,
      });
      res.end(JSON.stringify({ ok: true, user }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/notes') {
      const user = userOf(req);
      if (!user) {
        res.writeHead(401).end('unauthorized');
        return;
      }
      const form = await readForm(req);
      const text = (form.get('text') ?? '').trim();
      if (text) {
        const list = notes.get(user) ?? [];
        list.push(text);
        notes.set(user, list);
      }
      res.writeHead(302, { Location: '/' });
      res.end();
      return;
    }

    res.writeHead(404).end('not found');
  };

  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  // Also listen on ::1 on the same port when IPv6 loopback is available so
  // `http://localhost:${port}/` connects cleanly regardless of OS resolver order.
  let server6: Server | undefined;
  try {
    const s6 = createServer(handler);
    await new Promise<void>((resolve, reject) => {
      s6.once('error', reject);
      s6.listen(port, '::1', () => {
        s6.off('error', reject);
        resolve();
      });
    });
    server6 = s6;
  } catch {
    // IPv4-only environment or ::1 port unavailable; Chromium falls back to 127.0.0.1.
  }

  return {
    port,
    baseUrl: `http://localhost:${port}/`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (server6) await new Promise<void>((resolve) => server6!.close(() => resolve()));
    },
  };
}

/** Finds all guest Electron WebContents whose URL targets loopback `port`
 * (`localhost` or `127.0.0.1`) with pathname starting with `pathPrefix`. */
async function guestViews(desktop: Desktop, port: number, pathPrefix = '/') {
  return desktop.app.evaluate(
    async ({ webContents }, [targetPort, prefix]) => {
      const out: Array<{ id: number; url: string; partition: string; user: string; notes: string[] }> = [];
      for (const wc of webContents.getAllWebContents()) {
        const raw = wc.getURL();
        let parsed: URL;
        try {
          parsed = new URL(raw);
        } catch {
          continue;
        }
        const host = parsed.hostname.toLowerCase();
        if (host !== 'localhost' && host !== '127.0.0.1') continue;
        if (Number(parsed.port) !== targetPort) continue;
        if (!parsed.pathname.startsWith(prefix)) continue;
        const partition = wc.session.storagePath ?? '';
        const info = await wc
          .executeJavaScript(
            `(() => ({
              user: document.querySelector('#user')?.textContent?.trim() ?? '',
              notes: [...document.querySelectorAll('#notes li')].map((li) => li.textContent?.trim() ?? ''),
            }))()`,
          )
          .catch(() => ({ user: '', notes: [] }));
        out.push({ id: wc.id, url: raw, partition, ...info });
      }
      return out;
    },
    [port, pathPrefix] as const,
  );
}

/** Runs `script` inside a specific Electron WebContents by ID. */
async function evalInWebContents<T>(desktop: Desktop, wcId: number, script: string): Promise<T> {
  return desktop.app.evaluate(
    async ({ webContents }, [id, code]) => {
      const wc = webContents.fromId(id);
      if (!wc) throw new Error(`WebContents ${id} not found`);
      return (await wc.executeJavaScript(code)) as T;
    },
    [wcId, script] as const,
  );
}

test('browser pane: blank tab focuses address bar, Ports lazily probes and opens Port Forwards panel', async ({ app }) => {
  // Open a new Browser tab via the new-tab chevron menu.
  await app.locator('[data-new-tab-kinds]').click();
  await app.getByRole('menuitem', { name: 'Browser' }).click();

  const addr = app.locator('.browser-address');
  await expect(addr).toBeVisible();
  await expect(addr).toBeFocused();
  await expect(app.getByTestId('browser-blank')).toBeVisible();

  // Ports in the pane's header -> its popover reads the ports, its last item
  // shows the Port Forwards panel.
  await app.locator('.pane-header').getByRole('button', { name: 'Ports', exact: true }).click();
  const manageBtn = app.getByTestId('browser-manage-forwards');
  await expect(manageBtn).toBeVisible();
  await manageBtn.click();

  await expect(app.getByTestId('forwards-panel')).toBeVisible();
  // Its header holds Forward a Port, and Refresh in its "⋯".
  const panel = app.locator('.panel[data-panel="browser.forwards"]');
  await expect(panel.locator('[data-panel-header]').getByRole('button', { name: 'Forward a Port' })).toBeVisible();
  await panel.locator('[data-panel-header] [data-action-more]').click();
  await expect(app.getByRole('menuitem', { name: 'Refresh' })).toBeVisible();
  await app.keyboard.press('Escape');
  // Its body: Forwarded, every machine's forwards, and Listening, whose head
  // holds the machine whose ports it lists (the pane's, followed).
  await expect(panel.locator('[data-group-head="forwarded"]')).toBeVisible();
  await expect(panel.locator('[data-group-head="detected"] .ui-scope')).toBeVisible();
});

test('macOS glass keeps ordinary page blur but suppresses top-layer blur in a browser pane', async ({}, info) => {
  info.skip(process.platform !== 'darwin', 'macOS vibrancy');
  const why = desktopUnavailable();
  info.skip(!!why, why);
  const site = await startMultiIdentitySite();
  let desktop: Desktop | undefined;
  try {
    const d = (desktop = await Desktop.launch({ settings: { 'window.material': 'glass' } }));
    await d.localReady();
    await d.win.locator('[data-new-tab-kinds]').click();
    await d.win.getByRole('menuitem', { name: 'Browser' }).click();
    const address = d.win.locator('.browser-address');
    await address.fill(site.baseUrl);
    await address.press('Enter');
    const guest = await waitFor(async () => (await guestViews(d, site.port)).find((v) => v.user === 'anonymous'), {
      what: 'local browser page',
    });
    await evalInWebContents(
      d,
      guest.id,
      `(() => {
      document.body.insertAdjacentHTML('beforeend', '<div id="normal"></div><div id="hint" popover="hint"><span></span></div>');
      const style = document.createElement('style');
      style.textContent = '#normal, #hint, #hint span, #hint::before, #hint::backdrop { backdrop-filter: blur(16px) !important; }';
      document.head.append(style);
      document.querySelector('#hint').showPopover();
    })()`,
    );
    const filters = () =>
      evalInWebContents(
        d,
        guest.id,
        `(() => {
      const hint = document.querySelector('#hint');
      return [getComputedStyle(document.querySelector('#normal')).backdropFilter, getComputedStyle(hint).backdropFilter,
        getComputedStyle(hint.firstChild).backdropFilter, getComputedStyle(hint, '::before').backdropFilter,
        getComputedStyle(hint, '::backdrop').backdropFilter];
    })()`,
      );
    const glass = ['blur(16px)', 'none', 'none', 'none', 'none'];
    await expect.poll(filters).toEqual(glass);
    await d.setUiSetting('window.material', 'opaque');
    await expect.poll(filters).toEqual(Array(5).fill('blur(16px)'));
    await d.setUiSetting('window.material', 'glass');
    await expect.poll(filters).toEqual(glass);
  } finally {
    await desktop?.close();
    await site.close();
  }
});

test('desktop multi-identity 4-point acceptance (popup login, daily action, restart persistence, 2-profile isolation) and unknown ID placeholders', async ({}, info) => {
  test.setTimeout(240_000);
  const why = desktopUnavailable();
  info.skip(!!why, why);

  const site = await startMultiIdentitySite();
  let desktop = await Desktop.launch();
  try {
    await desktop.localReady();

    // Configure 2 isolated profiles (Alice & Bob) and 1 Web App pointing at the local test site.
    await desktop.api('PUT', '/api/web-apps', {
      version: 1,
      profiles: [
        { id: 'alice', name: 'Alice', color: '#3b82f6' },
        { id: 'bob', name: 'Bob', color: '#10b981' },
      ],
      apps: [{ id: 'multisite', name: 'MultiSite', url: site.baseUrl, profile: 'alice' }],
    });
    // Sync whitelist into desktop main process immediately.
    await desktop.win.evaluate(() =>
      (window as unknown as { desktopShell?: { profiles?: { sync(): Promise<unknown> } } }).desktopShell?.profiles?.sync(),
    );

    // Launch MultiSite from the Sidebar Web Apps section (default profile: Alice).
    const appBtn = desktop.win.getByTestId('webapp-launch-multisite');
    await expect(appBtn).toBeVisible({ timeout: 15_000 });
    await appBtn.click();

    // Wait for Alice's native WebContentsView to finish loading.
    const aliceView = await waitFor(
      async () => {
        const list = await guestViews(desktop, site.port);
        return list.find((v) => v.partition.includes('profile-alice') && v.user === 'anonymous');
      },
      { what: 'Alice view to load', timeout: 30_000 },
    );

    // 1. Login via popup (`window.open` inheriting Alice's profile & `window.opener` + `window.close()`).
    await evalInWebContents(desktop, aliceView.id, `window.__popupUser = 'alice'; document.querySelector('#popup-login').click();`);

    const popupView = await waitFor(
      async () => {
        const list = await guestViews(desktop, site.port, '/oauth');
        return list.find((v) => v.partition.includes('profile-alice'));
      },
      { what: 'OAuth popup view to open in Alice profile', timeout: 20_000 },
    );

    // Approve inside popup -> sets persistent session cookie, posts to window.opener, closes popup.
    await evalInWebContents(desktop, popupView.id, `document.querySelector('#approve-oauth').click();`);

    await waitFor(
      async () => {
        const list = await guestViews(desktop, site.port);
        const main = list.find((v) => v.id === aliceView.id);
        const pop = list.find((v) => v.id === popupView.id);
        return main?.user === 'alice' && !pop;
      },
      { what: 'Alice logged in via popup and popup closed', timeout: 20_000 },
    );

    // 2. Daily action in Alice's profile: submit a note.
    await evalInWebContents(
      desktop,
      aliceView.id,
      `document.querySelector('#note-input').value = 'alice-daily-note'; document.querySelector('#note-submit').click();`,
    );
    await waitFor(
      async () => {
        const list = await guestViews(desktop, site.port);
        const main = list.find((v) => v.id === aliceView.id);
        return main?.user === 'alice' && main.notes.includes('alice-daily-note');
      },
      { what: 'Alice daily note persisted', timeout: 20_000 },
    );

    // 4. Simultaneous 2-profile isolation: open MultiSite with Bob profile via context menu.
    await appBtn.click({ button: 'right' });
    await desktop.win.getByRole('menuitem', { name: 'Open with profile…' }).hover();
    await desktop.win.getByRole('menuitem', { name: 'Bob' }).click();

    const bobView = await waitFor(
      async () => {
        const list = await guestViews(desktop, site.port);
        return list.find((v) => v.partition.includes('profile-bob') && v.user === 'anonymous');
      },
      { what: 'Bob view to load unauthenticated (isolated from Alice)', timeout: 30_000 },
    );

    // Log in as Bob and perform Bob's daily action.
    await evalInWebContents(
      desktop,
      bobView.id,
      `document.querySelector('#direct-user').value = 'bob'; document.querySelector('#direct-submit').click();`,
    );
    await waitFor(async () => (await guestViews(desktop, site.port)).some((v) => v.id === bobView.id && v.user === 'bob'), {
      what: 'Bob logged in',
      timeout: 20_000,
    });
    await evalInWebContents(
      desktop,
      bobView.id,
      `document.querySelector('#note-input').value = 'bob-daily-note'; document.querySelector('#note-submit').click();`,
    );
    await waitFor(
      async () => {
        const list = await guestViews(desktop, site.port);
        const a = list.find((v) => v.id === aliceView.id);
        const b = list.find((v) => v.id === bobView.id);
        return (
          a?.user === 'alice' &&
          a.notes.includes('alice-daily-note') &&
          !a.notes.includes('bob-daily-note') &&
          b?.user === 'bob' &&
          b.notes.includes('bob-daily-note') &&
          !b.notes.includes('alice-daily-note')
        );
      },
      { what: 'Alice and Bob simultaneous session isolation', timeout: 20_000 },
    );

    // 3. Login persists across a full desktop app restart (preserving TestHome & Electron profile dir).
    const sharedHome = desktop.home;
    await desktop.close({ keepHome: true });
    desktop = await Desktop.launch({ home: sharedHome });
    await desktop.localReady();

    // Open MultiSite in Alice profile after restart -> still signed in as Alice with her note.
    await expect(desktop.win.getByTestId('webapp-launch-multisite')).toBeVisible({ timeout: 15_000 });
    await desktop.win.getByTestId('webapp-launch-multisite').click();
    await waitFor(
      async () => {
        const list = await guestViews(desktop, site.port);
        return list.some((v) => v.partition.includes('profile-alice') && v.user === 'alice' && v.notes.includes('alice-daily-note'));
      },
      { what: 'Alice login persisted across restart', timeout: 30_000 },
    );

    // Open MultiSite in Bob profile after restart -> still signed in as Bob with his note.
    await desktop.win.getByTestId('webapp-launch-multisite').click({ button: 'right' });
    await desktop.win.getByRole('menuitem', { name: 'Open with profile…' }).hover();
    await desktop.win.getByRole('menuitem', { name: 'Bob' }).click();
    await waitFor(
      async () => {
        const list = await guestViews(desktop, site.port);
        return list.some((v) => v.partition.includes('profile-bob') && v.user === 'bob' && v.notes.includes('bob-daily-note'));
      },
      { what: 'Bob login persisted across restart', timeout: 30_000 },
    );

    // Verify unknown profile ID and unknown App ID placeholders.
    await desktop.api('PUT', '/api/web-apps', {
      version: 1,
      profiles: [{ id: 'alice', name: 'Alice', color: '#3b82f6' }],
      apps: [{ id: 'multisite', name: 'MultiSite', url: site.baseUrl, profile: 'alice' }],
    });
    // Bob's profile was removed -> active Bob tab shows unknown profile placeholder with recovery action.
    await expect(desktop.win.getByTestId('browser-unknown-profile')).toBeVisible({ timeout: 15_000 });
    // It offers the profiles there are (Default first) and opens the one chosen.
    await expect(desktop.win.getByTestId('browser-open-profile')).toBeVisible();

    // Remove the MultiSite app definition -> recovery / switching to the Alice app tab shows unknown App placeholder.
    await desktop.api('PUT', '/api/web-apps', {
      version: 1,
      profiles: [{ id: 'alice', name: 'Alice', color: '#3b82f6' }],
      apps: [],
    });
    await desktop.win.getByTestId('browser-open-profile').click();
    await expect(desktop.win.getByTestId('browser-unknown-app')).toBeVisible({ timeout: 15_000 });
    await expect(desktop.win.getByTestId('browser-open-default-profile')).toBeVisible();
  } finally {
    await desktop.close();
    await site.close();
  }
});

test.describe('the new-tab menu', () => {
  // It changes the app's Web Apps and UI settings: an app of its own.
  test.use({ appOptions: { isolated: true } });

  test('lists each Web App and agent until its own switch in Settings takes it out', async ({ app, remoteClient }, testInfo) => {
    await remoteClient.desktop.api('PUT', '/api/web-apps', {
      version: 1,
      profiles: [],
      apps: [
        { id: 'wiki', name: 'Wiki', url: 'https://wiki.example.com/' },
        { id: 'mail', name: 'Mail', url: 'https://mail.example.com/' },
      ],
    });
    const menuItems = async () => {
      await app.locator('[data-new-tab-kinds]').first().click();
      const menu = app.getByRole('menu');
      await expect(menu.getByRole('menuitem', { name: 'Terminal' })).toBeVisible();
      const names = (await menu.getByRole('menuitem').allTextContents()).map((s) => s.trim());
      await app.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
      return names;
    };
    await expect.poll(menuItems).toEqual(expect.arrayContaining(['Wiki', 'Mail', 'Kimi Code Chat']));

    // Settings › Browser › Web Apps & Profiles: Wiki's switch.
    await app.locator('.sidebar-head button').last().click();
    const settings = app.locator('[role=tabpanel] .settings-page');
    await settings
      .locator('.settings-nav button')
      .filter({ hasText: /^Browser$/ })
      .click();
    await settings.getByRole('tab', { name: 'Web Apps & Profiles' }).click();
    await settings.getByTestId('webapps-select-app-wiki').click();
    const appSwitch = settings.locator('[data-testid="webapps-app-new-tab-menu"] [role=switch]');
    await expect(appSwitch).toHaveAttribute('aria-checked', 'true');
    await appSwitch.click();
    await expect(appSwitch).toHaveAttribute('aria-checked', 'false');
    await app.screenshot({ path: testInfo.outputPath('new-tab-menu-web-app.png') });
    const saved = await remoteClient.desktop.api<{ apps: Array<{ id: string; newTabMenu?: boolean }> }>('GET', '/api/web-apps');
    expect(saved.apps).toEqual([
      expect.objectContaining({ id: 'wiki', newTabMenu: false }),
      expect.not.objectContaining({ newTabMenu: false }),
    ]);

    // Settings › AI Providers › Kimi Code: the agent's switch.
    await settings
      .locator('.settings-nav button')
      .filter({ hasText: /^AI Providers$/ })
      .click();
    await settings.locator('.provider-row[data-provider="kimi"]').click();
    const agentSwitch = settings.locator('[data-agent-chats="kimi"] [data-key="chat.newTabMenu.kimi"] [role=switch]');
    await expect(settings.locator('[data-agent-chats="kimi"] [data-key="chat.newTabMenu.kimi"]')).toContainText(
      'Show Kimi Code in the new tab menu',
    );
    await expect(agentSwitch).toHaveAttribute('aria-checked', 'true');
    await agentSwitch.click();
    await expect(agentSwitch).toHaveAttribute('aria-checked', 'false');
    await app.screenshot({ path: testInfo.outputPath('new-tab-menu-agent.png') });

    // Out of the menu; the others stay.
    await expect.poll(menuItems).not.toEqual(expect.arrayContaining(['Wiki']));
    const names = await menuItems();
    expect(names).toContain('Mail');
    expect(names).not.toContain('Kimi Code Chat');
    expect(names).toContain('Browser');
  });
});
