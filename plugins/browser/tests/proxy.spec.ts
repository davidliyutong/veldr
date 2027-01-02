// @covers-plugin browser machines
// Hosts through a node (docs/features/32-browser-and-ports.md): the desktop
// app's browser pane and a machine in a container, whose own name only the
// machine resolves. A page that loads came through it.
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test as base, expect } from '../../../e2e/harness/fixtures';
import { Desktop, desktopUnavailable } from '../../../e2e/harness/desktop';
import { ALIAS, SSHMachine, sshUnavailable } from '../../../e2e/harness/sshd';
import { evalInWebContents, newBrowserTab } from '../../../e2e/harness/browserSite';
import { waitFor } from '../../../e2e/harness/wait';
import { CLIP_MP4 } from './fixtures/clip';

type Page = Desktop['win'];

/** The browser view whose page is at host. */
const guest = (d: Desktop, host: string) =>
  d.app.evaluate(
    ({ webContents }, name) =>
      webContents.getAllWebContents().find((w: { getURL(): string }) => URL.parse(w.getURL())?.hostname === name)?.id,
    host,
  );
const inGuest = async <T>(d: Desktop, host: string, script: string) => evalInWebContents<T>(d, (await guest(d, host))!, script);

const reload = (page: Page) => page.locator('.browser-bar [data-nav="reload"]').click();

/** Turns the proxy on from the pane's menu. A menu open while the page's
 * title reaches the layout belongs to the pane as it was and does nothing:
 * it is opened again then. */
async function useAsProxy(page: Page) {
  await expect(async () => {
    await page.locator('.pane-header [data-action-more]').last().click();
    await page.getByRole('menuitem', { name: /as proxy for/ }).click({ timeout: 3_000 });
    await expect(page.getByTestId('browser-via')).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 30_000 });
}

async function showMachine(page: Page) {
  const body = page
    .locator('.machine')
    .filter({ has: page.locator('.machine-label', { hasText: ALIAS }) })
    .locator('.machine-body');
  await body.getByRole('treeitem', { name: 'Show its terminals' }).click({ timeout: 45_000 });
  await expect(body.locator('.ws-item.selected')).toBeVisible({ timeout: 30_000 });
}

/** A page with a video on the machine, on every address of it. */
const serveSite = (machine: SSHMachine) =>
  machine.user(
    `mkdir -p site && cd site && echo '<title>inside</title><h1 id=in>inside</h1><video id=v src=clip.mp4 muted></video>' > index.html &&
       echo ${CLIP_MP4} | base64 -d > clip.mp4 && (E2E_HTTP_HOST=0.0.0.0 nohup e2e-http >/tmp/http.log 2>&1 </dev/null &)`,
  );

base('a host goes through the node its rule names, never around it, and keeps its sign-in', async ({}, info) => {
  base.setTimeout(240_000);
  const why = desktopUnavailable() || sshUnavailable();
  info.skip(!!why, why);
  let d = await Desktop.launch();
  let machine: SSHMachine | undefined;
  try {
    await d.localReady();
    machine = await SSHMachine.start({ home: d.home.dir, name: d.home.name, bin: d.home.bin });
    const host = machine.hostname;
    const url = `http://${host}:3000/`;
    await serveSite(machine);
    await d.api('POST', '/api/machines', { target: ALIAS, label: '' });
    await showMachine(d.win);

    // This computer cannot resolve the name.
    const address = await newBrowserTab(d.win);
    await address.fill(url);
    await address.press('Enter');
    await expect(d.win.locator('[data-notice="load-failed"]')).toBeVisible({ timeout: 20_000 });

    await useAsProxy(d.win);
    const inside = () => waitFor(() => inGuest<boolean>(d, host, `!!document.querySelector('#in')`), { what: 'the page', timeout: 20_000 });
    await inside();
    await expect(d.win.locator('[data-notice]')).toHaveCount(0);
    expect(
      await inGuest(
        d,
        host,
        `new Promise((r) => { const w = new WebSocket('ws://${host}:3000/'); w.onmessage = (e) => r(e.data); w.onerror = () => r('error'); })`,
      ),
    ).toBe('hello');
    // A video plays, and seeks where it has not loaded.
    expect(
      await inGuest<number>(
        d,
        host,
        `(async () => { const v = document.querySelector('#v'); await v.play();
          await new Promise((r) => { v.ontimeupdate = () => v.currentTime > 0.2 && r(); });
          v.ontimeupdate = null; v.currentTime = 4.5; await new Promise((r) => (v.onseeked = r)); return v.currentTime; })()`,
      ),
    ).toBeGreaterThanOrEqual(4.5);
    await inGuest(d, host, `void (document.cookie = 'kept=yes; max-age=3600')`);

    // Other hosts keep the system's route.
    const routes = await d.app.evaluate(
      async ({ app, webContents }, [id, own]) => {
        const ses = webContents.fromId(id)!.session;
        const other = 'https://other.example/';
        return { own: await ses.resolveProxy(own), other: await ses.resolveProxy(other), system: await app.resolveProxy(other) };
      },
      [(await guest(d, host))!, url] as const,
    );
    expect(routes.own).toMatch(/^SOCKS5 127\.0\.0\.1:\d+$/);
    expect(routes.other).toBe(routes.system);

    // Off: unreachable again. On: the same session, still signed in. The page
    // is loaded again by itself, as its connections would keep their route.
    await d.win.getByTestId('browser-via').click();
    const rule = d.win.getByTestId('proxy-rules');
    const toggle = rule.getByRole('switch');
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect(d.win.locator('[data-notice="load-failed"]')).toBeVisible({ timeout: 20_000 });
    await toggle.click();
    await expect(toggle).toBeChecked();
    await inside();
    expect(await inGuest(d, host, 'document.cookie')).toContain('kept=yes');

    // The node gone: an error that names it, with no direct attempt.
    await machine.offline();
    await expect(rule.getByText('Not connected')).toBeVisible({ timeout: 45_000 });
    await reload(d.win);
    const failed = d.win.locator('[data-notice="proxy-failed"]');
    await expect(failed).toBeVisible({ timeout: 40_000 });
    await machine.online();
    await expect(rule.getByText('Not connected')).toBeHidden({ timeout: 60_000 });
    await failed.getByRole('button', { name: 'Retry' }).click();
    await inside();

    // After a restart the first load already takes the rule's route. A test
    // instance starts without its SSH machines (main/lifecycle.ts
    // localMachineOnly), so the node is missing: that is the error, not the
    // unresolved name of a direct attempt.
    const home = d.home;
    await d.close({ keepHome: true });
    d = await Desktop.launch({ home });
    await d.localReady();
    const again = await newBrowserTab(d.win);
    await again.fill(url);
    await again.press('Enter');
    await expect(d.win.locator('[data-notice="proxy-failed"]')).toBeVisible({ timeout: 40_000 });
  } finally {
    await machine?.remove();
    await d.close();
  }
});

base('a page open when its rule is turned on gives up its direct connections, also when it objects', async ({}, info) => {
  const why = desktopUnavailable() || sshUnavailable();
  info.skip(!!why, why);
  let streams = 0;
  const srv = createServer((req, res) => {
    if (req.url !== '/live') return void res.setHeader('content-type', 'text/html').end('<title>direct</title>');
    streams++;
    res.on('close', () => streams--);
    res.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: 1\n\n');
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const name = 'direct.test';
  let d: Desktop | undefined;
  let machine: SSHMachine | undefined;
  try {
    d = await Desktop.launch({ loopbackNames: name });
    await d.localReady();
    machine = await SSHMachine.start({ home: d.home.dir, name: d.home.name, bin: d.home.bin });
    await d.api('POST', '/api/machines', { target: ALIAS, label: '' });
    await showMachine(d.win);
    const address = await newBrowserTab(d.win);
    await address.fill(`http://${name}:${(srv.address() as AddressInfo).port}/`);
    await address.press('Enter');
    await waitFor(() => guest(d!, name), { what: 'the page', timeout: 20_000 });
    await inGuest(
      d,
      name,
      `new Promise((r) => { onbeforeunload = (e) => e.preventDefault(); window.live = new EventSource('/live'); live.onmessage = () => r(1); })`,
    );
    expect(streams).toBe(1);
    await useAsProxy(d.win);
    // The node has no such site, whatever its DNS makes of the name.
    await expect(d.win.locator('[data-notice="proxy-failed"], [data-notice="load-failed"]')).toBeVisible({ timeout: 40_000 });
    await expect.poll(() => streams).toBe(0);
  } finally {
    srv.closeAllConnections();
    srv.close();
    await machine?.remove();
    await d?.close();
  }
});

base("a paired hub's machine is a node too, over its hublink session", async ({ instance, sshd }, info) => {
  const why = desktopUnavailable();
  info.skip(!!why, why);
  const d = await Desktop.launch();
  try {
    await d.localReady();
    await serveSite(sshd);
    await instance.api('POST', '/api/machines', { target: ALIAS, label: '' });
    const { win } = await d.connectRemote(instance);
    await showMachine(win);
    const address = await newBrowserTab(win);
    await address.fill(`http://${sshd.hostname}:3000/`);
    await address.press('Enter');
    await expect(win.locator('[data-notice="load-failed"]')).toBeVisible({ timeout: 20_000 });
    await useAsProxy(win);
    await waitFor(() => inGuest<boolean>(d, sshd.hostname, `!!document.querySelector('#in')`), { what: 'the page', timeout: 20_000 });
  } finally {
    await d.close();
  }
});
