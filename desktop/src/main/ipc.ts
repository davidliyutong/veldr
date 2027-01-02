// Registration of all allowlisted desktopShell IPC endpoints via createIpcRouter.
import type { ProxyRuleResult } from '@workspace/desktop-contract';
import type { BrowserProxy } from '../browser/proxy';
import { app, ipcMain, shell, type WebContents } from 'electron';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isWebAppIcon, type PluginEndpointRegistry } from '@workspace/desktop-contract';
import { localModulePath } from '@workspace/hub-contract/plugins';
import { LocalExtensions } from './extensions';
import { channels } from '../bridge';
import { builtinDesktopPluginEndpoints } from '../pluginEndpoints';
import { dockNativeViews } from '../nativeDock';
import { pointInBounds } from '../detached';
import { hapticPath, hapticsFor, loadHaptic } from '../haptics';
import { ENV_PREFIX, nodeInstance, userHome } from '../hub';
import { createIpcRouter, type IpcContractRouter, type ResolvedIpcSender } from '../ipcContract';
import { parseDisabled } from '../menu';
import { isTrustedTopFrame } from '../policy';
import { bundleOf, privacyActions, terminalCoreExecutable } from '../privacy';
import { showGrantPanel } from './grantPanel';
import { syncMenuEnabled } from './menu';
import {
  broadcastDiagnostic,
  auxiliaryTarget,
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

/** Wires core desktopShell IPC endpoints through the contract router and
 * returns the router so desktop plugins can attach their own endpoints before
 * verifying zero endpoints remain unwired. */
export function registerMainIpc(
  state: MainState,
  windows: WindowController,
  pluginEndpoints: PluginEndpointRegistry = builtinDesktopPluginEndpoints,
): IpcContractRouter<DetachedEntry> {
  const ipc = createIpcRouter<DetachedEntry>(
    ipcMain,
    {
      origin: state.origin,
      platform: state.platform,
      mainMode(sender) {
        const entry = windowForContents(state, sender as WebContents);
        if (entry?.kind !== 'main') return;
        return windowModeFor(entry.hubId);
      },
      resolveTarget(id, request, channel) {
        return auxiliaryTarget(state, id, request, channel);
      },
      allowOrigin(frame, mainFrame) {
        return isTrustedTopFrame(frame, mainFrame, windowOriginFor(state, state.mainHubId));
      },
    },
    pluginEndpoints,
  );

  const owner = (ctx: ResolvedIpcSender<DetachedEntry>) => {
    const entry = state.windows.get(windowIdOf(ctx));
    return ctx.detached ?? (entry?.win.webContents === ctx.sender ? entry : undefined);
  };
  ipc.handle('extensions.processes', (ctx) => {
    const entry = owner(ctx);
    if (state.quitting || entry?.kind !== 'main') return null;
    const contents = entry.win.webContents;
    return { renderer: contents.getOSProcessId(), extensions: state.extensions?.processes(contents) ?? [] };
  });
  ipc.on('extensions.open', (ctx, { id, ticket, digest }) => {
    const entry = owner(ctx);
    if (state.quitting || entry?.kind !== 'main') return;
    // Always ask the built-in shared process. Neither a remote hub nor
    // a renderer may supply a path or program to the utility process.
    const load = digest
      ? async (signal: AbortSignal) => {
          const response = await state.hub?.fetch(localModulePath(id, digest, 'extension'), { signal });
          if (!response?.ok) throw Error('extension_unavailable');
          return new Uint8Array(await response.arrayBuffer());
        }
      : undefined;
    void (state.extensions ??= new LocalExtensions()).connect(entry.win.webContents, id, ticket, load, digest);
  });
  ipc.on('menu.setDisabled', (ctx, value) => {
    const entry = owner(ctx);
    const next = parseDisabled(value);
    if (!entry || !next) return;
    entry.disabledCommands = next;
    syncMenuEnabled(state);
  });

  const mainGuard = (ctx: ResolvedIpcSender<DetachedEntry>) => {
    const entry = owner(ctx);
    return entry?.kind === 'main' ? entry.guard : undefined;
  };
  ipc.on('closeConfirm.setUnsaved', (ctx, n) => mainGuard(ctx)?.setUnsaved(n));
  ipc.on('closeConfirm.answer', (ctx, value) => {
    if (!ctx.detached) return mainGuard(ctx)?.answer(value);
    if (value === 'close' && (ctx.detached.closeRequest || ctx.detached.transferred)) ctx.detached.win.destroy();
    if (value === 'stay') ctx.detached.closeRequest = undefined;
  });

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
    det.transferred = true;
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

  ipc.on('windows.ready', (ctx) => {
    if (ctx.detached) {
      ctx.detached.revealPage?.();
      return;
    }
    const entry = owner(ctx);
    if (entry?.kind === 'main') entry.revealPage?.();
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

  // macOS permissions: the page asks; what opens is the shell's own.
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
      showPanel: (permission, paths) => void showGrantPanel(state, permission, paths).catch(console.error),
      exists: (path) => existsSync(path),
      spawnDetached: (file, args) => spawn(file, args, { detached: true, stdio: 'ignore' }).unref(),
      relaunch: () => app.relaunch(),
      quit: () => app.quit(),
    },
  );
  ipc.on('privacy.grant', (_ctx, request) => privacy.grant(request));
  ipc.on('privacy.relaunch', () => privacy.relaunch());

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
  // or one the Web Apps catalog names (webApps.ts clearData).
  ipc.handle('profiles.clearData', async (_ctx, target) =>
    state.profileWhitelist && state.browserHost
      ? await state.profileWhitelist.clearData(target, () => state.browserHost!.clearPartitionData(target === '' ? '' : target.profileId))
      : false,
  );
  // This computer's Web Apps catalog (webAppsCatalog.ts); a save syncs the
  // whitelist and tells every window before it answers.
  ipc.handle('profiles.catalog', () => state.webAppsCatalog?.read() ?? ({ ok: false, error: 'unavailable' } as const));
  ipc.handle(
    'profiles.saveCatalog',
    (_ctx, request) => state.webAppsCatalog?.saveFor(request) ?? ({ ok: false, error: 'unavailable' } as const),
  );
  // Detected Web App icons (webAppIcons.ts): raster data URLs of at most 32 KiB only.
  ipc.handle('profiles.appIcons', () => ({ icons: (state.webAppIcons?.list() ?? []).filter((u) => isWebAppIcon(u.icon)) }));

  // The hosts browser pages reach through a node (browser/proxy.ts).
  const noProxy = { ok: false, error: 'unavailable' } as const;
  ipc.handle('browser.proxyRules', (ctx) => ({
    ok: !!state.browserProxy,
    hubId: hubIdOf(state, ctx),
    rules: state.browserProxy?.list() ?? [],
  }));
  // Answered once the sessions have the routes: the page reloads then.
  const changeProxy = async (change: (proxy: BrowserProxy) => ProxyRuleResult) => {
    if (!state.browserProxy) return noProxy;
    const result = change(state.browserProxy);
    const applied = await state.browserProxy.settled();
    return result.ok && !applied ? ({ ok: false, error: 'apply' } as const) : result;
  };
  ipc.handle('browser.setProxyRule', (ctx, rule) => changeProxy((p) => p.set(hubIdOf(state, ctx), rule)));
  ipc.handle('browser.enableProxyRule', (_ctx, { pattern, enabled }) => changeProxy((p) => p.enable(pattern, enabled)));
  ipc.handle('browser.removeProxyRule', (_ctx, pattern) => changeProxy((p) => p.remove(pattern)));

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
  ipc.handle('hubs.cloud', (_ctx, args) => state.remoteHubs?.cloudCommand(args) ?? { phase: 'error' as const, error: 'unavailable' });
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
  ipc.handle('forwards.disable', (ctx, { m, port }) =>
    state.remoteForwards ? state.remoteForwards.disable(hubIdOf(state, ctx), m, port) : false,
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

  return ipc;
}
