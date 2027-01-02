import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import type { DesktopCloudCommand, DesktopCloudResult } from '@workspace/desktop-contract';
import { cloudUrlRefusal, normalizeCloudUrl, RemoteErrorCode, type RemoteStatus } from '@workspace/hub-contract/remote';
import { cloudNetwork, type CloudSession } from '../../../backend/shared/cloud/http';
import { registerPublisher, registrationError } from '../../../backend/shared/cloud/registration';
import { CloudDeviceLogin } from '../../../backend/shared/cloud/login';
import { CLOUD_REVOCATION_CODES, CloudApiError } from '../../../backend/shared/cloud/lease';
import {
  directoryHubs,
  directoryPayload,
  confirmReceipt,
  QrPairingError,
  waitForConfirmation,
  type CloudDirectoryHub,
  type CloudPairingSession,
  type QrPairingPayload,
} from '../../../backend/shared/cloud/clientPair';
import { buildPairingPopMessage } from '../../../backend/shared/cloud/pairing';
import { generateX25519KeyPair, type FusedRtcClient, type FusedRtcClientOptions } from '../../../backend/shared/proto/hublink/index';
import { keyFingerprint } from '../../../backend/shared/proto/pairing/request';
import { Fail } from '../../../backend/shared/lib/fail';
import { sleep } from '../../../backend/shared/lib/wait';
import { defaultRedactor } from '../../../backend/shared/lib/redact';
import { isValidHubId } from '../policy';
import { DesktopRtc } from './rtc';
import { CloudStore, cloudRouteId, type CloudKey } from './cloudStore';
import { resolveDefaultDeviceName } from './pairing';
import type { RemoteHubManagerOptions, StoredHubRecord } from './types';

type Claim = {
  attemptId: string;
  qr: QrPairingPayload;
  record: StoredHubRecord;
  publicKey: string;
  secret: string;
  deadline: ReturnType<typeof setTimeout>;
  abort: AbortController;
};
type Hooks = {
  existing: (id: string) => StoredHubRecord | undefined;
  change: (active: boolean) => void;
  save: (record: StoredHubRecord, key: CloudKey, signal: AbortSignal) => Promise<void>;
};

function problem(code: string): never {
  throw new CloudApiError(409, code);
}
export function cloudError(error: unknown): string {
  if (error instanceof QrPairingError) return error.code;
  if (error instanceof CloudApiError) {
    if (CLOUD_REVOCATION_CODES.has(error.code) || error.code === 'device_not_paired') return 'device_revoked';
    if (error.status === 401) return 'cloud_auth_expired';
    if (
      [
        'hub_offline',
        'pairing_window_closed',
        'cloud_rtc_unavailable',
        'rtc_connect_failed',
        'keychain_unavailable',
        'cloud_credentials_save',
        'cloud_auth_expired',
        'invalid_address',
        'key_mismatch',
        'pairing_changed',
        'cloud_account_mismatch',
        'busy',
        'unavailable',
        'cancelled',
        'pairing_cancelled',
        'pairing_expired',
        'hub_unpublished',
      ].includes(error.code)
    )
      return error.code;
  }
  return registrationError(error) ?? 'cloud_unreachable';
}

export class DesktopCloud {
  private readonly opts: RemoteHubManagerOptions;
  private readonly hooks: Hooks;
  private readonly network: ReturnType<typeof cloudNetwork>;
  readonly rtc: DesktopRtc;
  readonly store: CloudStore;
  private readonly login: CloudDeviceLogin;
  private url = '';
  private error?: string;
  private loading?: Promise<void>;
  private loaded = false;
  private session?: CloudSession;
  private disposeToken?: () => void;
  private life = new AbortController();
  private claim?: Claim;
  private starting?: AbortController;
  private closed = false;
  private changing = false;

  constructor(opts: RemoteHubManagerOptions, hooks: Hooks) {
    this.opts = opts;
    this.hooks = hooks;
    this.network = cloudNetwork(opts.cloudNetwork ?? {});
    this.rtc = new DesktopRtc(opts.nativeAddon);
    this.store = new CloudStore(opts);
    this.login = new CloudDeviceLogin({
      clientName: () => this.name(),
      http: this.network.http,
      now: Date.now,
      isClosed: () => this.closed,
      getCloudUrl: () => this.url,
      requireConfiguredUrl: () => this.url,
      saveCredentials: async (session, signal) => {
        try {
          await this.localStatus(session, signal);
          signal.throwIfAborted();
          this.store.save('account', session);
          this.install(session);
        } catch (error) {
          void this.endSession(session);
          throw error;
        }
      },
      onSignedIn: async () => this.hooks.change(true),
      setLastError: (code) => {
        if (code !== RemoteErrorCode.CloudCredentialsSave || !this.error) this.error = code;
      },
      onStateChange: () => {},
    });
  }

  private name() {
    return (this.opts.defaultDeviceName || resolveDefaultDeviceName()).slice(0, 64);
  }

  private install(session: CloudSession) {
    this.session = session;
    this.disposeToken = defaultRedactor.register(session.token, 'cloud:token');
    this.url = session.url;
  }

  private async restore() {
    if (this.loaded || this.closed) return;
    if (!this.loading) {
      const lifetime = this.life;
      this.loading = this.store
        .account()
        .then((account) => {
          if (this.closed || this.life !== lifetime) return;
          if (account) this.install(account);
          this.loaded = true;
        })
        .finally(() => {
          this.loading = undefined;
        });
    }
    await this.loading;
  }

  private async localStatus(session: CloudSession, signal: AbortSignal) {
    const local = this.opts.localHub;
    if (!local) return;
    const current = await local('/api/remote', { signal });
    if (!current.ok) problem('unavailable');
    const status = (await current.json()) as RemoteStatus;
    const { cloud } = status;
    if (cloud.signedIn && (cloud.user?.id !== session.user.id || cloud.url !== session.url)) {
      this.error = 'cloud_account_mismatch';
      problem(this.error);
    }
    return status;
  }

  // Register the local Hub only on an explicit publishing action.
  private async bindLocal(session: CloudSession) {
    if (this.changing) problem('busy');
    this.changing = true;
    const signal = this.life.signal;
    try {
      const status = await this.localStatus(session, signal);
      if (!status || status.headless || !this.opts.localHub) problem('unavailable');
      if (status.cloud.signedIn) return;
      if (status.cloud.url !== session.url) problem('cloud_account_mismatch');
      const grant = await registerPublisher(
        this.network.http,
        session,
        {
          hubId: status.hubId,
          hubPubkey: Buffer.from(status.pubkey, 'hex').toString('base64url'),
          name: status.name,
        },
        signal,
      );
      signal.throwIfAborted();
      const res = await this.opts.localHub('/api/remote/cloud/bind', {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(grant),
      });
      if (!res.ok) problem('unavailable');
    } finally {
      this.changing = false;
    }
  }

  private retire() {
    this.login.cancel(false);
    this.cancel();
    this.life.abort();
    this.life = new AbortController();
    this.disposeToken?.();
    this.disposeToken = undefined;
    this.session = undefined;
    this.loaded = true;
    this.error = undefined;
  }
  async close() {
    this.closed = true;
    this.retire();
    await this.rtc.shutdown();
  }

  private endSession(session: CloudSession) {
    return this.network.http.clientJson(session.url, '/api/auth/logout', { method: 'POST', token: session.token }).catch(() => {});
  }

  private expire(session: CloudSession, err: unknown): never {
    const invalid =
      (err instanceof CloudApiError && (err.status === 401 || err.code === 'account_disabled')) ||
      (err instanceof Fail && err.code === 'unauthenticated');
    if (invalid) {
      if (this.session === session) {
        this.retire();
        this.hooks.change(false);
        this.store.remove('account');
      }
      problem('cloud_auth_expired');
    }
    throw err;
  }

  private async logout() {
    if (this.changing) problem('busy');
    this.changing = true;
    const session = this.session;
    try {
      this.retire();
      this.hooks.change(false);
      this.store.remove('account');
      if (this.opts.localHub) {
        const res = await this.opts.localHub('/api/remote/cloud/logout', { method: 'POST', signal: AbortSignal.timeout(35000) });
        if (!res.ok) problem('unavailable');
      }
    } finally {
      this.changing = false;
      if (session) await this.endSession(session);
    }
  }

  private async directory(session: CloudSession, signal: AbortSignal) {
    const result = await this.network.http.clientJson<{ hubs: CloudDirectoryHub[] }>(session.url, '/v1/directory/hubs', {
      method: 'GET',
      token: session.token,
      signal,
    });
    return directoryHubs(result.hubs).filter((h) => isValidHubId(h.hubId));
  }

  private async begin(session: CloudSession, hubId: string, pin: string): Promise<DesktopCloudResult> {
    if (this.claim || this.starting) problem('busy');
    const abort = (this.starting = new AbortController());
    const signal = AbortSignal.any([this.life.signal, abort.signal]);
    const id = cloudRouteId(session, hubId);
    let sid: string | undefined;
    try {
      const hub = (await this.directory(session, signal)).find((h) => h.hubId === hubId);
      if (!hub || hub.hubPubkey !== pin) problem('key_mismatch');
      const pubkey = Buffer.from(pin, 'base64url').toString('hex');
      const previous = this.hooks.existing(id);
      if (previous) {
        if (previous.pubkey !== pubkey || previous.address.kind !== 'rtc') problem('key_mismatch');
        return { phase: 'paired', id };
      }
      const { url, token } = session;
      const result = await this.network.http.clientJson<{ qrPayload: unknown; session: CloudPairingSession }>(url, '/v1/pairing/sessions', {
        method: 'POST',
        body: { hubId, directory: true },
        token,
        signal,
      });
      const qr = directoryPayload(hub, session.user.id, result);
      sid = qr.sessionId;
      const noise = generateX25519KeyPair();
      const publicKey = Buffer.from(noise.publicKey).toString('base64url');
      const proof = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const pop = buildPairingPopMessage({ ...qr, devicePubkey: publicKey });
      const popSignature = sign('sha256', Buffer.from(pop), { key: proof.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
      await this.network.http.clientJson(url, '/v1/pairing/sessions/' + sid + '/claim', {
        method: 'POST',
        token,
        signal,
        body: {
          credential: qr.credential,
          deviceName: this.name(),
          deviceClass: 'desktop',
          devicePubkey: publicKey,
          signingPubkey: proof.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
          signingAlg: 'ES256',
          popSignature,
        },
      });
      signal.throwIfAborted();
      const attemptId = randomUUID();
      this.claim = {
        attemptId,
        qr,
        publicKey,
        secret: Buffer.from(noise.privateKey).toString('hex'),
        abort,
        record: { id, pubkey, address: { kind: 'rtc', hubId, cloudUrl: url }, name: hub.name, notifications: true },
        deadline: setTimeout(() => this.cancel(attemptId), Math.max(0, qr.expiresAt - Date.now())),
      };
      return {
        phase: 'verify',
        attemptId,
        expiresAt: qr.expiresAt,
        hubFingerprint: keyFingerprint(Buffer.from(pin, 'base64url')),
        fingerprint: keyFingerprint(noise.publicKey),
      };
    } catch (e) {
      if (sid) this.withdraw(session, sid);
      throw e;
    } finally {
      if (this.starting === abort) this.starting = undefined;
    }
  }

  private withdraw(session: CloudSession, id: string) {
    void this.network.http
      .clientJson(session.url, '/v1/pairing/sessions/' + id, { method: 'DELETE', token: session.token })
      .catch(() => {});
  }
  cancel(id?: string) {
    if (!id) this.starting?.abort();
    const claim = this.claim;
    if (!claim || (id && claim.attemptId !== id)) return;
    this.claim = undefined;
    claim.abort.abort();
    clearTimeout(claim.deadline);
    if (this.session) this.withdraw(this.session, claim.qr.sessionId);
  }
  private async confirm(session: CloudSession, id: string): Promise<DesktopCloudResult> {
    const claim = this.claim;
    if (!claim || claim.attemptId !== id) problem('pairing_expired');
    if (this.starting) problem('busy');
    this.starting = claim.abort;
    const signal = claim.abort.signal;
    const { qr, record } = claim;
    try {
      const confirmedSession = await waitForConfirmation(
        {
          cloud: {
            getPairingSession: async (sid) =>
              (
                await this.network.http.clientJson<{ session: CloudPairingSession }>(session.url, '/v1/pairing/sessions/' + sid, {
                  method: 'GET',
                  token: session.token,
                  signal,
                })
              ).session,
          },
          signal,
          sessionId: qr.sessionId,
          expiresAt: qr.expiresAt,
        },
        (ms, s) => (ms ? sleep(ms, s) : undefined),
      );
      const deviceId = confirmReceipt({
        qr,
        confirmedSession,
        accountId: session.user.id,
        devicePublicKey: claim.publicKey,
        pushPubkey: null,
        deviceClass: 'desktop',
      });
      signal.throwIfAborted();
      await this.hooks.save(
        record,
        {
          route: record.id,
          deviceId,
          pairingId: qr.sessionId,
          hubKey: record.pubkey,
          secret: claim.secret,
          endpoints: qr.directEndpoints ?? [],
        },
        signal,
      );
      return { phase: 'paired', id: record.id };
    } catch (e) {
      this.cancel(id);
      throw e;
    } finally {
      clearTimeout(claim.deadline);
      if (this.claim === claim) this.claim = undefined;
      if (this.starting === claim.abort) this.starting = undefined;
    }
  }

  async connection(id: string, hubId: string, url: string | undefined, hubKey: string, signal: AbortSignal) {
    await this.restore();
    const session = this.session;
    if (!session || session.url !== url || cloudRouteId(session, hubId) !== id) problem('cloud_auth_expired');
    const device = await this.store.device(id, hubKey);
    signal.throwIfAborted();
    if (this.session !== session) problem('cancelled');
    return {
      ...device,
      rtcSession: (clientOpts: FusedRtcClientOptions, onHandle?: (handle: FusedRtcClient) => void) =>
        this.rtc
          .dialSession(this.network.http, this.network.createWs, session, hubId, device.deviceId, clientOpts, signal, onHandle)
          .catch((e) => this.expire(session, e)),
    };
  }

  async command(cmd: DesktopCloudCommand): Promise<DesktopCloudResult> {
    if (this.closed) problem('unavailable');
    if (cmd.action === 'logout') {
      await this.restore().catch(() => {});
      await this.logout();
      return { phase: 'signedOut' };
    }
    await this.restore();
    if (this.closed) problem('unavailable');
    const session = this.session;
    if (cmd.action === 'login') {
      if (!cmd.url || cloudUrlRefusal(cmd.url)) problem('invalid_address');
      if (session) problem('cloud_account_mismatch');
      if (this.changing || this.login.pending) problem('busy');
      const lifetime = this.life;
      await this.store.prepare();
      if (this.changing || lifetime !== this.life || this.session || this.closed) problem('cancelled');
      this.url = normalizeCloudUrl(cmd.url);
      return { phase: 'pending', ...(await this.login.start()) };
    }
    if (cmd.action === 'cancelLogin') {
      this.login.cancel(true);
      this.error = undefined;
    }
    if (cmd.action === 'cancel') this.cancel(cmd.attemptId);
    if (!session) {
      if (this.login.pending) return { phase: 'pending', ...this.login.pending };
      if (this.error) return { phase: 'error', error: this.error };
      return { phase: 'signedOut', ...(this.url ? { url: this.url } : {}) };
    }
    try {
      return await this.signedIn(cmd, session);
    } catch (error) {
      return this.expire(session, error);
    }
  }

  private async signedIn(cmd: DesktopCloudCommand, session: CloudSession): Promise<DesktopCloudResult> {
    if (cmd.action === 'bind') await this.bindLocal(session);
    if (cmd.action === 'directory') {
      const hubs = await this.directory(session, this.life.signal);
      return {
        phase: 'directory',
        hubs: hubs.map((h) => ({
          hubId: h.hubId,
          hubPubkey: h.hubPubkey,
          online: h.online,
          name: h.name,
          id: cloudRouteId(session, h.hubId),
        })),
      };
    }
    if (cmd.action === 'pair') {
      if (cmd.id !== cloudRouteId(session, cmd.hubId)) problem('cloud_account_mismatch');
      return this.begin(session, cmd.hubId, cmd.hubPubkey);
    }
    if (cmd.action === 'confirm') return this.confirm(session, cmd.attemptId);
    return { phase: 'signedIn', url: session.url, username: session.user.username };
  }
}
