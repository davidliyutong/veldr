// @covers-plugin chat git
// `@` mentions (docs/features/52-ui-components.md, "Lists, dropdowns and
// fields"): one source for a chat's composer and a commit message. In a
// chat, a file stays `@path`, a terminal (named by its tab) brings the text
// of its screen in a fenced block, a machine its name; in a commit message
// all three are plain text. The list's keys: typing filters, the arrows
// move, Enter and Tab take, Escape closes it, the field keeping the keyboard.
//
// Extended: EXTENDED_TESTS=1 make e2e E2E_ARGS='tests/mentions.spec.ts'

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../harness/fixtures';
import { AGENT, log, newChat } from '../harness/chat';
import { gitConfig, repo } from '../harness/git';
import type { Instance } from '../harness/instance';
import type { TermClient } from '../harness/term';
import { cdInTerminal, newTerminalTab, run, showPanel, terminalOfPane } from '../harness/ui';

const extended = process.env.EXTENDED_TESTS === '1';

/** Opens a terminal tab, prints a line, and names the tab. */
async function namedTerminal(app: Page, term: TermClient, n: number, name: string, line: string, dir?: string) {
  await newTerminalTab(app);
  const addr = await terminalOfPane(term, n);
  if (dir) await cdInTerminal(app, term, addr, dir);
  await run(app, term, addr, `echo ${line}-$((6*7))`, new RegExp(`^${line}-42$`, 'm'));
  const tab = app.getByRole('tablist', { name: 'Tabs' }).getByRole('tab').last();
  await tab.click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Rename Tab' }).click();
  const field = app.locator('input:focus');
  await field.fill(name);
  await field.press('Enter');
  await expect(tab).toContainText(name);
}

/** The local machine's name, as the page lists it. */
async function localLabel(instance: Instance): Promise<string> {
  const list = await instance.api<Array<{ id: string; label?: string }>>('GET', '/api/machines');
  return list.find((x) => x.id === 'local')?.label ?? 'local';
}

const mentions = (app: Page): Locator => app.getByRole('listbox', { name: 'Mentions' });

(extended ? test : test.skip)(
  'a chat’s @ names a file, a terminal by its tab and a machine, each as its agent can use it',
  async ({ app, instance, term }) => {
    for (const dir of [instance.home, instance.work]) writeFileSync(join(dir, 'mention-notes.md'), 'notes\n');
    await namedTerminal(app, term, 1, 'buildlog', 'built');
    const machine = await localLabel(instance);

    const pane = await newChat(app);
    const box = pane.getByRole('textbox', { name: `Message to ${AGENT}` });
    await box.click();
    // A file: typing filters; Tab takes it as `@path`.
    await box.pressSequentially('read @mention-no');
    const list = mentions(app);
    await expect(list.getByRole('option').first()).toContainText('mention-notes.md');
    await expect(box).toBeFocused();
    await expect(box).toHaveAttribute('aria-activedescendant', /.+/);
    await box.press('Tab');
    await expect(box).toHaveValue('read @mention-notes.md ');
    await expect(list).toHaveCount(0);

    // A terminal by its tab's name: its screen, fenced, under a line naming it.
    await box.pressSequentially('and @buildl');
    await expect(list.getByRole('option', { name: /buildlog/ })).toBeVisible();
    // Escape closes the list until the word ends; Tab opens it again.
    await box.press('Escape');
    await expect(list).toHaveCount(0);
    await box.press('Tab');
    await expect(list.getByRole('option', { name: /buildlog/ })).toBeVisible();
    await box.press('Enter');
    await expect(box).toHaveValue(/Terminal “buildlog” \(.*\) shows:\n```text\n[\s\S]*built-42[\s\S]*\n```\n$/);

    // A machine: the list's last rows are the machines (↑ wraps to them).
    await box.pressSequentially('on @');
    await expect(list.getByRole('option').first()).toBeVisible();
    await box.press('ArrowUp');
    await expect(list.getByRole('option').last()).toHaveAttribute('aria-selected', 'true');
    await expect(list.getByRole('option').last()).toContainText(machine);
    await box.press('Enter');
    await expect(box).toHaveValue(new RegExp(`on ${machine.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(this machine\\) $`));

    // Sent: the agent reads the screen as it was written.
    await box.press('Enter');
    await expect(log(pane)).toContainText('built-42');
  },
);

(extended ? test : test.skip)(
  'a commit message’s @ names a file of the repository, a terminal and a machine as plain text',
  async ({ app, instance, term }) => {
    gitConfig(instance);
    const dir = join(instance.work, 'app');
    repo(instance, dir, { 'README.md': '# app\n' });
    writeFileSync(join(dir, 'README.md'), '# app\nchanged\n');
    await namedTerminal(app, term, 1, 'checks', 'tests-pass', dir);
    const machine = await localLabel(instance);

    const panel = await showPanel(app, 'Source Control');
    const message = panel.locator('textarea.git-message');
    await message.click();
    await message.pressSequentially('Update @READ');
    const list = mentions(app);
    await expect(list.getByRole('option').first()).toContainText('README.md');
    await expect(message).toBeFocused();
    await message.press('Enter');
    await expect(message).toHaveValue('Update README.md ');

    // The terminal's screen, plain, on lines of its own.
    await message.press('Enter');
    await message.pressSequentially('@check');
    await expect(list.getByRole('option', { name: /checks/ })).toBeVisible();
    await message.press('Enter');
    await expect(message).toHaveValue(/^Update README\.md \n[\s\S]*tests-pass-42[\s\S]*\n$/);
    expect(await message.inputValue()).not.toContain('```');

    // The machine: its name only.
    await message.pressSequentially(`on @${machine.slice(0, 3)}`);
    await expect(list.getByRole('option', { name: new RegExp(machine.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) })).toBeVisible();
    // Down then up again: the arrows move the row the keys are on.
    const first = list.getByRole('option').first();
    await expect(first).toHaveAttribute('aria-selected', 'true');
    await message.press('Enter');
    await expect(message).toHaveValue(new RegExp(`on ${machine.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} $`));
  },
);
