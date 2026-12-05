// Hub-side SSH+Yamux -> optional QUIC/UDP transport upgrade.
// Resolves the target UDP host safely (skipping ProxyJump / tunneled hosts),
// negotiates an ephemeral mutually-pinned QUIC listener over Op.TransportUpgrade,
// dials it within connectTimeoutMs, and falls back silently to SSH+Yamux on any failure.
// Node APIs only: runs under both Bun and Electron (Node).
import { randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, join } from 'node:path';
import { env as brandEnv, SLUG } from '#shared/lib/brand.ts';
import type { Logger } from '#shared/lib/log.ts';
import { nativeDevDir } from '#shared/lib/nativedev.ts';
import { nativeDevFile } from '#shared/lib/nativefile.ts';
import { Op } from '#shared/proto/agentproto/index.ts';
import { QuicMux } from '#shared/proto/quicmux.ts';
import type { Spec } from '../spec.ts';
import { Session } from './session.ts';

const SPKI_HEX_RE = /^[0-9a-fA-F]{64}$/;
const PORT_RE = /^\d{1,5}$/;
const UPGRADE_REPLY_TIMEOUT_MS = 5_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 1_500;
const DEFAULT_ACCEPT_TIMEOUT_MS = 10_000;
const READY_TIMEOUT_MS = 5_000;

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Resolves the hub-side QUIC transport helper binary (`<slug>-quic[.exe]`) in priority order:
 * 1. Explicit `opts.quicBin`
 * 2. `${ENV_PREFIX}QUIC_BIN` environment variable
 * 3. Sibling of the hub executable
 * 4. `dist/native/quic-<os>-<arch>[.exe]` (native/build.sh) of the repository, in a run from the
 *    sources only (nativeDevDir): never a directory of the working directory's
 */
export function resolveHubQuicBinary(
  opts: {
    readonly quicBin?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly execPath?: string;
    /** dist/native of a run from the sources (nativeDevDir); none in a compiled hub. */
    readonly devDir?: string | null;
    readonly platform?: NodeJS.Platform;
    readonly arch?: string;
    readonly exists?: (path: string) => boolean;
  } = {},
): string | undefined {
  const exists = opts.exists ?? isRegularFile;
  const explicit = opts.quicBin?.trim();
  if (explicit) return exists(explicit) ? explicit : undefined;
  const fromEnv = (opts.env ?? process.env)[brandEnv('QUIC_BIN')]?.trim();
  if (fromEnv) return exists(fromEnv) ? fromEnv : undefined;

  const platform = opts.platform ?? process.platform;
  const ext = platform === 'win32' ? '.exe' : '';
  const binName = `${SLUG}-quic${ext}`;

  const execPath = opts.execPath ?? process.execPath;
  if (execPath) {
    const sibling = join(dirname(execPath), binName);
    if (exists(sibling)) return sibling;
  }

  const dev = nativeDevFile('quic', platform, opts.arch ?? process.arch);
  const devDir = opts.devDir === undefined ? nativeDevDir() : opts.devDir;
  if (!dev || !devDir) return undefined;
  const candidate = join(devDir, dev);
  return exists(candidate) ? candidate : undefined;
}

/** Formats a host (IPv4, IPv6, or hostname) and UDP port into a Go net.JoinHostPort address. */
export function formatHostPort(host: string, port: number): string {
  if (host.startsWith('[') && host.endsWith(']')) return `${host}:${port}`;
  if (host.includes(':')) return `[${host}]:${port}`;
  return `${host}:${port}`;
}

function isValidPortStr(raw: string): boolean {
  if (!PORT_RE.test(raw)) return false;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

function stripZone(ip: string): string {
  const pct = ip.indexOf('%');
  return pct >= 0 ? ip.slice(0, pct) : ip;
}

function normalizeIp(raw: string): string {
  const base = stripZone(raw);
  if (base.toLowerCase().startsWith('::ffff:')) {
    const v4 = base.slice(7);
    if (isIP(v4) === 4) return v4;
  }
  return raw;
}

function isUnspecifiedIp(ip: string): boolean {
  const base = stripZone(ip).toLowerCase();
  return base === '0.0.0.0' || base === '::' || base === '0:0:0:0:0:0:0:0';
}

function isLinkLocalIpv6(ip: string): boolean {
  const base = stripZone(ip).toLowerCase();
  return /^fe[89ab][0-9a-f]:/.test(base);
}

function isLoopbackHost(host: string | null): boolean {
  if (!host) return false;
  const h = stripZone(host).toLowerCase();
  return h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

interface ParsedTarget {
  host: string | null;
  nonDirect: boolean;
}

function parseTarget(target?: string): ParsedTarget {
  const raw = target?.trim() ?? '';
  if (!raw) return { host: null, nonDirect: false };
  if (raw.startsWith('-') || /\s/.test(raw)) return { host: null, nonDirect: true };

  if (raw.startsWith('ssh://')) {
    try {
      const url = new URL(raw);
      if (url.protocol !== 'ssh:' || (url.pathname !== '' && url.pathname !== '/')) {
        return { host: null, nonDirect: true };
      }
      let h = url.hostname;
      if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
      if (!h || h.includes(',') || h.includes('/') || h.startsWith('~')) {
        return { host: null, nonDirect: true };
      }
      return { host: normalizeIp(h), nonDirect: false };
    } catch {
      return { host: null, nonDirect: true };
    }
  }

  const at = raw.lastIndexOf('@');
  const hostPort = at >= 0 ? raw.slice(at + 1) : raw;
  if (!hostPort || hostPort.includes(',') || hostPort.includes('/') || hostPort.startsWith('~') || hostPort.startsWith('-')) {
    return { host: null, nonDirect: true };
  }

  if (hostPort.startsWith('[')) {
    const close = hostPort.indexOf(']');
    if (close < 2) return { host: null, nonDirect: true };
    const inside = hostPort.slice(1, close);
    const rest = hostPort.slice(close + 1);
    if (rest !== '' && !(rest.startsWith(':') && isValidPortStr(rest.slice(1)))) {
      return { host: null, nonDirect: true };
    }
    if (isIP(stripZone(inside)) !== 6) return { host: null, nonDirect: true };
    return { host: normalizeIp(inside), nonDirect: false };
  }

  if (isIP(stripZone(hostPort)) === 6) {
    return { host: normalizeIp(hostPort), nonDirect: false };
  }

  const colon = hostPort.indexOf(':');
  if (colon >= 0) {
    const host = hostPort.slice(0, colon);
    const port = hostPort.slice(colon + 1);
    if (!host || !isValidPortStr(port)) return { host: null, nonDirect: true };
    return { host: normalizeIp(host), nonDirect: false };
  }

  return { host: normalizeIp(hostPort), nonDirect: false };
}

/** Extracts a directly dialable UDP host/IP from `sshConn` (`SSH_CONNECTION`:
 * `clientIp clientPort serverIp serverPort` -> `serverIp`) or `spec.target`,
 * returning `null` for local machines, ProxyJump lists, or tunneled/non-direct hosts. */
export function resolveQuicHost(spec: Pick<Spec, 'kind' | 'target'>, sshConn?: string): string | null {
  if (spec.kind !== 'ssh') return null;

  const parsed = parseTarget(spec.target);
  if (parsed.nonDirect) return null;

  const conn = sshConn?.trim();
  if (conn) {
    const parts = conn.split(/\s+/);
    if (parts.length === 4 && isValidPortStr(parts[1]!) && isValidPortStr(parts[3]!)) {
      const clientIp = normalizeIp(parts[0]!);
      const serverIp = normalizeIp(parts[2]!);
      const clientBase = stripZone(clientIp);
      const serverBase = stripZone(serverIp);
      if (isIP(clientBase) !== 0 && isIP(serverBase) !== 0) {
        // SSH arriving over loopback while targeting a non-loopback host indicates
        // a ProxyCommand / port-forward / reverse tunnel rather than a direct UDP peer.
        if ((isLoopbackHost(serverBase) || isLoopbackHost(clientBase)) && parsed.host && !isLoopbackHost(parsed.host)) {
          return null;
        }
        if (!isUnspecifiedIp(serverBase) && !isLinkLocalIpv6(serverBase)) {
          return serverIp;
        }
      }
    }
  }

  if (!parsed.host) return null;
  const targetBase = stripZone(parsed.host);
  if (isUnspecifiedIp(targetBase) || isLinkLocalIpv6(targetBase)) return null;
  return parsed.host;
}

export interface TryUpgradeToQuicOptions {
  readonly host: string;
  readonly quicBin: string;
  readonly connectTimeoutMs?: number;
  readonly acceptTimeoutMs?: number;
  readonly logger: Logger;
  readonly signal: AbortSignal;
}

/** Negotiates and dials a mutually-authenticated QUIC session over an existing
 * SSH+Yamux session. Returns the upgraded `Session` on success, or `null` on
 * any failure (older node, missing helper, UDP blocked, timeout, bad SPKI, abort)
 * so the caller silently continues on SSH+Yamux. */
export async function tryUpgradeToQuic(sshSession: Session, opts: TryUpgradeToQuicOptions): Promise<Session | null> {
  if (opts.signal.aborted || sshSession.closed || !opts.host || !opts.quicBin || !isRegularFile(opts.quicBin)) {
    return null;
  }

  const quicMux = new QuicMux({
    binaryPath: opts.quicBin,
    readyTimeoutMs: READY_TIMEOUT_MS,
    onStderr: (line) => opts.logger(`quic: ${line}`),
  });

  const onAbort = () => quicMux.close();
  opts.signal.addEventListener('abort', onAbort, { once: true });

  try {
    const ready = await quicMux.start();
    if (!SPKI_HEX_RE.test(ready.spkiSha256)) {
      throw new Error('invalid local quic spki digest');
    }

    const token = randomBytes(32).toString('hex');
    const acceptTimeoutMs = opts.acceptTimeoutMs ?? DEFAULT_ACCEPT_TIMEOUT_MS;
    const reply = await sshSession.request(
      {
        op: Op.TransportUpgrade,
        transport_upgrade: {
          protocol: 'quic',
          client_spki_sha256: ready.spkiSha256.toLowerCase(),
          token,
          accept_timeout_ms: acceptTimeoutMs,
        },
      },
      { signal: opts.signal, timeoutMs: UPGRADE_REPLY_TIMEOUT_MS },
    );

    const tu = reply.transport_upgrade;
    if (
      !tu ||
      tu.protocol !== 'quic' ||
      !Number.isInteger(tu.udp_port) ||
      tu.udp_port < 1 ||
      tu.udp_port > 65535 ||
      typeof tu.server_spki_sha256 !== 'string' ||
      !SPKI_HEX_RE.test(tu.server_spki_sha256)
    ) {
      throw new Error('invalid transport_upgrade reply');
    }

    await quicMux.dial({
      addr: formatHostPort(opts.host, tu.udp_port),
      peerSpkiSha256: tu.server_spki_sha256.toLowerCase(),
      token,
      timeoutMs: opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
    });

    if (opts.signal.aborted || quicMux.closed) {
      quicMux.close();
      return null;
    }

    // Upgrade succeeded: detach handshake abort signal so draining the old SSH+Yamux
    // session does not close the live QUIC session.
    opts.signal.removeEventListener('abort', onAbort);
    return new Session(quicMux, () => quicMux.close());
  } catch {
    opts.signal.removeEventListener('abort', onAbort);
    quicMux.close();
    return null;
  }
}
