import { test, expect } from '../../../e2e/harness/fixtures';
import { ALIAS, SSHMachine } from '../../../e2e/harness/sshd';
import { TermClient } from '../../../e2e/harness/term';
import { cdInTerminal, explorer, newTerminalTab, terminalOfPane } from '../../../e2e/harness/ui';
import { waitFor } from '../../../e2e/harness/wait';

test('a partial folder merge across SSH machines keeps the failed cut', async ({ app, instance, sshd }) => {
  const second = await SSHMachine.start(instance, { alias: ALIAS + '-dest' });
  const show = async (target: string) => {
    await instance.api('POST', '/api/machines', { target, label: target });
    const machine = await waitFor(async () => (await instance.machines()).find((m) => m.label === target && m.status === 'ready'), {
      what: target,
      timeout: 60_000,
    });
    const body = app
      .locator('.machine')
      .filter({ has: app.locator('.machine-label', { hasText: new RegExp('^' + target + '$') }) })
      .locator('.machine-body');
    await body.getByRole('treeitem', { name: 'Show its terminals' }).click();
    await expect(body.locator('.ws-item.selected')).toBeVisible();
    const term = new TermClient(instance, machine.id);
    try {
      await newTerminalTab(app);
      await cdInTerminal(app, term, await terminalOfPane(term, 1), '/tmp');
      return await explorer(app);
    } finally {
      term.close();
    }
  };
  try {
    await sshd.user('mkdir -p /tmp/src/sub && echo ok >/tmp/src/ok.txt && echo blocked >/tmp/src/sub/blocked.txt');
    // Pasting a folder into dest retains its basename.
    await second.user('mkdir -p /tmp/dest/src && echo keep >/tmp/dest/src/sub');
    const source = await show(ALIAS);
    await source.locator('[data-path="/tmp/src"]').click({ button: 'right' });
    await app.getByRole('menuitem', { name: /^Cut\b/ }).click();
    const destination = await show(second.alias);
    const dest = destination.locator('[data-path="/tmp/dest"]');
    await dest.click({ button: 'right' });
    const paste = app.getByRole('menuitem', { name: 'Paste from ' + ALIAS });
    await paste.click();
    await app.getByRole('dialog', { name: 'Replace or keep both?' }).getByRole('button', { name: 'Replace', exact: true }).click();
    await expect.poll(async () => (await second.user('ls -R /tmp/dest')).trim()).toContain('ok.txt');
    const status = app.locator('[data-transfers-status]');
    if ((await status.getAttribute('aria-expanded')) !== 'true') await status.click();
    await expect(app.locator('.transfer-detail.error')).toContainText(/1 of 2 files failed.*blocked\.txt.*(exists|taken)/i);
    expect((await second.user('cat /tmp/dest/src/ok.txt /tmp/dest/src/sub')).trim()).toBe('ok\nkeep');
    expect((await sshd.user('cat /tmp/src/ok.txt /tmp/src/sub/blocked.txt')).trim()).toBe('ok\nblocked');
    await app.keyboard.press('Escape');
    await dest.click({ button: 'right' });
    await expect(paste).toBeEnabled();
  } finally {
    await second.remove();
  }
});
