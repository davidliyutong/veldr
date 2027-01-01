// One control socket per Rust transport. Each request gets a separate duplex
// byte stream. The session key is scoped to this child process.
import { PackageWorkers } from '#machine/package-action.ts';
import type { Socket } from 'node:net';
import type { MuxStream, StreamMux } from '#shared/proto/mux.ts';

export class MachineSession implements StreamMux {
  readonly programs = new PackageWorkers();
  readonly kind: StreamMux['kind'];
  readonly #control: Socket;
  readonly #streams = new Set<MuxStream>();
  readonly #queued: MuxStream[] = [];
  readonly #opening = new Map<number, PromiseWithResolvers<MuxStream>>();
  #accept?: PromiseWithResolvers<MuxStream>;
  #next = 0;
  #closed = false;

  constructor(control: Socket, kind: StreamMux['kind']) {
    this.kind = kind;
    this.#control = control;
    control.once('end', () => this.close());
    control.once('close', () => this.close());
    control.resume();
  }

  get closed() {
    return this.#closed;
  }

  onClose(fn: () => void) {
    if (this.closed) fn();
    else this.#control.once('close', fn);
  }

  attach(stream: MuxStream, request?: number) {
    if (this.closed) return void stream.destroy();
    stream.on('error', () => {});
    this.#streams.add(stream);
    stream.once('close', () => this.#streams.delete(stream));
    if (request !== undefined) {
      const waiter = this.#opening.get(request);
      this.#opening.delete(request);
      if (waiter) waiter.resolve(stream);
      else stream.destroy();
    } else if (this.#accept) {
      this.#accept.resolve(stream);
      this.#accept = undefined;
    } else this.#queued.push(stream);
  }

  async accept() {
    if (this.closed) throw Error('machine session closed');
    const next = this.#queued.shift();
    if (next) return next;
    this.#accept = Promise.withResolvers<MuxStream>();
    return this.#accept.promise;
  }

  async open() {
    if (this.closed || this.#opening.size >= 512) throw Error('machine session unavailable');
    const request = ++this.#next;
    const waiter = Promise.withResolvers<MuxStream>();
    this.#opening.set(request, waiter);
    this.#control.write(request + '\n');
    return waiter.promise;
  }

  close() {
    if (this.closed) return;
    this.#closed = true;
    this.#control.destroy();
    const error = Error('machine session closed');
    const accept = this.#accept;
    this.#accept = undefined;
    accept?.reject(error);
    const opening = [...this.#opening.values()];
    this.#opening.clear();
    for (const waiter of opening) waiter.reject(error);
    this.#queued.length = 0;
    const streams = [...this.#streams];
    this.#streams.clear();
    for (const stream of streams) stream.destroy();
  }
}
