// The Mobile PWA's screenshots (docs/features/53-mobile-pwa.md): the demo
// hub's workspaces set up from the desktop app (a Claude Code CLI, e2e/fakes/
// claude.ts, and a Kimi chat waiting for a permission, a shell; a second
// workspace with a finished chat), its WSS endpoint with an operator's
// certificate, and the PWA's build in a phone-sized window of the desktop
// app's Electron (phone.ts), paired by a one-time code as a person pairs
// one. Its four images: the agent CLI's preview, the terminal with its keys
// once the agent waits there, the home list, and the chat.

import { expect, type Page } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateSelfSignedCert } from '../../backend/shared/proto/hublink-transports/cert.ts';
import { test } from '../harness/fixtures';
import type { Instance } from '../harness/instance';
import { paths } from '../harness/paths';
import { cdInTerminal, newTerminalTab, terminalOfPane } from '../harness/ui';
import { waitFor } from '../harness/wait';
import { imagePath, wants, type Locale } from './manifest';
import { openPhone, servePwa, type Cert, type Phone } from './phone';
import { newChat, prepare, seedWorkspace, sendChat } from './support';

// A desktop app of its own, on the real clock that stamps the hub's data
// (README.md: Clocks; phone.ts checks the phone's): the phone's window and
// its session are none of the shared app's.
test.use({ instanceOptions: { args: ['--wss-listen', '127.0.0.1:0'] }, appOptions: { isolated: true } });

/** The phone's appearance (mobile/src/app/appearance.ts APPEARANCE_KEY). */
const APPEARANCE_KEY = `${paths.slug}.mobile.appearance`;

/** Renames the selected workspace of the machine labelled machine. */
async function renameWorkspace(app: Page, machine: string, name: string) {
  const selected = app
    .locator('.machine')
    .filter({ has: app.locator('.machine-label', { hasText: machine }) })
    .locator('.ws-item.selected');
  await selected.dblclick();
  await selected.locator('input').fill(name);
  await selected.locator('input').press('Enter');
  await expect(selected).toContainText(name);
}

/** The hub's WSS endpoint with an operator's certificate (a browser
 * cannot pin a self-signed one), which the phone trusts. */
async function publishWss(instance: Instance): Promise<Cert> {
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
    { what: 'the WSS endpoint to serve the operator certificate' },
  );
  return cert;
}

/** Pairs the phone by a one-time code: its pairing text pasted, the claim
 * approved by the hub's administrator. */
async function pair(phone: Phone, instance: Instance) {
  // The hub's name as its administrator gives it: without one the hub names
  // itself after this machine, and the phone shows what the hub says.
  await instance.api('PUT', '/api/settings', { key: 'remote.name', value: 'Lab Hub' });
  const issued = await instance.api<{ code: { id: string }; offer: string }>('POST', '/api/access/pair-codes', { deviceClass: 'mobile' });
  const offer = issued.offer;
  const page = phone.page;
  await page.getByRole('button', { name: 'Pair a Hub' }).first().click();
  await page.locator('#mobile-qr-payload').fill(offer);
  await page.getByRole('button', { name: 'Pair', exact: true }).click();
  await waitFor(
    async () =>
      (await instance.api<{ code: { state: string } }>('GET', `/api/access/pair-codes/${issued.code.id}`)).code.state === 'claimed',
    { what: 'the phone to claim the code', timeout: 30_000 },
  );
  await instance.api('POST', `/api/access/pair-codes/${issued.code.id}/approve`);
  await expect(page.getByText(/^Paired with/)).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Done' }).click();
}

/** Shows the phone's pages in locale (the app's own choice, kept on the phone). */
async function speak(phone: Phone, locale: Locale) {
  await phone.page.evaluate(
    ([key, language]) => localStorage.setItem(key, JSON.stringify({ theme: 'dark', colorTheme: null, language, terminalFont: 'md' })),
    [APPEARANCE_KEY, locale] as const,
  );
  await phone.reload();
  await expect(phone.page.locator('html')).toHaveAttribute('lang', locale);
}

(wants('mobile') ? test : test.skip)('mobile PWA screenshots', async ({ app, instance, remoteClient, term }) => {
  test.setTimeout(300_000);
  await prepare(app, instance);
  await seedWorkspace(instance);

  // The desktop's workspaces, which the phone reads from the machine's layout.
  await renameWorkspace(app, 'workstation', 'nanogpt');
  await newTerminalTab(app);
  const claude = await terminalOfPane(term, 1);
  await cdInTerminal(app, term, claude, instance.work);
  await app.keyboard.type('claude');
  await app.keyboard.press('Enter');
  await waitFor(() => term.agent(claude).agent_status === 'working', { what: 'Claude to work', timeout: 30_000 });
  await waitFor(() => !!term.agent(claude).agent_session, { what: 'the hub to tell Claude’s session', timeout: 30_000 });
  const review = await newChat(app);
  await sendChat(review, 'demo review');
  await expect(review).toContainText('Training review');
  await sendChat(review, 'permission train.py');
  await expect(review.locator('.chat-state')).toHaveText('Waiting for you');
  await newTerminalTab(app);
  const shell = await terminalOfPane(term, 2);
  await cdInTerminal(app, term, shell, instance.work);
  await app.keyboard.type(`printf 'step=390  loss=2.0043  lr=3.0e-4\\n\\033[1;32m✓ smoke test passed\\033[0m  400/400 steps\\n'`);
  await app.keyboard.press('Enter');
  await term.waitScreen(shell, /smoke test passed/);
  const local = app.locator('.machine').filter({ has: app.locator('.machine-label', { hasText: 'workstation' }) });
  // New Workspace from the machine's menu: its dialog, on that machine.
  await local.locator('.machine-label').click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'New Workspace…' }).click();
  const dialog = app.getByRole('dialog', { name: 'New workspace on workstation' });
  await dialog.getByLabel('Name').fill('paper');
  await dialog.getByRole('button', { name: 'Create' }).click();
  await expect(local.locator('.ws-item.selected')).toContainText('paper');
  const notes = await newChat(app);
  await sendChat(notes, 'Summarize the ablation table');
  await expect(notes).toContainText('Echo #1');

  const cert = await publishWss(instance);
  const pwa = await servePwa(cert);
  const phone = await openPhone(remoteClient.desktop, `${pwa.url}/`, cert);
  const page = phone.page;
  const back = () => page.locator('.m-bar [data-back]').first().click();
  const home = () => expect(page.locator(`[data-row="term:local:${claude}"]`)).toBeVisible({ timeout: 30_000 });
  const preview = async () => {
    await expect(page.locator('.tp-curtain[data-curtain-mode="fullscreen"]')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('.tp-curtain .conv-agent strong').first()).toHaveText('stable', { timeout: 30_000 });
    await expect(page.locator('[data-send-bar="true"]')).toBeVisible();
  };
  const waiting = async () => {
    await expect(page.locator('[data-preview-blocked]')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('.m-keybar')).toBeVisible();
    await expect(page.locator('.term-shared-canvas')).toBeAttached();
  };
  // What needs the user: the chat's permission, answered from its row, and Claude.
  const needsYou = async () => {
    await expect(page.locator('[data-row^="attention:"]')).toHaveCount(2, { timeout: 30_000 });
    // Approve and deny on the chat's row, and each row's menu button.
    await expect(page.locator('[data-row^="attention:"] .ui-row-actions button')).toHaveCount(4, { timeout: 30_000 });
  };
  const chat = async () => {
    await expect(page.locator('.chat-page .conv')).toContainText('Training review', { timeout: 30_000 });
    await expect(page.locator('.chat-page .conv-ask .ui-request-buttons').first()).toBeVisible({ timeout: 30_000 });
  };
  try {
    await pair(phone, instance);
    await home();

    // The agent CLI's preview: its transcript and the bar that types into it.
    await phone.load(`${pwa.url}/?hub=${encodeURIComponent(instance.hubId)}&m=local&terminal=${encodeURIComponent(claude)}`);
    // The link opens its page once the hub is connected, and the address
    // drops it at once: a reload before that would show the home list.
    await preview();
    await speak(phone, 'en');
    await preview();
    await phone.capture(imagePath('mobile', 'en', 'preview'));
    await speak(phone, 'zh-CN');
    await preview();
    await phone.capture(imagePath('mobile', 'zh-CN', 'preview'));

    // The agent asks in its terminal: the preview folds onto the terminal and its keys.
    writeFileSync(join(instance.work, 'block'), '');
    await waitFor(() => term.agent(claude).agent_status === 'blocked', { what: 'Claude to wait', timeout: 30_000 });
    await waiting();
    await phone.capture(imagePath('mobile', 'zh-CN', 'terminal'));
    await back();
    await home();
    await needsYou();
    await phone.capture(imagePath('mobile', 'zh-CN', 'home'));
    await page.locator('[data-row^="chat:local:"]', { hasText: 'Review training stability' }).locator('.ui-row-main').click();
    await chat();
    await phone.capture(imagePath('mobile', 'zh-CN', 'chat'));

    await speak(phone, 'en');
    await chat();
    await phone.capture(imagePath('mobile', 'en', 'chat'));
    await back();
    await home();
    await needsYou();
    await phone.capture(imagePath('mobile', 'en', 'home'));
    await page.locator(`[data-row="term:local:${claude}"] .ui-row-main`).click();
    await waiting();
    await phone.capture(imagePath('mobile', 'en', 'terminal'));
  } catch (e) {
    await page.screenshot({ path: test.info().outputPath('phone.png') }).catch(() => {});
    throw e;
  } finally {
    await phone.close().catch(() => {});
    await pwa.close();
  }
});
