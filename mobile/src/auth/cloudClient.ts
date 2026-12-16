// Cloud API client for the Mobile HTTPS PWA.
//
// Security invariants:
//   - Account sessions use same-site `Secure`, `HttpOnly` cookies via
//     `credentials: 'include'` against the Cloud Worker API.
//   - Session bearer tokens are NEVER read from responses or written to
//     localStorage or sessionStorage.
//   - Zero hardcoded Cloud URLs: callers pass the runtime-resolved `baseUrl`
//     (or `''` for same-origin relative URLs such as the Vite dev proxy).

import { cloudRequest } from '@workspace/client-core/cloudRequest';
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

export interface CloudServerInfo {
  readonly name: string;
  readonly version: string;
  readonly setup_required: boolean;
  readonly oidc_enabled: boolean;
  readonly oidc_button_label: string;
  readonly public_url: string;
  readonly vapid_public_key: string | null;
}

export interface CloudUser {
  readonly id: string;
  readonly username: string;
  readonly email: string | null;
  readonly display_name: string | null;
  readonly role: 'admin' | 'user';
  readonly status: 'active' | 'disabled';
  readonly totp_enabled: boolean;
  readonly has_password: boolean;
  readonly oidc_linked: boolean;
  readonly created_at?: number;
  readonly last_login_at?: number | null;
}

export interface CloudLoginResult {
  readonly user: CloudUser;
  readonly mfa_required: boolean;
}

export interface CloudMeResult {
  readonly user: CloudUser;
  readonly mfa_pending: boolean;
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

export interface CloudPushSubscription {
  readonly routingId: string;
  readonly accountId: string;
  readonly deviceId: string;
  readonly hubId: string | null;
  readonly endpoint: string;
  readonly disabledAt: number | null;
}

export interface CloudClientOptions {
  /**
   * Cloud API base URL (e.g. `https://cloud.example.com` or `http://127.0.0.1:8787`),
   * or `''` for same-origin relative URLs.
   */
  readonly baseUrl?: string;
  readonly fetchImpl?: FetchLike;
}

export class MobileCloudClient {
  readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(opts?: CloudClientOptions) {
    this.baseUrl = (opts?.baseUrl ?? '').trim().replace(/\/+$/, '');
    this.fetchImpl = opts?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  /**
   * Converts the HTTP(S) base URL to the corresponding WebSocket signaling URL.
   * When `baseUrl === ''` (same-origin relative mode), resolves against the page's (or the
   * Service Worker's) `location.origin`.
   */
  signalingWebSocketUrl(hubId: string, ticket: string): string {
    const rawOrigin =
      this.baseUrl ||
      (typeof globalThis.location !== 'undefined' && globalThis.location?.origin && globalThis.location.origin !== 'null'
        ? globalThis.location.origin
        : '');
    if (!rawOrigin) {
      throw new Error('Cannot resolve relative signaling WebSocket URL without window.location.origin');
    }
    const parsed = new URL(rawOrigin);
    parsed.protocol = parsed.protocol === 'http:' ? 'ws:' : 'wss:';
    const basePath = this.baseUrl ? parsed.pathname.replace(/\/+$/, '') : '';
    parsed.pathname = `${basePath}/v1/signal/${encodeURIComponent(hubId)}`;
    parsed.search = '';
    parsed.hash = '';
    parsed.searchParams.set('ticket', ticket);
    return parsed.toString();
  }

  /** Builds the top-level browser redirect URL to start OIDC SSO login. */
  oidcStartUrl(redirectUrl: string): string {
    return `${this.baseUrl}/api/auth/oidc/start?redirect=${encodeURIComponent(redirectUrl)}`;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(extraHeaders ?? {}),
    };

    const res = await cloudRequest({ purpose: 'mobile', path: this.baseUrl + path, method, body, headers, signal }, this.fetchImpl);
    const data = res.data && typeof res.data === 'object' && !Array.isArray(res.data) ? (res.data as Record<string, unknown>) : {};
    signal?.throwIfAborted();
    if (!res.ok) {
      const code = typeof data.error === 'string' ? data.error : `http_${res.status}`;
      const message = typeof data.message === 'string' ? data.message : code;
      throw new CloudApiError(res.status, code, message);
    }

    return data as unknown as T;
  }

  // ---- Server Metadata & Account Cookie Sessions ----

  async getInfo(signal?: AbortSignal): Promise<CloudServerInfo> {
    return this.request<CloudServerInfo>('GET', '/api/info', undefined, undefined, signal);
  }

  /**
   * Signs in with username (or email) and password. Cloud sets the same-site
   * `HttpOnly` session cookie on the response. Never persists any bearer token.
   */
  async login(username: string, password: string): Promise<CloudLoginResult> {
    const res = await this.request<{ user: CloudUser; mfa_required?: boolean }>('POST', '/api/auth/login', {
      username,
      password,
    });
    return {
      user: res.user,
      mfa_required: Boolean(res.mfa_required),
    };
  }

  /** Completes a pending TOTP 2FA verification step on the active cookie session. */
  async verifyMfa(code: string): Promise<{ readonly user: CloudUser }> {
    const res = await this.request<{ user: CloudUser }>('POST', '/api/auth/mfa', { code });
    return { user: res.user };
  }

  /** Returns the current authenticated user (and whether MFA is pending), or `null` when signed out. */
  async getMe(signal?: AbortSignal): Promise<CloudMeResult | null> {
    try {
      const res = await this.request<{ user: CloudUser; mfa_pending?: boolean }>('GET', '/api/auth/me', undefined, undefined, signal);
      return {
        user: res.user,
        mfa_pending: Boolean(res.mfa_pending),
      };
    } catch (err) {
      if (err instanceof CloudApiError && (err.status === 401 || err.status === 403)) {
        return null;
      }
      throw err;
    }
  }

  async logout(): Promise<void> {
    await this.request<void>('POST', '/api/auth/logout');
  }

  // ---- Directory & Devices ----

  async listDirectoryHubs(signal?: AbortSignal): Promise<CloudDirectoryHub[]> {
    const res = await this.request<{ hubs: CloudDirectoryHub[] }>('GET', '/v1/directory/hubs', undefined, undefined, signal);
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
    signal?: AbortSignal,
  ): Promise<CloudPairingSession> {
    const res = await this.request<{ session: CloudPairingSession }>(
      'POST',
      `/v1/pairing/sessions/${encodeURIComponent(sessionId)}/claim`,
      input,
      undefined,
      signal,
    );
    return res.session;
  }

  async getPairingSession(sessionId: string, signal?: AbortSignal): Promise<CloudPairingSession> {
    const res = await this.request<{ session: CloudPairingSession }>(
      'GET',
      `/v1/pairing/sessions/${encodeURIComponent(sessionId)}`,
      undefined,
      undefined,
      signal,
    );
    return res.session;
  }

  // ---- Signaling Tickets & 5-min Session Leases ----

  async issueClientSignalingTicket(
    input: {
      readonly hubId: string;
      readonly deviceId: string;
      readonly requirePairing?: boolean;
      readonly leaseTtlMs?: number;
    },
    signal?: AbortSignal,
  ): Promise<IssuedClientSignalingTicket> {
    return this.request<IssuedClientSignalingTicket>(
      'POST',
      '/v1/signal/tickets',
      {
        hubId: input.hubId,
        role: 'client',
        deviceId: input.deviceId,
        ...(input.requirePairing !== undefined ? { requirePairing: input.requirePairing } : {}),
        ...(input.leaseTtlMs !== undefined ? { leaseTtlMs: input.leaseTtlMs } : {}),
      },
      undefined,
      signal,
    );
  }

  async renewSessionLease(
    leaseId: string,
    leaseToken: string,
    ttlMs?: number,
    signal?: AbortSignal,
  ): Promise<{ lease: CloudSessionLease; ttlMs: number }> {
    return this.request(
      'POST',
      `/v1/leases/${encodeURIComponent(leaseId)}/renew`,
      {
        leaseToken,
        ...(ttlMs !== undefined ? { ttlMs } : {}),
      },
      { Authorization: `Bearer ${leaseToken}` },
      signal,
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
