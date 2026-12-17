// Desktop browser extractor & CDP automation bridge contracts and defensive
// output sanitizers for `list_browser`, `read_browser`, and `browser_act`
// (PLAN.md §9.3, §10).
//
// In desktop mode, a connected bridge reads a WebContentsView in an isolated
// read-only context and executes approved CDP 1.3 actions on demand; when
// desktop is offline it returns `unavailable`. In browser WebUI mode,
// cross-origin iframes return `unsupported`. Every returned payload is
// defensively stripped of form values, hidden content markers, Hub origins,
// and authentication/session data.
import { SLUG } from '../../../backend/shared/lib/brand.ts';
import { defaultRedactor, stripSensitiveUrlParts, truncateUtf8 } from '../../../backend/shared/lib/redact.ts';
import type {
  BrowserCaller,
  BrowserCdpAction,
  BrowserCdpActionResult,
  BrowserCdpBridge,
  BrowserCdpErrorCode,
  BrowserElementDescriptor,
  BrowserExtractorBridge,
  BrowserReadCode,
  BrowserReadResult,
  BrowserTakeoverStatus,
  BrowserViewInfo,
} from '../shared/types.ts';

const MAX_BROWSER_TEXT_BYTES = 64 * 1024;
const MAX_BROWSER_LINKS = 200;
const MAX_BROWSER_HEADINGS = 100;
const MAX_BROWSER_ELEMENTS = 200;
const MAX_BROWSER_URL_LEN = 8192;
const FORBIDDEN_URL_CHARS = /[\u0000-\u001f\u007f-\u009f\s]/;
const HUB_HOST = `${SLUG.toLowerCase()}.localhost`;

function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/\.+$/, '');
}

/** True when `raw` points at the desktop app's Hub host (`<slug>.localhost`,
 * `*.<slug>.localhost`) or any explicitly forbidden Hub origin. */
export function isHubOriginUrl(raw: string, forbiddenOrigins: readonly string[] = []): boolean {
  try {
    const parsed = new URL(raw);
    const host = normalizeHost(parsed.hostname);
    if (!host) return true;
    if (host === HUB_HOST || host.endsWith(`.${HUB_HOST}`)) return true;
    for (const orig of forbiddenOrigins) {
      try {
        const fp = new URL(orig);
        if (parsed.origin.toLowerCase() === fp.origin.toLowerCase()) return true;
        const fh = normalizeHost(fp.hostname);
        if (fh && (host === fh || host.endsWith(`.${fh}`))) return true;
      } catch {
        // ignore malformed forbidden origin entry
      }
    }
    return false;
  } catch {
    return true;
  }
}

/** Strict URL check for browser navigation / automation (`safeWebUrl` parity):
 * http(s) only, no control characters, no credentials in authority, never
 * Hub origins or reserved subdomains (`<slug>.localhost`, `*.<slug>.localhost`). */
export function isSafeBrowserAutomationUrl(raw: string, forbiddenOrigins: readonly string[] = []): boolean {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_BROWSER_URL_LEN) return false;
  if (FORBIDDEN_URL_CHARS.test(raw)) return false;
  if (!/^https?:\/\//i.test(raw)) return false;
  const afterScheme = raw.slice(raw.indexOf('://') + 3);
  const authEnd = afterScheme.search(/[/?#]/);
  const authority = authEnd >= 0 ? afterScheme.slice(0, authEnd) : afterScheme;
  if (authority.includes('@')) return false;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (!u.hostname || u.username || u.password) return false;
    if (isHubOriginUrl(raw, forbiddenOrigins)) return false;
    return true;
  } catch {
    return false;
  }
}

/** Strips credentials and sensitive query parameters from an external http(s) URL.
 * Returns empty string for non-http(s) URLs or Hub origins. */
export function sanitizeBrowserUrl(raw: string, forbiddenOrigins: readonly string[] = []): string {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (isHubOriginUrl(raw, forbiddenOrigins)) return '';
    return stripSensitiveUrlParts(u).toString();
  } catch {
    return '';
  }
}

/** Strips HTML form elements/values, hidden elements, script/style tags, and
 * auth strings from extracted browser document text. */
export function sanitizeExtractedText(raw: string): { text: string; truncated: boolean } {
  const htmlStripped = raw
    // Remove script, style, noscript, template, and hidden elements if raw HTML was ever passed.
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]+(?:\bhidden\b|aria-hidden\s*=\s*["']true["']|display\s*:\s*none|visibility\s*:\s*hidden)[^>]*>[\s\S]*?<\/[^>]+>/gi, '')
    // Strip form input/textarea/select tags and their values completely.
    .replace(/<input\b[^>]*\/?>/gi, '')
    .replace(/<(textarea|select)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    // Strip any remaining HTML tags.
    .replace(/<[^>]+>/g, ' ');
  const cleaned = defaultRedactor
    .redactText(htmlStripped)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return truncateUtf8(cleaned, MAX_BROWSER_TEXT_BYTES);
}

function sanitizeElements(raw: readonly BrowserElementDescriptor[] | undefined): BrowserElementDescriptor[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: BrowserElementDescriptor[] = [];
  for (const el of raw) {
    if (out.length >= MAX_BROWSER_ELEMENTS) break;
    if (!el || typeof el !== 'object') continue;
    const tag =
      typeof el.tag === 'string'
        ? el.tag
            .toLowerCase()
            .replace(/[^a-z0-9-]/g, '')
            .slice(0, 32)
        : '';
    if (!tag) continue;
    const type =
      typeof el.type === 'string'
        ? el.type
            .toLowerCase()
            .replace(/[^a-z0-9-]/g, '')
            .slice(0, 32)
        : undefined;
    if (tag === 'input' && (type === 'password' || type === 'hidden')) continue;
    const ref = typeof el.ref === 'string' && /^e\d{1,4}$/.test(el.ref) ? el.ref : undefined;
    const role =
      typeof el.role === 'string'
        ? el.role
            .toLowerCase()
            .replace(/[^a-z0-9-]/g, '')
            .slice(0, 64)
        : undefined;
    const name = typeof el.name === 'string' ? sanitizeExtractedText(el.name).text.slice(0, 256) : undefined;
    const href = typeof el.href === 'string' ? sanitizeBrowserUrl(el.href) || undefined : undefined;
    const selector = typeof el.selector === 'string' && !/[\x00-\x1f\x7f]/.test(el.selector) ? el.selector.slice(0, 512) : undefined;
    const x = typeof el.x === 'number' && Number.isFinite(el.x) ? Math.round(el.x) : undefined;
    const y = typeof el.y === 'number' && Number.isFinite(el.y) ? Math.round(el.y) : undefined;
    const disabled = el.disabled === true ? true : undefined;
    out.push({
      ...(ref ? { ref } : {}),
      tag,
      ...(role ? { role } : {}),
      ...(name ? { name } : {}),
      ...(type ? { type } : {}),
      ...(href ? { href } : {}),
      ...(selector ? { selector } : {}),
      ...(x !== undefined && y !== undefined ? { x, y } : {}),
      ...(disabled ? { disabled } : {}),
    });
  }
  return out;
}

/** Sanitizes a BrowserReadResult from any extractor implementation so form
 * values, hidden content, and auth data can never leak to an agent. */
export function sanitizeBrowserReadResult(result: BrowserReadResult): BrowserReadResult {
  if (result.status !== 'ok') {
    return {
      status: result.status,
      code: result.code ?? result.status,
      ...(result.message ? { message: result.message } : {}),
    };
  }
  const { text, truncated } = sanitizeExtractedText(result.text ?? '');
  const headings = (result.headings ?? [])
    .slice(0, MAX_BROWSER_HEADINGS)
    .map((h) => sanitizeExtractedText(h).text)
    .filter(Boolean);
  const links = (result.links ?? [])
    .slice(0, MAX_BROWSER_LINKS)
    .map((l) => ({
      text: sanitizeExtractedText(l.text).text.slice(0, 256),
      href: sanitizeBrowserUrl(l.href),
    }))
    .filter((l) => l.href !== '');
  const elements = sanitizeElements(result.elements);
  return {
    status: 'ok',
    ...(result.viewId ? { viewId: result.viewId } : {}),
    ...(result.url ? { url: sanitizeBrowserUrl(result.url) } : {}),
    ...(result.title ? { title: sanitizeExtractedText(result.title).text.slice(0, 256) } : {}),
    text,
    headings,
    links,
    ...(elements !== undefined ? { elements } : {}),
    truncated: Boolean(result.truncated || truncated),
  };
}

/** Sanitizes a BrowserCdpActionResult returned from Desktop so snapshot/navigate
 * payloads never leak form values, hidden content, Hub origins, or auth tokens. */
export function sanitizeBrowserCdpResult(result: BrowserCdpActionResult): BrowserCdpActionResult {
  if (result.status !== 'ok' || !result.data) {
    return {
      status: result.status,
      ...(result.code ? { code: result.code } : {}),
      ...(result.message ? { message: result.message } : {}),
      viewId: result.viewId,
      action: result.action,
    };
  }
  const data: Record<string, unknown> = { ...result.data };
  if (typeof data.url === 'string') {
    data.url = sanitizeBrowserUrl(data.url);
  }
  if (typeof data.title === 'string') {
    data.title = sanitizeExtractedText(data.title).text.slice(0, 256);
  }
  if (typeof data.text === 'string') {
    const clean = sanitizeExtractedText(data.text);
    data.text = clean.text;
    if (clean.truncated) data.truncated = true;
  }
  if (Array.isArray(data.elements)) {
    data.elements = sanitizeElements(data.elements as BrowserElementDescriptor[]) ?? [];
  }
  return {
    status: 'ok',
    viewId: result.viewId,
    action: result.action,
    data,
  };
}

export type BrowserBridgeFailureStatus = 'unsupported' | 'unavailable';

/** True for a plain browser WebUI caller (remote client not relayed through a node). */
export function isPlainWebUi(ctx: Pick<BrowserCaller, 'client' | 'viaNode'>): boolean {
  return ctx.client === 'remote' && !ctx.viaNode;
}

export function browserFailureStatus(ctx: Pick<BrowserCaller, 'client' | 'viaNode'>): BrowserBridgeFailureStatus {
  return isPlainWebUi(ctx) ? 'unsupported' : 'unavailable';
}

export function browserListFailure(status: BrowserBridgeFailureStatus): {
  status: BrowserBridgeFailureStatus;
  code: BrowserBridgeFailureStatus;
  views: BrowserViewInfo[];
} {
  return { status, code: status, views: [] };
}

export function browserReadFailure(
  status: BrowserBridgeFailureStatus,
  opts?: { code?: BrowserReadCode; message?: string },
): BrowserReadResult {
  return {
    status,
    code: opts?.code ?? status,
    message:
      opts?.message ??
      (status === 'unsupported' ? 'cross-origin iframe reading is unsupported in WebUI' : 'desktop browser extractor is offline'),
  };
}

export function browserCdpFailure(
  viewId: string,
  action: BrowserCdpAction,
  status: Exclude<BrowserCdpActionResult['status'], 'ok'>,
  opts?: { code?: BrowserCdpErrorCode; message?: string },
): BrowserCdpActionResult {
  const defaultMessage =
    status === 'unsupported'
      ? 'CDP browser automation is unsupported in WebUI'
      : status === 'unavailable'
        ? 'desktop browser automation controller is offline'
        : status === 'user_takeover'
          ? 'user took control of browser view'
          : 'desktop browser automation call failed';
  return {
    status,
    code: opts?.code ?? (status === 'error' ? 'action_failed' : status),
    message: opts?.message ?? defaultMessage,
    viewId,
    action,
  };
}

export function browserTakeoverFailure(viewId: string, status: BrowserBridgeFailureStatus): BrowserTakeoverStatus {
  return { status, code: status, viewId, takenOver: false };
}

/** Default bridge when no desktop extractor is attached:
 * - plain browser WebUI -> `unsupported` (cross-origin iframe cannot be read)
 * - desktop/remote/Node-relayed when offline -> `unavailable` */
export function defaultBrowserExtractorBridge(): BrowserExtractorBridge {
  return {
    async listViews(ctx) {
      return browserListFailure(browserFailureStatus(ctx));
    },
    async readView(_viewId, ctx) {
      return browserReadFailure(browserFailureStatus(ctx));
    },
  };
}

/** Default CDP automation bridge when no desktop client is attached:
 * - plain browser WebUI -> `unsupported`
 * - desktop/remote/Node-relayed when offline -> `unavailable` */
export function defaultBrowserCdpBridge(): BrowserCdpBridge {
  return {
    async act(req, ctx) {
      return browserCdpFailure(req.viewId, req.action, browserFailureStatus(ctx));
    },
    async takeOver(viewId, ctx) {
      return browserTakeoverFailure(viewId, browserFailureStatus(ctx));
    },
    async reauthorize(viewId, ctx) {
      return browserTakeoverFailure(viewId, browserFailureStatus(ctx));
    },
    async takeoverStatus(viewId, ctx) {
      return browserTakeoverFailure(viewId, browserFailureStatus(ctx));
    },
  };
}
