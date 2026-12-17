// @vitest-environment jsdom
//
// Side chats (`/btw`, `/side`) in the composer: the view's own commands
// where the conversation has side chats, with why none can start (no reply
// yet, an agent that forks no session); a question opened beside a turn
// that runs, never queued and never a message of the chat; text only; the
// draft kept until the side chat has the question; without side chats
// `/btw` is a message as any other.

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { FakeSource, info, next, pendingReply, prompt, say, text } from '@workspace/conversation/testing/fakeSource';
import { emit, field, key, q, qa, settle, show, type as typeText, useConversation } from './conversationFixture';
import { clearDrafts } from '@workspace/session-views/conversation/Composer';
import { parseSide } from '@workspace/session-views/conversation/composer/mentions';
import { clearInputHistory } from '@workspace/conversation/inputHistory';
import { NO_CAPABILITIES } from '@workspace/conversation/model';
import { setLocale } from '@workspace/ui/kit';
import { t } from '@workspace/session-i18n';

beforeEach(() => {
  clearDrafts();
  clearInputHistory();
  setLocale('en');
});
afterEach(() => clearDrafts());
useConversation({ portals: true });

type OnSide = (question: string) => Promise<void>;
async function type(value: string) {
  await typeText(value);
  await settle();
}
const rows = () =>
  qa('[role="option"]').map((o) => [o.querySelector('.picker-label')?.textContent, o.querySelector('.picker-description')?.textContent]);
const caps = (fork: boolean) => ({ ...NO_CAPABILITIES, images: true, queue: true, fork });
const firstTurn = () => [prompt('hello'), say('hi'), { seq: next(), t: 'turn' as const, stopReason: 'end_turn' }];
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
    src.emit(info({ capabilities: caps(true), commands: [{ name: 'review', description: 'Review' }] }));
    await show(src, { onSideChat: onSide });
    await type('/');
    expect(rows().slice(0, 3)).toEqual([
      ['/btw', t('conversation.side.noReply')],
      ['/side', t('conversation.side.noReply')],
      ['/review', 'Review'],
    ]);
    await type('/btw why?');
    expect(q('.conv-side-pill')).toBeNull();
    await key();
    expect(onSide).not.toHaveBeenCalled();
    expect(src.send).not.toHaveBeenCalled();
    expect(alertText()).toContain(t('conversation.side.noReply'));
    expect(field().value).toBe('/btw why?');

    // After the first reply the rows say what the command does.
    await emit(src, ...firstTurn());
    await type('/');
    expect(rows()[0]).toEqual(['/btw', t('conversation.command.side')]);
  });

  it('opens beside a turn that runs, is never queued, and keeps the draft until the side chat has the question', async () => {
    const src = new FakeSource();
    const first = pendingReply();
    const retry = pendingReply();
    const onSide = vi.fn<OnSide>().mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise);
    src.emit(info({ capabilities: caps(true) }), ...firstTurn(), prompt('go on'));
    src.emit(info({ state: 'working', capabilities: caps(true) }));
    await show(src, { onSideChat: onSide });
    await type('/btw what does X do?');
    expect(q('.conv-side-pill')?.textContent).toContain(t('conversation.side.pill'));
    await key();
    expect(onSide).toHaveBeenCalledTimes(1);
    expect(onSide).toHaveBeenCalledWith('what does X do?');
    expect(src.send).not.toHaveBeenCalled();
    expect(field().value).toBe('/btw what does X do?');
    // Pending: a second Enter opens no second one.
    await key();
    expect(onSide).toHaveBeenCalledTimes(1);

    // Refused: the draft stays and the reason shows.
    await act(async () => first.reject({ code: 'busy' }));
    await settle();
    expect(field().value).toBe('/btw what does X do?');
    expect(alertText()).not.toBe('');

    // Sent again and taken: the draft clears; nothing went to the chat.
    await key();
    expect(onSide).toHaveBeenCalledTimes(2);
    await act(async () => retry.resolve());
    await settle();
    expect(field().value).toBe('');
    expect(src.send).not.toHaveBeenCalled();
    expect(q('.conv-side-pill')).toBeNull();
  });

  it('opens empty with no question', async () => {
    const src = new FakeSource();
    const onSide = vi.fn<OnSide>(async () => {});
    src.emit(info({ capabilities: caps(true) }), ...firstTurn());
    await show(src, { onSideChat: onSide });
    // Enter on the open menu's row only completes the command.
    await type('/side');
    await key();
    expect(field().value).toBe('/side ');
    expect(onSide).not.toHaveBeenCalled();
    await key();
    expect(onSide).toHaveBeenCalledWith('');
    expect(field().value).toBe('');
  });

  it('is unavailable, with the reason, for an agent that forks no session', async () => {
    const src = new FakeSource();
    const onSide = vi.fn<OnSide>(async () => {});
    src.emit(info({ capabilities: caps(false) }), ...firstTurn());
    await show(src, { onSideChat: onSide });
    const why = t('conversation.side.unsupported', { agent: 'Claude Code' });
    await type('/');
    expect(rows().slice(0, 2)).toEqual([
      ['/btw', why],
      ['/side', why],
    ]);
    await type('/btw why?');
    await key();
    expect(onSide).not.toHaveBeenCalled();
    expect(src.send).not.toHaveBeenCalled();
    expect(alertText()).toContain(why);
    expect(field().value).toBe('/btw why?');
  });

  it('leaves /btw to an agent that has a command of that name and forks no session', async () => {
    const src = new FakeSource();
    const onSide = vi.fn<OnSide>(async () => {});
    src.emit(info({ capabilities: caps(false), commands: [{ name: 'btw', description: 'The agent’s own' }] }), ...firstTurn());
    await show(src, { onSideChat: onSide });
    await type('/');
    expect(rows()).toEqual([['/btw', 'The agent’s own']]);
    await type('/btw why?');
    await key();
    expect(onSide).not.toHaveBeenCalled();
    expect(src.send).toHaveBeenCalledTimes(1);
    expect(src.send.mock.calls[0]![0]).toEqual([text('/btw why?')]);
  });

  it('is a message as any other where the conversation has no side chats, and absent from a read-only one', async () => {
    const src = new FakeSource();
    src.emit(info({ capabilities: caps(true) }), ...firstTurn());
    await show(src);
    await type('/');
    expect(rows().some((r) => r[0] === '/btw')).toBe(false);
    await type('/btw why?');
    await key();
    expect(src.send).toHaveBeenCalledTimes(1);

    const onSide = vi.fn<OnSide>(async () => {});
    await show(src, { onSideChat: onSide, viewOnly: true });
    expect(q('.conv-side-pill')).toBeNull();
    expect(onSide).not.toHaveBeenCalled();
  });
});
