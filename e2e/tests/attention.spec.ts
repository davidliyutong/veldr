// @covers-plugin agents chat
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from '../harness/fixtures';
import { AGENT, chatPane, log, newChat, send } from '../harness/chat';
import type { Instance } from '../harness/instance';
import { cdInTerminal, newTerminalTab, terminalOfPane } from '../harness/ui';
import { waitFor } from '../harness/wait';
import { tearOff } from '../harness/documents';

/** A stand-in for Claude Code run in a terminal as ./claude: it writes, as
 * Claude Code does, its record of its process (~/.claude/sessions/<pid>.json)
 * and its session's transcript in its directory's projects directory, then
 * shows its screens: a turn in progress, a permission dialog once the file
 * "block" exists, its prompt once "idle" does. */
const FAKE_CLAUDE = (id: string) => String.raw`#!/bin/sh
dir=$(pwd)
esc=$(printf %s "$dir" | sed 's/[^A-Za-z0-9]/-/g')
mkdir -p "$HOME/.claude/sessions" "$HOME/.claude/projects/$esc"
printf '{"type":"user","message":{"role":"user","content":"hi"},"cwd":"%s","sessionId":"%s","timestamp":"2026-11-25T00:00:00.000Z"}\n' "$dir" "${id}" >"$HOME/.claude/projects/$esc/${id}.jsonl"
printf '{"pid":%s,"sessionId":"%s","cwd":"%s","startedAt":%s000}\n' $$ "${id}" "$dir" "$(date +%s)" >"$HOME/.claude/sessions/$$.json"
printf '\033[2J\033[H\342\234\273 Thinking\342\200\246 (3s \302\267 esc to interrupt)\n'
while [ ! -e block ]; do sleep 0.1; done
printf '\033[2J\033[H Do you want to proceed?\n \342\235\257 1. Yes\n   2. No\n'
while [ ! -e idle ]; do sleep 0.1; done
printf '\033[2J\033[H\342\217\272 Done.\n\342\224\200\342\224\200\342\224\200\n\342\235\257 \n\342\224\200\342\224\200\342\224\200\n'
while :; do sleep 1; done
`;

// A coding agent in a terminal, detected on its machine (op detect): its
// status from its screen, its session from its record, which the machine
// confirms for a resume in its directory.
test('a coding agent in a terminal that waits for an answer draws attention, and its session is found', async ({ app, instance, term }) => {
  const id = randomUUID();
  const script = join(instance.work, 'claude');
  writeFileSync(script, FAKE_CLAUDE(id));
  chmodSync(script, 0o755);
  await newTerminalTab(app);
  const addr = await terminalOfPane(term, 1);
  await cdInTerminal(app, term, addr, instance.work);
  await app.keyboard.type('./claude');
  await app.keyboard.press('Enter');
  await waitFor(
    () => {
      const a = term.agent(addr);
      return a.agent === 'claude' && a.agent_status === 'working' && a.agent_session === id && a.agent_session_source === 'pid';
    },
    { what: 'the agent working, its session found', timeout: 30_000 },
  );
  // The machine has the session's transcript, of this directory.
  const resolve = (cwd: string) =>
    instance.api('GET', `/api/m/local/p/agents/resolve?kind=claude&session=${id}&cwd=${encodeURIComponent(cwd)}`);
  expect(await resolve(instance.work)).toEqual({ ok: true });
  expect(await resolve('/elsewhere')).toEqual({ ok: false, code: 'other_cwd' });

  // While another tab is shown, the agent asks for an answer.
  const { name } = await instance.api<{ name: string }>('GET', '/api/config');
  await newTerminalTab(app);
  writeFileSync(join(instance.work, 'block'), '');
  const inbox = app.getByRole('group', { name: 'Agents' });
  await expect(inbox).toContainText('1 need you');
  const item = inbox.getByRole('row').filter({ hasText: 'Needs input' });
  await expect(item).toBeVisible();
  await expect(app.getByRole('tab', { name: /^Tab 1/ }).locator('.dot-blocked')).toBeVisible();
  await expect(app).toHaveTitle(`(1) ${name}`);

  // Shown and answered: its turn ends while the user looks at it.
  await item.click();
  await expect(app.getByRole('tab', { name: /^Tab 1/ })).toHaveAttribute('aria-selected', 'true');
  writeFileSync(join(instance.work, 'idle'), '');
  // Nothing waits: the section is its title alone.
  await expect(inbox).toHaveAttribute('data-idle', 'true');
  await expect(app).toHaveTitle(name);
  expect(term.agent(addr).agent_session).toBe(id);
  // The page remembers the session in the terminal's leaf, for a resume
  // after the terminal core restarts.
  await waitFor(async () => JSON.stringify(await term.layout()).includes(`"session":"${id}"`), { what: 'the session in the layout' });
});

test('a replacement shell waits for an explicit choice and resumes the last confirmed ID', async ({ app, instance, term }) => {
  const id = randomUUID();
  const script = join(instance.work, 'claude');
  writeFileSync(script, FAKE_CLAUDE(id), { mode: 0o755 });
  await newTerminalTab(app);
  const addr = await terminalOfPane(term, 1);
  await cdInTerminal(app, term, addr, instance.work);
  await app.keyboard.type('./claude');
  await app.keyboard.press('Enter');
  await waitFor(async () => JSON.stringify(await term.layout()).includes(`"session":"${id}"`), {
    what: 'the confirmed session',
    timeout: 30000,
  });
  await instance.api('POST', '/api/m/local/hc/stop');
  await waitFor(async () => !(await instance.api<{ running: boolean }>('GET', '/api/m/local/hc')).running, { what: 'the stopped core' });
  for (const rc of ['.bashrc', '.bash_profile']) appendFileSync(join(instance.home, rc), '\nclaude() { echo "chosen $*"; }\n');
  await instance.api('POST', '/api/m/local/hc/start');
  const resume = app.locator('[data-action="resume-last"]');
  await expect(resume).toBeVisible({ timeout: 20000 });
  expect(await term.waitScreen(addr, /^\$ ?$/m)).not.toContain('chosen ');
  await resume.click();
  await term.waitScreen(addr, new RegExp('^chosen --resume ' + id + '$', 'm'));
  await expect(resume).toHaveCount(0);
});

// With the key held, a swipe up over the sidebar goes from the workspace
// shown on into the Agents section (renderer/src/swipe.ts): the agent picked is
// only marked, through a pause too, until the key is released; then its
// pane is shown, which marks its finished turn read.
test('a swipe up over the sidebar previews an agent that finished, and the release shows it and marks it read', async ({
  app,
  instance,
  term,
}) => {
  const script = join(instance.work, 'claude');
  writeFileSync(script, FAKE_CLAUDE(randomUUID()));
  chmodSync(script, 0o755);
  await newTerminalTab(app);
  const addr = await terminalOfPane(term, 1);
  await cdInTerminal(app, term, addr, instance.work);
  await app.keyboard.type('./claude');
  await app.keyboard.press('Enter');
  await waitFor(() => term.agent(addr).agent_status === 'working', { what: 'the agent working', timeout: 30_000 });

  // Its turn ends while another tab is shown.
  await newTerminalTab(app);
  writeFileSync(join(instance.work, 'block'), '');
  writeFileSync(join(instance.work, 'idle'), '');
  const inbox = app.getByRole('group', { name: 'Agents' });
  // The agent's row content (the kit's List draws the row), which the swipe marks.
  const item = inbox.locator('.inbox-item').filter({ hasText: 'Done' });
  await expect(item).toBeVisible({ timeout: 30_000 });
  const tab1 = app.getByRole('tab', { name: /^Tab 1/ });
  await expect(tab1).toHaveAttribute('aria-selected', 'false');

  // Up, from the workspace shown: the wheel's delta up is negative where
  // the swipe's direction is standard (automatic: on macOS only).
  const key = process.platform === 'darwin' ? 'Meta' : 'Alt';
  const up = process.platform === 'darwin' ? -30 : 30;
  const row = (await app.locator('.sidebar .ws-item.selected').boundingBox())!;
  await app.mouse.move(row.x + row.width / 2, row.y + row.height / 2);
  await app.keyboard.down(key);
  await app.mouse.wheel(0, up);
  await expect(item).toHaveClass(/swipe-pick/);
  await expect(app.locator('.sidebar-switcher')).toContainText('Agent 1 of 1');
  await expect(app.locator('.sidebar-switcher')).toContainText('mark it read');
  // A pause longer than the swipe's idle time, the key held: still a preview.
  await app.waitForTimeout(2_000);
  await expect(tab1).toHaveAttribute('aria-selected', 'false');
  await expect(item).toBeVisible();

  await app.keyboard.up(key);
  await expect(tab1).toHaveAttribute('aria-selected', 'true');
  await expect(app.locator('.sidebar-switcher')).toHaveCount(0);
  // Nothing waits: the section is its title alone.
  await expect(inbox).toHaveAttribute('data-idle', 'true');
  await waitFor(() => term.agent(addr).agent_status !== 'done', { what: 'the turn marked read' });
});

/** A chat in tab 1 whose agent asks for a permission once tab 2, a
 * terminal, is shown: the chat waits while nobody looks at it. */
async function chatWaitingInBackground(app: Page, instance: Instance) {
  const pane = await newChat(app);
  await send(pane, 'permission later.txt when go');
  await expect(pane.locator('.chat-state')).toHaveText('Working');
  await newTerminalTab(app);
  writeFileSync(join(instance.home, 'go'), '');
}

test.describe('with terminal agent detection disabled', () => {
  test.use({ instanceOptions: { settings: { 'plugins.agents.enabled': false } } });
  test('a chat that waits for an answer draws attention while it is not shown', async ({ app, instance }) => {
    const { name } = await instance.api<{ name: string }>('GET', '/api/config');
    await chatWaitingInBackground(app, instance);

    // The sidebar's agents, the tab's and the workspace's dots, the title's
    // count and a toast.
    const inbox = app.getByRole('group', { name: 'Agents' });
    await expect(inbox).toContainText('1 need you');
    const item = inbox.getByRole('row').filter({ hasText: 'permission later.txt when go' });
    await expect(item).toContainText('Needs input');
    await expect(app.getByRole('tab', { name: /^Tab 1/ }).locator('.dot-blocked')).toBeVisible();
    await expect(app.getByRole('treeitem', { selected: true }).locator('.dot-blocked')).toBeVisible();
    await expect(app).toHaveTitle(`(1) ${name}`);
    await expect(app.locator('[data-toasts]')).toContainText(`${AGENT} needs your input`);

    // The inbox shows the chat, where the answer goes.
    await item.click();
    await expect(app.getByRole('tab', { name: /^Tab 1/ })).toHaveAttribute('aria-selected', 'true');
    const pane = chatPane(app);
    await log(pane).getByRole('button', { name: 'Approve once' }).click();
    await expect(log(pane)).toContainText('Permission granted, wrote later.txt.');
    // Nothing waits: the section is its title alone.
    await expect(inbox).toHaveAttribute('data-idle', 'true');
    await expect(app).toHaveTitle(name);
  });
});

test('a window in the background gets a desktop notification whose click shows the chat', async ({ app, instance, remoteClient }) => {
  // Stub Electron's native Notification.isSupported/show in the main process so
  // the test exercises the real desktop notification IPC + click-routing path
  // deterministically on both macOS and headless Linux without popping OS banners.
  await remoteClient.desktop.app.evaluate(({ Notification }) => {
    type NotificationLike = { title: string; body: string; emit(event: string): boolean };
    const g = globalThis as unknown as {
      __e2eNotes?: Array<{ title: string; body: string; instance: NotificationLike }>;
      __e2eOrigNotify?: { isSupported: typeof Notification.isSupported; show: typeof Notification.prototype.show };
    };
    g.__e2eNotes = [];
    g.__e2eOrigNotify = { isSupported: Notification.isSupported, show: Notification.prototype.show };
    Notification.isSupported = () => true;
    Notification.prototype.show = function (this: NotificationLike) {
      g.__e2eNotes!.push({ title: this.title, body: this.body, instance: this });
    };
  });
  await app.evaluate(() => {
    document.hasFocus = () => false;
  });
  try {
    await chatWaitingInBackground(app, instance);

    const titles = () =>
      remoteClient.desktop.app.evaluate(() =>
        ((globalThis as unknown as { __e2eNotes?: Array<{ title: string }> }).__e2eNotes ?? []).map((n) => n.title),
      );
    await expect.poll(titles).toEqual([`${AGENT} needs your input`]);

    await remoteClient.desktop.app.evaluate(() => {
      const notes = (globalThis as unknown as { __e2eNotes?: Array<{ instance: { emit(event: string): boolean } }> }).__e2eNotes ?? [];
      notes[0]?.instance.emit('click');
    });
    await expect(app.getByRole('tab', { name: /^Tab 1/ })).toHaveAttribute('aria-selected', 'true');
    await expect(log(chatPane(app)).getByRole('button', { name: 'Approve once' })).toBeVisible();
  } finally {
    await remoteClient.desktop.app
      .evaluate(({ Notification }) => {
        const g = globalThis as unknown as {
          __e2eNotes?: unknown;
          __e2eOrigNotify?: { isSupported: typeof Notification.isSupported; show: typeof Notification.prototype.show };
        };
        if (g.__e2eOrigNotify) {
          Notification.isSupported = g.__e2eOrigNotify.isSupported;
          Notification.prototype.show = g.__e2eOrigNotify.show;
        }
        delete g.__e2eNotes;
        delete g.__e2eOrigNotify;
      })
      .catch(() => {});
  }
});

test('closing an auxiliary window returns the whole split with a working or waiting agent', async ({
  app,
  instance,
  term,
  remoteClient,
}) => {
  const { desktop } = remoteClient;
  const script = join(instance.work, 'claude');
  writeFileSync(script, FAKE_CLAUDE(randomUUID()), { mode: 0o755 });
  await newTerminalTab(app);
  const addr = await terminalOfPane(term, 1);
  await cdInTerminal(app, term, addr, instance.work);
  await app.keyboard.type('./claude');
  await app.keyboard.press('Enter');
  await waitFor(() => term.agent(addr).agent_status === 'working', { what: 'the agent working', timeout: 30_000 });
  await app.getByRole('button', { name: 'Split Right' }).first().click();
  await expect(app.locator('.pane:not(.kept) .term-input')).toHaveCount(2);
  const idle = await terminalOfPane(term, 2);
  const closeSplit = async () => {
    const child = await tearOff(desktop, app);
    await expect(child.locator('.term-input')).toHaveCount(2);
    const native = await desktop.app.browserWindow(child);
    try {
      await native.evaluate((w) => w.close());
    } finally {
      await native.dispose();
    }
    await expect.poll(() => child.isClosed()).toBe(true);
    await expect(app.getByRole('dialog')).toHaveCount(0);
    await expect(app.locator('.pane:not(.kept) .term-input')).toHaveCount(2);
    for (const pane of [addr, idle]) await expect(app.locator(`.pane[data-pane="${pane}"] .term-input`)).toBeVisible();
  };
  await closeSplit();
  expect(term.agent(addr).agent_status).toBe('working');
  writeFileSync(join(instance.work, 'block'), '');
  await waitFor(() => term.agent(addr).agent_status === 'blocked', { what: 'the agent waiting', timeout: 30_000 });
  await closeSplit();
  expect(term.agent(addr).agent_status).toBe('blocked');
});

test('Codex reports work in a hidden terminal without refocusing it', async ({ app, instance, term }) => {
  writeFileSync(
    join(instance.work, 'codex'),
    String.raw`#!/bin/sh
printf '\033]7501;state=idle:app=codex\007'
while [ ! -e start ]; do sleep 0.1; done
printf '\033]7501;state=working:app=codex\007'
while [ ! -e finish ]; do sleep 0.1; done
printf '\033]7501;state=done:app=codex\007'
read -r line
`,
    { mode: 0o755 },
  );
  await newTerminalTab(app);
  const addr = await terminalOfPane(term, 1);
  await cdInTerminal(app, term, addr, instance.work);
  await app.keyboard.type('./codex');
  await app.keyboard.press('Enter');
  await waitFor(() => term.agent(addr).agent === 'codex' && term.agent(addr).agent_status === 'idle', { what: 'Codex ready' });
  await newTerminalTab(app);
  const tab = app.getByRole('tab', { name: /^Tab 1/ });
  const inbox = app.getByRole('group', { name: 'Agents' });
  await expect(tab).toHaveAttribute('aria-selected', 'false');
  writeFileSync(join(instance.work, 'start'), '');
  await waitFor(() => term.agent(addr).agent_status === 'working', { what: 'Codex working in the background' });
  await expect(inbox).toContainText('1 working');
  writeFileSync(join(instance.work, 'finish'), '');
  await expect(inbox).toContainText('Done');
  await expect(tab).toHaveAttribute('aria-selected', 'false');
});
