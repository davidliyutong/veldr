// Electron desktop shell entrypoint: configures sandbox/switches/userData,
// initializes main-process state and adapters, wires IPC/protocol/lifecycle
// modules under `./main/`, and boots the built-in HubHost once ready.
import { app, dialog, Notification } from 'electron';
import { join } from 'node:path';
import { NAME, SLUG } from '../../backend/shared/lib/brand';
import { enforceDebugPort } from './devMode';
import { FolderQueue } from './folders';
import { DesktopError, ENV_PREFIX, hubInstance } from './hub';
import { ElectronAdapters } from './main/adapters';
import { captureWindow } from './main/capture';
import { registerMainIpc } from './main/ipc';
import { bootApp, failApp, registerAppLifecycle } from './main/lifecycle';
import { localeFor } from './main/prefs';
import { installWebContentsGuard, registerOpenChannelIpc } from './main/protocol';
import { createMainState } from './main/state';
import { createWindowController } from './main/windows';
import { createNotifications } from './notifications';
import { APP_ID, type Platform } from './platform';
import { bindRemoteSession, createDesktopPluginHost } from './pluginHost';
import { builtinDesktopPluginEndpoints, builtinDesktopPlugins, packagedShellIds } from './plugins';
import { shellPackage } from './shellPackage';
import { applyBrowserSwitches, browserUserAgents, DEFAULT_BROWSER_USER_AGENT_MODE } from './policy';
import { applyScreenshotSwitches, resolveScreenshotMode } from './screenshotMode';

const platform = process.platform as Platform;
app.setName(NAME);
// Windows shows the notifications of an app under its AppUserModelID, the
// one its installer gives the Start menu shortcut.
if (platform === 'win32') app.setAppUserModelId(APP_ID);
app.enableSandbox();
applyBrowserSwitches(app.commandLine, platform);
// Electron's own user agent (with the app's name and Electron/…), which the
// app's own windows keep; the app-wide fallback becomes the browser views'
// standard one, the user agent of what Electron gives no session's (window.open
// popups, workers), so that a browser session's pages all say one (policy.ts).
const electronUserAgent = app.userAgentFallback;
const browserAgents = browserUserAgents(electronUserAgent, NAME, SLUG);
app.userAgentFallback = browserAgents[DEFAULT_BROWSER_USER_AGENT_MODE];

const screenshotMode = resolveScreenshotMode({
  env: process.env,
  argv: process.argv,
  commandLine: app.commandLine,
  envPrefix: ENV_PREFIX,
});
applyScreenshotSwitches(screenshotMode, app.commandLine);

const debugPort = enforceDebugPort({ isPackaged: app.isPackaged, argv: process.argv, commandLine: app.commandLine });
if (debugPort.kind === 'rejected') {
  process.stderr.write(`${SLUG}: ${debugPort.reason}\n`);
  app.exit(1);
}

const devValue = process.env[`${ENV_PREFIX}DESKTOP_DEV`];
const dev = !app.isPackaged || !!devValue;
// The hub's instance; a name refused is reported once the app is ready.
let instance: string | DesktopError;
try {
  instance = hubInstance(dev, devValue);
} catch (error) {
  instance = error as DesktopError;
}
// Each instance has its own profile and single-instance lock (`dev`'s ends
// in -dev); an explicit --user-data-dir (isolated smoke tests) takes the
// place of both.
if (!app.commandLine.hasSwitch('user-data-dir')) {
  const suffix = typeof instance === 'string' && instance !== 'desktop' ? `-${instance}` : dev ? '-dev' : '';
  app.setPath('userData', join(app.getPath('appData'), `${SLUG}-desktop${suffix}`));
}
// The arguments before the ones the user gave: the executable, and the
// app's directory when Electron runs it unpackaged.
const leadingArgs = process.defaultApp ? 2 : 1;

let showMainRef = () => {};
const notifications = createNotifications({
  isSupported: () => Notification.isSupported(),
  create: (opts) => new Notification(opts),
  showMain: () => showMainRef(),
  setBadgeCount: (count) => {
    app.setBadgeCount(count);
    if (platform === 'darwin') app.dock?.setBadge(count > 0 ? String(count) : '');
  },
});

const state = createMainState({
  platform,
  dev,
  instance,
  leadingArgs,
  electronUserAgent,
  browserAgents,
  screenshotMode,
  preloadPath: join(__dirname, 'preload.cjs'),
  framePreloadPath: join(__dirname, 'frames.cjs'),
  adapters: new ElectronAdapters(),
  folders: new FolderQueue(),
  notifications,
});

const onFail = (error: unknown) => failApp(state, error);
const windows = createWindowController(state, onFail);
showMainRef = windows.showMain;

installWebContentsGuard(state);
const ipc = registerMainIpc(state, windows);
registerOpenChannelIpc(state);
registerAppLifecycle(state, windows);

if (debugPort.kind === 'rejected') {
  // Remote debugging is rejected in packaged builds (or non-loopback in dev).
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  const plugins = createDesktopPluginHost({
    args: process.argv.slice(leadingArgs),
    ipcForPlugin: (id) => ipc.plugin(id),
    audit: (channel, message) => state.diagnostics.record({ channel, level: 'info', message }),
    mainWindow: () => state.mainWindow,
    mainHubId: () => state.mainHubId,
    isSwitchingMainWindow: () => state.switchingMainWindow,
    isQuitting: () => state.quitting,
    locale: () => localeFor(state),
    captureWindow: (win, plan) => captureWindow(win, plan),
    showMessageBox: (win, options) => dialog.showMessageBox(win, options),
    remoteSessionAlive: (hubId) => (state.remoteHubs ? bindRemoteSession(hubId, state.remoteHubs) : undefined),
  });
  state.plugins = plugins;
  plugins.installAll(builtinDesktopPlugins);
  for (const id of packagedShellIds) plugins.install(shellPackage(id, builtinDesktopPluginEndpoints[id]!, () => state.hub));
  const unwiredIpc = ipc.missingEndpoints();
  if (unwiredIpc.length > 0) throw new Error(`unwired IPC endpoints: ${unwiredIpc.join(', ')}`);
  void app
    .whenReady()
    .then(() => bootApp(state, windows, debugPort, onFail))
    .catch(onFail);
}
