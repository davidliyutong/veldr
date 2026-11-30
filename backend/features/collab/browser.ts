// Desktop browser extractor bridge contract and defensive output sanitizer
// for `list_browser` and `read_browser` (PLAN.md §9.3).
//
// In desktop mode, a connected extractor bridge reads a WebContentsView in an
// isolated read-only context; when desktop is offline it returns `unavailable`.
// In browser WebUI mode, cross-origin iframes return `unsupported`.
// Every returned document payload is defensively stripped of form values,
// hidden content markers, and authentication/session data.
import type { BrowserExtractorBridge, BrowserReadResult } from './types.ts';

const MAX_BROWSER_TEXT_BYTES = 64 * 1024;
const MAX_BROWSER_LINKS = 200;
const MAX_BROWSER_HEADINGS = 100;

/** Auth / cookie / token patterns scrubbed from extracted browser text and URLs. */
const AUTH_LINE_RE =
  /(?:^|\b)(?:authorization\s*:\s*[^\n]+|cookie\s*:\s*[^\n]+|set-cookie\s*:\s*[^\n]+|x-csrf-token\s*:\s*[^\n]+|bearer\s+[A-Za-z0-9._~+/=-]{16,}|basic\s+[A-Za-z0-9+/=]{12,})/gi;
const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'id_token',
  'refresh_token',
  'auth',
  'authorization',
  'api_key',
  'apikey',
  'key',
  'secret',
  'password',
  'passwd',
  'session',
  'session_id',
  'sid',
  'code',
  'jwt',
  'csrf',
]);

/** Strips credentials and sensitive query parameters from a URL string. */
export function sanitizeBrowserUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    u.username = '';
    u.password = '';
    for (const k of [...u.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(k.toLowerCase())) u.searchParams.delete(k);
    }
    return u.toString();
  } catch {
    return '';
  }
}

/** Strips HTML form elements/values, hidden elements, script/style tags, and
 * auth strings from extracted browser document text. */
export function sanitizeExtractedText(raw: string): { text: string; truncated: boolean } {
  let s = raw
    // Remove script, style, noscript, template, and hidden elements if raw HTML was ever passed.
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]+(?:\bhidden\b|aria-hidden\s*=\s*["']true["']|display\s*:\s*none|visibility\s*:\s*hidden)[^>]*>[\s\S]*?<\/[^>]+>/gi, '')
    // Strip form input/textarea/select tags and their values completely.
    .replace(/<input\b[^>]*\/?>/gi, '')
    .replace(/<(textarea|select)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    // Strip any remaining HTML tags.
    .replace(/<[^>]+>/g, ' ')
    // Redact auth headers / cookies / bearer tokens.
    .replace(AUTH_LINE_RE, '[redacted]')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  let truncated = false;
  if (Buffer.byteLength(s, 'utf8') > MAX_BROWSER_TEXT_BYTES) {
    // Trim cleanly within UTF-8 byte cap.
    const buf = Buffer.from(s, 'utf8').subarray(0, MAX_BROWSER_TEXT_BYTES);
    s = buf.toString('utf8');
    truncated = true;
  }
  return { text: s, truncated };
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
  return {
    status: 'ok',
    ...(result.viewId ? { viewId: result.viewId } : {}),
    ...(result.url ? { url: sanitizeBrowserUrl(result.url) } : {}),
    ...(result.title ? { title: sanitizeExtractedText(result.title).text.slice(0, 256) } : {}),
    text,
    headings,
    links,
    truncated: Boolean(result.truncated || truncated),
  };
}

/** Default bridge when no desktop extractor is attached:
 * - browser WebUI -> `unsupported` (cross-origin iframe cannot be read)
 * - desktop/remote when offline -> `unavailable` */
export function defaultBrowserExtractorBridge(): BrowserExtractorBridge {
  return {
    async listViews(ctx) {
      if (ctx.client === 'browser') {
        return { status: 'unsupported', code: 'unsupported', views: [] };
      }
      return { status: 'unavailable', code: 'unavailable', views: [] };
    },
    async readView(_viewId, ctx) {
      if (ctx.client === 'browser') {
        return {
          status: 'unsupported',
          code: 'unsupported',
          message: 'cross-origin iframe reading is unsupported in WebUI',
        };
      }
      return {
        status: 'unavailable',
        code: 'unavailable',
        message: 'desktop browser extractor is offline',
      };
    },
  };
}
