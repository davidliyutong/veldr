import * as z from 'zod/mini';
import {
  type EndpointSpec,
  ALL_MODES,
  MAIN_ONLY,
  ALL_WINDOWS,
  booleanSchema,
  voidSchema,
  viewIdSchema,
  viewPlaceSchema,
  profileIdSchema,
  HEX64_RE,
  intRangeSchema,
  profileRemovalSchema,
  shortcutSchema,
  plainText,
  boundedList,
  CONTRACT_LIMITS,
  emptyAsAbsent,
  omitUndefined,
} from './schema';

/** The `data:` URL form of a Web App's icon: PNG, JPEG, ICO or WebP as plain
 * base64 (never SVG, which may carry script); plugins/browser/shared/contract.ts. */
export const WEB_APP_ICON_DATA_URL_RE = /^data:image\/(?:png|jpeg|x-icon|vnd\.microsoft\.icon|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

/** Whether `icon` is a Web App icon the page may draw: '' (none) or a bounded raster `data:` URL. */
export function isWebAppIcon(icon: unknown): icon is string {
  return (
    typeof icon === 'string' && (icon === '' || (icon.length <= CONTRACT_LIMITS.maxWebAppIconLen && WEB_APP_ICON_DATA_URL_RE.test(icon)))
  );
}

const swipeKeySchema = z.enum(['Meta', 'Alt']);
const viewError = z.enum([
  'unknown_profile',
  'deleted_profile',
  'invalid_url',
  'not_found',
  'limit_reached',
  'window_closed',
  'unavailable',
]);
const browserViewResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({ ok: z.literal(false), error: viewError }),
]);
const location = { viewId: viewIdSchema, url: plainText(CONTRACT_LIMITS.maxWebUrlLen) };
const browserNavigateSchema = z.strictObject(location);
const browserCreateSchema = z
  .strictObject({
    ...location,
    adopt: z.optional(z.boolean()),
    profile: emptyAsAbsent(profileIdSchema),
    isApp: z.optional(z.boolean()),
    app: z.optional(profileIdSchema),
  })
  .check(z.overwrite(omitUndefined));
const browserShortcutsSchema = boundedList(shortcutSchema, CONTRACT_LIMITS.maxBrowserShortcuts);
const profileSyncResultSchema = z.strictObject({ ok: z.boolean(), profiles: boundedList(profileIdSchema, CONTRACT_LIMITS.maxProfiles) });
const webAppIconUpdateSchema = z.strictObject({ app: profileIdSchema, icon: z.custom<string>(isWebAppIcon) });
const webAppIconListSchema = z.strictObject({ icons: boundedList(webAppIconUpdateSchema, CONTRACT_LIMITS.maxWebApps) });
const clearProfileSchema = z.union([
  z.literal(''),
  z.strictObject({
    profileId: profileIdSchema,
    digest: z.string().check(z.regex(HEX64_RE)),
    rev: intRangeSchema(0, Number.MAX_SAFE_INTEGER),
  }),
]);

export type SwipeKey = z.output<typeof swipeKeySchema>;
export type BrowserViewError = z.output<typeof viewError>;
export type BrowserViewResult = z.output<typeof browserViewResultSchema>;
export type BrowserCreateOptions = z.output<typeof browserCreateSchema>;
export type BrowserPlaceArgs = z.output<typeof viewPlaceSchema>;
export type BrowserNavigateArgs = z.output<typeof browserNavigateSchema>;
export type ProfileSyncResult = z.output<typeof profileSyncResultSchema>;
export type WebAppIconUpdate = z.output<typeof webAppIconUpdateSchema>;
export type WebAppIconList = z.output<typeof webAppIconListSchema>;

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
    params: profileRemovalSchema,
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
    params: clearProfileSchema,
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
