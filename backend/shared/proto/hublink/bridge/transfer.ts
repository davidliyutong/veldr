// A grant is scoped to this exact Request or response stream. In particular
// a redirect, a replacement body or a retried request cannot use it again.
export interface BodyTransfer {
  workspace(discard?: boolean): void;
  upload(channel: number, limit: number, declared: number | undefined, leased: boolean, signal: AbortSignal): Promise<Uint8Array>;
  download(channel: number, length: number | undefined, signal: AbortSignal, progress: (sent: number) => void): Promise<void>;
}

type Download = (transfer: BodyTransfer) => Promise<void>;
// Use object identity, never a header the peer can supply. The bridge
// associates both ordinary requests and channel upgrades with the exact stream.
export const requestStreams = new WeakMap<Request, import('../mux').MuxStream>();
export const requestTransfer = new WeakMap<Request, BodyTransfer>();
export const downloads = new WeakMap<ReadableStream<Uint8Array>, Download>();

/** Waiting for admission does not consume the request's first chunk. A
 * handler which actually reads a request selects the workspace reader. */
export function deferredBody(input: ReadableStream<Uint8Array>, transfer: BodyTransfer) {
  const reader = input.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        transfer.workspace();
        const part = await reader.read();
        if (part.done) controller.close();
        else controller.enqueue(part.value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}
