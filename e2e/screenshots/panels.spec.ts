import { expect, type Page } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from '../harness/fixtures';
import { terminalOfPane } from '../harness/ui';
import { DEMO_NOW } from './demo';
import { capture, installMonitorData, installUsageData, newTerminal, prepare, showPanel } from './support';
import { wants } from './manifest';

const PASSPHRASE = 'documentation-only-passphrase';

test.beforeEach(async ({ app, instance }) => {
  await prepare(app, instance);
});

async function openInPane(page: Page, id: string) {
  const panel = await showPanel(page, id);
  await panel.locator('.panel-head').getByRole('button', { name: 'Open in Pane' }).click();
  await expect(page.locator(`.pane .${id === 'usage' ? 'usage-panel' : id === 'monitor' ? 'monitor-tm' : 'missing'}`)).toBeVisible();
}

async function openSettings(page: Page) {
  const dialog = page.locator('[role=tabpanel] .settings-page');
  if (await dialog.isVisible()) return dialog;
  await page.locator('.sidebar-head button').last().click();
  await expect(dialog).toBeVisible();
  return dialog;
}

// Its subscription windows and spend are dated around demo.ts's day, which
// its windows' clock tells from the start (e2e/screenshots/README.md: Clocks).
test.describe('on the demo clock', () => {
  test.use({ appOptions: { fixedTime: DEMO_NOW } });

  (wants('usage') ? test : test.skip)('AI usage screenshot', async ({ app, instance, remoteClient }) => {
    await installUsageData(app, instance);
    await openInPane(app, 'usage');
    await expect(app.locator('.usage-panel')).toContainText('Claude');
    await expect(app.locator('.usage-panel')).toContainText('$');
    await capture(app, remoteClient.desktop, 'usage', async () => {
      await expect(app.locator('.usage-panel')).toBeVisible();
      await expect(app.locator('.usage-panel')).toContainText('Claude Max');
    });
  });
});

(wants('vault') ? test : test.skip)('variable vault screenshot', async ({ app, remoteClient }) => {
  const panel = await showPanel(app, 'vault');
  await panel.locator('input[type=password]').nth(0).fill(PASSPHRASE);
  await panel.locator('input[type=password]').nth(1).fill(PASSPHRASE);
  await panel.locator('.vault-gate button.primary').click();
  await expect(panel.locator('[data-vault-gate="session"]')).toBeVisible();
  for (const [name, value, description] of [
    ['HF_TOKEN', 'demo-only-not-a-token', 'Model registry on gpu-server'],
    ['DATABASE_URL', 'postgres://demo.invalid/nanogpt', 'Training metrics database'],
    ['API_BASE_URL', 'https://api.example.com', 'Shared evaluation endpoint'],
  ]) {
    await panel.getByRole('button', { name: 'Add Variable' }).click();
    const dialog = app.getByRole('dialog', { name: 'New Variable' });
    await dialog.getByLabel('Name').fill(name);
    await dialog.getByLabel('Value', { exact: true }).fill(value);
    await dialog.getByLabel('Description').fill(description);
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toHaveCount(0);
  }
  await expect(panel.locator('.vault-list')).toContainText('HF_TOKEN');
  await panel.locator('.panel-head').getByRole('button', { name: 'Open in Pane' }).click();
  await expect(app.locator('.pane .vault')).toBeVisible();
  await capture(
    app,
    remoteClient.desktop,
    'vault',
    async () => {
      const shown = app.locator('.pane .vault');
      const gate = shown.locator('[data-vault-gate="locked"]');
      const session = shown.locator('[data-vault-gate="session"]');
      // After the language's reload the pane draws its vault's state some
      // moments later: locked (the gate's bar) or unlocked, never neither.
      await expect(gate.or(session).first()).toBeVisible();
      if (await gate.isVisible()) {
        await gate.locator('input[type=password]').fill(PASSPHRASE);
        await gate.locator('button.primary').click();
      }
      await expect(session).toBeVisible();
      await expect(gate).toHaveCount(0);
      await expect(shown.locator('.vault-list')).toContainText('DATABASE_URL');
      await expect(shown.locator('.vault-list')).not.toContainText('demo-only-not-a-token');
    },
    true,
    '.pane .vault [data-vault-gate="session"]',
  );
});

(wants('monitor') ? test : test.skip)('system monitor screenshot', async ({ app, instance, remoteClient }) => {
  await instance.api('PUT', '/api/m/local/label', { label: 'gpu-server' });
  await installMonitorData(app);
  await openInPane(app, 'monitor');
  await expect(app.locator('.monitor-tm')).toContainText('python');
  await capture(app, remoteClient.desktop, 'monitor', async () => {
    await app.locator('.monitor-tm [role="row"][data-sel-id="2400"]').click();
    await expect(app.locator('.monitor-tm-detail')).toContainText('train.py');
    const status = app.locator('.monitor-status-item');
    if ((await status.getAttribute('aria-expanded')) !== 'true') await status.click();
    await expect(app.locator('.monitor-popover')).toContainText('NVIDIA RTX 6000');
    await expect(app.locator('.monitor-popover')).toContainText('/datasets');
  });
});

(wants('settings') ? test : test.skip)('settings screenshot', async ({ app, remoteClient }) => {
  await openSettings(app);
  await expect(app.locator('.theme-picker')).toBeVisible();
  await capture(app, remoteClient.desktop, 'settings', async () => {
    await openSettings(app);
    await expect(app.locator('.theme-picker')).toBeVisible();
    await expect(app.locator('.settings-nav')).toContainText(/Keyboard Shortcuts|键盘快捷键/);
  });
});

(wants('security') ? test : test.skip)('access control security screenshot', async ({ app, instance, remoteClient }) => {
  // Populate fixed demo users, resource tags, and tag-based grants for Feature 08.
  await instance.api('POST', '/api/access/users', { id: 'ada', name: 'Ada Research', defaultLevel: 'operate' });
  await instance.api('POST', '/api/access/users', { id: 'observer', name: 'Read-only Observer', defaultLevel: 'view' });
  await instance.api('PUT', '/api/access/tags', { kind: 'machine', resourceId: 'local', tags: ['gpu', 'training'] });
  await instance.api('PUT', '/api/access/grants', { subject: 'ada', tag: 'machine:gpu', level: 'operate' });
  await instance.api('PUT', '/api/access/grants', { subject: 'observer', tag: '*', level: 'view' });

  const openAccess = async () => {
    const dialog = await openSettings(app);
    await dialog
      .locator('.settings-nav button')
      .filter({ hasText: /^(?:Remote Access|远程访问)$/ })
      .click();
    await dialog.locator('[role="tab"][data-value="access"]').click();
    await expect(dialog).toContainText('Ada Research');
    await expect(dialog).toContainText('Read-only Observer');
  };
  await openAccess();
  await capture(app, remoteClient.desktop, 'security', openAccess);
});

(wants('formula') ? test : test.skip)('terminal formula screenshot', async ({ app, instance, remoteClient, term }) => {
  const file = join(instance.work, 'formula.txt');
  writeFileSync(file, 'Learning rate schedule: $\\eta_t = \\frac{\\eta_0}{1 + \\gamma t}$\n');
  await newTerminal(app);
  const addr = await terminalOfPane(term, 1);
  // From its folder, the screen cleared: the instance's random path is not in the image.
  await app.keyboard.type(`cd '${instance.work}' && clear`);
  await app.keyboard.press('Enter');
  await app.keyboard.type('cat formula.txt');
  await app.keyboard.press('Enter');
  await term.waitScreen(addr, /Learning rate schedule/);
  // The formula's popover, shown and rendered by KaTeX (its markup in place,
  // laid out where it belongs), and still so a moment later: the pointer
  // rests on the formula from then on.
  const popover = app.locator('.math-popover');
  const rendered = async () => {
    await expect(popover).toBeVisible();
    await expect(popover.locator('.math-render .katex').first()).toBeVisible();
    const box = await popover.boundingBox();
    expect(box && box.width > 20 && box.height > 10).toBe(true);
  };
  const hover = async () => {
    await term.waitScreen(addr, /Learning rate schedule/);
    const host = app.locator('.pane:has(> .pane-header.focused) .term-host');
    const box = await host.boundingBox();
    if (!box) throw new Error('terminal has no bounds');
    await expect(host).toHaveAttribute('data-renderer', /./);
    for (let i = 0; i < 12 && !(await popover.isVisible()); i++) {
      await app.mouse.move(box.x + 300 + (i % 2), box.y + 26);
      await app.waitForTimeout(500);
    }
    await rendered();
    await app.waitForTimeout(500);
    await rendered();
  };
  await hover();
  await capture(app, remoteClient.desktop, 'formula', hover, false, '.math-popover .math-render .katex');
});
