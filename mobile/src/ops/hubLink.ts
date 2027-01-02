// The mobile operation set v1 (PLAN.md §8.4) on a Hub: each operation is
// dispatched via the single declarative table in `./table.ts` over the phone's
// hublink session (`../transport/hublink.ts`, `../transport/bridge.ts`).
// The Hub serves them as it serves the desktop, behind its guards, and the
// paired device's class `mobile` admits only the Hub's own reads, attention,
// chat and terminal operations (`backend/kernel/access`).
//
// An operation either resolves with its result, or rejects with HubOpError
// (the Hub refused it: it was not carried out) or LinkLostError (the session
// ended, or the Hub could not say: it may have been carried out).

import { isChatPluginEnvelope, isTerminalPluginEnvelope } from '../../../backend/shared/push/layout.ts';
import { APP_SLUG } from '../brand.ts';
import { BridgeError, hubHost, hublinkChannel, hublinkRequest, type HublinkChannel } from '../transport/bridge.ts';
import type { MobileHublinkSession } from '../transport/hublink.ts';
import { ChatChannel, TermChannel } from './hubChannels.ts';
import {
  HubOpError,
  LinkLostError,
  type HubOpsLinkOptions,
  type MobileOpEvent,
  type MobileOpEventName,
  type MobileOpLink,
} from './hubTypes.ts';
import { MOBILE_OP_SET_VERSION, MOBILE_OP_TABLE, type HubOpDispatchContext, type MobileOpName } from './table.ts';

export { HubOpError, LinkLostError, type HubOpsLinkOptions, type MobileOpEvent, type MobileOpEventName, type MobileOpLink };

const DEFAULT_READY_TIMEOUT_MS = 30_000;
const DEFAULT_ANSWER_TIMEOUT_MS = 30_000;

/** Carries the mobile operation set over a paired Hub's hublink session. */
export class HubOpsLink implements MobileOpLink {
  private readonly session: MobileHublinkSession;
  private readonly host: string;
  private readonly readyTimeoutMs: number;
  private readonly answerTimeoutMs: number;
  private readonly eventFns = new Set<(ev: MobileOpEvent) => void>();
  private readonly closeFns = new Set<(reason: string) => void>();
  private closedReason: string | null = null;
  private term?: TermChannel;
  private chat?: ChatChannel;
  private inbox?: HublinkChannel;
  private openingInbox?: Promise<unknown>;
  private readonly dispatchCtx: HubOpDispatchContext;

  constructor(session: MobileHublinkSession, opts: HubOpsLinkOptions) {
    this.session = session;
    this.host = hubHost(opts.hubId, opts.slug ?? APP_SLUG);
    this.readyTimeoutMs = opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.answerTimeoutMs = opts.answerTimeoutMs ?? DEFAULT_ANSWER_TIMEOUT_MS;
    this.dispatchCtx = {
      request: (method, path, body, signal) => this.request(method, path, body, signal),
      subscribeInbox: () => this.subscribeInbox(),
      chat: () => this.chatChannel(),
      term: () => this.termChannel(),
      termIfOpen: () => (this.term && !this.term.dead ? this.term : undefined),
    };
    session.onClose((reason) => this.lost(reason));
  }

  onEvent(fn: (ev: MobileOpEvent) => void): void {
    this.eventFns.add(fn);
  }

  onClose(fn: (reason: string) => void): void {
    if (this.closedReason !== null) {
      const r = this.closedReason;
      queueMicrotask(() => fn(r));
      return;
    }
    this.closeFns.add(fn);
  }

  close(reason = 'closed'): void {
    this.session.close(reason);
    this.lost(reason);
  }

  execute(op: MobileOpName, params: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<unknown> {
    if (this.closedReason !== null) return Promise.reject(new LinkLostError(`session closed: ${this.closedReason}`));
    try {
      return MOBILE_OP_TABLE[op].dispatch(this.dispatchCtx, params, signal);
    } catch (e) {
      return Promise.reject(e);
    }
  }

  // ---- requests ----

  private async request(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
    let res;
    try {
      res = await hublinkRequest(this.session.mux, this.host, {
        method,
        path,
        ...(body !== undefined ? { body } : {}),
        ...(signal ? { signal } : {}),
      });
    } catch (e) {
      if (e instanceof BridgeError && e.code === 'too_large') throw new HubOpError('too_large', e.message);
      throw new LinkLostError(e instanceof Error ? e.message : String(e));
    }
    const data = res.json();
    if (res.status >= 200 && res.status < 300) return data;
    const err = (data && typeof data === 'object' ? data : {}) as { error?: unknown; message?: unknown };
    throw new HubOpError(
      typeof err.error === 'string' ? err.error : `http_${res.status}`,
      typeof err.message === 'string' ? err.message : undefined,
      res.status,
    );
  }

  // ---- channels ----

  /** Opens a WebSocket route of the Hub, resolving once the Hub accepted it. */
  openChannel(path: string, onMessage: (data: string | Uint8Array) => void, onClose: (reason: string) => void): Promise<HublinkChannel> {
    return new Promise((resolve, reject) => {
      let opened = false;
      const ch = hublinkChannel(this.session.mux, this.host, path, {
        open: () => {
          opened = true;
          resolve(ch);
        },
        message: onMessage,
        close: (code, reason) => {
          if (!opened) {
            // The Hub refused the route: "refused <status> <code>".
            const m = /^refused (\d+)(?: (\S+))?/.exec(reason);
            if (m) reject(new HubOpError(m[2] ?? `http_${m[1]}`, reason, Number(m[1])));
            else reject(new LinkLostError(reason || `channel closed (${code})`));
            // A workspace can still be starting at the first retry. Feed
            // that cancellation back to the same channel owner's backoff.
            if (code === 1012) onClose(reason);
            return;
          }
          onClose(reason || `channel closed (${code})`);
        },
      });
    });
  }

  private subscribeInbox(): Promise<unknown> {
    if (this.inbox && this.inbox.state !== 'closed') return Promise.resolve({ subscribed: true });
    if (this.openingInbox) return this.openingInbox;
    this.openingInbox = this.openChannel(
      '/ws',
      (data) => {
        if (typeof data !== 'string') return;
        let m: { t?: unknown; plugin?: unknown; m?: unknown; data?: unknown; list?: unknown; state?: unknown; document?: unknown };
        try {
          m = JSON.parse(data) as typeof m;
        } catch {
          return;
        }
        if (m.t === 'machines' && Array.isArray(m.list)) {
          this.emit('machines.update', { full: true, list: m.list });
          return;
        }
        if (m.t === 'machine' && m.state && typeof m.state === 'object') {
          this.emit('machines.update', { full: false, state: m.state });
          return;
        }
        if (m.t === 'plugins') {
          this.emit('plugins.update', { document: m.document });
          return;
        }
        if (isChatPluginEnvelope(m)) {
          this.emit('inbox.update', { machineId: m.m, ...m.data });
          return;
        }
        if (isTerminalPluginEnvelope(m)) {
          this.emit('terminal.update', { machineId: m.m, msg: m.data });
          return;
        }
        if (m.t === 'agent' && typeof m.m === 'string' && m.data && typeof m.data === 'object') {
          this.emit('agent.update', { machineId: m.m, ...(m.data as Record<string, unknown>) });
        }
      },
      (reason) => {
        this.inbox = undefined;
        // The Hub ended the event channel: the app subscribes again.
        this.emit('session.notice', { kind: 'inbox.closed', reason });
      },
    )
      .then((ch) => {
        if (ch.state === 'closed' || this.closedReason !== null) throw new LinkLostError('inbox closed');
        this.inbox = ch;
        return { subscribed: true };
      })
      .finally(() => {
        this.openingInbox = undefined;
      });
    return this.openingInbox;
  }

  private termChannel(): TermChannel {
    if (!this.term || this.term.dead) {
      this.term = new TermChannel(this, this.readyTimeoutMs, this.answerTimeoutMs);
    }
    return this.term;
  }

  private chatChannel(): ChatChannel {
    if (!this.chat || this.chat.dead) {
      this.chat = new ChatChannel(this, this.answerTimeoutMs);
    }
    return this.chat;
  }

  emit(event: MobileOpEventName, data: Record<string, unknown>): void {
    // Nothing after the session ended: its channels' ends are the session's.
    if (this.closedReason !== null || this.session.mux.closed) return;
    const ev: MobileOpEvent = { v: MOBILE_OP_SET_VERSION, event, data };
    for (const fn of [...this.eventFns]) fn(ev);
  }

  private lost(reason: string): void {
    if (this.closedReason !== null) return;
    this.closedReason = reason;
    this.term?.fail(reason);
    this.chat?.fail(reason);
    const list = [...this.closeFns];
    this.closeFns.clear();
    for (const fn of list) fn(reason);
  }
}
