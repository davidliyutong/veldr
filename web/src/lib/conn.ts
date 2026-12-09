// The hub's event channel (/ws): machines, program windows, agent states,
// downloads, the VS Code bridge, settings and keybindings. Terminals use
// their own protocol (term/connection.ts).

import type { AgentStatusEvent, MachineState } from './machine';
import type { GuiState } from '../gui/state';
import type { DownloadEvent } from '../download';
import { RETRY_RESET_MS, retryDelay } from './retry';
import { emitReconnect, onReconnect } from './reconnect';
import { openChannel } from './transport';

export { emitReconnect, onReconnect };

type Listener = {
  onMachines(list: MachineState[]): void;
  onMachine(st: MachineState): void;
  /** sound: this page plays notification sounds (it was used most recently). */
  onAgent(machine: string, data: AgentStatusEvent, sound: boolean): void;
  onConnection(connected: boolean): void;
  /** window and folders: the id and folders of the VS Code window that sent it. */
  onBridgeSend(machine: string, text: string, window?: string, folders?: string[]): void;
  /** Files chosen in VS Code's explorer to download. */
  onBridgeDownload(machine: string, paths: string[], window?: string): void;
  /** A VS Code window got the keyboard. */
  onBridgeFocus(machine: string, window: string, folders?: string[]): void;
  /** VS Code's key for closing was pressed in a window without editors. */
  onBridgeClose?(machine: string, window: string, folders?: string[]): void;
  /** The extension's key for giving the keyboard back to the page. */
  onBridgeLeave?(machine: string, window: string, folders?: string[]): void;
  /** Progress or end of a download a page started (download.ts). */
  onDownload(ev: DownloadEvent): void;
  onGui(st: GuiState): void;
  /** The settings or keybindings changed: their new state. */
  onSettings?(m: Record<string, unknown>): void;
  onKeybindings?(m: Record<string, unknown>): void;
  /** Authorization grants, users or tags changed live on the hub. */
  onAccess?(m: { rev?: number; kind?: string; level?: string | null }): void;
  /** Desktop Web Apps & profile definitions changed on the UI side. */
  onWebApps?(rev: number): void;
  /** A message of a plugin's hub side, for machine m ("" for the hub's). */
  onPlugin?(plugin: string, m: string, data: unknown): void;
  /** Any top-level /ws message type not handled by core cases (routed to pluginHubEvent). */
  onUnhandledEvent?(type: string, msg: Record<string, unknown>): void;
};

const text = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((f): f is string => typeof f === 'string') : undefined);
const BACKOFF_MIN_MS = 300;
const MAX_OFFLINE_MESSAGES = 256;
const MAX_OFFLINE_LENGTH = 256 << 10;

class Conn {
  private ws?: WebSocket;
  private listener?: Listener;
  private eventListeners = new Map<string, Set<(msg: Record<string, unknown>) => void>>();
  private backoff = BACKOFF_MIN_MS;
  private retryTimer?: ReturnType<typeof setTimeout>;
  // Messages sent while disconnected, sent once connected.
  private queue: string[] = [];
  private queuedLength = 0;
  // Incoming messages queued and dispatched once per animation frame so bursts
  // coalesce into a single React commit.
  private incoming: Record<string, unknown>[] = [];
  private flushRaf?: number;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private theme?: string;
  // When the user last used the page (opening it counts) and when the hub
  // was last told; the hub lets the most recently used page play sounds.
  private lastInput = Date.now();
  private lastActiveSent = 0;
  private connectedOnce = false;
  connected = false;

  start(listener: Listener) {
    this.listener = listener;
    if (!this.ws && this.retryTimer === undefined) this.connect();
  }

  /** Subscribes directly to incoming /ws messages whose `t` field equals `type`;
   * returns an unsubscribe function. */
  onEvent(type: string, fn: (msg: Record<string, unknown>) => void): () => void {
    let set = this.eventListeners.get(type);
    if (!set) {
      set = new Set();
      this.eventListeners.set(type, set);
    }
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.eventListeners.delete(type);
    };
  }

  private connect() {
    // The event channel; the page's terminals have their own (term/connection.ts).
    const ws = openChannel('/ws');
    this.ws = ws;
    let openedAt: number | undefined;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      const isReconnect = this.connectedOnce;
      this.connectedOnce = true;
      this.connected = true;
      openedAt = performance.now();
      this.listener?.onConnection(true);
      if (isReconnect) emitReconnect();
      this.rawSend({ t: 'active', idle: Date.now() - this.lastInput });
      if (this.theme) this.rawSend({ t: 'theme', kind: this.theme });
      this.queuedLength = 0;
      for (const q of this.queue.splice(0)) ws.send(q);
    };
    ws.onmessage = (e) => {
      if (this.ws === ws) this.onMessage(e);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.flushIncoming();
      if (openedAt !== undefined && performance.now() - openedAt >= RETRY_RESET_MS) this.backoff = BACKOFF_MIN_MS;
      const was = this.connected;
      this.connected = false;
      this.ws = undefined;
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        this.connect();
      }, retryDelay(this.backoff));
      this.backoff = Math.min(this.backoff * 2, 5000);
      if (was) this.listener?.onConnection(false);
    };
  }

  private onMessage(e: MessageEvent) {
    if (typeof e.data !== 'string') return;
    const m = JSON.parse(e.data) as Record<string, unknown>;
    this.incoming.push(m);
    this.scheduleFlush();
  }

  private scheduleFlush() {
    if (this.flushRaf !== undefined || this.flushTimer !== undefined) return;
    const hidden = typeof document !== 'undefined' && document.hidden;
    if (!hidden && typeof requestAnimationFrame === 'function') {
      this.flushRaf = requestAnimationFrame(() => this.flushIncoming());
      // Fallback if the page hides before the next animation frame fires.
      this.flushTimer = setTimeout(() => this.flushIncoming(), 100);
    } else {
      this.flushTimer = setTimeout(() => this.flushIncoming(), 16);
    }
  }

  /** Flushes any queued incoming /ws messages synchronously. */
  flushIncoming() {
    if (this.flushRaf !== undefined) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.flushRaf);
      this.flushRaf = undefined;
    }
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (!this.incoming.length) return;
    const batch = this.incoming.splice(0);
    for (const m of batch) this.dispatch(m);
  }

  private dispatch(m: Record<string, unknown>) {
    switch (m.t) {
      case 'machines':
        this.listener?.onMachines(m.list as MachineState[]);
        break;
      case 'machine':
        this.listener?.onMachine(m.state as MachineState);
        break;
      case 'agent':
        this.listener?.onAgent(m.m as string, m.data as AgentStatusEvent, m.sound === true);
        break;
      case 'bridge.send':
        this.listener?.onBridgeSend(m.m as string, m.text as string, text(m.window), strings(m.folders));
        break;
      case 'bridge.download':
        this.listener?.onBridgeDownload(m.m as string, m.paths as string[], text(m.window));
        break;
      case 'bridge.focus':
        if (text(m.window)) this.listener?.onBridgeFocus(m.m as string, m.window as string, strings(m.folders));
        break;
      case 'bridge.close':
        if (text(m.window)) this.listener?.onBridgeClose?.(m.m as string, m.window as string, strings(m.folders));
        break;
      case 'bridge.leave':
        if (text(m.window)) this.listener?.onBridgeLeave?.(m.m as string, m.window as string, strings(m.folders));
        break;
      case 'download':
        this.listener?.onDownload(m as unknown as DownloadEvent);
        break;
      case 'gui':
        this.listener?.onGui(m.state as GuiState);
        break;
      case 'settings':
        this.listener?.onSettings?.(m);
        break;
      case 'keybindings':
        this.listener?.onKeybindings?.(m);
        break;
      case 'access':
        this.listener?.onAccess?.(m);
        break;
      case 'webApps':
        this.listener?.onWebApps?.(typeof m.rev === 'number' ? m.rev : 0);
        break;
      case 'plugin':
        if (text(m.plugin)) this.listener?.onPlugin?.(m.plugin as string, typeof m.m === 'string' ? m.m : '', m.data);
        break;
      default:
        if (typeof m.t === 'string' && m.t) this.listener?.onUnhandledEvent?.(m.t, m);
        break;
    }
    if (typeof m.t === 'string' && m.t) {
      const subs = this.eventListeners.get(m.t);
      if (subs && subs.size > 0) {
        for (const fn of [...subs]) {
          try {
            fn(m);
          } catch (err) {
            console.warn(`conn: onEvent('${m.t}') threw`, err);
          }
        }
      }
    }
  }

  private rawSend(obj: unknown) {
    const s = JSON.stringify(obj);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(s);
  }

  send(obj: unknown) {
    const s = JSON.stringify(obj);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(s);
    } else if (s.length <= MAX_OFFLINE_LENGTH) {
      while (this.queue.length >= MAX_OFFLINE_MESSAGES || this.queuedLength + s.length > MAX_OFFLINE_LENGTH) {
        this.queuedLength -= this.queue.shift()!.length;
      }
      this.queue.push(s);
      this.queuedLength += s.length;
    }
  }

  /** Sends a message only while connected (never replayed). */
  sendNow(obj: unknown) {
    this.rawSend(obj);
  }

  /** Tells the hub the light/dark theme in use, now and after reconnects;
   * VS Code windows follow it. */
  setTheme(kind: string) {
    if (kind === this.theme) return;
    this.theme = kind;
    this.rawSend({ t: 'theme', kind });
  }

  /** Records that the user is using the page (input or focus). */
  markActive() {
    const now = Date.now();
    this.lastInput = now;
    if (now - this.lastActiveSent < 2000) return;
    this.lastActiveSent = now;
    this.rawSend({ t: 'active', idle: 0 });
  }

  retry(machine: string) {
    this.send({ t: 'retry', m: machine });
  }

  stop(machine: string) {
    this.send({ t: 'stop', m: machine });
  }
}

export const conn = new Conn();
