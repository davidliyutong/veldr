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
  decodeViewPlace,
  profileIdSchema,
  HEX64_RE,
  intRangeSchema,
  profileRemovalSchema,
  shortcutSchema,
  plainText,
  text,
  boundedList,
  CONTRACT_LIMITS,
  emptyAsAbsent,
  omitUndefined,
} from './schema';

/** The `data:` URL form of a Web App's icon: PNG, JPEG, ICO or WebP as plain
 * base64 (never SVG, which may carry script); packages/desktop-contract/src/contract/webApps.ts. */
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
const hex64 = z.string().check(z.regex(HEX64_RE));
const revSchema = intRangeSchema(0, Number.MAX_SAFE_INTEGER);

// The Web Apps & Profiles catalog of this computer, which the shell keeps
// (desktop/src/webAppsCatalog.ts). What a page saves or the file holds is
// read loosely here, as a hand edit may have it (null for absent, the
// default user agent or icon spelled out); the catalog gives it its meaning
// and its stored form, which is what pages are given.
const webAppInputSchema = z.object({
  id: text(64),
  name: text(1024),
  url: text(CONTRACT_LIMITS.maxWebUrlLen),
  profile: z.nullish(text(64)),
  userAgent: z.nullish(text(32)),
  icon: z.nullish(z.unknown()),
  newTabMenu: z.nullish(z.boolean()),
});
const webProfileInputSchema = z.object({ id: text(64), name: text(1024), color: text(64) });
const webAppsDocShape = {
  version: z.literal(1),
  apps: boundedList(webAppInputSchema, CONTRACT_LIMITS.maxWebApps),
  profiles: boundedList(webProfileInputSchema, CONTRACT_LIMITS.maxProfiles),
};
/** A Web Apps & Profiles document as web-apps.json holds it. */
export const webAppsDocSchema = z.object(webAppsDocShape);
/** A whole document saved over the catalog the page read (its digest), with
 * the one profile it removes and the revision it saw when it removes one. */
const webAppsSaveSchema = z.object({
  ...webAppsDocShape,
  digest: hex64,
  rev: z.optional(revSchema),
  deleteProfile: z.optional(profileIdSchema),
});
// The stored form: the default user agent (`standard`), the detected icon
// (`auto`) and being in the new-tab menu are no fields
// (packages/desktop-contract/src/contract/webApps.ts).
const webAppSchema = z
  .strictObject({
    id: profileIdSchema,
    name: plainText(256),
    url: text(CONTRACT_LIMITS.maxWebUrlLen, 1),
    profile: z.optional(profileIdSchema),
    userAgent: z.optional(z.literal('embedded')),
    icon: z.optional(
      z.union([
        z.strictObject({ kind: z.literal('lucide'), name: plainText(64) }),
        z.strictObject({ kind: z.literal('image'), data: z.custom<string>((v) => isWebAppIcon(v) && v !== '') }),
      ]),
    ),
    newTabMenu: z.optional(z.literal(false)),
  })
  .check(z.overwrite(omitUndefined));
const webProfileSchema = z.strictObject({ id: profileIdSchema, name: plainText(256), color: plainText(64) });
/** The catalog as the shell read it: its digest and revision guard a save,
 * and the receipt of the profile its last save removed authorizes deleting
 * that profile's partition. */
const webAppsCatalogSchema = z
  .strictObject({
    version: z.literal(1),
    apps: boundedList(webAppSchema, CONTRACT_LIMITS.maxWebApps),
    profiles: boundedList(webProfileSchema, CONTRACT_LIMITS.maxProfiles),
    rev: revSchema,
    digest: hex64,
    removedProfile: z.optional(profileIdSchema),
    removalId: z.optional(hex64),
  })
  .check(z.overwrite(omitUndefined));
const webAppsReadResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), catalog: webAppsCatalogSchema }),
  z.strictObject({ ok: z.literal(false), error: z.enum(['web_apps_unavailable', 'unavailable']) }),
]);
const webAppsSaveResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), catalog: webAppsCatalogSchema }),
  z.strictObject({
    ok: z.literal(false),
    error: z.enum(['bad_request', 'web_apps_conflict', 'web_apps_unavailable', 'save', 'unavailable']),
  }),
]);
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
export type WebAppsDocInput = z.output<typeof webAppsDocSchema>;
export type WebAppsSaveRequest = z.output<typeof webAppsSaveSchema>;
export type WebAppsCatalogSnapshot = z.output<typeof webAppsCatalogSchema>;
export type WebAppsReadResult = z.output<typeof webAppsReadResultSchema>;
export type WebAppsSaveResult = z.output<typeof webAppsSaveResultSchema>;
export type WebAppsCatalogError = Extract<WebAppsSaveResult, { ok: false }>['error'];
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
    decode: decodeViewPlace,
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
  // The Web Apps & Profiles catalog of this computer, whichever hub the
  // window shows.
  'profiles.catalog': {
    name: 'profiles.catalog',
    channel: 'desktop:profiles-catalog',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: voidSchema,
    result: webAppsReadResultSchema,
    fallback: { ok: false, error: 'unavailable' } as WebAppsReadResult,
  },
  'profiles.saveCatalog': {
    name: 'profiles.saveCatalog',
    channel: 'desktop:profiles-save-catalog',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: webAppsSaveSchema,
    result: webAppsSaveResultSchema,
    fallback: { ok: false, error: 'unavailable' } as WebAppsSaveResult,
  },
  // shell → page: the catalog changed (a save, a hand edit); its revision.
  'profiles.catalogChanged': {
    name: 'profiles.catalogChanged',
    channel: 'desktop:profiles-catalog-changed',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: revSchema,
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
