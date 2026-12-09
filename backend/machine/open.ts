// The product's command in the terminals of the instance's terminal core
// (docs/features/49-terminal-command.md): `<data dir>/bin/<slug>`, a
// script running this host's platform link to the agent's executable
// (links.ts), which the hub puts first in the terminals' PATH (agentproto
// Info.cli_dir); and <run>/open.sock, on which `<slug> open PATH` asks to
// show files in the window that shows its terminal.
//
// The socket admits only this user's processes (0600 in the 0700 run
// directory, peer uid), a few at once, one bounded request each, at a
// bounded rate. The agent relays a request to its hubs over streams of op
// term.open: with several hubs it asks each how long ago one of its
// clients typed into the terminal (probe), and the hub whose client typed
// last shows the files (open). The request's terminal is the caller's
// claim (its HC_TERMINAL_ID): where to show the files, never a grant; the
// window reads them with its own user's access.
import type { Socket } from 'node:net';
import { posix } from 'node:path';
import { SLUG } from '#shared/lib/brand.ts';
import { Bucket } from '#shared/lib/bucket.ts';
import { Reader } from '#shared/lib/streamio.ts';
import {
  MAX_OPEN_LINE,
  OPEN_SOCK,
  Op,
  OpenAction,
  OpenCode,
  cleanOpenRequest,
  validOpenRequest,
  writeLine,
  type OpenRequest,
  type OpenResponse,
  type Reply,
} from '#shared/proto/agentproto/index.ts';
import { closeStream } from '#shared/proto/yamux.ts';
import type { Agent, AgentSession } from './agent.ts';
import { linkCommand } from './links.ts';
import { serveSocket } from './sockets.ts';
import { peerCred, socketFd } from './sys/proc.ts';

/** The command's name in <data dir>/bin. */
export const CLI_NAME = SLUG;

/** The command, a POSIX shell script that runs this host's platform link
 * (`<slug>-<uname -s>-<uname -m>`) beside it. */
export const CLI_SCRIPT = `#!/bin/sh
# The ${SLUG} command in the terminals ${SLUG} starts: the agent of this
# host's system and architecture, linked beside this script.
exec "$(dirname "$0")/${CLI_NAME}-$(uname -s)-$(uname -m)" "$@"
`;

/** Makes dir/<slug> the script that runs this host's platform link, and
 * that link a link to exe (links.ts). */
export function linkCLI(dir: string, exe: string): Promise<void> {
  return linkCommand(dir, CLI_NAME, CLI_SCRIPT, exe);
}

/** Connections served at once; more are closed. */
const MAX_CONNS = 8;
/** How long a connection may take to send its request. */
const READ_MS = 5000;
/** How long a hub may take to answer a probe. */
const PROBE_MS = 3000;
/** How long a hub may take to show the files. */
const OPEN_MS = 5000;
/** The requests a burst may have, and the time each is earned back in. */
export const RATE_BURST = 8;
export const RATE_MS = 1000;

/** Serves <run>/open.sock until signal ends; the newest agent of the
 * instance serves it (sockets.ts). */
export function serveOpen(
  agent: Pick<Agent, 'dirs' | 'logger' | 'liveSessions' | 'signal'>,
  o: { signal: AbortSignal; everyMs?: number; peerCred?: (c: Socket) => { pid: number; uid: number }; rate?: Bucket },
): Promise<void> {
  const rate = o.rate ?? new Bucket(RATE_BURST, RATE_MS);
  let active = 0;
  return serveSocket(
    'open',
    posix.join(agent.dirs.run, OPEN_SOCK),
    (c: Socket) => {
      c.on('error', () => {});
      if (active >= MAX_CONNS) {
        c.destroy();
        return;
      }
      let cred: { pid: number; uid: number };
      try {
        cred = (o.peerCred ?? ((s: Socket) => peerCred(socketFd(s))))(c);
      } catch (e) {
        agent.logger(`open: refused a connection (${(e as Error).message})`);
        c.destroy();
        return;
      }
      if (cred.uid !== process.getuid!()) {
        agent.logger(`open: refused a connection from uid ${cred.uid}`);
        c.destroy();
        return;
      }
      active++;
      void (async () => {
        const answer = (r: OpenResponse) => writeLine(c, r).catch(() => {});
        const timer = setTimeout(() => c.destroy(), READ_MS);
        try {
          let line: string;
          try {
            line = await new Reader(c).line(MAX_OPEN_LINE);
          } catch {
            return;
          } finally {
            clearTimeout(timer);
          }
          let req: unknown;
          try {
            req = JSON.parse(line);
          } catch {
            req = undefined;
          }
          if (!validOpenRequest(req)) return void (await answer({ ok: false, code: OpenCode.BadRequest, error: 'not a request' }));
          if (!rate.take()) return void (await answer({ ok: false, code: OpenCode.Busy, error: 'too many requests' }));
          await answer(await relayOpen(agent.liveSessions(), cleanOpenRequest(req), agent.signal));
        } finally {
          active--;
          c.end();
        }
      })();
    },
    { signal: o.signal, logger: agent.logger, everyMs: o.everyMs },
  );
}

/** Shows req's files through the hub whose client typed into the terminal
 * last: with one hub that hub decides; with several each is probed first,
 * and the open goes to the freshest typist's hub (the next one when that
 * one no longer has a window for it). */
export async function relayOpen(sessions: AgentSession[], req: OpenRequest, signal: AbortSignal): Promise<OpenResponse> {
  if (sessions.length === 0) return { ok: false, code: OpenCode.NoHub, error: 'no hub is connected' };
  let order = sessions;
  if (sessions.length > 1) {
    const typed = await Promise.all(
      sessions.map(async (s) => {
        const r = await ask(s, OpenAction.Probe, req, PROBE_MS, signal);
        return r.ok && typeof r.open?.typed_ms === 'number' && r.open.typed_ms >= 0 ? r.open.typed_ms : undefined;
      }),
    );
    order = sessions
      .map((s, i) => ({ s, ms: typed[i] }))
      .filter((x): x is { s: AgentSession; ms: number } => x.ms !== undefined)
      .sort((a, b) => a.ms - b.ms)
      .map((x) => x.s);
    if (order.length === 0) return { ok: false, code: OpenCode.NoWindow, error: 'no window shows the terminal' };
  }
  let last: OpenResponse = { ok: false, code: OpenCode.NoWindow, error: 'no window shows the terminal' };
  for (const s of order) {
    const r = await ask(s, OpenAction.Open, req, OPEN_MS, signal);
    if (r.ok) return { ok: true };
    last = { ok: false, code: r.code || OpenCode.NoWindow, ...(r.error ? { error: r.error } : {}) };
    if (r.code !== OpenCode.NoWindow) break;
  }
  return last;
}

/** One action of a term.open stream towards s's hub: its reply, or a
 * refusal when the hub does not take the stream (an earlier release) or
 * goes away. */
async function ask(s: AgentSession, action: string, req: OpenRequest, timeoutMs: number, signal: AbortSignal): Promise<Reply> {
  try {
    const { conn, reply } = await s.ask({ op: Op.TermOpen, action, params: req }, timeoutMs, signal);
    conn.reader.release();
    closeStream(conn.stream);
    // A hub of an earlier release answers that it serves no such stream.
    if (!reply.ok && !reply.code) return { ok: false, code: OpenCode.Unsupported, error: reply.error };
    return reply;
  } catch {
    return { ok: false, code: OpenCode.NoWindow, error: 'the hub went away' };
  }
}
