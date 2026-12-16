// Peeks the first control-lane message on a local client.sock Transport so
// direct local callers can send JSON socket-owner commands while Noise IK
// handshakes replay the peeked frame untouched.
import { firstControl, type Transport } from '#shared/proto/hublink/transport.ts';

export const SOCKET_PEEK_TIMEOUT_MS = 5_000;

/** Peeks the very first control-lane message on a Transport (with timeout)
 * and returns both the message and a wrapped Transport that replays it if the
 * caller hands the connection to Noise IK instead of socket-owner. */
export async function peekFirstMessage(transport: Transport, timeoutMs: number) {
  try {
    const first = await firstControl(transport, {
      timeoutMs,
      timeoutReason: 'peek timeout',
      error: (reason) => new Error(reason ?? 'peek timeout'),
      peek: true,
    });
    first.resume();
    return first;
  } catch {
    return null;
  }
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
