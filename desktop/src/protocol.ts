// Protocol handlers for the app's session and isolated VS Code partitions:
//
// 1. App session (`serveApp`) and remote hub windows' sessions
//    (`serveRemoteHub`): intercept the window's origin; the UI's static files
//    (`isShellAsset` of backend/kernel/ownership.ts) are the shell's own
//    (uiAssets.ts, or the Vite dev proxy in development), every other request
//    goes to the hub (a remote one's through its router); requests to other
//    hosts go to the network as without the handler.
//
// 2. Isolated VS Code partition (`serveCodeOrigin`): intercepts `https` on a
//    per-(hubId, machineId) partition `persist:code-<hubLabel>_<machineLabel>`
//    and forwards ONLY requests to `https://<machineLabel>.code.<hubLabel>.<slug>.localhost`
//    whose path targets that exact machine's code-server proxy (`/m/<id>/code/*`)
//    or code-server preparation status/start (`/api/m/<id>/code/status`,
//    `POST /api/m/<id>/code/start`). All other Hub APIs, other machines,
//    code-server port proxy routes (`/proxy/`, `/absproxy/`), and `APP_ORIGIN`
//    are refused with 403; external HTTPS hosts (extension marketplace) pass
//    through to the network.
//
// What Chromium does for a request over the network it does not do for
// one a handler answers: the handler sees no Origin header (Electron also
// removes an "Origin: null") and no Sec-Fetch-* headers, and any page may
// read the answer, CORS or not. The main process therefore checks
// `initiatorOrigin` (which the page cannot forge) and passes the verified
// Origin to the hub.
import type { ChannelHead } from '../../backend/shared/proto/hublink/bridge';
import { isShellAsset } from '../../backend/kernel/ownership';
import { APP_HOST, APP_ORIGIN, parseRemoteHubOrigin } from './origin';
import type { ShellAssets } from './uiAssets';

const normalizeHost = (host: string) => host.toLowerCase().replace(/\.+$/, '');

/** Whether url is of the app's origin. */
export function forHub(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.host === APP_HOST;
  } catch {
    return false;
  }
}

/** Whether hostname is the app's own host or any reserved subdomain below it
 * (e.g. isolated VS Code origins or remote hub origins). */
export function isReservedAppHost(hostname: string): boolean {
  const h = normalizeHost(hostname);
  return h === APP_HOST || h.endsWith(`.${APP_HOST}`);
}

/** What the handler uses of a session (Electron's Session). */
export interface HandlingSession {
  protocol: { handle(scheme: string, handler: (req: Request) => Response | Promise<Response>): void };
  fetch(req: Request, init: { bypassCustomProtocolHandlers: boolean }): Promise<Response>;
}

/** A request as Electron hands it to a protocol handler. */
export type InterceptedRequest = Request & { initiatorOrigin?: string };

export interface ServeAppOptions {
  /** The UI's static files (uiAssets.ts dirAssets; in development the Vite
   * proxy, devMode.ts). */
  assets: ShellAssets;
}

/** Whether a request of a window's origin is for the UI's static files. */
function forAssets(req: Request): boolean {
  try {
    return isShellAsset(req.method, new URL(req.url).pathname);
  } catch {
    return false;
  }
}

/** Intercepts https in ses: of the app's origin, the UI's files are the
 * shell's (options.assets) and every other request goes to hub with the
 * origin of the page that made it. */
export function serveApp(
  ses: HandlingSession,
  hub: { request(req: Request, origin: string | undefined): Promise<Response> },
  options: ServeAppOptions,
): void {
  const bypass = (req: Request) => ses.fetch(req, { bypassCustomProtocolHandlers: true });
  ses.protocol.handle('https', (req: InterceptedRequest) => {
    if (!forHub(req.url)) return bypass(req);
    if (forAssets(req)) return options.assets(req, { origin: APP_ORIGIN, bypass });
    return hub.request(req, req.initiatorOrigin);
  });
}

/** Intercepts https in a remote hub window's partition (`persist:hub-<hubId>`):
 * - Of `hubOrigin` (`https://<hubId>.hub.<slug>.localhost`), the UI's files are
 *   the shell's (options.assets, at that origin); every other request goes
 *   through `router` (which dispatches `ui` routes to the local built-in Hub
 *   and `backend` routes over the remote hublink session).
 * - Requests to `APP_ORIGIN` or any other `*.<slug>.localhost` host are refused
 *   with 403 so a remote window cannot reach the local backend or another hub directly.
 * - External HTTPS hosts bypass to the network. */
export function serveRemoteHub(
  ses: HandlingSession,
  router: { request(req: Request, origin: string | undefined): Promise<Response> },
  hubOrigin: string,
  options: ServeAppOptions,
): void {
  const parsed = parseRemoteHubOrigin(hubOrigin);
  if (!parsed) throw new Error(`invalid remote hub origin: ${hubOrigin}`);
  const expectedHost = new URL(hubOrigin).host.toLowerCase();
  const bypass = (req: Request) => ses.fetch(req, { bypassCustomProtocolHandlers: true });
  ses.protocol.handle('https', (req: InterceptedRequest) => {
    let u: URL;
    try {
      u = new URL(req.url);
    } catch {
      return new Response('bad request', { status: 400 });
    }
    if (u.protocol === 'https:' && u.host.toLowerCase() === expectedHost) {
      if (isShellAsset(req.method, u.pathname)) return options.assets(req, { origin: hubOrigin, bypass });
      return router.request(req, req.initiatorOrigin);
    }
    if (isReservedAppHost(u.hostname)) {
      return new Response('forbidden', { status: 403 });
    }
    return bypass(req);
  });
}

/** Builds a WebSocket ChannelHead for a window at `expectedOrigin` (`APP_ORIGIN`
 * or `https://<hubId>.hub.<slug>.localhost`). */
export function windowChannelHead(
  frameOrigin: string | undefined,
  expectedOrigin: string,
  path: unknown,
  protocols: unknown,
): ChannelHead | undefined {
  if (frameOrigin !== expectedOrigin) return undefined;
  if (typeof path !== 'string' || path.length > 8192 || !path.startsWith('/') || path.startsWith('//')) return undefined;
  let u: URL;
  try {
    u = new URL(path, expectedOrigin);
  } catch {
    return undefined;
  }
  if (u.origin !== expectedOrigin) return undefined;
  if (
    !Array.isArray(protocols) ||
    protocols.length > 16 ||
    !protocols.every((p) => typeof p === 'string' && /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/.test(p))
  ) {
    return undefined;
  }
  const headers: [string, string][] = [
    ['host', u.host],
    ['origin', expectedOrigin],
    ['upgrade', 'websocket'],
    ['connection', 'Upgrade'],
  ];
  if (protocols.length) headers.push(['sec-websocket-protocol', protocols.join(', ')]);
  return { url: u.href, headers };
}

/** Binding of an isolated VS Code partition to a single `(hubId, machineId)`. */
export interface CodeOriginBinding {
  readonly hubId: string;
  readonly machineId: string;
  readonly host: string;
  readonly origin: string;
}

function isPortProxySubpath(subpath: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(subpath);
  } catch {
    // Malformed percent encoding is refused closed.
    return true;
  }
  const collapsed = decoded.replace(/^\/+/, '/').toLowerCase();
  return ['/proxy', '/absproxy'].some((p) => collapsed === p || collapsed.startsWith(`${p}/`));
}

/** Rejects backslashes, malformed percent encodings, control characters, and
 * encoded dot/separator segments (`%2e`, `%2e%2e`, `%2f`, `%5c`) that could
 * bypass URL normalization or downstream path routers. */
function hasUnsafePathSegments(pathname: string): boolean {
  if (pathname.includes('\\')) return true;
  for (const seg of pathname.split('/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return true;
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || /[\u0000-\u001f\u007f]/.test(decoded)) {
      return true;
    }
  }
  return false;
}

/** Whether `pathname` (with `method`) is strictly permitted for an isolated
 * VS Code view bound to `machineId`:
 * - `/m/<encodedMachineId>/code` and `/m/<encodedMachineId>/code/*` (except port proxy)
 * - `GET /api/m/<encodedMachineId>/code/status` and `POST /api/m/<encodedMachineId>/code/start`
 *   (used by the loading page while preparing code-server).
 * Rejects path traversal (raw or percent-encoded), double-slash port proxy paths,
 * other machines, and every other Hub route. */
export function isAllowedCodePath(pathname: string, method: string, machineId: string, websocketOnly = false): boolean {
  if (!pathname.startsWith('/') || pathname.includes('\\')) return false;
  let normalized: string;
  try {
    const u = new URL(pathname, APP_ORIGIN);
    if (u.origin !== APP_ORIGIN) return false;
    normalized = u.pathname;
  } catch {
    return false;
  }
  if (hasUnsafePathSegments(normalized)) return false;

  const encodedId = encodeURIComponent(machineId);
  const codeBase = `/m/${encodedId}/code`;
  if (normalized === codeBase || normalized.startsWith(`${codeBase}/`)) {
    const below = normalized.slice(codeBase.length) || '/';
    return !isPortProxySubpath(below);
  }
  if (websocketOnly) return false;
  const upper = method.toUpperCase();
  if (upper === 'GET' && normalized === `/api/m/${encodedId}/code/status`) return true;
  if (upper === 'POST' && normalized === `/api/m/${encodedId}/code/start`) return true;
  return false;
}

/** Rewrites an intercepted request from an isolated VS Code origin to the
 * Hub's internal origin while stripping caller-supplied Host/Origin headers. */
function rewriteToHub(req: Request, u: URL): Request {
  const headers = new Headers();
  req.headers.forEach((v, k) => {
    const lower = k.toLowerCase();
    if (lower === 'host' || lower === 'origin') return;
    headers.append(k, v);
  });
  headers.set('host', APP_HOST);
  const target = new URL(u.pathname + u.search, APP_ORIGIN);
  const init: RequestInit & { duplex?: 'half' } = {
    method: req.method,
    headers,
    signal: req.signal,
  };
  if (req.body !== null && req.method !== 'GET' && req.method !== 'HEAD') {
    init.body = req.body;
    init.duplex = 'half';
  }
  return new Request(target, init);
}

/** Intercepts https in an isolated VS Code partition:
 * - Requests to `binding.origin` are checked against `binding.origin` initiator
 *   and `isAllowedCodePath(..., binding.machineId)` before forwarding to `hub`.
 * - Requests to `APP_ORIGIN` or any other `*.<slug>.localhost` host are refused
 *   with 403 (never reaching the Hub or another machine's workbench).
 * - External HTTPS requests (marketplace/extensions) bypass to the network. */
export function serveCodeOrigin(
  ses: HandlingSession,
  hub: { request(req: Request, origin: string | undefined): Promise<Response> },
  binding: CodeOriginBinding,
): void {
  const bypass = (req: Request) => ses.fetch(req, { bypassCustomProtocolHandlers: true });
  const expectedHost = binding.host.toLowerCase();
  ses.protocol.handle('https', (req: InterceptedRequest) => {
    let u: URL;
    try {
      u = new URL(req.url);
    } catch {
      return new Response('bad request', { status: 400 });
    }
    if (u.protocol === 'https:' && u.host.toLowerCase() === expectedHost) {
      if (req.initiatorOrigin !== undefined && req.initiatorOrigin !== binding.origin) {
        return new Response('forbidden', { status: 403 });
      }
      if (!isAllowedCodePath(u.pathname, req.method, binding.machineId)) {
        return new Response('forbidden', { status: 403 });
      }
      const forwarded = rewriteToHub(req, u);
      return hub.request(forwarded, req.initiatorOrigin !== undefined ? APP_ORIGIN : undefined);
    }
    if (isReservedAppHost(u.hostname)) {
      return new Response('forbidden', { status: 403 });
    }
    return bypass(req);
  });
}

/** Builds a WebSocket ChannelHead for an isolated VS Code view frame:
 * strictly enforces exact `binding.origin` and `/m/<machineId>/code/*` path
 * (never `/ws`, never `/api/v1/term`, never other machines, never port proxy). */
export function codeChannelHead(
  frameOrigin: string | undefined,
  binding: CodeOriginBinding,
  path: unknown,
  protocols: unknown,
): ChannelHead | undefined {
  if (frameOrigin !== binding.origin) return undefined;
  if (typeof path !== 'string' || path.length > 8192 || !path.startsWith('/') || path.startsWith('//')) return undefined;
  let u: URL;
  try {
    u = new URL(path, binding.origin);
  } catch {
    return undefined;
  }
  if (u.origin !== binding.origin) return undefined;
  if (!isAllowedCodePath(u.pathname, 'GET', binding.machineId, true)) return undefined;
  if (
    !Array.isArray(protocols) ||
    protocols.length > 16 ||
    !protocols.every((p) => typeof p === 'string' && /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/.test(p))
  ) {
    return undefined;
  }
  const hubUrl = new URL(u.pathname + u.search, APP_ORIGIN);
  const headers: [string, string][] = [
    ['host', APP_HOST],
    ['origin', APP_ORIGIN],
    ['upgrade', 'websocket'],
    ['connection', 'Upgrade'],
  ];
  if (protocols.length) headers.push(['sec-websocket-protocol', protocols.join(', ')]);
  return { url: hubUrl.href, headers };
}
