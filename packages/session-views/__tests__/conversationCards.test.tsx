// @vitest-environment jsdom
//
// The cards with which the user answers the agent: a permission of each
// kind (a command with its directory and reason, files with their diff, a
// tool with its input), answered here (also with number keys), elsewhere
// (another window, or before a reload: only this page's answers are the
// user's own), or cancelled with the turn; one of an ended turn or a read-only
// view that cannot be answered; a plan approved to go on in a mode or
// planned on; questions with single and multiple choices, the user's own
// words, a secret, previews, answered or skipped; the banner that shows
// the card that waits; and a subagent's call with its items nested.

import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { CHAT_NOTICES, type ChatEvent } from '@workspace/conversation/model';
import {
  call,
  callUpdate,
  FakeSource,
  info,
  next,
  notice,
  pendingReply,
  say,
  sourceError,
  state,
  text,
  update,
} from '@workspace/conversation/testing/fakeSource';
import { click, emit, host, key, q, qa, settle, show, showEvents, type, unmount, until, useConversation } from './conversationFixture';
import { APP_SLUG } from '@workspace/client-core/brand';
import { t } from '@workspace/session-i18n';
import { tooltipText } from '@workspace/ui/testing';

useConversation();

const buttons = (card: Element) => qa<HTMLButtonElement>('.ui-request-buttons button', card);
const labels = (card: Element) => buttons(card).map((b) => b.textContent);
const card = (request: string) => q(`.conv-ask[data-request="${request}"]`)!;

const outcome = (id: string) => q('.ui-request-outcome', card(id))?.textContent;
const HOST_OPTIONS = [
  { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
  { optionId: 'allow_session', name: 'Allow for session', kind: 'allow_always' },
  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
] as const;
const permission = (id: string, extra: Partial<ChatEvent> = { kind: 'command' }): ChatEvent => ({
  seq: next(),
  t: 'permission',
  id,
  options: [...HOST_OPTIONS],
  ...extra,
});
const done = (id: string, optionId: string | undefined, by = 'user'): ChatEvent => ({
  seq: next(),
  t: 'permission_done',
  id,
  outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' },
  by,
});
const answered = (id: string, answers?: ChatEvent['answers'], by = 'user'): ChatEvent => ({
  seq: next(),
  t: 'question_done',
  id,
  answers,
  by,
});

const plan = (id: string, plan = 'Do it'): ChatEvent =>
  permission(id, {
    kind: 'plan',
    toolCall: { toolCallId: 'x', title: 'Plan', kind: 'switch_mode', rawInput: { plan } },
    options: [
      { optionId: 'plan:default', name: 'Approve', kind: 'allow_once' },
      { optionId: 'plan:acceptEdits', name: 'Approve, edits', kind: 'allow_once' },
      { optionId: 'reject_once', name: 'Keep planning', kind: 'reject_once' },
    ],
  });

describe('a permission', () => {
  it('to run a command shows it, its directory and reason, and takes the answer chosen', async () => {
    const s = await showEvents(
      state('working'),
      permission('p1', {
        kind: 'command',
        toolCall: { toolCallId: 'b1', title: 'List the files', kind: 'execute', rawInput: { command: 'ls -la /tmp', cwd: '/home/u/p' } },
      }),
    );
    const c = card('p1');
    expect(c.dataset.state).toBe('waiting');
    expect(q('.ui-request-title', c)?.textContent).toBe(t('conversation.ask.command', { agent: 'Claude Code' }));
    expect(q('.conv-ask-command', c)?.textContent).toBe('ls -la /tmp');
    expect(q('.conv-ask-reason', c)?.textContent).toBe('List the files');
    expect(c.textContent).toContain(t('conversation.ask.inDirectory', { cwd: '/home/u/p' }));
    // As every request card: the refusal first, the grant last; the keys
    // keep the agent's order of its options.
    expect(labels(c)).toEqual([t('conversation.ask.reject'), t('conversation.ask.allowSession'), t('conversation.ask.allowOnce')]);
    expect(buttons(c)[2].className).toContain('primary');
    expect(buttons(c).map((b) => b.getAttribute('aria-keyshortcuts'))).toEqual(['3', '2', '1']);
    expect(c.querySelector('.ui-request')!.getAttribute('role')).toBe('group');
    await click(buttons(c)[1]);
    expect(s.respond).toHaveBeenCalledWith('p1', { option: 'allow_session' });
    await emit(s, done('p1', 'allow_session'));
    expect(c.dataset.state).toBe('done');
    expect(buttons(c)).toHaveLength(0);
    expect(q('.ui-request-outcome', c)?.textContent).toBe(t('conversation.ask.youChose', { option: t('conversation.ask.allowSession') }));
  });

  it('answered not by this page says only that it was answered; one cancelled with the turn or ended says so', async () => {
    const s = await showEvents(
      state('working'),
      permission('p1', { kind: 'command', toolCall: { toolCallId: 'x', rawInput: { command: 'make' } } }),
    );
    await emit(s, done('p1', 'allow_once'));
    expect(outcome('p1')).toBe(t('conversation.ask.answered', { option: t('conversation.ask.allowOnce') }));
    await emit(s, permission('p2'), done('p2', undefined, 'cancel'), permission('p3'), done('p3', undefined, 'ended'));
    expect(outcome('p2')).toBe(t('conversation.ask.cancelled'));
    expect(outcome('p3')).toBe(t('conversation.ask.ended'));
  });

  it('whose answer came too late (another window was first) waits for the outcome; one that failed says why', async () => {
    const s = await showEvents(state('working'), permission('p1'));
    s.respond.mockRejectedValueOnce(sourceError('not_found'));
    await click(buttons(card('p1'))[0]);
    await settle();
    expect(q('.ui-request-error')).toBeNull();
    expect(buttons(card('p1'))[0].disabled).toBe(false);
    s.respond.mockRejectedValueOnce(sourceError('offline'));
    await click(buttons(card('p1'))[2]);
    await settle();
    expect(q('.ui-request-error')?.textContent).toBe(t('conversation.error.offline'));
  });

  it('is answered with number keys while the card has the keyboard', async () => {
    const s = await showEvents(state('working'), permission('p1'));
    const c = card('p1');
    await key({ key: '3' }, c);
    expect(s.respond).toHaveBeenCalledWith('p1', { option: 'reject_once' });
    // Not with a modifier, nor beyond the options.
    await key({ key: '9' }, c);
    await key({ key: '1', ctrlKey: true }, c);
    expect(s.respond).toHaveBeenCalledTimes(1);
  });

  it('to change files shows the files and the diff', async () => {
    const s = new FakeSource();
    s.emit(
      state('working'),
      permission('f1', {
        kind: 'file',
        toolCall: {
          toolCallId: 'e1',
          title: 'Edit a.txt',
          kind: 'edit',
          locations: [{ path: '/p/a.txt' }],
          content: [{ type: 'diff', path: '/p/a.txt', oldText: 'one\ntwo\n', newText: 'one\n2\n' }],
        },
      }),
    );
    const onOpenFile = vi.fn();
    await show(s, { onOpenFile });
    const c = card('f1');
    expect(q('.ui-request-title', c)?.textContent).toBe(t('conversation.ask.file', { agent: 'Claude Code' }));
    expect(qa('.conv-dl', c).map((l) => `${l.dataset.op}${l.textContent}`)).toEqual([' one', '-two', '+2']);
    await click(q('button.conv-path', c));
    expect(onOpenFile).toHaveBeenCalledWith('/p/a.txt', undefined);
  });

  it('to change files opens the file at a line its hunks number, and a new file’s at any line', async () => {
    const s = new FakeSource();
    s.emit(
      state('working'),
      permission('f2', {
        kind: 'file',
        toolCall: {
          toolCallId: 'e2',
          title: 'Edit a.txt',
          kind: 'edit',
          content: [
            {
              type: 'diff',
              path: '/p/a.txt',
              oldText: 'two',
              newText: '2',
              patch: { format: 'unified', text: '@@ -7,2 +7,2 @@\n one\n-two\n+2' },
            },
            { type: 'diff', path: '/p/new.txt', oldText: null, newText: 'x\ny\n' },
            { type: 'diff', path: '/p/b.txt', oldText: 'a', newText: 'b' },
          ],
        },
      }),
    );
    const onOpenFile = vi.fn();
    await show(s, { onOpenFile });
    const c = card('f2');
    const lines = qa('.conv-dl', c);
    expect(lines.map((l) => l.dataset.line ?? '')).toEqual(['', '7', '8', '8', '1', '2', '', '']);
    await click(lines[2]);
    expect(onOpenFile).toHaveBeenLastCalledWith('/p/a.txt', 8);
    await click(lines[5]);
    expect(onOpenFile).toHaveBeenLastCalledWith('/p/new.txt', 2);
    // A fragment's lines are not where they are in the file: no jump.
    onOpenFile.mockClear();
    await click(lines[7]);
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it('to use a tool shows its input in a few lines, the whole on request; an agent’s own options by their names', async () => {
    const s = await showEvents(
      state('working'),
      permission('m1', {
        kind: 'mcp',
        toolCall: { toolCallId: 'x', title: 'mcp__github__search', rawInput: { q: 'repo:x', n: 3 } },
        options: [
          { optionId: 'proceed', name: 'Yes, go', kind: 'allow_once' },
          { optionId: 'no', name: '', kind: 'reject_once' },
        ],
      }),
    );
    const c = card('m1');
    expect(q('.ui-request-title', c)?.textContent).toBe(t('conversation.ask.mcp', { agent: 'Claude Code' }));
    expect(qa('.conv-kv dt', c).map((d) => d.textContent)).toEqual(['q', 'n']);
    expect(qa('.conv-kv dd', c).map((d) => d.textContent)).toEqual(['repo:x', '3']);
    await click(q('.conv-ask-input .conv-link', c));
    expect(q('.conv-ask-input .conv-pre', c)?.textContent).toBe(JSON.stringify({ q: 'repo:x', n: 3 }, null, 2));
    expect(labels(c)).toEqual([t('conversation.ask.kind.reject_once'), 'Yes, go']);
    await emit(s, permission('t1', { kind: 'tool', toolCall: { toolCallId: 'y', title: 'WebFetch' } }));
    expect(q('.ui-request-title', card('t1'))?.textContent).toBe(
      t('conversation.ask.toolNamed', { agent: 'Claude Code', tool: 'WebFetch' }),
    );
  });

  it('of an earlier turn cannot be answered, its answer never seen', async () => {
    await showEvents(
      state('working'),
      { seq: next(), t: 'turn', state: 'start' },
      permission('p1'),
      { seq: next(), t: 'turn', state: 'start' },
      permission('p2'),
    );
    expect(card('p1').dataset.state).toBe('stale');
    expect(buttons(card('p1'))).toHaveLength(0);
    expect(card('p2').dataset.state).toBe('waiting');
  });

  it('cannot be answered once the turn ended, nor read-only', async () => {
    await showEvents(permission('p1'), state('idle'));
    expect(card('p1').dataset.state).toBe('stale');
    expect(buttons(card('p1'))).toHaveLength(0);
    expect(q('.ui-request-outcome')?.textContent).toBe(t('conversation.ask.stale'));
    expect(q('.conv-banner')).toBeNull();
    const ro = new FakeSource();
    ro.emit(state('working'), permission('p1'));
    await show(ro, { viewOnly: true });
    expect(buttons(card('p1'))).toHaveLength(0);
    expect(q('.ui-request-outcome')?.textContent).toBe(t('conversation.ask.viewOnly'));
  });

  it('that waits is told of above the composer, whose button shows it and gives it the keyboard', async () => {
    const s = new FakeSource();
    // A chat's source says the chat first (ChatSource.subscribe): the
    // composer's banner is a chat's.
    s.emit(info(), state('working'), permission('p1'));
    await show(s);
    const banner = q('.conv-banner')!;
    expect(banner.textContent).toContain(t('conversation.waiting', { agent: 'Claude Code' }));
    expect(q('.conv-sr[aria-live="polite"]')?.textContent).toBe(t('conversation.waiting', { agent: 'Claude Code' }));
    // The card itself, not its first answer, which refuses.
    await click(q('button', banner));
    expect(document.activeElement).toBe(card('p1').querySelector('.ui-request'));
    await emit(s, done('p1', 'allow_once'));
    expect(q('.conv-banner')).toBeNull();
  });
});

describe('a plan', () => {
  it('shows the plan and is approved to go on in a mode, or planned on', async () => {
    const s = await showEvents(state('working'), plan('pl1', '## Steps\n\n1. **Read** it\n2. Change it'));
    const c = card('pl1');
    expect(c.dataset.ask).toBe('plan');
    expect(q('.ui-request-title', c)?.textContent).toBe(t('conversation.plan.heading', { agent: 'Claude Code' }));
    await until(() => q('.conv-ask-plan strong', c)?.textContent === 'Read');
    expect(labels(c)).toEqual([
      t('conversation.plan.keepPlanning'),
      t('conversation.plan.approve.acceptEdits'),
      t('conversation.plan.approve.default'),
    ]);
    await click(buttons(c)[1]);
    expect(s.respond).toHaveBeenCalledWith('pl1', { option: 'plan:acceptEdits' });
    await emit(s, done('pl1', 'plan:acceptEdits'));
    expect(q('.ui-request-outcome', c)?.textContent).toBe(
      t('conversation.ask.youChose', { option: t('conversation.plan.approve.acceptEdits') }),
    );
    await emit(s, plan('pl2'));
    await click(buttons(card('pl2'))[0]);
    expect(s.respond).toHaveBeenLastCalledWith('pl2', { option: 'reject_once' });

    // When pre-plan mode was full access, plan:full is offered first and rendered as the primary granting button.
    await emit(
      s,
      permission('pl3', {
        kind: 'plan',
        toolCall: { toolCallId: 'p3', title: 'Plan', kind: 'switch_mode', rawInput: { plan: '1. Ship it' } },
        options: [
          { optionId: 'plan:full', name: 'Approve with full access', kind: 'allow_once' },
          { optionId: 'plan:default', name: 'Approve', kind: 'allow_once' },
          { optionId: 'plan:acceptEdits', name: 'Approve and accept edits', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Keep planning', kind: 'reject_once' },
        ],
      }),
    );
    const c3 = card('pl3');
    expect(labels(c3)).toEqual([
      t('conversation.plan.keepPlanning'),
      t('conversation.plan.approve.default'),
      t('conversation.plan.approve.acceptEdits'),
      t('conversation.plan.approve.full'),
    ]);
    const btns3 = buttons(c3);
    expect(btns3[3]?.classList.contains('primary')).toBe(true);
    await click(btns3[3]);
    expect(s.respond).toHaveBeenLastCalledWith('pl3', { option: 'plan:full' });
  });
});

describe('questions', () => {
  const asked = (id: string): ChatEvent => ({
    seq: next(),
    t: 'question',
    id,
    questions: [
      {
        id: 'color',
        header: 'Color',
        question: 'Which color?',
        options: [
          { label: 'Red', description: 'warm', preview: '**red** preview' },
          { label: 'Blue', description: 'cool' },
        ],
        allowOther: true,
      },
      { id: 'tools', question: 'Which tools?', multiSelect: true, options: [{ label: 'Lint' }, { label: 'Test' }, { label: 'Build' }] },
      { id: 'token', question: 'Your token?', secret: true },
    ],
  });
  const field = (c: Element, i: number) => qa('fieldset.conv-q', c)[i];

  it('are answered together: one choice or several, the user’s own words, a secret hidden; previews shown', async () => {
    const s = await showEvents(state('working'), asked('q1'));
    const c = card('q1');
    expect(q('.ui-request-title', c)?.textContent).toBe(t('conversation.question.headingMany', { agent: 'Claude Code', n: 3 }));
    expect(qa('legend', c).map((l) => l.textContent)).toEqual(['ColorWhich color?', 'Which tools?', 'Your token?']);
    const submit = q<HTMLButtonElement>('button[type="submit"]', c)!;
    expect(submit.disabled).toBe(true);
    // One choice: radios; the preview of the one chosen.
    const color = qa<HTMLInputElement>('input', field(c, 0));
    expect(color.map((i) => i.type)).toEqual(['radio', 'radio', 'radio', 'text']);
    await click(color[0]);
    await until(() => q('.conv-q-preview strong', c)?.textContent === 'red');
    // The user's own words instead.
    await type('Green', color[3]);
    expect(color[2].checked).toBe(true);
    expect(color[0].checked).toBe(false);
    // Several choices: check boxes.
    const tools = qa<HTMLInputElement>('input', field(c, 1));
    expect(tools.map((i) => i.type)).toEqual(['checkbox', 'checkbox', 'checkbox']);
    await click(tools[0]);
    await click(tools[2]);
    expect(submit.disabled).toBe(true);
    // A secret: not shown as typed.
    const token = q<HTMLInputElement>('input', field(c, 2))!;
    expect(token.type).toBe('password');
    await type('s3cret', token);
    expect(submit.disabled).toBe(false);
    await click(submit);
    const answers = { color: ['Green'], tools: ['Lint', 'Build'], token: ['s3cret'] };
    expect(s.answer).toHaveBeenCalledWith('q1', { answers });
    await emit(s, answered('q1', answers));
    expect(c.dataset.state).toBe('done');
    expect(q('form', c)).toBeNull();
    expect(q('.ui-request-outcome', c)?.textContent).toBe(t('conversation.question.youAnswered'));
    expect(qa('.conv-q-answer', c).map((a) => a.textContent)).toEqual(['Green', 'Lint, Build', t('conversation.question.secret')]);
    expect(c.textContent).not.toContain('s3cret');
  });

  it('are skipped, or answered elsewhere', async () => {
    const s = await showEvents(state('working'), asked('q1'));
    // Skip first, as every request's refusal.
    await click(buttons(card('q1'))[0]);
    expect(s.answer).toHaveBeenCalledWith('q1', { cancelled: true });
    await emit(s, answered('q1'));
    expect(outcome('q1')).toBe(t('conversation.question.skipped'));
    await emit(s, asked('q2'));
    await emit(s, answered('q2', { color: ['Red'] }));
    expect(outcome('q2')).toBe(t('conversation.question.answered'));
  });

  it('renders Codex async questions as non-blocking across turn end, handles superseded, optional, header-only, Markdown, allowOther focus, and Enter submit', async () => {
    const s = new FakeSource();
    s.emit(
      { seq: next(), t: 'turn', state: 'start' },
      update(
        {
          sessionUpdate: 'agent_message_chunk',
          content: text('Here are follow-up questions:'),
          _meta: {
            [APP_SLUG]: {
              delivery: 'final_answer',
              questions: [{ title: 'Should we **deploy** now?', options: ['Yes', 'Later'] }],
            },
          },
        },
        { item: 'am-1' },
      ),
      {
        seq: next(),
        t: 'question',
        id: 'aq1',
        async: true,
        item: 'am-1',
        questions: [
          {
            id: 'deploy',
            header: 'Deploy',
            question: 'Should we **deploy** now?',
            options: [{ label: 'Yes' }, { label: 'Later' }],
            allowOther: true,
          },
        ],
      },
      { seq: next(), t: 'turn', state: 'end', stopReason: 'end_turn' },
      state('idle'),
    );
    await show(s, { kind: 'codex' });

    // Correlated QuestionCard suppresses duplicate inline follow-up block on AgentMessage.
    expect(q('.conv-followup')).toBeNull();

    const c = card('aq1');
    expect(c.dataset.state).toBe('waiting');
    expect(c.dataset.async).toBe('true');
    expect(q('[data-async-badge]', c)?.textContent).toBe(t('conversation.question.async'));

    // Async question does NOT show the blocking waiting banner or disable composer.
    expect(q('.conv-banner')).toBeNull();
    expect(q<HTMLTextAreaElement>('textarea')!.disabled).toBe(false);

    // Question text renders compact Markdown.
    await until(() => q('.conv-q legend strong', c)?.textContent === 'deploy');

    // Detached allowOther: checking "Other" selects it and focuses the detached text input without interfering.
    const otherRow = q('.conv-q-other', c)!;
    const otherRadio = q<HTMLInputElement>('label.conv-q-other-toggle input[type="radio"]', otherRow)!;
    const otherText = q<HTMLInputElement>('input.conv-q-input', otherRow)!;
    expect(otherText.closest('label')).toBeNull();
    await click(otherRadio);
    await settle();
    expect(otherRadio.checked).toBe(true);
    expect(document.activeElement).toBe(otherText);
    await type('Next Tuesday', otherText);
    expect(otherRadio.checked).toBe(true);

    // Enter submits a ready single-question card.
    await key({}, otherText);
    expect(s.answer).toHaveBeenCalledWith('aq1', { answers: { deploy: ['Next Tuesday'] } });

    // Superseded resolution text + optional/header-only question.
    await emit(s, answered('aq1', undefined, 'superseded'));
    expect(outcome('aq1')).toBe(t('conversation.ask.superseded'));

    await emit(s, {
      seq: next(),
      t: 'question',
      id: 'aq2',
      async: true,
      questions: [
        { id: 'req', header: 'Target env', question: '', options: [{ label: 'Staging' }] },
        { id: 'opt', question: 'Extra notes?', optional: true },
      ],
    });
    const c2 = card('aq2');
    expect(qa('legend', c2)[0].textContent).toContain('Target env');
    expect(q('.conv-q-optional', c2)?.textContent).toBe(t('conversation.question.optional'));
    const submit2 = q<HTMLButtonElement>('button[type="submit"]', c2)!;
    expect(submit2.disabled).toBe(true);
    await click(q<HTMLInputElement>('input[type="radio"]', field(c2, 0)));
    // Optional second question does not block submission.
    expect(submit2.disabled).toBe(false);
    await click(submit2);
    expect(s.answer).toHaveBeenCalledWith('aq2', { answers: { req: ['Staging'] } });
  });

  it('replays AgentMessage follow-up questions read-only when no interactive QuestionCard correlates to them', async () => {
    const s = new FakeSource();
    s.emit(
      update(
        {
          sessionUpdate: 'agent_message_chunk',
          content: text('Done!'),
          _meta: { [APP_SLUG]: { questions: [{ title: 'Run **benchmarks**?', options: ['Quick', 'Full'] }] } },
        },
        { item: 'am-replay' },
      ),
    );
    await show(s, { kind: 'codex' });
    const fu = q('.conv-followup')!;
    expect(fu).not.toBeNull();
    expect(q('.conv-followup-head', fu)?.textContent).toContain(t('conversation.question.followUp'));
    expect(qa('.conv-followup-options .ui-badge', fu).map((b) => b.textContent)).toEqual(['Quick', 'Full']);
    await until(() => q('.conv-followup-item strong', fu)?.textContent === 'benchmarks');
  });
});

const colorAsked = (id: string): ChatEvent => ({
  seq: next(),
  t: 'question',
  id,
  questions: [{ id: 'color', question: 'Which color?', options: [{ label: 'Blue' }] }],
});

describe('cards this page did not answer (a reload, attaching again, another window)', () => {
  const colorAnswer = () => answered('q1', { color: ['Blue'] });
  async function replay(id: string) {
    const s = new FakeSource(id);
    s.emit(state('working'), permission('p1'), plan('pl1'), colorAsked('q1'), permission('p2'));
    await show(s);
    return s;
  }

  it('show the answer as given, claiming no one', async () => {
    await showEvents(
      state('working'),
      permission('p1'),
      done('p1', 'allow_once'),
      permission('p2'),
      done('p2', undefined),
      colorAsked('q1'),
      colorAnswer(),
    );
    expect(outcome('p1')).toBe(t('conversation.ask.answered', { option: t('conversation.ask.allowOnce') }));
    expect(outcome('p2')).toBe(t('conversation.ask.dismissed'));
    expect(outcome('q1')).toBe(t('conversation.question.answered'));
  });

  it('show the answer as given when the replay has the card wait and its answer comes after', async () => {
    // After a reload the page attaches again: its replay draws the cards
    // waiting, then their answers come.
    const s = await replay('c-reload');
    expect(card('p1').dataset.state).toBe('waiting');
    await emit(s, done('p1', 'allow_session'), done('pl1', 'plan:default'), colorAnswer());
    expect(outcome('p1')).toBe(t('conversation.ask.answered', { option: t('conversation.ask.allowSession') }));
    expect(outcome('pl1')).toBe(t('conversation.ask.answered', { option: t('conversation.plan.approve.default') }));
    expect(outcome('q1')).toBe(t('conversation.question.answered'));
    expect(host.textContent).not.toContain('window');
  });

  it('show this page’s answers as the user’s in a new view of the chat (attached again), and no other chat’s', async () => {
    const a = await replay('c-mine');
    await click(buttons(card('p1'))[1]);
    await click(buttons(card('pl1'))[1]);
    await click(q('input', card('q1')));
    await click(q('button[type="submit"]', card('q1')));
    expect(a.answer).toHaveBeenCalledWith('q1', { answers: { color: ['Blue'] } });
    // A new view of the chat, its cards waiting again in the replay; the
    // answers come after. p2 was answered elsewhere.
    await unmount();
    const b = await replay('c-mine');
    expect(card('p1').dataset.state).toBe('waiting');
    await emit(b, done('p1', 'allow_session'), done('pl1', 'plan:acceptEdits'), colorAnswer(), done('p2', 'allow_once'));
    expect(outcome('p1')).toBe(t('conversation.ask.youChose', { option: t('conversation.ask.allowSession') }));
    expect(outcome('pl1')).toBe(t('conversation.ask.youChose', { option: t('conversation.plan.approve.acceptEdits') }));
    expect(outcome('q1')).toBe(t('conversation.question.youAnswered'));
    expect(outcome('p2')).toBe(t('conversation.ask.answered', { option: t('conversation.ask.allowOnce') }));
    // Another chat with cards of the same ids: not this page's answers.
    await unmount();
    const c = new FakeSource('c-other');
    c.emit(state('working'), permission('p1'), done('p1', 'allow_session'));
    await show(c);
    expect(outcome('p1')).toBe(t('conversation.ask.answered', { option: t('conversation.ask.allowSession') }));
  });

  it('keep this page’s answer when its sending ended without an answer', async () => {
    const s = await showEvents(state('working'), permission('p1'));
    s.respond.mockRejectedValueOnce(Object.assign(sourceError('lost'), { unsure: true }));
    await click(buttons(card('p1'))[1]);
    await settle();
    expect(q('.ui-request-error', card('p1'))?.textContent).toBe(t('conversation.error.lost'));
    await emit(s, done('p1', 'allow_session'));
    expect(outcome('p1')).toBe(t('conversation.ask.youChose', { option: t('conversation.ask.allowSession') }));
    expect(q('.ui-request-error', card('p1'))).toBeNull();
  });
});

describe('questions named like an object’s members', () => {
  it('are not shown; the others are answered', async () => {
    const s = new FakeSource();
    s.emit(state('working'), {
      seq: next(),
      t: 'question',
      id: 'q1',
      questions: [
        { id: '__proto__', question: 'Proto?' },
        { id: 'constructor', question: 'Constructor?', options: [{ label: 'A' }] },
        { id: 'name', question: 'Your name?' },
      ],
    });
    await show(s);
    const c = card('q1');
    expect(qa('legend', c).map((l) => l.textContent)).toEqual(['Your name?']);
    await type('Ada', q<HTMLInputElement>('input', c)!);
    await click(q('button[type="submit"]', c));
    expect(s.answer).toHaveBeenCalledWith('q1', { answers: { name: ['Ada'] } });
  });
});

describe('a subagent’s call', () => {
  it('names its type and task, counts its items, and shows them nested when opened', async () => {
    const s = await showEvents(
      call({
        toolCallId: 'task1',
        title: 'Find the tests',
        kind: 'think',
        status: 'in_progress',
        rawInput: { subagent_type: 'Explore', description: 'Find the tests', prompt: 'Look for test files' },
      }),
      call(
        {
          toolCallId: 's1',
          title: 'Grep',
          kind: 'search',
          status: 'completed',
          rawInput: { pattern: 'describe(' },
        },
        { parent: 'task1' },
      ),
      { ...say('Found **three**.'), parent: 'task1', item: 'sm:0' },
    );
    const row = q('[data-subagent]')!;
    expect(q('.conv-tool-label', row)?.textContent).toBe('Explore');
    expect(q('.conv-subagent-desc', row)?.textContent).toBe('Find the tests');
    expect(q('.conv-subagent-count', row)?.textContent).toBe(t('conversation.subagent.steps', { n: 2 }));
    expect(q('.ui-spinner', row)).not.toBeNull();
    // Closed at first: its items are not drawn.
    expect(q('.conv-tool[data-kind="search"]')).toBeNull();
    await click(q('.conv-toggle', row));
    expect(q('.conv-prompt', row)?.textContent).toBe('Look for test files');
    expect(q('.conv-subagent-items .conv-tool[data-kind="search"] .conv-tool-subject', row)?.textContent).toBe('describe(');
    await until(() => q('.conv-subagent-items .conv-agent strong', row)?.textContent === 'three');
    await emit(
      s,
      callUpdate({
        toolCallId: 'task1',
        status: 'completed',
        content: [{ type: 'content', content: text('Three test files.') }],
      }),
    );
    expect(q('.ui-spinner', row)).toBeNull();
    expect(row.textContent).toContain('Three test files.');
  });
});

describe('a folder the agent started in without its project settings', () => {
  const untrusted = () => notice(CHAT_NOTICES.untrustedFolder, { cwd: '/home/u/p' });
  const folderNotice = () => q('.conv-notice')!;
  const trustButton = () => qa<HTMLButtonElement>('.conv-notice button').find((b) => b.textContent === t('conversation.notice.trust'));

  it('offers another attempt after a failed trust and confirms when the next start will load settings', async () => {
    const s = new FakeSource();
    const retry = pendingReply();
    s.trust = vi.fn<() => Promise<void>>().mockRejectedValueOnce(sourceError('offline')).mockReturnValueOnce(retry.promise);
    s.emit(untrusted(), notice(CHAT_NOTICES.fullAccessOff, { mode: 'full' }));
    await show(s);
    expect(folderNotice().textContent).toContain(t('conversation.notice.untrustedFolder'));
    expect(qa('.conv-notice')[1].textContent).toBe(t('conversation.notice.fullAccessOff'));
    const b = trustButton()!;
    expect(tooltipText(b)).toBe(t('conversation.notice.trustHint', { cwd: '/home/u/p' }));
    await click(b);
    await settle();
    expect(q('.conv-notice-failed')?.textContent).toBe(t('conversation.error.offline', { agent: 'Claude Code' }));
    expect(trustButton()!.disabled).toBe(false);
    await click(trustButton());
    expect(s.trust).toHaveBeenCalledTimes(2);
    expect(trustButton()!.disabled).toBe(true);
    await act(async () => retry.resolve());
    await settle();
    expect(folderNotice().textContent).toBe(t('conversation.notice.trusted'));
    expect(trustButton()).toBeUndefined();
  });

  it('once trusted from the notice, offers to take it back through the source, and then to trust it again', async () => {
    const s = new FakeSource();
    s.trust = vi.fn(async () => {});
    s.untrust = vi.fn(async () => {}).mockRejectedValueOnce(sourceError('offline'));
    s.emit(untrusted());
    await show(s);
    const untrustButton = () =>
      qa<HTMLButtonElement>('.conv-notice button').find((b) => b.textContent === t('conversation.notice.untrust'));
    expect(untrustButton()).toBeUndefined();
    await click(trustButton());
    await settle();
    expect(q('.conv-notice-text')!.textContent).toBe(t('conversation.notice.trusted'));
    expect(trustButton()).toBeUndefined();
    expect(tooltipText(untrustButton()!)).toBe(t('conversation.notice.untrustHint', { cwd: '/home/u/p' }));
    // It fails: said, still trusted, offered again.
    await click(untrustButton());
    await settle();
    expect(s.untrust).toHaveBeenCalledTimes(1);
    expect(q('.conv-notice-failed')?.textContent).toBe(t('conversation.error.offline', { agent: 'Claude Code' }));
    expect(q('.conv-notice-text')!.textContent).toBe(t('conversation.notice.trusted'));
    await click(untrustButton());
    await settle();
    expect(s.untrust).toHaveBeenCalledTimes(2);
    expect(q('.conv-notice-failed')).toBeNull();
    expect(q('.conv-notice-text')!.textContent).toBe(t('conversation.notice.untrustedFolder'));
    expect(untrustButton()).toBeUndefined();
    expect(trustButton()!.disabled).toBe(false);
    expect(s.trust).toHaveBeenCalledTimes(1);
  });

  it('offers nothing read-only, nor from a source that cannot trust', async () => {
    const s = await showEvents(untrusted());
    expect(trustButton()).toBeUndefined();
    s.trust = vi.fn(async () => {});
    s.untrust = vi.fn(async () => {});
    await show(s, { viewOnly: true });
    expect(folderNotice().textContent).toBe(t('conversation.notice.untrustedFolder'));
    expect(qa('.conv-notice button')).toHaveLength(0);
  });
});
