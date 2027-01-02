import { inheritLink } from '#shared/proto/hublink/streamport.ts';
import type { Channel, ChannelHandlers, ChannelOpen } from '../channel.ts';
import { CloseCode } from '../channel.ts';
import type { AgentStream } from '../machines/transport/session.ts';
import type { Machines } from '../machines/manager.ts';
import type { Machine } from '../machines/machine.ts';
import type { Activation } from './activation.ts';

export type Lifetime = Pick<Activation, 'active' | 'run' | 'signal'>;

// Response bodies and upgrades outlive their handler. Each continuation
// must re-enter both owners, even when the machine ID has since been reused.
export function withMachine<T>(owner: Activation, machines: Machines, machine: Machine, serve: (scope: Lifetime) => Promise<T>) {
  return machines.write(machine, async (retired) => {
    const signal = AbortSignal.any([owner.signal, retired]);
    return serve({
      signal,
      get active() {
        return owner.active && !retired.aborted && machines.get(machine.id) === machine;
      },
      run: (task) => owner.run(() => machines.write(machine, async () => task(signal))),
    });
  });
}

/** A host may adopt an upgrade long after it returned its HTTP response. */
export function ownedChannel(owner: Lifetime, open: ChannelOpen, report: (error: unknown) => void): ChannelOpen {
  return (ch) => {
    if (!owner.active) {
      ch.close(CloseCode.GoingAway);
      return { message() {} };
    }
    const closed = Promise.withResolvers<void>();
    const abort = () => ch.close(CloseCode.GoingAway);
    const signal = owner.signal;
    signal.addEventListener('abort', abort, { once: true });
    void owner.run(() => closed.promise).catch(report);
    let handlers: ChannelHandlers;
    try {
      const channel: Channel = {
        get buffered() {
          return ch.buffered;
        },
        send(data) {
          if (owner.active) ch.send(data);
        },
        close: (code, reason) => ch.close(code, reason),
      };
      inheritLink(ch, channel);
      handlers = open(channel);
    } catch (error) {
      signal.removeEventListener('abort', abort);
      closed.resolve();
      ch.close(CloseCode.Internal);
      throw error;
    }
    let ended = false;
    return {
      message(data) {
        if (owner.active && !ended) void owner.run(() => handlers.message(data)).catch(report);
      },
      drain() {
        if (owner.active && !ended) void owner.run(() => handlers.drain?.()).catch(report);
      },
      close(code, reason) {
        if (ended) return;
        ended = true;
        signal.removeEventListener('abort', abort);
        try {
          closed.resolve(Promise.resolve(handlers.close?.(code, reason)));
        } catch (error) {
          closed.reject(error);
        }
      },
    };
  };
}

/** Cancellation initiates the close. Only the transport confirms it. */
export function ownStream(owner: Lifetime, conn: AgentStream) {
  const { stream } = conn;
  // The normal FIN waits for the peer's half-close. On withdrawal
  // there is no consumer left, so reset both directions instead.
  const abort = () => {
    stream.on('error', () => {});
    stream.destroy();
  };
  if (!owner.active) {
    conn.reader.release();
    abort();
    throw Error('plugin_unavailable');
  }
  if (stream.closed) return;
  void owner.run(
    (signal) =>
      new Promise<void>((resolve) => {
        signal.addEventListener('abort', abort, { once: true });
        stream.once('close', () => {
          signal.removeEventListener('abort', abort);
          resolve();
        });
      }),
  );
}
