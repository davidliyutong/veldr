// Native browser view guest events (navigation, popups, focus, shortcuts)
// and find-in-page IPC contract definitions.

import {
  ALL_MODES,
  ALL_WINDOWS,
  CONTRACT_LIMITS,
  CONTROL_CHARS,
  fail,
  hasExactKeys,
  isPlainObject,
  ok,
  PROFILE_ID_RE,
  VIEW_ID_RE,
  webUrlSchema,
  type EndpointSpec,
  type Schema,
} from './schema';

/** Load failure reported for a native browser view's main frame. */
export interface BrowserNavError {
  code?: number;
  text: string;
  url?: string;
}

/** Navigation state snapshot pushed from main process to host window. */
export interface BrowserNavState {
  viewId: string;
  url: string;
  title: string;
  favicon: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: BrowserNavError;
}

/** Popup tab opened by a browser view via window.open (inheriting opener's profile). */
export interface BrowserPopupOpen {
  viewId: string;
  openerViewId: string;
  url: string;
  profile?: string;
}

/** Notification that a popup browser view closed itself via window.close(). */
export interface BrowserPopupClosed {
  viewId: string;
  openerViewId?: string;
}

/** Focus event reported when a native browser WebContentsView receives keyboard focus. */
export interface BrowserViewFocus {
  viewId: string;
}

/** App shortcut intercepted in a native browser WebContentsView and forwarded to its host window. */
export interface BrowserShortcutEvent {
  viewId: string;
  stroke: string;
  key: string;
  code: string;
  meta: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

/** Request to find text in a native browser WebContentsView (`webContents.findInPage`). */
export interface BrowserFindInPageArgs {
  viewId: string;
  text: string;
  forward?: boolean;
  findNext?: boolean;
  matchCase?: boolean;
}

/** Action passed to Electron's `webContents.stopFindInPage`. */
export type BrowserStopFindAction = 'clearSelection' | 'keepSelection' | 'activateSelection';

/** Request to stop an active find-in-page session in a native browser view. */
export interface BrowserStopFindInPageArgs {
  viewId: string;
  action?: BrowserStopFindAction;
}

/** Match count and active ordinal pushed from Electron's `found-in-page` event. */
export interface BrowserFoundInPageEvent {
  viewId: string;
  activeMatchOrdinal: number;
  matches: number;
  finalUpdate: boolean;
}

// ---- Schemas ----

const SHORTCUT_STROKE_RE = /^[a-z0-9+]{1,64}$/;
const BROWSER_NAV_STATE_KEYS: ReadonlySet<string> = new Set([
  'viewId',
  'url',
  'title',
  'favicon',
  'loading',
  'canGoBack',
  'canGoForward',
  'error',
]);
const BROWSER_NAV_ERROR_KEYS: ReadonlySet<string> = new Set(['code', 'text', 'url']);
const BROWSER_POPUP_OPEN_KEYS: ReadonlySet<string> = new Set(['viewId', 'openerViewId', 'url', 'profile']);
const BROWSER_POPUP_CLOSED_KEYS: ReadonlySet<string> = new Set(['viewId', 'openerViewId']);
const BROWSER_FIND_IN_PAGE_KEYS: ReadonlySet<string> = new Set(['viewId', 'text', 'forward', 'findNext', 'matchCase']);
const BROWSER_STOP_FIND_KEYS: ReadonlySet<string> = new Set(['viewId', 'action']);
const BROWSER_STOP_FIND_ACTIONS: ReadonlySet<string> = new Set(['clearSelection', 'keepSelection', 'activateSelection']);
const BROWSER_FOUND_IN_PAGE_KEYS: ReadonlySet<string> = new Set(['viewId', 'activeMatchOrdinal', 'matches', 'finalUpdate']);

const browserNavStateSchema: Schema<BrowserNavState> = {
  description: 'native browser view navigation state event',
  limits: {
    maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen,
    maxUrlLen: CONTRACT_LIMITS.maxWebUrlLen,
    maxTitleLen: CONTRACT_LIMITS.maxNavTitleLen,
    maxFaviconLen: CONTRACT_LIMITS.maxFaviconLen,
  },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!BROWSER_NAV_STATE_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    if (typeof raw.url !== 'string' || raw.url.length > CONTRACT_LIMITS.maxWebUrlLen || CONTROL_CHARS.test(raw.url)) {
      return fail('invalid url');
    }
    if (typeof raw.title !== 'string' || raw.title.length > CONTRACT_LIMITS.maxNavTitleLen) return fail('invalid title');
    if (typeof raw.favicon !== 'string' || raw.favicon.length > CONTRACT_LIMITS.maxFaviconLen) return fail('invalid favicon');
    if (raw.favicon && !/^(?:data:image\/|https?:\/\/)/i.test(raw.favicon)) return fail('invalid favicon scheme');
    if (typeof raw.loading !== 'boolean' || typeof raw.canGoBack !== 'boolean' || typeof raw.canGoForward !== 'boolean') {
      return fail('invalid navigation flags');
    }
    const out: BrowserNavState = {
      viewId: raw.viewId,
      url: raw.url,
      title: raw.title,
      favicon: raw.favicon,
      loading: raw.loading,
      canGoBack: raw.canGoBack,
      canGoForward: raw.canGoForward,
    };
    if (raw.error !== undefined) {
      if (!isPlainObject(raw.error)) return fail('invalid nav error');
      for (const k of Object.keys(raw.error)) {
        if (!BROWSER_NAV_ERROR_KEYS.has(k)) return fail('unexpected nav error key');
      }
      if (typeof raw.error.text !== 'string' || raw.error.text.length > CONTRACT_LIMITS.maxNavErrorTextLen) {
        return fail('invalid nav error text');
      }
      const err: BrowserNavError = { text: raw.error.text };
      if (raw.error.code !== undefined) {
        if (typeof raw.error.code !== 'number' || !Number.isInteger(raw.error.code)) return fail('invalid nav error code');
        err.code = raw.error.code;
      }
      if (raw.error.url !== undefined) {
        if (typeof raw.error.url !== 'string' || raw.error.url.length > CONTRACT_LIMITS.maxWebUrlLen) return fail('invalid nav error url');
        err.url = raw.error.url;
      }
      out.error = err;
    }
    return ok(out);
  },
};

const browserPopupOpenSchema: Schema<BrowserPopupOpen> = {
  description: 'native browser popup open event',
  limits: {
    maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen,
    maxUrlLen: CONTRACT_LIMITS.maxWebUrlLen,
    maxProfileIdLen: CONTRACT_LIMITS.maxProfileIdLen,
  },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!BROWSER_POPUP_OPEN_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    if (typeof raw.openerViewId !== 'string' || !VIEW_ID_RE.test(raw.openerViewId)) return fail('invalid openerViewId');
    const urlRes = webUrlSchema.decode(raw.url);
    if (!urlRes.ok) return fail(urlRes.reason);
    const out: BrowserPopupOpen = { viewId: raw.viewId, openerViewId: raw.openerViewId, url: urlRes.value };
    if (raw.profile !== undefined) {
      if (typeof raw.profile !== 'string' || !PROFILE_ID_RE.test(raw.profile)) return fail('invalid profile');
      out.profile = raw.profile;
    }
    return ok(out);
  },
};

const browserPopupClosedSchema: Schema<BrowserPopupClosed> = {
  description: 'native browser popup closed event',
  limits: { maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!BROWSER_POPUP_CLOSED_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    const out: BrowserPopupClosed = { viewId: raw.viewId };
    if (raw.openerViewId !== undefined) {
      if (typeof raw.openerViewId !== 'string' || !VIEW_ID_RE.test(raw.openerViewId)) return fail('invalid openerViewId');
      out.openerViewId = raw.openerViewId;
    }
    return ok(out);
  },
};

const browserViewFocusSchema: Schema<BrowserViewFocus> = {
  description: 'native browser view focus event',
  limits: { maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen },
  decode(raw) {
    if (!hasExactKeys(raw, ['viewId'])) return fail('expected {viewId}');
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    return ok({ viewId: raw.viewId });
  },
};

const browserShortcutEventSchema: Schema<BrowserShortcutEvent> = {
  description: 'forwarded shortcut event from native browser view',
  limits: {
    maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen,
    maxShortcutLen: CONTRACT_LIMITS.maxShortcutLen,
    maxKeyLen: CONTRACT_LIMITS.maxShortcutKeyLen,
  },
  decode(raw) {
    if (!hasExactKeys(raw, ['viewId', 'stroke', 'key', 'code', 'meta', 'ctrl', 'alt', 'shift'])) return fail('invalid shortcut event');
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    if (typeof raw.stroke !== 'string' || !SHORTCUT_STROKE_RE.test(raw.stroke)) return fail('invalid stroke');
    if (
      typeof raw.key !== 'string' ||
      raw.key.length > CONTRACT_LIMITS.maxShortcutKeyLen ||
      CONTROL_CHARS.test(raw.key) ||
      typeof raw.code !== 'string' ||
      raw.code.length > CONTRACT_LIMITS.maxShortcutKeyLen ||
      CONTROL_CHARS.test(raw.code)
    ) {
      return fail('invalid key/code');
    }
    if (typeof raw.meta !== 'boolean' || typeof raw.ctrl !== 'boolean' || typeof raw.alt !== 'boolean' || typeof raw.shift !== 'boolean') {
      return fail('invalid modifier flags');
    }
    return ok({
      viewId: raw.viewId,
      stroke: raw.stroke,
      key: raw.key,
      code: raw.code,
      meta: raw.meta,
      ctrl: raw.ctrl,
      alt: raw.alt,
      shift: raw.shift,
    });
  },
};

const browserFindInPageSchema: Schema<BrowserFindInPageArgs> = {
  description: 'native browser find-in-page request',
  limits: { maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen, maxFindTextLen: CONTRACT_LIMITS.maxFindTextLen },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!BROWSER_FIND_IN_PAGE_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    if (
      typeof raw.text !== 'string' ||
      raw.text.length === 0 ||
      raw.text.length > CONTRACT_LIMITS.maxFindTextLen ||
      CONTROL_CHARS.test(raw.text)
    ) {
      return fail('invalid find text');
    }
    const out: BrowserFindInPageArgs = { viewId: raw.viewId, text: raw.text };
    if (raw.forward !== undefined) {
      if (typeof raw.forward !== 'boolean') return fail('invalid forward');
      out.forward = raw.forward;
    }
    if (raw.findNext !== undefined) {
      if (typeof raw.findNext !== 'boolean') return fail('invalid findNext');
      out.findNext = raw.findNext;
    }
    if (raw.matchCase !== undefined) {
      if (typeof raw.matchCase !== 'boolean') return fail('invalid matchCase');
      out.matchCase = raw.matchCase;
    }
    return ok(out);
  },
};

const browserStopFindInPageSchema: Schema<BrowserStopFindInPageArgs> = {
  description: 'native browser stop find-in-page request',
  limits: { maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!BROWSER_STOP_FIND_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    const out: BrowserStopFindInPageArgs = { viewId: raw.viewId };
    if (raw.action !== undefined) {
      if (typeof raw.action !== 'string' || !BROWSER_STOP_FIND_ACTIONS.has(raw.action)) return fail('invalid stop action');
      out.action = raw.action as BrowserStopFindAction;
    }
    return ok(out);
  },
};

const browserFoundInPageSchema: Schema<BrowserFoundInPageEvent> = {
  description: 'native browser found-in-page event',
  limits: { maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen, maxFindMatches: CONTRACT_LIMITS.maxFindMatches },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!BROWSER_FOUND_IN_PAGE_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    if (
      typeof raw.activeMatchOrdinal !== 'number' ||
      !Number.isInteger(raw.activeMatchOrdinal) ||
      raw.activeMatchOrdinal < 0 ||
      raw.activeMatchOrdinal > CONTRACT_LIMITS.maxFindMatches
    ) {
      return fail('invalid activeMatchOrdinal');
    }
    if (
      typeof raw.matches !== 'number' ||
      !Number.isInteger(raw.matches) ||
      raw.matches < 0 ||
      raw.matches > CONTRACT_LIMITS.maxFindMatches
    ) {
      return fail('invalid matches');
    }
    if (typeof raw.finalUpdate !== 'boolean') return fail('invalid finalUpdate');
    return ok({
      viewId: raw.viewId,
      activeMatchOrdinal: raw.activeMatchOrdinal,
      matches: raw.matches,
      finalUpdate: raw.finalUpdate,
    });
  },
};

// ---- Endpoints ----

export const BROWSER_EVENT_ENDPOINTS = {
  'browser.navState': {
    name: 'browser.navState',
    channel: 'desktop:browser-nav-state',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserNavStateSchema,
  },
  'browser.popupOpen': {
    name: 'browser.popupOpen',
    channel: 'desktop:browser-popup-open',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserPopupOpenSchema,
  },
  'browser.popupClosed': {
    name: 'browser.popupClosed',
    channel: 'desktop:browser-popup-closed',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserPopupClosedSchema,
  },
  'browser.viewFocus': {
    name: 'browser.viewFocus',
    channel: 'desktop:browser-view-focus',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserViewFocusSchema,
  },
  'browser.shortcut': {
    name: 'browser.shortcut',
    channel: 'desktop:browser-shortcut',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserShortcutEventSchema,
  },
  'browser.findInPage': {
    name: 'browser.findInPage',
    channel: 'desktop:browser-find-in-page',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserFindInPageSchema,
  },
  'browser.stopFindInPage': {
    name: 'browser.stopFindInPage',
    channel: 'desktop:browser-stop-find-in-page',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserStopFindInPageSchema,
  },
  'browser.foundInPage': {
    name: 'browser.foundInPage',
    channel: 'desktop:browser-found-in-page',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserFoundInPageSchema,
  },
} as const satisfies Record<string, EndpointSpec<unknown, unknown>>;
