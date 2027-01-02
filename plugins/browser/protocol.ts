// The browser pane's actions on a machine
// (docs/features/32-browser-and-ports.md), as the machine side serves them
// (features/browser/machine). Nothing listens on the machine: the hub
// opens a stream per connection of a forward.
import { z } from '../../backend/shared/vendor/zod.ts';
import { defineProtocol } from '../../backend/shared/contracts/protocol.ts';

/** Maximum number of listening ports probed in a single probe call. */
export const MAX_PROBE_PORTS = 64;

/** Protocol detected on a listening loopback port by the machine-side probe. */
export const portProtocol = z.enum(['http', 'https', 'other', 'unknown']);
export type PortProtocol = z.infer<typeof portProtocol>;

/** A TCP port something of the user listens on, on the machine's loopback
 * or every address; process names the program and pid is its process when
 * they are known (nodes of earlier releases send no pid). */
export const listeningPort = z.object({ port: z.int(), process: z.string().nullish(), pid: z.int().nullish() }).transform((p) => ({
  port: p.port,
  ...(p.process ? { process: p.process } : {}),
  ...(p.pid != null && p.pid > 1 ? { pid: p.pid } : {}),
}));

export const probeResult = z.object({
  port: z.int().min(1).max(65535),
  protocol: portProtocol,
});
export type ProbeResult = z.infer<typeof probeResult>;

export const browserProtocol = defineProtocol('browser', {
  /** Connects to port of the machine's own loopback (127.0.0.1, else ::1,
   * nothing else; refused when nothing answers within 5 s), answers, and
   * then carries the connection's bytes both ways on the stream until
   * both directions finish. */
  dial: { transfer: 'loopback', params: z.object({ port: z.int().min(1).max(65535) }), result: z.object({}), stream: true },
  /** Connects to a host the machine reaches, resolving its name there,
   * answers, and then carries bytes both ways. The machine's own loopback
   * and link-local addresses are refused, also when a name resolves to them:
   * a site could otherwise point its name at the machine's private services. */
  connect: {
    params: z.object({ host: z.string().min(1).max(253), port: z.int().min(1).max(65535) }),
    result: z.object({}),
    stream: true,
    timeoutMs: 20_000,
  },
  /** The listening ports, sorted, one entry per port, at most 200; the
   * agent looks for at most 10 s. Only these members reach the page. */
  listening: {
    params: z.object({}),
    result: z.object({ ports: z.array(listeningPort) }),
    timeoutMs: 15_000,
  },
  /** Probes listening loopback ports of the machine (only ports in the
   * machine's listening list, at most 64) to detect HTTP, HTTPS, or another
   * TCP protocol within bounded time and concurrency. */
  probe: {
    params: z.object({
      ports: z.array(z.int().min(1).max(65535)).max(MAX_PROBE_PORTS).optional(),
    }),
    result: z.object({ results: z.array(probeResult) }),
    timeoutMs: 10_000,
  },
  /** Ends the program that listens on port: SIGTERM to pid, only when a
   * new look at the listening ports finds that process on the port
   * (not_found when nothing of the user listens there, stale when
   * another process does) and it is neither the node nor its parent
   * (invalid_pid). */
  stop: {
    params: z.object({ port: z.int().min(1).max(65535), pid: z.int().min(2) }),
    result: z.object({ pid: z.int(), process: z.string().nullish() }),
    timeoutMs: 15_000,
  },
});

/** Public HTTP/protocol error codes emitted by the browser port-forwarding feature. */
export const ERROR_CODES = [
  'bad_request',
  'failed',
  'forward_local_only',
  'invalid_pid',
  'listen',
  'local_machine',
  'machine_changed',
  'not_found',
  'permission_denied',
  'port_in_use',
  'refused',
  'stale',
  'too_many',
  'unknown_machine',
  'upgrade_required',
] as const;
