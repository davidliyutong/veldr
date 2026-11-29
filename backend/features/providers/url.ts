// An API entry's base URL (SECURITY.md, AI providers): https to any host;
// plain http only to this host, a private network or a .local name, where
// endpoints such as Ollama or LM Studio listen. No credentials, query or
// fragment in it: the key travels in a header, never in the URL. Only
// admins set it; the hub's requests to it refuse redirects.
import { isIP } from 'node:net';

/** The URL normalized (no trailing slash), or why it is refused. */
export function checkBaseUrl(raw: string): { ok: true; url: string } | { ok: false; why: string } {
  const text = raw.trim();
  if (!text) return { ok: false, why: 'empty' };
  if (text.length > 512) return { ok: false, why: 'too long' };
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return { ok: false, why: 'not a URL' };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false, why: 'only http and https' };
  if (u.username || u.password) return { ok: false, why: 'credentials in the URL' };
  if (u.search || u.hash) return { ok: false, why: 'query or fragment in the URL' };
  if (u.protocol === 'http:' && !privateHost(u.hostname)) return { ok: false, why: 'http only to this host or a private network' };
  const path = u.pathname.replace(/\/+$/, '');
  return { ok: true, url: `${u.protocol}//${u.host}${path}` };
}

/** The host part of a base URL, for audit records. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/** Whether host names this host, a private network (RFC 1918, link-local,
 * unique local IPv6) or a .local name. */
export function privateHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  const v = isIP(h);
  if (v === 4) {
    const [a, b] = h.split('.').map(Number) as [number, number];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (v === 6) {
    if (h === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
    if (mapped) return privateHost(mapped[1]!);
    const first = parseInt(h.split(':')[0] || '0', 16);
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
  }
  return false;
}
