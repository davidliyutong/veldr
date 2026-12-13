// The hub's event channel (/ws): machines, agent states, downloads, settings,
// keybindings and plugin events. Terminals use their own protocol
// (term/connection.ts).

import type { AgentStatusEvent, MachineState } from './machine';
import type { DownloadEvent } from '../transfers/download';
import { RETRY_RESET_MS, retryDelay } from './retry';
import { emitReconnect, onReconnect } from './reconnect';
import { openChannel } from './transport';

export { emitReconnect, onReconnect };

export type MobilePushPolicy = 'always' | 'suppress_when_desktop_active' | 'never_when_desktop_open';

export interface PresenceReportUpdate {
  readonly idleMs?: number;
  readonly focused?: boolean;
  readonly screenLocked?: boolean;
  /** Send immediately without waiting for the 2s input throttle. */
  readonly force?: boolean;
}

/** Maps the UI setting `notifications.mobileWhenDesktop` (or wire value) to the
 * canonical hub presence policy string carried on `/ws` `active` heartbeats. */
export function mobilePushPolicyOf(setting: unknown): MobilePushPolicy {
  switch (setting) {
    case 'always':
      return 'always';
    case 'suppress_open':
    case 'never_when_desktop_open':
      return 'never_when_desktop_open';
    default:
      return 'suppress_when_desktop_active';
  }
}

type Listener = {
  onMachines(list: MachineState[]): void;
  onMachine(st: MachineState): void;
  /** sound: this page plays notification sounds (it was used most recently). */
  onAgent(machine: string, data: AgentStatusEvent, sound: boolean): void;
  onConnection(connected: boolean): void;
  /** Progress or end of a download a page started (download.ts). */
  onDownload(ev: DownloadEvent): void;
  /** The settings or keybindings changed: their new state. */
  onSettings?(m: Record<string, unknown>): void;
  onKeybindings?(m: Record<string, unknown>): void;
  /** Authorization grants, users or tags changed live on the hub. */
  onAccess?(m: { rev?: number; kind?: string; level?: string | null }): void;
  /** A message of a plugin's hub side, for machine m ("" for the hub's). */
  onPlugin?(plugin: string, m: string, data: unknown): void;
  /** Any top-level /ws message type not handled by core cases (routed to pluginHubEvent). */
  onUnhandledEvent?(type: string, msg: Record<string, unknown>): void;
};

const text = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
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
  // When the user last used the page (opening it counts), focus/lock state,
  // and mobile push suppression preference carried on /ws heartbeats.
  private lastInput = Date.now();
  private lastActiveSent = -Infinity;
  private focused = typeof document === 'undefined' ? true : document.hasFocus();
  private screenLocked = false;
  private mobilePolicy: MobilePushPolicy = 'suppress_when_desktop_active';
  private connectedOnce = false;
  connected = false;
  /** How the event channel last closed (its close code) and when; the
   * status bar's connection says why. */
  lastClose?: { code: number; at: number };
  /** When the next attempt to connect starts, while one waits. */
  nextAttempt?: number;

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
      this.sendActive(Date.now());
      if (this.theme) this.rawSend({ t: 'theme', kind: this.theme });
      this.queuedLength = 0;
      for (const q of this.queue.splice(0)) ws.send(q);
    };
    ws.onmessage = (e) => {
      if (this.ws === ws) this.onMessage(e);
    };
    ws.onclose = (e?: CloseEvent) => {
      if (this.ws !== ws) return;
      this.flushIncoming();
      if (openedAt !== undefined && performance.now() - openedAt >= RETRY_RESET_MS) this.backoff = BACKOFF_MIN_MS;
      const was = this.connected;
      this.connected = false;
      this.ws = undefined;
      if (was || !this.lastClose) this.lastClose = { code: typeof e?.code === 'number' ? e.code : 1006, at: Date.now() };
      const delay = retryDelay(this.backoff);
      this.nextAttempt = Date.now() + delay;
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        this.nextAttempt = undefined;
        this.connect();
      }, delay);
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
      case 'download':
        this.listener?.onDownload(m as unknown as DownloadEvent);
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

  private sendActive(now: number) {
    this.lastActiveSent = now;
    const idle = Math.max(0, Math.round(now - this.lastInput));
    this.rawSend({
      t: 'active',
      idle,
      focused: this.screenLocked ? false : this.focused,
      screenLocked: this.screenLocked,
      mobilePolicy: this.mobilePolicy,
    });
  }

  /** Updates the mobile push policy piggybacked on `/ws` presence heartbeats
   * so both local and remote hubs honor the local UI setting immediately. */
  setMobilePushPolicy(policy: MobilePushPolicy) {
    if (policy === this.mobilePolicy) return;
    this.mobilePolicy = policy;
    this.sendActive(Date.now());
  }

  /** Reports desktop human-presence updates (input idle, focus, OS lock screen)
   * over `/ws`, bypassing the 2s throttle on state transitions or forced flushes. */
  reportPresence(update: PresenceReportUpdate) {
    const now = Date.now();
    const prevLocked = this.screenLocked;
    const prevFocused = this.focused;
    if (update.screenLocked !== undefined) {
      this.screenLocked = update.screenLocked;
      if (this.screenLocked) this.focused = false;
    }
    if (update.focused !== undefined && !this.screenLocked) {
      this.focused = update.focused;
    }
    if (update.idleMs !== undefined && Number.isFinite(update.idleMs)) {
      const clamped = Math.max(0, Math.round(update.idleMs));
      this.lastInput = now - clamped;
    }
    const stateChanged = this.screenLocked !== prevLocked || this.focused !== prevFocused;
    if (update.force || stateChanged || now - this.lastActiveSent >= 2000) {
      this.sendActive(now);
    }
  }

  /** Records that the user is using the page (input or focus). */
  markActive() {
    this.reportPresence({ idleMs: 0, focused: true, screenLocked: false });
  }

  retry(machine: string) {
    this.send({ t: 'retry', m: machine });
  }

  stop(machine: string) {
    this.send({ t: 'stop', m: machine });
  }

  /** Connects at once rather than at the next attempt (the status bar's
   * Retry); nothing while connected or connecting. */
  reconnectNow() {
    if (this.ws || this.retryTimer === undefined) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.nextAttempt = undefined;
    this.backoff = BACKOFF_MIN_MS;
    this.connect();
  }

  /** Closes the active event socket and clears pending reconnect/flush timers. */
  close() {
    this.listener = undefined;
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    if (this.flushRaf !== undefined) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.flushRaf);
      this.flushRaf = undefined;
    }
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.incoming = [];
    this.connected = false;
    const ws = this.ws;
    this.ws = undefined;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.close();
    }
  }
}

export const conn = new Conn();
