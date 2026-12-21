import { switchHot } from '../harness/settings.ts';
// @covers-plugin basket chat
// Hand to Agent and the context basket (docs/features/07-agent-native-
// workflow.md): an object's menu hands it to a chat at work or a new one,
// and what it gives waits in the chat's composer, unsent (a file as an
// attachment, terminal output as its text, a Git change as its diff, a
// commit as its summary, the AI assistant's result card's text); a coding
// agent in a terminal gets it pasted at its prompt without Enter; the
// basket collects objects from several panels (and a drop), loses one to
// its "×" (Undo brings it back), and goes to a chat at once, which empties
// it (Undo fills it again).
//
// Extended: EXTENDED_TESTS=1 make e2e E2E_ARGS='tests/handoff.spec.ts'

import { randomUUID } from 'node:crypto';
import { chmodSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from '../harness/fixtures';
import { AGENT, chatPane, log, newChat, send } from '../harness/chat';
import { git, gitConfig, repo } from '../harness/git';
import { paths } from '../harness/paths';
import { cdInTerminal, explorer, newTerminalTab, run, showPanel, terminalOfPane } from '../harness/ui';
import { waitFor } from '../harness/wait';

const extended = process.env.EXTENDED_TESTS === '1';

/** What a drag of objects carries (packages/ui/src/objects.ts OBJECTS_MIME). */
const OBJECTS_MIME = `application/x-${paths.slug}-objects+json`;
const xtest = extended ? test : test.skip;

/** The composer of the chat pane focused. */
const composer = (page: Page) => chatPane(page).getByRole('textbox', { name: `Message to ${AGENT}` });

/** Opens Hand to Agent's agents in the menu open (`item`: the selection's
 * Hand Selection to Agent), and picks one. */
async function handTo(page: Page, agent: string | RegExp, submenu?: string, item = 'Hand to Agent') {
  await page.getByRole('menuitem', { name: item, exact: true }).click();
  if (submenu) await page.getByRole('menuitem', { name: submenu, exact: true }).click();
  await page.getByRole('menuitem', { name: agent }).click();
}

/** The terminal pane's text menu: right-click on its screen. */
async function terminalMenu(page: Page) {
  await page.locator('.pane:has(> .pane-header.focused) .term-host').click({ button: 'right' });
}

/** The Undo of the toast that says text. */
const undo = (page: Page, text: string | RegExp) => page.locator('.ui-toast', { hasText: text }).getByRole('button', { name: 'Undo' });

/** Shows the tab at a position of the tab bar. */
async function showTab(page: Page, n: number) {
  await page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab').nth(n).click();
}

xtest('a file goes to a new chat as an attachment, unsent', async ({ app, instance, term }) => {
  writeFileSync(join(instance.work, 'notes.md'), '# notes\n');
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const tree = await explorer(app);
  await tree.getByRole('treeitem', { name: 'notes.md' }).click({ button: 'right' });
  await handTo(app, AGENT, 'New Chat');

  const pane = chatPane(app);
  await expect(pane.locator('.chat-state')).toHaveText('Ready');
  await expect(pane.locator('.conv-file-chip')).toHaveText('notes.md');
  await expect(composer(app)).toHaveValue('');
  await expect(composer(app)).toBeFocused();
  // Nothing was sent.
  await expect(log(pane)).not.toContainText('Echo #');
});

xtest('terminal output, a Git change and a commit go to a chat at work, as text in its composer', async ({ app, instance, term }) => {
  gitConfig(instance);
  const dir = join(instance.work, 'app');
  repo(instance, dir, { 'README.md': '# app\n' });
  writeFileSync(join(dir, 'README.md'), '# app\nchanged-line\n');

  const chat = await newChat(app);
  await send(chat, 'first');
  await expect(log(chat)).toContainText('Echo #1: first');
  const target = new RegExp(`^first · ${AGENT}`);

  await newTerminalTab(app);
  const addr = await terminalOfPane(term, 1);
  await cdInTerminal(app, term, addr, dir);
  await run(app, term, addr, 'echo handoff-$((6*7))', /^handoff-42$/m);

  // The terminal's text, all of it selected.
  await terminalMenu(app);
  await app.getByRole('menuitem', { name: 'Select All', exact: true }).click();
  await terminalMenu(app);
  await handTo(app, target, undefined, 'Hand Selection to Agent');
  await expect(composer(app)).toHaveValue(/Selected in terminal[\s\S]*handoff-42/);
  await expect(composer(app)).toBeFocused();

  // A change of Source Control (following the terminal's folder): its diff.
  await showTab(app, 1);
  const panel = await showPanel(app, 'Source Control');
  const change = panel.getByRole('tree', { name: 'Changes' }).locator('[role="treeitem"][data-path="README.md"]');
  await change.click({ button: 'right' });
  // The change's (its diff), apart from the file's below.
  await app.getByRole('menuitem', { name: 'Hand Change to Agent', exact: true }).click();
  await app.getByRole('menuitem', { name: target }).click();
  await expect(composer(app)).toHaveValue(/```diff\n--- a\/README.md\n\+\+\+ b\/README.md\n@@ -1,1 \+1,2 @@\n # app\n\+changed-line\n```/);

  // A commit of its History: its summary.
  await showTab(app, 1);
  await panel.getByRole('tab', { name: /^History/ }).click();
  await panel
    .getByRole('grid', { name: 'Recent Commits' })
    .getByRole('row', { name: /initial/ })
    .click({ button: 'right' });
  await handTo(app, target);
  await expect(composer(app)).toHaveValue(/Commit `[0-9a-f]{7}` in `[^`]*app`:[\s\S]*initial[\s\S]*1 files changed/);

  // Still only the first message went.
  await expect(log(chatPane(app))).not.toContainText('Echo #2');
  expect(git(instance, dir, 'status', '--porcelain')).toContain('README.md');
});

xtest('the basket collects from several panels and a drop, loses one, and goes to a chat at once', async ({ app, instance, term }) => {
  gitConfig(instance);
  const dir = join(instance.work, 'lib');
  repo(instance, dir, { 'a.txt': 'a\n', 'b.txt': 'b\n' });
  writeFileSync(join(dir, 'a.txt'), 'a\nmore\n');

  const chat = await newChat(app);
  await send(chat, 'collect');
  await expect(log(chat)).toContainText('Echo #1: collect');
  await newTerminalTab(app);
  const addr = await terminalOfPane(term, 1);
  await cdInTerminal(app, term, addr, dir);
  // A process of its own to find in the Task Manager.
  await run(app, term, addr, 'sleep 4242 & echo pid=$!', /^pid=\d+$/m);
  const pid = /pid=(\d+)/.exec(await term.screen(addr))![1];

  // From the Explorer, Source Control and the Task Manager.
  const tree = await explorer(app);
  await tree.getByRole('treeitem', { name: 'b.txt' }).click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Add to Basket', exact: true }).click();
  // Its panel out of sight: a toast says where it went.
  await expect(app.getByText('Added to the basket.')).toBeVisible();
  const scm = await showPanel(app, 'Source Control');
  await scm.getByRole('tree', { name: 'Changes' }).locator('[role="treeitem"][data-path="a.txt"]').click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Add Change to Basket', exact: true }).click();
  const tm = await showPanel(app, 'Task Manager');
  await tm
    .getByRole('searchbox')
    .or(tm.getByRole('textbox', { name: /Search PID/ }))
    .first()
    .fill(pid);
  await tm
    .getByRole('row', { name: new RegExp(`\\b${pid}\\b`) })
    .first()
    .click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Add to Basket', exact: true }).click();
  // The status bar counts them.
  await expect(app.locator('[data-basket-status]')).toHaveText('3');

  const basket = await showPanel(app, 'Context Basket');
  const rows = basket
    .getByRole('grid', { name: 'Basket' })
    .getByRole('row')
    .filter({ has: app.locator('[data-basket-kind]') });
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('b.txt');
  await expect(rows.nth(1)).toContainText('a.txt');
  await expect(rows.nth(2)).toContainText(pid);

  // Dropped on it: what a drag of objects from another window carries
  // (ui/objectTransfer.ts: the references, and their kinds as types).
  await basket.locator('[data-basket]').evaluate(
    (el, [path, mime, kind]) => {
      const dt = new DataTransfer();
      dt.setData(mime, JSON.stringify({ v: 1, refs: [{ kind: 'file', m: 'local', path }] }));
      dt.setData(kind, '');
      el.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    },
    [join(dir, 'a.txt'), OBJECTS_MIME, `application/x-${paths.slug}-object-file`],
  );
  await expect(rows).toHaveCount(4);

  // One taken out by its ×, and put back by Undo; then out again.
  const dropped = rows.nth(3);
  await dropped.hover();
  await dropped.getByRole('button', { name: 'Remove a.txt from Basket' }).click();
  await expect(rows).toHaveCount(3);
  await undo(app, 'Removed 1 from the basket.').click();
  await expect(rows).toHaveCount(4);
  await rows.nth(3).hover();
  await rows.nth(3).getByRole('button', { name: 'Remove a.txt from Basket' }).click();
  await expect(rows).toHaveCount(3);

  // All of it to the chat at work: its composer has the change's diff, the
  // process and the file; the basket is empty, and Undo fills it again.
  await basket.getByRole('button', { name: 'Hand Basket to Agent' }).click();
  await app.getByRole('menuitem', { name: new RegExp(`^collect · ${AGENT}`) }).click();
  await expect(composer(app)).toHaveValue(/\+more[\s\S]*sleep 4242/);
  // Named from the chat's folder, as its file picker names a file.
  await expect(chatPane(app).locator('.conv-file-chip')).toHaveText(/(^|\/)lib\/b\.txt$/);
  await expect(app.locator('[data-basket-status]')).toHaveCount(0);
  await undo(app, /and empty now/).click();
  await expect(app.locator('[data-basket-status]')).toHaveText('3');
  await expect(log(chatPane(app))).not.toContainText('Echo #2');

  // Cleared from its "⋯".
  await showPanel(app, 'Context Basket');
  await basket.locator('[data-action-more]').first().click();
  await app.getByRole('menuitem', { name: 'Clear Basket', exact: true }).click();
  await expect(rows).toHaveCount(0);
  await expect(basket.getByText(/Nothing collected yet/)).toBeVisible();
});

/** A stand-in for Claude Code run in a terminal as ./claude: its record of
 * its process (~/.claude/sessions/<pid>.json), its idle prompt, and a line
 * read from its input said back, which only Enter would send. */
const FAKE_CLAUDE = (id: string) => String.raw`#!/bin/sh
dir=$(pwd)
esc=$(printf %s "$dir" | sed 's/[^A-Za-z0-9]/-/g')
mkdir -p "$HOME/.claude/sessions" "$HOME/.claude/projects/$esc"
printf '{"type":"user","message":{"role":"user","content":"hi"},"cwd":"%s","sessionId":"%s","timestamp":"2026-11-25T00:00:00.000Z"}\n' "$dir" "${id}" >"$HOME/.claude/projects/$esc/${id}.jsonl"
printf '{"pid":%s,"sessionId":"%s","cwd":"%s","startedAt":%s000}\n' $$ "${id}" "$dir" "$(date +%s)" >"$HOME/.claude/sessions/$$.json"
printf '\033[2J\033[H\342\217\272 Done.\n\342\224\200\342\224\200\342\224\200\n\342\235\257 '
while read line; do echo "GOT $line"; done
`;

xtest('a coding agent in a terminal gets the context pasted at its prompt, without Enter', async ({ app, instance, term }) => {
  const script = join(instance.work, 'claude');
  writeFileSync(script, FAKE_CLAUDE(randomUUID()));
  chmodSync(script, 0o755);
  writeFileSync(join(instance.work, 'todo.txt'), 'x\n');
  await newTerminalTab(app);
  const addr = await terminalOfPane(term, 1);
  await cdInTerminal(app, term, addr, instance.work);
  await app.keyboard.type('./claude');
  await app.keyboard.press('Enter');
  await waitFor(() => term.agent(addr).agent === 'claude', { what: 'the agent detected', timeout: 30_000 });

  const tree = await explorer(app);
  await tree.getByRole('treeitem', { name: 'todo.txt' }).click({ button: 'right' });
  await handTo(app, /^Claude Code in /);
  await term.waitScreen(addr, new RegExp(`${join(instance.work, 'todo.txt').replace(/[/.]/g, '\\$&')}`));
  // Not sent: the agent read no line.
  await app.waitForTimeout(500);
  expect(await term.screen(addr)).not.toContain('GOT ');
});

xtest("the AI assistant's result goes to a chat at work", async ({ app, instance, term }) => {
  // An OpenAI-compatible endpoint on loopback that explains whatever it is asked.
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ model: 'fake-model', choices: [{ message: { role: 'assistant', content: 'It prints forty-two.' } }], usage: {} }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await switchHot(instance, 'ai', true);
    const port = (server.address() as AddressInfo).port;
    const provider = await instance.api<{ id: string }>('POST', '/api/p/providers', {
      type: 'openai-compatible',
      name: 'Fake',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-e2e-fake-0123456789',
    });
    await instance.api('PUT', '/api/backend/settings', { key: 'purpose.ai.explain', value: `${provider.id}/fake-model` });

    const chat = await newChat(app);
    await send(chat, 'explained');
    await expect(log(chat)).toContainText('Echo #1: explained');
    await newTerminalTab(app);
    const addr = await terminalOfPane(term, 1);
    await run(app, term, addr, 'echo $((6*7))', /^42$/m);
    await terminalMenu(app);
    await app.getByRole('menuitem', { name: 'Select All', exact: true }).click();
    await terminalMenu(app);
    await app.getByRole('menuitem', { name: 'AI: Explain Selection', exact: true }).click();
    const card = app.locator('.ai-result');
    await expect(card).toContainText('It prints forty-two.');
    await card.locator('[data-ai-result-action="hand"]').click();
    await app.getByRole('menuitem', { name: new RegExp(`^explained · ${AGENT}`) }).click();
    await expect(composer(app)).toHaveValue(/It prints forty-two\./);
    await expect(log(chatPane(app))).not.toContainText('Echo #2');
  } finally {
    server.close();
  }
});
