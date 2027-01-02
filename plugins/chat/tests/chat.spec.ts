import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '../../../e2e/harness/fixtures';
import { AGENT, chatPane, chats, log, newChat, onlyChat, send } from '../../../e2e/harness/chat';
import { showPanel } from '../../../e2e/harness/ui';
import { waitFor } from '../../../e2e/harness/wait';
import { geometry, sampleCommand, scrollCommand, stableLayout } from '../../../scripts/lib/playgroundSample.mjs';

test.describe(() => {
  test.use({ appOptions: { desktopSettings: { 'appearance.motion': 'reduced' } } });

  test('the Playground command stays reachable in a real chat across window zoom changes', async ({ app, remoteClient }) => {
    const pane = await newChat(app);
    const scale = await app.evaluate(() => devicePixelRatio);
    await send(pane, 'demo command');
    const row = log(pane).locator('.conv-tool[data-kind="execute"] > .conv-row');
    const toggle = row.locator('.conv-toggle');
    const body = log(pane).locator('.conv-command');
    await expect(toggle).toBeVisible();
    await expect(pane.locator('.chat-state')).toHaveText('Ready');
    for (const zoom of [125, 150, 100]) {
      await remoteClient.setUiSetting('window.zoom', zoom);
      await expect.poll(() => app.evaluate(() => devicePixelRatio)).toBeCloseTo((scale * zoom) / 100, 2);
      await toggle.scrollIntoViewIfNeeded();
      await toggle.focus();
      await expect(toggle).toBeFocused();
      await expect(toggle).toHaveAttribute('aria-describedby', /.+/);
      await app.evaluate(stableLayout);
      await expect.poll(() => row.evaluate(geometry, 'tool-row')).toMatchObject({ failures: [] });
      await expect.poll(() => toggle.evaluate(geometry, 'action')).toMatchObject({ failures: [] });
      await expect.poll(() => app.locator('.ui-tooltip').evaluate(geometry, 'hint')).toMatchObject({ failures: [] });
      await toggle.press('Enter');
      await expect(body).toBeVisible();
      expect(await body.textContent()).toBe(sampleCommand());
      const scroll = await body.evaluate(scrollCommand);
      expect(scroll.end).toBeGreaterThan(0);
      expect(Math.abs(scroll.actual - scroll.end)).toBeLessThanOrEqual(1);
      expect(['auto', 'scroll']).toContain(scroll.overflow);
      await toggle.press('Enter');
      await expect(body).toBeHidden();
      await toggle.blur();
    }
  });
});

test('a chat streams answers and asks before it writes', async ({ app, instance }) => {
  const pane = await newChat(app);
  await send(pane, 'hello there');
  await expect(log(pane)).toContainText('Echo #1: hello there');
  await expect(pane.locator('[data-chat-title]')).toHaveText('hello there');

  // Allowed once: the agent writes the file.
  await send(pane, 'permission allowed.txt');
  const ask = log(pane)
    .getByRole('group')
    .filter({ hasText: `${AGENT} wants to change files` });
  await expect(ask).toBeVisible();
  await expect(pane.locator('.chat-state')).toHaveText('Waiting for you');
  const refused = await instance.fetch('POST', '/api/m/local/p/chat/host/restart');
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ error: 'busy' });
  await ask.getByRole('button', { name: 'Approve once' }).click();
  await expect(log(pane)).toContainText('Permission granted, wrote allowed.txt.');
  expect(readFileSync(join(instance.home, 'allowed.txt'), 'utf8')).toBe('written by the fake agent\n');

  // Rejected: nothing is written.
  await send(pane, 'permission rejected.txt');
  const second = log(pane)
    .getByRole('group')
    .filter({ hasText: `${AGENT} wants to change files` })
    .last();
  await second.getByRole('button', { name: 'Reject' }).click();
  await expect(log(pane)).toContainText('Permission rejected.');
  expect(existsSync(join(instance.home, 'rejected.txt'))).toBe(false);
  await expect(pane.locator('.chat-state')).toHaveText('Ready');

  const chat = await onlyChat(instance);
  expect(chat.title).toBe('hello there');
  expect(await chats(instance)).toHaveLength(1);
});

test('undo in the composer takes back typing and the edits the page makes, and redo brings them back', async ({ app }) => {
  const pane = await newChat(app);
  await send(pane, 'earlier prompt');
  await expect(log(pane)).toContainText('Echo #1: earlier prompt');
  const box = pane.getByRole('textbox', { name: `Message to ${AGENT}` });
  await expect(box).toHaveValue('');
  await box.click();
  await app.keyboard.type('- item');

  // A list continued, bold on and off, then an earlier prompt recalled from
  // the start.
  await app.keyboard.press('Shift+Enter');
  await expect(box).toHaveValue('- item\n- ');
  await app.keyboard.press('ControlOrMeta+b');
  await expect(box).toHaveValue('- item\n- ****');
  await app.keyboard.press('ControlOrMeta+b');
  await expect(box).toHaveValue('- item\n- ');
  await box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(0, 0));
  await app.keyboard.press('ArrowUp');
  await expect(box).toHaveValue('earlier prompt');

  for (const before of ['- item\n- ', '- item\n- ****', '- item\n- ', '- item']) {
    await app.keyboard.press('ControlOrMeta+z');
    await expect(box).toHaveValue(before);
  }
  // How much typing one Undo takes back is the browser's.
  await app.keyboard.press('ControlOrMeta+z');
  await expect(box).not.toHaveValue('- item');
  await app.keyboard.press('ControlOrMeta+Shift+z');
  await expect(box).toHaveValue('- item');
  await app.keyboard.press('ControlOrMeta+Shift+z');
  await expect(box).toHaveValue('- item\n- ');
});

test('undo in the composer keeps file references in step with the text sent to the agent', async ({ app, instance }) => {
  for (const dir of [instance.home, instance.work]) {
    writeFileSync(join(dir, 'inline-notes.ts'), '');
    writeFileSync(join(dir, 'chip notes.ts'), '');
  }
  const pane = await newChat(app);
  const box = pane.getByRole('textbox', { name: `Message to ${AGENT}` });
  const option = app.getByRole('listbox', { name: 'Mentions' }).getByRole('option').first();
  await box.pressSequentially('read @inline-no');
  await expect(option).toContainText('inline-notes.ts');
  await box.press('Tab');
  await expect(box).toHaveValue('read @inline-notes.ts ');
  await box.press('ControlOrMeta+z');
  await expect(box).toHaveValue('read @inline-no');
  await box.press('ControlOrMeta+Shift+z');
  await expect(box).toHaveValue('read @inline-notes.ts ');

  await box.pressSequentially('@chip');
  await expect(option).toContainText('chip notes.ts');
  await box.press('Tab');
  const chip = pane.locator('.conv-file-chip');
  await expect(chip).toHaveText('chip notes.ts');
  await box.press('ControlOrMeta+z');
  await expect(box).toHaveValue('read @inline-notes.ts @chip');
  await expect(chip).toHaveCount(0);
  await box.press('ControlOrMeta+Shift+z');
  await expect(chip).toHaveText('chip notes.ts');
  // A separate removal survives both directions of the text edit.
  await chip.getByRole('button').click();
  await box.press('ControlOrMeta+z');
  await expect(box).toHaveValue('read @inline-notes.ts @chip');
  await box.press('ControlOrMeta+Shift+z');
  await expect(box).toHaveValue('read @inline-notes.ts ');
  await expect(chip).toHaveCount(0);
  await box.press('Enter');
  await expect(log(pane).locator('.conv-chips')).toHaveText('inline-notes.ts');
});

// Scrolled up from the end while the answer keeps coming a word at a time,
// however slowly the wheel goes, the list stays where the user took it, and
// follows the answer again once the user brings it back down
// (packages/session-views/src/conversation/Conversation.tsx backAtEnd).
test('a slow scroll up from the end of an answer that keeps coming stays where it was taken', async ({ app }) => {
  const pane = await newChat(app);
  await send(pane, 'stream');
  const list = log(pane);
  await expect(list).toContainText('word500', { timeout: 30_000 });
  const place = () => list.evaluate((el) => ({ top: el.scrollTop, gap: el.scrollHeight - el.scrollTop - el.clientHeight }));
  const jump = pane.locator('.conv-jump');
  const box = (await list.boundingBox())!;
  // Over the list, not where the button to the latest shows.
  const over = () => app.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
  for (const px of [1, 1, 2, 2, 3, 5, 8]) {
    // At the end, following the answer.
    if (await jump.isVisible()) await jump.click();
    await over();
    await app.waitForTimeout(200);
    expect((await place()).gap).toBeLessThanOrEqual(1);
    // Up px at a time, a frame apart, while words come.
    for (let i = 0; i < 12; i++) {
      await app.mouse.wheel(0, -px);
      await app.waitForTimeout(16);
    }
    await app.waitForTimeout(100);
    const left = await place();
    await app.waitForTimeout(400);
    const later = await place();
    expect(Math.abs(later.top - left.top), `${px} px a frame: pulled back`).toBeLessThanOrEqual(1);
    expect(later.gap, `${px} px a frame`).toBeGreaterThan(1);
    await expect(jump).toBeVisible();
  }
  // Brought back down to the end, it follows the answer again.
  await over();
  for (let i = 0; i < 10; i++) {
    await app.mouse.wheel(0, 2000);
    await app.waitForTimeout(16);
  }
  await expect(jump).toBeHidden();
  const back = await place();
  await expect.poll(async () => (await place()).top).toBeGreaterThan(back.top);
  expect((await place()).gap).toBeLessThanOrEqual(1);
});

test('an archived chat keeps its log and comes back from the Chats panel', async ({ app, instance }) => {
  const pane = await newChat(app);
  await send(pane, 'keep me');
  await expect(log(pane)).toContainText('Echo #1: keep me');
  const panel = await showPanel(app, 'Chats');
  const list = panel.getByRole('grid', { name: 'Chats' });
  await expect(list.getByRole('row')).toHaveCount(1);
  // The row says what the agent waits for.
  await expect(list.getByRole('row')).toContainText(/Waits for your next message|Replied, waits for you to read it/);

  // Archive: out of the list, said in a toast, listed apart.
  // Row actions show on hover.
  await list.getByRole('row').hover();
  await list.getByRole('button', { name: 'Archive the chat keep me' }).click();
  await expect(app.locator('[data-toasts]')).toContainText('“keep me” archived.');
  await expect(list.getByRole('row')).toHaveCount(0);
  await waitFor(async () => (await onlyChat(instance)).archived, { what: 'the chat archived on the host' });
  await panel.getByRole('button', { name: 'Archived (1)' }).click();
  const archived = panel.getByRole('grid', { name: 'Archived chats' });
  await expect(archived.getByRole('row')).toHaveCount(1);

  // Restore: back in the list, its log as it was, the session going on.
  await archived.getByRole('row').hover();
  await archived.getByRole('button', { name: 'Restore the chat keep me' }).click();
  await expect(list.getByRole('row')).toHaveCount(1);
  await expect(panel.getByRole('button', { name: /^Archived/ })).toHaveCount(0);
  await waitFor(async () => !(await onlyChat(instance)).archived, { what: 'the chat restored on the host' });
  // A click on the row shows the chat.
  await list.getByRole('row').getByText('keep me', { exact: true }).first().click();
  const shown = chatPane(app);
  await expect(log(shown)).toContainText('Echo #1: keep me');
  await send(shown, 'again');
  await expect(log(shown)).toContainText('Echo #2: again');
});

test('trusted folders: refused where unsafe, listed and revoked in Settings', async ({ app, instance }) => {
  const trusted = async () =>
    (await instance.api<{ trusted: { cwd: string }[] }>('POST', '/api/m/local/p/chat/trusted')).trusted.map((t) => t.cwd);
  const q = (cwd: string) => `?cwd=${encodeURIComponent(cwd)}`;
  // The home directory is never trusted as a whole.
  const home = await instance.fetch('POST', '/api/m/local/p/chat/trust' + q(instance.home));
  expect(home.status).toBe(403);
  expect(await home.text()).toContain('unsafe_folder');
  await instance.api('POST', '/api/m/local/p/chat/trust' + q(instance.work));
  expect(await trusted()).toEqual([instance.work]);

  // The chat hosts' settings are in the panel's "⋯".
  const panel = await showPanel(app, 'Chats');
  await panel.locator('[data-panel-header] [data-action-more]').click();
  await app.getByRole('menuitem', { name: 'Manage Chat Hosts & Trusted Folders' }).click();
  const dialog = app.getByRole('tabpanel');
  await expect(dialog).toContainText('Headless Chat Hosts');
  await expect(dialog).toContainText('Running');
  await expect(dialog).toContainText(instance.work);
  await dialog.getByRole('button', { name: 'Revoke Trust' }).click();
  await expect(dialog).toContainText('No trusted folders on this machine.');
  expect(await trusted()).toEqual([]);
});

test('a chat resumes its session after the chat host and the terminal core restart', async ({ app, instance }) => {
  const pane = await newChat(app);
  await send(pane, 'first');
  await expect(log(pane)).toContainText('Echo #1: first');

  // The chat host ends cleanly: the chat sleeps, its next message
  // resumes the agent's session (the fake counts the session's turns).
  await instance.api('POST', '/api/m/local/p/chat/host/stop');
  await waitFor(async () => (await onlyChat(instance)).state === 'sleeping', { what: 'the chat asleep', timeout: 15_000 });
  await send(pane, 'second');
  await expect(log(pane)).toContainText('Echo #2: second');

  // The terminal core, the host's parent, stops: the host and the agent
  // end with it. The pane attaches again and the session goes on.
  await instance.api('POST', '/api/m/local/hc/stop');
  await waitFor(async () => !(await instance.api<{ running: boolean }>('GET', '/api/m/local/hc')).running, {
    what: 'the terminal core to stop',
  });
  await instance.api('POST', '/api/m/local/hc/start');
  await send(pane, 'third');
  await expect(log(pane)).toContainText('Echo #3: third');
  await expect(log(pane)).toContainText('Echo #1: first');
  expect(await chats(instance)).toHaveLength(1);
});

test('a plugin restart reconnects the open chat and delivers the next turn once', async ({ app, instance }) => {
  const pane = await newChat(app);
  await send(pane, 'before plugin restart');
  await expect(log(pane)).toContainText('Echo #1: before plugin restart');
  await expect(pane.locator('.chat-state')).toHaveText('Ready');
  const original = await onlyChat(instance);
  await instance.restartPlugins();
  await expect(pane.getByRole('textbox', { name: `Message to ${AGENT}` })).toBeEnabled({ timeout: 15_000 });
  await send(pane, 'after plugin restart');
  await expect(log(pane)).toContainText('Echo #2: after plugin restart', { timeout: 20_000 });
  expect((await onlyChat(instance)).id).toBe(original.id);
  const history = await log(pane).innerText();
  expect(history.match(/Echo #1: before plugin restart/g)).toHaveLength(1);
  expect(history.match(/Echo #2: after plugin restart/g)).toHaveLength(1);
});

test('manual host replacement keeps the same journal and resumes delivery once', async ({ app, instance }) => {
  const pane = await newChat(app);
  await send(pane, 'before replacement');
  await expect(log(pane)).toContainText('Echo #1: before replacement');
  await expect(pane.locator('.chat-state')).toHaveText('Ready');
  const original = await onlyChat(instance);
  const hello = await instance.api<{ version: string; modes: string[] }>('POST', '/api/m/local/p/chat/host/restart');
  expect(hello.version).toBeTruthy();
  expect(hello.modes.length).toBeGreaterThan(0);
  await expect(pane.getByRole('textbox', { name: `Message to ${AGENT}` })).toBeEnabled({ timeout: 15000 });
  await send(pane, 'after replacement');
  await expect(log(pane)).toContainText('Echo #2: after replacement', { timeout: 20000 });
  expect((await onlyChat(instance)).id).toBe(original.id);
  await app.reload();
  await expect(log(pane)).toContainText('Echo #2: after replacement', { timeout: 15000 });
  const history = await log(pane).innerText();
  expect(history.match(/Echo #1: before replacement/g)).toHaveLength(1);
  expect(history.match(/Echo #2: after replacement/g)).toHaveLength(1);
});

test('busy host refuses restart across reloads and re-busy, then replaces cleanly once idle without duplicate or missing replies', async ({
  app,
  instance,
}) => {
  const localHostPid = async () => {
    const { hosts } = await instance.api<{ hosts: Array<{ machine: string; status: string; pid?: number }> }>(
      'GET',
      '/api/p/chat/hosts?refresh=1',
    );
    const local = hosts.find((h) => h.machine === 'local');
    expect(local?.status).toBe('running');
    return Number(local?.pid ?? 0);
  };

  const pane = await newChat(app);
  await send(pane, 'before upgrade');
  await expect(log(pane)).toContainText('Echo #1: before upgrade');
  await expect(pane.locator('.chat-state')).toHaveText('Ready');

  const original = await onlyChat(instance);
  expect(typeof original.sessionId).toBe('string');
  expect(original.sessionId).toBeTruthy();
  const initialPid = await localHostPid();
  expect(initialPid).toBeGreaterThan(0);

  // Busy turn (waiting for permission): host restart must be refused and PID unchanged.
  await send(pane, 'permission upgrade-check.txt');
  const ask = log(pane)
    .getByRole('group')
    .filter({ hasText: `${AGENT} wants to change files` });
  await expect(ask.getByRole('button', { name: 'Approve once' })).toBeVisible();
  await expect(pane.locator('.chat-state')).toHaveText('Waiting for you');
  const refused1 = await instance.fetch('POST', '/api/m/local/p/chat/host/restart');
  expect(refused1.status).toBe(409);
  expect(await refused1.json()).toMatchObject({ error: 'busy' });
  expect(await localHostPid()).toBe(initialPid);

  // Reload while active: pending prompt restores, host stays alive, and reload after approval catches up once.
  await app.reload();
  await expect(ask.getByRole('button', { name: 'Approve once' })).toBeVisible({ timeout: 15_000 });
  await expect(pane.locator('.chat-state')).toHaveText('Waiting for you');
  expect(await localHostPid()).toBe(initialPid);

  await ask.getByRole('button', { name: 'Approve once' }).click();
  await waitFor(() => existsSync(join(instance.home, 'upgrade-check.txt')), {
    what: 'upgrade-check.txt written after approval',
  });
  await app.reload();
  await expect(log(pane)).toContainText('Permission granted, wrote upgrade-check.txt.', { timeout: 15_000 });
  await expect(pane.locator('.chat-state')).toHaveText('Ready');
  expect(readFileSync(join(instance.home, 'upgrade-check.txt'), 'utf8')).toBe('written by the fake agent\n');
  const afterCatchUp = await onlyChat(instance);
  expect(afterCatchUp.id).toBe(original.id);
  expect(afterCatchUp.sessionId).toBe(original.sessionId);

  // Re-busy: immediately start another busy turn -> restart is refused again and PID stays unchanged.
  await send(pane, 'permission upgrade-rebusy.txt');
  const secondAsk = log(pane)
    .getByRole('group')
    .filter({ hasText: `${AGENT} wants to change files` })
    .last();
  await expect(secondAsk.getByRole('button', { name: 'Reject' })).toBeVisible();
  await expect(pane.locator('.chat-state')).toHaveText('Waiting for you');
  const refused2 = await instance.fetch('POST', '/api/m/local/p/chat/host/restart');
  expect(refused2.status).toBe(409);
  expect(await refused2.json()).toMatchObject({ error: 'busy' });
  expect(await localHostPid()).toBe(initialPid);

  await secondAsk.getByRole('button', { name: 'Reject' }).click();
  await expect(log(pane)).toContainText('Permission rejected.');
  expect(existsSync(join(instance.home, 'upgrade-rebusy.txt'))).toBe(false);
  await expect(pane.locator('.chat-state')).toHaveText('Ready');

  // Once idle, host replacement succeeds with a new PID while preserving chat.id, sessionId, and exact-once history.
  const hello = await instance.api<{ version: string; modes: string[] }>('POST', '/api/m/local/p/chat/host/restart');
  expect(hello.version).toBeTruthy();
  expect(hello.modes.length).toBeGreaterThan(0);
  const replacedPid = await localHostPid();
  expect(replacedPid).toBeGreaterThan(0);
  expect(replacedPid).not.toBe(initialPid);
  await expect(pane.getByRole('textbox', { name: `Message to ${AGENT}` })).toBeEnabled({ timeout: 15_000 });

  await send(pane, 'after upgrade');
  await expect(log(pane)).toContainText('Echo #4: after upgrade', { timeout: 20_000 });
  await expect(pane.locator('.chat-state')).toHaveText('Ready');
  const finalChat = await onlyChat(instance);
  expect(finalChat.id).toBe(original.id);
  expect(finalChat.sessionId).toBe(original.sessionId);

  await app.reload();
  await expect(log(pane)).toContainText('Echo #4: after upgrade', { timeout: 15_000 });
  const history = await log(pane).innerText();
  expect(history.match(/Echo #1: before upgrade/g)).toHaveLength(1);
  expect(history.match(/Permission granted, wrote upgrade-check\.txt\./g)).toHaveLength(1);
  expect(history.match(/Permission rejected\./g)).toHaveLength(1);
  expect(history.match(/Echo #4: after upgrade/g)).toHaveLength(1);
  expect(await chats(instance)).toHaveLength(1);
});
