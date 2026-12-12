// Isolated-origin VS Code pane host (PLAN.md §5.5):
// - Renders each VS Code pane in a dedicated Electron WebContentsView running
//   in an isolated renderer process.
// - Each `(hubId, machineId)` gets its own origin
//   `https://<machineLabel>.code.<hubLabel>.<slug>.localhost` (safe collision-free
//   DNS label encoding) and partition `persist:code-<hubLabel>_<machineLabel>`.
// - `protocol.handle('https')` (`serveCodeOrigin`) forwards requests strictly
//   to that machine's code-server proxy ONLY (no access to other Hub APIs or
//   other machines).
// - WebSockets flow over main-process MessagePorts (`frames.ts` + `codeChannelHead`),
//   strictly bounded to `/m/<machineId>/code/*`.
// - Shares placement/scaling, reparenting, and lifecycle tiers with `browserHost.ts`
//   via `viewLifecycle.ts`.
// - Reports view keyboard focus to the host window so the UI matches bridge
//   windows without iframe DOM access (bridge extension unchanged).
import { createHash } from 'node:crypto';
import type { WebPreferences, WindowOpenHandlerResponse } from 'electron';
import type { ChannelHead } from '../../backend/kernel/hublink/bridge';
import type { ViewRect, VscodeOpenArgs, VscodeViewCrash, VscodeViewFocus } from '../../web/src/host/contract';
import { channels } from './bridge';
import type { ShellDiagnosticInput } from './diagnostics';
import { codeHostForLabels, codeOriginForLabels, codePartitionForLabels, DNS_LABEL_RE } from './origin';
import { allowCodePermission, isExternal, vscodeViewPreferences } from './policy';
import {
  codeChannelHead,
  isAllowedCodePath,
  isReservedAppHost,
  serveCodeOrigin,
  type CodeOriginBinding,
  type HandlingSession,
} from './protocol';
import {
  freezeWebContents,
  LifecycleScheduler,
  scaleBounds,
  unfreezeWebContents,
  type LifecycleItem,
  type LifecycleWebContentsLike,
  type TimerScheduler,
  type ViewLifecycleState,
} from './viewLifecycle';

export const DEFAULT_LOCAL_HUB_ID = 'local';
export const MAX_VSCODE_VIEWS_PER_WINDOW = 32;

const SIMPLE_DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

/** Encodes an arbitrary hub or machine identifier into a valid RFC-1123
 * lowercase DNS hostname label (1..63 chars, `[a-z0-9-]`, no leading/trailing
 * hyphen). Preserves clean single-hyphen lowercase identifiers directly and
 * uses a deterministic `--<16-hex-sha256>` suffix for all other inputs so two
 * distinct IDs (e.g. `My_Box` vs `my-box` or `a--b` vs `a-b`) never collide. */
export function encodeDnsLabel(raw: string): string {
  if (!raw) throw new Error('empty DNS label input');
  if (SIMPLE_DNS_LABEL_RE.test(raw) && !raw.includes('--')) return raw;
  const slug =
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'id';
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 16);
  const label = `${slug}--${hash}`;
  if (!DNS_LABEL_RE.test(label)) throw new Error(`invalid encoded DNS label: ${label}`);
  return label;
}

export interface VscodeOriginInfo extends CodeOriginBinding {
  readonly hubLabel: string;
  readonly machineLabel: string;
  readonly partition: string;
}

/** Computes the isolated origin and partition for a `(hubId, machineId)` pair. */
export function vscodeOriginFor(hubId: string, machineId: string): VscodeOriginInfo {
  const effectiveHub = hubId || DEFAULT_LOCAL_HUB_ID;
  const hubLabel = encodeDnsLabel(effectiveHub);
  const machineLabel = encodeDnsLabel(machineId);
  const host = codeHostForLabels(hubLabel, machineLabel);
  const origin = codeOriginForLabels(hubLabel, machineLabel);
  const partition = codePartitionForLabels(hubLabel, machineLabel);
  return { hubId: effectiveHub, machineId, hubLabel, machineLabel, host, origin, partition };
}

/** Builds the initial code-server URL on an isolated VS Code origin. */
export function vscodePaneUrl(origin: string, machineId: string, folder?: string): string {
  const q = folder ? `?${new URLSearchParams({ folder })}` : '';
  return `${origin}/m/${encodeURIComponent(machineId)}/code/${q}`;
}

export interface VscodeDownloadItemLike {
  once(event: 'done', listener: () => void): void;
}

export interface VscodeSessionLike extends HandlingSession {
  setPermissionRequestHandler(
    handler: (
      contents: { getURL(): string },
      permission: string,
      callback: (granted: boolean) => void,
      details: { requestingUrl: string },
    ) => void,
  ): void;
  setPermissionCheckHandler(
    handler: (
      contents: { getURL(): string } | null,
      permission: string,
      requestingOrigin: string,
      details: { requestingUrl?: string },
    ) => boolean,
  ): void;
  onWillDownload(listener: (item: VscodeDownloadItemLike, webContents: VscodeWebContentsLike) => void): void;
}

export interface VscodeWebContentsLike extends LifecycleWebContentsLike {
  loadURL(url: string): Promise<void> | void;
  getURL(): string;
  focus(): void;
  close(): void;
  setZoomFactor(factor: number): void;
  setWindowOpenHandler(handler: (details: { url: string }) => WindowOpenHandlerResponse): void;
  on(event: 'will-navigate', listener: (event: { preventDefault(): void }, url: string) => void): void;
  on(
    event: 'will-redirect',
    listener: (event: { preventDefault(): void }, url: string, inPlace: boolean, isMainFrame: boolean) => void,
  ): void;
  on(event: 'focus', listener: () => void): void;
  on(event: 'before-input-event', listener: (event: { preventDefault(): void }, input: { type?: string }) => void): void;
  on(event: 'input-event', listener: (event: unknown, inputEvent: { type?: string }) => void): void;
  on(event: 'media-started-playing', listener: () => void): void;
  on(event: 'media-paused', listener: () => void): void;
  on(event: 'devtools-opened', listener: () => void): void;
  on(event: 'devtools-closed', listener: () => void): void;
  on(
    event: 'did-fail-load',
    listener: (event: unknown, errorCode: number, errorDescription: string, validatedURL: string, isMainFrame: boolean) => void,
  ): void;
  on(event: 'render-process-gone', listener: (event: unknown, details: { reason: string; exitCode: number }) => void): void;
  on(event: 'destroyed', listener: () => void): void;
}

export interface VscodeWebContentsViewLike {
  readonly webContents: VscodeWebContentsLike;
  setBounds(rect: ViewRect): void;
  setVisible(visible: boolean): void;
  setBackgroundColor?(color: string): void;
}

export interface VscodeHostWindowLike {
  readonly id: string;
  isDestroyed(): boolean;
  getScaleFactor(): number;
  addChildView(view: VscodeWebContentsViewLike): void;
  removeChildView(view: VscodeWebContentsViewLike): void;
  send(channel: string, payload: unknown): void;
}

export interface VscodeHostDeps {
  framePreloadPath: string;
  getHub(hubId: string): { request(req: Request, origin: string | undefined): Promise<Response> } | undefined;
  getWindow(windowId: string): VscodeHostWindowLike | undefined;
  getSession(partition: string): VscodeSessionLike;
  createView(webPreferences: WebPreferences): VscodeWebContentsViewLike;
  openExternal(url: string): void;
  getZoomFactor?: () => number;
  /** Optional diagnostic sink for VS Code renderer crashes and load failures. */
  onDiagnostic?: (entry: ShellDiagnosticInput) => void;
  /** Optional human-presence sink notified on sub-view focus or input. */
  onUserActivity?: (windowId: string, kind: 'focus' | 'input') => void;
  now?: () => number;
  setTimer?: TimerScheduler;
}

interface VscodeViewEntry {
  windowId: string;
  readonly viewId: string;
  readonly info: VscodeOriginInfo;
  readonly folder?: string;
  readonly url: string;
  view?: VscodeWebContentsViewLike;
  lastBounds?: ViewRect;
  state: ViewLifecycleState;
  visible: boolean;
  hiddenAt: number | undefined;
  lastShownAt: number;
  playingAudio: boolean;
  devtoolsOpen: boolean;
  activeDownloads: number;
  tearingDown: boolean;
}

const regKey = (windowId: string, viewId: string) => `${windowId}\0${viewId}`;

/** Manages isolated-origin VS Code WebContentsViews across main and detached windows. */
export class VscodeHost {
  private readonly registry = new Map<string, VscodeViewEntry>();
  private readonly byViewId = new Map<string, VscodeViewEntry>();
  private readonly byWebContents = new WeakMap<VscodeWebContentsLike, VscodeViewEntry>();
  private readonly configuredSessions = new WeakSet<VscodeSessionLike>();
  private readonly bindingsByOrigin = new Map<string, VscodeOriginInfo>();
  private readonly now: () => number;
  private readonly scheduler: LifecycleScheduler;

  constructor(private readonly deps: VscodeHostDeps) {
    this.now = deps.now ?? Date.now;
    this.scheduler = new LifecycleScheduler(() => this.lifecycleItems(), this.now, deps.setTimer);
  }

  /** Whether `session` is an isolated VS Code partition managed by this host. */
  isManagedSession(session: unknown): boolean {
    if (!session || typeof session !== 'object') return false;
    return this.configuredSessions.has(session as VscodeSessionLike);
  }

  /** Looks up the `(hubId, machineId)` binding for an isolated VS Code origin. */
  bindingForOrigin(origin: string): VscodeOriginInfo | undefined {
    return this.bindingsByOrigin.get(origin);
  }

  /** Resolves a MessagePort WebSocket channel request originating from an
   * isolated VS Code view (`frames.ts`). Refuses any path outside that view's
   * exact bound machine's `/m/<machineId>/code/*`. */
  resolveChannelHead(frameOrigin: string | undefined, path: unknown, protocols: unknown): { hubId: string; head: ChannelHead } | undefined {
    if (!frameOrigin) return undefined;
    const binding = this.bindingsByOrigin.get(frameOrigin);
    if (!binding) return undefined;
    const head = codeChannelHead(frameOrigin, binding, path, protocols);
    return head ? { hubId: binding.hubId, head } : undefined;
  }

  /** Ensures the isolated session for `info` has strict single-machine
   * `protocol.handle('https')`, scoped permissions, and download tracking. */
  configureSession(info: VscodeOriginInfo): VscodeSessionLike | undefined {
    const hub = this.deps.getHub(info.hubId);
    if (!hub) return undefined;
    const ses = this.deps.getSession(info.partition);
    this.bindingsByOrigin.set(info.origin, info);
    if (this.configuredSessions.has(ses)) return ses;
    this.configuredSessions.add(ses);

    serveCodeOrigin(ses, hub, info);

    ses.setPermissionRequestHandler((contents, permission, callback, details) => {
      callback(allowCodePermission(permission, details.requestingUrl, contents.getURL(), info.origin));
    });
    ses.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
      return allowCodePermission(permission, details.requestingUrl || requestingOrigin, contents?.getURL() || '', info.origin);
    });
    ses.onWillDownload((item, wc) => {
      const entry = this.byWebContents.get(wc);
      if (!entry) return;
      entry.activeDownloads++;
      if (entry.state === 'frozen') void this.unfreezeEntry(entry);
      item.once('done', () => {
        entry.activeDownloads = Math.max(0, entry.activeDownloads - 1);
        this.scheduler.sweep();
      });
    });

    return ses;
  }

  /** Registers an isolated VS Code view for `(windowId, viewId)` without
   * instantiating its WebContentsView until its first non-null `place`. */
  open(windowId: string, opts: VscodeOpenArgs): boolean {
    const win = this.deps.getWindow(windowId);
    if (!win || win.isDestroyed()) return false;
    const info = vscodeOriginFor(opts.hubId ?? DEFAULT_LOCAL_HUB_ID, opts.machineId);
    if (!this.deps.getHub(info.hubId)) return false;

    const existing = this.byViewId.get(opts.viewId);
    if (existing) {
      if (existing.windowId === windowId && existing.info.origin === info.origin && existing.folder === opts.folder) {
        return true;
      }
      if (existing.windowId === windowId) {
        this.destroyEntry(existing);
      } else {
        return false;
      }
    }

    if (this.countForWindow(windowId) >= MAX_VSCODE_VIEWS_PER_WINDOW) return false;

    // Pre-configure the partition so its protocol handler and origin binding
    // are ready before the first load.
    this.configureSession(info);

    const entry: VscodeViewEntry = {
      windowId,
      viewId: opts.viewId,
      info,
      folder: opts.folder,
      url: vscodePaneUrl(info.origin, info.machineId, opts.folder),
      state: 'lazy',
      visible: false,
      hiddenAt: undefined,
      lastShownAt: 0,
      playingAudio: false,
      devtoolsOpen: false,
      activeDownloads: 0,
      tearingDown: false,
    };
    this.registry.set(regKey(windowId, opts.viewId), entry);
    this.byViewId.set(opts.viewId, entry);
    return true;
  }

  /** Positions or hides `(windowId, viewId)` using window scaleFactor; lazily
   * creates (or reloads an unloaded) WebContentsView on first visible placement. */
  place(windowId: string, viewId: string, rect: ViewRect | null): boolean {
    const entry = this.registry.get(regKey(windowId, viewId));
    if (!entry) return false;
    const win = this.deps.getWindow(windowId);
    if (!win || win.isDestroyed()) return false;

    const show = rect !== null && rect.width > 0 && rect.height > 0;
    if (!show) {
      if (entry.visible) {
        if (entry.view && !entry.view.webContents.isDestroyed()) {
          entry.view.setVisible(false);
        }
        entry.visible = false;
        entry.hiddenAt = this.now();
        this.scheduler.sweep();
      } else if (entry.state === 'loaded' && entry.hiddenAt === undefined) {
        entry.hiddenAt = this.now();
        this.scheduler.sweep();
      }
      return true;
    }

    if (!entry.view || entry.view.webContents.isDestroyed()) {
      if (!this.materialize(entry, win)) return false;
    }
    if (!entry.view) return false;

    const view = entry.view;
    const wasFrozen = entry.state === 'frozen';
    const wasVisible = entry.visible;
    entry.visible = true;
    entry.hiddenAt = undefined;
    entry.lastShownAt = this.now();
    const scaled = scaleBounds(rect, win.getScaleFactor());
    if (
      !entry.lastBounds ||
      entry.lastBounds.x !== scaled.x ||
      entry.lastBounds.y !== scaled.y ||
      entry.lastBounds.width !== scaled.width ||
      entry.lastBounds.height !== scaled.height
    ) {
      entry.lastBounds = scaled;
      view.setBounds(scaled);
    }
    if (wasFrozen) {
      void this.showAfterUnfreeze(entry, view);
    } else if (!wasVisible) {
      view.setVisible(true);
    }
    this.scheduler.sweep();
    return true;
  }

  /** Moves keyboard focus into a visible VS Code view owned by `windowId`. */
  focus(windowId: string, viewId: string): boolean {
    const entry = this.registry.get(regKey(windowId, viewId));
    if (!entry || !entry.visible || !entry.view || entry.view.webContents.isDestroyed()) return false;
    if (entry.state === 'frozen') void this.unfreezeEntry(entry);
    entry.view.webContents.focus();
    return true;
  }

  /** Moves an existing VS Code view between windows without reloading its workbench. */
  reparent(callerWindowId: string, viewId: string, targetWindowId: string): boolean {
    const entry = this.byViewId.get(viewId);
    if (!entry) return false;
    if (entry.windowId !== callerWindowId && targetWindowId !== callerWindowId) return false;
    const targetWin = this.deps.getWindow(targetWindowId);
    if (!targetWin || targetWin.isDestroyed()) return false;
    if (entry.windowId === targetWindowId) return true;

    const oldWindowId = entry.windowId;
    const oldWin = this.deps.getWindow(oldWindowId);
    if (entry.view && !entry.view.webContents.isDestroyed()) {
      entry.view.setVisible(false);
      if (oldWin && !oldWin.isDestroyed()) oldWin.removeChildView(entry.view);
      targetWin.addChildView(entry.view);
      entry.view.setVisible(false);
    }

    this.registry.delete(regKey(oldWindowId, viewId));
    entry.windowId = targetWindowId;
    entry.visible = false;
    entry.lastBounds = undefined;
    entry.hiddenAt = entry.state === 'loaded' || entry.state === 'frozen' ? this.now() : undefined;
    this.registry.set(regKey(targetWindowId, viewId), entry);
    this.scheduler.sweep();
    return true;
  }

  /** Destroys `(windowId, viewId)` immediately. */
  destroy(windowId: string, viewId: string): boolean {
    const entry = this.registry.get(regKey(windowId, viewId));
    if (!entry) return false;
    this.destroyEntry(entry);
    this.scheduler.sweep();
    return true;
  }

  /** Immediately destroys every VS Code view owned by `windowId`. */
  destroyWindow(windowId: string): void {
    const owned: VscodeViewEntry[] = [];
    for (const entry of this.byViewId.values()) {
      if (entry.windowId === windowId) owned.push(entry);
    }
    for (const entry of owned) this.destroyEntry(entry);
    this.scheduler.sweep();
  }

  /** Propagates the app's zoom factor to all live isolated VS Code views. */
  applyZoom(factor: number): void {
    for (const entry of this.byViewId.values()) {
      const wc = entry.view?.webContents;
      if (wc && !wc.isDestroyed()) wc.setZoomFactor(factor);
    }
  }

  /** Updates the solid theme background color on all live isolated VS Code views. */
  applyBackgroundColor(color: string): void {
    for (const entry of this.byViewId.values()) {
      if (entry.view && !entry.view.webContents.isDestroyed()) {
        entry.view.setBackgroundColor?.(color);
      }
    }
  }

  sweepLifecycle() {
    return this.scheduler.sweep();
  }

  inspect(viewId: string):
    | {
        windowId: string;
        viewId: string;
        hubId: string;
        machineId: string;
        origin: string;
        partition: string;
        url: string;
        state: ViewLifecycleState;
        visible: boolean;
        hasLiveView: boolean;
      }
    | undefined {
    const e = this.byViewId.get(viewId);
    if (!e) return undefined;
    return {
      windowId: e.windowId,
      viewId: e.viewId,
      hubId: e.info.hubId,
      machineId: e.info.machineId,
      origin: e.info.origin,
      partition: e.info.partition,
      url: e.url,
      state: e.state,
      visible: e.visible,
      hasLiveView: Boolean(e.view && !e.view.webContents.isDestroyed()),
    };
  }

  dispose(): void {
    this.scheduler.dispose();
    for (const entry of [...this.byViewId.values()]) this.destroyEntry(entry);
  }

  private countForWindow(windowId: string): number {
    let n = 0;
    for (const e of this.byViewId.values()) if (e.windowId === windowId) n++;
    return n;
  }

  private materialize(entry: VscodeViewEntry, win: VscodeHostWindowLike): boolean {
    if (!this.configureSession(entry.info)) return false;
    const prefs = vscodeViewPreferences(entry.info.partition, this.deps.framePreloadPath);
    const view = this.deps.createView(prefs);
    entry.view = view;
    entry.lastBounds = undefined;
    entry.state = 'loaded';
    entry.tearingDown = false;
    this.byWebContents.set(view.webContents, entry);
    this.wireWebContents(entry, view.webContents);
    win.addChildView(view);
    view.setVisible(false);
    const zoom = this.deps.getZoomFactor?.();
    if (zoom !== undefined) view.webContents.setZoomFactor(zoom);
    void Promise.resolve(view.webContents.loadURL(entry.url)).catch(() => {});
    return true;
  }

  private isAllowedNavigation(entry: VscodeViewEntry, url: string): boolean {
    try {
      const u = new URL(url);
      if (u.origin !== entry.info.origin) return false;
      return isAllowedCodePath(u.pathname, 'GET', entry.info.machineId);
    } catch {
      return false;
    }
  }

  private openSafeExternal(url: string): void {
    if (!isExternal(url)) return;
    try {
      if (isReservedAppHost(new URL(url).hostname)) return;
    } catch {
      return;
    }
    this.deps.openExternal(url);
  }

  private wireWebContents(entry: VscodeViewEntry, wc: VscodeWebContentsLike): void {
    wc.on('will-navigate', (event, url) => {
      if (!this.isAllowedNavigation(entry, url)) {
        event.preventDefault();
        this.openSafeExternal(url);
      }
    });

    wc.on('will-redirect', (event, url, _inPlace, isMainFrame) => {
      if (isMainFrame && !this.isAllowedNavigation(entry, url)) {
        event.preventDefault();
      }
    });

    wc.setWindowOpenHandler(({ url }) => {
      this.openSafeExternal(url);
      return { action: 'deny' };
    });

    wc.on('focus', () => {
      if (!entry.visible) return;
      this.deps.onUserActivity?.(entry.windowId, 'focus');
      const win = this.deps.getWindow(entry.windowId);
      if (win && !win.isDestroyed()) {
        const payload: VscodeViewFocus = { viewId: entry.viewId, machineId: entry.info.machineId };
        win.send(channels.vscodeViewFocus, payload);
      }
    });

    wc.on('before-input-event', (_event, input) => {
      if (!entry.visible) return;
      if (input?.type === 'keyDown' || input?.type === 'rawKeyDown') {
        this.deps.onUserActivity?.(entry.windowId, 'input');
      }
    });

    wc.on('input-event', (_event, inputEvent) => {
      if (!entry.visible) return;
      const t = inputEvent?.type;
      if (t === 'mouseDown' || t === 'mouseWheel' || t === 'gestureTap') {
        this.deps.onUserActivity?.(entry.windowId, 'input');
      }
    });

    wc.on('media-started-playing', () => {
      entry.playingAudio = true;
      if (entry.state === 'frozen') void this.unfreezeEntry(entry);
    });

    wc.on('media-paused', () => {
      entry.playingAudio = false;
      this.scheduler.sweep();
    });

    wc.on('devtools-opened', () => {
      entry.devtoolsOpen = true;
      if (entry.state === 'frozen') void this.unfreezeEntry(entry);
    });

    wc.on('devtools-closed', () => {
      entry.devtoolsOpen = false;
      this.scheduler.sweep();
    });

    wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      // -3 (ERR_ABORTED) is a cancelled navigation.
      if (entry.tearingDown || isMainFrame === false || errorCode === -3) return;
      const desc = String(errorDescription || errorCode);
      this.deps.onDiagnostic?.({
        channel: 'shell:vscode',
        level: 'warn',
        code: Number.isInteger(errorCode) ? String(errorCode) : 'did-fail-load',
        message: `VS Code view ${entry.viewId} (${entry.info.machineId}) failed to load: ${desc}`,
        ...(typeof validatedURL === 'string' && validatedURL ? { detail: validatedURL } : {}),
      });
      entry.view?.setVisible(false);
      const win = this.deps.getWindow(entry.windowId);
      if (win && !win.isDestroyed()) {
        const payload: VscodeViewCrash = {
          viewId: entry.viewId,
          machineId: entry.info.machineId,
          reason: 'did-fail-load',
          ...(Number.isInteger(errorCode) ? { errorCode } : {}),
          description: desc.slice(0, 512),
        };
        win.send(channels.vscodeViewCrash, payload);
      }
    });

    wc.on('render-process-gone', (_event, details) => {
      if (entry.tearingDown || details?.reason === 'clean-exit') return;
      const reason = String(details?.reason || 'crashed');
      const exitCode = Number.isInteger(details?.exitCode) ? details.exitCode : undefined;
      this.deps.onDiagnostic?.({
        channel: 'shell:vscode',
        level: 'error',
        code: reason,
        message: `VS Code view ${entry.viewId} (${entry.info.machineId}) renderer gone (${reason}${exitCode !== undefined ? `, exit ${exitCode}` : ''})`,
        ...(entry.url ? { detail: entry.url } : {}),
      });
      entry.view?.setVisible(false);
      const win = this.deps.getWindow(entry.windowId);
      if (win && !win.isDestroyed()) {
        const payload: VscodeViewCrash = {
          viewId: entry.viewId,
          machineId: entry.info.machineId,
          reason,
          ...(exitCode !== undefined ? { exitCode } : {}),
        };
        win.send(channels.vscodeViewCrash, payload);
      }
    });

    wc.on('destroyed', () => {
      if (entry.tearingDown || entry.view?.webContents !== wc) return;
      this.cleanupEntryState(entry, false);
      this.scheduler.sweep();
    });
  }

  private async freezeEntry(entry: VscodeViewEntry): Promise<void> {
    if (entry.visible || entry.state !== 'loaded' || !entry.view) return;
    const wc = entry.view.webContents;
    if (wc.isDestroyed()) return;
    entry.state = 'frozen';
    const ok = await freezeWebContents(wc);
    if (!ok && entry.state === 'frozen' && !wc.isDestroyed()) {
      entry.state = 'loaded';
    }
  }

  private async unfreezeEntry(entry: VscodeViewEntry): Promise<void> {
    if (entry.state !== 'frozen' || !entry.view) return;
    entry.state = 'loaded';
    await unfreezeWebContents(entry.view.webContents);
  }

  private async showAfterUnfreeze(entry: VscodeViewEntry, view: VscodeWebContentsViewLike): Promise<void> {
    await this.unfreezeEntry(entry);
    if (entry.visible && entry.view === view && !view.webContents.isDestroyed()) {
      view.setVisible(true);
    }
  }

  private unloadEntry(entry: VscodeViewEntry): void {
    if (!entry.view) {
      entry.state = 'unloaded';
      return;
    }
    entry.tearingDown = true;
    const view = entry.view;
    entry.view = undefined;
    entry.lastBounds = undefined;
    entry.state = 'unloaded';
    entry.visible = false;
    entry.playingAudio = false;
    entry.devtoolsOpen = false;
    entry.activeDownloads = 0;
    this.byWebContents.delete(view.webContents);
    const win = this.deps.getWindow(entry.windowId);
    if (win && !win.isDestroyed()) win.removeChildView(view);
    if (!view.webContents.isDestroyed()) {
      try {
        if (view.webContents.debugger.isAttached()) view.webContents.debugger.detach();
      } catch {
        // ignore
      }
      view.webContents.close();
    }
    entry.tearingDown = false;
  }

  private destroyEntry(entry: VscodeViewEntry): void {
    this.cleanupEntryState(entry, true);
  }

  private cleanupEntryState(entry: VscodeViewEntry, closeWebContents: boolean): void {
    entry.tearingDown = true;
    const key = regKey(entry.windowId, entry.viewId);
    if (this.registry.get(key) === entry) this.registry.delete(key);
    if (this.byViewId.get(entry.viewId) === entry) this.byViewId.delete(entry.viewId);
    const view = entry.view;
    entry.view = undefined;
    entry.visible = false;
    if (view) {
      this.byWebContents.delete(view.webContents);
      const win = this.deps.getWindow(entry.windowId);
      if (win && !win.isDestroyed()) win.removeChildView(view);
      if (closeWebContents && !view.webContents.isDestroyed()) {
        try {
          if (view.webContents.debugger.isAttached()) view.webContents.debugger.detach();
        } catch {
          // ignore
        }
        view.webContents.close();
      }
    }
  }

  private lifecycleItems(): LifecycleItem[] {
    const items: LifecycleItem[] = [];
    for (const entry of this.byViewId.values()) {
      items.push({
        viewId: entry.viewId,
        isApp: false,
        get state() {
          return entry.state;
        },
        set state(v) {
          entry.state = v;
        },
        get visible() {
          return entry.visible;
        },
        set visible(v) {
          entry.visible = v;
        },
        get hiddenAt() {
          return entry.hiddenAt;
        },
        set hiddenAt(v) {
          entry.hiddenAt = v;
        },
        get lastShownAt() {
          return entry.lastShownAt;
        },
        set lastShownAt(v) {
          entry.lastShownAt = v;
        },
        get playingAudio() {
          return entry.playingAudio;
        },
        set playingAudio(v) {
          entry.playingAudio = v;
        },
        get devtoolsOpen() {
          return entry.devtoolsOpen;
        },
        set devtoolsOpen(v) {
          entry.devtoolsOpen = v;
        },
        get activeDownloads() {
          return entry.activeDownloads;
        },
        set activeDownloads(v) {
          entry.activeDownloads = v;
        },
        isLiveExempt: () => {
          const wc = entry.view?.webContents;
          return Boolean(wc && !wc.isDestroyed() && (wc.isCurrentlyAudible() || wc.isDevToolsOpened()));
        },
        freeze: () => this.freezeEntry(entry),
        unload: () => this.unloadEntry(entry),
      });
    }
    return items;
  }
}
