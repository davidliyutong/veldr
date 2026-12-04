// The mobile operation set v1 (PLAN.md §8.4) on a Hub: each operation is a
// request or a message on one of the Hub's own routes, carried by the
// phone's hublink session (`../transport/hublink.ts`, `../transport/bridge.ts`).
// The Hub serves them as it serves the desktop, behind its guards, and the
// paired device's class `mobile` admits only the attention, chat, machine
// discovery and terminal operations (`backend/kernel/access`): a route outside
// them is refused `device_class_denied` there, whatever the phone sends.
//
// An operation either resolves with its result, or rejects with HubOpError
// (the Hub refused it: it was not carried out) or LinkLostError (the session
// ended, or the Hub could not say: it may have been carried out).

import { APP_SLUG } from '../brand.ts';
import { BridgeError, hubHost, hublinkChannel, hublinkRequest, type HublinkChannel } from '../transport/bridge.ts';
import type { MobileHublinkSession } from '../transport/hublink.ts';
import { MOBILE_OP_SET_VERSION, type MobileAllowedOp } from './allowlist.ts';
import { ChatChannel, TermChannel } from './hubChannels.ts';
import {
  HubOpError,
  LinkLostError,
  type HubOpsLinkOptions,
  type MobileOpEvent,
  type MobileOpEventName,
  type MobileOpLink,
} from './hubTypes.ts';

export { HubOpError, LinkLostError, type HubOpsLinkOptions, type MobileOpEvent, type MobileOpEventName, type MobileOpLink };

const DEFAULT_READY_TIMEOUT_MS = 30_000;
const DEFAULT_ANSWER_TIMEOUT_MS = 30_000;
const LAYOUT_DOCUMENT = 'layout';

type Params = Readonly<Record<string, unknown>>;

function str(p: Params, key: string): string {
  const v = p[key];
  if (typeof v !== 'string' || v === '') throw new HubOpError('usage', `${key}: a non-empty string`);
  return v;
}

function optStr(p: Params, key: string): string | undefined {
  const v = p[key];
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new HubOpError('usage', `${key}: a string`);
  return v;
}

function optInt(p: Params, key: string, min: number, max: number): number | undefined {
  const v = p[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max)
    throw new HubOpError('usage', `${key}: an integer ${min}..${max}`);
  return v;
}

const seg = (s: string) => encodeURIComponent(s);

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

  constructor(session: MobileHublinkSession, opts: HubOpsLinkOptions) {
    this.session = session;
    this.host = hubHost(opts.hubId, opts.slug ?? APP_SLUG);
    this.readyTimeoutMs = opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.answerTimeoutMs = opts.answerTimeoutMs ?? DEFAULT_ANSWER_TIMEOUT_MS;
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

  execute(op: MobileAllowedOp, params: Params): Promise<unknown> {
    if (this.closedReason !== null) return Promise.reject(new LinkLostError(`session closed: ${this.closedReason}`));
    try {
      return this.dispatch(op, params);
    } catch (e) {
      return Promise.reject(e);
    }
  }

  private dispatch(op: MobileAllowedOp, p: Params): Promise<unknown> {
    switch (op) {
      case 'machines.list':
        return this.request('GET', '/api/machines');
      case 'inbox.list':
        return this.request('GET', '/api/p/chat/states');
      case 'inbox.subscribe':
        return this.subscribeInbox();
      case 'inbox.markSeen': {
        const seq = optInt(p, 'seq', 1, Number.MAX_SAFE_INTEGER);
        if (seq === undefined) throw new HubOpError('usage', 'seq: the chat sequence number seen');
        return this.request('POST', `/api/m/${seg(str(p, 'machineId'))}/p/chat/seen?chat=${seg(str(p, 'chatId'))}&seq=${seq}`);
      }
      case 'chat.list':
        return this.request('GET', `/api/m/${seg(str(p, 'machineId'))}/p/chat/chats`);
      case 'chat.read': {
        const before = optInt(p, 'before', 1, Number.MAX_SAFE_INTEGER);
        const after = before === undefined ? (optInt(p, 'after', 0, Number.MAX_SAFE_INTEGER) ?? 0) : undefined;
        const limit = optInt(p, 'limit', 1, 10_000);
        const q = before !== undefined ? `before=${before}` : `after=${after}`;
        return this.request(
          'GET',
          `/api/m/${seg(str(p, 'machineId'))}/p/chat/events?chat=${seg(str(p, 'chatId'))}&${q}${limit !== undefined ? `&limit=${limit}` : ''}`,
        );
      }
      case 'chat.subscribe':
        return this.chatChannel().subscribe(
          str(p, 'machineId'),
          str(p, 'chatId'),
          optInt(p, 'from', 0, Number.MAX_SAFE_INTEGER) ?? 0,
          optInt(p, 'tail', 1, 1000),
        );
      case 'chat.unsubscribe':
        return this.chatChannel().unsubscribe(str(p, 'machineId'), str(p, 'chatId'));
      case 'chat.send': {
        const text = str(p, 'text');
        const clientId = optStr(p, 'clientId');
        return this.chatChannel().command(str(p, 'machineId'), str(p, 'chatId'), (id) => ({
          op: 'prompt',
          content: [{ type: 'text', text }],
          clientId: clientId ?? id,
        }));
      }
      case 'chat.approve':
      case 'chat.deny': {
        const m = str(p, 'machineId');
        const chat = str(p, 'chatId');
        const request = str(p, 'approvalId');
        const explicitOptionId = optStr(p, 'optionId');
        const ch = this.chatChannel();
        return ch.command(m, chat, () => ch.permissionAnswer(m, chat, request, op === 'chat.approve', explicitOptionId));
      }
      case 'chat.answer': {
        const m = str(p, 'machineId');
        const chat = str(p, 'chatId');
        const request = str(p, 'questionId');
        const cancelled = p.cancelled === true;
        const rawAnswers = p.answers;
        if (!cancelled && (!rawAnswers || typeof rawAnswers !== 'object' || Array.isArray(rawAnswers))) {
          throw new HubOpError('usage', 'answers: a map of question id to selected answers');
        }
        return this.chatChannel().command(m, chat, () =>
          cancelled ? { op: 'answer', request, cancelled: true } : { op: 'answer', request, answers: rawAnswers },
        );
      }
      case 'chat.cancel':
        return this.chatChannel().command(str(p, 'machineId'), str(p, 'chatId'), () => ({ op: 'cancel' }));
      case 'terminal.layout': {
        const m = str(p, 'machineId');
        const t = this.termChannel();
        return t.ready(m).then(() => t.call(m, 'doc.get', { name: LAYOUT_DOCUMENT }));
      }
      case 'terminal.list': {
        const m = str(p, 'machineId');
        const t = this.termChannel();
        return t.ready(m).then(() => t.call(m, 'terminal.list', {}));
      }
      case 'terminal.subscribe':
        return this.termChannel().attach(
          str(p, 'machineId'),
          str(p, 'terminal'),
          optInt(p, 'cols', 1, 1000) ?? 80,
          optInt(p, 'rows', 1, 1000) ?? 24,
          optInt(p, 'history', 0, 5000) ?? 500,
        );
      case 'terminal.input':
        return this.termChannel().input(str(p, 'machineId'), str(p, 'terminal'), str(p, 'data'));
      case 'terminal.resize': {
        const cols = optInt(p, 'cols', 1, 1000);
        const rows = optInt(p, 'rows', 1, 1000);
        if (cols === undefined || rows === undefined) throw new HubOpError('usage', 'cols and rows');
        return this.termChannel().resize(str(p, 'machineId'), str(p, 'terminal'), cols, rows);
      }
      case 'terminal.focus':
        return this.termChannel().focus(str(p, 'machineId'), str(p, 'terminal'), p.focused !== false);
      case 'terminal.unsubscribe':
        return this.termChannel().detach(str(p, 'machineId'), str(p, 'terminal'));
    }
  }

  // ---- requests ----

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    let res;
    try {
      res = await hublinkRequest(this.session.mux, this.host, { method, path, ...(body !== undefined ? { body } : {}) });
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
            return;
          }
          onClose(reason || `channel closed (${code})`);
        },
      });
    });
  }

  private subscribeInbox(): Promise<unknown> {
    if (this.inbox && this.inbox.state !== 'closed') return Promise.resolve({ subscribed: true });
    return this.openChannel(
      '/ws',
      (data) => {
        if (typeof data !== 'string') return;
        let m: { t?: unknown; plugin?: unknown; m?: unknown; data?: unknown; list?: unknown; state?: unknown };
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
        if (m.t === 'plugin' && m.plugin === 'chat' && m.data && typeof m.data === 'object') {
          this.emit('inbox.update', { machineId: m.m, ...(m.data as Record<string, unknown>) });
          return;
        }
        if (m.t === 'agent' && typeof m.m === 'string' && m.data && typeof m.data === 'object') {
          this.emit('agent.update', { machineId: m.m, ...(m.data as Record<string, unknown>) });
        }
      },
      () => {
        this.inbox = undefined;
      },
    ).then((ch) => {
      this.inbox = ch;
      return { subscribed: true };
    });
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
