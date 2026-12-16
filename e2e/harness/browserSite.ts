// One loopback origin per test. Real redirects, a popup and a persistent cookie
// exercise Electron's profile partitions across navigation and desktop restarts.
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Desktop } from './desktop';
import { expect, test as base, type Locator, type Page } from './fixtures';
import { waitFor } from './wait';
import { saveWebApps } from './webApps';

interface BrowserSite {
  baseUrl: string;
  port: number;
}

async function readForm(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return new URLSearchParams(Buffer.concat(chunks).toString());
}

function siteHandler() {
  const sessions = new Map<string, string>();
  const notes = new Map<string, string[]>();

  return async (req: IncomingMessage, res: ServerResponse) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    const sid = /(?:^|;\s*)sid=([0-9a-f]+)/.exec(req.headers.cookie ?? '')?.[1];
    const user = sid && sessions.get(sid);
    res.setHeader('Cache-Control', 'no-store');

    if (req.method === 'GET' && pathname === '/') {
      const userNotes = user ? (notes.get(user) ?? []) : [];
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><html><head><title>Identity Site</title></head>
        <body style="margin:0;padding:24px;font-family:sans-serif;">
          <div id="user">${user ?? 'anonymous'}</div>
          <div id="ls"></div>
          <p style="margin-top:24px;"><a id="ext-link" href="https://example.com/docs" style="display:inline-block;padding:12px 24px;">Example Link</a></p>
          <div id="blank-area" style="margin-top:40px;width:240px;height:120px;">Plain background</div>
          <ul id="notes">${userNotes.map((n) => `<li>${n.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</li>`).join('')}</ul>
          <form id="direct-login" method="POST" action="/login">
            <input id="direct-user" name="user" value="" />
            <button id="direct-submit" type="submit">Direct Login</button>
          </form>
          <button id="popup-login" type="button" onclick="window.open('/oauth', 'oauth', 'width=420,height=520')">Popup Login</button>
          <form id="note-form" method="POST" action="/notes">
            <input id="note-input" name="text" value="" />
            <button id="note-submit" type="submit">Add Note</button>
          </form>
          <script>
            document.getElementById('ls').textContent = localStorage.getItem('site_marker') ?? 'empty';
            window.addEventListener('message', (ev) => {
              if (ev.data && ev.data.type === 'oauth-done') location.reload();
            });
          </script>
        </body></html>`);
      return;
    }

    if (req.method === 'GET' && pathname === '/oauth') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><html><head><title>OAuth Popup</title></head><body>
          <button id="approve-oauth" type="button" onclick="approve()">Approve</button>
          <script>
            async function approve() {
              const r = await fetch('/oauth/approve', { method: 'POST' });
              if (r.ok) {
                window.opener.postMessage({ type: 'oauth-done' }, location.origin);
                window.close();
              }
            }
          </script>
        </body></html>`);
      return;
    }

    if (req.method === 'POST' && (pathname === '/login' || pathname === '/oauth/approve')) {
      const popup = pathname === '/oauth/approve';
      const account = popup ? 'alice' : (await readForm(req)).get('user');
      if (account !== 'alice' && account !== 'bob') {
        res.writeHead(400).end('unknown user');
        return;
      }
      const id = randomBytes(16).toString('hex');
      sessions.set(id, account);
      res.setHeader('Set-Cookie', `sid=${id}; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax`);
      if (popup) res.writeHead(204).end();
      else res.writeHead(302, { Location: '/' }).end();
      return;
    }

    if (req.method === 'POST' && pathname === '/notes') {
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
      res.writeHead(302, { Location: '/' }).end();
      return;
    }

    res.writeHead(404).end('not found');
  };
}

export const test = base.extend<{ site: BrowserSite }>({
  site: async ({}, use) => {
    const handle = siteHandler();
    const listen = async (host: string, port: number) => {
      const server = createServer((req, res) => handle(req, res).catch(() => res.destroy()));
      server.listen(port, host);
      await once(server, 'listening');
      return server;
    };
    const ipv4 = await listen('127.0.0.1', 0);
    const { port } = ipv4.address() as AddressInfo;
    // Chromium may resolve localhost to ::1 first. IPv4 alone works where IPv6 is disabled.
    const ipv6 = await listen('::1', port).catch(() => undefined);
    try {
      await use({ port, baseUrl: `http://localhost:${port}/` });
    } finally {
      await Promise.all([ipv4, ipv6].map((server) => server && new Promise<void>((done) => server.close(() => done()))));
    }
  },
});

interface Guest {
  id: number;
  partition: string;
  path: string;
  user: string;
  ls: string;
  notes: string[];
}

export async function guestViews(desktop: Desktop, site: BrowserSite) {
  return desktop.app.evaluate(async ({ webContents }, port) => {
    const out: Guest[] = [];
    for (const wc of webContents.getAllWebContents()) {
      const url = URL.parse(wc.getURL());
      if (!url || (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') || Number(url.port) !== port) continue;
      // A popup can close during the page read.
      const id = wc.id;
      const partition = wc.session.storagePath ?? '';
      const info = await wc
        .executeJavaScript(
          `({
            user: document.querySelector('#user')?.textContent?.trim() ?? '',
            ls: document.querySelector('#ls')?.textContent ?? '',
            notes: [...document.querySelectorAll('#notes li')].map((li) => li.textContent?.trim() ?? ''),
          })`,
        )
        .catch(() => ({ user: '', ls: '', notes: [] }));
      out.push({ id, path: url.pathname, partition, ...info });
    }
    return out;
  }, site.port);
}

/** Runs `script` inside a specific Electron WebContents by ID. */
export async function evalInWebContents<T>(desktop: Desktop, wcId: number, script: string): Promise<T> {
  return desktop.app.evaluate(
    async ({ webContents }, [id, code]) => {
      const wc = webContents.fromId(id);
      if (!wc) throw new Error(`WebContents ${id} not found`);
      return (await wc.executeJavaScript(code)) as T;
    },
    [wcId, script] as const,
  );
}

export async function newBrowserTab(page: Page) {
  await page.locator('[data-new-tab-kinds]').first().click();
  await page.getByRole('menuitem', { name: 'Browser' }).click();
  const address = page.locator('.browser-address');
  await expect(address).toBeVisible();
  return address;
}

export async function visitSite(desktop: Desktop, site: BrowserSite, address?: Locator) {
  const input = address ?? (await newBrowserTab(desktop.win));
  await input.fill(site.baseUrl);
  await input.press('Enter');
  return waitFor(async () => (await guestViews(desktop, site)).find((v) => v.user === 'anonymous'), {
    what: 'local browser page',
    timeout: 25_000,
  });
}

export const ALICE = { id: 'alice', name: 'Alice', color: '#3b82f6' };
const BOB = { id: 'bob', name: 'Bob', color: '#10b981' };

export async function installSite(desktop: Desktop, site: BrowserSite, profiles = [ALICE, BOB]) {
  const app = { id: 'multisite', name: 'MultiSite', url: site.baseUrl, profile: ALICE.id };
  await saveWebApps(desktop, { profiles, apps: [app] });
  await desktop.win.evaluate(() =>
    (window as unknown as { desktopShell: { profiles: { sync(): Promise<unknown> } } }).desktopShell.profiles.sync(),
  );
  return app;
}

/** Alice uses the app's default profile. Bob opens it from the context menu. */
export async function launchSite(desktop: Desktop, site: BrowserSite, profile: 'alice' | 'bob') {
  const button = desktop.win.getByTestId('webapp-launch-multisite');
  await expect(button).toBeVisible({ timeout: 15_000 });
  if (profile === 'alice') {
    await button.click();
  } else {
    await button.click({ button: 'right' });
    await desktop.win.getByRole('menuitem', { name: 'Open with profile…' }).hover();
    await desktop.win.getByRole('menuitem', { name: 'Bob' }).click();
  }
  return waitFor(async () => (await guestViews(desktop, site)).find((v) => v.partition.includes('profile-' + profile) && v.user && v.ls), {
    what: 'local Web App loaded in profile ' + profile,
    timeout: 30_000,
  });
}

export function directLogin(desktop: Desktop, id: number, user: 'alice' | 'bob') {
  return evalInWebContents(
    desktop,
    id,
    `document.querySelector('#direct-user').value = '${user}'; document.querySelector('#direct-submit').click();`,
  );
}
