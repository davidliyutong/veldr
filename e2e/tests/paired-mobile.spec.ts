// @covers-plugin files git search terminals
// The desktop and Mobile PWA pair over WSS with one-time offers.

import { chromium, type WebSocketRoute, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { extname, join, normalize, sep } from 'node:path';
import { generateSelfSignedCert } from '../../backend/shared/proto/hublink-transports/cert.ts';
import { newChat, onlyChat, send } from '../harness/chat';
import { Desktop, desktopUnavailable } from '../harness/desktop';
import { expect, test } from '../harness/fixtures';
import type { Instance } from '../harness/instance';
import { paths } from '../harness/paths';
import { newTerminalTab, run, terminalOfPane, startTerminalProbe, expectTerminalProbe } from '../harness/ui';
import { waitFor } from '../harness/wait';

test.use({ instanceOptions: { args: ['--wss-listen', '127.0.0.1:0'] } });

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
  '.map': 'application/json',
};

interface CertPair {
  readonly certPem: string;
  readonly keyPem: string;
}

/** Configures the Hub's WSS endpoint with an operator-signed certificate so
 * browsers accept the pairing offer (no self-signed SPKI pin). */
async function publishOperatorWss(instance: Instance): Promise<CertPair> {
  const cert = generateSelfSignedCert({ commonName: 'localhost', dnsNames: ['localhost'], ipAddresses: ['127.0.0.1'] });
  const certFile = join(instance.home, 'wss-cert.pem');
  const keyFile = join(instance.home, 'wss-key.pem');
  writeFileSync(certFile, cert.certPem);
  writeFileSync(keyFile, cert.keyPem, { mode: 0o600 });
  await instance.api('PUT', '/api/backend/settings', { key: 'remote.wss.cert', value: certFile });
  await instance.api('PUT', '/api/backend/settings', { key: 'remote.wss.key', value: keyFile });
  await waitFor(
    async () => {
      const s = await instance.api<{ wss: { listening: boolean; selfSigned?: boolean } }>('GET', '/api/remote');
      return s.wss.listening && s.wss.selfSigned === false;
    },
    { what: 'WSS endpoint serving operator certificate', timeout: 20_000 },
  );
  return { certPem: cert.certPem, keyPem: cert.keyPem };
}

function parseHeaderRules(text: string): Array<{ path: string; headers: Array<[string, string]> }> {
  const rules: Array<{ path: string; headers: Array<[string, string]> }> = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    if (!/^\s/.test(line)) rules.push({ path: line.trim(), headers: [] });
    else {
      const i = line.indexOf(':');
      rules.at(-1)?.headers.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]);
    }
  }
  return rules;
}

/** Serves the built Mobile PWA (`paths.mobile`) over HTTPS with its `_headers`
 * rules and an empty `/config.json` (direct WSS pairing only, zero Cloud calls). */
async function serveMobilePwa(cert: CertPair, root = paths.mobile): Promise<{ url: string; close(): Promise<void> }> {
  const rules = existsSync(join(root, '_headers')) ? parseHeaderRules(readFileSync(join(root, '_headers'), 'utf8')) : [];
  const isFile = (p: string) => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const server: HttpsServer = createHttpsServer({ cert: cert.certPem, key: cert.keyPem }, (req, res) => {
    const pathname = new URL(req.url ?? '/', 'https://pwa').pathname;
    for (const r of rules) {
      if (r.path === pathname || (r.path.endsWith('*') && pathname.startsWith(r.path.slice(0, -1)))) {
        for (const [k, v] of r.headers) res.setHeader(k, v);
      }
    }
    if (pathname === '/config.json') {
      res.setHeader('Content-Type', 'application/json');
      res.end('{}');
      return;
    }
    let file = normalize(join(root, pathname));
    if (!file.startsWith(root + sep) || !isFile(file)) file = join(root, 'index.html');
    res.setHeader('Content-Type', MIME[extname(file)] ?? 'application/octet-stream');
    res.end(readFileSync(file));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as { port: number }).port;
  return {
    url: `https://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface MobileBrowserHandle {
  readonly page: Page;
  reload(): Promise<void>;
  close(): Promise<void>;
}

/** Opens the Mobile PWA in Playwright Chromium when installed, falling back to
 * an isolated phone-sized Electron BrowserWindow when running in CI environments
 * that install only Electron's Chromium runtime. */
async function openMobileBrowser(url: string, cert: CertPair, fallbackDesktop?: Desktop): Promise<MobileBrowserHandle> {
  let chromiumExe = '';
  try {
    chromiumExe = chromium.executablePath();
  } catch {
    chromiumExe = '';
  }
  if (chromiumExe && existsSync(chromiumExe)) {
    const browser = await chromium.launch({ executablePath: chromiumExe, headless: true }).catch(() => undefined);
    if (browser) return openChromiumPhone(browser, url);
  }
  return openElectronPhone(url, cert, fallbackDesktop);
}

// Only an unavailable browser is grounds for falling back to Electron.
// Surface failures after launch and release resources even before returning a handle.
async function openChromiumPhone(browser: Browser, url: string): Promise<MobileBrowserHandle> {
  try {
    const ctx: BrowserContext = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      colorScheme: 'dark',
      locale: 'en-US',
    });
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return {
      page,
      reload: async () => {
        await page.reload({ waitUntil: 'domcontentloaded' });
      },
      close: async () => {
        await ctx.close().catch(() => {});
        await browser.close().catch(() => {});
      },
    };
  } catch (error) {
    await browser.close().catch(() => {});
    throw error;
  }
}

async function openElectronPhone(url: string, cert: CertPair, fallbackDesktop?: Desktop): Promise<MobileBrowserHandle> {
  const ownedDesktop = !fallbackDesktop ? await Desktop.launch() : undefined;
  const hostDesktop = fallbackDesktop ?? ownedDesktop!;
  let created: number | undefined;
  const close = async () => {
    if (created !== undefined)
      await hostDesktop.app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.destroy(), created).catch(() => {});
    await ownedDesktop?.close().catch(() => {});
  };
  try {
    const existing = new Set(hostDesktop.app.windows());
    const winId = await hostDesktop.app.evaluate(
      async ({ BrowserWindow, session }, o) => {
        const ses = session.fromPartition(`e2e-mobile-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
        const pem = (s: string) => s.replace(/\s+/g, '');
        ses.setCertificateVerifyProc((req: { certificate: { data: string } }, done: (verdict: number) => void) =>
          done(pem(req.certificate.data) === pem(o.cert) ? 0 : -3),
        );
        const win = new BrowserWindow({
          width: 390,
          height: 844,
          useContentSize: true,
          show: true,
          webPreferences: { session: ses, contextIsolation: true, sandbox: true, backgroundThrottling: false },
        });
        try {
          await win.loadURL('about:blank');
        } catch (error) {
          if (!win.isDestroyed()) win.destroy();
          throw error;
        }
        return win.id;
      },
      { cert: cert.certPem },
    );
    created = winId;
    // An earlier failed navigation can still deliver a window event.
    // Bind emulation to the exact BrowserWindow that this call owns.
    const page = await waitFor(
      async () => {
        for (const candidate of hostDesktop.app.windows()) {
          if (existing.has(candidate) || candidate.isClosed()) continue;
          const handle = await hostDesktop.app.browserWindow(candidate);
          try {
            if ((await handle.evaluate((w) => w.id)) === winId) return candidate;
          } finally {
            await handle.dispose();
          }
        }
      },
      { what: 'the phone BrowserWindow', timeout: 30000 },
    );
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
      screenWidth: 390,
      screenHeight: 844,
      screenOrientation: { type: 'portraitPrimary', angle: 0 },
    });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return {
      page,
      reload: async () => {
        const loaded = page.waitForEvent('load');
        loaded.catch(() => {});
        await hostDesktop.app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.webContents.reload(), winId);
        await loaded;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Parses a `#rrggbb` color into relative luminance (for verifying dimming). */
function hexBrightness(hex: string): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  if (!m) throw new Error(`unexpected hex color: ${hex}`);
  return parseInt(m[1]!, 16) + parseInt(m[2]!, 16) + parseInt(m[3]!, 16);
}

test('a paired desktop opens machine tools and controls the same terminal', async ({ app, instance, term }, info) => {
  test.setTimeout(180_000);
  const why = desktopUnavailable();
  info.skip(!!why, why);

  await newTerminalTab(app);
  const addr = await terminalOfPane(term, 1);
  const issued = await instance.api<{ code: { id: string }; offer: string }>('POST', '/api/access/pair-codes', {
    deviceClass: 'desktop',
  });

  const pairedDesktop = await Desktop.launch();
  try {
    const pairPromise = pairedDesktop.win.evaluate(
      (offer) =>
        (
          window as unknown as {
            desktopShell: {
              hubs: {
                pairOffer(args: {
                  offer: string;
                  name?: string;
                  deviceName?: string;
                }): Promise<{ ok: true; hub: { id: string; name: string } } | { ok: false; error: string; message?: string }>;
              };
            };
          }
        ).desktopShell.hubs.pairOffer({ offer, name: 'Test Hub', deviceName: 'Paired Desktop' }),
      issued.offer,
    );

    await waitFor(
      async () =>
        (await instance.api<{ code: { state: string } }>('GET', `/api/access/pair-codes/${issued.code.id}`)).code.state === 'claimed',
      { what: 'the desktop to claim pairing code', timeout: 30_000 },
    );
    await instance.api('POST', `/api/access/pair-codes/${issued.code.id}/approve`);

    const pairRes = await pairPromise;
    expect(pairRes.ok, JSON.stringify(pairRes)).toBe(true);
    if (!pairRes.ok) throw new Error(pairRes.error);

    const pairedWin = await pairedDesktop.switchHub(pairRes.hub.id);
    await expect(pairedWin.locator('.statusbar .conn.on')).toBeVisible({ timeout: 30_000 });

    const rail = pairedWin.getByRole('navigation', { name: 'Panels' });
    await expect(rail).toBeVisible();
    await expect(rail.getByRole('button', { name: 'Chats', exact: true })).toBeVisible();
    for (const name of ['Explorer', 'Source Control', 'Search'])
      await expect(rail.getByRole('button', { name, exact: true })).toBeVisible();
    await expect(pairedWin.locator('.pane .term-host').first()).toBeVisible({ timeout: 20_000 });
    await pairedWin.locator('.pane .term-host').first().click();
    await run(pairedWin, term, addr, 'echo paired-desktop-$((6*7))', /^paired-desktop-42$/m);
  } finally {
    await pairedDesktop.close();
  }
});

async function pairPhone(instance: Instance, page: Page) {
  const issued = await instance.api<{ code: { id: string }; offer: string }>('POST', '/api/access/pair-codes', {
    deviceClass: 'mobile',
  });
  await page.getByRole('button', { name: 'Pair a Hub' }).first().click();
  await page.locator('#mobile-qr-payload').fill(issued.offer);
  await page.getByRole('button', { name: 'Pair', exact: true }).click();
  await waitFor(
    async () =>
      (await instance.api<{ code: { state: string } }>('GET', `/api/access/pair-codes/${issued.code.id}`)).code.state === 'claimed',
    { what: 'Mobile PWA to claim the pairing code', timeout: 30_000 },
  );
  await instance.api('POST', `/api/access/pair-codes/${issued.code.id}/approve`);
  await expect(page.getByText(/^Paired with/)).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Done' }).click();
}

test('two desktops and a phone share the work but resume their own views', async ({ app, desktop, instance, remoteClient, term }) => {
  test.setTimeout(180_000);
  const tabs = (page: Page) => page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab');
  const focused = (page: Page) => page.locator('.pane:not(.kept):has(> .pane-header.focused)');
  const selected = (page: Page, address: string) => expect(focused(page)).toHaveAttribute('data-pane', address, { timeout: 30_000 });
  const ratio = (page: Page) =>
    page
      .locator('.tab-panes:visible')
      .evaluate((el) => el.querySelector('.pane:not(.kept)')!.getBoundingClientRect().width / el.getBoundingClientRect().width);
  async function resize(page: Page, share: number) {
    const area = (await page.locator('.tab-panes:visible').boundingBox())!;
    const divider = page.locator('.split-handle:visible');
    await divider.hover();
    await page.mouse.down();
    await page.mouse.move(area.x + area.width * share, area.y + area.height / 2);
    await page.mouse.up();
    await expect.poll(() => ratio(page)).toBeCloseTo(share, 2);
  }

  await newTerminalTab(app);
  const first = await terminalOfPane(term, 1);
  await newTerminalTab(app);
  const left = await terminalOfPane(term, 2);
  const { win: other } = await desktop.connectRemote(instance, { deviceName: 'Other desktop' });
  await selected(other, first);
  await app.getByRole('button', { name: 'Split Right' }).first().click();
  const right = await terminalOfPane(term, 3);
  await selected(app, right);
  await selected(other, first);
  await tabs(other).nth(1).click();
  await selected(other, left);

  const cert = await publishOperatorWss(instance);
  const pwa = await serveMobilePwa(cert);
  let mobile: MobileBrowserHandle | undefined;
  try {
    mobile = await openMobileBrowser(pwa.url + '/', cert, remoteClient.desktop);
    const phone = mobile.page;
    await pairPhone(instance, phone);
    const row = phone.locator(`[data-row="term:local:${first}"]`);
    await expect(row).toBeVisible({ timeout: 30_000 });
    await phone.locator('[data-hint="rowHold"]').getByRole('button', { name: 'Dismiss' }).click();
    await row.locator('.ui-row-main').click();
    const input = phone.locator('.m-term-host textarea');
    await expect(input).toBeEditable({ timeout: 30_000 });
    await phone.locator('[data-hint="terminal"]').getByRole('button', { name: 'Dismiss' }).click();

    await resize(app, 0.3);
    await resize(other, 0.6);
    await expect.poll(() => ratio(app)).toBeCloseTo(0.3, 2);
    await app.locator('[data-head-action="workspace.new"]').click();
    await app
      .getByRole('dialog', { name: /^New workspace/ })
      .getByRole('button', { name: 'Create', exact: true })
      .click();
    const fourth = await terminalOfPane(term, 4);
    await expect(other.locator('.ws-item[data-m="local"]')).toHaveCount(2);
    await selected(other, left);
    await selected(app, fourth);
    const read = () => term.call<{ version: number; value: unknown }>('doc.get', { name: 'layout' });
    await expect.poll(async () => JSON.stringify((await read()).value)).toContain(`"terminal":"${fourth}"`);
    const before = await read();

    await app.reload();
    await other.reload();
    await selected(app, fourth);
    await selected(other, left);
    await app.locator('.ws-item[data-m="local"]').first().click();
    await selected(app, right);
    await expect.poll(() => ratio(app)).toBeCloseTo(0.3, 2);
    await expect.poll(() => ratio(other)).toBeCloseTo(0.6, 2);

    await focused(app).locator('.term-host').click();
    await run(app, term, right, 'echo right-$((6*7))', /^right-42$/m);
    await focused(other).locator('.term-host').click();
    await run(other, term, left, 'echo left-$((6*7))', /^left-42$/m);
    await input.focus();
    await run(phone, term, first, 'echo phone-$((6*7))', /^phone-42$/m);
    expect(await read()).toEqual(before);
  } finally {
    await mobile?.close();
    await pwa.close();
  }
});

test('a phone waking from suspension draws the missed screen and sends an application cursor key', async ({
  app,
  instance,
  remoteClient,
  term,
}) => {
  await newTerminalTab(app);
  const addr = await terminalOfPane(term, 1);
  const cert = await publishOperatorWss(instance);
  const pwa = await serveMobilePwa(cert);
  let mobile: MobileBrowserHandle | undefined;
  try {
    mobile = await openMobileBrowser(`${pwa.url}/`, cert, remoteClient.desktop);
    const page = mobile.page;
    await pairPhone(instance, page);
    const row = page.locator(`[data-row="term:local:${addr}"]`);
    await expect(row).toBeVisible({ timeout: 30_000 });
    await page.locator('[data-hint="rowHold"]').getByRole('button', { name: 'Dismiss' }).click();
    await row.locator('.ui-row-main').click();
    const host = page.locator('.m-term-host');
    await expect(host.locator('textarea')).toBeEditable({ timeout: 30_000 });
    await page.locator('[data-hint="terminal"]').getByRole('button', { name: 'Dismiss' }).click();
    await page.evaluate(() => document.dispatchEvent(new Event('freeze')));
    await startTerminalProbe(app, term, addr, 'arrow');
    await page.evaluate(() => document.dispatchEvent(new Event('resume')));
    await expectTerminalProbe(host, remoteClient.desktop);
    await host.locator('textarea').focus();
    await page.keyboard.press('ArrowUp');
    await term.waitScreen(addr, /^  received:\s*1b\s+4f\s+41/m);
  } finally {
    await mobile?.close();
    await pwa.close();
  }
});

test('a paired phone answers requests after reconnect, opens sheets and controls the terminal', async ({
  app,
  instance,
  remoteClient,
  term,
}) => {
  test.setTimeout(180_000);

  await newTerminalTab(app);
  const shellAddr = await terminalOfPane(term, 1);
  await run(app, term, shellAddr, 'echo mobile-view-$((6*7))', /^mobile-view-42$/m);

  const chat = await newChat(app);
  await send(chat, 'hello phone');
  await expect(chat).toContainText('Echo #1: hello phone');
  await send(chat, 'permission train.py');
  await expect(chat.locator('.chat-state')).toHaveText('Waiting for you', { timeout: 20_000 });
  const chatInfo = await onlyChat(instance);

  await instance.api('PUT', '/api/backend/settings', { key: 'remote.name', value: 'Mobile Hub' });
  const cert = await publishOperatorWss(instance);

  const pwa = await serveMobilePwa(cert);
  let mobile: MobileBrowserHandle | undefined;
  try {
    mobile = await openMobileBrowser(`${pwa.url}/`, cert, remoteClient.desktop);
    const page = mobile.page;
    await pairPhone(instance, page);

    // Home page loads rows from the real Hub.
    const termRow = page.locator(`[data-row="term:local:${shellAddr}"]`);
    const chatRow = page.locator(`[data-row="chat:local:${chatInfo.id}"]`);
    await expect(termRow).toBeVisible({ timeout: 30_000 });
    await expect(chatRow).toBeVisible({ timeout: 30_000 });

    // 2. Gesture hint (`rowHold`): visible on first visit, dismisses cleanly, and persists across reload!
    const rowHint = page.locator('[data-hint="rowHold"]');
    await expect(rowHint).toBeVisible();
    await rowHint.getByRole('button', { name: 'Dismiss' }).click();
    await expect(rowHint).toHaveCount(0);
    const storedHints = await page.evaluate((key) => localStorage.getItem(key), `${paths.slug}.mobile.hintsSeen`);
    expect(JSON.parse(storedHints ?? '{}')).toMatchObject({ rowHold: true });

    // Hold a replacement connection at the browser boundary. No access
    // to plaintext protocol messages is needed to exercise recovery.
    const sockets: WebSocketRoute[] = [];
    let holdHandshake = false;
    let retired = false;
    await page.routeWebSocket(/^wss:/, (socket) => {
      sockets.push(socket);
      if (holdHandshake) {
        // Accept the browser socket without connecting this attempt to the Hub.
        socket.onClose(() => {
          retired = true;
        });
      } else socket.connectToServer();
    });
    await mobile.reload();
    await expect(termRow).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-hint="rowHold"]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Refresh' })).toBeEnabled({ timeout: 30_000 });

    // A pending approval changes on the desktop while the phone is
    // offline. Its replacement must win, even in the very same chat.
    const attention = page.locator(`[data-row="attention:chat:local:${chatInfo.id}"]`);
    await expect(attention).toContainText('Write train.py', { timeout: 30000 });
    const connected = sockets.length;
    expect(connected).toBeGreaterThan(0);
    const reject = async () => {
      await chat.getByRole('button', { name: 'Reject', exact: true }).last().click();
      await expect(chat.locator('.chat-state')).toHaveText('Ready');
    };
    // Playwright forces focus in its browser contexts. Send the lifecycle
    // events directly while the browser is waiting for the Noise reply.
    holdHandshake = true;
    try {
      await sockets[connected - 1]!.close({ code: 1012, reason: 'fixture reconnect' });
      await expect.poll(() => sockets.length, { timeout: 30000 }).toBeGreaterThan(connected);
      await page.evaluate(() => document.dispatchEvent(new Event('freeze')));
      await expect.poll(() => retired).toBe(true);
      await reject();
      await send(chat, 'permission current.py');
      await expect(chat.locator('.chat-state')).toHaveText('Waiting for you');
    } finally {
      holdHandshake = false;
      await page.evaluate(() => document.dispatchEvent(new Event('resume')));
    }
    await expect.poll(() => sockets.length, { timeout: 10000 }).toBe(connected + 2);
    await expect(attention).toContainText('Write current.py', { timeout: 30000 });
    await expect(attention).not.toContainText('Write train.py');
    await expect(chatRow).toBeVisible();
    await attention.locator('[data-action="deny"]').click();
    await expect(chat.locator('.chat-state')).toHaveText('Ready');
    await expect(attention).toHaveCount(0, { timeout: 30000 });
    await send(chat, 'permission final.py');
    await expect(attention).toContainText('Write final.py', { timeout: 30000 });
    expect(existsSync(join(instance.home, 'train.py'))).toBe(false);
    expect(existsSync(join(instance.home, 'current.py'))).toBe(false);

    // 3. `<meta name="theme-color">` darkens when a dialog/sheet opens and restores on close!
    const readThemeColor = () => page.evaluate(() => document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content ?? '');
    const baseColor = await readThemeColor();
    expect(baseColor).toMatch(/^#[0-9a-f]{6}$/i);

    // Open the chat row's MenuSheet (touch action sheet over backdrop -> registers dialog overlay).
    await chatRow.getByRole('button', { name: /^Actions for / }).click();
    await expect(page.getByRole('dialog')).toBeVisible({ timeout: 10_000 });
    const dimmedColor = await waitFor(
      async () => {
        const c = await readThemeColor();
        return c && c !== baseColor ? c : undefined;
      },
      { what: 'meta[name="theme-color"] to darken when sheet opens', timeout: 5_000 },
    );
    expect(hexBrightness(dimmedColor)).toBeLessThan(hexBrightness(baseColor));

    // Close the sheet and verify `<meta name="theme-color">` restores to the exact base color.
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await waitFor(async () => (await readThemeColor()) === baseColor, {
      what: 'meta[name="theme-color"] to restore after sheet closes',
      timeout: 5_000,
    });

    await chatRow.locator('.ui-row-main').click();
    await expect(page.locator('.chat-page .conv')).toContainText('Echo #1: hello phone', { timeout: 30_000 });
    const composer = page.locator('.chat-page textarea').first();
    await expect(composer).toBeVisible({ timeout: 15_000 });
    await expect(composer).toBeEditable();
    await page.locator('.chat-page .conv-ask').getByRole('button', { name: 'Reject', exact: true }).last().click();
    await expect(chat.locator('.chat-state')).toHaveText('Ready');
    await page.locator('.m-bar [data-back]').first().click();
    await expect(termRow).toBeVisible({ timeout: 15_000 });
    await termRow.locator('.ui-row-main').click();
    await expect(page.locator('.m-term-host')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('.term-shared-canvas, .m-term-host canvas.term-canvas').first()).toBeAttached({ timeout: 20_000 });

    await expect(page.locator('.m-term-host textarea')).toBeEditable();
    const termHint = page.locator('[data-hint="terminal"]');
    await expect(termHint).toBeVisible();
    await termHint.getByRole('button', { name: 'Dismiss' }).click();
    await expect(termHint).toHaveCount(0);

    await page.locator('.m-term-host textarea').focus();
    await run(page, term, shellAddr, 'echo paired-mobile-$((6*7))', /^paired-mobile-42$/m);
  } finally {
    await mobile?.close();
    await pwa.close();
  }
});
