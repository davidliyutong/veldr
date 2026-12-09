// Peeks the first control-lane message on a local client.sock Transport so
// direct local callers can send JSON socket-owner commands while Noise IK
// handshakes replay the peeked frame untouched.
import { isSinglePipe, type Lane, type Transport } from '#shared/proto/hublink/transport.ts';

export const SOCKET_PEEK_TIMEOUT_MS = 5_000;

/** Peeks the very first control-lane message on a Transport (with timeout)
 * and returns both the message and a wrapped Transport that replays it if the
 * caller hands the connection to Noise IK instead of socket-owner. */
export function peekFirstMessage(
  transport: Transport,
  timeoutMs: number,
): Promise<{ readonly message: Uint8Array; replay(): Transport } | null> {
  return new Promise((resolve) => {
    let settled = false;
    const overflow: Uint8Array[] = [];
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      transport.close('peek timeout');
      resolve(null);
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();

    const finish = (msg: Uint8Array | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!msg) {
        resolve(null);
        return;
      }
      resolve({
        message: msg,
        replay(): Transport {
          const single = isSinglePipe(transport);
          const wrapLane = (base: Lane): Lane => ({
            send: (m) => base.send(m),
            onDrain: (fn) => base.onDrain(fn),
            onMessage(fn) {
              base.onMessage(fn);
              fn(msg);
              while (overflow.length > 0) fn(overflow.shift()!);
            },
          });
          const control = wrapLane(transport.lanes.control);
          return {
            kind: transport.kind,
            maxMessage: transport.maxMessage,
            lanes: single
              ? { control, events: control, bulk: control }
              : { control, events: transport.lanes.events, bulk: transport.lanes.bulk },
            close: (reason) => transport.close(reason),
            onClose: (fn) => transport.onClose(fn),
          };
        },
      });
    };

    transport.onClose(() => finish(null));
    transport.lanes.control.onMessage((msg) => {
      if (!settled) finish(msg);
      else overflow.push(msg);
    });
  });
}

export function isJsonObjectMessage(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 2 || bytes.byteLength > 16 * 1024) return false;
  // Fast check: trim leading ASCII whitespace and look for '{'
  let i = 0;
  while (i < bytes.byteLength && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) i++;
  if (i >= bytes.byteLength || bytes[i] !== 0x7b) return false;
  try {
    const parsed = JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}
