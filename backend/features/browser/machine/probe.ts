// Protocol detection for listening loopback ports on the machine
// (docs/features/32-browser-and-ports.md): connects to loopback only
// (127.0.0.1, else ::1), checks in order:
//   1. wait 250 ms for a server-initiated banner (non-HTTP/HTTPS -> 'other');
//   2. send `GET / HTTP/1.0\r\nHost: localhost\r\nConnection: close\r\n\r\n` and read up to 512 B;
//   3. attempt a TLS handshake without certificate verification.
// Bounded by 1.5 s per port, concurrency 8, and 5 s total budget.
import { connect as connectTCP, type Socket } from 'node:net';
import { connect as connectTLS, type TLSSocket } from 'node:tls';
import { MAX_PROBE_PORTS, type PortProtocol, type ProbeResult } from '../protocol.ts';

export const PROBE_BANNER_MS = 250;
export const PROBE_HTTP_MAX_BYTES = 512;
export const PROBE_PORT_MS = 1_500;
export const PROBE_CONCURRENCY = 8;
export const PROBE_TOTAL_MS = 5_000;

const HTTP_PROBE_REQUEST = 'GET / HTTP/1.0\r\nHost: localhost\r\nConnection: close\r\n\r\n';
const HTTP_RESPONSE_RE = /^HTTP\/\d/i;

export interface ProbeOptions {
  signal?: AbortSignal;
  /** Time to wait for a server banner before sending the HTTP probe (250 ms). */
  bannerMs?: number;
  /** Per-port time budget (1500 ms). */
  perPortMs?: number;
  /** Total time budget across all ports (5000 ms). */
  totalMs?: number;
  /** Maximum number of concurrent port probes (8). */
  concurrency?: number;
}

type LoopbackHost = '127.0.0.1' | '::1';

function remaining(deadline: number): number {
  return Math.max(0, deadline - Date.now());
}

/** Connects plain TCP to a single loopback host within timeoutMs. */
function dialLoopbackHost(host: LoopbackHost, port: number, timeoutMs: number, signal: AbortSignal): Promise<Socket> {
  if (signal.aborted || timeoutMs <= 0) return Promise.reject(new Error('aborted'));
  return new Promise((resolve, reject) => {
    const sock = connectTCP({ host, port });
    const done = (err?: Error) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      sock.off('error', onError);
      sock.off('connect', onConnect);
      if (err) {
        sock.destroy();
        reject(err);
      } else {
        resolve(sock);
      }
    };
    const onError = (e: Error) => done(e);
    const onConnect = () => done();
    const onAbort = () => done(new Error('aborted'));
    const timer = setTimeout(() => done(new Error('timeout')), timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    sock.once('error', onError);
    sock.once('connect', onConnect);
  });
}

/** Connects to port on the machine's loopback (127.0.0.1, else ::1). */
async function dialLoopback(port: number, deadline: number, signal: AbortSignal): Promise<{ host: LoopbackHost; sock: Socket } | null> {
  for (const host of ['127.0.0.1', '::1'] as const) {
    const left = remaining(deadline);
    if (signal.aborted || left <= 0) return null;
    try {
      const sock = await dialLoopbackHost(host, port, left, signal);
      return { host, sock };
    } catch {
      if (signal.aborted) return null;
    }
  }
  return null;
}

type BannerOutcome = 'banner' | 'silent' | 'closed' | 'aborted';

/** Step 1: wait up to bannerMs to see if the server speaks first. */
function waitBanner(sock: Socket, waitMs: number, signal: AbortSignal): Promise<BannerOutcome> {
  if (signal.aborted) return Promise.resolve('aborted');
  if (waitMs <= 0) return Promise.resolve('silent');
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: BannerOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      sock.off('data', onData);
      sock.off('end', onClosed);
      sock.off('close', onClosed);
      sock.off('error', onClosed);
      resolve(outcome);
    };
    const onData = (chunk: Buffer) => {
      if (chunk.length > 0) finish('banner');
    };
    const onClosed = () => finish('closed');
    const onAbort = () => finish('aborted');
    const timer = setTimeout(() => finish('silent'), waitMs);
    signal.addEventListener('abort', onAbort, { once: true });
    sock.on('data', onData);
    sock.once('end', onClosed);
    sock.once('close', onClosed);
    sock.once('error', onClosed);
  });
}

interface HttpProbeOutcome {
  kind: 'http' | 'non_http' | 'closed' | 'timeout' | 'aborted';
}

/** Step 2: send `GET / HTTP/1.0\r\nHost: localhost\r\nConnection: close\r\n\r\n`
 * on sock and read at most PROBE_HTTP_MAX_BYTES bytes. Always destroys sock before resolving. */
function probeHTTP(sock: Socket, waitMs: number, signal: AbortSignal): Promise<HttpProbeOutcome> {
  if (signal.aborted) {
    sock.destroy();
    return Promise.resolve({ kind: 'aborted' });
  }
  if (waitMs <= 0) {
    sock.destroy();
    return Promise.resolve({ kind: 'timeout' });
  }
  return new Promise((resolve) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let total = 0;

    const classify = (timedOut: boolean): HttpProbeOutcome => {
      if (total > 0) {
        const text = Buffer.concat(chunks, total).toString('latin1', 0, Math.min(total, PROBE_HTTP_MAX_BYTES));
        if (HTTP_RESPONSE_RE.test(text)) return { kind: 'http' };
        return { kind: 'non_http' };
      }
      return { kind: timedOut ? 'timeout' : 'closed' };
    };

    const finish = (outcome: HttpProbeOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      sock.off('data', onData);
      sock.off('end', onClosed);
      sock.off('close', onClosed);
      sock.off('error', onClosed);
      sock.destroy();
      resolve(outcome);
    };

    const onData = (chunk: Buffer) => {
      if (chunk.length === 0) return;
      const room = PROBE_HTTP_MAX_BYTES - total;
      if (room > 0) {
        const take = chunk.length > room ? chunk.subarray(0, room) : chunk;
        chunks.push(take);
        total += take.length;
      }
      // Decide as soon as the status line ends or we hit the 512-byte cap.
      if (total >= PROBE_HTTP_MAX_BYTES || chunk.includes(0x0a)) {
        finish(classify(false));
      }
    };
    const onClosed = () => finish(classify(false));
    const onAbort = () => finish({ kind: 'aborted' });
    const timer = setTimeout(() => finish(classify(true)), waitMs);

    signal.addEventListener('abort', onAbort, { once: true });
    sock.on('data', onData);
    sock.once('end', onClosed);
    sock.once('close', onClosed);
    sock.once('error', onClosed);
    try {
      sock.write(HTTP_PROBE_REQUEST);
    } catch {
      finish({ kind: 'closed' });
    }
  });
}

type TlsOutcome = 'tls' | 'failed' | 'timeout' | 'aborted';

/** Step 3: attempt a TLS handshake on host:port without cert verification. */
function probeTLS(host: LoopbackHost, port: number, waitMs: number, signal: AbortSignal): Promise<TlsOutcome> {
  if (signal.aborted) return Promise.resolve('aborted');
  if (waitMs <= 0) return Promise.resolve('timeout');
  return new Promise((resolve) => {
    let settled = false;
    let sock: TLSSocket;
    const finish = (outcome: TlsOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      sock?.off('secureConnect', onSecure);
      sock?.off('error', onFail);
      sock?.off('close', onFail);
      sock?.destroy();
      resolve(outcome);
    };
    const onSecure = () => finish('tls');
    const onFail = () => finish('failed');
    const onAbort = () => finish('aborted');
    const timer = setTimeout(() => finish('timeout'), waitMs);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      sock = connectTLS({ host, port, rejectUnauthorized: false });
    } catch {
      finish('failed');
      return;
    }
    sock.once('secureConnect', onSecure);
    sock.once('error', onFail);
    sock.once('close', onFail);
  });
}

/** Probes one listening loopback port within perPortMs (bounded by signal). */
export async function probePort(port: number, o: ProbeOptions = {}): Promise<PortProtocol> {
  const perPortMs = o.perPortMs ?? PROBE_PORT_MS;
  const bannerMs = o.bannerMs ?? PROBE_BANNER_MS;
  const ac = new AbortController();
  const onOuterAbort = () => ac.abort();
  if (o.signal?.aborted) return 'unknown';
  o.signal?.addEventListener('abort', onOuterAbort, { once: true });
  const deadline = Date.now() + perPortMs;
  const portTimer = setTimeout(() => ac.abort(), perPortMs);

  try {
    const dialed = await dialLoopback(port, deadline, ac.signal);
    if (!dialed) return 'unknown';
    const { host, sock } = dialed;
    sock.on('error', () => {});

    // 1. Wait up to bannerMs for a server-initiated banner.
    const banner = await waitBanner(sock, Math.min(bannerMs, remaining(deadline)), ac.signal);
    if (banner === 'banner') {
      sock.destroy();
      return 'other';
    }
    if (banner === 'aborted') {
      sock.destroy();
      return 'unknown';
    }

    // 2. Send HEAD / HTTP/1.0 (no Host header), read up to 512 bytes.
    let httpOutcome: HttpProbeOutcome;
    if (banner === 'closed') {
      sock.destroy();
      httpOutcome = { kind: 'closed' };
    } else {
      const left = remaining(deadline);
      // Leave half of the remaining per-port budget for step 3 (TLS) in case
      // a non-HTTP service stays silent on plain HTTP.
      const httpBudget = left > 1 ? Math.max(1, Math.floor(left / 2)) : left;
      httpOutcome = await probeHTTP(sock, httpBudget, ac.signal);
    }
    if (httpOutcome.kind === 'http') return 'http';
    if (httpOutcome.kind === 'aborted') return 'unknown';

    // 3. Try a TLS handshake without certificate verification.
    const tls = await probeTLS(host, port, remaining(deadline), ac.signal);
    if (tls === 'tls') return 'https';
    if (tls === 'aborted') return httpOutcome.kind === 'non_http' ? 'other' : 'unknown';
    if (tls === 'failed') return 'other';
    // TLS timed out: still 'other' if step 2 already saw non-HTTP bytes.
    return httpOutcome.kind === 'non_http' ? 'other' : 'unknown';
  } finally {
    clearTimeout(portTimer);
    o.signal?.removeEventListener('abort', onOuterAbort);
  }
}

/** Probes at most MAX_PROBE_PORTS loopback ports with bounded concurrency
 * and a total time budget. Ports not finished within the total budget
 * resolve to 'unknown'. */
export async function probePorts(ports: readonly number[], o: ProbeOptions = {}): Promise<ProbeResult[]> {
  const targets = ports.slice(0, MAX_PROBE_PORTS);
  if (targets.length === 0) return [];
  const totalMs = o.totalMs ?? PROBE_TOTAL_MS;
  const concurrency = Math.max(1, o.concurrency ?? PROBE_CONCURRENCY);

  const totalAc = new AbortController();
  const onOuterAbort = () => totalAc.abort();
  if (o.signal?.aborted) {
    return targets.map((port) => ({ port, protocol: 'unknown' }));
  }
  o.signal?.addEventListener('abort', onOuterAbort, { once: true });
  const totalTimer = setTimeout(() => totalAc.abort(), totalMs);

  const out: ProbeResult[] = targets.map((port) => ({ port, protocol: 'unknown' }));
  let next = 0;

  const worker = async () => {
    for (;;) {
      if (totalAc.signal.aborted) return;
      const idx = next++;
      if (idx >= targets.length) return;
      const port = targets[idx]!;
      const protocol = await probePort(port, {
        signal: totalAc.signal,
        bannerMs: o.bannerMs,
        perPortMs: o.perPortMs,
      });
      out[idx] = { port, protocol };
    }
  };

  try {
    const n = Math.min(concurrency, targets.length);
    await Promise.all(Array.from({ length: n }, () => worker()));
  } finally {
    clearTimeout(totalTimer);
    o.signal?.removeEventListener('abort', onOuterAbort);
  }
  return out;
}
