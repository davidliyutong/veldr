// An API entry's base URL (SECURITY.md, AI providers): https to any host;
// plain http only to this host, a private network or a .local name, where
// endpoints such as Ollama or LM Studio listen. No credentials, query or
// fragment in it: the key travels in a header, never in the URL. Only
// admins set it; the hub's requests to it refuse redirects.
import { isPrivateNetworkHost } from '../../../backend/plugin-api/network.ts';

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
  if (u.search || u.hash || text.includes('?') || text.includes('#')) return { ok: false, why: 'query or fragment in the URL' };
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

/** Whether host names this host, a private network (loopback, 0.0.0.0/8,
 * RFC 1918, 100.64/10 CGNAT, link-local, unique local IPv6, or
 * IPv4-mapped/compatible/translated/NAT64 IPv6 carrying one of those private
 * IPv4s) or a valid `.localhost`/`.local` name. Excludes Teredo, documentation,
 * benchmarking, multicast, discard, and empty-label hosts. */
export function privateHost(host: string): boolean {
  return isPrivateNetworkHost(host);
}
