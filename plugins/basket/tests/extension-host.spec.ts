import { test, expect } from '../../../e2e/harness/fixtures';
import { paths } from '../../../e2e/harness/paths';
import { showPanel } from '../../../e2e/harness/ui';

test.use({ appOptions: { isolated: true } });

test('the local extension host recovers a remote window’s basket without replacing the desktop or hub', async ({ app, remoteClient }) => {
  const { desktop } = remoteClient;
  const shared = await desktop.hubPid();
  const panel = await showPanel(app, 'Context Basket');
  const drop = (file: string) =>
    panel.locator('[data-basket]').evaluate(
      (el, { slug, file }) => {
        const dt = new DataTransfer();
        dt.setData('application/x-' + slug + '-objects+json', JSON.stringify({ v: 1, refs: [{ kind: 'file', m: 'local', path: file }] }));
        dt.setData('application/x-' + slug + '-object-file', '');
        for (const type of ['dragover', 'drop'])
          el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
      },
      { slug: paths.slug, file },
    );
  const rows = panel.locator('[data-basket-kind]');
  const pid = async () => (await desktop.processes()).find((p) => p.type === 'Utility' && p.name === 'Extension Host')?.pid;
  await drop('/one.md');
  await expect(rows).toHaveCount(1);
  await expect.poll(pid).toBeGreaterThan(0);
  const previous = (await pid())!;
  expect(previous).not.toBe(shared);
  process.kill(previous, 'SIGKILL');
  await expect.poll(pid).not.toBe(previous);
  await drop('/two.md');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('one.md');
  await expect(rows.last()).toContainText('two.md');
  expect(await pid()).toBeGreaterThan(0);
  expect(await desktop.hubPid()).toBe(shared);
});
