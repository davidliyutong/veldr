import { network } from '#shared/host/network.ts';
// The hub process's side of the desktop bridge (shared/proto/hublink/bridge.ts +
// control.ts): it starts the hub when the main process says so, answers each
// request and adopts each channel the main process hands it, and stops the hub
// when told (or when its stdin pipe closes). Nothing here listens on TCP: the
// app's windows reach the hub only through its main process.
import type { Hub } from '#kernel/hub.ts';
import { serveHublinkChannel, serveHublinkRequest, type Port } from '#shared/proto/hublink/bridge.ts';
import type { Composed } from '#hosts/common/compose.ts';
import type { DesktopControlChannel, DesktopRpcEvent, DesktopRpcRequest, DesktopRpcResponse, FromHub, HubStart, ToHub } from './control.ts';

/** What the parent control channel gives: a message's data and the virtual
 * ports sent with it (muxChild on stdio, or a test's stand-in). */
export interface Parent<P> {
  on(event: 'message', fn: (e: { data: unknown; ports: readonly P[] }) => void): unknown;
  postMessage(m: FromHub): void;
}

export interface ServeOptions<P> {
  start(s: HubStart, desktopControl?: DesktopControlChannel): Composed | Promise<Composed>;
  /** The bridge's view of a port the main process sent. */
  port(p: P): Port;
  logger: (line: string) => void;
  /** Ends the process once the hub stopped. */
  exit(code: number): void;
  /** Optional external abort signal (such as stdin EOF). */
  stop?: AbortController;
  /** Optional override of the per-message channel limit (tests). */
  maxMessage?: number;
}

const isToHub = (m: unknown): m is ToHub => typeof m === 'object' && m !== null && typeof (m as { t?: unknown }).t === 'string';

/** Serves the main process on parent; the hub it starts ends with stop. */
export function serveParent<P>(parent: Parent<P>, o: ServeOptions<P>): void {
  let hub: Hub | undefined;
  let starting = false;
  const stop = o.stop ?? new AbortController();
  const rpcResponseListeners = new Set<(res: DesktopRpcResponse) => void>();
  const rpcEventListeners = new Set<(ev: DesktopRpcEvent) => void>();
  const disconnectListeners = new Set<() => void>();
  let controlConnected = true;

  const notifyDisconnect = () => {
    if (!controlConnected) return;
    controlConnected = false;
    for (const fn of [...disconnectListeners]) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  };
  stop.signal.addEventListener('abort', notifyDisconnect, { once: true });

  const desktopControl: DesktopControlChannel = {
    get connected() {
      return controlConnected && !stop.signal.aborted;
    },
    transportKind: 'stdio',
    sendRpc(req: DesktopRpcRequest) {
      if (!controlConnected || stop.signal.aborted) throw new Error('desktop control channel disconnected');
      parent.postMessage({ t: 'rpc', req });
    },
    onRpcResponse(fn) {
      rpcResponseListeners.add(fn);
      return () => {
        rpcResponseListeners.delete(fn);
      };
    },
    onEvent(fn) {
      rpcEventListeners.add(fn);
      return () => {
        rpcEventListeners.delete(fn);
      };
    },
    onDisconnect(fn) {
      disconnectListeners.add(fn);
      return () => {
        disconnectListeners.delete(fn);
      };
    },
  };

  // Requests of the app's windows: the main process vouches that they are
  // its windows' (the client is the desktop app's); none came over a
  // network.
  const answer = (req: Request) =>
    hub ? hub.fetch(req, { desktop: true }) : Promise.resolve(Response.json({ error: 'starting' }, { status: 503 }));
  parent.on('message', (e) => {
    const m = e.data;
    if (!isToHub(m)) return;
    const port = e.ports[0];
    switch (m.t) {
      case 'start': {
        if (hub || starting || stop.signal.aborted) return;
        starting = true;
        const launch = async () => {
          let running: Promise<void> | undefined;
          try {
            const composed = await o.start(m.start, desktopControl);
            // Start shutdown handling immediately, but leave the bridge
            // closed until the initial plugin generation is settled.
            running = composed.run(stop.signal);
            await Promise.all([
              running,
              composed.hub.ready.then(async () => {
                if (stop.signal.aborted) return;
                // Rust can restore an existing channel as soon as the
                // ready call reaches it, before its reply arrives here.
                hub = composed.hub;
                await network?.ready();
                if (stop.signal.aborted) return;
                parent.postMessage({ t: 'ready' });
              }),
            ]);
            o.exit(0);
          } catch (error) {
            stop.abort();
            if (!hub) parent.postMessage({ t: 'failed', message: (error as Error).message });
            else o.logger('hub: ' + String(error));
            await running?.catch(() => {});
            o.exit(1);
          }
        };
        void launch();
        return;
      }
      case 'request':
        if (port) void serveHublinkRequest(o.port(port), m.head, answer).catch((err) => o.logger(`request: ${(err as Error).message}`));
        return;
      case 'channel':
        if (port)
          void serveHublinkChannel(
            o.port(port),
            m.head,
            (req, upgrade) => (hub ? hub.fetch(req, { desktop: true, upgrade }) : answer(req)),
            {
              maxMessage: o.maxMessage,
            },
          ).catch((err) => o.logger(`channel: ${(err as Error).message}`));
        return;
      case 'rpc_res':
        for (const fn of [...rpcResponseListeners]) fn(m.res);
        return;
      case 'rpc_event':
        for (const fn of [...rpcEventListeners]) fn(m.event);
        return;
      case 'stop':
        notifyDisconnect();
        if (!hub && !starting) return o.exit(0);
        stop.abort();
        return;
    }
  });
}
