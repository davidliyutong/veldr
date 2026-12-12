import { isExactLoopbackHost, isNonPublicHost } from '../../../backend/shared/lib/ip';
import { CloudError } from '../types';

export { isExactLoopbackHost };

export interface OutboundUrlOptions {
  /** Allow http:// and https:// on exact loopback hosts (127.0.0.1, localhost, [::1]) for local dev/tests only. */
  allowLoopbackHttp?: boolean;
  /** Reject query strings and fragments (e.g. OIDC issuer URLs). */
  rejectQueryOrFragment?: boolean;
  /** Machine error code for thrown CloudError (default: 'unsafe_outbound_url'). */
  errorCode?: string;
  /** HTTP status code for thrown CloudError (default: 400). */
  status?: number;
  /** Human-readable label for error messages (default: 'URL'). */
  label?: string;
}

const MAX_OUTBOUND_URL_LEN = 2048;

export function isBlockedOutboundHost(hostname: string): boolean {
  return isNonPublicHost(hostname, {
    blockAllIpv4Mapped: true,
    blockAllNat64: false,
    blockSingleLabel: true,
    blockInternalNames: true,
  });
}

/**
 * Validates an outbound server-side URL against SSRF, cleartext transport, and
 * embedded credentials. Requires `https:` on non-private/non-loopback hosts unless
 * `allowLoopbackHttp` is explicitly enabled for exact loopback (`127.0.0.1`,
 * `localhost`, `[::1]`) in local development/tests.
 */
export function assertSafeOutboundUrl(rawUrl: string, options?: OutboundUrlOptions): URL {
  const code = options?.errorCode ?? 'unsafe_outbound_url';
  const status = options?.status ?? 400;
  const label = options?.label ?? 'URL';

  if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > MAX_OUTBOUND_URL_LEN || /[\u0000-\u001f\u007f]/.test(rawUrl)) {
    throw new CloudError(status, code, `${label} is invalid`);
  }

  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CloudError(status, code, `${label} is malformed`);
  }

  if (parsed.username || parsed.password) {
    throw new CloudError(status, code, `${label} must not contain credentials`);
  }

  if (options?.rejectQueryOrFragment && (parsed.search || parsed.hash || trimmed.includes('?') || trimmed.includes('#'))) {
    throw new CloudError(status, code, `${label} must not contain query parameters or fragments`);
  }

  const rawHost = parsed.hostname.toLowerCase();
  if (!rawHost || rawHost.includes('..')) {
    throw new CloudError(status, code, `${label} must have a valid host`);
  }
  const host = rawHost.replace(/\.+$/, '');
  if (!host) {
    throw new CloudError(status, code, `${label} must have a valid host`);
  }

  if (options?.allowLoopbackHttp && isExactLoopbackHost(host)) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new CloudError(status, code, `${label} must use http or https`);
    }
    return parsed;
  }

  if (parsed.protocol !== 'https:') {
    throw new CloudError(status, code, `${label} must use https`);
  }

  if (isBlockedOutboundHost(host)) {
    throw new CloudError(status, code, `${label} must not target private, internal, or loopback addresses`);
  }

  return parsed;
}
