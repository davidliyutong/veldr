// Which addresses a text of another origin (a document, a program's output)
// may make the page open. Both Markdown links and terminal links pass here.

import { APP_SLUG } from './brand';

// Browsers drop tabs, newlines and other controls from a URL before reading
// it (`java\nscript:` is `javascript:`), so the text is read cleaned the
// same way.
const dropped = /[\p{Cc}\p{Cf}\s]/gu;

/** Normalizes a URL hostname by lowercasing and stripping trailing DNS root dots. */
const normalizeHost = (hostname: string): string => hostname.toLowerCase().replace(/\.+$/, '');

function isLoopbackIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4 || parts[0] !== '127') return false;
  return parts.every((p) => /^\d{1,3}$/.test(p) && !(p.length > 1 && p[0] === '0') && Number(p) <= 255);
}

/** Whether a URL's host name is one of a computer's own loopback, as the
 * hub's guard reads a Host: `localhost` and the names below it (with or
 * without trailing DNS root dots), an address of 127.0.0.0/8, `[::1]`, and
 * such an IPv4 address written as an IPv6 one (`[::ffff:7f00:1]`). */
export function isLoopbackName(hostname: string): boolean {
  const h = normalizeHost(hostname);
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    isLoopbackIpv4(h) ||
    h === '[::1]' ||
    /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(h)
  );
}

/** The port a URL leads to: its own, else its scheme's. */
const portOf = (u: { port: string; protocol: string }): string => u.port || (u.protocol === 'https:' ? '443' : '80');

/** Where a page is: `location`'s fields that tell. */
export type PageAddress = Pick<Location, 'origin' | 'hostname' | 'port' | 'protocol'>;

/** The desktop app's own host: its windows' origin `https://<slug>.localhost`,
 * and below it remote hubs' windows and isolated VS Code views. The shell
 * intercepts it in every session; no program of a machine is ever there. */
const APP_HOST = `${APP_SLUG}.localhost`;

/** Whether u leads to the app itself: the page's origin (including
 * trailing-dot spellings), or `<slug>.localhost` or a name below it under
 * any scheme and port, which the desktop shell answers. No hub listens on
 * a loopback port for pages: every other loopback address is another
 * program's. The same rule as the desktop shell's (desktop/src/policy.ts
 * leadsToHub) and the hub's (plugins/browser/hub/webapps/url.ts isHubAddress),
 * run against spec/vectors/app-address.json. */
export function isOwnAddress(u: URL, page: PageAddress | undefined = globalThis.location): boolean {
  const targetHost = normalizeHost(u.hostname);
  if (targetHost === APP_HOST || targetHost.endsWith(`.${APP_HOST}`)) return true;
  if (!page) return false;
  if (u.origin === page.origin) return true;
  return u.protocol === page.protocol && targetHost === normalizeHost(page.hostname) && portOf(u) === portOf(page);
}

/** The URL as the browser will resolve it, when it is an absolute `http://`
 * or `https://` URL, or a `mailto:` one; undefined for the rest. `http:/x`
 * and `http:x` are relative references in a browser (they resolve against
 * the page), so only a scheme followed by `//` counts. A URL that leads to
 * the page's own server is refused too (isOwnAddress): a text must not lead
 * to the UI's own routes (`/api/...`), whatever way it spells them or names
 * their host. */
export function safeWebUrl(href: string): string | undefined {
  const clean = href.replace(dropped, '');
  const mail = /^mailto:/i.test(clean);
  if (!mail && !/^https?:\/\//i.test(clean)) return undefined;
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return undefined;
  }
  if (mail ? u.protocol !== 'mailto:' : (u.protocol !== 'http:' && u.protocol !== 'https:') || isOwnAddress(u)) return undefined;
  return u.href;
}
