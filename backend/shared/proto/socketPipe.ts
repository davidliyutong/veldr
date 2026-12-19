import type { Socket } from 'node:net';
import type { Readable, Writable } from 'node:stream';
import { DuplexEndTracker } from './hublink/duplex.ts';
import { defaultConfig } from './yamux.ts';

/** Reader.release may have split the read side from the underlying mux
 * stream. A finished read side can close while writes are still in flight. */
export function pipeSocket(socket: Socket, readable: Readable, writable: Writable, onData?: () => void): Promise<void> {
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const ends = new DuplexEndTracker((outcome) => {
      clearTimeout(timer);
      if (onData) {
        socket.off('data', onData);
        readable.off('data', onData);
      }
      if (outcome.kind === 'cancelled') {
        socket.unpipe(writable);
        readable.unpipe(socket);
        socket.destroy();
        readable.destroy();
        writable.destroy();
      }
      resolve();
    });
    const abort = () => ends.cancel({ cancelStream: false });
    const bound = () => {
      timer ??= setTimeout(abort, defaultConfig.streamCloseTimeoutMs);
    };
    // pipe forwards EOF. Count each direction only when all buffered writes
    // have drained, including the final response after a request FIN.
    if (socket.readableEnded || readable.readableEnded) bound();
    socket.once('end', bound);
    readable.once('end', bound);
    writable.once('finish', () => ends.endLocal());
    socket.once('finish', () => ends.endRemote());
    for (const s of new Set([socket, readable, writable])) {
      s.on('error', abort);
      s.once('close', () => {
        if (('readableEnded' in s && !s.readableEnded) || ('writableFinished' in s && !s.writableFinished)) abort();
      });
    }
    if (socket.destroyed || readable.destroyed || writable.destroyed) return abort();
    if (onData) {
      socket.on('data', onData);
      readable.on('data', onData);
    }
    socket.pipe(writable);
    readable.pipe(socket);
  });
}
