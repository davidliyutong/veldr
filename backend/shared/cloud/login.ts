// Cloud device-code login flow (start, cancel and abortable background polling).
import { Fail } from '../lib/fail.ts';
import { sleep } from '../lib/wait.ts';
import { RemoteErrorCode, type CloudLoginPending } from '../../../packages/hub-contract/src/remote.ts';
import { isRecord, type CloudHttpClient, type CloudSession } from './http.ts';
import { registrationError } from './registration.ts';

export interface CloudLoginDeps {
  readonly clientName: () => string;
  readonly http: CloudHttpClient;
  readonly now: () => number;
  readonly isClosed: () => boolean;
  readonly getCloudUrl: () => string;
  readonly requireConfiguredUrl: () => string;
  readonly saveCredentials: (creds: CloudSession, signal: AbortSignal) => Promise<void> | void;
  readonly setLastError: (err: RemoteErrorCode | undefined) => void;
  readonly onSignedIn?: (creds: CloudSession) => Promise<void>;
  readonly onStateChange: () => void;
}

export class CloudDeviceLogin {
  private readonly d: CloudLoginDeps;
  private pendingLogin?: CloudLoginPending;
  private loginAbort?: AbortController;

  constructor(deps: CloudLoginDeps) {
    this.d = deps;
  }

  get pending(): CloudLoginPending | undefined {
    return this.pendingLogin ? { ...this.pendingLogin } : undefined;
  }

  /** Starts the Cloud device-code login flow and polls in the background until approved, denied, expired or cancelled. */
  async start(): Promise<CloudLoginPending> {
    if (this.d.isClosed()) throw new Fail('unavailable', 503, 'hub is shutting down');
    const url = this.d.requireConfiguredUrl();
    // Cancel any previous pending login cleanly before starting a new one.
    this.cancel(false);
    this.d.setLastError(undefined);

    const ac = new AbortController();
    this.loginAbort = ac;
    try {
      return await this.begin(url, ac);
    } catch (error) {
      if (this.loginAbort !== ac || ac.signal.aborted || this.d.isClosed()) throw new Fail('cancelled', 409, 'Cloud login cancelled');
      this.loginAbort = undefined;
      this.d.onStateChange();
      throw error;
    }
  }

  private async begin(url: string, ac: AbortController): Promise<CloudLoginPending> {
    const clientName = this.d.clientName();
    const res = await this.d.http.cloudJson<{
      device_code?: unknown;
      user_code?: unknown;
      verification_url?: unknown;
      verification_url_complete?: unknown;
      interval?: unknown;
      expires_in?: unknown;
    }>(url, '/api/device-code/start', {
      method: 'POST',
      body: { client_name: clientName, device_class: 'desktop' },
      signal: ac.signal,
    });
    if (ac.signal.aborted || this.loginAbort !== ac || this.d.isClosed() || this.d.getCloudUrl() !== url)
      throw new Fail('cancelled', 409, 'Cloud login cancelled');

    const deviceCode = typeof res.device_code === 'string' ? res.device_code.trim() : '';
    const userCode = typeof res.user_code === 'string' ? res.user_code.trim() : '';
    const verificationUrl = typeof res.verification_url === 'string' ? res.verification_url.trim() : '';
    const verificationUrlComplete =
      typeof res.verification_url_complete === 'string' && res.verification_url_complete.trim()
        ? res.verification_url_complete.trim()
        : verificationUrl;
    const intervalSec = typeof res.interval === 'number' && Number.isFinite(res.interval) ? res.interval : 5;
    const expiresInSec = typeof res.expires_in === 'number' && Number.isFinite(res.expires_in) ? res.expires_in : 600;

    // Never send a user to a second origin or show a different code from
    // the one the browser will approve. The base includes a self-hosted prefix.
    if (
      !deviceCode ||
      deviceCode.length > 256 ||
      !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(userCode) ||
      verificationUrl !== url + '/device' ||
      (verificationUrlComplete !== verificationUrl && verificationUrlComplete !== verificationUrl + '?code=' + userCode)
    ) {
      throw new Fail('upstream_error', 502, 'cloud server returned an invalid device-code response');
    }

    const expiresAt = this.d.now() + Math.max(10, Math.min(3600, Math.floor(expiresInSec))) * 1000;
    const intervalMs = Math.max(50, Math.min(60_000, Math.floor(intervalSec * 1000)));
    const pending: CloudLoginPending = {
      userCode,
      verificationUrl,
      verificationUrlComplete,
      expiresAt,
    };

    this.pendingLogin = pending;
    this.d.onStateChange();

    void this.pollDeviceCodeLoop(url, deviceCode, intervalMs, expiresAt, ac.signal);
    return { ...pending };
  }

  cancel(notify: boolean): void {
    const had = Boolean(this.pendingLogin || this.loginAbort);
    this.loginAbort?.abort();
    this.loginAbort = undefined;
    this.pendingLogin = undefined;
    if (notify && had) this.d.onStateChange();
  }

  private async pollDeviceCodeLoop(
    url: string,
    deviceCode: string,
    initialIntervalMs: number,
    expiresAt: number,
    signal: AbortSignal,
  ): Promise<void> {
    let intervalMs = initialIntervalMs;
    while (!signal.aborted && !this.d.isClosed()) {
      const remaining = expiresAt - this.d.now();
      if (remaining <= 0) {
        this.pendingLogin = undefined;
        this.loginAbort = undefined;
        this.d.setLastError(RemoteErrorCode.CloudLoginExpired);
        this.d.onStateChange();
        return;
      }
      const ok = await sleep(Math.min(intervalMs, remaining), signal, { unref: true });
      if (!ok || signal.aborted || this.d.isClosed() || this.d.getCloudUrl() !== url) return;

      if (this.d.now() >= expiresAt) continue;
      try {
        const res = await this.d.http.rawFetchJson(url, '/api/device-code/poll', {
          method: 'POST',
          body: { device_code: deviceCode },
          signal,
        });
        if (signal.aborted || this.d.isClosed() || this.d.getCloudUrl() !== url) return;

        if (this.d.now() >= expiresAt) continue;
        if (res.ok) {
          const body = isRecord(res.body) ? res.body : {};
          const token = typeof body.token === 'string' ? body.token.trim() : '';
          const rawUser = isRecord(body.user) ? body.user : null;
          if (
            !token ||
            token.length > 4096 ||
            /[\p{Cc}\p{Cf}]/u.test(token) ||
            !rawUser ||
            typeof rawUser.id !== 'string' ||
            !/^[a-zA-Z0-9_-]{1,128}$/.test(rawUser.id) ||
            typeof rawUser.username !== 'string' ||
            !rawUser.username.trim() ||
            rawUser.username.length > 128 ||
            /[\p{Cc}\p{Cf}]/u.test(rawUser.username)
          ) {
            this.pendingLogin = undefined;
            this.loginAbort = undefined;
            this.d.setLastError(RemoteErrorCode.CloudUnreachable);
            this.d.onStateChange();
            return;
          }
          const creds: CloudSession = {
            url,
            token,
            user: {
              id: rawUser.id,
              username: rawUser.username,
              email: typeof rawUser.email === 'string' ? rawUser.email : null,
              displayName:
                typeof rawUser.display_name === 'string'
                  ? rawUser.display_name
                  : typeof rawUser.displayName === 'string'
                    ? rawUser.displayName
                    : null,
            },
            savedAt: this.d.now(),
          };
          try {
            await this.d.saveCredentials(creds, signal);
            if (signal.aborted || this.loginAbort?.signal !== signal) return;
            this.pendingLogin = undefined;
            this.loginAbort = undefined;
          } catch (error) {
            if (signal.aborted || this.loginAbort?.signal !== signal) return;
            this.pendingLogin = undefined;
            this.loginAbort = undefined;
            // A one-time device code has been consumed. Do not poll it again.
            this.d.setLastError(registrationError(error) ?? RemoteErrorCode.CloudCredentialsSave);
            this.d.onStateChange();
            return;
          }
          this.d.setLastError(undefined);
          await this.d.onSignedIn?.(creds);
          this.d.onStateChange();
          return;
        }

        const errCode = isRecord(res.body) && typeof res.body.error === 'string' ? res.body.error : '';
        if (errCode === 'authorization_pending') {
          continue;
        }
        if (errCode === 'slow_down') {
          intervalMs = Math.min(30_000, intervalMs + 5_000);
          continue;
        }
        if (errCode === 'access_denied') {
          this.pendingLogin = undefined;
          this.loginAbort = undefined;
          this.d.setLastError(RemoteErrorCode.CloudLoginDenied);
          this.d.onStateChange();
          return;
        }
        if (errCode === 'expired_token') {
          this.pendingLogin = undefined;
          this.loginAbort = undefined;
          this.d.setLastError(RemoteErrorCode.CloudLoginExpired);
          this.d.onStateChange();
          return;
        }
        if (res.status >= 400 && res.status < 500) {
          this.pendingLogin = undefined;
          this.loginAbort = undefined;
          this.d.setLastError(RemoteErrorCode.CloudUnreachable);
          this.d.onStateChange();
          return;
        }
        // Transient 5xx: back off and keep polling until expiry.
        intervalMs = Math.min(30_000, Math.max(intervalMs, 2_000) * 2);
      } catch {
        if (signal.aborted || this.d.isClosed() || this.loginAbort?.signal !== signal) return;
        intervalMs = Math.min(30_000, Math.max(intervalMs, 2_000) * 2);
      }
    }
  }
}
