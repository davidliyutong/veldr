import { MessageChannelMain, utilityProcess, type UtilityProcess, type WebContents } from 'electron';
import { join } from 'node:path';
import { HOST_ENDPOINTS } from '@workspace/desktop-contract';
import { localExtensionIds } from '../plugins';

const channel = HOST_ENDPOINTS['extensions.port'].channel;

/** Main vouches for the requesting workbench and hands off both ends.
 * No arguments, return values or selections are routed through Main. */
export class LocalExtensions {
  #process?: UtilityProcess;
  readonly #opening = new Map<string, AbortController>();
  readonly #links = new Map<
    string,
    { id: string; digest?: string; contents: WebContents; ticket: string; drop: (notify: boolean) => void }
  >();

  processes(contents: WebContents) {
    const pid = this.#process?.pid;
    return pid ? [...this.#links.values()].filter((link) => link.contents === contents).map(({ id, digest }) => ({ id, digest, pid })) : [];
  }

  #launch() {
    const child = utilityProcess.fork(join(__dirname, 'extension-host.cjs'), [], { serviceName: 'Extension Host' });
    let waiting = false;
    const heartbeat = setInterval(() => {
      if (this.#process !== child) return;
      if (waiting) return void child.kill();
      waiting = true;
      child.postMessage('ping');
    }, 10000);
    heartbeat.unref();
    child.on('message', (message: unknown) => {
      if (this.#process !== child || typeof message !== 'string') return;
      if (message === 'pong') {
        waiting = false;
        return;
      }
      for (const connection of this.#links.values()) if (connection.ticket === message) connection.drop(true);
    });
    child.once('exit', () => {
      clearInterval(heartbeat);
      if (this.#process !== child) return;
      this.#process = undefined;
      for (const connection of this.#links.values()) connection.drop(true);
    });
    return child;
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
    const { port1, port2 } = new MessageChannelMain();
    try {
      const child = (this.#process ??= this.#launch());
      const leave = () => drop(false);
      const drop = (notify: boolean) => {
        if (this.#links.get(key)?.drop !== drop) return;
        this.#links.delete(key);
        contents.removeListener('destroyed', leave);
        contents.removeListener('render-process-gone', leave);
        contents.removeListener('did-navigate', leave);
        if (this.#process === child) {
          if (this.#links.size) child.postMessage({ close: ticket });
          else {
            this.#process = undefined;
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
    this.#process?.kill();
    this.#process = undefined;
  }
}
