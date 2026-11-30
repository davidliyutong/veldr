// L0 stdio transport: connects the desktop main process and the built-in Hub
// child process over stdin/stdout without TCP.
import { byteStreamTransport } from './framing';
import type { Transport } from './transport';

export interface StdioTransportOptions {
  /** Maximum transport message size in bytes (at least 65536). */
  maxMessage?: number;
  /** Whether close() ends the writable stream. Default: false. */
  endWritableOnClose?: boolean;
  /** Optional cleanup hook invoked when the transport closes. */
  onDestroy?: (reason: string) => void;
}

/** Creates an L0 single-pipe stdio Transport over a readable/writable pair. */
export function stdioTransport(
  readable: NodeJS.ReadableStream,
  writable: NodeJS.WritableStream,
  opts: StdioTransportOptions = {},
): Transport {
  return byteStreamTransport(readable, writable, {
    kind: 'stdio',
    maxMessage: opts.maxMessage,
    endWritableOnClose: opts.endWritableOnClose ?? false,
    onDestroy: opts.onDestroy,
  });
}
