// @covers-plugin files git search terminals
// The desktop and Mobile PWA pair over WSS with one-time offers.

import { chromium, type WebSocketRoute, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { extname, join, normalize, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  acceptServerSession,
  generateX25519KeyPair,
  HUBLINK_API_VERSION,
  HUBLINK_PROTO_VERSION,
  type MuxStream,
} from '../../backend/shared/proto/hublink/index.ts';
import { AUX_CHUNK, AUX_JSON } from '../../backend/shared/proto/hublink/bridgewire.ts';
import {
  PAIRING_CODE_CAPABILITY,
  PAIR_REQUEST_TYPE,
  PairReplyStatus,
  type PairRequestMessage,
} from '../../backend/shared/proto/pairing/request.ts';
import { generateSelfSignedCert } from '../../backend/shared/proto/hublink-transports/cert.ts';
import { WssEndpointServer } from '../../backend/shared/proto/hublink-transports/wss.ts';
import { encodePairingOffer } from '../../backend/shared/proto/pairing/offer.ts';
import { base64UrlEncode } from '../../backend/shared/push/hpke.ts';
import { MOBILE_IDB_NAME } from '../../mobile/src/brand.ts';
import { encodeNamespaceKey, IDB_VERSION } from '../../mobile/src/storage/idb.ts';
import { newChat, onlyChat, send } from '../harness/chat';
import { Desktop, desktopUnavailable } from '../harness/desktop';
import { expect, test } from '../harness/fixtures';
import type { Instance } from '../harness/instance';
import { paths, repoRoot } from '../harness/paths';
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

test('Mobile PWA in Chromium falls back to local machine hostname when paired against a legacy Hub omitting hub_name', async () => {
  test.setTimeout(120_000);

  const cert = generateSelfSignedCert({ commonName: 'localhost', dnsNames: ['localhost'], ipAddresses: ['127.0.0.1'] });
  const hubKeyPair = generateX25519KeyPair();
  const hubId = randomBytes(16).toString('hex');
  const pairCode = '23456789AB';
  const pairedPubkeys = new Set<string>();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const sendJsonResponse = (stream: MuxStream, status: number, body: unknown) => {
    stream.trySend(encoder.encode(JSON.stringify({ t: 'head', head: { status, headers: [['content-type', 'application/json']] } })), {
      aux: AUX_JSON,
    });
    stream.trySend(encoder.encode(JSON.stringify(body)), { aux: AUX_CHUNK });
    stream.trySend(encoder.encode(JSON.stringify({ t: 'end' })), { aux: AUX_JSON });
    stream.end();
  };

  // Start a minimal real Noise IK + WSS mock legacy Hub whose pairing offer AND
  // `GET /api/backend/config` deliberately omit `hub_name`, forcing the PWA to
  // fall back to `GET /api/machines`'s local machine hostname.
  const wssServer = new WssEndpointServer({
    enabled: true,
    host: '127.0.0.1',
    port: 0,
    tls: { mode: 'provided', cert: cert.certPem, key: cert.keyPem },
    onConnection: (transport) => {
      let peerHex = '';
      void acceptServerSession(transport, {
        hello: {
          proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
          api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
          caps: [PAIRING_CODE_CAPABILITY],
          build: '0.9.0-legacy',
        },
        staticKeyPair: hubKeyPair,
        lookupDevice: (remotePubkey) => {
          peerHex = Buffer.from(remotePubkey).toString('hex');
          if (pairedPubkeys.has(peerHex)) return { status: 'ok', deviceId: 'dev_legacy_1' };
          return { status: 'unknown', allowPairing: true };
        },
        mux: {
          onStream: (stream) => {
            let openMsg: Record<string, unknown> | null = null;
            try {
              openMsg = JSON.parse(decoder.decode(stream.openPayload)) as Record<string, unknown>;
            } catch {
              openMsg = null;
            }
            if (!openMsg) {
              stream.end();
              return;
            }
            // Pairing-mode request stream (`submitPairCode`).
            if (openMsg.t === PAIR_REQUEST_TYPE) {
              const req = openMsg as unknown as PairRequestMessage;
              if (req.code === pairCode && peerHex) {
                pairedPubkeys.add(peerHex);
                stream.trySend(
                  encoder.encode(
                    JSON.stringify({
                      ok: true,
                      status: PairReplyStatus.Approved,
                      hubId,
                      device: { id: 'dev_legacy_1', user: 'owner', deviceClass: 'mobile' },
                    }),
                  ),
                );
                stream.end();
              } else {
                stream.trySend(encoder.encode(JSON.stringify({ ok: false, error: 'pairing_code_invalid' })));
                stream.end();
              }
              return;
            }
            // Channel streams (`/ws`, `/api/v1/term`): open quietly and stay open.
            if (openMsg.t === 'channel') {
              stream.trySend(encoder.encode(JSON.stringify({ t: 'open', protocol: '' })), { aux: AUX_JSON });
              return;
            }
            // HTTP request streams (`GET /api/backend/config`, `GET /api/machines`, etc.).
            if (openMsg.t === 'request') {
              const head = openMsg.head as { url?: string } | undefined;
              const pathname = head?.url ? new URL(head.url).pathname : '/';
              if (pathname === '/api/backend/config') {
                // Legacy Hub response: deliberately omits `hub_name`!
                sendJsonResponse(stream, 200, { version: '0.9.0' });
                return;
              }
              if (pathname === '/api/machines') {
                sendJsonResponse(stream, 200, [
                  {
                    id: 'local',
                    label: 'LegacyBox (local)',
                    kind: 'local',
                    status: 'ready',
                    enabled: true,
                    info: { hostname: 'legacy-workstation.local' },
                  },
                ]);
                return;
              }
              if (pathname === '/api/p/chat/inbox' || pathname === '/api/inbox') {
                sendJsonResponse(stream, 200, { items: [] });
                return;
              }
              if (pathname.endsWith('/layout')) {
                sendJsonResponse(stream, 200, { workspaces: [] });
                return;
              }
              if (pathname.endsWith('/chats')) {
                sendJsonResponse(stream, 200, { chats: [] });
                return;
              }
              if (pathname.endsWith('/terminals')) {
                sendJsonResponse(stream, 200, { terminals: [] });
                return;
              }
              sendJsonResponse(stream, 200, {});
            }
          },
        },
      }).catch(() => {});
    },
  });

  const started = await wssServer.start();
  let pwa: Awaited<ReturnType<typeof serveMobilePwa>> | undefined;
  let mobile: MobileBrowserHandle | undefined;
  try {
    pwa = await serveMobilePwa(cert);
    mobile = await openMobileBrowser(`${pwa.url}/`, cert);
    const page = mobile.page;
    // Pairing offer deliberately omits `name` (legacy Hub offer).
    const legacyOffer = encodePairingOffer({
      v: 2,
      t: 'hublink-pair',
      hub: hubId,
      key: base64UrlEncode(hubKeyPair.publicKey),
      code: pairCode,
      exp: Date.now() + 10 * 60_000,
      cls: 'mobile',
      wss: [{ url: started.url }],
    });

    await page.getByRole('button', { name: 'Pair a Hub' }).first().click();
    await page.locator('#mobile-qr-payload').fill(legacyOffer);
    await page.getByRole('button', { name: 'Pair', exact: true }).click();
    await expect(page.getByText(/^Paired with/)).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Done' }).click();

    // Once connected, `learnHubName()` sees no `hub_name` in `/api/backend/config`,
    // queries `/api/machines`, strips `.local` from `legacy-workstation.local`, and
    // displays `legacy-workstation` in the top bar Hub switcher button (never raw `hubId`)!
    const hubButton = page.locator('.m-hub-button');
    await expect(hubButton).toContainText('legacy-workstation', { timeout: 20_000 });
    await expect(hubButton).not.toContainText(hubId);

    // Open the Hub Switcher and confirm the legacy Hub row displays the fallback hostname.
    await hubButton.click();
    const hubRow = page.locator(`[data-row="hub:${hubId}"]`);
    await expect(hubRow).toBeVisible({ timeout: 10_000 });
    await expect(hubRow).toContainText('legacy-workstation');
    await expect(hubRow).not.toContainText(hubId);
  } finally {
    await mobile?.close();
    await pwa?.close();
    await wssServer.close();
  }
});

test('mobile IndexedDB upgrade retains pairing and pending reviews while removing terminal input', async () => {
  const cert = generateSelfSignedCert({ commonName: 'localhost', dnsNames: ['localhost'], ipAddresses: ['127.0.0.1'] });
  const pwa = await serveMobilePwa(cert);
  let mobile: MobileBrowserHandle | undefined;
  try {
    mobile = await openMobileBrowser(pwa.url + '/config.json', cert);
    const { page } = mobile;
    const key = encodeNamespaceKey('fixture', 'hub');
    await page.evaluate(
      ({ name, key }) =>
        new Promise<void>((resolve, reject) => {
          const open = indexedDB.open(name, 2);
          open.onupgradeneeded = () => {
            const db = open.result;
            const owner = { nsKey: key, accountId: 'fixture', hubId: 'hub' };
            db.createObjectStore('pairings').put({ ...owner, hubName: 'Demo', directEndpoints: [], pairedAt: 1 }, key);
            db.createObjectStore('sessions').put(
              {
                ...owner,
                leaseId: 'test-lease',
                uncertainActions: [
                  {
                    id: 'op',
                    kind: 'terminal',
                    targetId: 't',
                    summary: 'private-preview',
                    payload: { machineId: 'm', terminal: 't', data: 'private-input', bytes: 'private-binary' },
                    sentAt: Date.now() - 100,
                    disconnectedAt: Date.now() - 50,
                  },
                  {
                    id: 'review',
                    kind: 'approval',
                    targetId: 'q',
                    summary: 'Review',
                    payload: { machineId: 'm', chatId: 'c', approvalId: 'q' },
                    sentAt: Date.now() - 100,
                    disconnectedAt: Date.now() - 50,
                  },
                  {
                    id: 'aged',
                    kind: 'chat',
                    targetId: 'c',
                    summary: 'private-old',
                    payload: { machineId: 'm', chatId: 'c', text: 'private-old' },
                    sentAt: 1,
                    disconnectedAt: 2,
                  },
                ],
              },
              key,
            );
          };
          open.onsuccess = () => {
            open.result.close();
            resolve();
          };
          open.onerror = () => reject(open.error);
        }),
      { name: MOBILE_IDB_NAME, key },
    );
    await page.goto(pwa.url + '/', { waitUntil: 'domcontentloaded' });
    await expect
      .poll(() => page.evaluate(async (name) => (await indexedDB.databases()).find((db) => db.name === name)?.version, MOBILE_IDB_NAME))
      .toBe(IDB_VERSION);
    const data = await page.evaluate(
      ({ name, key }) =>
        new Promise<unknown[]>((resolve, reject) => {
          const open = indexedDB.open(name);
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const db = open.result;
            const tx = db.transaction(['pairings', 'sessions'], 'readonly');
            const pair = tx.objectStore('pairings').get(key);
            const session = tx.objectStore('sessions').get(key);
            tx.oncomplete = () => {
              db.close();
              resolve([pair.result, session.result]);
            };
            tx.onabort = () => reject(tx.error);
          };
        }),
      { name: MOBILE_IDB_NAME, key },
    );
    const oldWriter = await page.evaluate(
      (name) =>
        new Promise<string>((resolve) => {
          const attempt = indexedDB.open(name, 3);
          attempt.onerror = () => resolve(attempt.error?.name ?? 'unknown');
          attempt.onsuccess = () => {
            attempt.result.close();
            resolve('opened');
          };
        }),
      MOBILE_IDB_NAME,
    );
    expect(oldWriter).toBe('VersionError');
    expect(data[0]).toMatchObject({ hubName: 'Demo' });
    expect(data[1]).toMatchObject({
      leaseId: 'test-lease',
      uncertainActions: [
        { id: 'op', summary: '', payload: { machineId: 'm', terminal: 't' } },
        { id: 'review', payload: { approvalId: 'q' } },
        { id: 'aged', reviewOnly: 'expired', summary: '', payload: {}, targetId: '' },
      ],
    });
    expect(JSON.stringify(data)).not.toContain('private-');
  } finally {
    await mobile?.close();
    await pwa.close();
  }
});

test('two IndexedDB connections merge pairing changes and reject stale notifications', async () => {
  const cert = generateSelfSignedCert({ commonName: 'localhost', dnsNames: ['localhost'], ipAddresses: ['127.0.0.1'] });
  // Exercise the same storage module from independent database connections.
  // Serve it only in this test browser, without adding a PWA debug endpoint.
  const body = execFileSync('bun', ['build', 'mobile/src/storage/idb.ts', '--target=browser'], { cwd: repoRoot });
  const pwa = await serveMobilePwa(cert);
  let mobile: MobileBrowserHandle | undefined;
  try {
    mobile = await openMobileBrowser(pwa.url + '/config.json', cert);
    const url = pwa.url + '/storage-test.js';
    await mobile.page.route(url, (route) => route.fulfill({ contentType: 'text/javascript', body }));
    const results = await mobile.page.evaluate(async (url) => {
      const mod: typeof import('../../mobile/src/storage/idb.ts') = await import(url);
      const open = () => new mod.MobileNamespaceStore(new mod.BrowserIndexedDbDriver('pairing-test'));
      const page = open(),
        worker = open();
      try {
        const record = await page.savePairing({
          accountId: 'test',
          hubId: 'hub',
          hubName: 'First',
          deviceId: 'device',
          deviceName: 'phone',
          hubPubkey: 'key',
          directEndpoints: [],
          pushRoutingId: 'old',
          pushPubkey: 'push',
          pairedAt: 123,
          revoked: false,
        });
        const observed = await worker.getPairing('test', 'hub');
        await Promise.all([page.renamePairing('test', 'hub', { customName: 'Mine' }, record), worker.changePushRoute(observed!, 'new')]);
        const latest = await page.getPairing('test', 'hub');
        await page.savePairing({ ...record, hubName: 'Replacement' });
        const replaced = await worker.changePushRoute(observed!, 'late');
        const current = await page.getPairing('test', 'hub');
        const sentAt = Date.now();
        const action = (id: string) => ({
          id,
          kind: 'chat' as const,
          targetId: 'c',
          summary: id,
          payload: { machineId: 'm', chatId: 'c', text: id },
          sentAt,
          disconnectedAt: sentAt,
        });
        const old = action('old');
        await page.updateSession(current!, { added: [old], removed: [] });
        await Promise.all([
          page.updateSession(current!, { added: [action('first')], removed: ['old'] }),
          worker.updateSession(current!, { added: [action('second')], removed: [] }),
          worker.updateSession(current!, { transport: 'wss', connectedAt: 15, leaseExpiresAt: null }),
        ]);
        const combined = await worker.getSession('test', 'hub');
        const reservations = await Promise.all([
          page.reserveReview(current!, action('first')),
          worker.reserveReview(current!, action('first')),
        ]);
        const pending = await page.getSession('test', 'hub');
        await reservations.find(Boolean)?.settle();
        const remaining = await page.getSession('test', 'hub');
        const renewed = await page.savePairing({ ...current! });
        const retired = await worker.getSession('test', 'hub', renewed);
        const priorRead = await worker.getSession('test', 'hub', current!);
        const lateRetry = await worker.reserveReview(renewed, action('second'));
        const staleRemoval = await worker.purgeHubNamespace(observed!);
        const kept = await worker.getPairing('test', 'hub');
        await page.purgeHubNamespace(renewed);
        await worker.updateSession(current!, { added: [], removed: [] });
        const session = await page.getSession('test', 'hub');
        const removed = await worker.changePushRoute(current!, 'later');
        const other = await page.savePairing({ ...record, accountId: 'another' });
        const bad = await page.savePairing({ ...record, hubId: 'bad' });
        await page.updateSession(bad, { added: [], removed: [] });
        const driver = new mod.BrowserIndexedDbDriver('pairing-test');
        let rejected = false;
        try {
          await driver.put('pairings', bad.nsKey, { ...bad, nsKey: other.nsKey });
          try {
            await worker.purgeAccount('test');
          } catch {
            rejected = true;
          }
          rejected = rejected && !!(await page.getSession('test', 'bad')) && !!(await page.getPairing('another', 'hub'));
          await driver.put('pairings', bad.nsKey, bad);
          await worker.purgeAccount('test');
          rejected = rejected && !(await page.getSession('test', 'bad')) && !!(await page.getPairing('another', 'hub'));
        } finally {
          driver.close();
        }
        return {
          latest,
          accountSafe: rejected,
          previousRead: !!priorRead,
          previousReplay: !!lateRetry,
          retired,
          queue: combined?.uncertainActions.map((item) => item.id).sort(),
          connectedAt: combined?.lastConnectedAt,
          retries: reservations.filter(Boolean).length,
          reviewOnly: pending?.uncertainActions.filter((item) => item.reviewOnly).length,
          remaining: remaining?.uncertainActions.map((item) => item.id),
          changed: !!replaced || !!removed || !!staleRemoval || !!session || kept?.hubName !== 'Replacement',
          restored: !!(await page.getPairing('test', 'hub')),
          name: current?.hubName,
        };
      } finally {
        page.close();
        worker.close();
      }
    }, url);
    expect(results).toMatchObject({
      latest: { customName: 'Mine', pushRoutingId: 'new' },
      name: 'Replacement',
      accountSafe: true,
      previousRead: false,
      previousReplay: false,
      retired: { lastConnectedAt: null, uncertainActions: [{ id: 'second', summary: '', payload: {}, reviewOnly: 'previous_pairing' }] },
      queue: ['first', 'second'],
      connectedAt: 15,
      retries: 1,
      reviewOnly: 1,
      remaining: ['second'],
      changed: false,
      restored: false,
    });
  } finally {
    await mobile?.close();
    await pwa.close();
  }
});
