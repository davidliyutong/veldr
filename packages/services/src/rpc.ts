/** Duplex RPC shared by the workbench's MessagePort and the hub's private
 * pipes. A frame has two big-endian lengths, a JSON envelope and an optional
 * binary body. A zero-length frame returns byte credit, even on a busy link. */
export interface BinaryPort {
  listen(receive: (chunk: Uint8Array) => void, closed: () => void): void;
  send(chunk: Uint8Array): void;
  close(): void;
}

export type Method<Input, Output = void> = { input: Input; output: Output };
export type Methods = Record<string, Method<unknown, unknown>>;
export interface Reply<T> {
  value: T;
  bytes?: Uint8Array;
}
interface Incoming {
  signal: AbortSignal;
  bytes: Uint8Array;
}
type Handler<M extends Method<unknown, unknown>> = (
  input: M['input'],
  request: Incoming,
) => Reply<M['output']> | Promise<Reply<M['output']>>;
export type Handlers<T extends Methods> = { [K in keyof T]: Handler<T[K]> };

export class RpcError extends Error {
  readonly detail: unknown;
  constructor(message: string, detail?: unknown) {
    super(message);
    this.detail = detail;
  }
}

const CALL = 1,
  RESULT = 2,
  FAILURE = 3,
  CANCEL = 4,
  EVENT = 5;
const HEADER = 8;
const MAX_CALLS = 256;
const WINDOW = 1 << 20;
const BATCH = 64 << 10;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

interface Waiting {
  resolve(reply: Reply<unknown>): void;
  reject(reason: unknown): void;
}

export class RpcPeer<Remote extends Methods, Local extends Methods, Out = never, In = never> {
  readonly #port: BinaryPort;
  readonly #handlers: Handlers<Local>;
  readonly #event?: (event: In) => void;
  readonly #closed?: (reason: Error) => void;
  readonly #limit: number;
  readonly #reserveFor?: (name: string, input: unknown) => boolean;
  readonly #waiting = new Map<number, Waiting>();
  readonly #running = new Map<number, AbortController>();
  readonly #queue: Uint8Array[] = [];
  #seq = 0;
  #end?: Error;
  #queued = 0;
  #sent = 0;
  #ack = 0;
  #scheduled = false;
  #input = new Uint8Array(HEADER);
  #used = 0;
  #json = 0;

  constructor(
    port: BinaryPort,
    handlers: Handlers<Local>,
    options: {
      event?: (event: In) => void;
      closed?: (reason: Error) => void;
      maxBytes?: number;
      /** Long-lived calls may not consume the last slots and bytes needed
       * to release their own resources. This never reorders the queue. */
      reserveFor?: (name: string, input: unknown) => boolean;
    } = {},
  ) {
    this.#port = port;
    this.#handlers = handlers;
    this.#event = options.event;
    this.#closed = options.closed;
    this.#limit = options.maxBytes ?? 8 << 20;
    this.#reserveFor = options.reserveFor;
    port.listen(
      (chunk) => {
        try {
          this.#read(chunk);
        } catch {
          this.close(new RpcError('invalid_rpc_frame'));
        }
      },
      () => this.close(),
    );
  }

  get closed() {
    return !!this.#end;
  }

  async call<K extends keyof Remote & string>(
    name: K,
    input: Remote[K]['input'],
    options: { signal?: AbortSignal; bytes?: Uint8Array } = {},
  ): Promise<Reply<Remote[K]['output']>> {
    const { signal, bytes } = options;
    signal?.throwIfAborted();
    if (this.#end) throw this.#end;
    const ordinary = this.#reserveFor && !this.#reserveFor(name, input);
    if (this.#waiting.size >= MAX_CALLS - (ordinary ? 32 : 0)) throw new RpcError('rpc_busy');
    const id = ++this.#seq;
    const cancel = () => this.#send([CANCEL, id]);
    try {
      const result = await new Promise<Reply<unknown>>((resolve, reject) => {
        this.#waiting.set(id, { resolve, reject });
        signal?.addEventListener('abort', cancel, { once: true });
        this.#send([CALL, id, name, input], bytes, ordinary ? Math.min(BATCH, this.#limit >>> 2) : 0);
      });
      // Cancellation asks the peer to stop. The caller still owns any
      // resources used by the callee until it answers or the link ends.
      signal?.throwIfAborted();
      return result as Reply<Remote[K]['output']>;
    } finally {
      signal?.removeEventListener('abort', cancel);
      this.#waiting.delete(id);
    }
  }

  notify(message: Out) {
    this.#send([EVENT, 0, message]);
  }

  close(reason: Error = new RpcError('rpc_closed')) {
    if (this.#end) return;
    this.#end = reason;
    this.#queue.length = 0;
    this.#input = new Uint8Array(0);
    for (const { reject } of this.#waiting.values()) reject(reason);
    this.#waiting.clear();
    for (const controller of this.#running.values()) controller.abort(reason);
    this.#running.clear();
    this.#port.close();
    this.#closed?.(reason);
  }

  #send(envelope: unknown[], bytes?: Uint8Array, reserved = 0) {
    if (this.#end) return;
    const json = encoder.encode(JSON.stringify(envelope));
    const length = json.length + (bytes?.length ?? 0);
    if (length > this.#limit || this.#queued + HEADER + length + reserved > 2 * this.#limit) {
      // A rejected call has not crossed the boundary and cannot hold a
      // remote lease. Events must remain lossless for a live mirror.
      if (envelope[0] === CALL || envelope[0] === RESULT) throw new RpcError('rpc_overflow');
      this.close(new RpcError('rpc_overflow'));
      return;
    }
    const data = new Uint8Array(HEADER + length);
    const header = new DataView(data.buffer);
    header.setUint32(0, length);
    header.setUint32(4, json.length);
    data.set(json, HEADER);
    if (bytes) data.set(bytes, HEADER + json.length);
    this.#queue.push(data);
    this.#queued += data.length;
    this.#schedule();
  }

  #schedule() {
    if (this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      try {
        this.#flush();
      } catch {
        this.close(new RpcError('rpc_write_failed'));
      }
    });
  }

  #flush() {
    if (this.#end) return;
    if (this.#ack) {
      const ack = new Uint8Array(HEADER);
      new DataView(ack.buffer).setUint32(4, this.#ack);
      this.#ack = 0;
      this.#port.send(ack);
    }
    // A single large response may consume the window. Do not put a second
    // one into the underlying unbounded MessagePort queue before its ACK.
    let n = 0,
      size = 0;
    while (n < this.#queue.length && this.#sent + size < WINDOW) {
      const frame = this.#queue[n]!;
      if (size && size + frame.length > BATCH) break;
      size += frame.length;
      n++;
    }
    if (!n) return;
    const frames = this.#queue.splice(0, n);
    const chunk = n === 1 ? frames[0]! : new Uint8Array(size);
    if (n > 1) {
      let offset = 0;
      for (const frame of frames) {
        chunk.set(frame, offset);
        offset += frame.length;
      }
    }
    this.#queued -= size;
    this.#sent += size;
    this.#port.send(chunk);
    if (this.#queued && this.#sent < WINDOW) this.#schedule();
  }

  #read(chunk: Uint8Array) {
    let offset = 0;
    while (offset < chunk.length && !this.#end) {
      const count = Math.min(chunk.length - offset, this.#input.length - this.#used);
      this.#input.set(chunk.subarray(offset, offset + count), this.#used);
      this.#used += count;
      offset += count;
      if (this.#used !== this.#input.length) return;
      this.#used = 0;
      if (!this.#json) {
        const header = new DataView(this.#input.buffer);
        const length = header.getUint32(0),
          size = header.getUint32(4);
        if (length === 0) {
          if (!size || size > this.#sent) throw Error();
          this.#sent -= size;
          this.#schedule();
          continue;
        }
        if (!size || length > this.#limit || size > length) throw Error();
        this.#input = new Uint8Array(length);
        this.#json = size;
      } else {
        const frame = this.#input;
        const envelope: unknown = JSON.parse(decoder.decode(frame.subarray(0, this.#json)));
        const bytes = frame.subarray(this.#json);
        this.#input = new Uint8Array(HEADER);
        this.#json = 0;
        this.#ack += frame.length + HEADER;
        this.#schedule();
        if (!Array.isArray(envelope)) throw Error();
        this.#receive(envelope, bytes);
      }
    }
  }

  #receive([kind, id, value, input]: unknown[], bytes: Uint8Array) {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) throw Error();
    switch (kind) {
      case EVENT:
        this.#event?.(value as In);
        return;
      case CANCEL:
        this.#running.get(id)?.abort();
        return;
      case FAILURE:
      case RESULT: {
        const task = this.#waiting.get(id);
        if (!task) throw Error();
        this.#waiting.delete(id);
        if (kind === FAILURE) task.reject(new RpcError(String(value), input));
        else task.resolve({ value, ...(bytes.length && { bytes }) });
        return;
      }
      case CALL: {
        if (typeof value !== 'string' || this.#running.has(id)) throw Error();
        if (!Object.hasOwn(this.#handlers, value)) return this.#send([FAILURE, id, 'method_not_found']);
        if (this.#running.size >= MAX_CALLS) return this.#send([FAILURE, id, 'rpc_busy']);
        const controller = new AbortController();
        this.#running.set(id, controller);
        void this.#answer(id, this.#handlers[value]!, input, { signal: controller.signal, bytes });
        return;
      }
      default:
        throw Error();
    }
  }

  async #answer(id: number, fn: Handler<Local[string]>, input: unknown, request: Incoming) {
    try {
      const reply = await fn(input, request);
      this.#send([RESULT, id, reply.value], reply.bytes);
    } catch (error) {
      if (error instanceof RpcError) this.#send([FAILURE, id, error.message, error.detail]);
      else this.#send([FAILURE, id, 'rpc_failed']);
    } finally {
      this.#running.delete(id);
    }
  }
}
