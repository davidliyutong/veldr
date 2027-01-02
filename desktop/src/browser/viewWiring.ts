// WebContents event wiring, origin guard, shortcut/find-in-page relay, popup creation,
// and navigation snapshot sync for BrowserHost.
import type { WebPreferences } from 'electron';
import {
  CONTRACT_LIMITS,
  type BrowserFoundInPageEvent,
  type BrowserNavState,
  type BrowserPopupClosed,
  type BrowserPopupOpen,
  type BrowserShortcutEvent,
} from '@workspace/desktop-contract';
import { strokeOf } from '@workspace/input/keys';
import { channels } from '../bridge';
import { browserViewPreferences, DEFAULT_BROWSER_USER_AGENT_MODE, popupGate, safeWebUrl, type BrowserUserAgentMode } from '../policy';
import {
  MAX_BROWSER_VIEWS_PER_WINDOW,
  type BrowserHostAutomationEvent,
  type BrowserHostDeps,
  type BrowserHostWindowLike,
  type BrowserSessionLike,
  type BrowserViewEntry,
  type BrowserWebContentsLike,
  type BrowserWebContentsViewLike,
} from './hostTypes';

export interface BrowserViewWiringContext {
  readonly deps: BrowserHostDeps;
  readonly byViewId: Map<string, BrowserViewEntry>;
  readonly shortcuts: Map<string, Set<string>>;
  readonly now: () => number;
  readonly nextPopupId: () => string;
  readonly getSessionForPartition: (partition: string) => BrowserSessionLike;
  readonly userAgentFor: (mode: BrowserUserAgentMode) => string | undefined;
  readonly countForWindow: (windowId: string) => number;
  readonly materialize: (
    entry: BrowserViewEntry,
    win: BrowserHostWindowLike,
    popup?: { adoptWebContents?: unknown; openerWebPreferences?: WebPreferences },
  ) => BrowserWebContentsViewLike;
  readonly emitAutomation: (ev: BrowserHostAutomationEvent) => void;
  readonly guestClosed: (entry: BrowserViewEntry) => void;
  readonly refocusOpener: (windowId: string, openerViewId: string | undefined) => void;
  readonly sweepLifecycle: () => void;
  readonly navigated: (wc: BrowserWebContentsLike) => void;
}

export function syncNavSnapshot(entry: BrowserViewEntry, wc: BrowserWebContentsLike): void {
  if (wc.isDestroyed()) return;
  const currentUrl = wc.getURL();
  if (currentUrl) entry.url = currentUrl;
  const title = wc.getTitle();
  if (title) entry.title = title.slice(0, CONTRACT_LIMITS.maxNavTitleLen);
  entry.canGoBack = wc.canGoBack();
  entry.canGoForward = wc.canGoForward();
}

export function pushNavState(deps: BrowserHostDeps, entry: BrowserViewEntry): void {
  const win = deps.getWindow(entry.windowId);
  if (!win || win.isDestroyed()) return;
  const state: BrowserNavState = {
    viewId: entry.viewId,
    url: entry.url.slice(0, CONTRACT_LIMITS.maxWebUrlLen),
    title: entry.title.slice(0, CONTRACT_LIMITS.maxNavTitleLen),
    favicon: entry.favicon.slice(0, CONTRACT_LIMITS.maxFaviconLen),
    loading: entry.loading,
    canGoBack: entry.canGoBack,
    canGoForward: entry.canGoForward,
    ...(entry.error ? { error: entry.error } : {}),
  };
  win.send(channels.browserNavState, state);
}

/** Attaches navigation, origin-guard, favicon, shortcut, find-in-page, media,
 * DevTools, teardown, and popup handlers to a browser view's `WebContents`. */
export function wireBrowserWebContents(ctx: BrowserViewWiringContext, entry: BrowserViewEntry, wc: BrowserWebContentsLike): void {
  const { deps } = ctx;

  // An old page can send events after the same entry or id has been
  // assigned to a new WebContents. Docking keeps the original page.
  const current = () => ctx.byViewId.get(entry.viewId) === entry && entry.life.view?.webContents === wc;
  const on: BrowserWebContentsLike['on'] = (event, listener) => {
    wc.on(event, (...args) => {
      if (current()) listener(...args);
    });
  };

  for (const event of ['will-navigate', 'will-redirect'] as const) {
    wc.on(event, (request, url) => {
      if (!current() || !safeWebUrl(url, deps.origin)) request.preventDefault();
    });
  }

  on('did-start-loading', () => {
    entry.loading = true;
    pushNavState(deps, entry);
  });

  on('will-prevent-unload', (event) => {
    if (entry.rerouting) event.preventDefault();
  });

  on('did-stop-loading', () => {
    entry.loading = false;
    entry.rerouting = undefined;
    syncNavSnapshot(entry, wc);
    pushNavState(deps, entry);
  });

  let faviconRequest = 0;
  const navigated = (url: string) => {
    faviconRequest++;
    entry.url = url;
    syncNavSnapshot(entry, wc);
    pushNavState(deps, entry);
  };

  on('did-navigate', (_event, url) => {
    entry.error = undefined;
    ctx.navigated(wc);
    navigated(url);
  });

  on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (isMainFrame !== false) navigated(url);
  });

  on('page-title-updated', (_event, title) => {
    entry.title = String(title ?? '').slice(0, CONTRACT_LIMITS.maxNavTitleLen);
    pushNavState(deps, entry);
  });

  on('page-favicon-updated', (_event, favicons) => {
    if (!Array.isArray(favicons) || favicons.length === 0) return;
    const first = favicons.find((u) => typeof u === 'string' && u.length > 0);
    if (!first) return;
    const request = ++faviconRequest;
    const page = entry.url;
    const ses = ctx.getSessionForPartition(entry.partition);
    void deps.favicons
      .capture(first, (url, signal) => ses.fetch(url, { signal }), deps.origin)
      .then((dataUrl) => {
        if (!dataUrl || !current() || request !== faviconRequest || entry.url !== page) return;
        if (entry.app) deps.onAppFavicon?.(entry.app, dataUrl);
        if (entry.favicon !== dataUrl) {
          entry.favicon = dataUrl;
          pushNavState(deps, entry);
        }
      })
      .catch(() => {});
  });

  on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    // -3 (ERR_ABORTED) is a load cancelled by a newer navigation.
    if (isMainFrame === false || errorCode === -3) return;
    entry.loading = false;
    entry.error = {
      code: Number.isInteger(errorCode) ? errorCode : undefined,
      text: String(errorDescription || errorCode).slice(0, CONTRACT_LIMITS.maxNavErrorTextLen),
      url: typeof validatedURL === 'string' ? validatedURL.slice(0, CONTRACT_LIMITS.maxWebUrlLen) : undefined,
    };
    deps.onDiagnostic?.({
      channel: 'shell:browser',
      level: 'warn',
      code: Number.isInteger(errorCode) ? String(errorCode) : 'did-fail-load',
      message: `browser view ${entry.viewId} failed to load (${entry.error.text})`,
      ...(entry.error.url ? { detail: entry.error.url } : {}),
    });
    pushNavState(deps, entry);
  });

  on('render-process-gone', (_event, details) => {
    if (details?.reason === 'clean-exit') return;
    const reason = String(details?.reason || 'crashed');
    const exitCode = Number.isInteger(details?.exitCode) ? details.exitCode : undefined;
    entry.loading = false;
    entry.error = {
      code: exitCode,
      text: `Renderer process crashed (${reason})`.slice(0, CONTRACT_LIMITS.maxNavErrorTextLen),
      url: entry.url ? entry.url.slice(0, CONTRACT_LIMITS.maxWebUrlLen) : undefined,
    };
    deps.onDiagnostic?.({
      channel: 'shell:browser',
      level: 'error',
      code: reason,
      message: `browser view ${entry.viewId} renderer gone (${reason}${exitCode !== undefined ? `, exit ${exitCode}` : ''})`,
      ...(entry.url ? { detail: entry.url } : {}),
    });
    pushNavState(deps, entry);
  });

  on('before-input-event', (event, input) => {
    if (entry.life.kind === 'visible' && (input.type === 'keyDown' || input.type === 'rawKeyDown')) {
      deps.onUserActivity?.(entry.windowId, 'input');
    }
    ctx.emitAutomation({
      kind: 'before_input',
      viewId: entry.viewId,
      inputType: input.type,
      key: input.key,
      code: input.code,
    });
    const win = deps.getWindow(entry.windowId);
    if (!win || win.isDestroyed()) return;
    if (input.type === 'keyUp' && (input.key === 'Meta' || input.key === 'Alt')) {
      win.send(channels.browserKeyUp, input.key);
      return;
    }
    if (input.type !== 'keyDown') return;
    const registered = ctx.shortcuts.get(entry.windowId);
    if (!registered || registered.size === 0) return;
    const stroke = strokeOf({
      key: input.key,
      code: input.code,
      metaKey: input.meta,
      ctrlKey: input.control,
      altKey: input.alt,
      shiftKey: input.shift,
    });
    if (!stroke || !registered.has(stroke)) return;
    event.preventDefault();
    win.focusContents();
    const payload: BrowserShortcutEvent = {
      viewId: entry.viewId,
      stroke,
      key: input.key.slice(0, CONTRACT_LIMITS.maxShortcutKeyLen),
      code: input.code.slice(0, CONTRACT_LIMITS.maxShortcutKeyLen),
      meta: input.meta,
      ctrl: input.control,
      alt: input.alt,
      shift: input.shift,
    };
    win.send(channels.browserShortcut, payload);
  });

  on('input-event', (_event, inputEvent) => {
    const inputType = typeof inputEvent?.type === 'string' ? inputEvent.type : '';
    if (entry.life.kind === 'visible' && (inputType === 'mouseDown' || inputType === 'mouseWheel' || inputType === 'gestureTap')) {
      deps.onUserActivity?.(entry.windowId, 'input');
    }
    ctx.emitAutomation({
      kind: 'input_event',
      viewId: entry.viewId,
      inputType,
    });
  });

  on('focus', () => {
    if (entry.life.kind !== 'visible') return;
    deps.onUserActivity?.(entry.windowId, 'focus');
    const win = deps.getWindow(entry.windowId);
    if (win && !win.isDestroyed()) {
      win.send(channels.browserViewFocus, { viewId: entry.viewId });
    }
  });

  on('found-in-page', (_event, result) => {
    const win = deps.getWindow(entry.windowId);
    if (!win || win.isDestroyed() || !result) return;
    const clamp = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.min(CONTRACT_LIMITS.maxFindMatches, Math.trunc(n))) : 0);
    const payload: BrowserFoundInPageEvent = {
      viewId: entry.viewId,
      activeMatchOrdinal: clamp(result.activeMatchOrdinal),
      matches: clamp(result.matches),
      finalUpdate: Boolean(result.finalUpdate),
    };
    win.send(channels.browserFoundInPage, payload);
  });

  on('devtools-opened', () => ctx.emitAutomation({ kind: 'devtools_opened', viewId: entry.viewId }));

  on('destroyed', () => {
    // Guest closed itself (e.g. popup calling window.close()): remove from
    // registry, notify host window to close the tab, and refocus opener.
    const ownerWindowId = entry.windowId;
    const openerId = entry.openerViewId;
    const wasPopup = entry.isPopup;
    ctx.guestClosed(entry);
    if (wasPopup) {
      ctx.refocusOpener(ownerWindowId, openerId);
      const win = deps.getWindow(ownerWindowId);
      if (win && !win.isDestroyed()) {
        const payload: BrowserPopupClosed = openerId ? { viewId: entry.viewId, openerViewId: openerId } : { viewId: entry.viewId };
        win.send(channels.browserPopupClosed, payload);
      }
    }
    ctx.sweepLifecycle();
  });

  wc.setWindowOpenHandler(({ url }) => {
    if (!current() || !safeWebUrl(url, deps.origin)) return { action: 'deny' };
    const win = deps.getWindow(entry.windowId);
    if (!win || win.isDestroyed()) return { action: 'deny' };
    if (!entry.mayPopup()) return { action: 'deny' };
    if (ctx.countForWindow(entry.windowId) >= MAX_BROWSER_VIEWS_PER_WINDOW) return { action: 'deny' };
    // Re-verify opener's profile is still whitelisted before opening a popup in it.
    const partCheck = deps.profiles.resolve(entry.profile);
    if (!partCheck.ok) return { action: 'deny' };

    const popupPrefs = browserViewPreferences(entry.partition);
    return {
      action: 'allow',
      outlivesOpener: true,
      overrideBrowserWindowOptions: { webPreferences: popupPrefs },
      createWindow: (options) => {
        const popupViewId = ctx.nextPopupId();
        const popupEntry: BrowserViewEntry = {
          windowId: entry.windowId,
          viewId: popupViewId,
          url,
          profile: entry.profile,
          partition: entry.partition,
          isApp: false,
          openerViewId: entry.viewId,
          isPopup: true,
          life: { kind: 'lazy' },
          title: '',
          favicon: '',
          loading: true,
          canGoBack: false,
          canGoForward: false,
          mayPopup: popupGate(ctx.now),
        };
        ctx.byViewId.set(popupViewId, popupEntry);
        const adopted = (options as { webContents?: unknown } | undefined)?.webContents;
        const openerWebPreferences = options?.webPreferences;
        const popupView = ctx.materialize(popupEntry, win, { adoptWebContents: adopted, openerWebPreferences });
        // A popup's documents have the app-wide user agent (`app.userAgentFallback`,
        // the standard one): Electron gives a window.open WebContents no session's,
        // and one set now would reach only its later browser-initiated loads. Its
        // override is that same one, so it keeps one user agent throughout, which in
        // the Default partition and every standard profile is its opener's.
        const fallbackUa = ctx.userAgentFor(DEFAULT_BROWSER_USER_AGENT_MODE);
        if (fallbackUa) popupView.webContents.setUserAgent(fallbackUa);
        const openPayload: BrowserPopupOpen = popupEntry.profile
          ? { viewId: popupViewId, openerViewId: entry.viewId, url, profile: popupEntry.profile }
          : { viewId: popupViewId, openerViewId: entry.viewId, url };
        win.send(channels.browserPopupOpen, openPayload);
        ctx.sweepLifecycle();
        return (popupView.rawWebContents ?? popupView.webContents) as unknown as Electron.WebContents;
      },
    };
  });
}
