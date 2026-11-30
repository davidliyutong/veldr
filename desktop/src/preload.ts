// Preload of the main window and detached tab windows (sandboxed,
// context-isolated), in each of their frames. Every frame of the app's origin
// gets its channels to the hub (frames.ts); the top frame's page also gets the
// narrow desktopShell bridge derived from web/src/host/contract.ts
// (HOST_ENDPOINTS), filtered by window kind (main vs detached), hub mode
// (local vs remote), and OS platform.
import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import {
  CONTRACT_LIMITS,
  decodeEndpointParams,
  decodeEndpointResult,
  decodeNotificationOptions,
  decodeOpenTabOptions,
  endpointPermits,
  HOST_ENDPOINTS,
  type CallEndpointName,
  type DesktopShell,
  type DetachedDesktopShell,
  type EndpointParams,
  type EndpointResult,
  type EventEndpointName,
  type HostMode,
  type HostWindow,
} from '../../web/src/host/contract';
import { setUpFrame } from './frames';
import { materialsFor } from './material';
import { MAC_TITLEBAR_INSET, MAC_TITLEBAR_MIN_HEIGHT, MAC_TITLEBAR_TOP_SPACE } from './titlebar';

/** The system's version (sandboxed preloads have process.getSystemVersion). */
const systemVersion = (): string => (process as { getSystemVersion?: () => string }).getSystemVersion?.() ?? '';

/** Listens on a contract `event` endpoint, delivering only payloads that pass
 * its schema; returns a function that unsubscribes. */
function listenEndpoint<K extends EventEndpointName>(name: K, fn: (value: EndpointParams<K>) => void): () => void {
  const ep = HOST_ENDPOINTS[name];
  const listener = (_event: IpcRendererEvent, value: unknown) => {
    const decoded = decodeEndpointParams(name, value);
    if (decoded.ok) fn(decoded.value);
  };
  ipcRenderer.on(ep.channel, listener);
  return () => {
    ipcRenderer.removeListener(ep.channel, listener);
  };
}

/** Invokes a contract `call` endpoint with no arguments and decodes the reply
 * against its result schema, falling back to `ep.fallback` on error/mismatch. */
async function invokeVoid<K extends CallEndpointName>(name: K): Promise<EndpointResult<K>> {
  const ep = HOST_ENDPOINTS[name];
  try {
    const raw: unknown = await ipcRenderer.invoke(ep.channel);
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
    const raw: unknown = await ipcRenderer.invoke(ep.channel, arg);
    const decoded = decodeEndpointResult(name, raw);
    return decoded.ok ? decoded.value : (ep.fallback as EndpointResult<K>);
  } catch {
    return ep.fallback as EndpointResult<K>;
  }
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
      ipcRenderer.send(HOST_ENDPOINTS['menu.setDisabled'].channel, commands.filter(isString).slice(0, CONTRACT_LIMITS.maxDisabledCommands));
    }
  },
  setUnsaved(count: number) {
    if (Number.isInteger(count) && count >= 0) {
      ipcRenderer.send(HOST_ENDPOINTS['closeConfirm.setUnsaved'].channel, Math.min(count, CONTRACT_LIMITS.maxUnsavedCount));
    }
  },
  onCloseRequest: (fn: (reason?: 'close' | 'quit') => void) => listenEndpoint('closeConfirm.request', (reason) => fn(reason)),
  answerClose(answer: EndpointParams<'closeConfirm.answer'>) {
    const decoded = decodeEndpointParams('closeConfirm.answer', answer);
    if (decoded.ok) ipcRenderer.send(HOST_ENDPOINTS['closeConfirm.answer'].channel, decoded.value);
  },
  windows: {
    async openTab(opts: EndpointParams<'windows.openTab'>) {
      const valid = decodeOpenTabOptions(opts, false);
      if (!valid) return false;
      return await invokeWith('windows.openTab', valid);
    },
    focusMain() {
      ipcRenderer.send(HOST_ENDPOINTS['windows.focusMain'].channel);
    },
    async isOverMain(screenX: number, screenY: number) {
      const decoded = decodeEndpointParams('windows.isOverMain', { x: screenX, y: screenY });
      if (!decoded.ok) return false;
      return await invokeWith('windows.isOverMain', decoded.value);
    },
  },
  browser: {
    onOpen: (fn: (url: string) => void) => listenEndpoint('browser.open', fn),
    onKeyUp: (fn: (key: 'Meta' | 'Alt') => void) => listenEndpoint('browser.keyUp', fn),
  },
  metrics: () => invokeVoid('metrics.sample'),
  notifications: {
    supported: () => invokeVoid('notifications.supported'),
    async show(opts: EndpointParams<'notifications.show'>) {
      const valid = decodeNotificationOptions(opts, false);
      if (!valid) return false;
      return await invokeWith('notifications.show', valid);
    },
    close(tag: string) {
      const decoded = decodeEndpointParams('notifications.close', tag);
      if (decoded.ok) ipcRenderer.send(HOST_ENDPOINTS['notifications.close'].channel, decoded.value);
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
    async prove(nonce: string) {
      const decoded = decodeEndpointParams('vault.prove', nonce);
      if (!decoded.ok) return null;
      return await invokeWith('vault.prove', decoded.value);
    },
    canUnlock: () => invokeVoid('vault.canUnlock'),
    async unlock(nonce: string) {
      const decoded = decodeEndpointParams('vault.unlock', nonce);
      if (!decoded.ok) return null;
      return await invokeWith('vault.unlock', decoded.value);
    },
    async enroll(nonce: string) {
      const decoded = decodeEndpointParams('vault.enroll', nonce);
      if (!decoded.ok) return null;
      return await invokeWith('vault.enroll', decoded.value);
    },
  },
};

export type { DetachedDesktopShell };

/** The bridge of a system (process.platform, process.getSystemVersion()) for a
 * window kind (`detached`) and hub mode (`local` | `remote`): each capability is
 * exposed only when its contract endpoint permits that window, mode, and OS. */
export function desktopShellFor(platform: string, detached?: false, version?: string, mode?: HostMode): DesktopShell;
export function desktopShellFor(platform: string, detached: true, version?: string, mode?: HostMode): DetachedDesktopShell;
export function desktopShellFor(
  platform: string,
  detached?: boolean,
  version?: string,
  mode?: HostMode,
): DesktopShell | DetachedDesktopShell;
export function desktopShellFor(
  platform: string,
  detached = false,
  version = systemVersion(),
  mode: HostMode = 'local',
): DesktopShell | DetachedDesktopShell {
  const materials = Object.freeze(materialsFor(platform, version));
  const win: HostWindow = detached ? 'detached' : 'main';
  const permits = (name: keyof typeof HOST_ENDPOINTS) => endpointPermits(HOST_ENDPOINTS[name], win, mode, platform);

  if (detached) {
    return {
      detached: true,
      mode,
      onCommand: shared.onCommand,
      pathForFile: mode === 'local' ? shared.pathForFile : () => '',
      setUnsaved: shared.setUnsaved,
      onCloseRequest: shared.onCloseRequest,
      answerClose: shared.answerClose,
      windows: shared.windows,
      browser: shared.browser,
      materials,
    };
  }

  return {
    mode,
    onCommand: shared.onCommand,
    pathForFile: mode === 'local' ? shared.pathForFile : () => '',
    ...(permits('folderQueue.open') && { onOpenFolders: shared.onOpenFolders }),
    setDisabledCommands: shared.setDisabledCommands,
    setUnsaved: shared.setUnsaved,
    onCloseRequest: shared.onCloseRequest,
    answerClose: shared.answerClose,
    windows: shared.windows,
    browser: shared.browser,
    metrics: shared.metrics,
    notifications: shared.notifications,
    verifyUser: shared.verifyUser,
    materials,
    ...(permits('fullDiskAccess.open') && {
      privacy: {
        openFullDiskAccess: () => ipcRenderer.send(HOST_ENDPOINTS['fullDiskAccess.open'].channel),
        revealTerminalCore: () => ipcRenderer.send(HOST_ENDPOINTS['fullDiskAccess.revealTerminalCore'].channel),
        relaunch: () => ipcRenderer.send(HOST_ENDPOINTS['fullDiskAccess.relaunch'].channel),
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

// The shell's bridge is the app window's top frame's, not its subframes' (VS
// Code's among them).
const isDetachedPage = location.pathname === '/window/tab' || location.pathname === '/window/tab/';
if (setUpFrame({ origin: self.origin, pathname: location.pathname }) && window.top === window)
  contextBridge.exposeInMainWorld('desktopShell', desktopShellFor(process.platform, isDetachedPage));
