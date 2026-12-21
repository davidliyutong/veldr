// Start a separate, ephemeral Chromium context. Only memory-built fixture
// assets can load here. No server, hub, terminal, user profile or desktop IPC.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';
import { repoRoot } from './paths.ts';
import {
  playgroundOperations,
  permitted,
  playgroundMcp,
  type Grants,
  type PlaygroundResult,
  type Summary,
  type SampleOperation,
} from './playgroundProtocol.ts';

const root = join(repoRoot, 'renderer');
const origin = 'https://playground.invalid';
const scenes = ['command', 'failed', 'wide', 'multiline'];
type Preset = { id: string; zoom: number; width: number; height: number; locale: string; theme: string; density: string };
const presets = (JSON.parse(readFileSync(join(root, 'src/pages/playgroundFixtures.json'), 'utf8')) as { fixtures: Preset[] }).fixtures;

async function assets() {
  const require = createRequire(join(root, 'package.json'));
  const { build } = await import(pathToFileURL(require.resolve('vite')).href);
  const { uiResolve } = await import(pathToFileURL(require.resolve('@workspace/ui/vite')).href);
  const result = await build({
    root,
    configFile: false,
    resolve: uiResolve(root),
    envDir: false,
    publicDir: false,
    logLevel: 'silent',
    oxc: { jsx: { runtime: 'automatic' } },
    build: { write: false, minify: false, rolldownOptions: { input: join(root, 'playground.html') } },
  });
  const bundle = new Map<string, { contentType: string; body: Buffer }>();
  const types = new Map([
    ['html', 'text/html'],
    ['js', 'text/javascript'],
    ['css', 'text/css'],
    ['woff2', 'font/woff2'],
    ['woff', 'font/woff'],
    ['svg', 'image/svg+xml'],
    ['png', 'image/png'],
  ]);
  for (const file of result.output) {
    const contentType = types.get(file.fileName.split('.').at(-1));
    if (contentType) bundle.set('/' + file.fileName, { contentType, body: Buffer.from(file.code ?? file.source) });
  }
  return bundle;
}

export async function launchPlayground(options: Grants & { scene?: string; fixture?: string } = {}) {
  const grants = { capture: options.capture === true, interact: options.interact === true };
  const scene = options.scene ?? 'command';
  const preset = presets.find((f) => f.id === (options.fixture ?? 'desktop'));
  if (!preset || !scenes.includes(scene)) throw Error('Unknown sample');
  const { id: fixture, width, height, zoom, locale, theme, density } = preset;
  const url = origin + '/playground.html?' + new URLSearchParams({ scene, case: fixture, locale, theme, density });
  const files = await assets();
  const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ executablePath: existsSync(mac) ? mac : undefined });
  try {
    const context = await browser.newContext({
      viewport: { width: Math.floor(width / zoom), height: Math.floor(height / zoom) },
      deviceScaleFactor: zoom,
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
      acceptDownloads: false,
    });
    await context.route('**/*', (route) => {
      const requested = new URL(route.request().url());
      const asset = requested.origin === origin && files.get(requested.pathname);
      return asset
        ? route.fulfill({
            ...asset,
            headers: {
              'content-security-policy':
                "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; frame-ancestors 'none'",
            },
          })
        : route.abort();
    });
    await context.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(url);
    const trigger = page.locator('button.conv-toggle');
    await trigger.waitFor();
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    const id = randomUUID();
    const expires = performance.now() + 60000;
    let closing: Promise<void> | undefined;
    let interrupt: (() => void) | undefined;
    let serial = 0;
    let previous = '';
    let remaining = 128;
    let captures = 10;
    const unavailable = { ok: false, error: 'unavailable' } as const;
    const current = () => !closing && !page.isClosed() && page.url() === url && performance.now() < expires;
    const timer = setTimeout(revoke, 60000);
    timer.unref();
    function close() {
      if (!closing) {
        clearTimeout(timer);
        interrupt?.();
        closing = browser.close();
      }
      return closing;
    }
    function revoke() {
      void close().catch(() => {});
    }
    page.on('close', revoke);
    page.on('crash', revoke);
    page.on('framenavigated', revoke);
    context.on('page', revoke);

    async function observe() {
      const state: Summary = await trigger.evaluate(
        (button, sample) => {
          const box = button.getBoundingClientRect();
          if (
            document.hidden ||
            !button.checkVisibility() ||
            !button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
          )
            throw Error('Hidden sample');
          return {
            ...sample,
            expanded: button.getAttribute('aria-expanded') === 'true',
            focused: button === document.activeElement,
            hint: !!document.querySelector('.ui-tooltip'),
            bounds: { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) },
          };
        },
        { scene, fixture },
      );
      const key = JSON.stringify(state);
      if (key !== previous) {
        serial++;
        previous = key;
      }
      return { state, target: { window: id, revision: serial } };
    }

    async function execute(input: unknown): Promise<PlaygroundResult> {
      const invalid = { ok: false, error: 'invalid_request' } as const;
      if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.hasOwn(input, 'op')) return invalid;
      const args = input as Record<string, unknown>;
      const operation = playgroundOperations.find((o) => o.op === args.op);
      if (!operation) return invalid;
      const fields = Object.keys(operation.inputSchema.properties);
      if (Object.keys(args).length !== fields.length + 1 || !fields.every((field) => Object.hasOwn(args, field))) return invalid;
      if (operation.op === 'window.list') return { ok: true, windows: [(await observe()).target] };
      if (typeof args.window !== 'string' || !Number.isSafeInteger(args.revision) || Number(args.revision) < 1) return invalid;
      if (!permitted(operation.permission, grants)) return { ok: false, error: 'forbidden' };
      const op: SampleOperation = operation.op;
      const start = performance.now();
      const before = await observe();
      const stale = { ok: false, error: 'stale_target' } as const;
      if (before.target.window !== args.window || before.target.revision !== args.revision) return stale;
      if (!current()) return unavailable;
      let png: string | undefined;
      if (op === 'sample.capture') {
        if (captures-- <= 0) return { ok: false, error: 'forbidden' };
        const bytes = await page.screenshot({ type: 'png', scale: 'css', timeout: 3000 });
        if (bytes.length > 2 * 1024 * 1024) return unavailable;
        png = bytes.toString('base64');
      } else if (op === 'sample.focus') {
        if (!before.state.focused || !before.state.hint) {
          await page.mouse.move(1, 1);
          await trigger.blur();
          await page.keyboard.press('Shift');
          await trigger.focus();
        }
        await page.locator('.ui-tooltip').waitFor({ timeout: 2500 });
      } else if (op === 'sample.expand' || op === 'sample.collapse') {
        const expand = op === 'sample.expand';
        if (before.state.expanded !== expand) {
          await trigger.click({ timeout: 2000 });
          // Moving the row under a stationary pointer can leave a delayed
          // hint. Settle that transition before issuing the next target.
          await page.mouse.move(1, 1);
          await trigger.press('Escape');
          await page.locator('.ui-tooltip').waitFor({ state: 'hidden', timeout: 2000 });
          await page.locator('.conv-command').waitFor({ state: expand ? 'visible' : 'hidden', timeout: 2000 });
        }
      }
      const after = await observe();
      if (operation.permission !== 'interact' && serial !== args.revision) return stale;
      return { ok: true, ...after, elapsedMs: Math.round(performance.now() - start), ...(png ? { png } : {}) };
    }

    async function request(raw: unknown): Promise<PlaygroundResult> {
      if (!current() || remaining-- <= 0) {
        revoke();
        return unavailable;
      }
      if (interrupt) return unavailable;
      const abort = new Promise<PlaygroundResult>((resolve) => {
        interrupt = () => resolve(unavailable);
      });
      const timeout = setTimeout(revoke, 6000);
      try {
        const result = await Promise.race([execute(raw), abort]);
        return current() ? result : unavailable;
      } catch {
        revoke();
        return unavailable;
      } finally {
        clearTimeout(timeout);
        interrupt = undefined;
      }
    }
    return { request, close, revoke, mcp: playgroundMcp(request, grants) };
  } catch (error) {
    await browser.close();
    throw error;
  }
}
