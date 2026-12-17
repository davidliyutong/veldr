// The notification history (docs/features/52-ui-components.md, "Feedback"):
// a toast that leaves is kept, its bell in the status bar counting what went
// by unseen; an Undo still offered undoes from the history, one whose time
// ran out shows as no longer possible, saying why; entries are cleared one
// by one or all together.
//
// Extended: EXTENDED_TESTS=1 make e2e E2E_ARGS='tests/notification-history.spec.ts'

import type { Page } from '@playwright/test';
import { test, expect } from '../harness/fixtures';
import { newTerminalTab, terminalOfPane } from '../harness/ui';

const extended = process.env.EXTENDED_TESTS === '1';

const tabs = (app: Page) => app.getByRole('tablist', { name: 'Tabs' }).getByRole('tab');

/** Closes the last tab from its menu. */
async function closeLastTab(app: Page) {
  await tabs(app).last().click({ button: 'right' });
  // Its name has its key after it ("Close Tab ⇧⌘W"); not Close Tabs to the …
  await app.getByRole('menuitem', { name: /^Close Tab(\s|$)/ }).click();
}

(extended ? test : test.skip)(
  'toasts that go are kept: an Undo still offered undoes from there, one whose time ran out says why not',
  async ({ app, term }) => {
    await newTerminalTab(app);
    await terminalOfPane(term, 1);
    await newTerminalTab(app);
    await terminalOfPane(term, 2);
    const before = await tabs(app).count();
    const toasts = app.locator('[data-toasts]');
    const bell = app.locator('[data-status-widget="app.notifications"]');
    await expect(bell).toBeVisible();

    // The first closing's Undo is left to its time (5 s by default).
    await closeLastTab(app);
    await expect(toasts.locator('[data-toast]', { hasText: 'Tab closed.' })).toHaveCount(1);
    // The second's toast is dismissed at once: its offer stands for its time.
    await closeLastTab(app);
    await expect(tabs(app)).toHaveCount(before - 2);
    await toasts.locator('[data-toast]', { hasText: 'Tab closed.' }).last().getByRole('button', { name: 'Dismiss' }).click();
    await expect(toasts.locator('[data-toast]', { hasText: 'Tab closed.' })).toHaveCount(1);

    // Dismissed, it is no news: nothing unseen yet. Its Undo is taken from the history.
    await expect(bell).not.toHaveAttribute('data-unseen', /.+/);
    await bell.click();
    const history = app.getByRole('dialog', { name: 'Notification History' });
    await expect(history).toBeVisible();
    const entry = history.locator('[role="row"]', { hasText: 'Tab closed.' });
    await expect(entry).toHaveCount(1);
    await expect(entry).toContainText('Dismissed');
    const undo = entry.locator('[data-action="take"]');
    await expect(undo).toHaveText('Undo');
    await expect(undo).not.toHaveAttribute('aria-disabled', 'true');
    await undo.click();
    await expect(history).toHaveCount(0);
    await expect(tabs(app)).toHaveCount(before - 1);
    // The toasts come back where the history was: the pointer leaves them,
    // or their time stays stopped under it.
    await app.mouse.move(10, 10);

    // The first one's time runs out: unseen, counted on the bell.
    await expect(toasts.locator('[data-toast]', { hasText: 'Tab closed.' })).toHaveCount(0, { timeout: 15_000 });
    await expect(bell).toHaveAttribute('data-unseen', '1');
    await bell.click();
    await expect(history).toBeVisible();
    await expect(bell).not.toHaveAttribute('data-unseen', /.+/);
    const rows = history.locator('[role="row"]', { hasText: 'Tab closed.' });
    await expect(rows).toHaveCount(2);
    const expired = rows.filter({ hasText: 'Closed by itself' });
    await expect(expired).toHaveCount(1);
    const gone = expired.locator('[data-action="take"]');
    await expect(gone).toHaveAttribute('aria-disabled', 'true');
    // Pressed all the same (aria-disabled, so still pressable), it undoes nothing.
    await gone.click({ force: true });
    await expect(tabs(app)).toHaveCount(before - 1);
    // The one taken says it was undone.
    const undone = rows.filter({ hasText: 'Dismissed' });
    await expect(undone.locator('[data-action="take"]')).toHaveAttribute('aria-disabled', 'true');

    // Cleared one by one, then all.
    await expired.locator('[data-action="clear"]').click();
    await expect(rows).toHaveCount(1);
    await history.getByRole('button', { name: 'Clear All' }).click();
    await expect(history.locator('[data-history-entry]')).toHaveCount(0);
    await expect(history).toContainText('No notifications yet.');
    await app.keyboard.press('Escape');
    await expect(history).toHaveCount(0);
  },
);
