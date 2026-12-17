import { beforeEach, vi } from 'vitest';
import type { ChatEvent, SessionUpdate, SourceEvent } from '@workspace/conversation/model';
import type { ChatSource } from '@workspace/conversation/source';

export class FakeSource implements ChatSource {
  constructor(
    public id?: string,
    public m?: string,
  ) {}
  steerQueued?: ChatSource['steerQueued'];
  suggestFiles?: ChatSource['suggestFiles'];
  rewind?: ChatSource['rewind'];
  trust?: ChatSource['trust'];
  untrust?: ChatSource['untrust'];
  viewOnly?: boolean;
  events: SourceEvent[] = [];
  subs = new Set<(ev: SourceEvent) => void>();
  send = vi.fn<ChatSource['send']>(async () => {});
  cancel = vi.fn<ChatSource['cancel']>(async () => {});
  respond = vi.fn<ChatSource['respond']>(async () => {});
  answer = vi.fn<ChatSource['answer']>(async () => {});
  setConfig = vi.fn<ChatSource['setConfig']>(async () => {});
  cancelQueued = vi.fn<ChatSource['cancelQueued']>(async () => {});
  compact = vi.fn<ChatSource['compact']>(async () => {});
  subscribe(fn: (ev: SourceEvent) => void) {
    this.subs.add(fn);
    for (const ev of this.events) fn(ev);
    return () => void this.subs.delete(fn);
  }
  emit(...evs: SourceEvent[]) {
    for (const ev of evs) {
      this.events.push(ev);
      for (const fn of this.subs) fn(ev);
    }
  }
}

// Leave room for a page of earlier history or a reset before the next event.
let seq = 0;
beforeEach(() => {
  seq = 0;
});
export const next = () => (seq += 256);
export const text = (text: string) => ({ type: 'text' as const, text });
export const info = (chat: Record<string, unknown> = {}): ChatEvent => ({ seq: next(), t: 'info', chat: { state: 'idle', ...chat } });
export const state = (state: string): ChatEvent => ({ seq: next(), t: 'state', state });
export const prompt = (s: string, clientId?: string): ChatEvent => ({ seq: next(), t: 'user', content: [text(s)], clientId });
export const notice = (method: string, params?: unknown): ChatEvent => ({ seq: next(), t: 'notice', method, params });
export const update = (update: SessionUpdate, extra: Pick<ChatEvent, 'item' | 'parent'> = {}): ChatEvent => ({
  seq: next(),
  t: 'update',
  update,
  ...extra,
});
export const say = (s: string, messageId?: string) => update({ sessionUpdate: 'agent_message_chunk', content: text(s), messageId });
export const call = (fields: Record<string, unknown>, extra?: Pick<ChatEvent, 'item' | 'parent'>) =>
  update({ sessionUpdate: 'tool_call', ...fields }, extra);
export const callUpdate = (fields: Record<string, unknown>) => update({ sessionUpdate: 'tool_call_update', ...fields });

export const sourceError = (code: string) => Object.assign(new Error(code), { code });

export function pendingReply() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}
