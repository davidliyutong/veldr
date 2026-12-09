// WSS/SSH dialing, remote SSH pair runner, hub ID lookup, notification formatting,
// and close-reason classification helpers.
import { spawn } from 'node:child_process';
import tls from 'node:tls';
import { HUB_BIN, validInstance } from '../../../backend/shared/lib/brand';
import { UNSET_FOREIGN_RUNTIME_VARS } from '../../../backend/shared/lib/bunenv';
import { remoteSh, shQuote, sshControlArgs, type HublinkSession, type Transport } from '../../../backend/shared/proto/hublink/index';
// The WSS client directly: the transports' barrel pulls in WebRTC.
import { connectWssTransport, WssTransportError } from '../../../backend/shared/proto/hublink-transports/wss';
import { isValidSpkiPin, isValidWssHubUrl, type KnownHubAddress } from '../../../web/src/host/contract';
import { isValidHubId } from '../policy';
import { sendHublinkRequest } from '../remoteRouter';
import type { FormattedRemoteAgentNotification, RemoteHubAgentEvent, SshPairCommandResult, SshPairRunner } from './types';

const MAX_PAIR_STDOUT = 64 * 1024;
const MAX_PAIR_STDERR = 8 * 1024;
const DEFAULT_PAIR_TIMEOUT_MS = 20_000;
const DEFAULT_WSS_DIAL_TIMEOUT_MS = 10_000;

// ---- Dialing a hub's WSS endpoint (`<slug> serve --wss-listen`) ----

/** Why reaching a hub failed, by the code the UI says (`error.<code>`). */
export const HubDialErrorCode = {
  DialFailed: 'dial_failed',
  /** The certificate's key is not the pinned one: another server, or the hub's key changed. */
  TlsPinMismatch: 'tls_pin_mismatch',
  TlsCertExpired: 'tls_cert_expired',
  TlsCertInvalid: 'tls_cert_invalid',
  TlsCertMissing: 'tls_cert_missing',
  /** No pin, and neither Node's bundle nor the system trusts the certificate. */
  TlsCertUntrusted: 'tls_cert_untrusted',
  InvalidAddress: 'invalid_address',
} as const;
export type HubDialErrorCode = (typeof HubDialErrorCode)[keyof typeof HubDialErrorCode];

/** The certificate checks' failures: the session stays in `error` and retries
 * with backoff (a captive portal passes), rather than `disconnected`. */
export const TLS_DIAL_FAILURES: ReadonlySet<string> = new Set([
  HubDialErrorCode.TlsPinMismatch,
  HubDialErrorCode.TlsCertExpired,
  HubDialErrorCode.TlsCertInvalid,
  HubDialErrorCode.TlsCertMissing,
  HubDialErrorCode.TlsCertUntrusted,
]);

/** A failed dial, by its HubDialErrorCode. */
export class HubDialError extends Error {
  readonly code: HubDialErrorCode;
  constructor(code: HubDialErrorCode, message: string) {
    super(message);
    this.name = 'HubDialError';
    this.code = code;
  }
}

// What Node's TLS says of a certificate its trust store refuses (system mode).
const CERT_EXPIRED_RE = /certificate has expired|CERT_HAS_EXPIRED/i;
const CERT_UNTRUSTED_RE =
  /self[- ]signed|unable to (?:verify|get (?:local )?issuer)|certificate (?:is not yet valid|signature failure|chain)|Hostname\/IP does not match|altnames|UNABLE_TO_|CERT_/i;

/** The HubDialErrorCode of what dialing threw. */
export function hubDialErrorCode(err: unknown): HubDialErrorCode {
  if (err instanceof HubDialError) return err.code;
  if (!(err instanceof WssTransportError)) return HubDialErrorCode.DialFailed;
  switch (err.code) {
    case 'tls_pin_mismatch':
    case 'tls_cert_expired':
    case 'tls_cert_invalid':
    case 'tls_cert_missing':
      return err.code;
    case 'insecure_scheme':
    case 'invalid_config':
      return HubDialErrorCode.InvalidAddress;
    case 'connect_failed':
      if (CERT_EXPIRED_RE.test(err.message)) return HubDialErrorCode.TlsCertExpired;
      return CERT_UNTRUSTED_RE.test(err.message) ? HubDialErrorCode.TlsCertUntrusted : HubDialErrorCode.DialFailed;
    default:
      return HubDialErrorCode.DialFailed;
  }
}

let systemTrustCache: string[] | null | undefined;

/** Node's bundled roots and the operating system's trusted certificates
 * (an operator's own CA), where this Node can read them; undefined leaves
 * Node's default. Read once. */
function systemTrust(): string[] | undefined {
  if (systemTrustCache === undefined) {
    const get = (tls as { getCACertificates?: (type?: string) => string[] }).getCACertificates;
    try {
      systemTrustCache = get ? [...new Set([...get('default'), ...get('system')])] : null;
    } catch {
      systemTrustCache = null;
    }
  }
  return systemTrustCache ?? undefined;
}

export interface WssDialOptions {
  readonly signal?: AbortSignal;
  /** TCP, TLS and WebSocket upgrade together. Default 10 s. */
  readonly timeoutMs?: number;
  /** In system mode, the certificates to trust instead of the system's (tests). */
  readonly ca?: string | Buffer | ReadonlyArray<string | Buffer>;
}

/** Opens a hub's WSS endpoint as an L0 transport: with its pin, the
 * certificate's public key must hash to it (checked before any upgrade byte
 * is sent; the hub's self-signed certificate); without, the system's trust
 * and the host name decide. Throws HubDialError. */
export async function dialWss(address: Extract<KnownHubAddress, { kind: 'wss' }>, opts: WssDialOptions = {}): Promise<Transport> {
  if (!isValidWssHubUrl(address.url)) throw new HubDialError(HubDialErrorCode.InvalidAddress, 'not a wss:// hub address');
  if (address.spkiPin !== undefined && !isValidSpkiPin(address.spkiPin)) {
    throw new HubDialError(HubDialErrorCode.InvalidAddress, 'not a sha256/<base64> certificate pin');
  }
  const ca = opts.ca ?? systemTrust();
  try {
    return await connectWssTransport({
      url: address.url,
      tls: address.spkiPin ? { mode: 'pinned', pinnedSpkiSha256: address.spkiPin } : { mode: 'system', ...(ca ? { ca } : {}) },
      handshakeTimeoutMs: opts.timeoutMs ?? DEFAULT_WSS_DIAL_TIMEOUT_MS,
      signal: opts.signal,
    });
  } catch (err) {
    throw new HubDialError(hubDialErrorCode(err), err instanceof Error ? err.message : String(err));
  }
}

// ---- SSH Pairing (`<slug> pair --instance X`) ----

/** Builds the remote POSIX shell script running `<slug> pair [--instance X]`. */
export function remotePairCommand(opts: { bin?: string; instance?: string } = {}): string {
  const bin = opts.bin ?? HUB_BIN;
  if (!bin || /[\0\r\n]/.test(bin)) throw new Error('invalid remote pair binary');
  const instance = opts.instance ?? '';
  if (!validInstance(instance)) throw new Error(`invalid instance name: ${instance}`);
  const cmd = instance ? `exec ${shQuote(bin)} pair --instance ${shQuote(instance)}` : `exec ${shQuote(bin)} pair`;
  return `${UNSET_FOREIGN_RUNTIME_VARS}; ${cmd}`;
}

/** Builds the argv list passed to system `ssh` for `<slug> pair [--instance X]`. */
export function sshPairArgs(opts: { target: string; instance?: string; controlDir?: string; bin?: string }): string[] {
  if (!opts.target || /[\0\r\n]/.test(opts.target)) throw new Error('invalid ssh target');
  return ['-T', ...sshControlArgs({ controlDir: opts.controlDir }), '--', opts.target, remoteSh(remotePairCommand(opts))];
}

/** Default runner executing system `ssh` `<slug> pair` with `{ pubkey, name, deviceClass }` on stdin. */
export function runSystemSshPair(opts: Parameters<SshPairRunner>[0]): Promise<SshPairCommandResult> {
  const args = sshPairArgs(opts);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PAIR_TIMEOUT_MS;
  return new Promise<SshPairCommandResult>((resolveResult) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const proc = spawn(opts.sshBin ?? 'ssh', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const finish = (code: number | null, failure?: SshPairCommandResult['failure']) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult({ code, stdout: stdout.trim(), stderr: stderr.trim(), ...(failure ? { failure } : {}) });
    };
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish(124, 'timeout');
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();

    proc.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout.length < MAX_PAIR_STDOUT) stdout += chunk.slice(0, MAX_PAIR_STDOUT - stdout.length);
    });
    proc.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-MAX_PAIR_STDERR);
    });
    proc.once('error', () => finish(1, 'spawn'));
    proc.once('close', (code) => finish(code));
    try {
      proc.stdin?.end(opts.stdinJson);
    } catch {
      // ignore broken pipe
    }
  });
}

/** The hub's id over a normal session (`GET /api/devices`, an administrator's
 * route), or undefined when the session's user may not read it. */
export async function lookupHubIdOver(session: HublinkSession): Promise<string | undefined> {
  const res = await sendHublinkRequest(
    session,
    new Request('https://localhost/api/devices', { method: 'GET', signal: AbortSignal.timeout(5_000) }),
  ).catch(() => undefined);
  if (!res?.ok) return undefined;
  const j = (await res.json().catch(() => undefined)) as { hubId?: unknown } | undefined;
  return typeof j?.hubId === 'string' && isValidHubId(j.hubId) ? j.hubId : undefined;
}

/** Formats a backend `/ws` `agent` `AgentStatusEvent` from a background remote
 * Hub into desktop notification options, or returns `undefined` for non-notifiable
 * states (`working`, `idle`, `unknown`). Matches `web/src/notify.ts`. */
export function formatRemoteAgentNotification(
  ev: RemoteHubAgentEvent,
  formatTitle: (status: 'blocked' | 'done', who: string) => string,
): FormattedRemoteAgentNotification | undefined {
  const status = typeof ev.data.agent_status === 'string' ? ev.data.agent_status : '';
  if (status !== 'blocked' && status !== 'done') return undefined;
  // Empty when the event names no agent: formatTitle says it in the user's language.
  const who =
    (typeof ev.data.display_agent === 'string' && ev.data.display_agent.trim()) ||
    (typeof ev.data.agent === 'string' && ev.data.agent.trim()) ||
    '';
  const eventTitle = typeof ev.data.title === 'string' ? ev.data.title.trim() : '';
  const terminal = typeof ev.data.terminal === 'string' ? ev.data.terminal.trim() : '';
  const chat = typeof ev.data.chat === 'string' ? ev.data.chat.trim() : '';
  const sourceKey = terminal || (chat ? `chat:${chat}` : 'agent');
  return {
    status,
    who,
    title: `${ev.hubName} · ${formatTitle(status, who)}`,
    body: eventTitle ? `${ev.machine}\n${eventTitle}` : ev.machine,
    tag: `remote:${ev.hubId}:${ev.machine}:${sourceKey}`,
    urgency: status === 'blocked' ? 'critical' : 'normal',
    silent: !ev.sound,
  };
}

/** Matches exact or `goaway(code): ...`-prefixed revocation close reasons. */
export function parseRevokedCloseReason(reason: string): 'device_revoked' | 'user_disabled' | undefined {
  const r = reason.trim();
  if (!r) return undefined;
  if (r === 'device_revoked' || /(?:^|[\s:(])device_revoked(?:$|[\s)])/.test(r)) return 'device_revoked';
  if (r === 'user_disabled' || /(?:^|[\s:(])user_disabled(?:$|[\s)])/.test(r)) return 'user_disabled';
  return undefined;
}
