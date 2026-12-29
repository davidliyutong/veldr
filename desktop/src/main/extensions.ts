import * as electron from 'electron';
import type { MessagePortMain, WebContents } from 'electron';
import { join } from 'node:path';
import { HOST_ENDPOINTS } from '@workspace/desktop-contract';
import { localExtensionIds } from '../plugins';

const channel = HOST_ENDPOINTS['extensions.port'].channel;
export const KEEP_ALIVE_INTERVAL_MS = 10_000;
export const KEEP_ALIVE_MISSES = 2;

export interface ExtensionProcessLike {
  readonly pid?: number;
  postMessage(message: unknown, transfer?: MessagePortMain[]): void;
  kill(): boolean;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  once(event: 'exit', listener: () => void): unknown;
}

export interface LocalExtensionsOptions {
  readonly fork?: () => ExtensionProcessLike;
  readonly createChannel?: () => { readonly port1: MessagePortMain; readonly port2: MessagePortMain };
  readonly heartbeatIntervalMs?: number;
  readonly keepAliveMisses?: number;
}

interface ExtensionHostRuntime {
  readonly child: ExtensionProcessLike;
  heartbeat?: ReturnType<typeof setInterval>;
  waiting: boolean;
  misses: number;
}

/** Main vouches for the requesting workbench and hands off both ends.
 * No arguments, return values or selections are routed through Main. */
export class LocalExtensions {
  #host?: ExtensionHostRuntime;
  #paused = false;
  readonly #fork: () => ExtensionProcessLike;
  readonly #createChannel: () => { readonly port1: MessagePortMain; readonly port2: MessagePortMain };
  readonly #heartbeatIntervalMs: number;
  readonly #keepAliveMisses: number;
  readonly #opening = new Map<string, AbortController>();
  readonly #links = new Map<
    string,
    { id: string; digest?: string; contents: WebContents; ticket: string; drop: (notify: boolean) => void }
  >();

  constructor(opts: LocalExtensionsOptions = {}) {
    this.#fork =
      opts.fork ?? (() => electron.utilityProcess.fork(join(__dirname, 'extension-host.cjs'), [], { serviceName: 'Extension Host' }));
    this.#createChannel = opts.createChannel ?? (() => new electron.MessageChannelMain());
    this.#heartbeatIntervalMs = opts.heartbeatIntervalMs ?? KEEP_ALIVE_INTERVAL_MS;
    this.#keepAliveMisses = Math.max(1, opts.keepAliveMisses ?? KEEP_ALIVE_MISSES);
  }

  processes(contents: WebContents) {
    const pid = this.#host?.child.pid;
    return pid ? [...this.#links.values()].filter((link) => link.contents === contents).map(({ id, digest }) => ({ id, digest, pid })) : [];
  }

  #startHeartbeat(host: ExtensionHostRuntime) {
    if (this.#host !== host || this.#paused || host.heartbeat) return;
    const heartbeat = setInterval(() => {
      if (this.#host !== host || host.heartbeat !== heartbeat || this.#paused) return;
      if (host.waiting) {
        host.misses += 1;
        if (host.misses >= this.#keepAliveMisses) {
          this.#stopHeartbeat(host);
          host.child.kill();
          return;
        }
      }
      host.waiting = true;
      host.child.postMessage('ping');
    }, this.#heartbeatIntervalMs);
    heartbeat.unref?.();
    host.heartbeat = heartbeat;
  }

  #stopHeartbeat(host: ExtensionHostRuntime | undefined) {
    if (!host) return;
    if (host.heartbeat) {
      clearInterval(host.heartbeat);
      host.heartbeat = undefined;
    }
    host.waiting = false;
    host.misses = 0;
  }

  /** Pauses keep-alive probing while the OS is suspended so wake-up timer
   * catch-up cannot falsely kill the Extension Host utility process. */
  pauseHeartbeat() {
    this.#paused = true;
    this.#stopHeartbeat(this.#host);
  }

  /** Resumes keep-alive probing with a clean miss counter after OS wake. */
  resumeHeartbeat() {
    this.#paused = false;
    if (!this.#host) return;
    this.#host.waiting = false;
    this.#host.misses = 0;
    this.#startHeartbeat(this.#host);
  }

  #launch(): ExtensionHostRuntime {
    const child = this.#fork();
    const host: ExtensionHostRuntime = { child, waiting: false, misses: 0 };
    this.#host = host;
    this.#startHeartbeat(host);
    child.on('message', (message: unknown) => {
      if (this.#host !== host || typeof message !== 'string') return;
      if (message === 'pong') {
        host.waiting = false;
        host.misses = 0;
        return;
      }
      for (const connection of this.#links.values()) if (connection.ticket === message) connection.drop(true);
    });
    child.once('exit', () => {
      this.#stopHeartbeat(host);
      if (this.#host !== host) return;
      this.#host = undefined;
      for (const connection of this.#links.values()) connection.drop(true);
    });
    return host;
  }

  async connect(contents: WebContents, id: string, ticket: string, load?: (signal: AbortSignal) => Promise<Uint8Array>, digest?: string) {
    const frame = contents.mainFrame;
    if (!load && !localExtensionIds.includes(id)) return frame.postMessage(channel, ticket);
    const key = contents.id + '/' + id;
    this.#opening.get(key)?.abort();
    let code: Uint8Array | undefined;
    if (load) {
      const pending = new AbortController();
      this.#opening.set(key, pending);
      try {
        code = await load(AbortSignal.any([pending.signal, AbortSignal.timeout(8000)]));
      } catch {
        // Answer the original document below, unless it navigated away.
      } finally {
        if (this.#opening.get(key) === pending) this.#opening.delete(key);
      }
      if (contents.isDestroyed() || frame.isDestroyed() || contents.mainFrame !== frame) return;
      if (pending.signal.aborted || !code?.length) return frame.postMessage(channel, ticket);
    }
    this.#links.get(key)?.drop(true);
    const { port1, port2 } = this.#createChannel();
    try {
      const host = this.#host ?? this.#launch();
      const { child } = host;
      const leave = () => drop(false);
      const drop = (notify: boolean) => {
        if (this.#links.get(key)?.drop !== drop) return;
        this.#links.delete(key);
        contents.removeListener('destroyed', leave);
        contents.removeListener('render-process-gone', leave);
        contents.removeListener('did-navigate', leave);
        if (this.#host === host) {
          if (this.#links.size) child.postMessage({ close: ticket });
          else {
            this.#stopHeartbeat(host);
            this.#host = undefined;
            child.kill();
          }
        }
        if (notify && !contents.isDestroyed() && !frame.isDestroyed()) frame.postMessage(channel, ticket);
      };
      this.#links.set(key, { id, digest, contents, ticket, drop });
      contents.once('destroyed', leave);
      contents.once('render-process-gone', leave);
      contents.once('did-navigate', leave);
      child.postMessage({ id, ticket, code, base: contents.session.storagePath }, [port1]);
      frame.postMessage(channel, ticket, [port2]);
    } catch {
      this.#links.get(key)?.drop(false);
      port1.close();
      port2.close();
      if (!contents.isDestroyed() && !frame.isDestroyed()) frame.postMessage(channel, ticket);
    }
  }

  dispose() {
    for (const controller of this.#opening.values()) controller.abort();
    this.#opening.clear();
    for (const connection of this.#links.values()) connection.drop(false);
    const host = this.#host;
    this.#host = undefined;
    this.#stopHeartbeat(host);
    host?.child.kill();
  }
}
