import { network } from '#shared/host/network.ts';
import { installation } from '#shared/host/executable.ts';
// The hub's remote publishing (docs/features/46-remote-mode.md): what the
// `remote.*` settings (kernel/config/remote.ts) ask for, applied to the
// hublink server as they change, the same for the desktop app's built-in hub
// and `serve`:
//
//   - SSH: client.sock (Linux and macOS) with `<slug> dial` relays. A
//     headless hub binds it always (its administration and recovery path)
//     and with SSH off refuses relays; the built-in hub binds it only while
//     SSH is on. `auto` is on for a headless hub, off for the built-in one.
//   - WSS: the direct endpoint (wss.ts) while `remote.wss.listen` names an
//     address, started, restarted or stopped as it and the certificate
//     change; the certificate files are read again every hour.
//   - Pairing: the hublink policy's pair requests and pairing codes; turning
//     codes off withdraws the live ones.
//
// Changes are applied one after another, then Access.notify('remote') tells
// the open pages. Nothing listens until a host calls start(); in strict mode
// (serve) a failure of what a command-line flag asks for, or of client.sock
// of a headless hub, is thrown (the hub does not start).
import { SerialQueue } from '#shared/lib/wait.ts';
import { hostname, networkInterfaces, userInfo, type NetworkInterfaceInfo } from 'node:os';
import { basename } from 'node:path';
import { watchFiles } from '#shared/host/userfile.ts';
import { HUB_BIN } from '#shared/lib/brand.ts';
import type { Logger } from '#shared/lib/log.ts';
import { keyFingerprint } from '#shared/proto/pairing/request.ts';
import { remoteHubCommand, remoteSh } from '#shared/proto/hublink/ssh.ts';
import { MAX_LIVE_PAIR_CODES, PAIR_CODE_TTL_MS, type Access } from '../access/index.ts';
import type { Audit } from '../audit.ts';
import { REMOTE, RemoteKey, SshMode } from '../config/remote.ts';
import type { Settings } from '../config/settings/index.ts';
import type { HubIdentity } from '../devices/index.ts';
import { hubName, macComputerName } from './hubname.ts';
import { HubCloudConnector, type HubCloudConnectorOptions } from './cloud.ts';
import {
  advertisedUrl,
  isWildcardHost,
  MAX_ADVERTISED,
  MAX_ADVERTISED_URL,
  parseListenAddress,
  urlHost,
  WSS_PATH,
  wssUrl,
} from './listen.ts';
import { RemoteErrorCode, type OfferEndpoints, type RemoteStatus } from './remote-types.ts';
import { HublinkCloseReason, type HublinkServer } from './server.ts';
import { Fail } from '../fail.ts';
import { normalizeCloudUrl, cloudUrlRefusal } from './listen.ts';
import { type CloudOwnerCommand, type CloudOwnerResult, clientSocketPath } from './socket-owner.ts';
import { loadWssTls, RENEW_BEFORE_DAYS, startWssEndpoint, WssEndpointError, type WssEndpoint } from './wss.ts';

/** Fallback/retry interval (ms) when checking or renewing a WSS certificate. */
export const CERT_CHECK_MS = 60 * 60_000;

const RENEW_LEAD_MS = RENEW_BEFORE_DAYS * 86_400_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Why sessions end when an endpoint is turned off. */
export const PublishCloseReason = {
  SshDisabled: HublinkCloseReason.SshDisabled,
  WssDisabled: 'wss_disabled',
  WssChanged: 'wss_changed',
  /** The certificate files changed: the endpoint starts again with them. */
  WssCertChanged: 'wss_cert_changed',
} as const;

/** What the host says about itself. */
export interface PublisherHost {
  /** The namespace of client.sock and of `dial --instance`. */
  readonly nodeInstance: string;
  /** Where the self-signed WSS certificate is kept ('': a new one each start). */
  readonly selfSignedFile: string;
  /** Where Cloud credentials are kept (`<data>/hub-cloud.json`; '': in-memory only). */
  readonly cloudFile?: string;
  /** A headless hub (`serve`): client.sock is bound always. */
  readonly headless: boolean;
  /** A failure of what a flag asks for (or of a headless hub's client.sock)
   * makes start() throw. */
  readonly strictFlags: boolean;
  /** Offline mode (--offline): blocks Cloud HTTP and signaling WSS traffic. */
  readonly offline?: boolean;
}

/** What the publisher reads of the system; tests give their own. */
export interface PublisherSystem {
  platform: NodeJS.Platform;
  /** This executable: the binary `dial` runs. */
  execPath: string;
  env: NodeJS.ProcessEnv;
  interfaces: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  hostname: () => string;
  /** macOS's ComputerName ('' for none), the default of the hub's name. */
  computerName: () => string;
  username: () => string;
  /** client.sock's path ('' on Windows). */
  socketPath: string;
  certCheckMs: number;
}

export interface HubPublisherOptions {
  readonly hublink: HublinkServer;
  readonly settings: Settings;
  readonly access: Access;
  readonly audit: Audit;
  readonly logger: Logger;
  readonly identity: HubIdentity;
  readonly host: PublisherHost;
  readonly system?: Partial<PublisherSystem>;
  /** Optional overrides for the Cloud connector (offline tests). */
  readonly cloud?: Partial<
    Pick<
      HubCloudConnectorOptions,
      | 'fetch'
      | 'createWebSocket'
      | 'rtcHelper'
      | 'now'
      | 'reconnectBaseMs'
      | 'reconnectMaxMs'
      | 'pingIntervalMs'
      | 'rtcOpenTimeoutMs'
      | 'httpTimeoutMs'
    >
  >;
}

/** The settings as the publisher reads them. */
interface Desired {
  ssh: SshMode;
  listen: string;
  cert: string;
  key: string;
  advertise: string[];
  code: boolean;
  requests: boolean;
  cloudUrl: string;
  cloudPublish: boolean;
}

/** A word for a POSIX shell: as it is when it needs no quoting. */
const shellWord = (s: string): string => (/^[A-Za-z0-9_./=:@%+-]+$/.test(s) ? s : `'${s.replaceAll("'", `'"'"'`)}'`);

/** The options of an authorized_keys line that run command and nothing
 * else (no forwarding, no pty). OpenSSH reads `\"` in a quoted option as a
 * quote and keeps every other backslash, so quotes alone are escaped. */
export const authorizedKeysPrefix = (command: string): string => `command="${command.replaceAll('"', '\\"')}",restrict`;

/** Whether path runs from where an update or a restart moves it: macOS's
 * App Translocation, an AppImage's mount. */
const transientPath = (path: string, env: NodeJS.ProcessEnv): boolean =>
  path.includes('/AppTranslocation/') || path.includes('/.mount_') || !!env.APPIMAGE;

/** What offerUrlsFor takes: the endpoint as bound, the DNS names of an
 * operator's certificate (none for the self-signed one), remote.wss.advertise
 * and the host's network interfaces. */
export interface OfferUrlInput {
  readonly host: string;
  readonly port: number;
  readonly dnsNames: readonly string[];
  readonly advertise: readonly string[];
  readonly interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>;
}

/** The URLs a pairing offer names, at most MAX_ADVERTISED of at most
 * MAX_ADVERTISED_URL characters: remote.wss.advertise's; else the bound
 * address when it is one interface's; else (listening on every interface)
 * the certificate's DNS names (not wildcards), then the interfaces'
 * addresses a device on the network may reach (not loopback; IPv6, not
 * link-local, only when listening on `::`). */
export function offerUrlsFor(i: OfferUrlInput): string[] {
  const out: string[] = [];
  const add = (u: string) => {
    if (out.length < MAX_ADVERTISED && u.length <= MAX_ADVERTISED_URL && !out.includes(u)) out.push(u);
  };
  if (i.advertise.length > 0) {
    for (const item of i.advertise) {
      try {
        add(advertisedUrl(item, i.port));
      } catch {
        // refused by the setting's check already
      }
    }
    return out;
  }
  if (!isWildcardHost(i.host)) {
    add(wssUrl(i.host, i.port));
    return out;
  }
  for (const name of i.dnsNames) if (!name.includes('*')) add(wssUrl(name, i.port));
  for (const list of Object.values(i.interfaces)) {
    for (const a of list ?? []) {
      if (a.internal) continue;
      if (a.family === 'IPv4') add(wssUrl(a.address, i.port));
      else if (i.host === '::' && a.family === 'IPv6' && !/^fe[89ab]/i.test(a.address)) add(wssUrl(a.address, i.port));
    }
  }
  return out;
}

export class HubPublisher {
  private readonly o: HubPublisherOptions;
  private readonly sys: PublisherSystem;
  private readonly certCheckOverride?: number;
  private readonly settings: Settings<(typeof REMOTE)['settings']>;
  readonly cloud: HubCloudConnector;
  private wss?: WssEndpoint;
  /** The listen address, certificate and key the endpoint was last started with. */
  private wssConfig = '';
  private wssError?: RemoteErrorCode;
  private sshError?: RemoteErrorCode;
  private readonly changes = new SerialQueue();
  private unsubscribe?: () => void;
  private unsubscribePlugins?: () => void;
  private unsubscribeListenerClosed?: () => void;
  private certTimer?: ReturnType<typeof setTimeout>;
  private certWatchAc?: AbortController;
  private started = false;
  private closed = false;

  constructor(o: HubPublisherOptions) {
    this.o = o;
    this.certCheckOverride = o.system?.certCheckMs;
    const platform = o.system?.platform ?? process.platform;
    this.sys = {
      platform,
      execPath: installation(),
      env: process.env,
      interfaces: networkInterfaces,
      hostname,
      computerName: macComputerName,
      username: () => userInfo().username,
      socketPath: platform === 'win32' ? '' : clientSocketPath(o.host.nodeInstance),
      certCheckMs: CERT_CHECK_MS,
      ...o.system,
    };
    this.settings = o.settings.of(REMOTE);
    this.cloud = new HubCloudConnector({
      hublink: o.hublink,
      identity: o.identity,
      access: o.access,
      audit: o.audit,
      logger: o.logger,
      credentialsFile: o.host.cloudFile ?? '',
      hubName: () => this.hubName() ?? o.identity.hubId,
      offerEndpoints: () => this.offerEndpoints(),
      onStateChange: () => o.access.notify('remote'),
      instance: o.host.nodeInstance,
      platform: this.sys.platform,
      env: this.sys.env,
      ...(o.host.offline ? { offline: o.host.offline } : {}),
      ...o.cloud,
    });
  }

  /** Publishes what the settings ask for and follows their changes. Throws
   * in strict mode (see the file's comment). */
  async start(): Promise<void> {
    if (this.started || this.closed) return;
    this.started = true;
    if (this.o.host.headless) this.o.hublink.setCloudOwner((cmd) => this.manageCloud(cmd));
    this.unsubscribe = this.o.settings.onChange((changes) => {
      if (changes.some((c) => c.key.startsWith('remote.'))) this.schedule();
    });
    this.unsubscribePlugins = this.o.hublink.onCapabilitiesChange(() => {
      if (this.closed) return;
      void this.changes
        .run(async () => {
          if (this.closed) return;
          await this.o.hublink.publishAdmission();
        })
        .catch((e) => this.o.logger(`remote publishing: ${(e as Error).message}`));
    });
    this.unsubscribeListenerClosed = network?.onListenerClosed((listener, reason) => this.handleListenerClosed(listener, reason));
    await this.changes.run(() => this.apply(this.o.host.strictFlags));
  }

  private async manageCloud(cmd: CloudOwnerCommand): Promise<CloudOwnerResult> {
    if (this.closed) throw new Fail('unavailable', 503);
    let window: CloudOwnerResult['window'];
    switch (cmd.action) {
      case 'login': {
        if (this.cloud.status().signedIn) throw new Fail('already_signed_in', 409, 'Sign out before changing Cloud accounts');
        if (cmd.url !== undefined) {
          if (!cmd.url || cloudUrlRefusal(cmd.url)) throw new Fail('invalid_url', 400);
          if (normalizeCloudUrl(this.settings.get(RemoteKey.CloudUrl)) !== normalizeCloudUrl(cmd.url)) {
            this.settings.set(RemoteKey.CloudUrl, '', normalizeCloudUrl(cmd.url));
            await this.changes.idle();
          }
          if (this.cloud.status().url !== normalizeCloudUrl(cmd.url)) throw new Fail('conflict', 409);
        }
        await this.cloud.startLogin();
        break;
      }
      case 'cancelLogin':
        if (this.cloud.status().pendingLogin?.userCode === cmd.userCode) this.cloud.cancelLogin();
        break;
      case 'publish':
      case 'unpublish':
        if (cmd.action === 'publish' && !this.cloud.status().signedIn) throw new Fail('unauthenticated', 401);
        this.settings.set(RemoteKey.CloudPublish, '', cmd.action === 'publish');
        await this.changes.idle();
        break;
      case 'logout':
        await this.cloud.logout();
        break;
      case 'open':
        window = await this.cloud.openWindow();
        break;
      case 'read':
        window = await this.cloud.readWindow(cmd.windowId);
        break;
      case 'decide':
        await this.cloud.decideWindow(cmd.windowId, cmd.sessionId, cmd.devicePubkey, cmd.approve);
        break;
      case 'close':
        await this.cloud.closeWindow(cmd.windowId);
        break;
      case 'status':
        break;
    }
    return { cloud: this.cloud.status(), name: this.hubName() ?? this.o.identity.hubId, window };
  }

  /** Whether a certificate renewal timer or file watcher is active (for tests). */
  get hasCertMonitor(): boolean {
    return this.certTimer !== undefined || this.certWatchAc !== undefined;
  }

  /** Applies the settings again (as a change of them does); resolves once applied. */
  reconcile(): Promise<void> {
    return this.changes.run(() => this.apply(false));
  }

  /** Stops the WSS endpoint, Cloud connector and following the settings; client.sock closes with the hublink server. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.o.hublink.setCloudOwner(undefined);
    this.unsubscribe?.();
    this.unsubscribePlugins?.();
    this.unsubscribeListenerClosed?.();
    this.clearCertMonitor();
    await this.changes.idle();
    await this.cloud.close();
    await this.stopWss(HublinkCloseReason.ServerShutdown);
  }

  /** The WSS endpoint as bound, for a launcher's ready line. */
  endpoint(): { url: string; spkiPin: string; selfSigned: boolean } | undefined {
    return this.wss ? { url: this.wss.url, spkiPin: this.wss.spkiPin, selfSigned: this.wss.selfSigned } : undefined;
  }

  private schedule(): void {
    this.reconcile().catch((e) => this.o.logger(`remote publishing: ${(e as Error).message}`));
  }

  /** The hub's name as its devices show it (hubname.ts): the remote.name
   * setting, else the computer's; undefined when there is none. */
  hubName(): string | undefined {
    return this.safe(() =>
      hubName(this.settings.get(RemoteKey.Name), {
        platform: this.sys.platform,
        hostname: this.sys.hostname,
        computerName: this.sys.computerName,
      }),
    );
  }

  private desired(): Desired {
    const s = this.settings;
    return {
      ssh: s.get(RemoteKey.Ssh),
      listen: s.get(RemoteKey.WssListen),
      cert: s.get(RemoteKey.WssCert),
      key: s.get(RemoteKey.WssKey),
      advertise: s.get(RemoteKey.WssAdvertise),
      code: s.get(RemoteKey.PairingCode),
      requests: s.get(RemoteKey.PairingRequests),
      cloudUrl: s.get(RemoteKey.CloudUrl),
      cloudPublish: s.get(RemoteKey.CloudPublish),
    };
  }

  private get sshSupported(): boolean {
    return this.sys.platform !== 'win32';
  }

  private sshEnabled(d: Desired): boolean {
    return this.sshSupported && (d.ssh === SshMode.On || (d.ssh === SshMode.Auto && this.o.host.headless));
  }

  /** Whether a command-line flag fixes key. */
  private locked(key: string): boolean {
    return this.o.settings.state('backend').values[key]?.locked === true;
  }

  private handleListenerClosed(listener: number, reason: string): void {
    if (listener !== 2 || this.closed) return;
    void this.changes
      .run(async () => {
        if (this.closed || !this.wss || network?.liveListener(2)) return;
        const ep = this.wss;
        this.clearCertMonitor();
        this.wss = undefined;
        this.wssError = RemoteErrorCode.WssListenDenied;
        this.o.logger(`WSS endpoint ${ep.url} closed unexpectedly: ${reason}`);
        this.o.audit.log(null, 'remote.publish', {
          endpoint: 'wss',
          state: 'failed',
          address: ep.url,
          error: this.wssError,
        });
        const d = this.desired();
        await this.cloud.reconcile({
          url: d.cloudUrl,
          publish: d.cloudPublish,
          locked: this.locked(RemoteKey.CloudUrl),
          endpoints: this.offerEndpoints(),
        });
        this.o.access.notify('remote');
      })
      .catch((e) => this.o.logger(`remote publishing: ${(e as Error).message}`));
  }

  private async apply(strict: boolean): Promise<void> {
    if (this.closed) return;
    const d = this.desired();
    const { hublink, access } = this.o;
    hublink.setPolicy({ relay: this.sshEnabled(d), pairingRequests: d.requests, pairingCode: d.code });
    // Configure admission policy before binding listeners so early peers never hit not_published.
    await hublink.publishAdmission({ syncListeners: false });
    await this.applySsh(d, strict);
    await this.applyWss(d, strict);
    const rtcUrl =
      d.cloudPublish && !this.o.host.offline && this.cloud.signedInFor(d.cloudUrl) ? normalizeCloudUrl(d.cloudUrl) || undefined : undefined;
    try {
      await this.cloud.syncRtcListener(rtcUrl);
    } catch (e) {
      this.o.logger(`cloud rtc publish: ${(e as Error).message}`);
    }
    await hublink.publishAdmission({ syncListeners: true });
    await this.cloud.reconcile({
      url: d.cloudUrl,
      publish: d.cloudPublish,
      locked: this.locked(RemoteKey.CloudUrl),
      endpoints: this.offerEndpoints(),
    });
    if (!d.code) access.pairCodes.cancelLive();
    access.notify('remote');
  }

  private async applySsh(d: Desired, strict: boolean): Promise<void> {
    const { hublink, logger, audit } = this.o;
    if (!this.sshSupported) {
      this.sshError = RemoteErrorCode.SshUnsupportedPlatform;
      return;
    }
    const enabled = this.sshEnabled(d);
    const bind = this.o.host.headless || enabled;
    const listening = hublink.socketPath !== undefined;
    if (!enabled) {
      // Close sessions with the business reason before withdrawing the listener.
      // Relayed sessions end; a headless hub's direct client.sock ones stay.
      if (this.o.host.headless) hublink.closeRelayed(PublishCloseReason.SshDisabled);
      else hublink.closeTransportKind('socket', PublishCloseReason.SshDisabled);
    }
    if (bind && !listening) {
      try {
        await hublink.listen(this.sys.socketPath);
        this.sshError = undefined;
        audit.log(null, 'remote.publish', { endpoint: 'ssh', state: 'listening', socket: this.sys.socketPath });
      } catch (e) {
        this.sshError = RemoteErrorCode.SshListenFailed;
        const why = `client.sock (${this.sys.socketPath}): ${(e as Error).message}`;
        logger(why);
        audit.log(null, 'remote.publish', { endpoint: 'ssh', state: 'failed', error: this.sshError });
        if (strict && this.o.host.headless) throw new Error(why);
      }
    } else if (!bind && listening) {
      await hublink.stopListening();
      audit.log(null, 'remote.publish', { endpoint: 'ssh', state: 'stopped' });
    }
    if (!bind) this.sshError = undefined;
  }

  private clearCertMonitor(): void {
    if (this.certTimer !== undefined) {
      clearTimeout(this.certTimer);
      this.certTimer = undefined;
    }
    if (this.certWatchAc) {
      this.certWatchAc.abort();
      this.certWatchAc = undefined;
    }
  }

  /** Arms certificate monitoring ONLY while WSS is active:
   *  - Self-signed cert: one single-shot timer scheduled for `notAfter - renewLead`
   *    (stepped by MAX_TIMEOUT_MS if farther than ~24.8 days away), zero hourly polling.
   *  - Operator cert/key files: event-driven directory watch via watchFiles().
   *  - Explicit `system.certCheckMs` override (tests): capped single-shot timer. */
  private armCertMonitor(ep: WssEndpoint, d: Desired, retryAfterMs?: number): void {
    this.clearCertMonitor();
    if (this.closed || this.wss !== ep) return;

    if (!ep.selfSigned && this.certCheckOverride === undefined && retryAfterMs === undefined) {
      const files = [d.cert, d.key].filter(Boolean);
      if (files.length === 0) return;
      const ac = new AbortController();
      this.certWatchAc = ac;
      void watchFiles(
        ac.signal,
        files,
        () => {
          if (!ac.signal.aborted && this.wss === ep) this.checkCert();
        },
        { debounceMs: 250, fallbackPollMs: this.sys.certCheckMs },
      );
      return;
    }

    const renewAt = Number.isFinite(ep.cert.notAfter) ? ep.cert.notAfter - RENEW_LEAD_MS + 1000 : Number.NaN;
    let delay: number;
    if (retryAfterMs !== undefined) {
      delay = Math.max(1, retryAfterMs);
    } else if (this.certCheckOverride !== undefined) {
      delay = Math.max(1, this.certCheckOverride);
    } else if (Number.isFinite(renewAt)) {
      delay = Math.max(1, renewAt - Date.now());
    } else {
      delay = Math.max(1, this.sys.certCheckMs);
    }
    delay = Math.min(delay, MAX_TIMEOUT_MS);

    this.certTimer = setTimeout(() => {
      this.certTimer = undefined;
      if (this.closed || this.wss !== ep) return;
      if (this.certCheckOverride === undefined && retryAfterMs === undefined && Number.isFinite(renewAt) && Date.now() < renewAt) {
        this.armCertMonitor(ep, this.desired());
        return;
      }
      this.checkCert();
    }, delay);
    (this.certTimer as { unref?: () => void }).unref?.();
  }

  private async stopWss(reason: string): Promise<void> {
    this.clearCertMonitor();
    const ep = this.wss;
    if (!ep) return;
    this.wss = undefined;
    this.o.hublink.closeTransportKind('wss', reason);
    await ep.close();
    this.o.audit.log(null, 'remote.publish', { endpoint: 'wss', state: 'stopped', address: ep.url });
  }

  /** Starts, restarts or stops the WSS endpoint as the settings say.
   * restart: start it again even when they did not change (a changed
   * certificate), on the port it had. */
  private async applyWss(d: Desired, strict: boolean, restart?: { port: number }): Promise<void> {
    const { hublink, logger, audit } = this.o;
    const want = d.listen ? JSON.stringify([d.listen, d.cert, d.key]) : '';
    if (!restart && want === this.wssConfig && (this.wss !== undefined || want === '')) return;
    await this.stopWss(restart ? PublishCloseReason.WssCertChanged : want ? PublishCloseReason.WssChanged : PublishCloseReason.WssDisabled);
    this.wssConfig = want;
    this.wssError = undefined;
    if (!want) return;
    let listen = d.listen;
    if (restart) {
      // Port 0 asked for any port: keep the one the clients were given.
      const { host, port } = parseListenAddress(d.listen);
      if (port === 0) listen = `${urlHost(host)}:${restart.port}`;
    }
    try {
      const ep = await startWssEndpoint(hublink, {
        listen,
        ...(d.cert || d.key ? { certFile: d.cert, keyFile: d.key } : {}),
        selfSignedFile: this.o.host.selfSignedFile,
        logger,
      });
      if (this.closed) {
        await ep.close();
        return;
      }
      this.wss = ep;
      this.armCertMonitor(ep, d);
      logger(`WSS endpoint ${ep.url} (${ep.selfSigned ? 'self-signed certificate' : `certificate ${d.cert}`}, pin ${ep.spkiPin})`);
      audit.log(null, 'remote.publish', { endpoint: 'wss', state: 'listening', address: ep.url, self_signed: ep.selfSigned });
    } catch (e) {
      const errorCode = e instanceof WssEndpointError ? e.code : RemoteErrorCode.WssListenDenied;
      const live =
        !restart && d.cert && d.key && (errorCode === RemoteErrorCode.WssCertUnreadable || errorCode === RemoteErrorCode.WssCertKeyPair)
          ? network?.liveListener(2)
          : undefined;
      if (live?.kind === 'wss') {
        const preserved = network?.preserveListener(2, {
          accept: (connection, _relay, remote) => hublink.acceptCore(connection, 'network', remote),
        });
        if (preserved) {
          const url = `wss://${urlHost(live.host)}:${live.port}${WSS_PATH}`;
          const ep: WssEndpoint = {
            url,
            host: live.host,
            port: live.port,
            spkiPin: '',
            selfSigned: false,
            cert: { subject: '', dnsNames: [], notAfter: Number.NaN },
            certChanged() {
              loadWssTls({ certFile: d.cert, keyFile: d.key, host: live.host });
              return true;
            },
            close: preserved.close,
          };
          this.wss = ep;
          this.wssError = errorCode;
          this.armCertMonitor(ep, d);
          logger(`WSS endpoint ${url}: operator certificate unreadable after restart, keeping live listener: ${(e as Error).message}`);
          audit.log(null, 'remote.publish', { endpoint: 'wss', state: 'failed', address: d.listen, error: this.wssError });
          return;
        }
      }
      this.wssError = errorCode;
      const why = `WSS endpoint ${d.listen}: ${(e as Error).message}`;
      logger(why);
      audit.log(null, 'remote.publish', { endpoint: 'wss', state: 'failed', address: d.listen, error: this.wssError });
      if (strict && [RemoteKey.WssListen, RemoteKey.WssCert, RemoteKey.WssKey].some((k) => this.locked(k))) {
        throw new Error(`--wss-listen ${d.listen}: ${(e as Error).message}`);
      }
    }
  }

  /** Reads the certificate again and, when it changed, starts the
   * endpoint again with it: Bun's TLS server keeps the certificate it
   * started with. Open WSS sessions end and their clients connect again. */
  private checkCert(): void {
    void this.changes.run(async () => {
      const ep = this.wss;
      if (!ep || this.closed) return;
      let changed: boolean;
      try {
        changed = ep.certChanged();
      } catch (e) {
        this.wssError = e instanceof WssEndpointError ? e.code : RemoteErrorCode.WssCertUnreadable;
        this.o.logger(`WSS endpoint ${ep.url}: the certificate cannot be read again, the one served stays: ${(e as Error).message}`);
        const d = this.desired();
        await this.cloud.reconcile({
          url: d.cloudUrl,
          publish: d.cloudPublish,
          locked: this.locked(RemoteKey.CloudUrl),
          endpoints: this.offerEndpoints(),
        });
        this.o.access.notify('remote');
        if (this.wss === ep && !this.closed && (ep.selfSigned || this.certCheckOverride !== undefined)) {
          this.armCertMonitor(ep, this.desired(), this.certCheckOverride ?? this.sys.certCheckMs);
        }
        return;
      }
      if (!changed) {
        if (this.wss === ep && !this.closed && (ep.selfSigned || this.certCheckOverride !== undefined)) {
          this.armCertMonitor(ep, this.desired(), this.certCheckOverride ?? this.sys.certCheckMs);
        }
        return;
      }
      await this.applyWss(this.desired(), false, { port: ep.port });
      const next = this.wss;
      if (next) {
        this.o.logger(`WSS endpoint ${next.url}: started again with its certificate read again (pin ${next.spkiPin})`);
        this.o.audit.log(null, 'remote.publish', {
          endpoint: 'wss',
          state: 'cert_reloaded',
          address: next.url,
          self_signed: next.selfSigned,
          ...(next.selfSigned ? { pin: next.spkiPin } : {}),
        });
      }
      const d = this.desired();
      await this.cloud.reconcile({
        url: d.cloudUrl,
        publish: d.cloudPublish,
        locked: this.locked(RemoteKey.CloudUrl),
        endpoints: this.offerEndpoints(),
      });
      this.o.access.notify('remote');
    });
  }

  /** The binary `dial` runs: this executable when it is the hub's, else
   * its name on PATH; stable when its path survives updates. */
  private binary(): { path: string; stable: boolean } {
    const exe = this.sys.execPath;
    const isHub = basename(exe).replace(/\.exe$/i, '') === HUB_BIN;
    return isHub ? { path: exe, stable: !transientPath(exe, this.sys.env) } : { path: HUB_BIN, stable: false };
  }

  private safe<T>(fn: () => T): T | undefined {
    try {
      return fn();
    } catch {
      return undefined;
    }
  }

  /** The URLs pairing offers name for the running endpoint (offerUrlsFor). */
  private offerUrls(d: Desired): string[] {
    const ep = this.wss;
    if (!ep) return [];
    return offerUrlsFor({
      host: ep.host,
      port: ep.port,
      dnsNames: ep.selfSigned ? [] : ep.cert.dnsNames,
      advertise: d.advertise,
      interfaces: this.safe(this.sys.interfaces) ?? {},
    });
  }

  /** Where a pairing offer says the hub is reached: its WSS URLs (with the
   * self-signed certificate's pin) and, while SSH is on and client.sock
   * bound, its SSH target. */
  offerEndpoints(): OfferEndpoints {
    const d = this.desired();
    const out: OfferEndpoints = {};
    const ep = this.wss;
    const urls = this.offerUrls(d);
    if (ep && urls.length > 0) out.wss = urls.map((url) => (ep.selfSigned ? { url, pin: ep.spkiPin } : { url }));
    if (this.sshEnabled(d) && this.o.hublink.socketPath !== undefined) {
      const user = this.safe(this.sys.username);
      const host = this.safe(this.sys.hostname);
      const bin = this.binary().path;
      const instance = this.o.host.nodeInstance;
      out.ssh = {
        ...(user ? { user } : {}),
        ...(host ? { host } : {}),
        ...(instance ? { instance } : {}),
        ...(bin.startsWith('/') ? { bin } : {}),
      };
    }
    return out;
  }

  /** The hub's remote publishing as the settings page shows it. */
  status(): RemoteStatus {
    const d = this.desired();
    const { identity, access, hublink } = this.o;
    const bin = this.binary();
    const instance = this.o.host.nodeInstance;
    const dialCommand = this.safe(() => remoteSh(remoteHubCommand('dial', { bin: bin.path, instance }))) ?? '';
    const ep = this.wss;
    return {
      hubId: identity.hubId,
      pubkey: identity.publicKeyHex,
      fingerprint: keyFingerprint(identity.staticKeyPair.publicKey),
      name: this.hubName() ?? '',
      defaultName:
        this.safe(() => hubName('', { platform: this.sys.platform, hostname: this.sys.hostname, computerName: this.sys.computerName })) ??
        '',
      host: this.safe(this.sys.hostname) ?? '',
      user: this.safe(this.sys.username) ?? '',
      platform: this.sys.platform,
      headless: this.o.host.headless,
      ssh: {
        setting: d.ssh,
        supported: this.sshSupported,
        enabled: this.sshEnabled(d),
        listening: hublink.socketPath !== undefined,
        socket: this.sys.socketPath,
        binary: bin.path,
        binaryStable: bin.stable,
        instance,
        dialCommand,
        authorizedKeysPrefix: dialCommand ? authorizedKeysPrefix(dialCommand) : '',
        pairExample: [
          shellWord(bin.path),
          'pair',
          ...(instance ? ['--instance', instance] : []),
          '--pubkey',
          '<public key>',
          '--name',
          '<device name>',
          '--device-class',
          'desktop',
        ].join(' '),
        activeSessions: hublink.countTransportKind('socket'),
        ...(this.sshError ? { error: this.sshError } : {}),
      },
      wss: {
        listen: d.listen,
        locked: this.locked(RemoteKey.WssListen),
        listening: ep !== undefined,
        activeSessions: hublink.countTransportKind('wss'),
        ...(ep ? { bound: ep.url } : {}),
        urls: this.offerUrls(d),
        ...(ep?.selfSigned ? { spkiPin: ep.spkiPin } : {}),
        ...(ep ? { selfSigned: ep.selfSigned, cert: { ...ep.cert, dnsNames: [...ep.cert.dnsNames] } } : {}),
        ...(this.wssError ? { error: this.wssError } : {}),
      },
      pairing: {
        code: d.code,
        requests: d.requests,
        codeTtlMs: PAIR_CODE_TTL_MS,
        maxCodes: MAX_LIVE_PAIR_CODES,
        liveCodes: access.pairCodes.liveCount(),
        pendingRequests: access.listPendingPairRequests().length,
      },
      cloud: this.cloud.status(),
    };
  }
}
