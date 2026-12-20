import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { repoRoot } from '../../../e2e/harness/paths';
import { spawnSync } from 'node:child_process';
import { canCaptureTestWindow, clearFrame, sampleTitles } from '../../../e2e/harness/windowEvidence';
import { Desktop } from '../../../e2e/harness/desktop';
import { expect } from '../../../e2e/harness/fixtures';
import {
  ALICE,
  directLogin,
  evalInWebContents,
  guestViews,
  installSite,
  launchSite,
  newBrowserTab,
  test,
  visitSite,
} from '../../../e2e/harness/browserSite';
import { openWebAppSettings, saveWebApps, webApps } from '../../../e2e/harness/webApps';
import { waitFor } from '../../../e2e/harness/wait';

test('browser pane: blank tab focuses address bar, Ports lazily probes and opens Port Forwards panel', async ({ app }) => {
  const addr = await newBrowserTab(app);
  await expect(addr).toBeFocused();
  await expect(app.getByTestId('browser-blank')).toBeVisible();

  // Ports in the pane's header -> its popover reads the ports, its last item
  // shows the Port Forwards panel.
  await app.locator('.pane-header').getByRole('button', { name: 'Ports', exact: true }).click();
  const manageBtn = app.getByTestId('browser-manage-forwards');
  await expect(manageBtn).toBeVisible();
  await manageBtn.click();

  await expect(app.getByTestId('forwards-panel')).toBeVisible();
  // Its header holds Forward a Port, and Refresh in its "⋯".
  const panel = app.locator('.panel[data-panel="browser.forwards"]');
  await expect(panel.locator('[data-panel-header]').getByRole('button', { name: 'Forward a Port' })).toBeVisible();
  await panel.locator('[data-panel-header] [data-action-more]').click();
  await expect(app.getByRole('menuitem', { name: 'Refresh' })).toBeVisible();
  await app.keyboard.press('Escape');
  // Its body: Forwarded, every machine's forwards, and Listening, whose head
  // holds the machine whose ports it lists (the pane's, followed).
  await expect(panel.locator('[data-group-head="forwarded"]')).toBeVisible();
  await expect(panel.locator('[data-group-head="detected"] .ui-scope')).toBeVisible();
});

test.describe(() => {
  test.use({ desktopOptions: { settings: { 'window.material': 'glass' }, screenshotMode: false } });
  test.skip(process.platform !== 'darwin', 'macOS vibrancy');

  test('macOS glass keeps ordinary page blur but suppresses top-layer blur in a browser pane', async ({ desktop: d, site }) => {
    await d.localReady();
    const guest = await visitSite(d, site);
    await evalInWebContents(
      d,
      guest.id,
      `(() => {
      document.body.insertAdjacentHTML('beforeend', '<div id="normal"></div><div id="hint" popover="hint"><span></span></div>');
      const style = document.createElement('style');
      style.textContent = '#normal, #hint, #hint span, #hint::before, #hint::backdrop { backdrop-filter: blur(16px) !important; }';
      document.head.append(style);
      document.querySelector('#hint').showPopover();
    })()`,
    );
    const filters = () =>
      evalInWebContents(
        d,
        guest.id,
        `(() => {
      const hint = document.querySelector('#hint');
      return [getComputedStyle(document.querySelector('#normal')).backdropFilter, getComputedStyle(hint).backdropFilter,
        getComputedStyle(hint.firstChild).backdropFilter, getComputedStyle(hint, '::before').backdropFilter,
        getComputedStyle(hint, '::backdrop').backdropFilter];
    })()`,
      );
    const glass = ['blur(16px)', 'none', 'none', 'none', 'none'];
    await expect.poll(filters).toEqual(glass);
    await d.setUiSetting('window.material', 'opaque');
    await expect.poll(filters).toEqual(Array(5).fill('blur(16px)'));
    await d.setUiSetting('window.material', 'glass');
    await expect.poll(filters).toEqual(glass);
  });

  test.describe(() => {
    test.skip(process.env.E2E_WINDOW_EVIDENCE !== '1', 'requires explicit isolated window sampling');

    test('native title markers clear across a scrolling browser popover and material changes', async ({ desktop: d, site }, info) => {
      info.skip(!canCaptureTestWindow(), 'macOS window capture permission not present');
      await d.localReady();
      const guest = await visitSite(d, site);
      await evalInWebContents(
        d,
        guest.id,
        `(() => {
      document.body.style.height='400vh';
      document.body.insertAdjacentHTML('beforeend','<div id="hint" popover="hint" style="backdrop-filter:blur(16px)">Fixture</div>');
      document.querySelector('#hint').showPopover();
    })()`,
      );
      const samples = await sampleTitles(
        d,
        [
          { material: 'opaque', mark: 'red', scrollY: 240, filter: 'blur(16px)' },
          { material: 'glass', mark: 'green', scrollY: 80, filter: 'none' },
          { material: 'glass', mark: 'red', scrollY: 240, filter: 'none' },
          { material: 'opaque', mark: 'green', scrollY: 80, filter: 'blur(16px)' },
        ] as const,
        async ({ material, scrollY, filter }) => {
          await d.setUiSetting('window.material', material);
          await expect.poll(() => d.win.evaluate(() => document.documentElement.dataset.material || 'opaque')).toBe(material);
          await evalInWebContents(d, guest.id, `scrollTo(0,${scrollY})`);
          await expect
            .poll(() =>
              evalInWebContents(d, guest.id, `[scrollY,getComputedStyle(document.querySelector('#hint:popover-open')).backdropFilter]`),
            )
            .toEqual([scrollY, filter]);
        },
      );
      console.log('Synthetic window samples', JSON.stringify(samples));
      await info.attach('window-samples.json', {
        body: JSON.stringify({
          platform: process.platform,
          arch: process.arch,
          seed: 'title-popover-v1',
          checkout: spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout?.trim() || null,
          runtime: await d.app.evaluate(({ app }) => ({ app: app.getVersion(), electron: process.versions.electron })),
          scale: await d.win.evaluate(() => devicePixelRatio),
          replay: `E2E_WINDOW_EVIDENCE=1 make e2e E2E_ARGS="${relative(repoRoot, info.file)} -g 'native title markers'"`,
          samples,
        }),
        contentType: 'application/json',
      });
      // Calibrate both marker colours against the opaque samples. WindowServer
      // applies the test window's opacity after drawing the system material.
      // Only the renderer's capture exposes the glass cutout alpha.
      for (const sample of samples) {
        const control = samples.find((s) => s.mark === sample.mark && s.material === 'opaque')!;
        for (const channel of ['window', 'page'] as const) {
          const shot = sample[channel];
          const reference = control[channel][sample.mark];
          const other = sample.mark === 'red' ? 'green' : 'red';
          expect(clearFrame(shot[sample.mark], shot[other], reference), JSON.stringify({ channel, sample })).toBe(true);
          expect(clearFrame(0, 0, reference)).toBe(false);
          expect(clearFrame(shot[sample.mark], reference, reference)).toBe(false);
        }
        if (sample.material === 'glass') expect(sample.page.translucent - control.page.translucent).toBeGreaterThan(sample.page.width * 5);
      }
    });
  });
});

test('desktop multi-identity 4-point acceptance (popup login, daily action, restart persistence, 2-profile isolation) and unknown ID placeholders', async ({
  desktop,
  site,
}) => {
  test.setTimeout(240_000);
  await desktop.localReady();
  const app = await installSite(desktop, site);
  const aliceView = await launchSite(desktop, site, 'alice');
  expect(aliceView.user).toBe('anonymous');

  // A reloaded page can recover its cookie but not an in-memory marker.
  // Check the guest actually moved to the detached window and back.
  const marker = randomBytes(8).toString('hex');
  await evalInWebContents(desktop, aliceView.id, `window.transferMarker = '${marker}'`);
  await desktop.roundTripNativeTab(aliceView.id);
  expect(await evalInWebContents(desktop, aliceView.id, 'window.transferMarker')).toBe(marker);

  // The popup inherits Alice's profile and notifies the opener before closing.
  await evalInWebContents(desktop, aliceView.id, `document.querySelector('#popup-login').click();`);

  const popupView = await waitFor(
    async () => (await guestViews(desktop, site)).find((v) => v.path === '/oauth' && v.partition.includes('profile-alice')),
    { what: 'OAuth popup view to open in Alice profile', timeout: 20_000 },
  );

  await evalInWebContents(desktop, popupView.id, `document.querySelector('#approve-oauth').click();`);

  await waitFor(
    async () => {
      const list = await guestViews(desktop, site);
      return list.some((v) => v.id === aliceView.id && v.user === 'alice') && !list.some((v) => v.id === popupView.id);
    },
    { what: 'Alice logged in via popup and popup closed', timeout: 20_000 },
  );

  const addNote = (id: number, note: string) =>
    evalInWebContents(
      desktop,
      id,
      `document.querySelector('#note-input').value = ${JSON.stringify(note)}; document.querySelector('#note-submit').click();`,
    );
  const views = () => guestViews(desktop, site);
  const alice = { user: 'alice', notes: ['alice-daily-note'] };
  const bob = { user: 'bob', notes: ['bob-daily-note'] };
  await addNote(aliceView.id, 'alice-daily-note');
  await expect.poll(async () => (await views()).find((v) => v.id === aliceView.id), { timeout: 20_000 }).toMatchObject(alice);

  // The second view must start anonymous and the two users' notes must stay separate.
  const bobView = await launchSite(desktop, site, 'bob');
  expect(bobView.user).toBe('anonymous');
  await directLogin(desktop, bobView.id, 'bob');
  await expect.poll(async () => (await views()).find((v) => v.id === bobView.id)?.user, { timeout: 20_000 }).toBe('bob');
  await addNote(bobView.id, 'bob-daily-note');
  await expect
    .poll(views, { timeout: 20_000 })
    .toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: aliceView.id, ...alice }),
        expect.objectContaining({ id: bobView.id, ...bob }),
      ]),
    );

  // Only the isolated home and its profiles survive this restart.
  const { home } = desktop;
  await desktop.close({ keepHome: true });
  const restarted = await Desktop.launch({ home }).catch(async (error) => {
    await home.remove();
    throw error;
  });
  try {
    await restarted.localReady();
    expect(await launchSite(restarted, site, 'alice')).toMatchObject(alice);
    expect(await launchSite(restarted, site, 'bob')).toMatchObject(bob);

    await saveWebApps(restarted, { profiles: [ALICE], apps: [app], deleteProfile: 'bob' });
    // Bob's profile was removed -> active Bob tab shows unknown profile placeholder with recovery action.
    await expect(restarted.win.getByTestId('browser-unknown-profile')).toBeVisible({ timeout: 15_000 });
    // It offers the profiles there are (Default first) and opens the one chosen.
    await expect(restarted.win.getByTestId('browser-open-profile')).toBeVisible();

    // Remove the MultiSite app definition -> recovery / switching to the Alice app tab shows unknown App placeholder.
    await saveWebApps(restarted, { profiles: [ALICE], apps: [] });
    await restarted.win.getByTestId('browser-open-profile').click();
    await expect(restarted.win.getByTestId('browser-unknown-app')).toBeVisible({ timeout: 15_000 });
    await expect(restarted.win.getByTestId('browser-open-default-profile')).toBeVisible();
  } finally {
    await restarted.close();
  }
});

test('profile removal receipts cannot clear a replacement partition', async ({ desktop }) => {
  await desktop.localReady();
  const profileId = 'replay';
  const partition = join(desktop.home.dir, 'profile', 'Partitions', 'profile-' + profileId);
  const sentinel = join(partition, 'sentinel');
  const create = () => {
    mkdirSync(partition, { recursive: true });
    writeFileSync(sentinel, 'keep', { flag: 'wx' });
  };
  const remove = async () => {
    const saved = await saveWebApps(desktop, { apps: [], profiles: [{ id: profileId, name: 'Replay', color: 'blue' }] });
    const result = await desktop.api<{ removalId: string }>('PUT', '/api/ui/web-apps', {
      digest: saved.digest,
      rev: saved.rev,
      version: 1,
      apps: [],
      profiles: [],
      deleteProfile: profileId,
    });
    expect(result.removalId).toMatch(/^[a-f0-9]{64}$/);
    return result.removalId;
  };
  const clear = (removalId: string) =>
    desktop.win.evaluate(
      (receipt) => {
        const shell = (window as unknown as { desktopShell: { profiles: { deletePartition(arg: typeof receipt): Promise<boolean> } } })
          .desktopShell;
        return shell.profiles.deletePartition(receipt);
      },
      { profileId, removalId },
    );
  create();
  const first = await remove();
  expect(await clear(first)).toBe(true);
  expect(existsSync(partition)).toBe(false);
  create();
  expect(await clear(first)).toBe(false);
  expect(existsSync(sentinel)).toBe(true);
  const second = await remove();
  expect(await clear(first)).toBe(false);
  expect(existsSync(sentinel)).toBe(true);
  expect(await clear(second)).toBe(true);
  expect(existsSync(partition)).toBe(false);
});

test.describe('the new-tab menu', () => {
  // It changes the app's Web Apps and UI settings: an app of its own.
  test.use({ appOptions: { isolated: true } });

  test('lists each Web App and agent until its own switch in Settings takes it out', async ({ app, remoteClient }, testInfo) => {
    await saveWebApps(remoteClient.desktop, {
      profiles: [],
      apps: [
        { id: 'wiki', name: 'Wiki', url: 'https://wiki.example.com/' },
        { id: 'mail', name: 'Mail', url: 'https://mail.example.com/' },
      ],
    });
    const menuItems = async () => {
      await app.locator('[data-new-tab-kinds]').first().click();
      const menu = app.getByRole('menu');
      await expect(menu.getByRole('menuitem', { name: 'Terminal' })).toBeVisible();
      const names = (await menu.getByRole('menuitem').allTextContents()).map((s) => s.trim());
      await app.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
      return names;
    };
    await expect.poll(menuItems).toEqual(expect.arrayContaining(['Wiki', 'Mail', 'Kimi Code Chat']));

    // Settings › Browser › Web Apps & Profiles: Wiki's switch.
    const settings = await openWebAppSettings(app);
    await settings.getByTestId('webapps-select-app-wiki').click();
    const appSwitch = settings.locator('[data-testid="webapps-app-new-tab-menu"] [role=switch]');
    await expect(appSwitch).toHaveAttribute('aria-checked', 'true');
    await appSwitch.click();
    await expect(appSwitch).toHaveAttribute('aria-checked', 'false');
    await app.screenshot({ path: testInfo.outputPath('new-tab-menu-web-app.png') });
    const saved = await webApps(remoteClient.desktop);
    expect(saved.apps).toEqual([
      expect.objectContaining({ id: 'wiki', newTabMenu: false }),
      expect.not.objectContaining({ newTabMenu: false }),
    ]);

    // Settings › AI Providers › Kimi Code: the agent's switch.
    await settings
      .locator('.settings-nav button')
      .filter({ hasText: /^AI Providers$/ })
      .click();
    await settings.locator('.provider-row[data-provider="kimi"]').click();
    const agentSwitch = settings.locator('[data-agent-chats="kimi"] [data-key="chat.newTabMenu.kimi"] [role=switch]');
    await expect(settings.locator('[data-agent-chats="kimi"] [data-key="chat.newTabMenu.kimi"]')).toContainText(
      'Show Kimi Code in the new tab menu',
    );
    await expect(agentSwitch).toHaveAttribute('aria-checked', 'true');
    await agentSwitch.click();
    await expect(agentSwitch).toHaveAttribute('aria-checked', 'false');
    await app.screenshot({ path: testInfo.outputPath('new-tab-menu-agent.png') });

    // Out of the menu; the others stay.
    await expect.poll(menuItems).not.toEqual(expect.arrayContaining(['Wiki']));
    const names = await menuItems();
    expect(names).toContain('Mail');
    expect(names).not.toContain('Kimi Code Chat');
    expect(names).toContain('Browser');
  });
});
