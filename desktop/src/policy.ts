import type { ConfigureHostResolverOptions, WebPreferences } from 'electron';
import { APP_HOST } from './origin';

// Only the owned hub may be shown in native windows. External HTTP(S) links
// leave the app; file:, javascript:, custom schemes and credential URLs do not.
export function isInternal(url: string, origin: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.origin === origin && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export interface FrameOriginLike {
  readonly origin: string;
  readonly url: string;
}

/** Whether an IPC event's senderFrame is the top-level frame of an app window
 * at the expected origin. Checking both frame.origin (the document's origin,
 * which is 'null' for sandboxed opaque documents) and isInternal(frame.url)
 * keeps subframes and foreign/sandboxed pages off desktopShell IPC channels. */
export function isTrustedTopFrame(
  senderFrame: FrameOriginLike | null | undefined,
  mainFrame: FrameOriginLike | null | undefined,
  origin: string,
): boolean {
  return !!senderFrame && !!mainFrame && senderFrame === mainFrame && senderFrame.origin === origin && isInternal(senderFrame.url, origin);
}

const FORBIDDEN_URL_CHARS = /[\u0000-\u001f\u007f-\u009f\s]/;
export const MAX_SAFE_WEB_URL_LEN = 8192;

export function isExternal(url: string): boolean {
  if (typeof url !== 'string' || url.length === 0 || url.length > MAX_SAFE_WEB_URL_LEN) return false;
  if (FORBIDDEN_URL_CHARS.test(url)) return false;
  if (!/^https?:\/\//i.test(url)) return false;
  // Reject any '@' in the authority section, including empty userinfo like https://@host.
  const afterScheme = url.slice(url.indexOf('://') + 3);
  const authEnd = afterScheme.search(/[/?#]/);
  const authority = authEnd >= 0 ? afterScheme.slice(0, authEnd) : afterScheme;
  if (authority.includes('@')) return false;
  try {
    const parsed = new URL(url);
    return ['https:', 'http:'].includes(parsed.protocol) && !!parsed.hostname && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export interface PermissionDetails {
  isMainFrame?: boolean;
  mediaTypes?: readonly string[];
  mediaType?: string;
}

// Clipboard reads match what the browser UI grants VS Code panes' frames
// (allow="clipboard-read" in web/src/plugins/vscode/CodeLayer.tsx), where a browser
// asks once; the desktop app has no prompt, so it grants them to the hub.
// fileSystem is the File System Access API: VS Code's Download… saves
// folders and files over 32 MB into a folder the user picks in the native
// dialog, which is the consent (Electron keeps system folders out).
// local-fonts lets the settings list the fonts installed on the computer
// (names and font files, read-only) for the terminal font picker, as a
// browser does after asking.
// media is granted ONLY for audio-only microphone capture from the app's own
// top-level shell frame (never subframes, never VS Code/GUI subpaths, never
// video/camera) so local on-device voice dictation works in Chat & Terminals.
export function allowPermission(
  permission: string,
  requestingURL: string,
  topURL: string,
  origin: string,
  details?: PermissionDetails,
): boolean {
  if (!isInternal(requestingURL, origin) || !isInternal(topURL, origin)) return false;
  if (['notifications', 'clipboard-read', 'clipboard-sanitized-write', 'fileSystem', 'local-fonts'].includes(permission)) {
    return true;
  }
  if (permission === 'media' && details?.isMainFrame === true) {
    try {
      const reqPath = new URL(requestingURL).pathname;
      const topPath = new URL(topURL).pathname;
      if (reqPath.startsWith('/m/') || topPath.startsWith('/m/')) return false;
    } catch {
      return false;
    }
    if (Array.isArray(details.mediaTypes)) {
      return details.mediaTypes.length === 1 && details.mediaTypes[0] === 'audio';
    }
    if (typeof details.mediaType === 'string') {
      return details.mediaType === 'audio';
    }
  }
  return false;
}

/** Permissions granted to an isolated-origin VS Code WebContentsView:
 * notifications, clipboard read/write, and File System Access for its exact
 * machine origin only (never microphone/camera, never local-fonts, never other origins). */
export function allowCodePermission(permission: string, requestingURL: string, topURL: string, codeOrigin: string): boolean {
  if (!isInternal(requestingURL, codeOrigin) || !isInternal(topURL, codeOrigin)) return false;
  return ['notifications', 'clipboard-read', 'clipboard-sanitized-write', 'fileSystem'].includes(permission);
}

export const webPreferences = {
  nodeIntegration: false,
  nodeIntegrationInWorker: false,
  nodeIntegrationInSubFrames: false,
  contextIsolation: true,
  sandbox: true,
  webSecurity: true,
  webviewTag: false,
  allowRunningInsecureContent: false,
};

/** The session partition of the app's own windows, where the app's origin
 * is intercepted (protocol.ts); remote hub windows use `persist:hub-<hubId>`,
 * browser views and isolated VS Code views each live in their own partitions. */
export const APP_PARTITION = 'persist:app';

/** Prefix for remote hub window partitions (`persist:hub-<hubId>`). */
export const HUB_PARTITION_PREFIX = 'persist:hub-';

/** On-disk partition directory prefix under `<userData>/Partitions/`. */
export const HUB_DIR_PREFIX = 'hub-';

/** Strict DNS-label hub identifier matching backend/kernel/devices/identity.ts. */
export const HUB_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isValidHubId(id: string): boolean {
  return typeof id === 'string' && HUB_ID_RE.test(id);
}

/** Returns `persist:hub-<id>` for a valid hub id, or undefined otherwise. */
export function hubPartition(id: string): string | undefined {
  return isValidHubId(id) ? `${HUB_PARTITION_PREFIX}${id}` : undefined;
}

/** Whether `partition` is a syntactically valid remote hub partition. */
export function isRemoteHubPartition(partition: string): boolean {
  if (!partition.startsWith(HUB_PARTITION_PREFIX)) return false;
  return isValidHubId(partition.slice(HUB_PARTITION_PREFIX.length));
}

/** Whether `partition` is allowed for an app main or detached window. */
export function isAppWindowPartition(partition: string): boolean {
  return partition === APP_PARTITION || isRemoteHubPartition(partition);
}

/** A window of the app: its session, and its preload in each of its frames
 * (nodeIntegrationInSubFrames runs the preload in subframes; with the
 * sandbox it gives them no Node), which gives the frames of the app's
 * origin their channels to the hub (frames.ts). */
export function appWindowPreferences(preload: string, partition: string = APP_PARTITION) {
  if (!isAppWindowPartition(partition)) throw new Error(`refused app window partition: ${partition}`);
  return { ...webPreferences, nodeIntegrationInSubFrames: true, partition, preload };
}

// The main window may play notification sounds before the first click
// (after a restart, for example); other windows keep the default policy.
// Native WebContentsView replaces <webview>, so webviewTag stays disabled.
export function mainWindowPreferences(preload: string, partition: string = APP_PARTITION) {
  return { ...appWindowPreferences(preload, partition), autoplayPolicy: 'no-user-gesture-required' as const };
}

/** Detached tab windows: app or remote hub session, sandboxed preload, default
 * autoplay policy, and webviewTag disabled (native WebContentsViews are
 * attached by the main process). */
export function detachedWindowPreferences(preload: string, partition: string = APP_PARTITION) {
  return { ...appWindowPreferences(preload, partition) };
}

/** The default session partition of browser views; its cookies, storage and
 * permissions are apart from the app's own and from named identity profiles. */
export const BROWSER_PARTITION = 'persist:browser';

/** Prefix for named identity profile partitions (`persist:profile-<id>`). */
export const PROFILE_PARTITION_PREFIX = 'persist:profile-';

/** On-disk partition directory prefix under `<userData>/Partitions/`. */
export const PROFILE_DIR_PREFIX = 'profile-';

/** Strict partition-safe profile id matching backend/kernel/webapps/store.ts. */
export const PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Strict isolated VS Code partition name (`persist:code-<hubLabel>_<machineLabel>`). */
const CODE_PARTITION_RE = /^persist:code-[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?_[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isValidProfileId(id: string): boolean {
  return typeof id === 'string' && PROFILE_ID_RE.test(id);
}

/** Returns `persist:profile-<id>` for a syntactically valid profile id, or
 * undefined otherwise. Callers must also verify whitelist membership against
 * the built-in Hub's `/api/web-apps` before creating a view. */
export function profilePartition(id: string): string | undefined {
  return isValidProfileId(id) ? `${PROFILE_PARTITION_PREFIX}${id}` : undefined;
}

/** Whether `partition` is the default browser partition or a syntactically valid
 * named profile partition. */
export function isBrowserPartition(partition: string): boolean {
  if (partition === BROWSER_PARTITION) return true;
  if (!partition.startsWith(PROFILE_PARTITION_PREFIX)) return false;
  return isValidProfileId(partition.slice(PROFILE_PARTITION_PREFIX.length));
}

/** Hardened WebPreferences for native browser WebContentsViews: sandboxed,
 * context-isolated, web security enabled, no webview tag, no plugins, and
 * NO preload script. */
export function browserViewPreferences(partition: string): WebPreferences {
  if (!isBrowserPartition(partition)) throw new Error(`refused browser partition: ${partition}`);
  return {
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    plugins: false,
    experimentalFeatures: false,
    // Keep hot unfrozen background tabs (capped at MAX_UNFROZEN_HIDDEN = 3 and
    // frozen via CDP after FREEZE_AFTER_MS) unthrottled so repeated tab switches
    // do not stall renderer commits behind a blank frame.
    backgroundThrottling: false,
    partition,
  };
}

/** Hardened WebPreferences for isolated-origin VS Code WebContentsViews:
 * sandboxed, context-isolated, webviewTag disabled, dedicated per-(hub, machine)
 * partition, and the frame channel preload only (never desktopShell). */
export function vscodeViewPreferences(partition: string, preload: string): WebPreferences {
  if (!CODE_PARTITION_RE.test(partition)) throw new Error(`refused vscode partition: ${partition}`);
  return {
    ...webPreferences,
    nodeIntegrationInSubFrames: true,
    partition,
    preload,
  };
}

/** How the app resolves host names (app.configureHostResolver, once ready;
 * every session, browser views and profiles among them): with the system's
 * resolver (getaddrinfo), as the system's browser and other programs do.
 * Electron's default on macOS is Chromium's built-in resolver, which reads
 * the system's DNS servers and asks them itself, so a name the system
 * resolves another way (a VPN's or a company's DNS for some domains, a
 * tool that takes over the system's DNS) may not resolve in a pane. It is
 * Electron's default on Windows and Linux. DNS over HTTPS keeps its default. */
export const hostResolver: ConfigureHostResolverOptions = { enableBuiltInResolver: false };

const normalizeHost = (host: string) => host.toLowerCase().replace(/\.+$/, '');

/** Whether url names the app's own host `<slug>.localhost` or a name below
 * it (remote hubs' and isolated VS Code origins), or the window origin's host
 * or a name below it, under any scheme and port (including trailing-dot
 * spellings); a URL or origin that does not read counts as the app's, so that
 * nothing is taken for another page by mistake. The same rule as the UI's
 * (web/src/lib/webUrl.ts isOwnAddress) and the hub's
 * (backend/kernel/webapps/url.ts isHubAddress), run against
 * spec/vectors/app-address.json. */
export function leadsToHub(url: string, origin: string): boolean {
  try {
    const targetHost = normalizeHost(new URL(url).hostname);
    const windowHost = normalizeHost(new URL(origin).hostname);
    if (!targetHost || !windowHost) return true;
    const below = (host: string) => targetHost === host || targetHost.endsWith(`.${host}`);
    return below(APP_HOST) || below(windowHost);
  } catch {
    return true;
  }
}

/** Addresses a browser view or popup may load or follow (`safeWebUrl`):
 * http(s) without credentials or control characters, and never the app's own
 * host or reserved subdomains (`<slug>.localhost`, `*.<slug>.localhost`). */
export function safeWebUrl(url: string, origin: string): boolean {
  return isExternal(url) && !leadsToHub(url, origin);
}

// A page's scripts open windows without the user (Electron has no popup
// blocker) and each popup becomes a tab with a page of its own, so a guest
// opens at most POPUP_LIMIT of them within POPUP_WINDOW_MS.
export const POPUP_LIMIT = 3;
export const POPUP_WINDOW_MS = 10_000;

/** One view's gate for popups: the function says whether one more may
 * open now, and counts it. */
export function popupGate(now: () => number = Date.now): () => boolean {
  let opened: number[] = [];
  return () => {
    const at = now();
    opened = opened.filter((t) => at - t < POPUP_WINDOW_MS);
    if (opened.length >= POPUP_LIMIT) return false;
    opened.push(at);
    return true;
  };
}

// A page shown in a browser pane is any web page, not the app: camera,
// microphone, location, notifications, clipboard reads, passkeys and the rest
// would be granted to it without a prompt, since the app has none, so a
// browser profile grants only what a browser grants every page without
// asking: a video going full screen, and writing to the clipboard
// (`clipboard-sanitized-write`: navigator.clipboard.writeText and write() of
// plain text, HTML and PNG, which Chromium sanitizes), which every site's
// Copy button needs. Chromium lets it write only from a focused document, in
// a cross-origin frame only when its embedder delegates `clipboard-write`.
// Reading stays refused: `clipboard-read` (readText(), read(), and writes of
// unsanitized custom formats) and `deprecated-sync-clipboard-read`
// (execCommand('paste')); the user pastes with the keyboard or the Edit menu.
export const GUEST_PERMISSIONS: ReadonlySet<string> = new Set(['fullscreen', 'clipboard-sanitized-write']);

export function allowGuestPermission(permission: string): boolean {
  return GUEST_PERMISSIONS.has(permission);
}

/** The user agents a browser session may have (WEB_APP_USER_AGENTS of
 * backend/kernel/webapps/icons.ts): `standard` is Chromium's without
 * `Electron/…` and the app's name, what every partition has unless a Web App's
 * own profile asks for `embedded`, which keeps `Electron/…` (never the app's
 * name). A session has one of them for every page, frame, redirect and
 * request: none is chosen per address. */
export const BROWSER_USER_AGENT_MODES = ['standard', 'embedded'] as const;
export type BrowserUserAgentMode = (typeof BROWSER_USER_AGENT_MODES)[number];
export const DEFAULT_BROWSER_USER_AGENT_MODE: BrowserUserAgentMode = 'standard';

export function isBrowserUserAgentMode(v: unknown): v is BrowserUserAgentMode {
  return typeof v === 'string' && (BROWSER_USER_AGENT_MODES as readonly string[]).includes(v);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The user agent of a browser session in `mode`, from Electron's own
 * (`app.userAgentFallback` before the app changes it): the app's name
 * (`<appName>/…`, `<appSlug>/…`) is always removed, `Electron/…` unless the
 * mode is `embedded`. Only tokens are removed: the Chrome version and the
 * platform stay, so the Sec-CH-UA client hints (Chromium's brands, which
 * never name Electron) agree with it. */
export function browserUserAgent(baseUa: string, mode: BrowserUserAgentMode, appName: string, appSlug?: string): string {
  let ua = baseUa;
  const names = new Set([appName, appSlug].filter((n): n is string => Boolean(n)));
  for (const name of names) {
    ua = ua.replace(new RegExp(`\\s+${escapeRegExp(name)}/[^\\s]+`, 'gi'), '');
    ua = ua.replace(new RegExp(`^${escapeRegExp(name)}/[^\\s]+\\s*`, 'i'), '');
  }
  if (mode !== 'embedded') {
    ua = ua.replace(/\s+Electron\/[^\s]+/gi, '');
    ua = ua.replace(/^Electron\/[^\s]+\s*/i, '');
  }
  return ua.replace(/\s{2,}/g, ' ').trim();
}

/** Both user agents of browser sessions, computed once from Electron's own. */
export interface BrowserUserAgents {
  readonly standard: string;
  readonly embedded: string;
}

export function browserUserAgents(baseUa: string, appName: string, appSlug?: string): BrowserUserAgents {
  return {
    standard: browserUserAgent(baseUa, 'standard', appName, appSlug),
    embedded: browserUserAgent(baseUa, 'embedded', appName, appSlug),
  };
}

/** The Permissions-Policy a browser view's documents get where Electron shows
 * no WebAuthn UI (macOS and Linux): a page's `navigator.credentials.get()` or
 * `create()` with `publicKey` would otherwise wait with nothing on screen,
 * past its own timeout (Electron's authenticator delegate drops the timeout's
 * UI callback), so it is refused at once with `NotAllowedError` and the site
 * falls back to passwords. Windows hands requests to the system's WebAuthn
 * dialog (Chromium's WebAuthenticationUseNativeWinApi) and keeps them. */
export const WEBAUTHN_DENY_POLICY = 'publickey-credentials-get=(), publickey-credentials-create=()';

export function blocksWebAuthn(platform: string): boolean {
  return platform !== 'win32';
}

/** Response headers with WEBAUTHN_DENY_POLICY after the document's own
 * Permissions-Policy: a structured-field dictionary keeps a key's last
 * value, so the deny wins over what the site allows. */
export function withWebAuthnDenied(headers: Record<string, string[]> | undefined): Record<string, string[]> {
  const out: Record<string, string[]> = { ...(headers ?? {}) };
  const key = Object.keys(out).find((k) => k.toLowerCase() === 'permissions-policy') ?? 'Permissions-Policy';
  out[key] = [...(out[key] ?? []), WEBAUTHN_DENY_POLICY];
  return out;
}

/** Chromium features disabled for browser views: FedCM is disabled on every
 * platform; macOS platform passkey authenticators are also disabled so browser
 * views do not invoke macOS passkeys. */
export const DISABLED_BROWSER_FEATURES_BASE = ['FedCm'] as const;
export const DISABLED_BROWSER_FEATURES_MAC = ['WebAuthenticationMacOsPasskeys', 'WebAuthenticationTouchIdAuthenticator'] as const;

export function disabledBrowserFeatures(platform: string): readonly string[] {
  return platform === 'darwin'
    ? [...DISABLED_BROWSER_FEATURES_BASE, ...DISABLED_BROWSER_FEATURES_MAC]
    : [...DISABLED_BROWSER_FEATURES_BASE];
}

export interface CommandLineLike {
  getSwitchValue(switchName: string): string;
  appendSwitch(switchName: string, value?: string): void;
}

/** Merges browser security/compatibility `--disable-features` (FedCM off, no
 * macOS passkeys) into Electron's command line before `app.whenReady()`. */
export function applyBrowserSwitches(commandLine: CommandLineLike, platform: string): string {
  const existing = commandLine
    .getSwitchValue('disable-features')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const merged = [...existing];
  for (const feat of disabledBrowserFeatures(platform)) {
    if (!merged.includes(feat)) merged.push(feat);
  }
  const value = merged.join(',');
  commandLine.appendSwitch('disable-features', value);
  return value;
}
