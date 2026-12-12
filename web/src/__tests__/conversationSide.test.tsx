// @vitest-environment jsdom
//
// Side chats (`/btw`, `/side`) in the composer: the view's own commands
// where the conversation has side chats, with why none can start (no reply
// yet, an agent that forks no session); a question opened beside a turn
// that runs, never queued and never a message of the chat; text only; the
// draft kept until the side chat has the question; without side chats
// `/btw` is a message as any other.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { clearDrafts } from '../conversation/Composer';
import { parseSide } from '../conversation/composer/mentions';
import { Conversation } from '../conversation/Conversation';
import { clearInputHistory } from '../conversation/inputHistory';
import type { ChatEvent, ContentBlock, SourceEvent } from '../conversation/model';
import type { ChatSource, Delivery } from '../conversation/source';
import { setLocale, t } from '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeSource implements ChatSource {
  events: SourceEvent[] = [];
  subs = new Set<(ev: SourceEvent) => void>();
  send = vi.fn(async (_content: ContentBlock[], _clientId: string, _delivery?: Delivery) => {});
  cancel = vi.fn(async () => {});
  respond = vi.fn(async () => {});
  answer = vi.fn(async () => {});
  setConfig = vi.fn(async () => {});
  cancelQueued = vi.fn(async () => {});
  compact = vi.fn(async () => {});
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

let seq = 0;
const next = () => ++seq;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  clearDrafts();
  clearInputHistory();
  setLocale('en');
  seq = 0;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  clearDrafts();
});

const q = <E extends Element = HTMLElement>(sel: string) => document.body.querySelector<E>(sel as never) as E | null;
const qa = <E extends Element = HTMLElement>(sel: string) => Array.from(document.body.querySelectorAll<E>(sel as never)) as E[];
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
type OnSide = (question: string) => Promise<void>;
async function show(source: ChatSource, onSideChat?: OnSide, viewOnly?: boolean) {
  await act(async () => root.render(createElement(Conversation, { source, kind: 'claude', onSideChat, viewOnly })));
  await settle();
}
async function emit(source: FakeSource, ...evs: SourceEvent[]) {
  await act(async () => source.emit(...evs));
  await settle();
}
const field = () => q<HTMLTextAreaElement>('textarea')!;
async function type(value: string) {
  await act(async () => {
    const ta = field();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, value);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle();
}
async function enter() {
  await act(async () => void field().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' })));
  await settle();
}
const rows = () =>
  qa('[role="option"]').map((o) => [o.querySelector('.picker-label')?.textContent, o.querySelector('.picker-description')?.textContent]);
const info = (chat: Record<string, unknown>): ChatEvent => ({ seq: next(), t: 'info', chat: { state: 'idle', ...chat } });
const capsOf = (c: Record<string, boolean>) => ({
  images: true,
  compact: false,
  queue: true,
  plan: false,
  questions: false,
  effort: false,
  model: false,
  cancelQueued: false,
  ...c,
});
const user = (text: string): ChatEvent => ({ seq: next(), t: 'user', content: [{ type: 'text', text }] }) as ChatEvent;
const reply = (text: string): ChatEvent[] => [
  { seq: next(), t: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } as ChatEvent,
  { seq: next(), t: 'turn', stopReason: 'end_turn' } as ChatEvent,
];
const alertText = () => q('.conv-banner[role="alert"], .conv-failed, [role="alert"]')?.textContent ?? '';

describe('parseSide', () => {
  it('reads /btw and /side, with and without a question', () => {
    expect(parseSide('/btw why?')).toEqual({ question: 'why?' });
    expect(parseSide('  /SIDE  two\nlines ')).toEqual({ question: 'two\nlines' });
    expect(parseSide('/btw')).toEqual({ question: '' });
    expect(parseSide('/btwx')).toBeUndefined();
    expect(parseSide('say /btw')).toBeUndefined();
  });
});

describe('a side chat from the composer', () => {
  it('is offered first among the commands, and says why there is none before the first reply', async () => {
    const src = new FakeSource();
    const onSide = vi.fn<OnSide>(async () => {});
    src.emit(info({ capabilities: capsOf({ fork: true }), commands: [{ name: 'review', description: 'Review' }] }));
    await show(src, onSide);
    await type('/');
    expect(rows().slice(0, 3)).toEqual([
      ['/btw', t('conversation.side.noReply')],
      ['/side', t('conversation.side.noReply')],
      ['/review', 'Review'],
    ]);
    await type('/btw why?');
    expect(q('.conv-side-pill')).toBeNull();
    await enter();
    expect(onSide).not.toHaveBeenCalled();
    expect(src.send).not.toHaveBeenCalled();
    expect(alertText()).toContain(t('conversation.side.noReply'));
    expect(field().value).toBe('/btw why?');

    // After the first reply the rows say what the command does.
    await emit(src, user('hello'), ...reply('hi'));
    await type('/');
    expect(rows()[0]).toEqual(['/btw', t('conversation.command.side')]);
  });

  it('opens beside a turn that runs, is never queued, and keeps the draft until the side chat has the question', async () => {
    const src = new FakeSource();
    let done!: () => void;
    let fail!: (e: unknown) => void;
    const onSide = vi.fn<OnSide>(
      () =>
        new Promise<void>((res, rej) => {
          done = res;
          fail = rej;
        }),
    );
    src.emit(info({ capabilities: capsOf({ fork: true }) }), user('hello'), ...reply('hi'), user('go on'));
    src.emit(info({ state: 'working', capabilities: capsOf({ fork: true }) }));
    await show(src, onSide);
    await type('/btw what does X do?');
    expect(q('.conv-side-pill')?.textContent).toContain(t('conversation.side.pill'));
    await enter();
    expect(onSide).toHaveBeenCalledTimes(1);
    expect(onSide).toHaveBeenCalledWith('what does X do?');
    expect(src.send).not.toHaveBeenCalled();
    expect(field().value).toBe('/btw what does X do?');
    // Pending: a second Enter opens no second one.
    await enter();
    expect(onSide).toHaveBeenCalledTimes(1);

    // Refused: the draft stays and the reason shows.
    await act(async () => fail({ code: 'busy' }));
    await settle();
    expect(field().value).toBe('/btw what does X do?');
    expect(alertText()).not.toBe('');

    // Sent again and taken: the draft clears; nothing went to the chat.
    await enter();
    expect(onSide).toHaveBeenCalledTimes(2);
    await act(async () => done());
    await settle();
    expect(field().value).toBe('');
    expect(src.send).not.toHaveBeenCalled();
    expect(q('.conv-side-pill')).toBeNull();
  });

  it('opens empty with no question', async () => {
    const src = new FakeSource();
    const onSide = vi.fn<OnSide>(async () => {});
    src.emit(info({ capabilities: capsOf({ fork: true }) }), user('hello'), ...reply('hi'));
    await show(src, onSide);
    // Enter on the open menu's row only completes the command.
    await type('/side');
    await enter();
    expect(field().value).toBe('/side ');
    expect(onSide).not.toHaveBeenCalled();
    await enter();
    expect(onSide).toHaveBeenCalledWith('');
    expect(field().value).toBe('');
  });

  it('is unavailable, with the reason, for an agent that forks no session', async () => {
    const src = new FakeSource();
    const onSide = vi.fn<OnSide>(async () => {});
    src.emit(info({ capabilities: capsOf({ fork: false }) }), user('hello'), ...reply('hi'));
    await show(src, onSide);
    const why = t('conversation.side.unsupported', { agent: 'Claude Code' });
    await type('/');
    expect(rows().slice(0, 2)).toEqual([
      ['/btw', why],
      ['/side', why],
    ]);
    await type('/btw why?');
    await enter();
    expect(onSide).not.toHaveBeenCalled();
    expect(src.send).not.toHaveBeenCalled();
    expect(alertText()).toContain(why);
    expect(field().value).toBe('/btw why?');
  });

  it('leaves /btw to an agent that has a command of that name and forks no session', async () => {
    const src = new FakeSource();
    const onSide = vi.fn<OnSide>(async () => {});
    src.emit(
      info({ capabilities: capsOf({ fork: false }), commands: [{ name: 'btw', description: 'The agent’s own' }] }),
      user('hello'),
      ...reply('hi'),
    );
    await show(src, onSide);
    await type('/');
    expect(rows()).toEqual([['/btw', 'The agent’s own']]);
    await type('/btw why?');
    await enter();
    expect(onSide).not.toHaveBeenCalled();
    expect(src.send).toHaveBeenCalledTimes(1);
    expect(src.send.mock.calls[0]![0]).toEqual([{ type: 'text', text: '/btw why?' }]);
  });

  it('is a message as any other where the conversation has no side chats, and absent from a read-only one', async () => {
    const src = new FakeSource();
    src.emit(info({ capabilities: capsOf({ fork: true }) }), user('hello'), ...reply('hi'));
    await show(src);
    await type('/');
    expect(rows().some((r) => r[0] === '/btw')).toBe(false);
    await type('/btw why?');
    await enter();
    expect(src.send).toHaveBeenCalledTimes(1);

    const onSide = vi.fn<OnSide>(async () => {});
    await show(src, onSide, true);
    expect(q('.conv-side-pill')).toBeNull();
    expect(onSide).not.toHaveBeenCalled();
  });
});
