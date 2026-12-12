// Node-side handler for Op.TransportUpgrade (SSH+Yamux -> optional QUIC/UDP).
// Spawns the standalone quic-go helper in single-shot listen mode on an ephemeral
// UDP port with mutual Ed25519 SPKI SHA-256 pinning and a one-time auth token;
// once the authenticated hub connects, hands the QuicMux directly to Agent.serve.
import { statSync } from 'node:fs';
import { posix } from 'node:path';
import { env as brandEnv, SLUG } from '#shared/lib/brand.ts';
import type { Logger } from '#shared/lib/log.ts';
import { defaultRedactor } from '#shared/lib/redact.ts';
import { classifySystemError } from '#shared/lib/syserr.ts';
import { writeLine, type Header, type Reply } from '#shared/proto/agentproto/index.ts';
import type { StreamMux } from '#shared/proto/mux.ts';
import { QuicMux } from '#shared/proto/quicmux.ts';
import { carriedFile, ExecutableFile, type Carried } from './exefile.ts';
import type { Conn } from './stream.ts';

const SPKI_HEX_RE = /^[0-9a-fA-F]{64}$/;
const TOKEN_HEX_RE = /^[0-9a-fA-F]{32,1024}$/;
const DEFAULT_ACCEPT_TIMEOUT_MS = 10_000;
const MIN_ACCEPT_TIMEOUT_MS = 1_000;
const MAX_ACCEPT_TIMEOUT_MS = 15_000;

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Resolves the node-side QUIC transport helper executable in priority order:
 * 1. Explicit `opts.quicBin`
 * 2. `${ENV_PREFIX}QUIC_BIN` environment variable
 * 3. `<hostDir>/<slug>-quic`, which installCarriedQuic puts there (a run
 *    from the sources, which carries none, takes it as it is)
 */
export function resolveNodeQuicBinary(opts: {
  readonly quicBin?: string;
  readonly hostDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly exists?: (path: string) => boolean;
}): string | undefined {
  const exists = opts.exists ?? isRegularFile;
  const explicit = opts.quicBin?.trim();
  if (explicit) return exists(explicit) ? explicit : undefined;
  const fromEnv = (opts.env ?? process.env)[brandEnv('QUIC_BIN')]?.trim();
  if (fromEnv) return exists(fromEnv) ? fromEnv : undefined;
  const installed = posix.join(opts.hostDir, `${SLUG}-quic`);
  return exists(installed) ? installed : undefined;
}

/** Puts the QUIC helper this build carries (quic.gz, native/quic) at path,
 * checked by its SHA-256, unless it is there, and hashes the file again:
 * its path once it is the carried helper; null for a build that carries
 * none (a run from the sources); an error otherwise. A helper that runs
 * keeps the file it started from. */
export async function installCarriedQuic(path: string, carried?: Carried | null): Promise<string | null> {
  const c = carried === undefined ? await carriedFile('quic.gz') : carried;
  if (!c) return null;
  const f = new ExecutableFile(path);
  await f.ensure(c);
  if ((await f.digest(true)) !== c.digest) throw new Error(`${path} is not the helper this build carries`);
  return path;
}

function clampAcceptTimeout(ms?: number): number {
  if (ms === undefined) return DEFAULT_ACCEPT_TIMEOUT_MS;
  return Math.max(MIN_ACCEPT_TIMEOUT_MS, Math.min(MAX_ACCEPT_TIMEOUT_MS, Math.trunc(ms)));
}

export interface ServeTransportUpgradeOptions {
  readonly hostDir: string;
  readonly quicBin?: string;
  readonly quicBind?: string;
  readonly client: string;
  readonly sshConn: string;
  readonly logger: Logger;
  /** Aborts when the current SSH/Yamux request session or the agent ends. */
  readonly signal: AbortSignal;
  /** Aborts only when the agent itself shuts down (independent of the old Yamux session). */
  readonly agentSignal: AbortSignal;
  /** Tracks background tasks so Agent.close() drains them cleanly. */
  readonly track: (p: Promise<unknown>) => void;
  /** Serves the upgraded StreamMux as a first-class AgentSession. */
  readonly serve: (mux: StreamMux, client: string, sshConn: string) => Promise<void>;
}

/** Handles one Op.TransportUpgrade stream from a hub session. */
export async function serveTransportUpgrade(conn: Conn, h: Header, opts: ServeTransportUpgradeOptions): Promise<void> {
  const req = h.transport_upgrade;
  if (!req || typeof req !== 'object') {
    await writeLine(conn.stream, {
      ok: false,
      code: 'bad_params',
      error: 'bad_params: missing transport_upgrade parameters',
    } satisfies Reply);
    return;
  }

  if ((req.protocol as string) !== 'quic') {
    await writeLine(conn.stream, {
      ok: false,
      code: 'unsupported',
      error: `unsupported: transport protocol ${JSON.stringify(req.protocol)}`,
    } satisfies Reply);
    return;
  }

  if (
    typeof req.client_spki_sha256 !== 'string' ||
    !SPKI_HEX_RE.test(req.client_spki_sha256) ||
    typeof req.token !== 'string' ||
    !TOKEN_HEX_RE.test(req.token) ||
    (req.accept_timeout_ms !== undefined && (typeof req.accept_timeout_ms !== 'number' || !Number.isFinite(req.accept_timeout_ms)))
  ) {
    await writeLine(conn.stream, {
      ok: false,
      code: 'bad_params',
      error: 'bad_params: invalid client_spki_sha256 or token',
    } satisfies Reply);
    return;
  }

  // An explicit helper (tests, <ENV_PREFIX>QUIC_BIN) as it is; else the one
  // this build carries, verified just now, never a file it did not check.
  let bin: string | undefined;
  let installErr: unknown;
  if (opts.quicBin?.trim() || process.env[brandEnv('QUIC_BIN')]?.trim())
    bin = resolveNodeQuicBinary({ quicBin: opts.quicBin, hostDir: opts.hostDir });
  else
    try {
      bin = (await installCarriedQuic(posix.join(opts.hostDir, `${SLUG}-quic`))) ?? resolveNodeQuicBinary({ hostDir: opts.hostDir });
    } catch (e) {
      installErr = e;
      opts.logger(`quic: install: ${(e as Error).message}`);
    }
  if (!bin) {
    const sys = installErr ? classifySystemError(installErr) : undefined;
    if (sys) {
      const detail = defaultRedactor.redactLine(sys.rawMessage);
      await writeLine(conn.stream, {
        ok: false,
        code: sys.code,
        error: `${sys.code}: ${detail}`,
        ...(detail ? { detail } : {}),
      } satisfies Reply);
      return;
    }
    await writeLine(conn.stream, {
      ok: false,
      code: 'unsupported',
      error: 'unsupported: quic transport helper not installed',
    } satisfies Reply);
    return;
  }

  if (opts.signal.aborted || opts.agentSignal.aborted) return;

  const acceptTimeoutMs = clampAcceptTimeout(req.accept_timeout_ms);
  const mux = new QuicMux({
    binaryPath: bin,
    onStderr: (line) => opts.logger(`quic: ${line}`),
  });

  const onSetupAbort = () => mux.close();
  opts.signal.addEventListener('abort', onSetupAbort, { once: true });

  let listening;
  try {
    await mux.start();
    listening = await mux.listen({
      bind: opts.quicBind ?? ':0',
      peerSpkiSha256: req.client_spki_sha256.toLowerCase(),
      token: req.token,
      acceptTimeoutMs,
    });
  } catch (e) {
    opts.signal.removeEventListener('abort', onSetupAbort);
    mux.close();
    await writeLine(conn.stream, {
      ok: false,
      code: 'failed',
      error: `quic listen failed: ${(e as Error).message}`,
    } satisfies Reply).catch(() => {});
    return;
  }

  // Prevent unhandled rejection if writing the reply fails or shutdown races.
  listening.connected.catch(() => {});

  if (opts.signal.aborted || opts.agentSignal.aborted || mux.closed) {
    opts.signal.removeEventListener('abort', onSetupAbort);
    mux.close();
    return;
  }

  try {
    await writeLine(conn.stream, {
      ok: true,
      transport_upgrade: {
        protocol: 'quic',
        udp_port: listening.port,
        server_spki_sha256: listening.spkiSha256,
      },
    } satisfies Reply);
  } catch {
    opts.signal.removeEventListener('abort', onSetupAbort);
    mux.close();
    return;
  }

  // Detach from the SSH+Yamux control session once the reply is written so
  // draining the old Yamux session never tears down the upgraded QUIC session.
  opts.signal.removeEventListener('abort', onSetupAbort);
  if (opts.agentSignal.aborted || mux.closed) {
    mux.close();
    return;
  }

  const onAgentStop = () => mux.close();
  opts.agentSignal.addEventListener('abort', onAgentStop, { once: true });

  opts.track(
    (async () => {
      try {
        await listening.connected;
        if (opts.agentSignal.aborted || mux.closed) {
          mux.close();
          return;
        }
        opts.agentSignal.removeEventListener('abort', onAgentStop);
        await opts.serve(mux, opts.client, opts.sshConn);
      } catch (e) {
        mux.close();
        if (!opts.agentSignal.aborted) {
          opts.logger(`quic upgrade: ${(e as Error).message}`);
        }
      } finally {
        opts.agentSignal.removeEventListener('abort', onAgentStop);
      }
    })(),
  );
}
