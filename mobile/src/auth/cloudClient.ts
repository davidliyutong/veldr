// Cloud API client for the Mobile HTTPS PWA (PLAN.md §8.2, §8.3, §8.4).
//
// Security invariant:
//   - Account sessions use `Secure`, `HttpOnly` cookies via `credentials: 'include'`
//     against the Cloud Worker API (`cloud/src/core/router.ts`).
//   - Session bearer tokens are NEVER written to localStorage or sessionStorage.

import { CLOUD_API_BASE_URL } from '../brand.ts';
import type { DirectEndpointRecord } from '../storage/idb.ts';
import type { MobileSigningAlg } from '../storage/keys.ts';

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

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

export interface CloudAccount {
  readonly id: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly displayName: string | null;
}

export interface CloudSessionInfo {
  readonly id: string;
  readonly accountId: string;
  readonly deviceId: string | null;
  readonly expiresAt: number;
}

export interface CloudAuthSession {
  readonly account: CloudAccount;
  readonly session: CloudSessionInfo;
}

export interface CloudDirectoryHub {
  readonly hubId: string;
  readonly name: string;
  readonly hubPubkey: string;
  readonly published: boolean;
  readonly endpoints: readonly DirectEndpointRecord[];
  readonly version: string | null;
  readonly online: boolean;
  readonly lastSeenAt: number;
}

export interface CloudDevice {
  readonly id: string;
  readonly accountId: string;
  readonly name: string;
  readonly pubkey: string;
  readonly signingPubkey: string;
  readonly signingAlg: MobileSigningAlg;
  readonly deviceClass: 'desktop' | 'mobile';
  readonly pushPubkey: string | null;
  readonly revokedAt: number | null;
}

export interface CloudPairingSession {
  readonly id: string;
  readonly hubId: string;
  readonly accountId: string;
  readonly hubPubkey: string;
  readonly challenge: string;
  readonly status: 'open' | 'claimed' | 'confirmed' | 'expired' | 'cancelled';
  readonly claimedDeviceId: string | null;
  readonly claimedDevicePubkey: string | null;
  readonly claimedPushPubkey: string | null;
  readonly claimedPopVerified: boolean;
  readonly confirmedDeviceId: string | null;
  readonly confirmedBy: string | null;
  readonly confirmedAt: number | null;
  readonly expiresAt: number;
}

export interface CloudTurnCredentials {
  readonly urls: readonly string[];
  readonly username: string;
  readonly credential: string;
  readonly ttlSeconds: number;
  readonly expiresAt: number;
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

export interface CloudPushSubscription {
  readonly routingId: string;
  readonly accountId: string;
  readonly deviceId: string;
  readonly hubId: string | null;
  readonly endpoint: string;
  readonly disabledAt: number | null;
}

export interface CloudClientOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: FetchLike;
}

export class MobileCloudClient {
  readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(opts?: CloudClientOptions) {
    this.baseUrl = (opts?.baseUrl ?? CLOUD_API_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = opts?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  /** Converts the HTTP(S) base URL to the corresponding WebSocket signaling URL. */
  signalingWebSocketUrl(hubId: string, ticket: string): string {
    const parsed = new URL(this.baseUrl);
    parsed.protocol = parsed.protocol === 'http:' ? 'ws:' : 'wss:';
    parsed.pathname = `/v1/signal/${encodeURIComponent(hubId)}`;
    parsed.searchParams.set('ticket', ticket);
    return parsed.toString();
  }

  private async request<T>(method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(extraHeaders ?? {}),
    };

    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      // Always use Secure HttpOnly cookie auth (PLAN.md §8.4).
      credentials: 'include',
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    let data: Record<string, unknown> = {};
    try {
      const parsed: unknown = await res.json();
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      // Non-JSON response handled below.
    }

    if (!res.ok) {
      const code = typeof data.error === 'string' ? data.error : `http_${res.status}`;
      const message = typeof data.message === 'string' ? data.message : code;
      throw new CloudApiError(res.status, code, message);
    }

    return data as unknown as T;
  }

  // ---- Account Cookie Sessions ----

  async sendEmailOtp(email: string): Promise<{ sent: true; expiresAt: number }> {
    return this.request('POST', '/v1/auth/otp/send', { email });
  }

  /**
   * Verifies email OTP. Cloud sets the `Secure`, `HttpOnly` session cookie on the response.
   * Deliberately discards any raw bearer token from JSON so cookies remain the sole auth credential.
   */
  async verifyEmailOtp(email: string, code: string): Promise<CloudAuthSession> {
    const res = await this.request<{ account: CloudAccount; session: CloudSessionInfo }>('POST', '/v1/auth/otp/verify', {
      email,
      code,
    });
    return { account: res.account, session: res.session };
  }

  async getSession(): Promise<CloudAuthSession | null> {
    try {
      return await this.request<CloudAuthSession>('GET', '/v1/auth/session');
    } catch (err) {
      if (err instanceof CloudApiError && (err.status === 401 || err.status === 403)) {
        return null;
      }
      throw err;
    }
  }

  async logout(): Promise<void> {
    await this.request('POST', '/v1/auth/logout');
  }

  // ---- Directory & Devices ----

  async listDirectoryHubs(): Promise<CloudDirectoryHub[]> {
    const res = await this.request<{ hubs: CloudDirectoryHub[] }>('GET', '/v1/directory/hubs');
    return res.hubs;
  }

  async registerMobileDevice(input: {
    readonly name: string;
    readonly pubkey: string;
    readonly signingPubkey: string;
    readonly signingAlg: MobileSigningAlg;
    readonly pushPubkey?: string | null;
  }): Promise<CloudDevice> {
    const res = await this.request<{ device: CloudDevice }>('POST', '/v1/devices', {
      name: input.name,
      pubkey: input.pubkey,
      signingPubkey: input.signingPubkey,
      signingAlg: input.signingAlg,
      deviceClass: 'mobile',
      ...(input.pushPubkey ? { pushPubkey: input.pushPubkey } : {}),
    });
    return res.device;
  }

  async listDevices(): Promise<CloudDevice[]> {
    const res = await this.request<{ devices: CloudDevice[] }>('GET', '/v1/devices');
    return res.devices;
  }

  async revokeDevice(deviceId: string): Promise<void> {
    await this.request('POST', `/v1/devices/${encodeURIComponent(deviceId)}/revoke`);
  }

  // ---- QR Pairing ----

  async claimPairingSession(
    sessionId: string,
    input: {
      readonly credential: string;
      readonly deviceId?: string;
      readonly deviceName?: string;
      readonly deviceClass: 'mobile';
      readonly devicePubkey?: string;
      readonly signingPubkey?: string;
      readonly signingAlg?: MobileSigningAlg;
      readonly pushPubkey?: string | null;
      readonly popSignature: string;
    },
  ): Promise<CloudPairingSession> {
    const res = await this.request<{ session: CloudPairingSession }>(
      'POST',
      `/v1/pairing/sessions/${encodeURIComponent(sessionId)}/claim`,
      input,
    );
    return res.session;
  }

  async getPairingSession(sessionId: string): Promise<CloudPairingSession> {
    const res = await this.request<{ session: CloudPairingSession }>('GET', `/v1/pairing/sessions/${encodeURIComponent(sessionId)}`);
    return res.session;
  }

  // ---- Signaling Tickets & 5-min Session Leases ----

  async issueClientSignalingTicket(input: {
    readonly hubId: string;
    readonly deviceId: string;
    readonly requirePairing?: boolean;
    readonly leaseTtlMs?: number;
  }): Promise<IssuedClientSignalingTicket> {
    return this.request<IssuedClientSignalingTicket>('POST', '/v1/signal/tickets', {
      hubId: input.hubId,
      role: 'client',
      deviceId: input.deviceId,
      ...(input.requirePairing !== undefined ? { requirePairing: input.requirePairing } : {}),
      ...(input.leaseTtlMs !== undefined ? { leaseTtlMs: input.leaseTtlMs } : {}),
    });
  }

  async renewSessionLease(leaseId: string, leaseToken: string, ttlMs?: number): Promise<{ lease: CloudSessionLease; ttlMs: number }> {
    return this.request(
      'POST',
      `/v1/leases/${encodeURIComponent(leaseId)}/renew`,
      {
        leaseToken,
        ...(ttlMs !== undefined ? { ttlMs } : {}),
      },
      { Authorization: `Bearer ${leaseToken}` },
    );
  }

  async revokeSessionLease(leaseId: string): Promise<void> {
    await this.request('POST', `/v1/leases/${encodeURIComponent(leaseId)}/revoke`);
  }

  // ---- Web Push Subscription Registration ----

  async registerPushSubscription(input: {
    readonly deviceId: string;
    readonly hubId?: string | null;
    readonly endpoint: string;
    readonly keys: { readonly p256dh: string; readonly auth: string };
  }): Promise<CloudPushSubscription> {
    const res = await this.request<{ subscription: CloudPushSubscription }>('POST', '/v1/push/subscriptions', input);
    return res.subscription;
  }

  async unregisterPushSubscription(routingId: string): Promise<void> {
    await this.request('DELETE', `/v1/push/subscriptions/${encodeURIComponent(routingId)}`);
  }

  async listPushSubscriptions(deviceId?: string): Promise<CloudPushSubscription[]> {
    const query = deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : '';
    const res = await this.request<{ subscriptions: CloudPushSubscription[] }>('GET', `/v1/push/subscriptions${query}`);
    return res.subscriptions;
  }
}
