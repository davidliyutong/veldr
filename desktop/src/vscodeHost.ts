// VS Code views have an isolated origin and partition per hub and machine.
import { NativeViewHost } from './nativeViewHost';
import { createHash } from 'node:crypto';
import type { WebPreferences, WindowOpenHandlerResponse } from 'electron';
import type { ChannelHead } from '../../backend/shared/proto/hublink/bridge';
import type { VscodeOpenArgs, VscodeViewCrash, VscodeViewFocus } from '@workspace/desktop-contract';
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
  nativeSummary,
  type NativeEntry,
  type NativeView,
  type NativeWindow,
  type LifecycleWebContentsLike,
  type TimerScheduler,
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

export interface VscodeWebContentsViewLike extends NativeView {
  readonly webContents: VscodeWebContentsLike;
}

export type VscodeHostWindowLike = NativeWindow<VscodeWebContentsViewLike>;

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

interface VscodeViewEntry extends NativeEntry<VscodeWebContentsViewLike> {
  readonly info: VscodeOriginInfo;
  readonly folder?: string;
  readonly url: string;
}

export class VscodeHost extends NativeViewHost<VscodeWebContentsViewLike, VscodeHostWindowLike, VscodeViewEntry> {
  private readonly configuredSessions = new WeakSet<VscodeSessionLike>();
  private readonly bindingsByOrigin = new Map<string, VscodeOriginInfo>();

  constructor(private readonly deps: VscodeHostDeps) {
    super(deps, MAX_VSCODE_VIEWS_PER_WINDOW);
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
    ses.onWillDownload(this.trackDownload);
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
      if (existing.info.hubId === info.hubId && existing.info.machineId === info.machineId && existing.folder === opts.folder)
        return this.transfer(existing, win) === undefined;
      if (existing.windowId !== windowId) return false;
      this.release(existing, 'close');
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
      isApp: false,
      life: { kind: 'lazy' },
    };
    this.byViewId.set(opts.viewId, entry);
    return true;
  }

  /** Propagates the app's zoom factor to all live isolated VS Code views. */
  applyZoom(factor: number): void {
    for (const entry of this.byViewId.values()) {
      const wc = entry.life.view?.webContents;
      if (wc && !wc.isDestroyed()) wc.setZoomFactor(factor);
    }
  }

  inspect(viewId: string) {
    const e = this.byViewId.get(viewId);
    if (!e) return;
    return {
      ...nativeSummary(e),
      hubId: e.info.hubId,
      machineId: e.info.machineId,
      origin: e.info.origin,
      partition: e.info.partition,
      url: e.url,
    };
  }

  protected materialize(entry: VscodeViewEntry, win: VscodeHostWindowLike) {
    if (!this.configureSession(entry.info)) return;
    const prefs = vscodeViewPreferences(entry.info.partition, this.deps.framePreloadPath);
    const view = this.deps.createView(prefs);
    this.mount(entry, view, win, () => this.wireWebContents(entry, view.webContents));
    const zoom = this.deps.getZoomFactor?.();
    if (zoom !== undefined) view.webContents.setZoomFactor(zoom);
    void Promise.resolve(view.webContents.loadURL(entry.url)).catch(() => {});
    return view;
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
      if (entry.life.kind !== 'visible') return;
      this.deps.onUserActivity?.(entry.windowId, 'focus');
      const win = this.deps.getWindow(entry.windowId);
      if (win && !win.isDestroyed()) {
        const payload: VscodeViewFocus = { viewId: entry.viewId, machineId: entry.info.machineId };
        win.send(channels.vscodeViewFocus, payload);
      }
    });

    wc.on('before-input-event', (_event, input) => {
      if (entry.life.kind !== 'visible') return;
      if (input?.type === 'keyDown' || input?.type === 'rawKeyDown') {
        this.deps.onUserActivity?.(entry.windowId, 'input');
      }
    });

    wc.on('input-event', (_event, inputEvent) => {
      if (entry.life.kind !== 'visible') return;
      const t = inputEvent?.type;
      if (t === 'mouseDown' || t === 'mouseWheel' || t === 'gestureTap') {
        this.deps.onUserActivity?.(entry.windowId, 'input');
      }
    });

    wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      // -3 (ERR_ABORTED) is a cancelled navigation.
      if (entry.life.view?.webContents !== wc || isMainFrame === false || errorCode === -3) return;
      const desc = String(errorDescription || errorCode);
      this.deps.onDiagnostic?.({
        channel: 'shell:vscode',
        level: 'warn',
        code: Number.isInteger(errorCode) ? String(errorCode) : 'did-fail-load',
        message: `VS Code view ${entry.viewId} (${entry.info.machineId}) failed to load: ${desc}`,
        ...(typeof validatedURL === 'string' && validatedURL ? { detail: validatedURL } : {}),
      });
      entry.life.view?.setVisible(false);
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
      if (entry.life.view?.webContents !== wc || details?.reason === 'clean-exit') return;
      const reason = String(details?.reason || 'crashed');
      const exitCode = Number.isInteger(details?.exitCode) ? details.exitCode : undefined;
      this.deps.onDiagnostic?.({
        channel: 'shell:vscode',
        level: 'error',
        code: reason,
        message: `VS Code view ${entry.viewId} (${entry.info.machineId}) renderer gone (${reason}${exitCode !== undefined ? `, exit ${exitCode}` : ''})`,
        ...(entry.url ? { detail: entry.url } : {}),
      });
      entry.life.view?.setVisible(false);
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
      if (entry.life.view?.webContents !== wc) return;
      this.release(entry, 'guest-closed');
      this.sweepLifecycle();
    });
  }
}
