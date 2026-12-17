// General desktop shell plugin host: exposes only shared shell capabilities
// (launch arguments, contract-validated IPC, diagnostics, window/hub state,
// localization, capture, remote session liveness and lifecycle events).
import type { BrowserWindow, MessageBoxOptions, MessageBoxReturnValue } from 'electron';
import type { CapturePlan, EndpointSpecTable, PluginEndpointRegistry } from '@workspace/desktop-contract';
import { translateCatalog, translateShell, type Locale, type ShellKey } from '@workspace/desktop-contract/shell';
import type { PluginIpcRegistrar } from './ipcContract';
import { builtinDesktopPluginEndpoints } from './pluginEndpoints';
import type { RemoteSessionProvider } from './remoteRouter';

export type DesktopPluginIpc<T extends EndpointSpecTable = EndpointSpecTable> = PluginIpcRegistrar<T>;

export type PluginLocaleCatalog<K extends string> = {
  readonly en: Readonly<Record<K, string>>;
  readonly 'zh-CN': Readonly<Record<K, string>>;
};

export type DesktopPowerEvent = 'lock-screen' | 'suspend';

export interface DesktopPluginHost {
  readonly args: readonly string[];
  /** Returns this plugin's IPC registrar, typed by its own endpoint table and
   * restricted at runtime to endpoints declared for this plugin's id. */
  ipc<T extends EndpointSpecTable>(endpoints: T): DesktopPluginIpc<T>;
  audit(channel: string, message: string): void;
  mainWindow(): BrowserWindow | undefined;
  mainHubId(): string;
  isSwitchingMainWindow(): boolean;
  isQuitting(): boolean;
  /** Binds a plugin-owned native shell message catalog to the shell's live locale. */
  localize<K extends string>(catalog: PluginLocaleCatalog<K>): (key: K, vars?: Record<string, string | number>) => string;
  /** Translates a shared core shell key (e.g. `dialog.cancel`). */
  translateCore(key: ShellKey, vars?: Record<string, string | number>): string;
  captureWindow(win: BrowserWindow, plan: CapturePlan): Promise<string | undefined>;
  showMessageBox(win: BrowserWindow, options: MessageBoxOptions): Promise<MessageBoxReturnValue>;
  remoteSessionAlive(hubId: string): (() => boolean) | undefined;
  onQuit(listener: () => void): () => void;
  onMainWindowClosing(listener: (win: BrowserWindow) => void): () => void;
  onMainHubSwitch(listener: (targetHubId: string) => void): () => void;
  onRemoteHubEnd(listener: (hubId: string) => void): () => void;
  onPowerEvent(listener: (event: DesktopPowerEvent) => void): () => void;
}

export interface DesktopPlugin {
  readonly id: string;
  install(host: DesktopPluginHost): (() => void) | void;
}

export interface DesktopPluginHostDeps {
  readonly args: readonly string[];
  ipcForPlugin(pluginId: string): DesktopPluginIpc;
  /** Registry of declared plugin endpoint tables; defaults to the generated
   * `builtinDesktopPluginEndpoints` catalog. */
  readonly pluginEndpoints?: PluginEndpointRegistry;
  audit(channel: string, message: string): void;
  mainWindow(): BrowserWindow | undefined;
  mainHubId(): string;
  isSwitchingMainWindow(): boolean;
  isQuitting(): boolean;
  locale(): Locale;
  captureWindow(win: BrowserWindow, plan: CapturePlan): Promise<string | undefined>;
  showMessageBox(win: BrowserWindow, options: MessageBoxOptions): Promise<MessageBoxReturnValue>;
  remoteSessionAlive(hubId: string): (() => boolean) | undefined;
}

export interface DesktopPluginController {
  install(plugin: DesktopPlugin): void;
  installAll(plugins: readonly DesktopPlugin[]): void;
  emitMainWindowClosing(win: BrowserWindow): void;
  emitMainHubSwitch(targetHubId: string): void;
  emitRemoteHubEnd(hubId: string): void;
  emitPowerEvent(event: DesktopPowerEvent): void;
  dispose(): void;
}

// Binds a check to the current encrypted normal remote session for a hub, even
// if a later session reconnects to the same hub with the same account.
export function bindRemoteSession(hubId: string, sessions: RemoteSessionProvider): (() => boolean) | undefined {
  const { state, session: peer } = sessions.snapshot(hubId);
  if (state !== 'connected' || !peer.encrypted || peer.mode !== 'normal' || !peer.handshakeHash) return undefined;
  return () => {
    const snap = sessions.snapshot(hubId);
    return snap.state === 'connected' && snap.session === peer;
  };
}

export function createDesktopPluginHost(deps: DesktopPluginHostDeps): DesktopPluginController {
  const pluginEndpoints = deps.pluginEndpoints ?? builtinDesktopPluginEndpoints;
  const installed = new Set<string>();
  const cleanups: Array<() => void> = [];
  const quitListeners = new Set<() => void>();
  const mainWindowClosingListeners = new Set<(win: BrowserWindow) => void>();
  const mainHubSwitchListeners = new Set<(targetHubId: string) => void>();
  const remoteHubEndListeners = new Set<(hubId: string) => void>();
  const powerListeners = new Set<(event: DesktopPowerEvent) => void>();
  let disposed = false;

  const subscribe = <T extends (...args: never[]) => void>(set: Set<T>, listener: T): (() => void) => {
    if (disposed) return () => {};
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  };

  const baseHost: Omit<DesktopPluginHost, 'ipc'> = {
    args: deps.args,
    audit: deps.audit,
    mainWindow: deps.mainWindow,
    mainHubId: deps.mainHubId,
    isSwitchingMainWindow: deps.isSwitchingMainWindow,
    isQuitting: deps.isQuitting,
    localize: (catalog) => (key, vars) => translateCatalog(deps.locale(), catalog, key, vars),
    translateCore: (key, vars) => translateShell(deps.locale(), key, vars),
    captureWindow: deps.captureWindow,
    showMessageBox: deps.showMessageBox,
    remoteSessionAlive: deps.remoteSessionAlive,
    onQuit: (listener) => subscribe(quitListeners, listener),
    onMainWindowClosing: (listener) => subscribe(mainWindowClosingListeners, listener),
    onMainHubSwitch: (listener) => subscribe(mainHubSwitchListeners, listener),
    onRemoteHubEnd: (listener) => subscribe(remoteHubEndListeners, listener),
    onPowerEvent: (listener) => subscribe(powerListeners, listener),
  };

  return {
    install(plugin) {
      if (disposed) throw new Error(`cannot install desktop plugin '${plugin.id}' after host disposal`);
      if (installed.has(plugin.id)) throw new Error(`duplicate desktop plugin: ${plugin.id}`);
      installed.add(plugin.id);
      const expectedEndpoints = Object.hasOwn(pluginEndpoints, plugin.id) ? pluginEndpoints[plugin.id] : undefined;
      const pluginIpc = deps.ipcForPlugin(plugin.id);
      const host: DesktopPluginHost = {
        ...baseHost,
        ipc<T extends EndpointSpecTable>(endpoints: T): DesktopPluginIpc<T> {
          if (!expectedEndpoints || endpoints !== expectedEndpoints) {
            throw new Error(`desktop plugin '${plugin.id}' passed an endpoint table that does not match its registered contract`);
          }
          return pluginIpc as DesktopPluginIpc<T>;
        },
      };
      const cleanup = plugin.install(host);
      if (cleanup) cleanups.push(cleanup);
    },
    installAll(plugins) {
      for (const plugin of plugins) this.install(plugin);
    },
    emitMainWindowClosing(win) {
      for (const listener of [...mainWindowClosingListeners]) listener(win);
    },
    emitMainHubSwitch(targetHubId) {
      for (const listener of [...mainHubSwitchListeners]) listener(targetHubId);
    },
    emitRemoteHubEnd(hubId) {
      for (const listener of [...remoteHubEndListeners]) listener(hubId);
    },
    emitPowerEvent(event) {
      for (const listener of [...powerListeners]) listener(event);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const listener of [...quitListeners]) listener();
      quitListeners.clear();
      mainWindowClosingListeners.clear();
      mainHubSwitchListeners.clear();
      remoteHubEndListeners.clear();
      powerListeners.clear();
      for (const cleanup of cleanups.splice(0).reverse()) cleanup();
    },
  };
}
