import * as z from 'zod/mini';
import {
  type EndpointSpec,
  ALL_MODES,
  ALL_WINDOWS,
  viewIdSchema as viewId,
  profileIdSchema,
  webUrlSchema,
  shortcutSchema,
  plainText,
  text,
  CONTRACT_LIMITS as limits,
  integerSchema,
  intRangeSchema,
  omitUndefined,
} from './schema';

const navError = z
  .strictObject({ text: text(limits.maxNavErrorTextLen), code: z.optional(integerSchema), url: z.optional(text(limits.maxWebUrlLen)) })
  .check(z.overwrite(omitUndefined));
const browserNavStateSchema = z
  .strictObject({
    viewId,
    url: plainText(limits.maxWebUrlLen, 0),
    title: text(limits.maxNavTitleLen),
    favicon: text(limits.maxFaviconLen).check(z.regex(/^(?:$|data:image\/|https?:\/\/)/i)),
    loading: z.boolean(),
    canGoBack: z.boolean(),
    canGoForward: z.boolean(),
    error: z.optional(navError),
  })
  .check(z.overwrite(omitUndefined));
const browserPopupOpenSchema = z
  .strictObject({ viewId, openerViewId: viewId, url: webUrlSchema, profile: z.optional(profileIdSchema) })
  .check(z.overwrite(omitUndefined));
const browserPopupClosedSchema = z.strictObject({ viewId, openerViewId: z.optional(viewId) }).check(z.overwrite(omitUndefined));
const browserViewFocusSchema = z.strictObject({ viewId });
const key = plainText(limits.maxShortcutKeyLen, 0);
const browserShortcutEventSchema = z.strictObject({
  viewId,
  stroke: shortcutSchema,
  key,
  code: key,
  meta: z.boolean(),
  ctrl: z.boolean(),
  alt: z.boolean(),
  shift: z.boolean(),
});
const browserFindInPageSchema = z
  .strictObject({
    viewId,
    text: plainText(limits.maxFindTextLen),
    forward: z.optional(z.boolean()),
    findNext: z.optional(z.boolean()),
    matchCase: z.optional(z.boolean()),
  })
  .check(z.overwrite(omitUndefined));
const action = z.enum(['clearSelection', 'keepSelection', 'activateSelection']);
const browserStopFindInPageSchema = z.strictObject({ viewId, action: z.optional(action) }).check(z.overwrite(omitUndefined));
const matches = intRangeSchema(0, limits.maxFindMatches);
const browserFoundInPageSchema = z.strictObject({ viewId, matches, activeMatchOrdinal: matches, finalUpdate: z.boolean() });

export type BrowserNavError = z.output<typeof navError>;
export type BrowserNavState = z.output<typeof browserNavStateSchema>;
export type BrowserPopupOpen = z.output<typeof browserPopupOpenSchema>;
export type BrowserPopupClosed = z.output<typeof browserPopupClosedSchema>;
export type BrowserViewFocus = z.output<typeof browserViewFocusSchema>;
export type BrowserShortcutEvent = z.output<typeof browserShortcutEventSchema>;
export type BrowserFindInPageArgs = z.output<typeof browserFindInPageSchema>;
export type BrowserStopFindAction = z.output<typeof action>;
export type BrowserStopFindInPageArgs = z.output<typeof browserStopFindInPageSchema>;
export type BrowserFoundInPageEvent = z.output<typeof browserFoundInPageSchema>;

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
