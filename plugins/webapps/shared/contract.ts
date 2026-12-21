// Catalog rules shared by the desktop shell, which keeps the catalog, and
// the renderer. Keep this module independent of its consumers.
export const WEBAPPS_VERSION = 1 as const;
export const MAX_WEB_APPS = 64;
export const MAX_WEB_PROFILES = 64;
export const MAX_NAME_LEN = 64;
/** The longest address a Web App may start at. */
export const MAX_WEB_APP_URL_LEN = 2048;

/** Percent encoding can expand a short input beyond the stored URL limit. */
export function boundedWebAppUrl(href: string | undefined): string | undefined {
  return href && href.length <= MAX_WEB_APP_URL_LEN ? href : undefined;
}

/** Safe identifier usable in Electron session partition names (`persist:profile-<id>`). */
export const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Hex color (#rgb / #rrggbb) or lowercase theme color token (e.g. "blue"). */
export const COLOR_RE = /^(?:#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?|[a-z][a-z0-9-]{0,31})$/;

const CONTROL_RE = /[\p{Cc}\p{Cf}]/u;

export function webAppName(raw: string) {
  if (CONTROL_RE.test(raw)) return { error: 'control' } as const;
  const value = raw.trim();
  if (!value) return { error: 'required' } as const;
  if (Array.from(value).length > MAX_NAME_LEN) return { error: 'length' } as const;
  return { value } as const;
}

/** The user agent of a Web App's own profile: `standard` is Chromium's
 * without `Electron/…` and the app's name; `embedded` keeps `Electron/…`. */
export const WEB_APP_USER_AGENTS = ['standard', 'embedded'] as const;
export type WebAppUserAgent = (typeof WEB_APP_USER_AGENTS)[number];
export const DEFAULT_WEB_APP_USER_AGENT: WebAppUserAgent = 'standard';

/** The kinds of a Web App's icon: detected from its pages (`auto`, the
 * default), one of the curated lucide icons, or an image the user gave. */
export const WEB_APP_ICON_KINDS = ['auto', 'lucide', 'image'] as const;
export type WebAppIconKind = (typeof WEB_APP_ICON_KINDS)[number];

/** The lucide icons a Web App may name (kebab-case lucide names). */
export const WEB_APP_ICON_NAMES = [
  'globe',
  'message-circle',
  'message-square',
  'bot',
  'sparkles',
  'brain',
  'mail',
  'calendar',
  'file-text',
  'book-open',
  'notebook-pen',
  'code',
  'terminal',
  'database',
  'server',
  'cloud',
  'chart-line',
  'layout-dashboard',
  'square-kanban',
  'list-todo',
  'music',
  'video',
  'image',
  'newspaper',
  'rss',
  'shopping-cart',
  'briefcase',
  'house',
  'search',
  'shield',
  'wrench',
  'users',
  'palette',
  'graduation-cap',
  'gamepad-2',
  'map',
  'folder',
  'send',
  'phone',
  'headphones',
  'lightbulb',
  'rocket',
  'zap',
  'star',
  'heart',
] as const;
export type WebAppIconName = (typeof WEB_APP_ICON_NAMES)[number];

/** Image types an icon may be (raster only: an SVG may carry script). */
export const WEB_APP_ICON_MIMES = ['image/png', 'image/jpeg', 'image/x-icon', 'image/vnd.microsoft.icon', 'image/webp'] as const;
export type WebAppIconMime = (typeof WEB_APP_ICON_MIMES)[number];

/** The most bytes an icon's image may have (decoded). */
export const MAX_WEB_APP_ICON_BYTES = 32 * 1024;

/** The longest `data:` URL an icon may be: its base64 of MAX_WEB_APP_ICON_BYTES
 * and the longest prefix. */
export const MAX_WEB_APP_ICON_DATA_URL_LEN = 'data:image/vnd.microsoft.icon;base64,'.length + Math.ceil(MAX_WEB_APP_ICON_BYTES / 3) * 4;

/** The `data:` URL form of an icon: an allowed type and plain base64. */
export const WEB_APP_ICON_DATA_URL_RE = /^data:(image\/(?:png|jpeg|x-icon|vnd\.microsoft\.icon|webp));base64,([A-Za-z0-9+/]+={0,2})$/;

/** The type an image's first bytes say it is, among the allowed ones. */
export function sniffWebAppIconMime(bytes: Uint8Array): WebAppIconMime | undefined {
  const b = bytes;
  if (
    b.length >= 8 &&
    b[0] === 0x89 &&
    b[1] === 0x50 &&
    b[2] === 0x4e &&
    b[3] === 0x47 &&
    b[4] === 0x0d &&
    b[5] === 0x0a &&
    b[6] === 0x1a &&
    b[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && b[0] === 0x00 && b[1] === 0x00 && b[2] === 0x01 && b[3] === 0x00 && (b[4] !== 0 || b[5] !== 0))
    return 'image/x-icon';
  if (
    b.length >= 12 &&
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50
  ) {
    return 'image/webp';
  }
  return undefined;
}

/** Whether a declared type and the sniffed one agree (both ICO spellings are one). */
export function sameIconMime(declared: string, sniffed: WebAppIconMime): boolean {
  const ico = (m: string) => (m === 'image/vnd.microsoft.icon' ? 'image/x-icon' : m);
  return ico(declared) === ico(sniffed);
}
