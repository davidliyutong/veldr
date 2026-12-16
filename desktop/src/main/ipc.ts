// Registration of all allowlisted desktopShell IPC endpoints via createIpcRouter.
import { app, dialog, ipcMain, session, shell, type WebContents } from 'electron';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isWebAppIcon, type InspectionGrant } from '@workspace/desktop-contract';
import type { ShellKey } from '@workspace/desktop-contract/shell';
import { channels } from '../bridge';
import { clearSiteData } from '../browser/sessionPolicy';
import { dockNativeViews } from '../nativeDock';
import { captureWindow } from './capture';
import { pairedInspection } from '../pairedInspection';
import { pointInBounds } from '../detached';
import { hapticPath, hapticsFor, loadHaptic } from '../haptics';
import { ENV_PREFIX, nodeInstance, userHome } from '../hub';
import { createIpcRouter, type ResolvedIpcSender } from '../ipcContract';
import { parseDisabled } from '../menu';
import { isTrustedTopFrame } from '../policy';
import { bundleOf, privacyActions, terminalCoreExecutable } from '../privacy';
import { translateFor } from './prefs';
import { syncMenuEnabled } from './menu';
import {
  broadcastDiagnostic,
  windowForContents,
  hubIdOf,
  MAIN_WINDOW_ID,
  windowIdOf,
  windowModeFor,
  windowOriginFor,
  type DetachedEntry,
  type MainState,
} from './state';
import type { WindowController } from './windows';

/** Wires every desktopShell IPC endpoint through the contract router and
 * verifies zero endpoints remain unwired. */
export function registerMainIpc(state: MainState, windows: WindowController): void {
  const ipc = createIpcRouter<DetachedEntry>(ipcMain, {
    origin: state.origin,
    platform: state.platform,
    resolveWindow(sender) {
      const entry = windowForContents(state, sender as WebContents);
      if (!entry) return;
      const mode = windowModeFor(entry.hubId);
      return entry.kind === 'main' ? { window: 'main', mode } : { window: 'detached', mode, detached: entry };
    },
    allowOrigin(frame, mainFrame, resolved) {
      return isTrustedTopFrame(frame, mainFrame, windowOriginFor(state, hubIdOf(state, resolved)));
    },
  });

  const owner = (ctx: ResolvedIpcSender<DetachedEntry>) => {
    const entry = state.windows.get(windowIdOf(ctx));
    return entry?.win.webContents === ctx.sender ? entry : undefined;
  };
  ipc.on('menu.setDisabled', (ctx, value) => {
    const entry = owner(ctx);
    const next = parseDisabled(value);
    if (!entry || !next) return;
    entry.disabledCommands = next;
    syncMenuEnabled(state);
  });

  ipc.on('closeConfirm.setUnsaved', (ctx, n) => owner(ctx)?.guard.setUnsaved(n));
  ipc.on('closeConfirm.answer', (ctx, value) => owner(ctx)?.guard.answer(value));

  ipc.handle('windows.openTab', (ctx, req) => windows.openDetachedTabWindow(req, hubIdOf(state, ctx)));

  ipc.handle('windows.dock', (ctx) => {
    const det = ctx.detached;
    const main = state.mainWindow;
    if (
      !state.serving ||
      !det ||
      det.hubId !== state.mainHubId ||
      state.quitting ||
      state.quitAfterClose ||
      state.switchingMainWindow ||
      !main ||
      main.isDestroyed() ||
      main.webContents.isDestroyed()
    )
      return false;
    if (!dockNativeViews(windowIdOf(ctx), MAIN_WINDOW_ID, [state.browserHost, state.vscodeHost])) return false;
    // Only a committed move may bypass the detached window's close prompt.
    clearTimeout(det.dockTimer);
    det.dockTimer = setTimeout(() => {
      det.dockTimer = undefined;
    }, 2000);
    try {
      windows.showMain();
    } catch {
      // Failure to focus cannot reverse the committed transfer.
    }
    return true;
  });

  ipc.handle('windows.isOverMain', (_ctx, { x, y }) => {
    if (!state.mainWindow || state.mainWindow.isDestroyed() || !state.mainWindow.isVisible()) return false;
    return pointInBounds(x, y, state.mainWindow.getBounds());
  });

  let bound: WebContents | undefined;
  ipc.handle('inspection.offer', (ctx) => {
    const channel = state.layoutScope;
    if (!channel || channel.paired !== (ctx.mode === 'remote')) return false;
    const session = channel.session;
    const win = state.mainWindow;
    if (!session || !win || win.isDestroyed() || win.webContents !== ctx.sender) return false;
    const hub = state.mainHubId;
    const remote = channel.paired && state.remoteHubs ? pairedInspection(hub, state.remoteHubs) : undefined;
    if (channel.paired && !remote) return false;
    const contents = win.webContents;
    const frame = contents.mainFrame;
    if (
      !session.offer({
        current: () =>
          !state.quitting &&
          !state.switchingMainWindow &&
          state.mainWindow === win &&
          !win.isDestroyed() &&
          !contents.isDestroyed() &&
          contents.mainFrame === frame &&
          state.mainHubId === hub &&
          (!remote || remote()),
        capture: channel.capture ? (plan) => captureWindow(win, plan) : undefined,
        ...(channel.paired
          ? { kind: 'paired' as const }
          : {
              kind: 'local' as const,
              actionFocused: channel.sidebar || channel.pluginSwitch ? () => win.isFocused() && contents.isFocused() : undefined,
            }),
      })
    )
      return false;
    if (!bound) {
      bound = contents;
      contents.once('destroyed', session.stop);
      contents.once('render-process-gone', session.stop);
      const navigation = (details: { isMainFrame: boolean }) => {
        if (details.isMainFrame) session.stop();
      };
      contents.on('did-start-navigation', navigation);
      win.once('hide', session.stop);
      win.once('minimize', session.stop);
      session.signal.addEventListener(
        'abort',
        () => {
          bound = undefined;
          if (!contents.isDestroyed()) {
            contents.off('destroyed', session.stop);
            contents.off('render-process-gone', session.stop);
            contents.off('did-start-navigation', navigation);
          }
          if (!win.isDestroyed()) {
            win.off('hide', session.stop);
            win.off('minimize', session.stop);
          }
        },
        { once: true },
      );
    }
    return bound === contents;
  });
  ipc.handle('inspection.allow', (ctx, scope) => {
    const win = state.mainWindow;
    const channel = state.layoutScope;
    if (!channel || !win || win.isDestroyed() || ctx.sender !== bound || channel.paired !== (ctx.mode === 'remote')) return false;
    const paired = channel.paired;
    return channel.session.allow(async () => {
      const target = translateFor(state, paired ? 'inspection.pairedTarget' : 'inspection.localTarget', {
        hub: state.mainHubId,
        machine: scope.machine,
        workspace: scope.workspace,
      });
      const confirm = (allow: ShellKey, skip: ShellKey, message: string, detail: string, checkboxLabel?: string) =>
        dialog.showMessageBox(win, {
          signal: channel.session.signal,
          type: 'warning',
          buttons: [translateFor(state, allow), translateFor(state, skip)],
          defaultId: 1,
          cancelId: 1,
          message,
          detail,
          checkboxLabel,
          checkboxChecked: false,
        });
      const { response, checkboxChecked } = await confirm(
        'inspection.allow',
        'dialog.cancel',
        translateFor(state, 'inspection.title'),
        translateFor(state, 'inspection.detail') + '\n\n' + target,
        translateFor(state, 'inspection.timing'),
      );
      if (response !== 0) return false;
      const grant: InspectionGrant = { layout: true };
      if (checkboxChecked) grant.timing = true;
      const current = () =>
        state.layoutScope === channel && !channel.session.signal.aborted && state.mainWindow === win && !win.isDestroyed();
      const ask = async (allow: ShellKey, skip: ShellKey, title: ShellKey, detail: ShellKey, extra = '') => {
        if (!current()) return false;
        const decision = await confirm(allow, skip, translateFor(state, title), translateFor(state, detail) + extra);
        return decision.response === 0;
      };
      if (
        channel.capture &&
        (await ask(
          'inspection.captureOnce',
          'inspection.layoutOnly',
          'inspection.captureTitle',
          'inspection.captureDetail',
          paired ? '\n\n' + target : '',
        ))
      )
        grant.capture = true;
      if (
        !paired &&
        channel.sidebar &&
        (await ask('inspection.sidebarOnce', 'inspection.noSidebar', 'inspection.sidebarTitle', 'inspection.sidebarDetail'))
      )
        grant.sidebar = true;
      if (
        !paired &&
        channel.activity &&
        (await ask('inspection.activityAllow', 'inspection.activitySkip', 'inspection.activityTitle', 'inspection.activityDetail'))
      )
        grant.activity = true;
      if (
        channel.plugins &&
        (await ask('inspection.pluginsAllow', 'inspection.pluginsSkip', 'inspection.pluginsTitle', 'inspection.pluginsDetail'))
      )
        grant.plugins = true;
      const choice = channel.pluginSwitch;
      if (choice && !paired && current()) {
        const decision = await confirm(
          'inspection.switchOnce',
          'inspection.switchSkip',
          translateFor(
            state,
            choice.enabled === null ? 'inspection.switchInherit' : choice.enabled ? 'inspection.switchOn' : 'inspection.switchOff',
            { plugin: choice.id },
          ),
          choice.scope === 'machine'
            ? translateFor(state, 'inspection.switchMachineDetail', { machine: scope.machine })
            : translateFor(state, 'inspection.switchDetail'),
        );
        if (decision.response === 0) grant.pluginSwitch = choice;
      }
      return current() ? grant : false;
    });
  });
  ipc.handle(
    'inspection.claimAction',
    (ctx, id) => ctx.sender === bound && ctx.mode === 'local' && !!state.layoutScope?.session.claimAction(id),
  );
  ipc.handle('inspection.next', (ctx, reply) => (ctx.sender === bound ? (state.layoutScope?.session.next(reply) ?? null) : null));
  ipc.on('inspection.stop', (ctx) => {
    if (ctx.sender === bound) state.layoutScope?.session.stop();
  });

  ipc.on('presence.query', (ctx) => {
    const snap = state.presence?.snapshot() ?? { idleMs: 0, focused: false, screenLocked: false };
    (ctx.sender as WebContents).send(channels.presenceState, snap);
  });

  ipc.on('folderQueue.wanted', (ctx, wanted) => {
    const contents = ctx.sender as WebContents;
    state.folders.takenBy(wanted ? (opened) => contents.send(channels.openFolders, opened) : undefined);
  });

  ipc.on('titlebar.fullScreenQuery', (ctx) => {
    if (state.mainWindow && !state.mainWindow.isDestroyed()) {
      (ctx.sender as WebContents).send(channels.fullScreen, state.mainWindow.isFullScreen());
    }
  });

  ipc.handle('notifications.supported', () => state.notifications.supported());
  ipc.handle('notifications.show', (_ctx, opts) => state.notifications.show(opts));
  ipc.on('notifications.close', (_ctx, tag) => state.notifications.close(tag));
  ipc.on('notifications.setBadgeCount', (_ctx, count) => state.notifications.setBadgeCount(count));
  ipc.on('notifications.clickWanted', (ctx, wanted) => {
    const contents = ctx.sender as WebContents;
    state.notifications.takenBy(wanted ? (target) => contents.send(channels.notifyClick, target) : undefined);
  });

  // Full Disk Access (macOS): the page asks; what opens is the shell's own.
  const privacy = privacyActions(
    {
      platform: state.platform,
      // Looked up at each request: the agent installs it after the app started.
      executable: (kind) =>
        terminalCoreExecutable(
          userHome(process.env, app.getPath('home'), state.platform),
          typeof state.instance === 'string' ? nodeInstance(state.instance) : '',
          kind,
        ),
      bundle: app.isPackaged ? bundleOf(process.execPath) : '',
      pid: process.pid,
      dev: state.dev,
      log: state.dev && process.env[`${ENV_PREFIX}DESKTOP_NO_OPEN`] ? (line) => process.stderr.write(`no-open: ${line}\n`) : undefined,
    },
    {
      openExternal: (url) => void shell.openExternal(url).catch(console.error),
      showItemInFolder: (path) => shell.showItemInFolder(path),
      exists: (path) => existsSync(path),
      spawnDetached: (file, args) => spawn(file, args, { detached: true, stdio: 'ignore' }).unref(),
      relaunch: () => app.relaunch(),
      quit: () => app.quit(),
    },
  );
  ipc.on('fullDiskAccess.open', () => privacy.openFullDiskAccess());
  ipc.on('fullDiskAccess.revealTerminalCore', (_ctx, kind) => privacy.revealTerminalCore(kind));
  ipc.on('fullDiskAccess.relaunch', () => privacy.relaunch());

  // macOS: a tick of the trackpad for each step of a swipe through the
  // sidebar's tools; the module is loaded at the first.
  const haptics = hapticsFor(() =>
    state.platform === 'darwin' ? loadHaptic(hapticPath(app.isPackaged ? process.resourcesPath : undefined, app.getAppPath())) : undefined,
  );
  ipc.on('haptics.tick', () => haptics.tick());

  // What the app's processes use, for the page's Performance settings.
  ipc.handle('metrics.sample', () =>
    app.getAppMetrics().map((p) => ({
      type: p.type,
      name: p.name ?? p.serviceName ?? '',
      cpu: p.cpu.percentCPUUsage,
      memory: p.memory.workingSetSize * 1024,
    })),
  );

  // The system's prompt for the variable vault (verify.ts, remoteVault.ts).
  ipc.handle('vault.available', async (ctx) =>
    state.remoteVault ? await state.remoteVault.available(hubIdOf(state, ctx)) : state.verify ? await state.verify.available() : null,
  );
  ipc.handle('vault.prove', async (ctx, nonce) =>
    state.remoteVault ? await state.remoteVault.prove(hubIdOf(state, ctx), nonce) : state.verify ? await state.verify.prove(nonce) : null,
  );
  ipc.handle('vault.canUnlock', async (ctx) =>
    state.remoteVault ? await state.remoteVault.canUnlock(hubIdOf(state, ctx)) : state.verify ? await state.verify.canUnlock() : false,
  );
  ipc.handle('vault.unlock', async (ctx, nonce) =>
    state.remoteVault ? await state.remoteVault.unlock(hubIdOf(state, ctx), nonce) : state.verify ? await state.verify.unlock(nonce) : null,
  );
  ipc.handle('vault.enroll', async (ctx, nonce) =>
    state.remoteVault ? await state.remoteVault.enroll(hubIdOf(state, ctx), nonce) : state.verify ? await state.verify.enroll(nonce) : null,
  );

  // Native browser WebContentsView endpoints (browserHost.ts)
  ipc.handle('browser.create', (ctx, opts) =>
    state.browserHost ? state.browserHost.create(windowIdOf(ctx), opts) : ({ ok: false, error: 'unavailable' } as const),
  );
  ipc.on('browser.place', (ctx, { viewId, rect }) => state.browserHost?.place(windowIdOf(ctx), viewId, rect));
  ipc.handle('browser.navigate', (ctx, { viewId, url }) =>
    state.browserHost ? state.browserHost.navigate(windowIdOf(ctx), viewId, url) : ({ ok: false, error: 'unavailable' } as const),
  );
  ipc.on('browser.goBack', (ctx, viewId) => state.browserHost?.goBack(windowIdOf(ctx), viewId));
  ipc.on('browser.goForward', (ctx, viewId) => state.browserHost?.goForward(windowIdOf(ctx), viewId));
  ipc.on('browser.reload', (ctx, viewId) => state.browserHost?.reload(windowIdOf(ctx), viewId));
  ipc.on('browser.stop', (ctx, viewId) => state.browserHost?.stop(windowIdOf(ctx), viewId));
  ipc.handle('browser.devtools', (ctx, viewId) => (state.browserHost ? state.browserHost.openDevTools(windowIdOf(ctx), viewId) : false));
  ipc.on('browser.setShortcuts', (ctx, shortcuts) => state.browserHost?.setShortcuts(windowIdOf(ctx), shortcuts));
  ipc.on('browser.destroy', (ctx, viewId) => state.browserHost?.destroy(windowIdOf(ctx), viewId));
  ipc.on('browser.closePopup', (ctx, viewId) => state.browserHost?.closePopup(windowIdOf(ctx), viewId));
  ipc.on('browser.focus', (ctx, viewId) => state.browserHost?.focus(windowIdOf(ctx), viewId));
  ipc.on('browser.findInPage', (ctx, args) => state.browserHost?.findInPage(windowIdOf(ctx), args));
  ipc.on('browser.stopFindInPage', (ctx, args) => state.browserHost?.stopFindInPage(windowIdOf(ctx), args));

  // Browser identity profile partition endpoints (webApps.ts)
  ipc.handle('profiles.deletePartition', async (_ctx, { profileId, removalId }) =>
    state.profileWhitelist ? await state.profileWhitelist.deletePartition(profileId, removalId) : false,
  );
  // A profile's site data (cookies, storage, cache), of the Default profile
  // or one the hub's Web Apps list names (webApps.ts clearData).
  ipc.handle('profiles.clearData', async (_ctx, target) =>
    state.profileWhitelist
      ? await state.profileWhitelist.clearData(target, (part) =>
          state.browserHost ? state.browserHost.clearPartitionData(target && target.profileId) : clearSiteData(session.fromPartition(part)),
        )
      : false,
  );
  ipc.handle('profiles.sync', async () => (state.profileWhitelist ? await state.profileWhitelist.sync() : { ok: false, profiles: [] }));
  // Detected Web App icons (webAppIcons.ts): raster data URLs of at most 32 KiB only.
  ipc.handle('profiles.appIcons', () => ({ icons: (state.webAppIcons?.list() ?? []).filter((u) => isWebAppIcon(u.icon)) }));

  // Isolated-origin VS Code WebContentsView endpoints (vscodeHost.ts)
  ipc.handle('vscode.open', (ctx, opts) =>
    state.vscodeHost ? state.vscodeHost.open(windowIdOf(ctx), { ...opts, hubId: hubIdOf(state, ctx) }) : false,
  );
  ipc.on('vscode.place', (ctx, { viewId, rect }) => state.vscodeHost?.place(windowIdOf(ctx), viewId, rect));
  ipc.on('vscode.destroy', (ctx, viewId) => state.vscodeHost?.destroy(windowIdOf(ctx), viewId));
  ipc.on('vscode.focus', (ctx, viewId) => state.vscodeHost?.focus(windowIdOf(ctx), viewId));

  // Paired remote Hubs management & window switching (hubs.ts)
  ipc.handle('hubs.list', async () =>
    state.remoteHubs ? await state.remoteHubs.listSnapshot(state.mainHubId) : { activeHubId: state.mainHubId, devicePubkey: '', hubs: [] },
  );
  ipc.handle('hubs.pairSsh', async (_ctx, args) =>
    state.remoteHubs ? await state.remoteHubs.pairSsh(args) : ({ ok: false, error: 'unavailable' } as const),
  );
  ipc.handle('hubs.pairOffer', async (_ctx, args) =>
    state.remoteHubs ? await state.remoteHubs.pairOffer(args) : ({ ok: false, error: 'unavailable' } as const),
  );
  ipc.handle('hubs.cancelPair', () => (state.remoteHubs ? state.remoteHubs.cancelPair() : false));
  ipc.handle('hubs.remove', async (_ctx, hubId) => (state.remoteHubs ? await state.remoteHubs.removeHub(hubId) : false));
  ipc.handle('hubs.switchWindowHub', (_ctx, hubId) => windows.requestHubSwitch(hubId));
  ipc.handle('hubs.reconnect', async (_ctx, hubId) => (state.remoteHubs ? await state.remoteHubs.reconnect(hubId) : false));
  ipc.handle('hubs.setNotifications', async (_ctx, { hubId, enabled }) =>
    state.remoteHubs ? await state.remoteHubs.setNotifications(hubId, enabled) : false,
  );

  // Remote loopback port forwarding (remoteForwards.ts, remote windows only)
  ipc.handle('forwards.open', async (ctx, args) =>
    state.remoteForwards ? await state.remoteForwards.open(hubIdOf(state, ctx), args) : ({ ok: false, error: 'unavailable' } as const),
  );
  ipc.handle('forwards.set', async (ctx, args) =>
    state.remoteForwards ? await state.remoteForwards.set(hubIdOf(state, ctx), args) : ({ ok: false, error: 'unavailable' } as const),
  );
  ipc.handle('forwards.stop', (ctx, { m, port }) =>
    state.remoteForwards ? state.remoteForwards.stop(hubIdOf(state, ctx), m, port) : false,
  );
  ipc.handle('forwards.list', (ctx) =>
    state.remoteForwards
      ? state.remoteForwards.list(hubIdOf(state, ctx))
      : { ok: false, available: false, rev: 0, forwards: [], error: 'unavailable' as const },
  );

  // Downloads of the windows, on this computer (downloads.ts): by id only,
  // and only those of the hub the asking window shows.
  ipc.handle('downloads.saved', (ctx, ids) => state.downloads?.saved(hubIdOf(state, ctx), ids) ?? []);
  ipc.handle('downloads.reveal', (ctx, id) => state.downloads?.reveal(hubIdOf(state, ctx), id) ?? 'unknown');
  ipc.handle('downloads.open', async (ctx, id) => (state.downloads ? await state.downloads.open(hubIdOf(state, ctx), id) : 'unknown'));
  ipc.handle('downloads.resume', (ctx, id) => state.downloads?.resume(hubIdOf(state, ctx), id) ?? 'unknown');

  // Bounded desktop shell diagnostics (diagnostics.ts): available even while the hub is offline.
  ipc.handle('diagnostics.list', () => state.diagnostics.list());
  ipc.handle('diagnostics.clear', () => {
    broadcastDiagnostic(state, state.diagnostics.clear());
    return true;
  });

  const unwiredIpc = ipc.missingEndpoints();
  if (unwiredIpc.length > 0) throw new Error(`unwired IPC endpoints: ${unwiredIpc.join(', ')}`);
}
