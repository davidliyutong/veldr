// Each supported operation declares its parameters, queue and recovery policy here.
import { isTerminalSync, parseDisplay, type TerminalSync, type Display } from '@workspace/terminal/protocol';
import type { UncertainActionRecord } from '../storage/idb.ts';
import { HubOpError } from './hubTypes.ts';

export const MOBILE_OP_SET_VERSION = 1;

export type MobileMutatingCategory = 'approval' | 'chat' | 'terminal' | 'session';

/** The bounded queues of operations: commands and reads (`control`), what a
 * terminal's view sends while it is shown (`terminal`), and a transcript's
 * pages (`poll`): its long poll waits seconds for what is not written yet,
 * and would hold a command's place that long. */
export type MobileQueueKind = 'control' | 'terminal' | 'poll';

export type TerminalDataPayload = { readonly data: string } | { readonly bytes: string };

/** Compile-time parameter contract for every permitted mobile v1 operation. */
export interface MobileOpParams {
  'hub.info': Record<string, never>;
  'hub.plugins': Record<string, never>;
  'machines.list': Record<string, never>;
  'inbox.list': { readonly machineId?: string };
  'inbox.subscribe': Record<string, never>;
  'inbox.markSeen': { readonly machineId: string; readonly chatId: string; readonly seq: number };
  'chat.list': { readonly machineId: string };
  'chat.read': {
    readonly machineId: string;
    readonly chatId: string;
    readonly before?: number;
    readonly after?: number;
    readonly limit?: number;
  };
  'chat.subscribe': {
    readonly machineId: string;
    readonly chatId: string;
    readonly from?: number;
    readonly tail?: number;
    readonly around?: number;
    readonly ref?: string;
  };
  'chat.unsubscribe': { readonly machineId: string; readonly chatId: string; readonly ref?: string };
  'chat.send': {
    readonly machineId: string;
    readonly chatId: string;
    readonly text: string;
    readonly clientId?: string;
    readonly delivery?: 'queue' | 'steer' | 'interrupt';
  };
  'chat.approve': {
    readonly machineId: string;
    readonly chatId: string;
    readonly approvalId: string;
    readonly optionId?: string;
  };
  'chat.deny': {
    readonly machineId: string;
    readonly chatId: string;
    readonly approvalId: string;
    readonly optionId?: string;
    readonly cancelled?: boolean;
  };
  'chat.answer': {
    readonly machineId: string;
    readonly chatId: string;
    readonly questionId: string;
    readonly answers?: Record<string, string[]>;
    readonly cancelled?: boolean;
  };
  'chat.cancel': { readonly machineId: string; readonly chatId: string };
  'chat.configure': { readonly machineId: string; readonly chatId: string; readonly config: string; readonly value: string };
  'chat.withdraw': { readonly machineId: string; readonly chatId: string; readonly message: string };
  'chat.steer': {
    readonly machineId: string;
    readonly chatId: string;
    readonly message: string;
    readonly delivery?: 'steer' | 'interrupt';
  };
  'chat.compact': { readonly machineId: string; readonly chatId: string; readonly instructions?: string };
  'chat.stopTask': { readonly machineId: string; readonly chatId: string; readonly task: string };
  'chat.close': { readonly machineId: string; readonly chatId: string };
  'chat.archive': { readonly machineId: string; readonly chatId: string };
  'chat.unarchive': { readonly machineId: string; readonly chatId: string };
  'chat.side': { readonly machineId: string; readonly chatId: string; readonly title?: string };
  'terminal.watch': { readonly machineId: string };
  'terminal.unwatch': { readonly machineId: string };
  'terminal.layout': { readonly machineId: string };
  'terminal.list': { readonly machineId: string };
  'terminal.subscribe': {
    readonly machineId: string;
    readonly terminal: string;
    readonly cols?: number;
    readonly rows?: number;
    readonly history?: number;
    readonly sync?: TerminalSync;
    readonly display?: Display;
  };
  'terminal.unsubscribe': { readonly machineId: string; readonly terminal: string; readonly s?: number };
  'terminal.input': { readonly machineId: string; readonly terminal: string; readonly s?: number } & TerminalDataPayload;
  'terminal.answer': { readonly machineId: string; readonly terminal: string; readonly s: number } & TerminalDataPayload;
  'terminal.ack': { readonly machineId: string; readonly terminal: string; readonly s: number; readonly n: number };
  'terminal.facts': { readonly machineId: string; readonly terminal: string; readonly s: number; readonly display: Display };
  'terminal.resize': {
    readonly machineId: string;
    readonly terminal: string;
    readonly cols: number;
    readonly rows: number;
    readonly s?: number;
  };
  'terminal.focus': { readonly machineId: string; readonly terminal: string; readonly focused?: boolean; readonly s?: number };
  'terminal.kill': { readonly machineId: string; readonly terminal: string };
  'push.setTarget': { readonly routingId: string; readonly pushPubkey: string };
  'push.clearTarget': Record<string, never>;
  'push.presence': { readonly foreground: boolean };
  'agents.tail': { readonly machineId: string; readonly s: string; readonly wait?: number };
  'agents.resolve': { readonly machineId: string; readonly kind: string; readonly session: string; readonly cwd?: string };
  'agents.candidates': { readonly machineId: string; readonly terminal: string };
  'agents.choose': { readonly generation: string; readonly machineId: string; readonly terminal: string; readonly session: string };
}

export interface ChatChannelDispatch {
  subscribe(machine: string, chat: string, at: { from?: number; tail?: number; around?: number }, ref?: string): Promise<unknown>;
  unsubscribe(machine: string, chat: string, ref?: string): Promise<unknown>;
  command(machine: string, chat: string, cmd: (id: string) => Record<string, unknown>): Promise<unknown>;
  permissionAnswer(
    machine: string,
    chat: string,
    request: string,
    allow: boolean,
    explicitOptionId?: string,
    cancelled?: boolean,
  ): Record<string, unknown>;
}

export interface TermChannelDispatch {
  ready(m: string, passive?: boolean): Promise<void>;
  unwatch(m: string): Promise<unknown>;
  call(m: string, method: string, params: Record<string, unknown>): Promise<unknown>;
  attach(
    m: string,
    terminal: string,
    cols: number,
    rows: number,
    history: number,
    sync?: TerminalSync,
    display?: Display,
  ): Promise<unknown>;
  facts(s: number, display: Display): Promise<unknown>;
  input(m: string, terminal: string, data: string | Uint8Array, s?: number): Promise<unknown>;
  answer(s: number, bytes: Uint8Array): Promise<unknown>;
  ack(s: number, n: number): void;
  resize(m: string, terminal: string, cols: number, rows: number, s?: number): Promise<unknown>;
  focus(m: string, terminal: string, focused: boolean, s?: number): Promise<unknown>;
  detach(m: string, terminal: string, s?: number): Promise<unknown>;
}

export interface HubOpDispatchContext {
  request(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<unknown>;
  subscribeInbox(): Promise<unknown>;
  chat(): ChatChannelDispatch;
  term(): TermChannelDispatch;
  termIfOpen(): TermChannelDispatch | undefined;
}

type Params = Readonly<Record<string, unknown>>;

export interface MobileOpSpec {
  readonly queue?: MobileQueueKind;
  readonly mutating?: MobileMutatingCategory;
  readonly targetKey?: string;
  readonly summary?: (params: Params) => string;
  readonly dispatch: (ctx: HubOpDispatchContext, params: Params, signal?: AbortSignal) => Promise<unknown>;
}

// ---- Wire parameter validators & payload helpers ----

const DELIVERIES: ReadonlySet<string> = new Set(['queue', 'steer', 'interrupt']);
const LAYOUT_DOCUMENT = 'layout';
/** A transcript's ref of the tail route: <kind>~<session>~<from>[~b]
 * (backend/features/agents/hub.ts parseTailRef, which checks it again). */
const TAIL_REF = /^[a-z][a-z0-9-]{0,31}~[A-Za-z0-9_-]{1,160}~\d{1,16}(?:~b)?$/;
/** The longest a tail waits on the Hub (agentproto TranscriptLimits.maxTailWaitMs). */
const MAX_TAIL_WAIT_MS = 15_000;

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
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new HubOpError('usage', `${key}: an integer ${min}..${max}`);
  }
  return v;
}

const seg = (s: string) => encodeURIComponent(s);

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

/** A terminal's input as an operation carries it: text when it is UTF-8,
 * else its bytes in base64. */
export function terminalPayload(data: string | Uint8Array): TerminalDataPayload {
  if (typeof data === 'string') return { data };
  try {
    return { data: new TextDecoder('utf-8', { fatal: true }).decode(data) };
  } catch {
    let bin = '';
    for (let i = 0; i < data.length; i += 0x8000) bin += String.fromCharCode(...data.subarray(i, i + 0x8000));
    return { bytes: btoa(bin) };
  }
}

/** How a terminal's input reads in the list of actions of unknown outcome:
 * its text with control characters in caret notation (^C, ^[ for Esc). */
export function inputSummary(p: TerminalDataPayload): string {
  if (!('data' in p)) return `⟨${Math.floor((p.bytes.length * 3) / 4)} B⟩`;
  let out = '';
  for (const ch of p.data) {
    const c = ch.codePointAt(0)!;
    out += ch === '\r' || ch === '\n' ? '↵' : c < 0x20 ? `^${String.fromCharCode(c + 64)}` : c === 0x7f ? '^?' : ch;
    if (out.length >= 64) break;
  }
  return out.slice(0, 64);
}

// ---- Declarative spec builders ----

const emptySummary = () => '';

function httpOp(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: (p: Params) => string,
  opts?: {
    readonly queue?: MobileQueueKind;
    readonly mutating?: MobileMutatingCategory;
    readonly targetKey?: string;
    readonly summary?: (p: Params) => string;
    readonly body?: (p: Params) => unknown;
    readonly withSignal?: boolean;
  },
): MobileOpSpec {
  return {
    ...(opts?.queue ? { queue: opts.queue } : {}),
    ...(opts?.mutating ? { mutating: opts.mutating } : {}),
    ...(opts?.targetKey ? { targetKey: opts.targetKey } : {}),
    ...(opts?.summary ? { summary: opts.summary } : {}),
    dispatch: (ctx, p, signal) => ctx.request(method, path(p), opts?.body?.(p), opts?.withSignal ? signal : undefined),
  };
}

type ChatCommandFactory = (id: string, ch: ChatChannelDispatch, m: string, chat: string) => Record<string, unknown>;

function chatCommandOp(
  prepare: (p: Params) => Record<string, unknown> | ChatCommandFactory,
  opts?: {
    readonly mutating?: MobileMutatingCategory;
    readonly targetKey?: string;
    readonly summary?: (p: Params) => string;
  },
): MobileOpSpec {
  return {
    targetKey: opts?.targetKey ?? 'chatId',
    ...(opts?.mutating ? { mutating: opts.mutating } : {}),
    ...(opts?.summary ? { summary: opts.summary } : {}),
    dispatch: (ctx, p) => {
      const m = str(p, 'machineId');
      const chat = str(p, 'chatId');
      const prepared = prepare(p);
      const ch = ctx.chat();
      return ch.command(m, chat, (id) => (typeof prepared === 'function' ? prepared(id, ch, m, chat) : prepared));
    },
  };
}

function chatRouteOp(route: 'close' | 'archive' | 'unarchive'): MobileOpSpec {
  return httpOp('POST', (p) => `/api/m/${seg(str(p, 'machineId'))}/p/chat/${route}?chat=${seg(str(p, 'chatId'))}`, {
    targetKey: 'chatId',
  });
}

function passiveTermCallOp(method: string, params: (p: Params) => Record<string, unknown>, targetKey?: string): MobileOpSpec {
  return {
    ...(targetKey ? { targetKey } : {}),
    dispatch: (ctx, p) => {
      const m = str(p, 'machineId');
      const body = params(p);
      const t = ctx.term();
      return t.ready(m, true).then(() => t.call(m, method, body));
    },
  };
}

function permissionOp(allow: boolean): MobileOpSpec {
  return chatCommandOp(
    (p) => {
      const request = str(p, 'approvalId');
      const explicitOptionId = optStr(p, 'optionId');
      const cancelled = !allow && p.cancelled === true;
      return (_id, ch, m, chat) => ch.permissionAnswer(m, chat, request, allow, explicitOptionId, cancelled);
    },
    { mutating: 'approval', targetKey: 'approvalId', summary: emptySummary },
  );
}

/** Single authoritative registry of all 43 permitted mobile v1 operations. */
const _MOBILE_OP_TABLE = {
  // ---- Hub & machine discovery ----
  'hub.info': httpOp('GET', () => '/api/backend/config'),
  'hub.plugins': httpOp('GET', () => '/api/plugins'),
  'machines.list': httpOp('GET', () => '/api/machines'),

  // ---- Attention inbox ----
  'inbox.list': httpOp('GET', () => '/api/p/chat/states'),
  'inbox.subscribe': {
    dispatch: (ctx) => ctx.subscribeInbox(),
  },
  'inbox.markSeen': httpOp(
    'POST',
    (p) => {
      const seq = optInt(p, 'seq', 1, Number.MAX_SAFE_INTEGER);
      if (seq === undefined) throw new HubOpError('usage', 'seq: the chat sequence number seen');
      return `/api/m/${seg(str(p, 'machineId'))}/p/chat/seen?chat=${seg(str(p, 'chatId'))}&seq=${seq}`;
    },
    { targetKey: 'chatId' },
  ),

  // ---- Chat read, subscriptions, commands & lifecycle ----
  'chat.list': httpOp('GET', (p) => `/api/m/${seg(str(p, 'machineId'))}/p/chat/chats`),
  'chat.read': httpOp(
    'GET',
    (p) => {
      const before = optInt(p, 'before', 1, Number.MAX_SAFE_INTEGER);
      const after = before === undefined ? (optInt(p, 'after', 0, Number.MAX_SAFE_INTEGER) ?? 0) : undefined;
      const limit = optInt(p, 'limit', 1, 10_000);
      const q = before !== undefined ? `before=${before}` : `after=${after}`;
      return `/api/m/${seg(str(p, 'machineId'))}/p/chat/events?chat=${seg(str(p, 'chatId'))}&${q}${limit !== undefined ? `&limit=${limit}` : ''}`;
    },
    { targetKey: 'chatId' },
  ),
  'chat.subscribe': {
    targetKey: 'chatId',
    dispatch: (ctx, p) => {
      const m = str(p, 'machineId');
      const chat = str(p, 'chatId');
      const ref = optStr(p, 'ref');
      const at = {
        from: optInt(p, 'from', 0, Number.MAX_SAFE_INTEGER) ?? 0,
        tail: optInt(p, 'tail', 1, 1000),
        around: optInt(p, 'around', 1, Number.MAX_SAFE_INTEGER),
      };
      return ref ? ctx.chat().subscribe(m, chat, at, ref) : ctx.chat().subscribe(m, chat, at);
    },
  },
  'chat.unsubscribe': {
    targetKey: 'chatId',
    dispatch: (ctx, p) => {
      const m = str(p, 'machineId');
      const chat = str(p, 'chatId');
      const ref = optStr(p, 'ref');
      return ref ? ctx.chat().unsubscribe(m, chat, ref) : ctx.chat().unsubscribe(m, chat);
    },
  },
  'chat.send': chatCommandOp(
    (p) => {
      const text = str(p, 'text');
      const clientId = optStr(p, 'clientId');
      const delivery = optStr(p, 'delivery');
      if (delivery !== undefined && !DELIVERIES.has(delivery)) throw new HubOpError('usage', 'delivery: queue, steer or interrupt');
      return (id) => ({
        op: 'prompt',
        content: [{ type: 'text', text }],
        clientId: clientId ?? id,
        ...(delivery ? { delivery } : {}),
      });
    },
    {
      mutating: 'chat',
      summary: (p) => (typeof p.text === 'string' ? p.text.slice(0, 80) : ''),
    },
  ),
  'chat.approve': permissionOp(true),
  'chat.deny': permissionOp(false),
  'chat.answer': chatCommandOp(
    (p) => {
      const request = str(p, 'questionId');
      const cancelled = p.cancelled === true;
      const rawAnswers = p.answers;
      if (!cancelled && (!rawAnswers || typeof rawAnswers !== 'object' || Array.isArray(rawAnswers))) {
        throw new HubOpError('usage', 'answers: a map of question id to selected answers');
      }
      return cancelled ? { op: 'answer', request, cancelled: true } : { op: 'answer', request, answers: rawAnswers };
    },
    { mutating: 'approval', targetKey: 'questionId', summary: emptySummary },
  ),
  'chat.cancel': chatCommandOp(() => ({ op: 'cancel' })),
  'chat.configure': chatCommandOp((p) => ({ op: 'set_config', config: str(p, 'config'), value: str(p, 'value') })),
  'chat.withdraw': chatCommandOp((p) => ({ op: 'cancel_queued', message: str(p, 'message') })),
  'chat.steer': chatCommandOp((p) => {
    const message = str(p, 'message');
    const delivery = optStr(p, 'delivery') ?? 'steer';
    if (delivery !== 'steer' && delivery !== 'interrupt') throw new HubOpError('usage', 'delivery: steer or interrupt');
    return { op: 'steer_queued', message, delivery };
  }),
  'chat.compact': chatCommandOp((p) => {
    const instructions = optStr(p, 'instructions');
    return { op: 'compact', ...(instructions ? { instructions } : {}) };
  }),
  'chat.stopTask': chatCommandOp((p) => ({ op: 'stop_task', task: str(p, 'task') })),
  'chat.close': chatRouteOp('close'),
  'chat.archive': chatRouteOp('archive'),
  'chat.unarchive': chatRouteOp('unarchive'),
  'chat.side': httpOp('POST', (p) => `/api/m/${seg(str(p, 'machineId'))}/p/chat/fork`, {
    targetKey: 'chatId',
    summary: (p) => (typeof p.title === 'string' ? p.title : ''),
    body: (p) => {
      const title = optStr(p, 'title');
      return { chat: str(p, 'chatId'), side: true, ...(title ? { title } : {}) };
    },
  }),

  // ---- Terminal watch, layout, stream & lifecycle ----
  'terminal.watch': {
    dispatch: (ctx, p) => {
      const m = str(p, 'machineId');
      return ctx
        .term()
        .ready(m, true)
        .then(() => ({ watching: true }));
    },
  },
  'terminal.unwatch': {
    dispatch: (ctx, p) => {
      const m = str(p, 'machineId');
      return ctx.termIfOpen()?.unwatch(m) ?? Promise.resolve({});
    },
  },
  'terminal.layout': passiveTermCallOp('doc.get', () => ({ name: LAYOUT_DOCUMENT })),
  'terminal.list': passiveTermCallOp('terminal.list', () => ({})),
  'terminal.subscribe': {
    targetKey: 'terminal',
    dispatch: (ctx, p) => {
      // 0 × 0: a view that leaves the terminal's size as it is.
      const m = str(p, 'machineId');
      const term = str(p, 'terminal');
      const cols = optInt(p, 'cols', 0, 1000) ?? 80;
      const rows = optInt(p, 'rows', 0, 1000) ?? 24;
      const history = optInt(p, 'history', 0, 5000) ?? 0;
      if ((cols === 0) !== (rows === 0)) throw new HubOpError('usage', 'cols and rows: both 0, or both a size');
      const sync = p.sync;
      if (sync !== undefined && !isTerminalSync(sync)) throw new HubOpError('usage', 'invalid terminal cursor');
      const display = parseDisplay(p.display);
      if (display === undefined) throw new HubOpError('usage', 'invalid terminal display');
      return ctx.term().attach(m, term, cols, rows, history, sync, display ?? undefined);
    },
  },
  'terminal.unsubscribe': {
    queue: 'terminal',
    targetKey: 'terminal',
    dispatch: (ctx, p) => {
      const m = str(p, 'machineId');
      const term = str(p, 'terminal');
      const s = optInt(p, 's', 0, 0xffff_ffff);
      return ctx.term().detach(m, term, s);
    },
  },
  'terminal.input': {
    queue: 'terminal',
    mutating: 'terminal',
    targetKey: 'terminal',
    summary: (p) =>
      typeof p.data === 'string' ? inputSummary({ data: p.data }) : typeof p.bytes === 'string' ? inputSummary({ bytes: p.bytes }) : '',
    dispatch: (ctx, p) => {
      const m = str(p, 'machineId');
      const term = str(p, 'terminal');
      const data = inputBytes(p);
      const s = optInt(p, 's', 0, 0xffff_ffff);
      return ctx.term().input(m, term, data, s);
    },
  },
  'terminal.answer': {
    queue: 'terminal',
    targetKey: 'terminal',
    dispatch: (ctx, p) => {
      str(p, 'machineId');
      str(p, 'terminal');
      const s = optInt(p, 's', 0, 0xffff_ffff);
      if (s === undefined) throw new HubOpError('usage', 's: the stream');
      const data = inputBytes(p);
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
      return ctx.termIfOpen()?.answer(s, bytes) ?? Promise.resolve({});
    },
  },
  'terminal.ack': {
    queue: 'terminal',
    targetKey: 'terminal',
    dispatch: (ctx, p) => {
      str(p, 'machineId');
      str(p, 'terminal');
      const s = optInt(p, 's', 0, 0xffff_ffff);
      const n = optInt(p, 'n', 1, Number.MAX_SAFE_INTEGER);
      if (s === undefined || n === undefined) throw new HubOpError('usage', 's and n: the stream and the bytes drawn');
      ctx.termIfOpen()?.ack(s, n);
      return Promise.resolve({});
    },
  },
  'terminal.facts': {
    queue: 'terminal',
    targetKey: 'terminal',
    dispatch: (ctx, p) => {
      str(p, 'machineId');
      str(p, 'terminal');
      const s = optInt(p, 's', 0, 0xffff_ffff);
      const display = parseDisplay(p.display);
      if (s === undefined || !display) throw new HubOpError('usage', 's and display');
      return ctx.termIfOpen()?.facts(s, display) ?? Promise.resolve({});
    },
  },
  'terminal.resize': {
    queue: 'terminal',
    targetKey: 'terminal',
    dispatch: (ctx, p) => {
      const m = str(p, 'machineId');
      const term = str(p, 'terminal');
      const cols = optInt(p, 'cols', 1, 1000);
      const rows = optInt(p, 'rows', 1, 1000);
      if (cols === undefined || rows === undefined) throw new HubOpError('usage', 'cols and rows');
      const s = optInt(p, 's', 0, 0xffff_ffff);
      return ctx.term().resize(m, term, cols, rows, s);
    },
  },
  'terminal.focus': {
    targetKey: 'terminal',
    dispatch: (ctx, p) => {
      const m = str(p, 'machineId');
      const term = str(p, 'terminal');
      const s = optInt(p, 's', 0, 0xffff_ffff);
      return ctx.term().focus(m, term, p.focused !== false, s);
    },
  },
  'terminal.kill': passiveTermCallOp('terminal.kill', (p) => ({ terminal: str(p, 'terminal') }), 'terminal'),

  // ---- Phone push target & foreground presence ----
  'push.setTarget': httpOp('PUT', () => '/api/push/target', {
    body: (p) => ({ routingId: str(p, 'routingId'), pushPubkey: str(p, 'pushPubkey') }),
  }),
  'push.clearTarget': httpOp('DELETE', () => '/api/push/target'),
  'push.presence': httpOp('PUT', () => '/api/push/presence', {
    body: (p) => {
      if (typeof p.foreground !== 'boolean') throw new HubOpError('usage', 'foreground: a boolean');
      return { foreground: p.foreground };
    },
  }),

  // ---- Coding agent transcripts & session picker ----
  'agents.tail': httpOp(
    'GET',
    (p) => {
      const s = str(p, 's');
      if (!TAIL_REF.test(s)) throw new HubOpError('usage', 's: <kind>~<session>~<from>[~b]');
      const wait = optInt(p, 'wait', 0, MAX_TAIL_WAIT_MS) ?? 0;
      const q = new URLSearchParams({ s, ...(wait > 0 ? { wait: String(wait) } : {}) });
      return `/api/m/${seg(str(p, 'machineId'))}/p/agents/tail?${q}`;
    },
    { queue: 'poll', targetKey: 'machineId', withSignal: true },
  ),
  'agents.resolve': httpOp(
    'GET',
    (p) => {
      const q = new URLSearchParams({ kind: str(p, 'kind'), session: str(p, 'session') });
      const cwd = optStr(p, 'cwd');
      if (cwd !== undefined) q.set('cwd', cwd);
      return `/api/m/${seg(str(p, 'machineId'))}/p/agents/resolve?${q}`;
    },
    { targetKey: 'session', withSignal: true },
  ),
  'agents.candidates': httpOp(
    'GET',
    (p) => {
      const q = new URLSearchParams({ terminal: str(p, 'terminal') });
      return `/api/m/${seg(str(p, 'machineId'))}/p/agents/candidates?${q}`;
    },
    { targetKey: 'terminal', withSignal: true },
  ),
  'agents.choose': httpOp('POST', (p) => `/api/m/${seg(str(p, 'machineId'))}/p/agents/choose`, {
    mutating: 'session',
    targetKey: 'terminal',
    summary: emptySummary,
    body: (p) => {
      const session = p.session;
      if (typeof session !== 'string') throw new HubOpError('usage', 'session: a session id, or "" for none');
      return { terminal: str(p, 'terminal'), session, generation: str(p, 'generation') };
    },
  }),
} satisfies Record<keyof MobileOpParams, MobileOpSpec>;

export type MobileOpName = keyof typeof _MOBILE_OP_TABLE;
export const MOBILE_OP_TABLE: Readonly<Record<MobileOpName, MobileOpSpec>> = _MOBILE_OP_TABLE;
export function isMobileOp(op: string): op is MobileOpName {
  return Object.hasOwn(MOBILE_OP_TABLE, op);
}
export function queueKindOf(op: MobileOpName): MobileQueueKind {
  return MOBILE_OP_TABLE[op].queue ?? 'control';
}

/** Operations whose parameter object may be omitted (accepts `{}`). */
export type EmptyParamOp = {
  [K in MobileOpName]: Record<string, never> extends MobileOpParams[K] ? K : never;
}[MobileOpName];

// Compile-time bijection guard: every MobileOpParams key is in MOBILE_OP_TABLE and vice versa.
type _ExactOpsDiff = Exclude<keyof MobileOpParams, MobileOpName> | Exclude<MobileOpName, keyof MobileOpParams>;
const _assertExactOps: [_ExactOpsDiff] extends [never] ? true : never = true;
void _assertExactOps;

export function hasResendPayload(item: UncertainActionRecord): boolean {
  return inferUncertainOp(item) !== undefined;
}

/** Only a complete, unambiguous review can authorize a retry. Never
 * infer approval from a missing decision on a legacy or damaged row. */
export function inferUncertainOp(item: UncertainActionRecord): MobileOpName | undefined {
  const p = item.payload;
  if (item.reviewOnly || !p) return;
  if (item.kind === 'chat') return typeof p.text === 'string' ? 'chat.send' : undefined;
  if (item.kind === 'terminal') return typeof p.data === 'string' || typeof p.bytes === 'string' ? 'terminal.input' : undefined;
  if (item.kind === 'session') return typeof p.session === 'string' ? 'agents.choose' : undefined;
  if (item.kind !== 'approval') return;
  if (typeof p.questionId === 'string' && p.questionId && p.approvalId === undefined && p.decision === undefined) {
    if (p.cancelled === true || (p.answers && typeof p.answers === 'object' && !Array.isArray(p.answers))) return 'chat.answer';
    return;
  }
  if (p.questionId !== undefined || typeof p.approvalId !== 'string' || !p.approvalId) return;
  if (p.decision === 'deny') return 'chat.deny';
  if (p.decision === 'approve' && !p.cancelled) return 'chat.approve';
}
