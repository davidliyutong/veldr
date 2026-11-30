// Program windows of an SSH machine shown by two hubs of one namespace on
// two hosts (feature 14, 39; the second a peer with a home of its own,
// harness/instance.ts), opened through Electron remote-mode windows
// (PLAN.md §2.2): the machine's node serves both hubs, one controls the
// windows and the other views them until it takes control. The machine is
// a container with Xvfb (harness/sshd.ts); the program is
// e2e/fakes/xclient.ts, which prints the clicks it gets. Skipped without
// Docker or Electron.

import type { Page } from '@playwright/test';
import { Desktop } from '../harness/desktop';
import { test, expect } from '../harness/fixtures';
import type { Instance } from '../harness/instance';
import { ALIAS } from '../harness/sshd';
import { TermClient } from '../harness/term';
import { waitFor } from '../harness/wait';

interface GuiState {
  m: string;
  phase: string;
  view_only?: boolean;
  windows: { id: number; title: string }[];
}

/** The SSH machine of the hub, once ready. */
async function remote(inst: Instance): Promise<string> {
  const m = await waitFor(
    async () => {
      const x = (await inst.machines()).find((x) => x.id !== 'local');
      return x?.status === 'ready' ? x : null;
    },
    { what: 'the SSH machine to connect', timeout: 60_000 },
  );
  return m.id;
}

/** The machine's display state in the hub, once ok says so. */
function display(inst: Instance, m: string, ok: (s: GuiState) => boolean, what: string): Promise<GuiState> {
  return waitFor(
    async () => {
      const s = (await inst.api<GuiState[]>('GET', '/api/gui')).find((x) => x.m === m);
      return s && ok(s) ? s : null;
    },
    { what, timeout: 60_000 },
  );
}

/** Clicks the middle of the program window. */
async function click(page: Page) {
  const box = await page.locator('.gui-host').boundingBox();
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
}

test('two hubs show a program window: one controls it, the other views it until it takes control', async ({
  instance,
  sshd,
  remoteClient,
}) => {
  test.setTimeout(180_000);
  void sshd;
  await instance.api('POST', '/api/machines', { target: ALIAS, label: '' });
  const m = await remote(instance);
  await display(instance, m, (s) => s.phase === 'ready', 'the display to be ready');
  const second = await instance.peer();
  const secondDesktop = await Desktop.launch();
  const term = new TermClient(instance, m);
  let secondConn: Awaited<ReturnType<Desktop['connectRemote']>> | undefined;
  let a: Page | undefined;
  let b: Page | undefined;
  try {
    expect(await remote(second)).toBe(m);
    secondConn = await secondDesktop.connectRemote(second, { name: 'Peer Hub' });
    // The program, in a terminal of the machine: it gets the display.
    const rec = await term.call<{ address: string }>('terminal.run', { argv: ['e2e-xclient'] });
    await term.waitScreen(rec.address, /mapped/, 30_000);
    const win = (await display(instance, m, (s) => s.windows.some((w) => w.title === 'e2e window'), 'the window')).windows.find(
      (w) => w.title === 'e2e window',
    )!;
    await display(second, m, (s) => s.windows.some((w) => w.id === win.id) && !!s.view_only, 'the second hub to view the window');
    const clicks = async () => ((await term.screen(rec.address)).match(/^button 1 /gm) ?? []).length;

    // Open each hub's GUI window through its Electron remote-mode client.
    a = await remoteClient.openGuiWindow(m, win.id);
    b = await secondDesktop.openGuiWindow(m, win.id);
    const banner = (p: Page) => p.locator('.gui-banner', { hasText: 'View only' });
    await expect(banner(b)).toBeVisible();
    await expect(banner(a)).toHaveCount(0);
    await click(a);
    await waitFor(async () => (await clicks()) === 1, { what: 'the controller’s click to reach the program' });
    await click(b);
    await new Promise((r) => setTimeout(r, 1_000));
    expect(await clicks()).toBe(1);

    // The second takes control: the first views.
    await b.getByRole('button', { name: 'Take Control' }).click();
    await expect(banner(b)).toHaveCount(0);
    await expect(banner(a)).toBeVisible();
    await click(b);
    await waitFor(async () => (await clicks()) === 2, { what: 'the new controller’s click to reach the program' });
    await click(a);
    await new Promise((r) => setTimeout(r, 1_000));
    expect(await clicks()).toBe(2);

    // The controller's hub gone, the first hub controls again.
    await second.stopHub(false);
    await expect(banner(a)).toHaveCount(0, { timeout: 30_000 });
    await click(a);
    await waitFor(async () => (await clicks()) === 3, { what: 'the click after the controller left' });
  } finally {
    await a?.close().catch(() => {});
    await b?.close().catch(() => {});
    if (secondConn) secondDesktop.unregisterRemoteTarget(secondConn.target);
    await secondDesktop.close();
    term.close();
    await second.stop();
  }
});
