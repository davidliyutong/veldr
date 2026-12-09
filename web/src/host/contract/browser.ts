// Native browser WebContentsView lifecycle, profiles, and Web App icon IPC contract.

import {
  ALL_MODES,
  ALL_WINDOWS,
  booleanSchema,
  CONTRACT_LIMITS,
  CONTROL_CHARS,
  fail,
  hasExactKeys,
  isPlainObject,
  MAIN_ONLY,
  ok,
  PROFILE_ID_RE,
  profileIdSchema,
  VIEW_ID_RE,
  viewIdSchema,
  viewPlaceSchema,
  viewReparentSchema,
  voidSchema,
  type DecodeResult,
  type EndpointSpec,
  type ReparentTarget,
  type Schema,
  type ViewRect,
} from './schema';

export type SwipeKey = 'Meta' | 'Alt';

/** Error codes returned by native browser view operations. */
export type BrowserViewError =
  'unknown_profile' | 'deleted_profile' | 'invalid_url' | 'not_found' | 'limit_reached' | 'window_closed' | 'unavailable';

export type BrowserViewResult = { ok: true } | { ok: false; error: BrowserViewError };

/** Options for creating or registering a native browser WebContentsView. */
export interface BrowserCreateOptions {
  viewId: string;
  url: string;
  profile?: string;
  isApp?: boolean;
  /** The Web App the view shows (its id), whose icon a running page's favicon may give. */
  app?: string;
}

/** Placement update for a native browser WebContentsView (`null` hides it). */
export interface BrowserPlaceArgs {
  viewId: string;
  rect: ViewRect | null;
}

/** Navigation command for an existing native browser view. */
export interface BrowserNavigateArgs {
  viewId: string;
  url: string;
}

/** Request to move an existing WebContentsView into another app window. */
export interface BrowserReparentArgs {
  viewId: string;
  target: ReparentTarget;
}

/** Result of refreshing the main process's profile partition whitelist from /api/web-apps. */
export interface ProfileSyncResult {
  ok: boolean;
  profiles: string[];
}

/** A Web App's detected icon (`icon: {kind: 'auto'}`): a raster image's
 * `data:` URL, or '' when there is none (docs/features/45-web-apps.md). */
export interface WebAppIconUpdate {
  app: string;
  icon: string;
}

/** Every Web App's detected icon the main process holds. */
export interface WebAppIconList {
  icons: WebAppIconUpdate[];
}

/** The `data:` URL form of a Web App's icon: PNG, JPEG, ICO or WebP as plain
 * base64 (never SVG, which may carry script); backend/kernel/webapps/icons.ts. */
export const WEB_APP_ICON_DATA_URL_RE = /^data:image\/(?:png|jpeg|x-icon|vnd\.microsoft\.icon|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

/** Whether `icon` is a Web App icon the page may draw: '' (none) or a bounded raster `data:` URL. */
export function isWebAppIcon(icon: unknown): icon is string {
  return (
    typeof icon === 'string' && (icon === '' || (icon.length <= CONTRACT_LIMITS.maxWebAppIconLen && WEB_APP_ICON_DATA_URL_RE.test(icon)))
  );
}

// ---- Schemas ----

const SHORTCUT_STROKE_RE = /^[a-z0-9+]{1,64}$/;
const BROWSER_VIEW_ERRORS: ReadonlySet<string> = new Set([
  'unknown_profile',
  'deleted_profile',
  'invalid_url',
  'not_found',
  'limit_reached',
  'window_closed',
  'unavailable',
]);
const BROWSER_CREATE_KEYS: ReadonlySet<string> = new Set(['viewId', 'url', 'profile', 'isApp', 'app']);

const swipeKeySchema: Schema<SwipeKey> = {
  description: 'swipe modifier key',
  decode(raw) {
    return raw === 'Meta' || raw === 'Alt' ? ok(raw) : fail('invalid swipe key');
  },
};

const browserViewResultSchema: Schema<BrowserViewResult> = {
  description: 'native browser view operation result',
  decode(raw) {
    if (!isPlainObject(raw) || typeof raw.ok !== 'boolean') return fail('invalid browser view result');
    if (raw.ok) {
      return Object.keys(raw).length === 1 ? ok({ ok: true }) : fail('unexpected keys on ok result');
    }
    if (hasExactKeys(raw, ['ok', 'error']) && typeof raw.error === 'string' && BROWSER_VIEW_ERRORS.has(raw.error)) {
      return ok({ ok: false, error: raw.error as BrowserViewError });
    }
    return fail('invalid browser view error');
  },
};

const browserCreateSchema: Schema<BrowserCreateOptions> = {
  description: 'create native browser view options',
  limits: {
    maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen,
    maxUrlLen: CONTRACT_LIMITS.maxWebUrlLen,
    maxProfileIdLen: CONTRACT_LIMITS.maxProfileIdLen,
  },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!BROWSER_CREATE_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    if (
      typeof raw.url !== 'string' ||
      raw.url.length === 0 ||
      raw.url.length > CONTRACT_LIMITS.maxWebUrlLen ||
      CONTROL_CHARS.test(raw.url)
    ) {
      return fail('invalid url');
    }
    const out: BrowserCreateOptions = { viewId: raw.viewId, url: raw.url };
    if (raw.profile !== undefined && raw.profile !== '') {
      if (typeof raw.profile !== 'string' || !PROFILE_ID_RE.test(raw.profile)) return fail('invalid profile');
      out.profile = raw.profile;
    }
    if (raw.isApp !== undefined) {
      if (typeof raw.isApp !== 'boolean') return fail('invalid isApp');
      out.isApp = raw.isApp;
    }
    if (raw.app !== undefined) {
      if (typeof raw.app !== 'string' || !PROFILE_ID_RE.test(raw.app)) return fail('invalid app');
      out.app = raw.app;
    }
    return ok(out);
  },
};

const browserNavigateSchema: Schema<BrowserNavigateArgs> = {
  description: 'native browser view navigate command',
  limits: { maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen, maxUrlLen: CONTRACT_LIMITS.maxWebUrlLen },
  decode(raw) {
    if (!hasExactKeys(raw, ['viewId', 'url'])) return fail('expected {viewId, url}');
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    if (
      typeof raw.url !== 'string' ||
      raw.url.length === 0 ||
      raw.url.length > CONTRACT_LIMITS.maxWebUrlLen ||
      CONTROL_CHARS.test(raw.url)
    ) {
      return fail('invalid url');
    }
    return ok({ viewId: raw.viewId, url: raw.url });
  },
};

const browserShortcutsSchema: Schema<string[]> = {
  description: 'app shortcut list forwarded from browser views',
  limits: { maxItems: CONTRACT_LIMITS.maxBrowserShortcuts, maxItemLen: CONTRACT_LIMITS.maxShortcutLen },
  decode(raw) {
    if (!Array.isArray(raw)) return fail('expected array');
    if (raw.length > CONTRACT_LIMITS.maxBrowserShortcuts) return fail(`exceeds max ${CONTRACT_LIMITS.maxBrowserShortcuts} shortcuts`);
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== 'string' || !SHORTCUT_STROKE_RE.test(item)) return fail('invalid shortcut stroke');
      out.push(item);
    }
    return ok(out);
  },
};

const profileSyncResultSchema: Schema<ProfileSyncResult> = {
  description: 'profile partition whitelist sync result',
  limits: { maxProfiles: CONTRACT_LIMITS.maxProfiles, maxProfileIdLen: CONTRACT_LIMITS.maxProfileIdLen },
  decode(raw) {
    if (!hasExactKeys(raw, ['ok', 'profiles'])) return fail('expected {ok, profiles}');
    if (typeof raw.ok !== 'boolean') return fail('invalid ok');
    if (!Array.isArray(raw.profiles) || raw.profiles.length > CONTRACT_LIMITS.maxProfiles) return fail('invalid profiles array');
    const profiles: string[] = [];
    for (const item of raw.profiles) {
      if (typeof item !== 'string' || !PROFILE_ID_RE.test(item)) return fail('invalid profile id');
      profiles.push(item);
    }
    return ok({ ok: raw.ok, profiles });
  },
};

function decodeWebAppIconUpdate(raw: unknown): DecodeResult<WebAppIconUpdate> {
  if (!hasExactKeys(raw, ['app', 'icon'])) return fail('expected {app, icon}');
  if (typeof raw.app !== 'string' || !PROFILE_ID_RE.test(raw.app)) return fail('invalid app');
  if (!isWebAppIcon(raw.icon)) return fail('invalid icon');
  return ok({ app: raw.app, icon: raw.icon });
}

const webAppIconUpdateSchema: Schema<WebAppIconUpdate> = {
  description: "a Web App's detected icon",
  limits: { maxProfileIdLen: CONTRACT_LIMITS.maxProfileIdLen, maxWebAppIconLen: CONTRACT_LIMITS.maxWebAppIconLen },
  decode: decodeWebAppIconUpdate,
};

const webAppIconListSchema: Schema<WebAppIconList> = {
  description: "every Web App's detected icon",
  limits: { maxWebApps: CONTRACT_LIMITS.maxWebApps, maxWebAppIconLen: CONTRACT_LIMITS.maxWebAppIconLen },
  decode(raw) {
    if (!hasExactKeys(raw, ['icons'])) return fail('expected {icons}');
    if (!Array.isArray(raw.icons) || raw.icons.length > CONTRACT_LIMITS.maxWebApps) return fail('invalid icons array');
    const icons: WebAppIconUpdate[] = [];
    for (const item of raw.icons) {
      const one = decodeWebAppIconUpdate(item);
      if (!one.ok) return fail(one.reason);
      icons.push(one.value);
    }
    return ok({ icons });
  },
};

// ---- Endpoints ----

/** A profile's id, or '' for the Default profile. */
const profileOrDefaultSchema: Schema<string> = {
  description: "browser profile id, or '' for the Default profile",
  limits: { maxLen: CONTRACT_LIMITS.maxProfileIdLen },
  decode(raw) {
    return raw === '' || (typeof raw === 'string' && PROFILE_ID_RE.test(raw)) ? ok(raw) : fail('invalid profile');
  },
};

export const BROWSER_CORE_ENDPOINTS = {
  'browser.keyUp': {
    name: 'browser.keyUp',
    channel: 'desktop:browser-key-up',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: swipeKeySchema,
  },
  'browser.create': {
    name: 'browser.create',
    channel: 'desktop:browser-create',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserCreateSchema,
    result: browserViewResultSchema,
    fallback: { ok: false, error: 'unavailable' } as BrowserViewResult,
  },
  'browser.place': {
    name: 'browser.place',
    channel: 'desktop:browser-place',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewPlaceSchema,
  },
  'browser.navigate': {
    name: 'browser.navigate',
    channel: 'desktop:browser-navigate',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserNavigateSchema,
    result: browserViewResultSchema,
    fallback: { ok: false, error: 'unavailable' } as BrowserViewResult,
  },
  'browser.goBack': {
    name: 'browser.goBack',
    channel: 'desktop:browser-go-back',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewIdSchema,
  },
  'browser.goForward': {
    name: 'browser.goForward',
    channel: 'desktop:browser-go-forward',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewIdSchema,
  },
  'browser.reload': {
    name: 'browser.reload',
    channel: 'desktop:browser-reload',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewIdSchema,
  },
  'browser.stop': {
    name: 'browser.stop',
    channel: 'desktop:browser-stop',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewIdSchema,
  },
  'browser.devtools': {
    name: 'browser.devtools',
    channel: 'desktop:browser-devtools',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewIdSchema,
    result: booleanSchema,
    fallback: false,
  },
  'browser.setShortcuts': {
    name: 'browser.setShortcuts',
    channel: 'desktop:browser-set-shortcuts',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: browserShortcutsSchema,
  },
  'browser.reparent': {
    name: 'browser.reparent',
    channel: 'desktop:browser-reparent',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewReparentSchema,
    result: booleanSchema,
    fallback: false,
  },
  'browser.destroy': {
    name: 'browser.destroy',
    channel: 'desktop:browser-destroy',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewIdSchema,
  },
  'browser.closePopup': {
    name: 'browser.closePopup',
    channel: 'desktop:browser-close-popup',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewIdSchema,
  },
  'browser.focus': {
    name: 'browser.focus',
    channel: 'desktop:browser-focus',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewIdSchema,
  },

  // Browser identity partitions & Web Apps whitelist
  'profiles.deletePartition': {
    name: 'profiles.deletePartition',
    channel: 'desktop:profiles-delete-partition',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: profileIdSchema,
    result: booleanSchema,
    fallback: false,
  },
  // A profile's cookies, storage and cache cleared (the Default one: '').
  'profiles.clearData': {
    name: 'profiles.clearData',
    channel: 'desktop:profiles-clear-data',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: profileOrDefaultSchema,
    result: booleanSchema,
    fallback: false,
  },
  'profiles.sync': {
    name: 'profiles.sync',
    channel: 'desktop:profiles-sync',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: voidSchema,
    result: profileSyncResultSchema,
    fallback: { ok: false, profiles: [] } as ProfileSyncResult,
  },
  'profiles.appIcons': {
    name: 'profiles.appIcons',
    channel: 'desktop:profiles-app-icons',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: voidSchema,
    result: webAppIconListSchema,
    fallback: { icons: [] } as WebAppIconList,
  },
  'profiles.appIcon': {
    name: 'profiles.appIcon',
    channel: 'desktop:profiles-app-icon',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: webAppIconUpdateSchema,
  },
} as const satisfies Record<string, EndpointSpec<unknown, unknown>>;
