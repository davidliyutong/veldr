// Desktop (Electron) implementation of HostPorts backed by window.desktopShell.
// Only files under renderer/src/host/desktop/ may reference DesktopShell / desktopShell.
import { openChannel } from '../transport';
import type {
  BrowserViewResult,
  DesktopPluginBridge,
  DesktopShell,
  HostMode,
  HubListSnapshot,
  PairOfferResult,
  PairSshResult,
  RemoteForwardListResult,
  RemoteForwardResult,
} from '@workspace/desktop-contract';
import { SPEECH_WS_PATH, type HostPorts } from '../ports';
import { readDesktopShell } from './bridge';

export { readDesktopShell } from './bridge';

const noop = () => {};
const EMPTY_MATERIALS: readonly string[] = Object.freeze([]);
const UNAVAILABLE_PROXY = { ok: false, error: 'unavailable' } as const;
const UNAVAILABLE_BROWSER: BrowserViewResult = { ok: false, error: 'unavailable' };
const EMPTY_HUBS: HubListSnapshot = { activeHubId: 'local', devicePubkey: '', hubs: [] };
const UNAVAILABLE_PAIR: PairSshResult = { ok: false, error: 'unavailable' };
const UNAVAILABLE_PAIR_OFFER: PairOfferResult = { ok: false, error: 'unavailable' };
const UNAVAILABLE_FORWARD: RemoteForwardResult = { ok: false, error: 'unavailable' };
const UNAVAILABLE_FORWARD_LIST: RemoteForwardListResult = {
  ok: false,
  available: false,
  rev: 0,
  forwards: [],
  error: 'unavailable',
};

/** Adapts an Electron preload DesktopShell bridge into domain-split HostPorts.
 * In `remote` mode, local-machine-only ports (fileDrop, folderQueue,
 * privacy) report unavailable while speech, native browser views,
 * identity profiles, and isolated VS Code views continue delegating cleanly. */
export function createDesktopHost(shell: Partial<DesktopShell> = {}): HostPorts {
  const modeOf = (): HostMode => (shell.mode === 'remote' ? 'remote' : 'local');
  const isLocal = () => modeOf() === 'local';
  // Electron's contextBridge clones returned objects across realms on every call;
  // memoize per HostPorts instance so desktopPlugin(id) is referentially stable.
  const pluginBridges = new Map<string, DesktopPluginBridge | undefined>();
  const plugin =
    typeof shell.plugin === 'function'
      ? (id: string) => {
          if (pluginBridges.has(id)) return pluginBridges.get(id);
          const bridge = shell.plugin!(id);
          pluginBridges.set(id, bridge);
          return bridge;
        }
      : undefined;

  return {
    get mode() {
      return modeOf();
    },

    menu: {
      get available() {
        return typeof shell.onCommand === 'function';
      },
      get canSetDisabled() {
        return typeof shell.setDisabledCommands === 'function';
      },
      onCommand(fn) {
        return typeof shell.onCommand === 'function' ? shell.onCommand(fn) : noop;
      },
      setDisabledCommands(commands) {
        shell.setDisabledCommands?.(commands);
      },
    },

    closeConfirm: {
      get available() {
        return typeof shell.onCloseRequest === 'function' && typeof shell.answerClose === 'function';
      },
      setUnsaved(count) {
        shell.setUnsaved?.(count);
      },
      onCloseRequest(fn) {
        return typeof shell.onCloseRequest === 'function' ? shell.onCloseRequest(fn) : noop;
      },
      answerClose(answer) {
        shell.answerClose?.(answer);
      },
    },

    window: {
      get detached() {
        return shell.detached === true;
      },
      get canOpenTab() {
        return typeof shell.windows?.openTab === 'function';
      },
      canZoom: true,
      get canSampleMetrics() {
        return typeof shell.metrics === 'function';
      },
      get canTrackPresence() {
        return typeof shell.windows?.onPresence === 'function';
      },
      get titlebar() {
        return shell.titlebar;
      },
      openTab(opts) {
        return shell.windows?.openTab?.(opts) ?? Promise.resolve('');
      },
      dock() {
        return shell.windows?.dock?.() ?? Promise.resolve(false);
      },
      isOverMain(screenX, screenY) {
        return shell.windows ? shell.windows.isOverMain(screenX, screenY) : Promise.resolve(false);
      },
      signalReady() {
        shell.windows?.ready?.();
      },
      metrics() {
        return typeof shell.metrics === 'function' ? shell.metrics() : Promise.resolve(undefined);
      },
      onPresence(fn) {
        return typeof shell.windows?.onPresence === 'function' ? shell.windows.onPresence(fn) : noop;
      },
    },

    notifications: {
      get available() {
        return Boolean(shell.notifications);
      },
      get canSetBadge() {
        return typeof shell.notifications?.setBadgeCount === 'function';
      },
      supported() {
        return shell.notifications ? shell.notifications.supported() : Promise.resolve(false);
      },
      show(opts) {
        return shell.notifications ? shell.notifications.show(opts) : Promise.resolve(false);
      },
      close(tag) {
        shell.notifications?.close(tag);
      },
      setBadgeCount(count) {
        shell.notifications?.setBadgeCount?.(count);
      },
      onClick(fn) {
        return shell.notifications ? shell.notifications.onClick(fn) : noop;
      },
    },

    material: {
      get available() {
        return Boolean(shell.materials?.some((id) => id !== 'opaque'));
      },
      get materials() {
        return shell.materials ?? EMPTY_MATERIALS;
      },
    },

    haptics: {
      get available() {
        return typeof shell.haptic === 'function';
      },
      tick() {
        shell.haptic?.();
      },
    },

    fileDrop: {
      get available() {
        return isLocal() && typeof shell.pathForFile === 'function';
      },
      pathForFile(file) {
        return isLocal() && typeof shell.pathForFile === 'function' ? shell.pathForFile(file) : '';
      },
    },

    folderQueue: {
      get available() {
        return isLocal() && typeof shell.onOpenFolders === 'function';
      },
      onOpenFolders(fn) {
        return isLocal() && typeof shell.onOpenFolders === 'function' ? shell.onOpenFolders(fn) : noop;
      },
    },

    privacy: {
      get available() {
        return isLocal() && Boolean(shell.privacy);
      },
      grant(request) {
        if (isLocal()) shell.privacy?.grant(request);
      },
      relaunch() {
        if (isLocal()) shell.privacy?.relaunch();
      },
    },

    vault: {
      get available() {
        return Boolean(shell.verifyUser);
      },
      get verifyUser() {
        return shell.verifyUser;
      },
    },

    speech: {
      available: true,
      target: 'local-hub',
      openSocket(path = SPEECH_WS_PATH) {
        // Desktop speech delegates to the local built-in hub through the shell's
        // hub channel bridge (desktopChannels / PortSocket).
        return openChannel(path);
      },
    },

    browser: {
      get available() {
        return Boolean(shell.browser);
      },
      get nativeView() {
        return typeof shell.browser?.create === 'function' && typeof shell.browser?.place === 'function';
      },
      get canTrackKeyUp() {
        return typeof shell.browser?.onKeyUp === 'function';
      },
      create(opts) {
        return shell.browser?.create ? shell.browser.create(opts) : Promise.resolve(UNAVAILABLE_BROWSER);
      },
      open(opts) {
        return shell.browser?.create ? shell.browser.create(opts) : Promise.resolve(UNAVAILABLE_BROWSER);
      },
      place(viewId, rect) {
        shell.browser?.place?.({ viewId, rect });
      },
      navigate(viewId, url) {
        return shell.browser?.navigate ? shell.browser.navigate({ viewId, url }) : Promise.resolve(UNAVAILABLE_BROWSER);
      },
      goBack(viewId) {
        shell.browser?.goBack?.(viewId);
      },
      goForward(viewId) {
        shell.browser?.goForward?.(viewId);
      },
      reload(viewId) {
        shell.browser?.reload?.(viewId);
      },
      stop(viewId) {
        shell.browser?.stop?.(viewId);
      },
      devtools(viewId) {
        return shell.browser?.devtools ? shell.browser.devtools(viewId) : Promise.resolve(false);
      },
      setShortcuts(shortcuts) {
        shell.browser?.setShortcuts?.(shortcuts);
      },
      destroy(viewId) {
        shell.browser?.destroy?.(viewId);
      },
      closePopup(viewId) {
        shell.browser?.closePopup?.(viewId);
      },
      focus(viewId) {
        shell.browser?.focus?.(viewId);
      },
      findInPage(args) {
        shell.browser?.findInPage?.(args);
      },
      stopFindInPage(viewId, action) {
        shell.browser?.stopFindInPage?.(action ? { viewId, action } : { viewId });
      },
      onKeyUp(fn) {
        return shell.browser?.onKeyUp ? shell.browser.onKeyUp(fn) : noop;
      },
      onNavState(fn) {
        return shell.browser?.onNavState ? shell.browser.onNavState(fn) : noop;
      },
      onPopupOpen(fn) {
        return shell.browser?.onPopupOpen ? shell.browser.onPopupOpen(fn) : noop;
      },
      onPopupClosed(fn) {
        return shell.browser?.onPopupClosed ? shell.browser.onPopupClosed(fn) : noop;
      },
      onViewFocus(fn) {
        return shell.browser?.onViewFocus ? shell.browser.onViewFocus(fn) : noop;
      },
      onShortcut(fn) {
        return shell.browser?.onShortcut ? shell.browser.onShortcut(fn) : noop;
      },
      onFoundInPage(fn) {
        return shell.browser?.onFoundInPage ? shell.browser.onFoundInPage(fn) : noop;
      },
      proxyRules() {
        return shell.browser?.proxyRules ? shell.browser.proxyRules() : Promise.resolve({ ok: false, rules: [] });
      },
      setProxyRule(rule) {
        return shell.browser?.setProxyRule ? shell.browser.setProxyRule(rule) : Promise.resolve(UNAVAILABLE_PROXY);
      },
      enableProxyRule(pattern, enabled) {
        return shell.browser?.enableProxyRule ? shell.browser.enableProxyRule({ pattern, enabled }) : Promise.resolve(UNAVAILABLE_PROXY);
      },
      removeProxyRule(pattern) {
        return shell.browser?.removeProxyRule ? shell.browser.removeProxyRule(pattern) : Promise.resolve(UNAVAILABLE_PROXY);
      },
      onProxyRulesChanged(fn) {
        return shell.browser?.onProxyRulesChanged ? shell.browser.onProxyRulesChanged(fn) : noop;
      },
    },

    profiles: {
      get available() {
        return Boolean(shell.profiles);
      },
      get canDeletePartition() {
        return typeof shell.profiles?.deletePartition === 'function';
      },
      deletePartition(profileId, removalId) {
        return shell.profiles?.deletePartition ? shell.profiles.deletePartition({ profileId, removalId }) : Promise.resolve(false);
      },
      get canClearData() {
        return typeof shell.profiles?.clearData === 'function';
      },
      clearData(target) {
        return shell.profiles?.clearData ? shell.profiles.clearData(target) : Promise.resolve(false);
      },
      catalog() {
        return shell.profiles ? shell.profiles.catalog() : Promise.resolve({ ok: false, error: 'unavailable' });
      },
      saveCatalog(request) {
        return shell.profiles ? shell.profiles.saveCatalog(request) : Promise.resolve({ ok: false, error: 'unavailable' });
      },
      onCatalogChanged(fn) {
        return shell.profiles?.onCatalogChanged ? shell.profiles.onCatalogChanged(fn) : noop;
      },
      appIcons() {
        return shell.profiles?.appIcons ? shell.profiles.appIcons() : Promise.resolve({ icons: [] });
      },
      onAppIcon(fn) {
        return shell.profiles?.onAppIcon ? shell.profiles.onAppIcon(fn) : noop;
      },
    },

    vscode: {
      get available() {
        return Boolean(shell.vscode);
      },
      open(opts) {
        return shell.vscode ? shell.vscode.open(opts) : Promise.resolve(false);
      },
      place(viewId, rect) {
        shell.vscode?.place({ viewId, rect });
      },
      destroy(viewId) {
        shell.vscode?.destroy(viewId);
      },
      focus(viewId) {
        shell.vscode?.focus(viewId);
      },
      onFocus(fn) {
        return shell.vscode ? shell.vscode.onFocus(fn) : noop;
      },
      onCrash(fn) {
        return shell.vscode?.onCrash ? shell.vscode.onCrash(fn) : noop;
      },
    },

    hubs: {
      get available() {
        return Boolean(shell.hubs);
      },
      list() {
        return shell.hubs ? shell.hubs.list() : Promise.resolve(EMPTY_HUBS);
      },
      pairSsh(args) {
        return shell.hubs ? shell.hubs.pairSsh(args) : Promise.resolve(UNAVAILABLE_PAIR);
      },
      cloud(args) {
        return shell.hubs?.cloud?.(args) ?? Promise.resolve({ phase: 'error' as const, error: 'unavailable' });
      },
      pairOffer(args) {
        return shell.hubs?.pairOffer ? shell.hubs.pairOffer(args) : Promise.resolve(UNAVAILABLE_PAIR_OFFER);
      },
      cancelPair() {
        return shell.hubs?.cancelPair ? shell.hubs.cancelPair() : Promise.resolve(false);
      },
      onPairProgress(fn) {
        return shell.hubs?.onPairProgress ? shell.hubs.onPairProgress(fn) : noop;
      },
      remove(hubId) {
        return shell.hubs ? shell.hubs.remove(hubId) : Promise.resolve(false);
      },
      switchWindowHub(hubId) {
        return shell.hubs ? shell.hubs.switchWindowHub(hubId) : Promise.resolve(false);
      },
      reconnect(hubId) {
        return shell.hubs ? shell.hubs.reconnect(hubId) : Promise.resolve(false);
      },
      setNotifications(hubId, enabled) {
        return shell.hubs ? shell.hubs.setNotifications({ hubId, enabled }) : Promise.resolve(false);
      },
      onStatus(fn) {
        return shell.hubs ? shell.hubs.onStatus(fn) : noop;
      },
    },

    downloads: {
      get available() {
        return Boolean(shell.downloads);
      },
      saved(ids) {
        return shell.downloads && ids.length ? shell.downloads.saved(ids) : Promise.resolve([]);
      },
      reveal(id) {
        return shell.downloads ? shell.downloads.reveal(id) : Promise.resolve('unknown' as const);
      },
      open(id) {
        return shell.downloads ? shell.downloads.open(id) : Promise.resolve('unknown' as const);
      },
      resume(id) {
        return shell.downloads?.resume ? shell.downloads.resume(id) : Promise.resolve('unknown' as const);
      },
    },

    forwards: {
      get available() {
        return !isLocal() && Boolean(shell.forwards);
      },
      open(args) {
        return !isLocal() && shell.forwards ? shell.forwards.open(args) : Promise.resolve(UNAVAILABLE_FORWARD);
      },
      set(args) {
        return !isLocal() && shell.forwards ? shell.forwards.set(args) : Promise.resolve(UNAVAILABLE_FORWARD);
      },
      stop(args) {
        return !isLocal() && shell.forwards ? shell.forwards.stop(args) : Promise.resolve(false);
      },
      disable(args) {
        return !isLocal() && shell.forwards ? shell.forwards.disable(args) : Promise.resolve(false);
      },
      list() {
        return !isLocal() && shell.forwards ? shell.forwards.list() : Promise.resolve(UNAVAILABLE_FORWARD_LIST);
      },
      onChanged(fn) {
        return !isLocal() && shell.forwards ? shell.forwards.onChanged(fn) : noop;
      },
    },

    plugin,
    diagnostics: {
      get available() {
        return Boolean(shell.diagnostics);
      },
      get canClear() {
        return typeof shell.diagnostics?.clear === 'function';
      },
      list() {
        return shell.diagnostics ? shell.diagnostics.list() : Promise.resolve([]);
      },
      clear() {
        return shell.diagnostics?.clear ? shell.diagnostics.clear() : Promise.resolve(false);
      },
      ...(shell.diagnostics?.onCleared ? { onCleared: shell.diagnostics.onCleared } : {}),
      onEntry(fn) {
        return shell.diagnostics ? shell.diagnostics.onEntry(fn) : noop;
      },
    },
  };
}

let cachedShell: DesktopShell | undefined;
let cachedHost: HostPorts | undefined;

/** Returns a cached desktop HostPorts for the active window.desktopShell, or
 * undefined when running outside the Electron desktop shell. Re-adapts
 * automatically if globalThis.desktopShell changes (e.g. in tests). */
export function currentDesktopHost(): HostPorts | undefined {
  const shell = readDesktopShell();
  if (!shell) {
    cachedShell = undefined;
    cachedHost = undefined;
    return undefined;
  }
  if (shell !== cachedShell || !cachedHost) {
    cachedShell = shell;
    cachedHost = createDesktopHost(shell);
  }
  return cachedHost;
}
