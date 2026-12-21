export class CloudApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message?: string) {
    super(message ?? code);
    this.name = 'CloudApiError';
    this.status = status;
    this.code = code;
  }
}

export interface CloudTurnCredentials {
  readonly urls: readonly string[];
  readonly username: string;
  readonly credential: string;
  readonly ttlSeconds: number;
  readonly expiresAt: number;
  readonly fallbackReason?: string;
}

export interface CloudSessionLease {
  readonly id: string;
  readonly accountId: string;
  readonly hubId: string;
  readonly deviceId: string;
  readonly expiresAt: number;
  readonly renewedCount: number;
  readonly revokedAt: number | null;
}

export interface IssuedClientSignalingTicket {
  readonly ticketId: string;
  readonly ticket: string;
  readonly hubId: string;
  readonly role: 'client';
  readonly deviceId: string | null;
  readonly expiresAt: number;
  readonly lease?: {
    readonly lease: CloudSessionLease;
    readonly leaseToken: string;
    readonly ttlMs: number;
  };
  readonly turn: CloudTurnCredentials;
}

/** Maximum lifetime before a Cloud session must renew its lease. */
export const MAX_LEASE_TTL_MS = 5 * 60_000;

/** What Cloud answers a lease renewal (or a ticket) with when it revoked
 * this device's access to the Hub: the device, its pairing or the account
 * (`cloud/src/core/leases.ts`). Anything else ends the transport as a drop. */
export const CLOUD_REVOCATION_CODES: ReadonlySet<string> = new Set(['device_revoked', 'pairing_revoked', 'account_disabled']);

export function manageLease(
  ticket: IssuedClientSignalingTicket['lease'],
  opts: {
    renewSessionLease: (
      id: string,
      token: string,
      ttlMs: number,
      signal: AbortSignal,
    ) => Promise<{ lease: CloudSessionLease; ttlMs: number }>;
    revokeSessionLease: (id: string) => Promise<void>;
    close: (reason: string, revoked?: boolean) => void;
    onRenewed?: (lease: CloudSessionLease) => void;
    renewRatio?: number;
  },
) {
  let closed = false;
  let lease = ticket?.lease;
  const leaseId = lease?.id;
  const leaseToken = ticket?.leaseToken;
  let leaseTtlMs = Math.min(ticket?.ttlMs ?? MAX_LEASE_TTL_MS, MAX_LEASE_TTL_MS);
  const renewRatio = Math.max(0.2, Math.min(0.85, opts.renewRatio ?? 0.6));
  let renewal: { controller: AbortController; result: Promise<CloudSessionLease | null> } | undefined;
  let leaseTimer: ReturnType<typeof setTimeout> | undefined;
  const renewLeaseNow = (): Promise<CloudSessionLease | null> => {
    if (closed || !leaseId || !leaseToken) return Promise.resolve(null);
    if (renewal) return renewal.result;
    clearTimeout(leaseTimer);
    const controller = new AbortController();
    if (lease) leaseTimer = setTimeout(() => opts.close('lease_expired'), Math.max(0, lease.expiresAt - Date.now()));
    const result = renew(leaseId, leaseToken, controller.signal).finally(() => {
      renewal = undefined;
    });
    renewal = { controller, result };
    return result;
  };
  async function renew(id: string, token: string, signal: AbortSignal): Promise<CloudSessionLease | null> {
    try {
      const renewed = await opts.renewSessionLease(id, token, leaseTtlMs, signal);
      if (closed) return null;
      lease = renewed.lease;
      leaseTtlMs = Math.min(renewed.ttlMs, MAX_LEASE_TTL_MS);
      opts.onRenewed?.(renewed.lease);
      scheduleLeaseRenewal();
      return renewed.lease;
    } catch (err) {
      if (closed) return null;
      if (err instanceof CloudApiError && CLOUD_REVOCATION_CODES.has(err.code)) {
        opts.close(err.code, true);
        return null;
      }
      // The lease lapsed (Cloud answers 410 lease_expired after a phone slept
      // past its expiry) or cannot be renewed: an ordinary drop, after which
      // the caller asks for a new ticket and lease.
      if (err instanceof CloudApiError && err.status >= 400 && err.status < 500 && err.status !== 429) {
        opts.close(err.code === 'lease_expired' ? 'lease_expired' : `lease_${err.code}`);
        return null;
      }
      // Transient error: if past expiry, tear down; otherwise retry shortly.
      if (lease && Date.now() >= lease.expiresAt) {
        opts.close('lease_expired');
        return null;
      }
      scheduleLeaseRenewal(5000);
      return null;
    }
  }

  function scheduleLeaseRenewal(delay = Math.max(1_000, Math.min(Math.floor(leaseTtlMs * renewRatio), MAX_LEASE_TTL_MS - 10_000))) {
    if (closed || !leaseId || !leaseToken) return;
    clearTimeout(leaseTimer);
    leaseTimer = setTimeout(
      () => {
        if (lease && Date.now() >= lease.expiresAt) opts.close('lease_expired');
        else void renewLeaseNow();
      },
      lease ? Math.min(delay, Math.max(0, lease.expiresAt - Date.now())) : delay,
    );
  }

  return {
    get current() {
      return lease;
    },
    start: scheduleLeaseRenewal,
    renewLeaseNow,
    stop(revoked = false) {
      if (closed) return;
      closed = true;
      clearTimeout(leaseTimer);
      renewal?.controller.abort();
      if (leaseId && !revoked) void opts.revokeSessionLease(leaseId).catch(() => {});
    },
  };
}
