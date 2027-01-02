// Electron also runs this preload in inherited blank pages. Only the
// opener has IPC authority. Its child-specific adapters route through
// the opener's channels, with a token checked in the main process.
import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import {
  CONTRACT_LIMITS,
  decodeEndpointParams,
  decodeEndpointResult,
  decodeNotificationOptions,
  decodeOpenTabOptions,
  decodeSpecParams,
  decodeSpecResult,
  endpointPermits,
  HOST_ENDPOINTS,
  type CallEndpointName,
  type CloseReason,
  type DesktopPluginBridge,
  type DesktopShell,
  type DetachedDesktopShell,
  type EndpointParams,
  type EndpointResult,
  type EndpointSpec,
  type EventEndpointName,
  type HostMode,
  type HostWindow,
  type PluginEndpointRegistry,
  type SendEndpointName,
} from '@workspace/desktop-contract';
import { setUpFrame } from './frames';
import { materialsFor } from './material';
import { APP_ORIGIN, isRemoteHubOrigin } from './origin';
import { builtinDesktopPluginEndpoints } from './pluginEndpoints';
import { MAC_TITLEBAR_INSET, MAC_TITLEBAR_MIN_HEIGHT, MAC_TITLEBAR_TOP_SPACE } from './titlebar';

/** The system's version (sandboxed preloads have process.getSystemVersion). */
const systemVersion = (): string => (process as { getSystemVersion?: () => string }).getSystemVersion?.() ?? '';

function bridgeFor(id?: string) {
  let request: string | undefined;
  const target = () => (id ? [{ id, request }] : []);
  /** Listens on a contract `event` endpoint, delivering only payloads that pass
   * its schema; returns a function that unsubscribes. */
  function listenEndpoint<K extends EventEndpointName>(name: K, fn: (value: EndpointParams<K>) => void): () => void {
    const ep = HOST_ENDPOINTS[name];
    const listener = (_event: IpcRendererEvent, value: unknown, owner?: string, closeId?: string) => {
      if (owner !== id) return;
      const decoded = decodeEndpointParams(name, value);
      if (!decoded.ok) return;
      if (name === 'closeConfirm.request') request = closeId;
      fn(decoded.value);
    };
    ipcRenderer.on(ep.channel, listener);
    return () => {
      ipcRenderer.removeListener(ep.channel, listener);
    };
  }

  /** Sends a validated argument on a contract `send` endpoint; drops invalid payloads. */
  function sendValidated<K extends SendEndpointName>(name: K, arg: EndpointParams<K>): void {
    const decoded = decodeEndpointParams(name, arg);
    if (decoded.ok) ipcRenderer.send(HOST_ENDPOINTS[name].channel, decoded.value, ...target());
  }

  /** Invokes a contract `call` endpoint with no arguments and decodes the reply
   * against its result schema, falling back to `ep.fallback` on error/mismatch. */
  async function invokeVoid<K extends CallEndpointName>(name: K): Promise<EndpointResult<K>> {
    const ep = HOST_ENDPOINTS[name];
    try {
      const raw: unknown = await ipcRenderer.invoke(ep.channel, ...(id ? [undefined, ...target()] : []));
      const decoded = decodeEndpointResult(name, raw);
      return decoded.ok ? decoded.value : (ep.fallback as EndpointResult<K>);
    } catch {
      return ep.fallback as EndpointResult<K>;
    }
  }

  /** Invokes a contract `call` endpoint with one validated argument and decodes
   * the reply against its result schema, falling back on error/mismatch. */
  async function invokeWith<K extends CallEndpointName>(name: K, arg: EndpointParams<K>): Promise<EndpointResult<K>> {
    const ep = HOST_ENDPOINTS[name];
    try {
      const raw: unknown = await ipcRenderer.invoke(ep.channel, arg, ...target());
      const decoded = decodeEndpointResult(name, raw);
      return decoded.ok ? decoded.value : (ep.fallback as EndpointResult<K>);
    } catch {
      return ep.fallback as EndpointResult<K>;
    }
  }

  /** Validates arg before invoking a contract `call` endpoint, returning fallback on invalid input. */
  async function invokeValidated<K extends CallEndpointName>(name: K, arg: EndpointParams<K>): Promise<EndpointResult<K>> {
    const ep = HOST_ENDPOINTS[name];
    const decoded = decodeEndpointParams(name, arg);
    if (!decoded.ok) return ep.fallback as EndpointResult<K>;
    return await invokeWith(name, decoded.value);
  }

  /** Validates params and result for any contract `call` endpoint spec (used by plugin bridges). */
  async function invokeSpecValidated(ep: EndpointSpec<unknown, unknown>, arg: unknown): Promise<unknown> {
    const decoded = decodeSpecParams(ep, arg);
    if (!decoded.ok) return ep.fallback;
    try {
      const raw: unknown =
        ep.params.type === 'void' && !id
          ? await ipcRenderer.invoke(ep.channel)
          : await ipcRenderer.invoke(ep.channel, decoded.value, ...target());
      const result = decodeSpecResult(ep, raw);
      return result.ok ? result.value : ep.fallback;
    } catch {
      return ep.fallback;
    }
  }

  /** Validates params for any contract `send` endpoint spec; drops invalid payloads. */
  function sendSpecValidated(ep: EndpointSpec<unknown, unknown>, arg: unknown): void {
    const decoded = decodeSpecParams(ep, arg);
    if (!decoded.ok) return;
    if (ep.params.type === 'void' && !id) ipcRenderer.send(ep.channel);
    else ipcRenderer.send(ep.channel, decoded.value, ...target());
  }

  /** Builds a memoized plugin-scoped IPC accessor exposing only endpoints of
   * `pluginId` that are permitted for this window, hub mode, and OS platform. */
  function pluginAccessorFor(
    win: HostWindow,
    mode: HostMode,
    platform: string,
    registry: PluginEndpointRegistry,
  ): (id: string) => DesktopPluginBridge | undefined {
    const cache = new Map<string, DesktopPluginBridge | undefined>();
    return (id: string) => {
      if (typeof id !== 'string') return undefined;
      if (cache.has(id)) return cache.get(id);
      const table = Object.hasOwn(registry, id) ? registry[id] : undefined;
      if (!table) {
        cache.set(id, undefined);
        return undefined;
      }
      const permitted = new Map<string, EndpointSpec<unknown, unknown>>();
      for (const [name, ep] of Object.entries(table)) {
        if ((ep.kind === 'call' || ep.kind === 'send') && endpointPermits(ep, win, mode, platform)) {
          permitted.set(name, ep);
        }
      }
      const bridge: DesktopPluginBridge | undefined =
        permitted.size > 0
          ? {
              async call(name: string, params?: unknown) {
                const ep = typeof name === 'string' ? permitted.get(name) : undefined;
                if (!ep || ep.kind !== 'call') return undefined;
                return await invokeSpecValidated(ep, params);
              },
              send(name: string, params?: unknown) {
                const ep = typeof name === 'string' ? permitted.get(name) : undefined;
                if (!ep || ep.kind !== 'send') return;
                sendSpecValidated(ep, params);
              },
            }
          : undefined;
      cache.set(id, bridge);
      return bridge;
    };
  }

  const isString = (v: unknown): v is string => typeof v === 'string';

  const shared = {
    onCommand: (fn: (command: string) => void) => listenEndpoint('menu.command', fn),
    pathForFile(file: File): string {
      // Only a File backed by a file on disk has a path; anything else throws.
      try {
        return webUtils.getPathForFile(file);
      } catch {
        return '';
      }
    },
    onOpenFolders(fn: (opened: EndpointParams<'folderQueue.open'>) => void) {
      const off = listenEndpoint('folderQueue.open', fn);
      ipcRenderer.send(HOST_ENDPOINTS['folderQueue.wanted'].channel, true);
      return () => {
        off();
        ipcRenderer.send(HOST_ENDPOINTS['folderQueue.wanted'].channel, false);
      };
    },
    setDisabledCommands(commands: string[]) {
      // Strings only; the shell checks them against its menu's commands.
      if (Array.isArray(commands)) {
        ipcRenderer.send(
          HOST_ENDPOINTS['menu.setDisabled'].channel,
          commands.filter(isString).slice(0, CONTRACT_LIMITS.maxDisabledCommands),
          ...target(),
        );
      }
    },
    setUnsaved(count: number) {
      if (Number.isInteger(count) && count >= 0) {
        ipcRenderer.send(HOST_ENDPOINTS['closeConfirm.setUnsaved'].channel, Math.min(count, CONTRACT_LIMITS.maxUnsavedCount));
      }
    },
    onCloseRequest: (fn: (reason?: CloseReason) => void) => listenEndpoint('closeConfirm.request', (reason) => fn(reason)),
    answerClose(answer: EndpointParams<'closeConfirm.answer'>) {
      sendValidated('closeConfirm.answer', answer);
      request = undefined;
    },
    windows: {
      async openTab(opts: EndpointParams<'windows.openTab'>) {
        const valid = decodeOpenTabOptions(opts, false);
        if (!valid) return '';
        return await invokeWith('windows.openTab', valid);
      },
      dock: () => invokeVoid('windows.dock'),
      async isOverMain(screenX: number, screenY: number) {
        return await invokeValidated('windows.isOverMain', { x: screenX, y: screenY });
      },
      ready() {
        if (id) ipcRenderer.send(HOST_ENDPOINTS['windows.ready'].channel, undefined, ...target());
        else ipcRenderer.send(HOST_ENDPOINTS['windows.ready'].channel);
      },
      onPresence(fn: (state: EndpointParams<'presence.state'>) => void) {
        const off = listenEndpoint('presence.state', fn);
        ipcRenderer.send(HOST_ENDPOINTS['presence.query'].channel);
        return off;
      },
    },
    browser: {
      onKeyUp: (fn: (key: 'Meta' | 'Alt') => void) => listenEndpoint('browser.keyUp', fn),
      create: (opts: EndpointParams<'browser.create'>) => invokeValidated('browser.create', opts),
      place: (args: EndpointParams<'browser.place'>) => sendValidated('browser.place', args),
      navigate: (args: EndpointParams<'browser.navigate'>) => invokeValidated('browser.navigate', args),
      goBack: (viewId: string) => sendValidated('browser.goBack', viewId),
      goForward: (viewId: string) => sendValidated('browser.goForward', viewId),
      reload: (viewId: string) => sendValidated('browser.reload', viewId),
      stop: (viewId: string) => sendValidated('browser.stop', viewId),
      devtools: (viewId: string) => invokeValidated('browser.devtools', viewId),
      setShortcuts: (shortcuts: string[]) => sendValidated('browser.setShortcuts', shortcuts),
      destroy: (viewId: string) => sendValidated('browser.destroy', viewId),
      closePopup: (viewId: string) => sendValidated('browser.closePopup', viewId),
      focus: (viewId: string) => sendValidated('browser.focus', viewId),
      onNavState: (fn: (state: EndpointParams<'browser.navState'>) => void) => listenEndpoint('browser.navState', fn),
      onPopupOpen: (fn: (popup: EndpointParams<'browser.popupOpen'>) => void) => listenEndpoint('browser.popupOpen', fn),
      onPopupClosed: (fn: (closed: EndpointParams<'browser.popupClosed'>) => void) => listenEndpoint('browser.popupClosed', fn),
      onViewFocus: (fn: (focus: EndpointParams<'browser.viewFocus'>) => void) => listenEndpoint('browser.viewFocus', fn),
      onShortcut: (fn: (shortcut: EndpointParams<'browser.shortcut'>) => void) => listenEndpoint('browser.shortcut', fn),
      findInPage: (args: EndpointParams<'browser.findInPage'>) => sendValidated('browser.findInPage', args),
      stopFindInPage: (args: EndpointParams<'browser.stopFindInPage'>) => sendValidated('browser.stopFindInPage', args),
      onFoundInPage: (fn: (result: EndpointParams<'browser.foundInPage'>) => void) => listenEndpoint('browser.foundInPage', fn),
      proxyRules: () => invokeVoid('browser.proxyRules'),
      setProxyRule: (rule: EndpointParams<'browser.setProxyRule'>) => invokeValidated('browser.setProxyRule', rule),
      enableProxyRule: (args: EndpointParams<'browser.enableProxyRule'>) => invokeValidated('browser.enableProxyRule', args),
      removeProxyRule: (pattern: string) => invokeValidated('browser.removeProxyRule', pattern),
      onProxyRulesChanged: (fn: () => void) => listenEndpoint('browser.proxyRulesChanged', fn),
    },
    profilesMain: {
      deletePartition: (receipt: { profileId: string; removalId: string }) => invokeValidated('profiles.deletePartition', receipt),
      clearData: (target: EndpointParams<'profiles.clearData'>) => invokeValidated('profiles.clearData', target),
      catalog: () => invokeVoid('profiles.catalog'),
      saveCatalog: (request: EndpointParams<'profiles.saveCatalog'>) => invokeValidated('profiles.saveCatalog', request),
      onCatalogChanged: (fn: (rev: number) => void) => listenEndpoint('profiles.catalogChanged', fn),
      appIcons: () => invokeVoid('profiles.appIcons'),
      onAppIcon: (fn: (update: EndpointParams<'profiles.appIcon'>) => void) => listenEndpoint('profiles.appIcon', fn),
    },
    profilesDetached: {
      catalog: () => invokeVoid('profiles.catalog'),
      saveCatalog: (request: EndpointParams<'profiles.saveCatalog'>) => invokeValidated('profiles.saveCatalog', request),
      onCatalogChanged: (fn: (rev: number) => void) => listenEndpoint('profiles.catalogChanged', fn),
      appIcons: () => invokeVoid('profiles.appIcons'),
      onAppIcon: (fn: (update: EndpointParams<'profiles.appIcon'>) => void) => listenEndpoint('profiles.appIcon', fn),
    },
    vscode: {
      open: (opts: EndpointParams<'vscode.open'>) => invokeValidated('vscode.open', opts),
      place: (args: EndpointParams<'vscode.place'>) => sendValidated('vscode.place', args),
      destroy: (viewId: string) => sendValidated('vscode.destroy', viewId),
      focus: (viewId: string) => sendValidated('vscode.focus', viewId),
      onFocus: (fn: (focus: EndpointParams<'vscode.viewFocus'>) => void) => listenEndpoint('vscode.viewFocus', fn),
      onCrash: (fn: (crash: EndpointParams<'vscode.viewCrash'>) => void) => listenEndpoint('vscode.viewCrash', fn),
    },
    metrics: () => invokeVoid('metrics.sample'),
    pluginProcesses: () => invokeVoid('extensions.processes'),
    notifications: {
      supported: () => invokeVoid('notifications.supported'),
      async show(opts: EndpointParams<'notifications.show'>) {
        const valid = decodeNotificationOptions(opts, false);
        if (!valid) return false;
        return await invokeWith('notifications.show', valid);
      },
      close(tag: string) {
        sendValidated('notifications.close', tag);
      },
      setBadgeCount(count: number) {
        if (typeof count === 'number' && Number.isInteger(count) && count >= 0) {
          ipcRenderer.send(HOST_ENDPOINTS['notifications.setBadgeCount'].channel, Math.min(count, CONTRACT_LIMITS.maxBadgeCount));
        }
      },
      onClick(fn: (target: EndpointParams<'notifications.click'>) => void) {
        const off = listenEndpoint('notifications.click', fn);
        ipcRenderer.send(HOST_ENDPOINTS['notifications.clickWanted'].channel, true);
        return () => {
          off();
          ipcRenderer.send(HOST_ENDPOINTS['notifications.clickWanted'].channel, false);
        };
      },
    },
    verifyUser: {
      available: () => invokeVoid('vault.available'),
      prove: (nonce: string) => invokeValidated('vault.prove', nonce),
      canUnlock: () => invokeVoid('vault.canUnlock'),
      unlock: (nonce: string) => invokeValidated('vault.unlock', nonce),
      enroll: (nonce: string) => invokeValidated('vault.enroll', nonce),
    },
    hubs: {
      list: () => invokeVoid('hubs.list'),
      pairSsh: (args: EndpointParams<'hubs.pairSsh'>) => invokeValidated('hubs.pairSsh', args),
      cloud: (args: EndpointParams<'hubs.cloud'>) => invokeValidated('hubs.cloud', args),
      pairOffer: (args: EndpointParams<'hubs.pairOffer'>) => invokeValidated('hubs.pairOffer', args),
      cancelPair: () => invokeVoid('hubs.cancelPair'),
      onPairProgress: (fn: (p: EndpointParams<'hubs.pairProgress'>) => void) => listenEndpoint('hubs.pairProgress', fn),
      remove: (hubId: string) => invokeValidated('hubs.remove', hubId),
      switchWindowHub: (hubId: string) => invokeValidated('hubs.switchWindowHub', hubId),
      reconnect: (hubId: string) => invokeValidated('hubs.reconnect', hubId),
      setNotifications: (args: EndpointParams<'hubs.setNotifications'>) => invokeValidated('hubs.setNotifications', args),
      onStatus: (fn: (ev: EndpointParams<'hubs.status'>) => void) => listenEndpoint('hubs.status', fn),
    },
    downloads: {
      saved: (ids: string[]) => invokeValidated('downloads.saved', ids),
      reveal: (id: string) => invokeValidated('downloads.reveal', id),
      open: (id: string) => invokeValidated('downloads.open', id),
      resume: (id: string) => invokeValidated('downloads.resume', id),
    },
    diagnosticsMain: {
      list: () => invokeVoid('diagnostics.list'),
      clear: () => invokeVoid('diagnostics.clear'),
      onCleared: (fn: (through: number) => void) => listenEndpoint('diagnostics.cleared', fn),
      onEntry: (fn: (entry: EndpointParams<'diagnostics.entry'>) => void) => listenEndpoint('diagnostics.entry', fn),
    },
    diagnosticsDetached: {
      list: () => invokeVoid('diagnostics.list'),
      onCleared: (fn: (through: number) => void) => listenEndpoint('diagnostics.cleared', fn),
      onEntry: (fn: (entry: EndpointParams<'diagnostics.entry'>) => void) => listenEndpoint('diagnostics.entry', fn),
    },
    forwards: {
      open: (args: EndpointParams<'forwards.open'>) => invokeValidated('forwards.open', args),
      set: (args: EndpointParams<'forwards.set'>) => invokeValidated('forwards.set', args),
      stop: (args: EndpointParams<'forwards.stop'>) => invokeValidated('forwards.stop', args),
      disable: (args: EndpointParams<'forwards.disable'>) => invokeValidated('forwards.disable', args),
      list: () => invokeVoid('forwards.list'),
      onChanged: (fn: (ev: EndpointParams<'forwards.changed'>) => void) => listenEndpoint('forwards.changed', fn),
    },
  };

  return { shared, pluginAccessorFor, sendValidated, listenEndpoint };
}
export type { DetachedDesktopShell };

/** The bridge of a system (process.platform, process.getSystemVersion()) for a
 * window kind (`detached`) and hub mode (`local` | `remote`): each capability is
 * exposed only when its contract endpoint permits that window, mode, and OS. */
export function desktopShellFor(
  platform: string,
  detached?: false,
  version?: string,
  mode?: HostMode,
  pluginEndpoints?: PluginEndpointRegistry,
): DesktopShell;
export function desktopShellFor(
  platform: string,
  detached: string,
  version?: string,
  mode?: HostMode,
  pluginEndpoints?: PluginEndpointRegistry,
): DetachedDesktopShell;
export function desktopShellFor(
  platform: string,
  detached: false | string = false,
  version = systemVersion(),
  mode: HostMode = 'local',
  pluginEndpoints: PluginEndpointRegistry = builtinDesktopPluginEndpoints,
): DesktopShell | DetachedDesktopShell {
  const { shared, pluginAccessorFor, sendValidated, listenEndpoint } = bridgeFor(typeof detached === 'string' ? detached : undefined);
  const materials = Object.freeze(materialsFor(platform, version));
  const win: HostWindow = detached ? 'detached' : 'main';
  const permits = (name: keyof typeof HOST_ENDPOINTS) => endpointPermits(HOST_ENDPOINTS[name], win, mode, platform);
  const plugin = pluginAccessorFor(win, mode, platform, pluginEndpoints);

  if (detached) {
    return {
      detached: true,
      mode,
      onCommand: shared.onCommand,
      setDisabledCommands: shared.setDisabledCommands,
      pathForFile: mode === 'local' ? shared.pathForFile : () => '',
      onCloseRequest: shared.onCloseRequest,
      answerClose: shared.answerClose,
      windows: { dock: shared.windows.dock, isOverMain: shared.windows.isOverMain, ready: shared.windows.ready },
      browser: shared.browser,
      profiles: shared.profilesDetached,
      vscode: shared.vscode,
      ...(permits('forwards.list') && { forwards: shared.forwards }),
      downloads: shared.downloads,
      plugin,
      diagnostics: shared.diagnosticsDetached,
      materials,
    } satisfies DetachedDesktopShell;
  }

  return {
    mode,
    pluginProcesses: shared.pluginProcesses,
    openExtension: (id: string, digest?: string) => {
      const ticket = crypto.randomUUID().replaceAll('-', '');
      sendValidated('extensions.open', { id, ticket, ...(digest !== undefined && { digest }) });
      return ticket;
    },
    onCommand: shared.onCommand,
    pathForFile: mode === 'local' ? shared.pathForFile : () => '',
    ...(permits('folderQueue.open') && { onOpenFolders: shared.onOpenFolders }),
    setDisabledCommands: shared.setDisabledCommands,
    setUnsaved: shared.setUnsaved,
    onCloseRequest: shared.onCloseRequest,
    answerClose: shared.answerClose,
    windows: {
      ...shared.windows,
      auxiliary: (token: string) => desktopShellFor(platform, 'detached:' + token, version, mode, pluginEndpoints),
    },
    browser: shared.browser,
    profiles: shared.profilesMain,
    vscode: shared.vscode,
    ...(permits('hubs.list') && { hubs: shared.hubs }),
    ...(permits('forwards.list') && { forwards: shared.forwards }),
    downloads: shared.downloads,
    plugin,
    diagnostics: shared.diagnosticsMain,
    metrics: shared.metrics,
    notifications: shared.notifications,
    verifyUser: shared.verifyUser,
    materials,
    ...(permits('privacy.grant') && {
      privacy: {
        grant: (request) => sendValidated('privacy.grant', request),
        relaunch: () => ipcRenderer.send(HOST_ENDPOINTS['privacy.relaunch'].channel),
      },
    }),
    ...(permits('haptics.tick') && {
      haptic: () => ipcRenderer.send(HOST_ENDPOINTS['haptics.tick'].channel),
    }),
    ...(permits('titlebar.fullScreen') && {
      titlebar: {
        kind: 'mac',
        inset: MAC_TITLEBAR_INSET,
        minHeight: MAC_TITLEBAR_MIN_HEIGHT,
        topSpace: MAC_TITLEBAR_TOP_SPACE,
        onFullScreen(fn) {
          const off = listenEndpoint('titlebar.fullScreen', fn);
          ipcRenderer.send(HOST_ENDPOINTS['titlebar.fullScreenQuery'].channel);
          return off;
        },
      },
    }),
  };
}

/** Wires the frame channels and top-level desktopShell bridge.
 * Inherited `about:blank` auxiliary popups (detached tab portals) return early
 * so preload does not needlessly initialize channels or desktopShell; the opener
 * routes their IPC through `desktopShell.windows.auxiliary(token)`. */
export function initPreload(
  where: { origin: string; pathname: string } = { origin: self.origin, pathname: location.pathname },
  isTop: boolean = window.top === window,
): boolean {
  if (where.pathname === 'blank') return false;
  const isLocalApp = where.origin === APP_ORIGIN;
  const isRemoteApp = !isLocalApp && isRemoteHubOrigin(where.origin);
  if (!setUpFrame(where) || !(isLocalApp || isRemoteApp) || !isTop) return false;
  ipcRenderer.on(HOST_ENDPOINTS['extensions.port'].channel, (event: IpcRendererEvent, ticket: unknown) => {
    const result = decodeEndpointParams('extensions.port', ticket);
    if (!result.ok) return;
    const port = event.ports[0];
    window.postMessage({ extensionPort: result.value }, where.origin, port ? [port] : []);
  });
  contextBridge.exposeInMainWorld('desktopShell', desktopShellFor(process.platform, false, undefined, isRemoteApp ? 'remote' : 'local'));
  return true;
}

// The shell's bridge is the app window's top frame's (exact APP_ORIGIN or a
// remote hub origin `https://<hubId>.hub.<slug>.localhost`), never its
// subframes', isolated VS Code views', or inherited `about:blank` auxiliary popups.
if (location.pathname !== 'blank') {
  initPreload();
}
