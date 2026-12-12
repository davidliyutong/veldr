// Single source of truth for classifying HTTP routes into hublink L1 stream
// kinds (and therefore lane pairs). Shared across the desktop stdio mux,
// remote desktop router, hub-to-hub client, Mobile PWA, and E2E harness.
//
// Zero Node APIs: imported directly by browser bundles (Mobile PWA).
import type { StreamKind } from './frame';

export type HttpStreamKind = Extract<StreamKind, 'request' | 'upload' | 'download'>;

const UPLOAD_PATH_RE = /^\/api\/m\/[^/]+\/(?:upload|copy-from|p\/files\/(?:upload|write|copy-from))$/;
const DOWNLOAD_PATH_RE = /^\/api\/m\/[^/]+\/(?:download|file)$/;
const CODE_PROXY_PATH_RE = /^\/m\/[^/]+\/code(?:\/|$)/;

/** Selects the hublink L1 stream kind for an HTTP request so bulk file
 * transfers and code-server proxy traffic ride the bulk lane rather than
 * blocking control requests or interactive events. */
export function classifyHttpStreamKind(method: string, pathname: string): HttpStreamKind {
  const m = method.toUpperCase();
  const q = pathname.indexOf('?');
  const path = q >= 0 ? pathname.slice(0, q) : pathname;
  if (m === 'POST' && UPLOAD_PATH_RE.test(path)) return 'upload';
  if (m === 'GET' && DOWNLOAD_PATH_RE.test(path)) return 'download';
  if (CODE_PROXY_PATH_RE.test(path)) {
    if (m === 'POST' || m === 'PUT') return 'upload';
    if (m === 'GET') return 'download';
  }
  return 'request';
}
