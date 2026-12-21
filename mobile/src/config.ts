// Runtime configuration loader for the Mobile HTTPS PWA.
//
// Zero hardcoded Cloud URLs: self-hosters can deploy the pure static PWA on any
// same-site domain (`m.veldr.app`, `mobile.xxx.yy`, etc.), point it at their
// Cloud Worker via build-time `VITE_CLOUD_API_URL` or runtime `/config.json`,
// or omit Cloud entirely for direct WSS-only pairing.

// The Service Worker loads it too: no DOM-only imports.
import { cloudRequest } from '@workspace/client-core/cloudRequest';

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface MobileRuntimeConfig {
  /**
   * Resolved Cloud API base URL:
   * - Validated `https://...` or loopback `http://127.0.0.1` / `http://localhost` origin (no trailing slash)
   * - `''` (empty string) for same-origin relative URLs (e.g. Vite dev proxy to `http://127.0.0.1:8787`)
   * - `null` when Cloud is disabled (direct WSS-only mode)
   */
  readonly cloudUrl: string | null;
}

export interface LoadMobileRuntimeConfigOptions {
  /** Overrides `import.meta.env.VITE_CLOUD_API_URL` (for tests). */
  readonly envUrl?: string;
  /** Overrides `import.meta.env.DEV` (for tests). */
  readonly isDev?: boolean;
  /** Overrides `globalThis.fetch` (for tests). */
  readonly fetchImpl?: FetchLike;
  /** Overrides the runtime config JSON path (default: `/config.json`). */
  readonly configPath?: string;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]' || lower === '::1';
}

/**
 * Validates and normalizes a Cloud base URL.
 *
 * Accepts:
 * - `''` (empty string) for same-origin relative requests;
 * - `https://...` URLs without credentials, query strings, or fragments;
 * - loopback `http://127.0.0.1[:port]` or `http://localhost[:port]` URLs without
 *   credentials, query strings, or fragments.
 *
 * Returns the trimmed URL with trailing slashes removed, or `null` if invalid.
 */
export function validateCloudUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') return '';

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash) return null;

  if (parsed.protocol === 'https:') {
    if (!parsed.hostname) return null;
  } else if (parsed.protocol === 'http:') {
    if (!isLoopbackHost(parsed.hostname)) return null;
  } else {
    return null;
  }

  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
}

/**
 * Resolves the Mobile PWA runtime configuration in strict precedence order:
 *   1. `import.meta.env.VITE_CLOUD_API_URL` if set (trimmed, no trailing slash);
 *   2. Same-origin `/config.json` (`{ "cloudUrl"?: string }`, fetched with
 *      `cache: 'no-store'`, gracefully ignored on 404 or invalid JSON);
 *   3. In Vite dev mode (`import.meta.env.DEV`): `''` (same-origin relative URLs
 *      proxied by Vite to `http://127.0.0.1:8787`);
 *   4. Otherwise `null` (Cloud disabled / direct WSS-only mode).
 *
 * Any non-empty URL must be `https://` or loopback `http://127.0.0.1` / `http://localhost`.
 */
export async function loadMobileRuntimeConfig(opts?: LoadMobileRuntimeConfigOptions): Promise<MobileRuntimeConfig> {
  const envUrl = opts && 'envUrl' in opts ? opts.envUrl : import.meta.env.VITE_CLOUD_API_URL;
  const isDev = opts?.isDev ?? Boolean(import.meta.env.DEV);
  const fetchImpl: FetchLike | undefined =
    opts?.fetchImpl ?? (typeof globalThis.fetch === 'function' ? (input, init) => globalThis.fetch(input, init) : undefined);
  const configPath = opts?.configPath ?? '/config.json';

  // 1. Build-time environment variable takes highest precedence.
  if (typeof envUrl === 'string' && envUrl.trim().length > 0) {
    return { cloudUrl: validateCloudUrl(envUrl) };
  }

  // 2. Same-origin runtime `/config.json` (generated at deploy time for self-hosters).
  if (fetchImpl) {
    try {
      const res = await cloudRequest({ purpose: 'config', path: configPath }, fetchImpl);
      if (res.ok) {
        const parsed = res.data;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const obj = parsed as Record<string, unknown>;
          if (obj.cloudUrl === null) {
            return { cloudUrl: null };
          }
          if (typeof obj.cloudUrl === 'string' && obj.cloudUrl.trim().length > 0) {
            return { cloudUrl: validateCloudUrl(obj.cloudUrl) };
          }
        }
      }
    } catch {
      // Gracefully ignore missing / unreachable / invalid `/config.json`.
    }
  }

  // 3. Vite dev server proxies `/api` and `/v1` on same origin to local Cloud server.
  if (isDev) {
    return { cloudUrl: '' };
  }

  // 4. Pure static deployment without Cloud: direct WSS-only mode.
  return { cloudUrl: null };
}
