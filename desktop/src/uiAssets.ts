// The UI's static files, which the shell serves itself to its windows: the
// built web UI (renderer/dist) from its own resources (app.asar/ui packaged,
// <repo>/renderer/dist unpackaged; platform.ts uiDir), for every request of a
// window's origin that is no route of a hub (isShellAsset of
// backend/kernel/ownership.ts; protocol.ts). The hubs carry no UI: a
// remote hub's windows get the same files at their own origin.
//
// A path names a file only when every segment is made of
// [A-Za-z0-9._@~+-], is not "." or "..", and the file it resolves to is a
// regular file below the root (no symbolic link leads out). A missing file
// below assets/ is 404; any other path gets the app shell (index.html),
// whose client-side routes (`/`, `/window/tab`, `/m/:id/gui/:win`) it is.
import * as fs from 'node:fs';
import { join, sep } from 'node:path';
import { SECURITY_HEADERS } from '../../backend/shared/lib/securityHeaders';
import { appCSP } from './csp';
import type { InterceptedRequest } from './protocol';

/** Where a window's request for the UI's files is answered: its own origin
 * (the app's, or a remote hub window's), and the network for a proxy. */
export interface AssetContext {
  readonly origin: string;
  readonly bypass: (req: Request) => Promise<Response>;
}

/** Answers a window's GET or HEAD for the UI's files. */
export type ShellAssets = (req: InterceptedRequest, at: AssetContext) => Promise<Response>;

const SEGMENT = /^[A-Za-z0-9._@~+-]+$/;

/** The MIME types of the files the built UI has; anything else is bytes. */
const MIME: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  wasm: 'application/wasm',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  svg: 'image/svg+xml',
  bcmap: 'application/octet-stream',
  pfb: 'application/x-font-type1',
  icc: 'application/vnd.iccprofile',
  md: 'text/markdown; charset=utf-8',
  json: 'application/json',
};

/** The MIME type of a file by its name's extension. */
export function mimeOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return (dot >= 0 && MIME[name.slice(dot + 1).toLowerCase()]) || 'application/octet-stream';
}

/** The file a decoded path names below the root ("index.html" for "/"),
 * or undefined when it cannot name one. */
export function fileOf(decodedPath: string): string | undefined {
  if (decodedPath === '/') return 'index.html';
  if (!decodedPath.startsWith('/')) return undefined;
  const segs = decodedPath.slice(1).split('/');
  // No dotfile, and no name Windows would read as another (a trailing dot
  // or space): the built UI has neither.
  if (!segs.every((s) => SEGMENT.test(s) && !s.startsWith('.') && !s.endsWith('.') && !s.endsWith(' '))) return undefined;
  return segs.join('/');
}

const call = <T>(f: (cb: (err: NodeJS.ErrnoException | null, v: T) => void) => void): Promise<T> =>
  new Promise((resolve, reject) => f((err, v) => (err ? reject(err) : resolve(v))));

/** An answer the shell refuses or cannot give. */
function refusal(status: number, error: string, message: string): Response {
  return Response.json({ error, message }, { status, headers: { 'Cache-Control': 'no-store', ...SECURITY_HEADERS } });
}

/** The UI's files below root, a directory of the file system (Electron
 * reads app.asar's as one). The fs calls are the callback ones, which
 * Electron's asar support covers. */
export function dirAssets(root: string): ShellAssets {
  let realRoot: Promise<string> | undefined;
  const rootOf = () =>
    (realRoot ??= call<string>((cb) => fs.realpath(root, cb)).catch((e: unknown) => {
      realRoot = undefined;
      throw e;
    }));
  /** The bytes of a regular file below the root, or undefined. */
  const read = async (name: string): Promise<Buffer | undefined> => {
    try {
      const base = await rootOf();
      const real = await call<string>((cb) => fs.realpath(join(base, ...name.split('/')), cb));
      if (!real.startsWith(base.endsWith(sep) ? base : base + sep)) return undefined;
      const st = await call<fs.Stats>((cb) => fs.stat(real, cb));
      if (!st.isFile()) return undefined;
      return await call<Buffer>((cb) => fs.readFile(real, cb));
    } catch {
      return undefined;
    }
  };
  return async (req, at) => {
    if (req.initiatorOrigin !== undefined && req.initiatorOrigin !== at.origin) {
      return refusal(403, 'origin_not_allowed', 'origin not allowed');
    }
    const method = req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return refusal(405, 'method_not_allowed', 'method not allowed');
    let decoded: string;
    try {
      decoded = decodeURIComponent(new URL(req.url).pathname);
    } catch {
      return refusal(400, 'bad_request', 'invalid path');
    }
    let name = fileOf(decoded);
    let body = name ? await read(name) : undefined;
    if (!body) {
      if (decoded.startsWith('/assets/')) return refusal(404, 'not_found', 'no such file');
      name = 'index.html';
      body = await read(name);
      if (!body) return refusal(404, 'not_found', 'the UI is not built');
    }
    const headers = new Headers({
      'Content-Type': mimeOf(name!),
      'Content-Length': String(body.byteLength),
      'Content-Security-Policy': appCSP(),
      'Cache-Control': name!.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      ...SECURITY_HEADERS,
    });
    return new Response(method === 'HEAD' ? null : new Uint8Array(body), { status: 200, headers });
  };
}
