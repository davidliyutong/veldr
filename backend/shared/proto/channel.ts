// A channel is a WebSocket as the hub sees it, whichever host carries it:
// a WebSocket of Bun.serve on the command line, a MessagePort in the
// desktop app. Messages are text or binary, in order; the host frames
// them.

export type Message = string | Uint8Array;

export interface Channel {
  send(data: Message): void;
  /** Bytes given to send that the host has not passed on yet: a client
   * that does not read lets it grow. */
  readonly buffered: number;
  /** Ends the channel; the handlers' close follows. */
  close(code?: number, reason?: string): void;
}

/** What a channel's owner does with what arrives. */
export interface ChannelHandlers {
  message(data: Message): void;
  /** The channel ended, by either side. */
  close?(code: number, reason: string): void;
  /** What was buffered has gone out (backpressure eased). */
  drain?(): void;
}

/** Adopts a channel once it is open: the handlers of its messages. */
export type ChannelOpen = (ch: Channel) => ChannelHandlers;
