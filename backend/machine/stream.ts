// A stream of the agent's session as the machine side reads it: the yamux
// stream, and a Reader of what follows the header (reader.release() hands
// the rest on to a pipe).
import type { Reader } from '#shared/lib/streamio.ts';
import type { MuxStream } from '#shared/proto/mux.ts';

export interface Conn {
  readonly stream: MuxStream;
  readonly reader: Reader;
}
