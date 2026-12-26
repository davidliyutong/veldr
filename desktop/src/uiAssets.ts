// The UI's static files, which the shell serves itself to its windows: the
// built web UI (renderer/dist) from its own resources. Only declared navigation
// paths receive index.html. Every file must resolve below the root.
import { requestPath } from './paths';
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

const APP_CSP = appCSP();

/** Maximum verified `assets/*` path mappings cached per `dirAssets` instance. */
const MAX_CACHED_ASSET_PATHS = 512;

export interface DirAssetsFs {
  readonly realpath: (path: string, cb: (err: NodeJS.ErrnoException | null, resolvedPath: string) => void) => void;
  readonly stat: (path: string, cb: (err: NodeJS.ErrnoException | null, stats: fs.Stats) => void) => void;
  readonly readFile: (path: string, cb: (err: NodeJS.ErrnoException | null, data: Buffer) => void) => void;
}

export interface DirAssetsOptions {
  readonly fs?: DirAssetsFs;
  readonly maxCachedPaths?: number;
}

const DEFAULT_FS: DirAssetsFs = {
  realpath: (path, cb) => fs.realpath(path, cb),
  stat: (path, cb) => fs.stat(path, cb),
  readFile: (path, cb) => fs.readFile(path, cb),
};

/** Zero-copy Uint8Array view over a Node Buffer's exact slice. */
export function bufferView(body: Buffer): Uint8Array<ArrayBuffer> {
  return new Uint8Array(body.buffer as ArrayBuffer, body.byteOffset, body.byteLength);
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
export function dirAssets(root: string, options: DirAssetsOptions = {}): ShellAssets {
  const fsOps = options.fs ?? DEFAULT_FS;
  const maxCachedPaths = options.maxCachedPaths ?? MAX_CACHED_ASSET_PATHS;
  const verifiedAssetPaths = new Map<string, string>();
  let realRoot: Promise<string> | undefined;
  const rootOf = () =>
    (realRoot ??= call<string>((cb) => fsOps.realpath(root, cb)).catch((e: unknown) => {
      realRoot = undefined;
      throw e;
    }));
  const rememberAssetPath = (name: string, real: string) => {
    if (maxCachedPaths <= 0) return;
    verifiedAssetPaths.delete(name);
    verifiedAssetPaths.set(name, real);
    while (verifiedAssetPaths.size > maxCachedPaths) {
      const oldest = verifiedAssetPaths.keys().next().value;
      if (oldest === undefined) break;
      verifiedAssetPaths.delete(oldest);
    }
  };
  /** The bytes of a regular file below the root, or undefined. */
  const read = async (name: string, immutable: boolean): Promise<Buffer | undefined> => {
    if (immutable) {
      const cachedReal = verifiedAssetPaths.get(name);
      if (cachedReal !== undefined) {
        verifiedAssetPaths.delete(name);
        verifiedAssetPaths.set(name, cachedReal);
        try {
          return await call<Buffer>((cb) => fsOps.readFile(cachedReal, cb));
        } catch {
          if (verifiedAssetPaths.get(name) === cachedReal) verifiedAssetPaths.delete(name);
          return undefined;
        }
      }
    }
    try {
      const base = await rootOf();
      const real = await call<string>((cb) => fsOps.realpath(join(base, ...name.split('/')), cb));
      if (!real.startsWith(base.endsWith(sep) ? base : base + sep)) return undefined;
      const st = await call<fs.Stats>((cb) => fsOps.stat(real, cb));
      if (!st.isFile()) return undefined;
      const body = await call<Buffer>((cb) => fsOps.readFile(real, cb));
      if (immutable) rememberAssetPath(name, real);
      return body;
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
    const target = requestPath(req);
    if (!target) return refusal(400, 'bad_request', 'invalid path');
    if (target !== 'navigation' && target !== 'file') return refusal(404, 'not_found', 'no such file');
    const name = target === 'navigation' ? 'index.html' : fileOf(decodeURIComponent(new URL(req.url).pathname));
    const immutable = Boolean(name?.startsWith('assets/'));
    const body = name && (await read(name, immutable));
    if (!name || !body) return refusal(404, 'not_found', 'no such file');
    const headers = new Headers({
      'Content-Type': mimeOf(name),
      'Content-Length': String(body.byteLength),
      'Content-Security-Policy': APP_CSP,
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      ...SECURITY_HEADERS,
    });
    return new Response(method === 'HEAD' ? null : bufferView(body), { status: 200, headers });
  };
}
