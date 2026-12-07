// The mobile operation set v1 (PLAN.md §8.4) on a Hub: each operation is a
// request or a message on one of the Hub's own routes, carried by the
// phone's hublink session (`../transport/hublink.ts`, `../transport/bridge.ts`).
// The Hub serves them as it serves the desktop, behind its guards, and the
// paired device's class `mobile` admits only the Hub's own reads (its
// configuration, machine discovery), the attention (with the phone's
// own push target and the coding agents' sessions: the agents plugin's
// routes), chat and terminal operations
// (`backend/kernel/access`): a route outside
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
/** How a message sent while a turn runs is delivered (chatproto Delivery). */
const DELIVERIES: ReadonlySet<string> = new Set(['queue', 'steer', 'interrupt']);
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

/** A transcript's ref of the tail route: <kind>~<session>~<from>[~b]
 * (backend/features/agents/hub.ts parseTailRef, which checks it again). */
const TAIL_REF = /^[a-z][a-z0-9-]{0,31}~[A-Za-z0-9_-]{1,160}~\d{1,16}(?:~b)?$/;
/** The longest a tail waits on the Hub (agentproto TranscriptLimits.maxTailWaitMs). */
const MAX_TAIL_WAIT_MS = 15_000;

/** What a terminal's input or answer carries: its text (UTF-8), or bytes as
 * base64 (`bytes`) when they are not text. */
function inputBytes(p: Params): string | Uint8Array {
  const b64 = optStr(p, 'bytes');
  if (b64 === undefined) return str(p, 'data');
  let bin: string;
  try {
    bin = atob(b64);
  } catch {
    throw new HubOpError('usage', 'bytes: base64');
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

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

  execute(op: MobileAllowedOp, params: Params, signal?: AbortSignal): Promise<unknown> {
    if (this.closedReason !== null) return Promise.reject(new LinkLostError(`session closed: ${this.closedReason}`));
    try {
      return this.dispatch(op, params, signal);
    } catch (e) {
      return Promise.reject(e);
    }
  }

  private dispatch(op: MobileAllowedOp, p: Params, signal?: AbortSignal): Promise<unknown> {
    switch (op) {
      // The Hub's runtime configuration, its name among it (`hub_name`;
      // none from a Hub of an earlier release).
      case 'hub.info':
        return this.request('GET', '/api/backend/config');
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
      case 'chat.subscribe': {
        const m = str(p, 'machineId');
        const chat = str(p, 'chatId');
        const ref = optStr(p, 'ref');
        const at = {
          from: optInt(p, 'from', 0, Number.MAX_SAFE_INTEGER) ?? 0,
          tail: optInt(p, 'tail', 1, 1000),
          around: optInt(p, 'around', 1, Number.MAX_SAFE_INTEGER),
        };
        return ref ? this.chatChannel().subscribe(m, chat, at, ref) : this.chatChannel().subscribe(m, chat, at);
      }
      case 'chat.unsubscribe': {
        const ref = optStr(p, 'ref');
        const m = str(p, 'machineId');
        const chat = str(p, 'chatId');
        return ref ? this.chatChannel().unsubscribe(m, chat, ref) : this.chatChannel().unsubscribe(m, chat);
      }
      case 'chat.send': {
        const text = str(p, 'text');
        const clientId = optStr(p, 'clientId');
        const delivery = optStr(p, 'delivery');
        if (delivery !== undefined && !DELIVERIES.has(delivery)) throw new HubOpError('usage', 'delivery: queue, steer or interrupt');
        return this.chatChannel().command(str(p, 'machineId'), str(p, 'chatId'), (id) => ({
          op: 'prompt',
          content: [{ type: 'text', text }],
          clientId: clientId ?? id,
          ...(delivery ? { delivery } : {}),
        }));
      }
      case 'chat.approve':
      case 'chat.deny': {
        const m = str(p, 'machineId');
        const chat = str(p, 'chatId');
        const request = str(p, 'approvalId');
        const explicitOptionId = optStr(p, 'optionId');
        const cancelled = op === 'chat.deny' && p.cancelled === true;
        const ch = this.chatChannel();
        return ch.command(m, chat, () => ch.permissionAnswer(m, chat, request, op === 'chat.approve', explicitOptionId, cancelled));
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
      case 'chat.configure': {
        const config = str(p, 'config');
        const value = str(p, 'value');
        return this.chatChannel().command(str(p, 'machineId'), str(p, 'chatId'), () => ({ op: 'set_config', config, value }));
      }
      case 'chat.withdraw': {
        const message = str(p, 'message');
        return this.chatChannel().command(str(p, 'machineId'), str(p, 'chatId'), () => ({ op: 'cancel_queued', message }));
      }
      case 'chat.steer': {
        const message = str(p, 'message');
        const delivery = optStr(p, 'delivery') ?? 'steer';
        if (delivery !== 'steer' && delivery !== 'interrupt') throw new HubOpError('usage', 'delivery: steer or interrupt');
        return this.chatChannel().command(str(p, 'machineId'), str(p, 'chatId'), () => ({ op: 'steer_queued', message, delivery }));
      }
      case 'chat.compact': {
        const instructions = optStr(p, 'instructions');
        return this.chatChannel().command(str(p, 'machineId'), str(p, 'chatId'), () => ({
          op: 'compact',
          ...(instructions ? { instructions } : {}),
        }));
      }
      // A chat's agent ended (the chat stays, closed), the chat archived or
      // taken back: the chat plugin's routes, as the desktop app's.
      case 'chat.close':
      case 'chat.archive':
      case 'chat.unarchive': {
        const route = op === 'chat.close' ? 'close' : op === 'chat.archive' ? 'archive' : 'unarchive';
        return this.request('POST', `/api/m/${seg(str(p, 'machineId'))}/p/chat/${route}?chat=${seg(str(p, 'chatId'))}`);
      }
      // A side chat (`/btw`): the chat's fork through its newest finished
      // reply, as the desktop app's; the host says where it ends.
      case 'chat.side': {
        const title = optStr(p, 'title');
        return this.request('POST', `/api/m/${seg(str(p, 'machineId'))}/p/chat/fork`, {
          chat: str(p, 'chatId'),
          side: true,
          ...(title ? { title } : {}),
        });
      }
      case 'chat.stopTask': {
        const task = str(p, 'task');
        return this.chatChannel().command(str(p, 'machineId'), str(p, 'chatId'), () => ({ op: 'stop_task', task }));
      }
      // Reading a machine's terminals, its layout among them, follows it
      // passively: the Hub starts no terminal core for it, and says
      // `no_core` while none runs. Only attaching a terminal (the terminal's
      // page) has one brought up.
      case 'terminal.watch': {
        const m = str(p, 'machineId');
        return this.termChannel()
          .ready(m, true)
          .then(() => ({ watching: true }));
      }
      case 'terminal.unwatch': {
        const m = str(p, 'machineId');
        return this.term && !this.term.dead ? this.term.unwatch(m) : Promise.resolve({});
      }
      case 'terminal.layout': {
        const m = str(p, 'machineId');
        const t = this.termChannel();
        return t.ready(m, true).then(() => t.call(m, 'doc.get', { name: LAYOUT_DOCUMENT }));
      }
      case 'terminal.list': {
        const m = str(p, 'machineId');
        const t = this.termChannel();
        return t.ready(m, true).then(() => t.call(m, 'terminal.list', {}));
      }
      case 'terminal.subscribe': {
        // 0 × 0: a view that leaves the terminal's size as it is.
        const cols = optInt(p, 'cols', 0, 1000) ?? 80;
        const rows = optInt(p, 'rows', 0, 1000) ?? 24;
        if ((cols === 0) !== (rows === 0)) throw new HubOpError('usage', 'cols and rows: both 0, or both a size');
        return this.termChannel().attach(str(p, 'machineId'), str(p, 'terminal'), cols, rows, optInt(p, 'history', 0, 5000) ?? 0);
      }
      case 'terminal.input':
        return this.termChannel().input(str(p, 'machineId'), str(p, 'terminal'), inputBytes(p));
      case 'terminal.answer': {
        str(p, 'machineId');
        str(p, 'terminal');
        const s = optInt(p, 's', 0, 0xffff_ffff);
        if (s === undefined) throw new HubOpError('usage', 's: the stream');
        const data = inputBytes(p);
        const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
        return this.term && !this.term.dead ? this.term.answer(s, bytes) : Promise.resolve({});
      }
      case 'terminal.ack': {
        str(p, 'machineId');
        str(p, 'terminal');
        const s = optInt(p, 's', 0, 0xffff_ffff);
        const n = optInt(p, 'n', 1, Number.MAX_SAFE_INTEGER);
        if (s === undefined || n === undefined) throw new HubOpError('usage', 's and n: the stream and the bytes drawn');
        this.term?.ack(s, n);
        return Promise.resolve({});
      }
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
      // A terminal's program ended, as the desktop app's End does: a
      // terminal core's write method, which the Hub admits from operate up.
      case 'terminal.kill': {
        const m = str(p, 'machineId');
        const terminal = str(p, 'terminal');
        const t = this.termChannel();
        return t.ready(m, true).then(() => t.call(m, 'terminal.kill', { terminal }));
      }
      // The Hub takes the device from the session, never from the request.
      case 'push.setTarget':
        return this.request('PUT', '/api/push/target', { routingId: str(p, 'routingId'), pushPubkey: str(p, 'pushPubkey') });
      case 'push.clearTarget':
        return this.request('DELETE', '/api/push/target');
      // For this session alone: whether the app is shown.
      case 'push.presence': {
        if (typeof p.foreground !== 'boolean') throw new HubOpError('usage', 'foreground: a boolean');
        return this.request('PUT', '/api/push/presence', { foreground: p.foreground });
      }
      // The coding agents' sessions (backend/features/agents/hub.ts).
      case 'agents.tail': {
        const s = str(p, 's');
        if (!TAIL_REF.test(s)) throw new HubOpError('usage', 's: <kind>~<session>~<from>[~b]');
        const wait = optInt(p, 'wait', 0, MAX_TAIL_WAIT_MS) ?? 0;
        const q = new URLSearchParams({ s, ...(wait > 0 ? { wait: String(wait) } : {}) });
        return this.request('GET', `/api/m/${seg(str(p, 'machineId'))}/p/agents/tail?${q}`, undefined, signal);
      }
      case 'agents.resolve': {
        const q = new URLSearchParams({ kind: str(p, 'kind'), session: str(p, 'session') });
        const cwd = optStr(p, 'cwd');
        if (cwd !== undefined) q.set('cwd', cwd);
        return this.request('GET', `/api/m/${seg(str(p, 'machineId'))}/p/agents/resolve?${q}`, undefined, signal);
      }
      case 'agents.candidates': {
        const q = new URLSearchParams({ terminal: str(p, 'terminal') });
        return this.request('GET', `/api/m/${seg(str(p, 'machineId'))}/p/agents/candidates?${q}`, undefined, signal);
      }
      case 'agents.choose': {
        // "": none of the sessions offered.
        const session = p.session;
        if (typeof session !== 'string') throw new HubOpError('usage', 'session: a session id, or "" for none');
        return this.request('POST', `/api/m/${seg(str(p, 'machineId'))}/p/agents/choose`, { terminal: str(p, 'terminal'), session });
      }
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
        if (m.t === 'plugin' && m.plugin === 'terminals' && typeof m.m === 'string' && m.data && typeof m.data === 'object') {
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
