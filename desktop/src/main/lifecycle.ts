// App lifecycle events, fatal failure teardown, and async startup wiring
// (built-in HubHost, remote hubs, browser/VS Code hosts, vault verifier, dev watcher).
import {
  app,
  dialog,
  MessageChannelMain,
  nativeImage,
  nativeTheme,
  net,
  powerMonitor,
  safeStorage,
  screen,
  session,
  shell,
  systemPreferences,
  WebContentsView,
  type WebContentsViewConstructorOptions,
} from 'electron';
import { startDial } from '../../../backend/shared/native/dial';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { electronPort, type ElectronPort } from '../../../backend/shared/proto/hublink/bridge';
import { getLoadedNativeAddonSync } from '../../../backend/shared/native/index';
import { dataDir, NAME, SLUG } from '../../../backend/shared/lib/brand';
import type { OpenedFolders } from '@workspace/desktop-contract';
import { BrowserCdpController } from '../browserCdp';
import { BrowserExtractor } from '../browserExtractor';
import { BrowserHost, buildBrowserViewOptions } from '../browserHost';
import {
  createDevHubRestarter,
  readDevToolsEndpoint,
  resolveDevMode,
  viteAssets,
  watchBackendSources,
  isPluginServerSource,
  type DebugPortDecision,
} from '../devMode';
import { DownloadRecords, fileDownloadsHost } from '../downloads';
import { browserContextMenu } from './contextMenu';
import { enclaveFor, helperPath, helperRunner } from '../enclave';
import { answered, unattended } from './unattended';
import { followHub } from '../follow';
import {
  DesktopError,
  ENV_PREFIX,
  HubHost,
  hubEnv,
  hubSpawnSpec,
  nodeInstance,
  stdioChild,
  userHome,
  verifyKey,
  type HubSpawner,
} from '../hub';
import { DesktopBrowserBridge } from '../hubBridge';
import { formatRemoteAgentNotification, RemoteHubManager } from '../hubs';
import { DEFAULT_MATERIAL } from '../material';
import { remoteHubPartition } from '../origin';
import { sweepReclaimStagingDirs } from '../partition';
import { foldersOf, hubResources, quitsWithLastWindow, uiDir } from '../platform';
import { APP_PARTITION, blocksWebAuthn, hostResolver } from '../policy';
import { DesktopPresenceMonitor } from '../presence';
import { serveApp } from '../protocol';
import { RemoteBrowserLinks } from '../remoteBrowser';
import { RemoteForwardsManager } from '../remoteForwards';
import { fileRemoteForwardStore, REMOTE_FORWARDS_FILE } from '../remoteForwards/saved';
import { RemoteVaultRouter } from '../remoteVault';
import { startupGate } from '../startup';
import { createStartupStateStore, readStartupState, resolveStartupBounds, STARTUP_STATE_FILE } from '../startupState';
import { dirAssets } from '../uiAssets';
import { unlockStore } from '../unlockStore';
import { verifier } from '../verify';
import { DEFAULT_LOCAL_HUB_ID, VscodeHost } from '../vscodeHost';
import { electronIconFetcher, WebAppIcons } from '../webAppIcons';
import { FaviconCache, ProfileWhitelist } from '../webApps';
import { WebAppsCatalog } from '../webAppsCatalog';
import { BrowserProxy, BROWSER_PROXY_FILE } from '../browser/proxy';
import { helloFor, helloKeysFor } from '../windowsHello';
import { buildAppMenu } from './menu';
import {
  applyBindings,
  applySettings,
  describeError,
  drawnMaterial,
  keychainStep,
  proofPurpose,
  runPowerShell,
  translateFor,
  viewBackground,
  windowBackground,
} from './prefs';
import { ensureRemoteHubRouter, installWindowPermissions, openExternal } from './protocol';
import {
  broadcastAppIcon,
  broadcastProxyRules,
  broadcastWebAppsCatalog,
  broadcastDiagnostic,
  broadcastForwardsChanged,
  broadcastHubStatus,
  broadcastPairProgress,
  broadcastPresence,
  captureMainWindowGeometry,
  liveWindows,
  advanceQuit,
  hubOfWindow,
  MAIN_WINDOW_ID,
  type MainState,
} from './state';
import { appUpdates } from './updates';
import type { WindowController } from './windows';

const postReadyCancels = new WeakMap<MainState, () => void>();

/** Schedules non-critical post-ready startup work via `setImmediate`, cancelling
 * it if the app quits, shuts down, or enters fatal error teardown before it runs. */
function schedulePostReady(state: MainState, task: () => void): void {
  postReadyCancels.get(state)?.();
  if (state.quitting || state.reportingError || state.systemShutdown) return;
  let active = true;
  const id = setImmediate(() => {
    if (!active) return;
    active = false;
    postReadyCancels.delete(state);
    if (state.quitting || state.reportingError || state.systemShutdown) return;
    task();
  });
  postReadyCancels.set(state, () => {
    if (!active) return;
    active = false;
    clearImmediate(id);
    postReadyCancels.delete(state);
  });
}

function disposeRuntimeServices(state: MainState): void {
  postReadyCancels.get(state)?.();
  state.startupState?.dispose();
  state.extensions?.dispose();
  state.plugins?.dispose();
  state.stopDevWatch();
  state.stopFollowing();
  state.presence?.dispose();
  state.remoteBrowserLinks?.dispose();
  state.desktopBrowserBridge?.dispose();
  state.browserCdp?.dispose();
  state.remoteForwards?.closeAll();
  state.browserProxy?.close();
  state.remoteHubs?.dispose();
  state.browserHost?.dispose();
  state.vscodeHost?.dispose();
}

export async function failApp(state: MainState, error: unknown): Promise<void> {
  if (state.reportingError || state.quitting) return;
  state.reportingError = true;
  state.bootGate?.abort();
  state.bootGate = undefined;
  console.error(error);
  // Stop before showing a modal dialog, including after a startup timeout.
  disposeRuntimeServices(state);
  if (!state.serving && state.mainWindow && !state.mainWindow.isDestroyed()) state.mainWindow.destroy();
  await state.hub?.stop();
  if (state.quitting) return;
  if (unattended(state.dev)) answered('failure report');
  else
    await dialog.showMessageBox({
      type: 'error',
      title: NAME,
      message: translateFor(state, 'desktop.failed'),
      detail: `${translateFor(state, 'desktop.failureHelp')}\n\n${describeError(state, error)}\n${state.hub?.diagnostics ?? ''}`,
      buttons: [translateFor(state, 'desktop.quit')],
    });
  app.quit();
}

/** Registers OS quit, activate, second-instance, open-file, and signal handlers. */
export function registerAppLifecycle(state: MainState, windows: WindowController): void {
  app.on('before-quit', (event) => {
    if (!state.screenshotMode.enabled && state.startupState) {
      const main = state.windows.get(MAIN_WINDOW_ID);
      const geom = main?.kind === 'main' && main.revealed ? captureMainWindowGeometry(main.win) : undefined;
      state.startupState.flush(geom?.bounds, geom?.maximized);
    }
    // Close tracked windows sequentially (dirty windows first) so cancelling quit
    // on any window with unsaved changes never destroys clean windows.
    if (!state.stopped && !state.systemShutdown && liveWindows(state).length) {
      event.preventDefault();
      if (state.quitAfterClose && state.quitTarget && !state.quitTarget.isDestroyed()) {
        state.quitTarget.close();
        return;
      }
      state.quitAfterClose = true;
      advanceQuit(state, () => app.quit());
      return;
    }
    state.quitting = true;
    state.bootGate?.abort();
    state.bootGate = undefined;
    disposeRuntimeServices(state);
    state.notifications.closeAll();
    if (state.stopped) return;
    if (state.systemShutdown) {
      // Delaying a logout, restart or shutdown would cancel it. Stop the hub
      // and let it clean up on its own.
      void state.hub?.stop();
      return;
    }
    event.preventDefault();
    void (state.hub?.stop() ?? Promise.resolve()).then(() => {
      state.stopped = true;
      app.quit();
    });
  });

  // On macOS the app stays in the Dock when its windows close, as Mac apps do;
  // elsewhere closing the main window quits (its 'closed' handler).
  app.on('window-all-closed', () => {
    if (quitsWithLastWindow(state.platform)) app.quit();
  });
  app.on('activate', () => windows.showMain());

  const openFolders = (opened: OpenedFolders) => {
    if (opened.folders.length || opened.skipped) state.folders.add(opened);
    windows.showMain();
  };

  // A second launch brings the window forward; on Linux it may name folders
  // (a file manager's Open With), as the first launch's command line may.
  // Windows opens none: no agent runs on its local machine.
  app.on('second-instance', (_event, argv, cwd) => {
    if (state.platform === 'linux') openFolders(foldersOf(argv, state.leadingArgs, cwd));
    else windows.showMain();
  });
  if (state.platform === 'linux') {
    const first = foldersOf(process.argv, state.leadingArgs, process.cwd());
    if (first.folders.length || first.skipped) state.folders.add(first);
  }

  // macOS: folders dropped on the Dock icon or opened with the app, also those
  // it was launched with (before ready). macOS reports each item of one
  // request in a row; `open -a` passes any file.
  let opening: OpenedFolders | undefined;
  app.on('open-file', (event, path) => {
    event.preventDefault();
    if (!opening) {
      const batch: OpenedFolders = (opening = { folders: [], skipped: 0 });
      setImmediate(() => {
        opening = undefined;
        openFolders(batch);
      });
    }
    let folder = false;
    try {
      folder = statSync(path).isDirectory();
    } catch {}
    if (folder) opening.folders.push(path);
    else opening.skipped++;
  });

  process.on('SIGINT', () => app.quit());
  process.on('SIGTERM', () => app.quit());
}

/** Runs after `app.whenReady()`: spawns the built-in HubHost, wires Electron
 * sessions, remote hubs, browser/VS Code hosts, vault verifier, and opens the main window. */
export async function bootApp(
  state: MainState,
  windows: WindowController,
  debugPort: DebugPortDecision,
  onFail: (error: unknown) => Promise<void>,
): Promise<void> {
  if (state.quitting) return;
  if (typeof state.instance !== 'string') throw state.instance;
  const instance = state.instance;
  const { platform, origin, dev, adapters } = state;

  // Before anything loads: names resolve as in the system's browser.
  app.configureHostResolver(hostResolver);
  // Aggregate desktop human presence across main/detached windows, embedded
  // VS Code/Browser views, OS lock/suspend events, and OS-wide idle time.
  const presence = new DesktopPresenceMonitor({
    getSystemIdleTime: () => powerMonitor.getSystemIdleTime(),
    onChange: (payload, urgent) => {
      broadcastPresence(state, {
        idleMs: payload.idleMs,
        focused: payload.focused,
        screenLocked: payload.screenLocked,
      });
      state.remoteHubs?.sendPresence(payload, urgent);
    },
  });
  state.presence = presence;
  presence.start();
  // Linux and macOS report a logout, restart or shutdown here.
  powerMonitor.on('shutdown', () => {
    state.systemShutdown = true;
  });
  powerMonitor.on('lock-screen', () => {
    state.plugins?.emitPowerEvent('lock-screen');
    if (!state.quitting) state.presence?.onLockScreen();
  });
  powerMonitor.on('suspend', () => {
    state.plugins?.emitPowerEvent('suspend');
    state.extensions?.pauseHeartbeat();
    if (!state.quitting) state.presence?.onSuspend();
  });
  powerMonitor.on('unlock-screen', () => {
    if (!state.quitting) state.presence?.onUnlockScreen();
  });
  // Wake from OS sleep: probe live sessions immediately and wake retrying
  // SSH machines / remote hubs into a fresh recovery window (important for
  // VPN tunnels such as NetBird that need handshake time after wake).
  powerMonitor.on('resume', () => {
    if (state.quitting) return;
    state.extensions?.resumeHeartbeat();
    state.presence?.onResume();
    state.remoteHubs?.onSystemResume();
    if (state.serving && state.hub) {
      void state.hub.fetch('/api/machines/resume', { method: 'POST', signal: AbortSignal.timeout(5000) }).catch(() => {});
    }
  });
  // The key of the system's prompts: to the hub in its start
  // message, and to nothing else.
  const key = verifyKey();
  const stopDiagPush = state.diagnostics.subscribe((entry) => broadcastDiagnostic(state, entry));
  const unregisterVerifyKey = state.diagnostics.registerSecret(key, 'desktop-verify-key');
  app.once('will-quit', () => {
    stopDiagPush();
    unregisterVerifyKey();
  });
  const home = userHome(process.env, app.getPath('home'), platform);
  const repoRoot = join(app.getAppPath(), '..');
  const resources = hubResources(app.isPackaged ? process.resourcesPath : undefined, repoRoot, platform, process.arch);
  // Development only: overrides for the hub executable, payloads, the
  // UI's files, machine builds and code-server seed of a test run.
  const devPath = (name: string) => (dev ? process.env[`${ENV_PREFIX}${name}`] || undefined : undefined);
  const seed = devPath('SEED_DIR');
  const hubBin = devPath('HUB_BIN') ?? resources.hub;
  const devMode = resolveDevMode({
    isPackaged: app.isPackaged,
    env: process.env,
    repoRoot,
    defaultHubBin: hubBin,
  });
  // The UI's files are the shell's own: its resources, or Vite in development.
  const ui = devPath('UI_DIR') ?? uiDir(app.getAppPath(), app.isPackaged);
  if (!devMode.viteOrigin && !existsSync(join(ui, 'index.html'))) throw new DesktopError('desktop.uiMissing', ui);
  state.assets = devMode.viteOrigin ? viteAssets(devMode.viteOrigin) : dirAssets(ui);
  const nativeAddon = {
    env: process.env,
    hubBin,
    devDir: !app.isPackaged && repoRoot ? join(repoRoot, 'dist', 'native') : null,
    resourcesPath: process.resourcesPath,
    platform,
    standalone: app.isPackaged,
  };
  if (!getLoadedNativeAddonSync(nativeAddon)) throw Error('native desktop transport required');
  const hubSpawn = hubSpawnSpec(devMode.hubCommand, devMode.hubArgs, platform);
  const spawner: HubSpawner = {
    fork: () =>
      stdioChild(
        startDial({ executable: hubSpawn.command, args: hubSpawn.args, env: hubEnv(process.env, home, platform), cwd: home }),
        (end) => electronPort(end as ElectronPort),
      ),
    pair: () => {
      const { port1, port2 } = new MessageChannelMain();
      return [port1, port2];
    },
    port: (end) => electronPort(end as ElectronPort),
  };
  const host = new HubHost({
    spawner,
    start: {
      instance,
      nodeInstance: nodeInstance(instance),
      localMachineOnly: instance !== 'desktop',
      origin,
      verifyKey: key,
      payload: devPath('DESKTOP_PAYLOAD'),
      agentDir: devPath('AGENT_DIR') ?? resources.machines,
      aiRuntimeDir: devPath('AI_RUNTIME_DIR') ?? resources.aiRuntime,
      seedDirs: seed ? [seed] : undefined,
    },
    workspaceChanged: (retry) => {
      if (state.quitting || state.reportingError) return;
      buildAppMenu(state, windows.showMain);
      if (!retry || unattended(state.dev)) return;
      void dialog
        .showMessageBox({
          type: 'warning',
          title: NAME,
          message: translateFor(state, 'desktop.workspacePaused'),
          detail: translateFor(state, 'desktop.workspaceRecovery'),
          buttons: [translateFor(state, 'desktop.menu.restartWorkspace'), translateFor(state, 'dialog.cancel')],
          defaultId: 0,
          cancelId: 1,
        })
        .then(({ response }) => {
          if (response === 0) retry();
        })
        .catch((err) => console.error(err));
    },
    lost: (error) => {
      state.diagnostics.flushChannel('shell:hub', 'error');
      state.diagnostics.record({
        channel: 'shell:hub',
        level: 'error',
        code: error.key,
        message: `built-in hub lost (${error.key})`,
        ...(error.detail ? { detail: error.detail } : {}),
      });
      void onFail(error);
    },
    log: (text) => {
      state.diagnostics.recordLines('shell:hub', text);
      process.stderr.write(text);
    },
  });
  state.hub = host;
  (globalThis as { __hubPid?: () => number | undefined }).__hubPid = () => state.hub?.pid;

  // Spawn the hub first so its process initialization overlaps setting up
  // Electron sessions, menus and creating the main renderer window.
  const starting = host.start();
  const ses = session.fromPartition(APP_PARTITION);
  state.sessionOrigins.set(ses, { origin, partition: APP_PARTITION });
  serveApp(ses, host, { assets: state.assets });
  installWindowPermissions(ses, origin, platform);

  const userDataDir = app.getPath('userData');
  // Pre-seed appearance, locale, and validated window geometry from the
  // lightweight startup cache BEFORE building the menu or creating BrowserWindow
  // so frame 0 matches the user's theme, material, zoom, and traffic lights.
  const startupFile = join(userDataDir, STARTUP_STATE_FILE);
  const cachedStartup = state.screenshotMode.enabled ? undefined : readStartupState(startupFile);
  let initialWindowOpts: { bounds?: Electron.Rectangle; maximized?: boolean } | undefined;
  if (cachedStartup) {
    nativeTheme.themeSource = cachedStartup.theme;
    state.theme = cachedStartup.theme;
    state.material = state.screenshotMode.disableMaterial ? DEFAULT_MATERIAL : cachedStartup.material;
    state.zoomFactor = cachedStartup.zoom;
    state.uiFontSize = cachedStartup.uiFontSize;
    state.language = cachedStartup.language;
    if (state.platform === 'darwin') state.adapters.browserVibrancy.setEnabled(!!drawnMaterial(state)?.vibrancy);
    if (cachedStartup.bounds) {
      const workArea = screen.getDisplayMatching(cachedStartup.bounds).workArea;
      initialWindowOpts = {
        bounds: resolveStartupBounds(cachedStartup.bounds, workArea),
        maximized: cachedStartup.maximized,
      };
    } else if (cachedStartup.maximized) {
      initialWindowOpts = { maximized: true };
    }
  }
  if (!state.screenshotMode.enabled) {
    state.startupState = createStartupStateStore(
      startupFile,
      {
        theme: state.theme,
        material: state.material,
        zoom: state.zoomFactor,
        uiFontSize: state.uiFontSize,
        language: state.language,
        ...(cachedStartup?.bounds ? { bounds: cachedStartup.bounds } : {}),
        ...(cachedStartup?.maximized !== undefined ? { maximized: cachedStartup.maximized } : {}),
      },
      { persisted: cachedStartup !== undefined },
    );
  }
  // Create the hidden main window immediately after protocol and startup state
  // setup so Chromium renderer boot and asset loading overlap initializing the
  // remaining main-process services and the built-in hub.
  const gate = startupGate(() => {
    state.bootGate = undefined;
    const main = state.windows.get(MAIN_WINDOW_ID);
    if (main?.kind === 'main' && main.showWindow) main.showWindow();
    else if (state.mainWindow && !state.mainWindow.isDestroyed()) state.mainWindow.show();
  });
  state.bootGate = gate;
  windows.createWindow(initialWindowOpts);

  // Where the windows' downloads were saved, for the downloads panel's Show
  // in Finder and Open (downloads.ts); a paired hub's sessions are followed
  // as they are set up (protocol.ts ensureRemoteHubRouter).
  state.downloads = new DownloadRecords(fileDownloadsHost(join(userDataDir, 'downloads.json'), shell), undefined, (hubId) =>
    hubId === DEFAULT_LOCAL_HUB_ID ? () => {} : (state.remoteHubs?.acquireActivity(hubId, 'download') ?? (() => {})),
  );
  ses.on('will-download', (_ev, item) => state.downloads?.track(DEFAULT_LOCAL_HUB_ID, origin, item));
  // A web page's right-click in the browser pane: the shell's menu.
  state.adapters.onBrowserContextMenu = (wc, params) => browserContextMenu(state, wc, params);
  // CRITICAL (macOS lazy Keychain): keychainStep() builds the lazy migration
  // thunk without invoking safeStorage or Keychain until genuinely needed.
  const prepareKeychain = keychainStep(platform);
  const hubsManager = new RemoteHubManager({
    userDataDir,
    safeStorage,
    nativeAddon,
    localHub: (path, init) => host.fetch(path, init),
    appVersion: app.getVersion(),
    platform,
    prepareKeychain,
    onPartitionDecision: ({ catalog, outcome, count }) =>
      state.diagnostics.record({
        channel: 'shell:hublink',
        level: outcome === 'removed' || outcome === 'directory_unverified' ? 'info' : 'warn',
        code: 'partition_' + outcome,
        partition: { catalog, outcome, count },
        message: `Hub partition ${outcome}, catalog ${catalog}, count ${count}`,
      }),
    clearHubSession: async (part) => {
      const hubSes = session.fromPartition(part);
      await hubSes.clearStorageData();
      await hubSes.clearCache();
    },
    onStatus: (ev) => {
      if (ev.state === 'error' || ev.state === 'revoked' || ev.error) {
        state.diagnostics.record({
          channel: 'shell:hublink',
          level: ev.state === 'revoked' ? 'warn' : 'error',
          code: ev.state,
          message: `remote hub ${ev.hubId}: ${ev.error || ev.state}`,
        });
      }
      broadcastHubStatus(state, ev);
    },
    onPairProgress: (p) => broadcastPairProgress(state, p),
    onConnected: (hubId, sess) => {
      state.remoteVault?.invalidate(hubId);
      state.remoteForwards?.onHubReconnected(hubId, sess);
      // The hub's agents reach the browser views of its windows (remoteBrowser.ts).
      state.remoteBrowserLinks?.connect(hubId, sess);
    },
    onDisconnected: (hubId) => {
      state.plugins?.emitRemoteHubEnd(hubId);
      state.remoteVault?.invalidate(hubId);
      state.remoteForwards?.onHubDisconnected(hubId);
      state.remoteBrowserLinks?.disconnect(hubId);
    },
    onRevoked: (hubId) => {
      state.plugins?.emitRemoteHubEnd(hubId);
      state.remoteVault?.invalidate(hubId);
      state.remoteForwards?.onHubRevoked(hubId);
      state.remoteBrowserLinks?.disconnect(hubId);
    },
    onRemoved: async (hubId) => {
      state.plugins?.emitRemoteHubEnd(hubId);
      state.remoteVault?.invalidate(hubId);
      state.downloads?.forgetHub(hubId);
      state.remoteForwards?.onHubRemoved(hubId);
      state.browserProxy?.forgetHub(hubId);
      state.remoteBrowserLinks?.disconnect(hubId);
      for (const entry of liveWindows(state)) {
        if (entry.kind === 'detached' && entry.hubId === hubId) entry.win.destroy();
      }
      const switched = state.mainHubId === hubId && windows.switchMainWindowHub(DEFAULT_LOCAL_HUB_ID);
      if (switched) {
        // Let the replaced remote window's scheduled `setImmediate` destruction
        // finish before `removeHub()` clears and deletes `persist:hub-<hubId>`.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      // An unused pairing has no protocol to detach. Looking its session
      // up would create a new partition during removal.
      if (!state.remoteRouters.delete(hubId)) return;
      const hubSes = session.fromPartition(remoteHubPartition(hubId));
      if (state.configuredHubSessions.has(hubSes)) {
        try {
          hubSes.protocol.unhandle('https');
        } catch {
          // ignore if protocol was not registered
        }
        state.configuredHubSessions.delete(hubSes);
      }
    },
    onAgentEvent: (ev) => {
      if (ev.hubId === state.mainHubId) return;
      const formatted = formatRemoteAgentNotification(ev, (status, who) =>
        translateFor(state, status === 'blocked' ? 'notify.blocked' : 'notify.done', {
          who: who || translateFor(state, 'notify.anAgent'),
        }),
      );
      if (!formatted) return;
      state.notifications.show({
        title: formatted.title,
        body: formatted.body,
        tag: formatted.tag,
        urgency: formatted.urgency,
        silent: formatted.silent,
      });
    },
  });
  state.remoteHubs = hubsManager;
  hubsManager.sendPresence(presence.payload(), false);

  const forwardsManager = new RemoteForwardsManager({
    sessions: hubsManager,
    getDeviceId: (hubId) => hubsManager.store.get(hubId)?.deviceId || hubsManager.deviceKeys.cachedPublicKeyHex(),
    acquireActivity: (hubId) => hubsManager.acquireActivity(hubId, 'forward'),
    onChanged: (ev) => broadcastForwardsChanged(state, ev),
    // The manual forwards come back once their Hub is connected.
    store: fileRemoteForwardStore(join(userDataDir, REMOTE_FORWARDS_FILE)),
    logger: (line) => {
      state.diagnostics.record({ channel: 'shell:forwards', level: 'warn', message: line });
      console.warn(line);
    },
  });
  forwardsManager.startReaper();
  state.remoteForwards = forwardsManager;

  // This computer's Web Apps & Profiles, beside the built-in hub's settings
  // (backend/kernel/config/paths.ts): every window's, whichever hub it shows.
  const webApps = new WebAppsCatalog(join(home, dataDir(nodeInstance(instance)), 'web-apps.json'));
  try {
    webApps.load();
  } catch (error) {
    // Unavailable until the file is repaired, which the watch notices.
    state.diagnostics.record({ channel: 'shell:browser', level: 'warn', code: 'web_apps_unavailable', message: String(error) });
  }
  state.webAppsCatalog = webApps;
  const profiles = new ProfileWhitelist({
    catalog: webApps,
    userDataDir,
    platform,
    onProfileDisabled: (id) => state.browserHost?.disableProfile(id),
    onProfileRemoved: (profileId) => state.browserHost?.clearProfile(profileId),
    onAppsSynced: (apps) => {
      state.browserHost?.applyUserAgentModes();
      state.webAppIcons?.sync(apps);
    },
    onReclaimDecision: ({ outcome, count }) =>
      state.diagnostics.record({
        channel: 'shell:browser',
        level: outcome === 'removed' || outcome === 'directory_missing' ? 'info' : 'warn',
        code: 'profile_partition_' + outcome,
        message: `Profile partition ${outcome}, count ${count}`,
      }),
  });
  state.profileWhitelist = profiles;
  // Populate allowed profiles and UA modes synchronously before any early
  // browser.create IPC arrives; icon fetching stays deferred until post-ready
  // (state.webAppIcons is constructed below) so persist:browser stays lazy.
  profiles.sync();
  webApps.onChange((rev) => {
    profiles.sync();
    broadcastWebAppsCatalog(state, rev);
  });
  const watching = new AbortController();
  void webApps.watch(watching.signal);
  app.once('will-quit', () => watching.abort());

  const favicons = new FaviconCache({ dir: join(userDataDir, 'browser-favicons') });
  state.webAppIcons = new WebAppIcons({
    origin,
    cache: new FaviconCache({ dir: join(userDataDir, 'web-app-icons'), iconsOnly: true }),
    resize: (bytes, size) => {
      const image = nativeImage.createFromBuffer(bytes);
      if (image.isEmpty()) return;
      const { width, height } = image.getSize();
      return image.resize(width >= height ? { width: size } : { height: size }).toPNG();
    },
    // Through the session of the app's own profile, once it is whitelisted.
    fetcherFor: (profile) => {
      const part = profiles.resolve(profile);
      if (!part.ok || !state.browserHost) return undefined;
      state.browserHost.configureSession(part.partition);
      const partSes = session.fromPartition(part.partition);
      const fetchIcon = electronIconFetcher((o) => net.request({ ...o, session: partSes }));
      return async (url, init) => {
        await state.browserHost?.proxyReady(part.partition);
        return fetchIcon(url, init);
      };
    },
    onIcon: (update) => broadcastAppIcon(state, update),
  });

  const browserProxy = new BrowserProxy({
    path: join(home, dataDir(nodeInstance(instance)), BROWSER_PROXY_FILE),
    open: (hubId, path, on) => {
      if (hubId === DEFAULT_LOCAL_HUB_ID) return host.channel(path, on);
      const router = ensureRemoteHubRouter(state, hubId);
      if (!router) throw new Error('unknown hub');
      return router.channel(path, on);
    },
    systemProxy: (url) => app.resolveProxy(url),
    onChange: (moved) => {
      state.browserHost?.applyProxy(moved);
      broadcastProxyRules(state);
    },
    log: (message) => state.diagnostics.record({ channel: 'shell:browser', level: 'warn', code: 'proxy_rules', message }),
  });
  state.browserProxy = browserProxy;

  const browserHost = new BrowserHost({
    origin,
    appName: NAME,
    appSlug: SLUG,
    userAgents: state.browserAgents,
    blockWebAuthn: blocksWebAuthn(platform),
    onAppFavicon: (appId, dataUrl) => state.webAppIcons?.noteFavicon(appId, dataUrl),
    onDiagnostic: (entry) => state.diagnostics.record(entry),
    onUserActivity: (windowId, kind) => {
      if (kind === 'focus') state.presence?.noteViewFocus(windowId);
      else state.presence?.noteViewInput(windowId);
    },
    profiles,
    proxy: browserProxy,
    favicons,
    getWindow: (windowId) => adapters.getHostWindow(state, windowId),
    getSession: (part) => adapters.adaptBrowserSession(session.fromPartition(part)),
    createView: (opts) => {
      const raw = new WebContentsView(buildBrowserViewOptions(opts) as WebContentsViewConstructorOptions);
      raw.setBackgroundColor(viewBackground());
      if (platform === 'darwin') adapters.browserVibrancy.track(raw.webContents);
      return adapters.adaptBrowserView(raw);
    },
  });
  state.browserHost = browserHost;

  const browserExtractor = new BrowserExtractor({ host: browserHost, origin });
  const browserCdp = new BrowserCdpController({ host: browserHost, origin });
  state.browserCdp = browserCdp;
  // Each hub reaches only the browser views of its own windows.
  const desktopBrowserBridge = new DesktopBrowserBridge({
    extractor: browserExtractor,
    cdp: browserCdp,
    hubOf: (viewId) => {
      const view = browserHost.getTrackedView(viewId);
      return view ? hubOfWindow(state, view.windowId) : undefined;
    },
  });
  state.desktopBrowserBridge = desktopBrowserBridge;
  desktopBrowserBridge.attachLocalHub(host, DEFAULT_LOCAL_HUB_ID);
  state.remoteBrowserLinks = new RemoteBrowserLinks({ bridge: desktopBrowserBridge });

  state.vscodeHost = new VscodeHost({
    framePreloadPath: state.framePreloadPath,
    getHub: (hubId) => (hubId === DEFAULT_LOCAL_HUB_ID ? host : ensureRemoteHubRouter(state, hubId)?.asVscodeHubEndpoint()),
    getWindow: (windowId) => adapters.getHostWindow(state, windowId),
    getSession: (part) => adapters.adaptVscodeSession(session.fromPartition(part)),
    createView: (webPreferences) => {
      const raw = new WebContentsView({ webPreferences });
      raw.setBackgroundColor(viewBackground());
      return adapters.adaptVscodeView(raw);
    },
    openExternal,
    getZoomFactor: () => state.zoomFactor,
    onDiagnostic: (entry) => state.diagnostics.record(entry),
    onUserActivity: (windowId, kind) => {
      if (kind === 'focus') state.presence?.noteViewFocus(windowId);
      else state.presence?.noteViewInput(windowId);
    },
  });

  const syncViewBackgrounds = () => {
    const frame = windowBackground(state);
    for (const { win } of liveWindows(state)) win.setBackgroundColor(frame);
    const bg = viewBackground();
    state.browserHost?.applyBackgroundColor(bg);
    state.vscodeHost?.applyBackgroundColor(bg);
  };
  nativeTheme.on('updated', syncViewBackgrounds);
  app.once('will-quit', () => nativeTheme.off('updated', syncViewBackgrounds));

  const sharedVerifyDeps = {
    platform,
    canPromptTouchID: () => platform === 'darwin' && systemPreferences.canPromptTouchID(),
    promptTouchID: (reason: string) => systemPreferences.promptTouchID(reason),
    hello: helloFor(runPowerShell),
    t: (msgKey: Parameters<typeof translateFor>[1], vars?: Record<string, string>) => translateFor(state, msgKey, vars),
    // The vault's unlock key: the Secure Enclave helper inside the app
    // on macOS, Hello keys on Windows, and this install's secret in the
    // user data.
    ...(platform === 'darwin' && {
      enclave: enclaveFor(helperRunner(helperPath(app.isPackaged ? process.resourcesPath : undefined, app.getAppPath()))),
    }),
    ...(platform === 'win32' && { helloKeys: helloKeysFor(runPowerShell) }),
    unlockStore: unlockStore(userDataDir, safeStorage, { prepare: prepareKeychain }),
  };
  state.verify = verifier(key, {
    ...sharedVerifyDeps,
    purpose: (nonce) => proofPurpose(state, nonce),
  });
  state.remoteVault = new RemoteVaultRouter({
    localVerifier: () => state.verify,
    sessions: hubsManager,
    baseDeps: sharedVerifyDeps,
  });

  if (!app.isPackaged) app.dock?.setIcon(join(app.getAppPath(), 'assets', 'icon.png'));
  // Windows and Linux show these in About (macOS reads its bundle).
  app.setAboutPanelOptions({ applicationName: NAME, applicationVersion: app.getVersion() });
  state.updates = appUpdates(state);
  let lookedForUpdate = false;
  const rebuildMenu = () => buildAppMenu(state, windows.showMain);
  rebuildMenu();
  const followCallbacks = {
    bindings: (b: Parameters<typeof applyBindings>[1]) => applyBindings(state, b, rebuildMenu),
    settings: (s: Parameters<typeof applySettings>[1]) => {
      applySettings(state, s, rebuildMenu);
      // Once a run, in the language and with the choice of the settings.
      if (lookedForUpdate) return;
      lookedForUpdate = true;
      if (s.updates) void state.updates?.check('startup');
    },
  };
  state.stopFollowing = followHub(host, state.keys, followCallbacks);
  await starting;
  if (state.quitting || state.reportingError || state.systemShutdown) return;
  state.serving = true;
  gate.hubReady();
  schedulePostReady(state, () => {
    // Sync web app auto-icons lazily after reveal so persist:browser stays
    // uninstantiated during cold start.
    state.webAppIcons?.sync(profiles.apps());
    void hubsManager.start();
    if (debugPort.kind === 'enabled') {
      const endpoint = readDevToolsEndpoint(userDataDir);
      if (endpoint) process.stderr.write(`[dev] CDP endpoint: ${endpoint.httpUrl}\n`);
    }
    if (devMode.watchBackendDir) {
      const restarter = createDevHubRestarter({
        hub: host,
        getWindows: () => liveWindows(state).map(({ win }) => win),
        onReattached: () => {
          state.stopFollowing();
          state.stopFollowing = followHub(host, state.keys, followCallbacks);
        },
        log: (line) => process.stderr.write(line),
      });
      const unwatch = watchBackendSources(devMode.watchBackendDir, (file) => restarter.schedule(file), {
        log: (line) => process.stderr.write(line),
      });
      const unwatchPackages = watchBackendSources(
        join(devMode.watchBackendDir, '..', 'plugins'),
        (file) => restarter.schedule('plugins/' + file),
        {
          accepts: isPluginServerSource,
          log: (line) => process.stderr.write(line),
        },
      );
      state.stopDevWatch = () => {
        unwatchPackages();
        unwatch();
        restarter.dispose();
      };
    }
    sweepReclaimStagingDirs(userDataDir);
  });
}
