import type { NativeLink } from '../../native/index';
import type { Lane, Transport } from './transport';

// A consumer of raw L0 (such as a transport test) starts receiving only
// after attaching a lane handler. Native sessions take exclusive ownership
// in Rust and have no frame callbacks in the JS event loop.
export function nativeTransport(
  nativeLink: NativeLink,
  kind: 'ssh' | 'wss' | 'socket',
  maxMessage: number,
  tooLarge: () => Error = () => new Error('message too large'),
): Transport & { nativeLink: NativeLink } {
  const closeListeners = new Set<(reason: string) => void>();
  let closed: string | undefined;
  let receive: ((bytes: Uint8Array) => void) | undefined;
  let drain: (() => void) | undefined;
  let reading = false;
  const ended = (reason: string) => {
    if (closed !== undefined) return;
    closed = reason;
    for (const listener of closeListeners) listener(reason);
    closeListeners.clear();
  };
  void nativeLink.waitClosed().then(ended, () => ended('closed'));
  async function read() {
    if (reading) return;
    reading = true;
    try {
      while (closed === undefined) {
        const event = await nativeLink.recv();
        if (!event) return;
        if (event.drain) drain?.();
        else if (event.data) receive?.(event.data);
      }
    } catch {
      nativeLink.close('transport_failed');
    }
  }
  const lane: Lane = {
    send(msg) {
      if (msg.byteLength > maxMessage) throw tooLarge();
      return nativeLink.send(msg);
    },
    onMessage(handler) {
      receive = handler;
      void read();
    },
    onDrain(handler) {
      drain = handler;
      void read();
    },
  };
  return {
    kind,
    nativeLink,
    maxMessage,
    lanes: { control: lane, events: lane, bulk: lane },
    close(reason = 'closed') {
      nativeLink.close(reason);
      ended(reason);
    },
    onClose(fn) {
      if (closed !== undefined) fn(closed);
      else closeListeners.add(fn);
    },
  };
}
