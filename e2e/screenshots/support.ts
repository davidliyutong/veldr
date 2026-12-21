import { expect, type Locator, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CapturedChildView, Desktop } from '../harness/desktop';
import type { Instance } from '../harness/instance';
import { ALIAS } from '../harness/sshd';
import type { TermClient } from '../harness/term';
import { renameLocalMachine, terminalOfPane } from '../harness/ui';
import { waitFor } from '../harness/wait';
import { costReport, metrics, processes, sourceFiles, usageSnapshot } from './demo';
import { HEIGHT, imagePath, type Locale, type SceneName, WIDTH } from './manifest';

export async function seedWorkspace(home: { work: string }) {
  for (const [name, text] of Object.entries(sourceFiles)) {
    const path = join(home.work, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
}

/** Prepares the demo Hub machine label and dark/opaque English UI settings on
 * the Electron desktop's local built-in Hub, verifying exact 2000×1141 @1x. */
export async function prepare(page: Page, instance: Instance) {
  await renameLocalMachine(instance, 'workstation');
  await page.evaluate(async () => {
    const setUi = async (key: string, value: unknown) => {
      const r = await fetch('/api/ui/settings', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'X-Settings-Defs-Rev': String((await (await fetch('/api/ui/settings')).json()).defsRev),
        },
        body: JSON.stringify({ key, value, machine: '' }),
      });
      if (!r.ok) throw new Error(`PUT /api/ui/settings ${key}: ${r.status} ${await r.text()}`);
    };
    await setUi('appearance.theme', 'dark');
    await setUi('appearance.language', 'en');
    await setUi('window.material', 'opaque');
  });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  // The status bar's CPU and memory are demo.ts's in every scene, not the
  // host's: from the first poll on, which the page makes as it loads.
  await installMonitorData(page);
  await page.reload();
  await expect(page.locator('.statusbar')).toBeVisible();
  const dims = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
    dpr: window.devicePixelRatio,
  }));
  expect(dims).toEqual({ width: WIDTH, height: HEIGHT, dpr: 1 });
}

export async function showPanel(page: Page, id: string): Promise<Locator> {
  const button = page.locator(`.panel-rail button[data-panel="${id}"]`);
  if ((await button.getAttribute('aria-pressed')) !== 'true') await button.click();
  const panel = page.locator(`aside.panel[data-panel="${id}"]`);
  await expect(panel).toBeVisible();
  return panel;
}

export async function restoreEditor(page: Page, fileName: string) {
  await page.getByRole('tab').first().click();
  await showPanel(page, 'files');
  await page.getByRole('tab', { name: new RegExp(fileName) }).click();
}

export async function newTerminal(page: Page) {
  await page.locator('[data-new-tab]').first().click();
  await expect(page.locator('.pane:has(> .pane-header.focused) textarea.term-input')).toBeFocused();
}

export async function terminal(page: Page, term: TermClient, count = 1): Promise<string> {
  await newTerminal(page);
  return terminalOfPane(term, count);
}

export async function newChat(page: Page): Promise<Locator> {
  await page.locator('[data-new-tab-kinds]').first().click();
  await page.getByRole('menuitem', { name: /Kimi Code (?:Chat|对话)/ }).click();
  const pane = page.locator('.pane:has(> .pane-header.focused):has(.chat-pane)');
  await expect(pane.locator('.chat-state')).toHaveText(/^(?:Ready|就绪)$/);
  return pane;
}

export async function sendChat(pane: Locator, text: string) {
  const box = pane.locator('textarea').last();
  await box.fill(text);
  await box.press('Enter');
  await expect(box).toHaveValue('');
}

export async function addRemote(page: Page, instance: Instance): Promise<string> {
  await instance.api('POST', '/api/machines', { target: ALIAS, label: 'gpu-server' });
  const id = await waitFor(
    async () => {
      const machine = (await instance.machines()).find((m) => m.id !== 'local');
      return machine?.status === 'ready' ? machine.id : null;
    },
    { what: 'gpu-server to connect', timeout: 60_000 },
  );
  await expect(page.locator('.machine-label', { hasText: 'gpu-server' })).toBeVisible();
  return id;
}

export async function showMachine(page: Page, label: string) {
  const machine = page.locator('.machine').filter({ has: page.locator('.machine-label', { hasText: label }) });
  await machine.getByRole('treeitem', { name: /^(?:Show its terminals|显示终端)$/ }).click();
  await expect(machine.locator('.ws-item.selected')).toBeVisible({ timeout: 30_000 });
}

/** Intercepts same-origin `fetch()` calls matching `pattern` in the renderer.
 * Electron's custom `session.protocol.handle('https', ...)` bypasses CDP
 * `page.route()`, so wrapping `window.fetch` (both immediately and via
 * `addInitScript` across `page.reload()`) keeps mock data deterministic across
 * both English and Chinese captures. */
async function installJsonFetchMock(page: Page, routes: Array<{ pattern: string; body: unknown }>) {
  const apply = (entries: Array<{ pattern: string; body: string }>) => {
    const g = window as unknown as {
      __e2eOrigFetch?: typeof window.fetch;
      __e2eFetchMocks?: Array<{ re: RegExp; body: string }>;
    };
    g.__e2eFetchMocks ??= [];
    for (const { pattern, body } of entries) {
      g.__e2eFetchMocks.push({ re: new RegExp(pattern), body });
    }
    if (!g.__e2eOrigFetch) {
      const orig = window.fetch.bind(window);
      g.__e2eOrigFetch = orig;
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        let pathname = '';
        try {
          pathname = new URL(raw, window.location.href).pathname;
        } catch {
          pathname = raw;
        }
        for (const mock of g.__e2eFetchMocks ?? []) {
          if (mock.re.test(pathname)) {
            return new Response(mock.body, { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
        }
        return orig(input, init);
      };
    }
  };
  const serialized = routes.map(({ pattern, body }) => ({ pattern, body: JSON.stringify(body) }));
  await page.addInitScript(apply, serialized);
  await page.evaluate(apply, serialized);
}

export async function installMonitorData(page: Page) {
  await installJsonFetchMock(page, [
    { pattern: '/api/m/[^/]+/p/monitor/metrics$', body: metrics },
    { pattern: '/api/m/[^/]+/p/monitor/processes$', body: processes },
  ]);
}

/** The usage panel's data, dated around demo.ts's day: for an app on the
 * demo clock (appOptions.fixedTime). */
export async function installUsageData(page: Page, instance: Instance) {
  await instance.api('PUT', '/api/backend/settings', { key: 'usage.refresh', value: 'manual' });
  await installJsonFetchMock(page, [
    { pattern: '^/api/p/usage$', body: usageSnapshot },
    { pattern: '^/api/p/usage/cost$', body: costReport },
  ]);
}

async function settle(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(250);
}

/** Captures an English & Simplified Chinese 2000×1141 PNG pair from the
 * Electron window in screenshot mode. Optional `again` prepares/restores scene
 * state per locale and may return extra captured native `WebContentsView`s
 * (for scenes where a `data-float` popover hides the native view). With
 * `subject`, the elements that make the scene (a selector, every match of
 * it) must be visible right before each image is taken: a scene whose state
 * went away meanwhile fails rather than publishing an image without it. */
export async function capture(
  page: Page,
  desktop: Desktop,
  name: SceneName,
  again?: (locale: Locale) => Promise<CapturedChildView[] | void>,
  parkMouse = true,
  subject?: string,
) {
  const shown = async () => {
    if (!subject) return;
    const all = page.locator(subject);
    await expect(all.first()).toBeVisible();
    for (const el of await all.all()) await expect(el).toBeVisible({ timeout: 1 });
  };
  const enViews = (await again?.('en')) ?? [];
  if (parkMouse) await page.mouse.move(1, 1);
  await settle(page);
  await shown();
  await desktop.captureScreenshot(imagePath(name, 'en'), { animations: 'disabled', caret: 'hide', extraViews: enViews });

  await desktop.setUiSetting('appearance.language', 'zh-CN');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  await expect(page.locator('.statusbar')).toBeVisible();
  const zhViews = (await again?.('zh-CN')) ?? [];
  if (parkMouse) await page.mouse.move(1, 1);
  await settle(page);
  await shown();
  await desktop.captureScreenshot(imagePath(name, 'zh-CN'), { animations: 'disabled', caret: 'hide', extraViews: zhViews });
}
