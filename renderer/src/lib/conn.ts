import { commandWindow } from '@workspace/ui/window';
// The hub's event channel (/ws): machines, agent states, settings,
// keybindings and plugin events. Terminals use their own protocol
// (@workspace/terminal/connection).

import type { AgentStatusEvent, MachineState } from './machine';
import { SocketCycle, type Attempt } from '@workspace/client-core/retry';
import { emitReconnect, onReconnect } from './reconnect';
import { ChannelListeners, eventMessage } from './channelListeners';
import { openChannel } from '../host/transport';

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
  /** The settings or keybindings changed: their new state. */
  onPlugins?(snapshot: unknown): void;
  onSettings?(m: Record<string, unknown>): void;
  onKeybindings?(m: Record<string, unknown>): void;
  /** Pairing requests, paired devices or publication settings changed. */
  onAccess?(m: { rev?: number; kind?: string }): void;
  /** A message of a plugin's hub side, for machine m ("" for the hub's). */
  onPlugin?(plugin: string, m: string, data: unknown): void;
  /** Any top-level /ws message type not handled by core cases (routed to pluginHubEvent). */
  onUnhandledEvent?(type: string, msg: Record<string, unknown>): void;
};

const text = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const BACKOFF_MIN_MS = 300;
const MAX_OFFLINE_MESSAGES = 256;
const MAX_OFFLINE_LENGTH = 256 << 10;
const MAX_PRECONNECT_INCOMING = 512;
const PRECONNECT_SNAPSHOT_TYPES: ReadonlySet<unknown> = new Set(['machines', 'plugins', 'settings', 'keybindings']);

class Conn {
  private readonly channel = new SocketCycle(
    () => openChannel('/ws'),
    (attempt) => this.bind(attempt),
    BACKOFF_MIN_MS,
    5000,
  );
  private listener?: Listener;
  private readonly eventListeners = new ChannelListeners('conn');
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
  private focused = typeof commandWindow()?.document === 'undefined' ? true : commandWindow()?.document.hasFocus();
  private screenLocked = false;
  private mobilePolicy: MobilePushPolicy = 'suppress_when_desktop_active';
  private connectedOnce = false;
  get connected() {
    return !!this.channel.active;
  }
  /** How the event channel last closed (its close code) and when; the
   * status bar's connection says why. */
  lastClose?: { code: number; at: number };
  /** When the next attempt to connect starts, while one waits. */
  get nextAttempt() {
    return this.channel.nextAttempt;
  }

  /** Starts opening `/ws` before the window listener attaches. Frames that
   * arrive in the meantime stay buffered until `start(listener)` drains them. */
  preconnect() {
    this.channel.start();
  }

  start(listener: Listener) {
    this.listener = listener;
    const alreadyConnected = this.connected;
    this.channel.start();
    if (alreadyConnected && this.listener === listener) listener.onConnection(true);
    if (this.listener === listener && this.incoming.length) this.flushIncoming();
    return () => {
      if (this.listener === listener) this.listener = undefined;
    };
  }

  /** Subscribes directly to incoming /ws messages whose `t` field equals `type`;
   * returns an unsubscribe function. */
  onEvent(type: string, fn: (msg: Record<string, unknown>) => void): () => void {
    return this.eventListeners.subscribe(type, fn);
  }

  private bind(attempt: Attempt<WebSocket>) {
    const ws = attempt.socket;
    ws.onopen = () => {
      if (!attempt.opened()) return;
      const isReconnect = this.connectedOnce;
      this.connectedOnce = true;
      this.listener?.onConnection(true);
      if (!attempt.current()) return;
      if (isReconnect) emitReconnect();
      if (!attempt.current()) return;
      this.sendActive(Date.now());
      if (attempt.current() && this.theme) this.rawSend({ t: 'theme', kind: this.theme });
      while (attempt.current() && this.queue.length) {
        const message = this.queue.shift()!;
        this.queuedLength -= message.length;
        ws.send(message);
      }
    };
    ws.onmessage = (event) => {
      if (!attempt.current()) return;
      const message = eventMessage(event);
      if (!message) return;
      if (!this.listener) {
        if (PRECONNECT_SNAPSHOT_TYPES.has(message.t)) {
          const prev = this.incoming.findIndex((m) => m.t === message.t);
          if (prev >= 0) this.incoming.splice(prev, 1);
        }
        if (this.incoming.length >= MAX_PRECONNECT_INCOMING) {
          const drop = this.incoming.findIndex((m) => !PRECONNECT_SNAPSHOT_TYPES.has(m.t));
          this.incoming.splice(drop >= 0 ? drop : 0, 1);
        }
      }
      this.incoming.push(message);
      if (this.listener) this.scheduleFlush();
    };
    ws.onclose = (event?: CloseEvent) => {
      if (!attempt.current()) return;
      const wasOpen = this.connected;
      try {
        if (this.listener) this.flushIncoming();
        else {
          this.cancelFlush();
          this.incoming = [];
        }
      } finally {
        if (attempt.dropped()) {
          if (wasOpen || !this.lastClose) this.lastClose = { code: event?.code ?? 1006, at: Date.now() };
          if (wasOpen) this.listener?.onConnection(false);
        }
      }
    };
  }

  private scheduleFlush() {
    if (this.flushRaf !== undefined || this.flushTimer !== undefined) return;
    const hidden = typeof commandWindow()?.document !== 'undefined' && commandWindow()?.document.hidden;
    if (!hidden && typeof requestAnimationFrame === 'function') {
      this.flushRaf = requestAnimationFrame(() => this.flushIncoming());
      // Fallback if the page hides before the next animation frame fires.
      this.flushTimer = setTimeout(() => this.flushIncoming(), 100);
    } else {
      this.flushTimer = setTimeout(() => this.flushIncoming(), 16);
    }
  }

  private cancelFlush() {
    if (this.flushRaf !== undefined) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.flushRaf);
      this.flushRaf = undefined;
    }
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
  }

  flushIncoming() {
    this.cancelFlush();
    if (!this.listener || !this.incoming.length) return;
    const owner = this.incoming;
    for (const m of owner.splice(0)) {
      if (this.incoming !== owner) return;
      this.dispatch(m);
      if (this.incoming === owner) this.eventListeners.dispatch(m);
    }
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
      case 'settings':
        this.listener?.onSettings?.(m);
        break;
      case 'keybindings':
        this.listener?.onKeybindings?.(m);
        break;
      case 'access':
        this.listener?.onAccess?.(m);
        break;
      case 'plugins':
        this.listener?.onPlugins?.(m.document);
        break;
      case 'plugin':
        if (text(m.plugin)) this.listener?.onPlugin?.(m.plugin as string, typeof m.m === 'string' ? m.m : '', m.data);
        break;
      default:
        if (typeof m.t === 'string' && m.t) this.listener?.onUnhandledEvent?.(m.t, m);
        break;
    }
  }

  private sendText(text: string) {
    const ws = this.channel.active?.socket;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(text);
    return true;
  }

  private rawSend(obj: unknown) {
    this.sendText(JSON.stringify(obj));
  }

  send(obj: unknown) {
    const s = JSON.stringify(obj);
    if (!this.sendText(s) && s.length <= MAX_OFFLINE_LENGTH) {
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

  /** Connects a ready machine again (its transport applies); only while
   * connected: a reconnect replayed later would drop a newer session. */
  reconnectMachine(machine: string) {
    this.sendNow({ t: 'reconnect', m: machine });
  }

  /** Connects at once rather than at the next attempt (the status bar's
   * Retry); nothing while connected or connecting. */
  reconnectNow() {
    this.channel.retryNow();
  }

  close() {
    this.listener = undefined;
    this.cancelFlush();
    this.incoming = [];
    this.queue = [];
    this.queuedLength = 0;
    this.connectedOnce = false;
    this.lastClose = undefined;
    this.channel.close('idle');
  }
}

export const conn = new Conn();
