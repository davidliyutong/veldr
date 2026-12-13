// Paired `view`-level access UI (Desktop & Mobile PWA) and Mobile PWA Chromium
// checks:
//   1. Paired `view`-level Desktop device UI: pairs an Electron Desktop client
//      as a `view` user via one-time pairing code over WSS and verifies that
//      `files` (Explorer), `git` (Source Control), and `search` (Search) plugins
//      are hidden from the UI while view-only terminal observation works and
//      write operations are blocked.
//   2. Paired `view`-level Mobile PWA UI + Chromium checks: serves `paths.mobile`
//      over HTTPS, opens it in Playwright Chromium (falling back to an isolated
//      phone-sized Electron Chromium window when standalone Chromium is absent),
//      pairs as a `view` mobile device over WSS, and verifies:
//        - Gesture hints (`rowHold`, `terminal`) show, dismiss cleanly, and
//          persist across reload,
//        - `<meta name="theme-color">` darkens when a sheet/dialog opens and
//          restores to the exact base color on close,
//        - Read-only chat & terminal UI (disabled composer with view-only
//          placeholder, view-only permission card notice, live terminal renders
//          without sending typed input, and hub rejects write WSS operations).
//   3. Old-hub hostname fallback UI in Mobile PWA Chromium: pairs the built PWA
//      against a real Noise IK + WSS legacy mock Hub whose pairing offer and
//      `GET /api/backend/config` omit `hub_name`, and verifies the PWA falls back
//      to the local machine's hostname (`legacy-workstation`) rather than raw
//      `hubId`.

import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { createRequire } from 'node:module';
import { extname, join, normalize, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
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
} from '../../backend/shared/proto/hublink/pairing.ts';
import { generateSelfSignedCert } from '../../backend/shared/proto/hublink-transports/cert.ts';
import { WssEndpointServer } from '../../backend/shared/proto/hublink-transports/wss.ts';
import { encodePairingOffer } from '../../backend/shared/proto/pairing/offer.ts';
import { base64UrlEncode } from '../../backend/shared/push/hpke.ts';
import { HubOpsLink, MobileOpsClient } from '../../mobile/src/ops/index.ts';
import { generateMobileDeviceKeyBundle } from '../../mobile/src/storage/keys.ts';
import { openMobileHublinkSession } from '../../mobile/src/transport/hublink.ts';
import { connectBrowserWssTransport, type BrowserWebSocketLike } from '../../mobile/src/transport/wss.ts';
import { newChat, onlyChat, send } from '../harness/chat';
import { Desktop, desktopUnavailable } from '../harness/desktop';
import { expect, test } from '../harness/fixtures';
import type { Instance } from '../harness/instance';
import { paths, repoRoot } from '../harness/paths';
import { newTerminalTab, run, terminalOfPane } from '../harness/ui';
import { waitFor } from '../harness/wait';

test.use({ instanceOptions: { args: ['--wss-listen', '127.0.0.1:0'] } });

const WebSocketWithCA = createRequire(join(repoRoot, 'backend', 'package.json'))('ws') as new (
  url: string,
  opts: { ca: string },
) => BrowserWebSocketLike;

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
  await instance.api('PUT', '/api/settings', { key: 'remote.wss.cert', value: certFile });
  await instance.api('PUT', '/api/settings', { key: 'remote.wss.key', value: keyFile });
  await waitFor(
    async () => {
      const s = await instance.api<{ wss: { listening: boolean; selfSigned?: boolean } }>('GET', '/api/remote');
      return s.wss.listening && s.wss.selfSigned === false;
    },
    { what: 'WSS endpoint serving operator certificate', timeout: 20_000 },
  );
  return { certPem: cert.certPem, keyPem: cert.keyPem };
}

/** Configures `owner` (admin) and `viewer` (view) users and removes the default
 * wildcard admin grant so `viewer` strictly receives `view` access. */
async function configureViewUser(instance: Instance): Promise<void> {
  await instance.api('POST', '/api/access/users', { id: 'owner', name: 'Owner', defaultLevel: 'admin' });
  await instance.api('POST', '/api/access/users', { id: 'viewer', name: 'Viewer', defaultLevel: 'view' });
  await instance.api('DELETE', '/api/access/grants?subject=*&tag=*');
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
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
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
    try {
      const browser: Browser = await chromium.launch({ executablePath: chromiumExe, headless: true });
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
    } catch {
      // Fall through to Electron's Chromium runtime if standalone Chromium cannot launch here.
    }
  }

  // Fallback for CI where only Electron's Chromium runtime is installed.
  const ownedDesktop = !fallbackDesktop ? await Desktop.launch() : undefined;
  const hostDesktop = fallbackDesktop ?? ownedDesktop!;
  const opened = hostDesktop.app.waitForEvent('window', { timeout: 30_000 });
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
      void win.loadURL(o.url);
      return win.id;
    },
    { url, cert: cert.certPem },
  );
  const page = await opened;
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
  await page.waitForLoadState('domcontentloaded');
  return {
    page,
    reload: async () => {
      const loaded = page.waitForEvent('load');
      await hostDesktop.app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.webContents.reload(), winId);
      await loaded;
    },
    close: async () => {
      await hostDesktop.app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.destroy(), winId).catch(() => {});
      await ownedDesktop?.close().catch(() => {});
    },
  };
}

/** Parses a `#rrggbb` color into relative luminance (for verifying dimming). */
function hexBrightness(hex: string): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  if (!m) throw new Error(`unexpected hex color: ${hex}`);
  return parseInt(m[1]!, 16) + parseInt(m[2]!, 16) + parseInt(m[3]!, 16);
}

test('paired view-level Desktop device hides files/git/search plugins while view-only terminal observation works', async ({
  app,
  instance,
  term,
}, info) => {
  test.setTimeout(180_000);
  const why = desktopUnavailable();
  info.skip(!!why, why);

  // Admin creates a terminal tab with visible output so the viewer has a live terminal to observe.
  await newTerminalTab(app);
  const addr = await terminalOfPane(term, 1);
  await run(app, term, addr, 'echo view-visible-$((6*7))', /^view-visible-42$/m);

  // Create `viewer` (view) user and issue a desktop pairing code (uses Hub's SPKI-pinned self-signed WSS).
  await configureViewUser(instance);
  const issued = await instance.api<{ code: { id: string }; offer: string }>('POST', '/api/access/pair-codes', {
    deviceClass: 'desktop',
    user: 'viewer',
  });

  // Launch a separate Desktop client and pair it via the one-time offer as `viewer`.
  const viewerDesktop = await Desktop.launch();
  try {
    const pairPromise = viewerDesktop.win.evaluate(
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
        ).desktopShell.hubs.pairOffer({ offer, name: 'View Hub', deviceName: 'Viewer Desktop' }),
      issued.offer,
    );

    await waitFor(
      async () =>
        (await instance.api<{ code: { state: string } }>('GET', `/api/access/pair-codes/${issued.code.id}`)).code.state === 'claimed',
      { what: 'viewer desktop to claim pairing code', timeout: 30_000 },
    );
    await instance.api('POST', `/api/access/pair-codes/${issued.code.id}/approve`);

    const pairRes = await pairPromise;
    expect(pairRes.ok, JSON.stringify(pairRes)).toBe(true);
    if (!pairRes.ok) throw new Error(pairRes.error);

    const viewerWin = await viewerDesktop.switchHub(pairRes.hub.id);
    await expect(viewerWin.locator('.statusbar .conn.on')).toBeVisible({ timeout: 30_000 });

    // 1. Capabilities confirm `view` level with `viewOperations` excluding files/git/search.
    const caps = await viewerWin.evaluate(async () => {
      const r = await fetch('/api/access/capabilities');
      return (await r.json()) as {
        user: string;
        level: string;
        deviceClass: string;
        viewOperations?: string[];
        plugins: Record<string, { operation?: string }>;
      };
    });
    expect(caps).toMatchObject({ user: 'viewer', level: 'view', deviceClass: 'desktop' });
    expect(caps.viewOperations).toEqual(expect.arrayContaining(['hub', 'attention', 'chat', 'terminal']));
    expect(caps.viewOperations).not.toContain('files');
    expect(caps.viewOperations).not.toContain('git');

    // 2. Real UI shows the View-only badge and hides `Explorer` (files), `Source Control` (git),
    //    and `Search` (search) from the panel rail while keeping `Chats` visible!
    await expect(viewerWin.locator('.statusbar .prefix-badge.ro')).toBeVisible({ timeout: 15_000 });
    const rail = viewerWin.getByRole('navigation', { name: 'Panels' });
    await expect(rail).toBeVisible();
    await expect(rail.getByRole('button', { name: 'Chats', exact: true })).toBeVisible();
    await expect(rail.getByRole('button', { name: 'Explorer', exact: true })).toHaveCount(0);
    await expect(rail.getByRole('button', { name: 'Source Control', exact: true })).toHaveCount(0);
    await expect(rail.getByRole('button', { name: 'Search', exact: true })).toHaveCount(0);

    // 3. Direct files API is refused by the Hub with 403.
    const filesStatus = await viewerWin.evaluate(async () => (await fetch('/api/m/local/list?path=/')).status);
    expect(filesStatus).toBe(403);

    // 4. View-only terminal observation works cleanly while writes are blocked.
    await expect(viewerWin.locator('.pane .term-host').first()).toBeVisible({ timeout: 20_000 });
    await viewerWin.locator('.pane .term-host').first().click();
    await viewerWin.keyboard.type('echo viewer-should-not-run');
    await viewerWin.keyboard.press('Enter');
    await viewerWin.waitForTimeout(400);
    const screen = await term.screen(addr);
    expect(screen).toContain('view-visible-42');
    expect(screen).not.toContain('viewer-should-not-run');
  } finally {
    await viewerDesktop.close();
  }
});

test('paired view-level Mobile PWA in Chromium enforces read-only UI, dims theme-color on dialogs/sheets, and dismisses gesture hints', async ({
  app,
  instance,
  remoteClient,
  term,
}) => {
  test.setTimeout(180_000);

  // Admin creates a terminal and a Kimi chat (with a reply + pending permission) so the phone has
  // real home rows, chat view, permission card, and terminal view to inspect.
  await newTerminalTab(app);
  const shellAddr = await terminalOfPane(term, 1);
  await run(app, term, shellAddr, 'echo mobile-view-$((6*7))', /^mobile-view-42$/m);

  const chat = await newChat(app);
  await send(chat, 'hello mobile viewer');
  await expect(chat).toContainText('Echo #1: hello mobile viewer');
  await send(chat, 'permission train.py');
  await expect(chat.locator('.chat-state')).toHaveText('Waiting for you', { timeout: 20_000 });
  const chatInfo = await onlyChat(instance);

  await instance.api('PUT', '/api/settings', { key: 'remote.name', value: 'View Mobile Hub' });
  const cert = await publishOperatorWss(instance);
  await configureViewUser(instance);

  const pwa = await serveMobilePwa(cert);
  const mobile = await openMobileBrowser(`${pwa.url}/`, cert, remoteClient.desktop);
  const page = mobile.page;

  try {
    // 1. Pair Mobile PWA in Chromium as `viewer` (`view` access) via one-time pairing code.
    const issued = await instance.api<{ code: { id: string }; offer: string }>('POST', '/api/access/pair-codes', {
      deviceClass: 'mobile',
      user: 'viewer',
    });
    await page.getByRole('button', { name: 'Pair a Hub' }).first().click();
    await page.locator('#mobile-qr-payload').fill(issued.offer);
    await page.getByRole('button', { name: 'Pair', exact: true }).click();
    await waitFor(
      async () =>
        (await instance.api<{ code: { state: string } }>('GET', `/api/access/pair-codes/${issued.code.id}`)).code.state === 'claimed',
      { what: 'Mobile PWA to claim view pairing code', timeout: 30_000 },
    );
    await instance.api('POST', `/api/access/pair-codes/${issued.code.id}/approve`);
    await expect(page.getByText(/^Paired with/)).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Done' }).click();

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

    await mobile.reload();
    await expect(termRow).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-hint="rowHold"]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Refresh' })).toBeEnabled({ timeout: 30_000 });

    // 3. `<meta name="theme-color">` darkens when a dialog/sheet opens and restores on close!
    const readThemeColor = () => page.evaluate(() => document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content ?? '');
    const baseColor = await readThemeColor();
    expect(baseColor).toMatch(/^#[0-9a-f]{6}$/i);

    // Open the chat row's MenuSheet (touch action sheet over backdrop -> registers dialog overlay).
    await chatRow.getByRole('button', { name: /^Actions of / }).click();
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

    // 4. Paired `view`-level Chat UI: renders assistant response cleanly, composer is disabled
    //    with view-only placeholder, send button is disabled, and permission card is view-only!
    await chatRow.locator('.ui-row-main').click();
    await expect(page.locator('.chat-page .conv')).toContainText('Echo #1: hello mobile viewer', { timeout: 30_000 });
    const composer = page.locator('.chat-page textarea').first();
    await expect(composer).toBeVisible({ timeout: 15_000 });
    await expect(composer).toBeDisabled();
    await expect(composer).toHaveAttribute('placeholder', 'View only: messages cannot be sent from here.');
    await expect(page.locator('.chat-page .conv-ask')).toContainText('Waiting for an answer; this window is view only.');
    await expect(page.locator('.chat-page .conv-ask .ui-request-buttons')).toHaveCount(0);

    // 5. Paired `view`-level Terminal UI: renders cleanly, gesture hint shows & dismisses,
    //    and typed input does NOT write to the terminal on the Hub.
    await page.locator('.m-bar [data-back]').first().click();
    await expect(termRow).toBeVisible({ timeout: 15_000 });
    await termRow.locator('.ui-row-main').click();
    await expect(page.locator('.m-term-host')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('.term-shared-canvas, .m-term-host canvas.term-canvas').first()).toBeAttached({ timeout: 20_000 });

    const termHint = page.locator('[data-hint="terminal"]');
    await expect(termHint).toBeVisible();
    await termHint.getByRole('button', { name: 'Dismiss' }).click();
    await expect(termHint).toHaveCount(0);

    // Attempt to type into the view-only terminal and confirm the shell receives nothing.
    await page.locator('.m-term-host').click();
    await page.keyboard.type('echo mobile-view-blocked');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(400);
    const termScreen = await term.screen(shellAddr);
    expect(termScreen).toContain('mobile-view-42');
    expect(termScreen).not.toContain('mobile-view-blocked');

    // 6. Protocol-level check: a `view` mobile WSS session can read terminals but is refused writes.
    const keys = await generateMobileDeviceKeyBundle('acc_view_proto');
    await instance.pairDevice(Buffer.from(keys.noisePublicKeyRaw).toString('hex'), 'View Phone Proto', {
      user: 'viewer',
      deviceClass: 'mobile',
    });
    const status = await instance.api<{ wss: { bound?: string } }>('GET', '/api/remote');
    const l0 = await connectBrowserWssTransport({
      url: status.wss.bound!,
      createWebSocket: (u) => new WebSocketWithCA(u, { ca: cert.certPem }),
    });
    const session = await openMobileHublinkSession(l0, {
      staticKeyPair: { privateKey: keys.noisePrivateKey, publicKey: keys.noisePublicKeyRaw },
      pinnedHubPubkey: Buffer.from(instance.pubkey, 'hex'),
    });
    const ops = new MobileOpsClient();
    ops.attachLink(new HubOpsLink(session, { hubId: instance.hubId, slug: paths.slug }));
    try {
      expect((await ops.call('terminal.list', { machineId: 'local' }).promise).ok).toBe(true);
      const writeRes = await ops.call('terminal.input', { machineId: 'local', terminal: shellAddr, data: 'echo forbidden\r' }).promise;
      expect(writeRes.ok).toBe(false);
    } finally {
      ops.detachLink('test done');
    }
  } finally {
    await mobile.close();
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
                sendJsonResponse(stream, 200, { version: '0.9.0', level: 'operate' });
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
  const pwa = await serveMobilePwa({ certPem: cert.certPem, keyPem: cert.keyPem });
  const mobile = await openMobileBrowser(`${pwa.url}/`, { certPem: cert.certPem, keyPem: cert.keyPem });
  const page = mobile.page;

  try {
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
    await mobile.close();
    await pwa.close();
    await wssServer.close();
  }
});
