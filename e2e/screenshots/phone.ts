// The Mobile PWA on a phone's screen, for its screenshots: its static build
// (scripts/e2e.sh) served over HTTPS as it is deployed (its _headers, its
// Content Security Policy; /config.json without a Cloud, so that nothing
// leaves the machine), shown in a window of the desktop app's Electron with
// a session of its own, emulated as a phone held upright (its viewport, its
// pixel ratio, touch, so that nothing hovers), in the dark theme. The window
// trusts the operator certificate the hub's WSS endpoint and the server
// present, as a phone trusts its system's certificates.

import { expect, type Page } from '@playwright/test';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { extname, join, normalize, sep } from 'node:path';
import type { Desktop } from '../harness/desktop';
import { paths } from '../harness/paths';
import { PHONE } from './manifest';

/** A certificate and its key, PEM. */
export interface Cert {
  certPem: string;
  keyPem: string;
}

const TYPES: Record<string, string> = {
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

/** The rules of a Cloudflare-style _headers file: a path or a prefix
 * ending in *, and its headers. */
function headerRules(text: string): { path: string; headers: [string, string][] }[] {
  const rules: { path: string; headers: [string, string][] }[] = [];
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

export interface Pwa {
  readonly url: string;
  close(): Promise<void>;
}

/** Serves the PWA's build on 127.0.0.1 over HTTPS with cert. */
export async function servePwa(cert: Cert, root = paths.mobile): Promise<Pwa> {
  const rules = headerRules(readFileSync(join(root, '_headers'), 'utf8'));
  const server: Server = createServer({ cert: cert.certPem, key: cert.keyPem }, (req, res) => {
    const path = new URL(req.url ?? '/', 'https://pwa').pathname;
    for (const r of rules) {
      if (r.path === path || (r.path.endsWith('*') && path.startsWith(r.path.slice(0, -1)))) {
        for (const [k, v] of r.headers) res.setHeader(k, v);
      }
    }
    // Direct pairing only: no Cloud to reach.
    if (path === '/config.json') {
      res.setHeader('Content-Type', 'application/json');
      res.end('{}');
      return;
    }
    let file = normalize(join(root, path));
    if (!file.startsWith(root + sep) || !isFile(file)) file = join(root, 'index.html');
    res.setHeader('Content-Type', TYPES[extname(file)] ?? 'application/octet-stream');
    res.end(readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `https://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** A phone: the PWA's window and how to drive it. */
export interface Phone {
  readonly page: Page;
  /** Loads url in the window (from Electron's main process: the window's
   * own navigation would leave the app, harness/desktop.ts's guard). */
  load(url: string): Promise<void>;
  /** Loads the page again. */
  reload(): Promise<void>;
  /** Writes a PNG of the screen at the phone's pixel ratio (CDP's own
   * capture: Playwright's would be at the window's 1x). */
  capture(path: string): Promise<void>;
  close(): Promise<void>;
}

/** Opens a phone-sized window of the desktop app on url, which trusts cert. */
export async function openPhone(desktop: Desktop, url: string, cert: Cert): Promise<Phone> {
  const opened = desktop.app.waitForEvent('window', { timeout: 30_000 });
  const id = await desktop.app.evaluate(
    async ({ BrowserWindow, session }, o) => {
      const ses = session.fromPartition(`e2e-phone-${Date.now()}`);
      const pem = (s: string) => s.replace(/\s+/g, '');
      ses.setCertificateVerifyProc((req: { certificate: { data: string } }, done: (verdict: number) => void) =>
        done(pem(req.certificate.data) === pem(o.cert) ? 0 : -3),
      );
      const win = new BrowserWindow({
        width: o.width,
        height: o.height,
        useContentSize: true,
        resizable: false,
        enableLargerThanScreen: true,
        show: true,
        webPreferences: { session: ses, contextIsolation: true, sandbox: true, backgroundThrottling: false },
      });
      void win.loadURL(o.url);
      return win.id;
    },
    { url, cert: cert.certPem, width: PHONE.width, height: PHONE.height },
  );
  const page = await opened;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: PHONE.width,
    height: PHONE.height,
    deviceScaleFactor: PHONE.scale,
    mobile: true,
    screenWidth: PHONE.width,
    screenHeight: PHONE.height,
    screenOrientation: { type: 'portraitPrimary', angle: 0 },
  });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'prefers-color-scheme', value: 'dark' },
      { name: 'prefers-reduced-motion', value: 'reduce' },
    ],
  });
  const inWindow = (fn: string, arg?: string) =>
    desktop.app.evaluate(
      ({ BrowserWindow }, o) => {
        const wc = BrowserWindow.fromId(o.id)?.webContents;
        if (!wc) throw new Error('the phone window is gone');
        if (o.fn === 'load') return wc.loadURL(o.arg!);
        if (o.fn === 'reload') return wc.reload();
        BrowserWindow.fromId(o.id)?.destroy();
      },
      { id, fn, arg },
    );
  await page.waitForLoadState('domcontentloaded');
  const media = await page.evaluate(() => ({
    width: window.innerWidth,
    dpr: window.devicePixelRatio,
    hover: matchMedia('(hover: hover)').matches,
    dark: matchMedia('(prefers-color-scheme: dark)').matches,
  }));
  expect(media).toEqual({ width: PHONE.width, dpr: PHONE.scale, hover: false, dark: true });
  // The page's clock is the one that stamps the hub's data (the real one):
  // the demo clock (README.md: Clocks) would tell the rows' times wrong.
  const skew = (await page.evaluate(() => Date.now())) - Date.now();
  expect(Math.abs(skew), 'the phone runs on the real clock').toBeLessThan(60_000);
  return {
    page,
    load: async (to) => {
      await inWindow('load', to);
      await page.waitForLoadState('domcontentloaded');
    },
    reload: async () => {
      const loaded = page.waitForEvent('load');
      await inWindow('reload');
      await loaded;
    },
    capture: async (path) => {
      // No caret: nothing keeps the focus.
      await page.evaluate(async () => {
        (document.activeElement as HTMLElement | null)?.blur?.();
        await document.fonts.ready;
      });
      await page.waitForTimeout(400);
      const shot = (await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true })) as { data: string };
      writeFileSync(path, Buffer.from(shot.data, 'base64'));
    },
    close: async () => {
      await inWindow('close');
    },
  };
}
