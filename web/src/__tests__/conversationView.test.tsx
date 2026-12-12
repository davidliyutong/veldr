// @vitest-environment jsdom
//
// The conversation view with a source of its own: the agent's Markdown
// (tables, formulas, a paragraph of one formula as display math), tool
// calls of each kind and status, diffs (compared when opened), the plan,
// notices, the composer's keys and states (why a message was not sent,
// stopping a turn, read-only), the empty state, the list's earlier items,
// and events of shapes no parser makes.

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { act, createElement, createRef, Profiler } from 'react';
import { createRoot, type Root } from 'react-dom/client';
// The desktop app's transcript menu, find, links and machines' images.
import '../desktopHosts';
import {
  clearSavedScrolls,
  Conversation,
  SHOWN_ITEMS,
  stickToEnd,
  type ConversationHandle,
  type ConversationProps,
} from '../conversation/Conversation';
import { conversationHost, setConversationHost } from '../conversation/host';
import { MAX_DIFF_LINES } from '../conversation/diff';
import { MARK_TEXT_MAX, minimapMarks } from '../conversation/Minimap';
import { buildVirtualLayout } from '../conversation/virtual';
import { minimapEnabled } from '../conversation/settings';
import {
  CHAT_NOTICES,
  NOTICES,
  STOPPED,
  TOOL_KINDS,
  TOOL_STATUSES,
  type ChatEvent,
  type ContentBlock,
  type SourceEvent,
} from '../conversation/model';
import type { ChatSource, WindowState } from '../conversation/source';
import { peekSavedScroll } from '../conversation/scrollState';
import { APP_SLUG } from '../brand';
import { t } from '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeSource implements ChatSource {
  id?: string;
  viewOnly?: boolean;
  events: SourceEvent[] = [];
  subs = new Set<(ev: SourceEvent) => void>();
  send = vi.fn(async (_content: ContentBlock[], _clientId: string) => {});
  cancel = vi.fn(async () => {});
  respond = vi.fn(async () => {});
  answer = vi.fn(async () => {});
  setConfig = vi.fn(async () => {});
  cancelQueued = vi.fn(async () => {});
  compact = vi.fn(async () => {});
  loadEarlier?: () => Promise<boolean>;
  loadLater?: () => Promise<boolean>;
  jumpToLatest?: () => Promise<void>;
  subscribeWindow?: (fn: (w: WindowState) => void) => () => void;
  win: WindowState = { loading: false, hasEarlier: false, hasLater: false };
  winSubs = new Set<(w: WindowState) => void>();
  enableWindow(initial: WindowState) {
    this.win = initial;
    this.subscribeWindow = (fn) => {
      this.winSubs.add(fn);
      fn(this.win);
      return () => void this.winSubs.delete(fn);
    };
  }
  setWindow(patch: Partial<WindowState>) {
    this.win = { ...this.win, ...patch };
    for (const fn of this.winSubs) fn(this.win);
  }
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

const text = (s: string) => ({ type: 'text' as const, text: s });
let seq = 0;
const next = () => (seq += 256);
const update = (u: Record<string, unknown>): ChatEvent => ({ seq: next(), t: 'update', update: u as ChatEvent['update'] });
const say = (s: string, messageId?: string) => update({ sessionUpdate: 'agent_message_chunk', content: text(s), messageId });
const prompt = (s: string): ChatEvent => ({ seq: next(), t: 'user', content: [text(s)] });
const call = (u: Record<string, unknown>) => update({ sessionUpdate: 'tool_call', ...u });
const callUpdate = (u: Record<string, unknown>) => update({ sessionUpdate: 'tool_call_update', ...u });
const notice = (method: string, params?: unknown): ChatEvent => ({ seq: next(), t: 'notice', method, params });

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  clearSavedScrolls();
  seq = 0;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const q = <E extends Element = HTMLElement>(sel: string) => host.querySelector<E>(sel as never) as E | null;
const qa = <E extends Element = HTMLElement>(sel: string) => Array.from(host.querySelectorAll<E>(sel as never)) as E[];
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

type Props = Omit<ConversationProps, 'source'> & { source: ChatSource };
async function show(source: ChatSource, extra: Partial<Props> = {}): Promise<Props> {
  const props: Props = { source, kind: 'claude', ...extra };
  await act(async () => root.render(createElement(Conversation, props)));
  await settle();
  return props;
}
async function emit(source: FakeSource, ...evs: SourceEvent[]) {
  await act(async () => source.emit(...evs));
  await settle();
}
/** Waits for fn to hold, letting React and lazy modules finish. */
async function until(fn: () => unknown) {
  await vi.waitFor(
    async () => {
      await settle();
      expect(fn()).toBeTruthy();
    },
    { timeout: 5000 },
  );
}
const click = (el: Element | null) => act(async () => void (el as HTMLElement).click());
/** The tool row's toggle of a call. */
const toggle = (kind: string) => q(`.conv-tool[data-kind="${kind}"] .conv-toggle`);

function setValue(ta: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, value);
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}
async function type(value: string) {
  await act(async () => setValue(q<HTMLTextAreaElement>('textarea')!, value));
}
async function key(init: KeyboardEventInit) {
  const ta = q<HTMLTextAreaElement>('textarea')!;
  let ev!: KeyboardEvent;
  await act(async () => {
    ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
    ta.dispatchEvent(ev);
  });
  await settle();
  return ev;
}

describe('stickToEnd', () => {
  it('holds at the end and a little short of it, not further up', () => {
    expect(stickToEnd(1000, 2000, 1000)).toBe(true);
    expect(stickToEnd(980, 2000, 1000)).toBe(true);
    expect(stickToEnd(900, 2000, 1000)).toBe(false);
    expect(stickToEnd(0, 500, 1000)).toBe(true);
    expect(stickToEnd(0, 0, 0)).toBe(true);
  });
});

describe('the conversation view’s messages', () => {
  it('shows the user’s prompt and the agent’s reply as compact Markdown with tables and formulas', async () => {
    const s = new FakeSource();
    s.emit(
      prompt('a **table**\nand a formula'),
      say('| Name | Value |\n| --- | --- |\n| a | 1 |\n\nand $$E=mc^2$$ here\n\n$$\nx^2\n$$', 'm1'),
    );
    await show(s);
    await until(() => q('.conv-user-text strong'));
    expect(q('.conv-user-text strong')?.textContent).toBe('table');
    // Multi-line user messages preserve single newlines as explicit line breaks.
    expect(qa('.conv-user-text p br')).toHaveLength(1);
    await until(() => q('.conv-agent table'));
    expect(qa('.conv-agent th').map((th) => th.textContent)).toEqual(['Name', 'Value']);
    expect(qa('.conv-agent td').map((td) => td.textContent)).toEqual(['a', '1']);
    await until(() => q('.conv-agent .katex'));
    expect(q('.md-math-display .katex-display')).not.toBeNull();
    expect(q('.conv-agent .katex annotation')?.textContent).toContain('E=mc^2');
  });

  it('shows a paragraph of one formula between $$ on one line as display math, and leaves code as written', async () => {
    const s = new FakeSource();
    const formula = String.raw`x = \frac{-b \pm \sqrt{b^2-4ac}}{2a}`;
    s.emit(say(`The roots:\n\n$$${formula}$$\n\nand inline $$y$$ here.\n\n\`\`\`tex\n$$z$$\n\`\`\`\n\n\`$$w$$\``, 'm1'));
    await show(s);
    await until(() => qa('.conv-agent .katex').length >= 2);
    const display = qa('.conv-agent .md-math-display');
    expect(display).toHaveLength(1);
    expect(display[0].querySelector('.katex-display')).not.toBeNull();
    expect(display[0].querySelector('annotation')?.textContent).toBe(formula);
    // Within a line of text: inline; in a code block or a code span: as written.
    const inline = qa('.conv-agent p .md-math:not(.md-math-display)');
    expect(inline.map((el) => el.querySelector('annotation')?.textContent)).toEqual(['y']);
    expect(q('.conv-agent .md-code')?.textContent).toContain('$$z$$');
    expect(qa('.conv-agent p code').map((c) => c.textContent)).toContain('$$w$$');
  });

  it('reads the agent’s last message out, and nothing else', async () => {
    const s = new FakeSource();
    s.emit(prompt('hi'), say('<!-- hidden -->**Hello** there', 'm1'));
    await show(s);
    expect(q('[role="log"]')?.getAttribute('aria-live')).toBe('off');
    const live = qa('[aria-live="polite"]');
    expect(live).toHaveLength(1);
    expect(live[0].textContent).toBe('Hello there');
    await emit(s, prompt('more'));
    expect(live[0].textContent).toBe('');
  });

  it('uses unified compact Markdown in Agent Native View: hides HTML comments, renders safe HTML & alerts, resolves relative links/images, and strips XSS', async () => {
    // The image beside the transcript's directory is read through the media
    // cache (MachineImage).
    const asked: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        asked.push(input);
        return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { ETag: 'W/"3-1"' } });
      }),
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const s = new FakeSource();
    const onOpenFile = vi.fn();
    s.emit(
      say(
        [
          '<!-- hidden single -->',
          '<!--',
          'hidden multi',
          '',
          'still hidden',
          '-->',
          '> [!NOTE]',
          '> Useful callout',
          '',
          '<details open><summary>Trace</summary>',
          '',
          'Hit <kbd>Enter</kbd> to see <mark>result</mark>.',
          '',
          '</details>',
          '',
          '<table><thead><tr><th align="center">Col</th></tr></thead><tbody><tr><td>Val</td></tr></tbody></table>',
          '',
          '<img src="./plot.png" alt="Plot" width="240" onerror="alert(1)">',
          '',
          '[Open doc](./docs/guide.md) and <a href="javascript:alert(1)">bad</a>',
          '',
          '<script>alert(1)</script><iframe src="javascript:alert(1)"></iframe><svg onload="alert(1)"></svg><style>body{color:red}</style>',
        ].join('\n'),
        'm1',
      ),
    );
    await show(s, { base: { m: 'box', dir: '/home/u/proj' }, onOpenFile });
    await until(() => q('.conv-agent details summary'));
    const md = q('.conv-agent .markdown')!;
    expect(md.classList.contains('markdown-compact')).toBe(true);
    expect(md.textContent).not.toContain('hidden single');
    expect(md.textContent).not.toContain('hidden multi');
    expect(md.textContent).not.toContain('color:red');
    expect(md.querySelector('.md-alert-note .md-alert-body')?.textContent).toContain('Useful callout');
    expect(md.querySelector('details summary')?.textContent).toBe('Trace');
    expect(md.querySelector('kbd')?.textContent).toBe('Enter');
    expect(md.querySelector('mark')?.textContent).toBe('result');
    expect(md.querySelector('table td')?.textContent).toBe('Val');
    const img = md.querySelector('img')!;
    await vi.waitFor(() => expect(img.getAttribute('src')).toMatch(/^blob:/));
    expect(asked[0]).toMatch(/^\/api\/m\/box\/file\?path=%2Fhome%2Fu%2Fproj%2Fplot\.png&/);
    expect(img.getAttribute('width')).toBe('240');
    expect(img.getAttribute('onerror')).toBeNull();
    const docLink = [...md.querySelectorAll('a')].find((a) => a.textContent === 'Open doc')!;
    await click(docLink);
    expect(onOpenFile).toHaveBeenCalledWith('/home/u/proj/docs/guide.md', undefined);
    expect([...md.querySelectorAll('a')].find((a) => a.textContent === 'bad')).toBeUndefined();
    for (const tag of ['script', 'iframe', 'style']) expect(md.querySelector(tag)).toBeNull();
    expect(md.querySelector('svg:not(.md-alert-icon)')).toBeNull();
    expect(md.querySelector('[onload]')).toBeNull();
  });

  it('shows a thought as one line that opens when it has text', async () => {
    const s = new FakeSource();
    s.emit(
      update({ sessionUpdate: 'agent_thought_chunk', content: text('') }),
      say('x'),
      update({ sessionUpdate: 'agent_thought_chunk', content: text('Let me see') }),
    );
    await show(s);
    const [hidden, shown] = qa('[data-thought]');
    expect(hidden.querySelector('button')).toBeNull();
    expect(hidden.textContent).toContain(t('conversation.thought'));
    const btn = shown.querySelector('button')!;
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    await click(btn);
    await until(() => shown.querySelector('.conv-thought-text')?.textContent?.includes('Let me see'));
  });

  it('says how many tokens a thought took that the agent keeps to itself, as it estimates them', async () => {
    const s = new FakeSource();
    const estimate = (n: unknown) => ({ _meta: { [APP_SLUG]: { estimatedTokens: n } } });
    s.emit(
      update({ sessionUpdate: 'agent_thought_chunk', content: text(''), ...estimate(1234) }),
      say('x'),
      update({ sessionUpdate: 'agent_thought_chunk', content: text('Let me see'), ...estimate(80) }),
      say('y'),
      update({ sessionUpdate: 'agent_thought_chunk', content: text(''), ...estimate('many') }),
    );
    await show(s);
    expect(qa('[data-thought] .conv-tool-label').map((l) => l.textContent)).toEqual([
      t('conversation.thoughtTokens', { tokens: '1.23k' }),
      t('conversation.thought'),
      t('conversation.thought'),
    ]);
  });

  it('shows the plan as a checklist', async () => {
    const s = new FakeSource();
    s.emit(
      update({
        sessionUpdate: 'plan',
        entries: [
          { content: 'Write it', status: 'completed', priority: 'high' },
          { content: 'Test it', status: 'in_progress', priority: 'medium' },
          { content: 'Ship it', status: 'pending', priority: 'low' },
        ],
      }),
    );
    await show(s);
    expect(qa('.conv-plan li').map((li) => li.dataset.status)).toEqual(['completed', 'in_progress', 'pending']);
    expect(q('.conv-plan-count')?.textContent).toBe(t('conversation.planProgress', { done: 1, total: 3 }));
    expect(q('.conv-plan li')?.textContent).toContain(t('conversation.planStatus.completed'));
  });

  it('shows notices as separators: errors in the error color, a command’s output on request', async () => {
    const s = new FakeSource();
    s.emit(
      notice(NOTICES.compacted),
      notice(NOTICES.error, { message: 'API Error: overloaded' }),
      notice(NOTICES.command, { name: 'context', output: '\x1b[1mTokens\x1b[0m: 12k' }),
      notice(NOTICES.skipped),
      notice(STOPPED, { stopReason: 'max_tokens' }),
      notice(CHAT_NOTICES.imported, { lossy: true }),
      notice(CHAT_NOTICES.imported),
      notice(NOTICES.command, { name: '/compact' }),
      notice(CHAT_NOTICES.restarted, { mode: 'full' }),
      notice(CHAT_NOTICES.restarted, { mode: 'yolo' }),
      notice(CHAT_NOTICES.handedOff),
      notice(CHAT_NOTICES.forked),
      notice(CHAT_NOTICES.switched, { fromKind: 'claude' }),
      notice(CHAT_NOTICES.switched),
      notice(CHAT_NOTICES.rewound),
      notice(CHAT_NOTICES.rewound, { restoreFiles: true }),
    );
    await show(s);
    expect(qa('.conv-notice-text').map((n) => n.textContent)).toEqual([
      t('conversation.notice.compacted'),
      'API Error: overloaded',
      '/context',
      t('conversation.notice.skipped'),
      t('conversation.notice.stopped.max_tokens'),
      t('conversation.notice.importedLossy'),
      t('conversation.notice.imported'),
      '/compact',
      t('conversation.notice.restartedFor', { mode: t('vocab.chat.mode.full') }),
      t('conversation.notice.restartedFor', { mode: 'yolo' }),
      t('conversation.notice.handedOff'),
      t('conversation.notice.forked'),
      t('conversation.notice.switchedFrom', { agent: 'Claude Code' }),
      t('conversation.notice.switched'),
      t('conversation.notice.rewound'),
      t('conversation.notice.rewoundFiles'),
    ]);
    expect(qa('.conv-notice.error')).toHaveLength(1);
    expect(q('.conv-notice .conv-pre')).toBeNull();
    await click(q('.conv-notice .conv-link'));
    expect(q('.conv-notice .conv-pre')?.textContent).toBe('Tokens: 12k');
  });

  it('shows structured handoff transfer summary and opens the previous chat on click', async () => {
    const opened: Array<[string, string | undefined]> = [];
    const s = new FakeSource();
    s.emit(
      notice(CHAT_NOTICES.switched, {
        fromChat: 'c0123456789abcdef',
        fromKind: 'claude',
        injection: 'native_history',
        totalTurns: 12,
        keptTurns: 4,
        omittedTurns: 8,
        estimatedTokens: 3200,
      }),
      notice(CHAT_NOTICES.switched, {
        fromChat: 'c1111111111111111',
        fromKind: 'codex',
        injection: 'attributed_context',
        totalTurns: 3,
        keptTurns: 3,
        omittedTurns: 0,
        estimatedTokens: 450,
      }),
    );
    await show(s, { onOpenChat: (id, kind) => opened.push([id, kind]) });
    expect(qa('.conv-notice-text').map((n) => n.textContent)).toEqual([
      t('conversation.notice.switchedBudgetedNative', {
        agent: 'Claude Code',
        kept: 4,
        total: 12,
        omitted: 8,
        tokens: '3.2k',
      }),
      t('conversation.notice.switchedFull', {
        agent: 'Codex',
        kept: 3,
        tokens: '450',
      }),
    ]);
    const links = qa('.conv-notice .conv-link');
    expect(links).toHaveLength(2);
    expect(links[0]!.textContent).toBe(t('conversation.notice.openSourceChat'));
    await click(links[0]!);
    expect(opened).toEqual([['c0123456789abcdef', 'claude']]);
  });

  it('links a fork’s notice to the chat it was forked from', async () => {
    const s = new FakeSource();
    const opened: Array<[string, string | undefined]> = [];
    s.emit(notice(CHAT_NOTICES.forked, { fromChat: 'cfeedfacefeedface', native: true }));
    await show(s, { onOpenChat: (id, kind) => opened.push([id, kind]) });
    expect(q('.conv-notice-text')?.textContent).toBe(t('conversation.notice.forked'));
    await click(q('.conv-notice .conv-link'));
    expect(opened).toEqual([['cfeedfacefeedface', undefined]]);
  });

  it('says how to start while there is no conversation, and that entries are not shown', async () => {
    const s = new FakeSource();
    await show(s);
    expect(q('.conv-empty-title')?.textContent).toBe('Claude Code');
    expect(q('.conv-empty')?.textContent).toContain(t('conversation.empty', { agent: 'Claude Code' }));
    expect(q('.conv-unknown')).toBeNull();
    await emit(s, update({ sessionUpdate: 'some_future_update' }), update({ sessionUpdate: 'another_one' }));
    expect(q('.conv-unknown')?.textContent).toBe(t('conversation.unknown', { n: 2 }));
    expect(q('.conv-unknown button')).toBeNull();
  });
});

describe('the conversation view’s tool calls', () => {
  it('draws a row for every kind and status, a spinner while running', async () => {
    const s = new FakeSource();
    TOOL_KINDS.forEach((kind, i) =>
      s.emit(call({ toolCallId: `c${i}`, title: `T ${kind}`, kind, status: TOOL_STATUSES[i % TOOL_STATUSES.length] })),
    );
    await show(s);
    const rows = qa('.conv-tool');
    expect(rows.map((r) => r.dataset.kind)).toEqual([...TOOL_KINDS]);
    rows.forEach((r, i) => {
      const status = TOOL_STATUSES[i % TOOL_STATUSES.length];
      expect(r.dataset.status).toBe(status);
      expect(r.querySelector('.conv-sr')?.textContent).toContain(t(`conversation.toolStatus.${status}`));
      expect(!!r.querySelector('.ui-spinner')).toBe(status === 'in_progress');
    });
  });

  it('runs a command: its line, its exit code, its output without escapes on request', async () => {
    const s = new FakeSource();
    s.emit(
      call({
        toolCallId: 'b1',
        title: 'List the files',
        kind: 'execute',
        status: 'pending',
        rawInput: { command: 'ls -la', description: 'List the files' },
      }),
      callUpdate({
        toolCallId: 'b1',
        status: 'failed',
        content: [{ type: 'content', content: text('\x1b[32mtotal 0\x1b[0m\nls: x: No such file\n') }],
        _meta: { [APP_SLUG]: { exitCode: 1 } },
      }),
    );
    await show(s);
    expect(q('.conv-tool-label')?.textContent).toBe('List the files');
    expect(q('.conv-tool-subject')?.textContent).toBe('ls -la');
    expect(q('.conv-meta .conv-bad')?.textContent).toBe(t('conversation.tool.exit', { code: 1 }));
    expect(q('.conv-term')).toBeNull();
    await click(toggle('execute'));
    expect(toggle('execute')?.getAttribute('aria-expanded')).toBe('true');
    expect(q('.conv-term')?.textContent).toBe('total 0\nls: x: No such file\n');
    expect(q('.conv-tool-body')?.textContent).toContain(t('conversation.tool.exitCode', { code: 1 }));
    await click(toggle('execute'));
    expect(q('.conv-term')).toBeNull();
  });

  it('keeps a tool call the user opened open when the chat is drawn again, per chat', async () => {
    const make = (id: string) => {
      const s = new FakeSource();
      s.id = id;
      s.emit(
        call({
          toolCallId: 'k1',
          title: 'List',
          kind: 'execute',
          status: 'completed',
          rawInput: { command: 'ls' },
          content: [{ type: 'content', content: text('a b c\n') }],
        }),
      );
      return s;
    };
    await show(make('chat-open-1'));
    await click(toggle('execute'));
    expect(toggle('execute')?.getAttribute('aria-expanded')).toBe('true');
    // The pane goes and comes back (a new source of the same chat).
    await act(async () => root.render(createElement('div')));
    await show(make('chat-open-1'));
    expect(toggle('execute')?.getAttribute('aria-expanded')).toBe('true');
    // Another chat's item of the same id is its own.
    await act(async () => root.render(createElement('div')));
    await show(make('chat-open-2'));
    expect(toggle('execute')?.getAttribute('aria-expanded')).toBe('false');
    // Closed again, it comes back closed.
    await act(async () => root.render(createElement('div')));
    await show(make('chat-open-1'));
    await click(toggle('execute'));
    await act(async () => root.render(createElement('div')));
    await show(make('chat-open-1'));
    expect(toggle('execute')?.getAttribute('aria-expanded')).toBe('false');
  });

  it('names what a read, a search and a fetch act on in one line, and opens a location', async () => {
    const s = new FakeSource();
    s.emit(
      call({
        toolCallId: 'r',
        title: 'Read a.ts',
        kind: 'read',
        status: 'completed',
        locations: [{ path: '/home/u/p/src/a.ts', line: 3 }],
      }),
      callUpdate({ toolCallId: 'r', content: [{ type: 'content', content: text('const a = 1;') }] }),
      call({ toolCallId: 's', title: 'Grep', kind: 'search', status: 'completed', rawInput: { pattern: 'TODO', path: '/home/u/p' } }),
      call({ toolCallId: 'f', title: 'Fetch', kind: 'fetch', status: 'completed', rawInput: { url: 'https://example.com/doc' } }),
      callUpdate({ toolCallId: 'f', content: [{ type: 'content', content: text('# Doc\n\n| k | v |\n|---|---|\n| a | b |') }] }),
    );
    const onOpenFile = vi.fn();
    await show(s, { onOpenFile });
    const path = q<HTMLButtonElement>('.conv-tool[data-kind="read"] button.conv-path')!;
    expect(path.querySelector('.conv-path-name')?.textContent).toBe('a.ts:3');
    expect(path.querySelector('.conv-path-dir')?.textContent).toBe('…/p/src');
    await click(path);
    expect(onOpenFile).toHaveBeenCalledWith('/home/u/p/src/a.ts', 3);
    expect(q('.conv-tool[data-kind="search"] .conv-tool-subject')?.textContent).toBe('TODO');
    expect(q('.conv-tool[data-kind="fetch"] .conv-tool-subject')?.textContent).toBe('https://example.com/doc');
    await click(toggle('read'));
    expect(q('.conv-tool[data-kind="read"] .conv-pre')?.textContent).toBe('const a = 1;');
    await click(toggle('fetch'));
    await until(() => q('.conv-tool[data-kind="fetch"] table'));
  });

  it('groups a task with its prompt, and shows another tool’s input as JSON', async () => {
    const s = new FakeSource();
    s.emit(
      call({
        toolCallId: 'k',
        title: 'Explore the code',
        kind: 'think',
        status: 'completed',
        rawInput: { description: 'Explore the code', prompt: 'Find X' },
      }),
      callUpdate({ toolCallId: 'k', content: [{ type: 'content', content: text('Found **X**') }] }),
      call({ toolCallId: 'o', title: 'mcp__github__search', kind: 'other', status: 'completed', rawInput: { q: 'repo:x', n: 3 } }),
    );
    await show(s);
    expect(q('.conv-tool[data-kind="think"] .conv-tool-label')?.textContent).toBe('Explore the code');
    expect(q('.conv-tool[data-kind="think"] .conv-tool-subject')).toBeNull();
    await click(toggle('think'));
    expect(q('.conv-tool[data-kind="think"] .conv-prompt')?.textContent).toBe('Find X');
    await until(() => q('.conv-tool[data-kind="think"] strong')?.textContent === 'X');
    expect(q('.conv-tool[data-kind="other"] .conv-tool-label')?.textContent).toBe('mcp__github__search');
    await click(toggle('other'));
    expect(q('.conv-tool[data-kind="other"] .conv-pre')?.textContent).toBe(JSON.stringify({ q: 'repo:x', n: 3 }, null, 2));
  });

  it('draws an edit’s diff from its texts before and after', async () => {
    const s = new FakeSource();
    s.emit(
      call({ toolCallId: 'e', title: 'Edit', kind: 'edit', status: 'completed', locations: [{ path: '/p/a.txt' }] }),
      callUpdate({
        toolCallId: 'e',
        content: [{ type: 'diff', path: '/p/a.txt', oldText: 'one\ntwo\nthree\n', newText: 'one\n2\nthree\nfour\n' }],
      }),
    );
    await show(s);
    expect(q('.conv-stat')?.textContent).toBe('+2 −1');
    await click(toggle('edit'));
    expect(qa('.conv-dl').map((l) => `${l.dataset.op}${l.textContent}`)).toEqual([' one', '-two', '+2', ' three', '+four']);
    expect(qa('.conv-dl.add')).toHaveLength(2);
    expect(qa('.conv-dl.del')).toHaveLength(1);
  });

  it('draws a new file whole, and a patch by its lines', async () => {
    const s = new FakeSource();
    const patch = ['diff --git a/x.ts b/x.ts', '--- a/x.ts', '+++ b/x.ts', '@@ -1,2 +1,2 @@', ' keep', '-old', '+new'].join('\n');
    s.emit(
      call({
        toolCallId: 'w',
        title: 'Write',
        kind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', path: '/p/n.txt', oldText: null, newText: 'a\nb\n' }],
      }),
      call({
        toolCallId: 'p',
        title: 'Patch',
        kind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', changes: [{ operation: 'modify', path: '/p/x.ts' }], patch: { format: 'git_patch', text: patch } }],
      }),
    );
    await show(s);
    const [write, pat] = qa('.conv-tool[data-kind="edit"]');
    // No locations: the diffs name the files.
    expect(write.querySelector('.conv-path-name')?.textContent).toBe('n.txt');
    expect(pat.querySelector('.conv-path-name')?.textContent).toBe('x.ts');
    expect(pat.querySelector('.conv-stat')?.textContent).toBe('+1 −1');
    await click(write.querySelector('.conv-toggle'));
    expect(write.textContent).toContain(t('conversation.diff.newFile'));
    expect(Array.from(write.querySelectorAll<HTMLElement>('.conv-dl')).map((l) => `${l.dataset.op}${l.textContent}`)).toEqual(['+a', '+b']);
    await click(pat.querySelector('.conv-toggle'));
    expect(Array.from(pat.querySelectorAll<HTMLElement>('.conv-dl')).map((l) => `${l.className.split(' ')[1]}:${l.textContent}`)).toEqual([
      'meta:diff --git a/x.ts b/x.ts',
      'meta:--- a/x.ts',
      'meta:+++ b/x.ts',
      'hunk:@@ -1,2 +1,2 @@',
      'ctx:keep',
      'del:old',
      'add:new',
    ]);
  });

  it('draws a patch’s lines outside hunks with their first character', async () => {
    const s = new FakeSource();
    const patch = [
      'note before',
      '*** Begin Patch',
      '*** Add File: n.txt',
      '+hi',
      '*** Update File: a.py',
      '@@ def f',
      ' keep',
      '-a',
      '+b',
      '*** End Patch',
    ];
    s.emit(
      call({
        toolCallId: 'p',
        title: 'Patch',
        kind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', changes: [], patch: { format: 'apply_patch', text: patch.join('\n') } }],
      }),
    );
    await show(s);
    await click(toggle('edit'));
    expect(qa('.conv-dl').map((l) => l.textContent)).toEqual([
      'note before',
      '*** Begin Patch',
      '*** Add File: n.txt',
      'hi',
      '*** Update File: a.py',
      '@@ def f',
      'keep',
      'a',
      'b',
      '*** End Patch',
    ]);
  });

  it('compares a long text diff only when its call is opened', async () => {
    const s = new FakeSource();
    const lines = (p: string) => Array.from({ length: 1000 }, (_, i) => `${p}${i}`).join('\n');
    s.emit(
      call({
        toolCallId: 'w',
        title: 'Write',
        kind: 'edit',
        status: 'completed',
        locations: [{ path: '/p/big.txt' }],
        content: [{ type: 'diff', path: '/p/big.txt', oldText: lines('old '), newText: lines('new ') }],
      }),
      call({
        toolCallId: 'x',
        title: 'Write',
        kind: 'edit',
        status: 'completed',
        locations: [{ path: '/p/huge.txt' }],
        content: [
          {
            type: 'diff',
            path: '/p/huge.txt',
            oldText: 'a\n',
            newText: Array.from({ length: MAX_DIFF_LINES + 5 }, (_, i) => `l${i}`).join('\n'),
          },
        ],
      }),
    );
    await show(s);
    const [big, huge] = qa('.conv-tool[data-kind="edit"]');
    // 1000 × 1000 lines to compare: no count on the closed row.
    expect(big.querySelector('.conv-stat')).toBeNull();
    // Too long to compare at all: counted as all removed, then added.
    expect(huge.querySelector('.conv-stat')?.textContent).toBe(`+${MAX_DIFF_LINES + 5} −1`);
    await click(big.querySelector('.conv-toggle'));
    expect(big.querySelector('.conv-stat')?.textContent).toBe('+1000 −1000');
    // Nothing in common: the old lines removed, then the new ones added, the first 800 drawn.
    expect(big.querySelectorAll('.conv-dl.del')).toHaveLength(800);
    // Closed again, the count stays.
    await click(big.querySelector('.conv-toggle'));
    expect(big.querySelector('.conv-stat')?.textContent).toBe('+1000 −1000');
  });
});

describe('the conversation view’s composer', () => {
  it('sends on Enter and not on Shift+Enter, Alt+Enter or while composing', async () => {
    const s = new FakeSource();
    await show(s);
    await type('hello\n');
    expect((await key({ shiftKey: true })).defaultPrevented).toBe(false);
    await key({ isComposing: true });
    await key({ keyCode: 229 });
    expect(s.send).not.toHaveBeenCalled();
    const ta = q<HTMLTextAreaElement>('textarea')!;
    ta.setSelectionRange(5, 5);
    const alt = await key({ altKey: true });
    expect(alt.defaultPrevented).toBe(true);
    expect(ta.value).toBe('hello\n\n');
    expect(s.send).not.toHaveBeenCalled();
    await type('hello');
    await key({});
    expect(s.send).toHaveBeenCalledWith([text('hello')], expect.any(String));
    expect(ta.value).toBe('');
    // Each message has an id of its own.
    await type('again');
    await key({});
    expect(s.send.mock.calls[1][1]).not.toBe(s.send.mock.calls[0][1]);
    // Nothing to send.
    await type('  \n ');
    await key({});
    expect(s.send).toHaveBeenCalledTimes(2);
  });

  it('keeps the text greyed while sending, and says when it was not sent', async () => {
    const s = new FakeSource();
    let fail!: (e: Error) => void;
    s.send.mockImplementationOnce(() => new Promise<void>((_, reject) => (fail = reject)));
    await show(s);
    await type('do it');
    await key({});
    const ta = q<HTMLTextAreaElement>('textarea')!;
    expect(ta.readOnly).toBe(true);
    expect(ta.classList.contains('pending')).toBe(true);
    expect(ta.value).toBe('do it');
    expect(q('.conv-send')!.getAttribute('aria-disabled')).toBe('true');
    await act(async () => fail(new Error('no')));
    await settle();
    expect(ta.readOnly).toBe(false);
    expect(ta.value).toBe('do it');
    const alert = q('[role="alert"]')!;
    expect(alert.textContent).toContain(t('conversation.sendFailed'));
    // Dismissed, it goes.
    await click(alert.querySelector('button'));
    expect(q('[role="alert"]')).toBeNull();
    s.send.mockImplementationOnce(async () => {
      throw new Error('again');
    });
    await click(q('.conv-send'));
    expect(q('[role="alert"]')).not.toBeNull();
    // Sent the third time: the text goes, and so does the error.
    await click(q('.conv-send'));
    expect(s.send).toHaveBeenCalledTimes(3);
    expect(ta.value).toBe('');
    expect(q('[role="alert"]')).toBeNull();
  });

  it('says why a message was not sent, by the source’s code', async () => {
    const s = new FakeSource();
    const fail = (code?: string) =>
      s.send.mockImplementationOnce(async () => {
        throw Object.assign(new Error(code ?? 'x'), code ? { code } : {});
      });
    await show(s);
    for (const [code, message] of [
      ['busy', t('conversation.error.busy', { agent: 'Claude Code' })],
      ['offline', t('conversation.error.offline')],
      ['forbidden', t('conversation.error.forbidden')],
      ['too_large', t('conversation.error.too_large')],
      ['some_other', t('conversation.sendFailed')],
      [undefined, t('conversation.sendFailed')],
    ] as const) {
      fail(code);
      await type('do it');
      await key({});
      expect(q('[role="alert"] > span')!.textContent).toBe(message);
      // The text stays to be sent again.
      expect(q<HTMLTextAreaElement>('textarea')!.value).toBe('do it');
    }
    expect(t('conversation.error.busy', { agent: 'Claude Code' })).toContain('Claude Code');
  });

  it('is read-only, every control disabled, when the view or the source says so', async () => {
    const s = new FakeSource();
    await show(s, { viewOnly: true });
    const ta = q<HTMLTextAreaElement>('textarea')!;
    expect(ta.disabled).toBe(true);
    expect(ta.placeholder).toBe(t('conversation.composer.viewOnly'));
    expect(q('.conv-send')!.getAttribute('aria-disabled')).toBe('true');
    const ro = new FakeSource();
    ro.viewOnly = true;
    await show(ro);
    expect(q<HTMLTextAreaElement>('textarea')!.disabled).toBe(true);
    await show(s);
    expect(q<HTMLTextAreaElement>('textarea')!.disabled).toBe(false);
  });

  it('says why the agent does not run: failed, handed off to a terminal, closed', async () => {
    const s = new FakeSource();
    s.emit({ seq: next(), t: 'state', state: 'failed', error: { code: 'auth_required', message: 'login' } });
    await show(s);
    expect(q('.conv-banner.error')?.textContent).toContain(t('conversation.error.auth_required', { agent: 'Claude Code' }));
    expect(q('.conv-notice.error')).not.toBeNull();
    await emit(s, { seq: next(), t: 'info', chat: { state: 'sleeping', handedOff: true } });
    expect(q('.conv-banner.error')).toBeNull();
    expect(q('.conv-banner')?.textContent).toBe(t('conversation.handedOff', { agent: 'Claude Code' }));
    await emit(s, { seq: next(), t: 'info', chat: { state: 'closed' } });
    expect(q('.conv-banner')?.textContent).toBe(t('conversation.closed'));
  });

  it('stops the agent’s turn while it works, with its button or Escape', async () => {
    const s = new FakeSource();
    // A chat's source says the chat first (ChatSource.subscribe).
    s.emit({ seq: next(), t: 'info', chat: { state: 'idle' } });
    await show(s);
    expect(q('.conv-stop')).toBeNull();
    await key({ key: 'Escape' });
    expect(s.cancel).not.toHaveBeenCalled();
    await emit(s, { seq: next(), t: 'state', state: 'working' });
    expect(q('.conv-working')?.textContent).toBe(t('conversation.working'));
    await click(q('.conv-stop'));
    expect(s.cancel).toHaveBeenCalledTimes(1);
    const esc = await key({ key: 'Escape' });
    expect(esc.defaultPrevented).toBe(true);
    expect(s.cancel).toHaveBeenCalledTimes(2);
    // A stop that failed says so.
    s.cancel.mockImplementationOnce(async () => {
      throw Object.assign(new Error('x'), { code: 'offline' });
    });
    await click(q('.conv-stop'));
    expect(q('[role="alert"]')?.textContent).toContain(t('conversation.error.offline'));
    await emit(s, { seq: next(), t: 'state', state: 'idle' });
    expect(q('.conv-stop')).toBeNull();
    expect(q('.conv-working')).toBeNull();
  });

  it('keeps a draft per source until it is sent', async () => {
    const s = new FakeSource();
    const other = new FakeSource();
    await show(s);
    await type('half a thought');
    await act(async () => root.render(null));
    await show(other);
    expect(q<HTMLTextAreaElement>('textarea')!.value).toBe('');
    await show(s);
    expect(q<HTMLTextAreaElement>('textarea')!.value).toBe('half a thought');
    await key({});
    await act(async () => root.render(null));
    await show(s);
    expect(q<HTMLTextAreaElement>('textarea')!.value).toBe('');
  });

  it('shows how much of the context the session uses and its cost, without rate-limit windows', async () => {
    const s = new FakeSource();
    s.emit(update({ sessionUpdate: 'usage_update', used: 50_000, size: 200_000 }));
    await show(s);
    const meter = q('[role="meter"]')!;
    expect(meter.getAttribute('aria-valuenow')).toBe('25');
    // Its card (the kit's hover card, pinned by a press) says it in full.
    await click(meter);
    const card = document.body.querySelector<HTMLElement>('[data-popover="context"]')!;
    expect(card.textContent).toContain(t('conversation.context', { used: '50k', size: '200k' }));
    expect(card.querySelector('.conv-usage-cost')).toBeNull();
    await click(meter);
    const resets = Math.round(Date.now() / 1000) + 2 * 3600 + 60;
    await emit(s, {
      seq: next(),
      t: 'info',
      chat: {
        usage: {
          used: 1000,
          size: 0,
          cost: { amount: 1.5, currency: 'USD' },
          limits: [
            { id: 'five_hour', label: '5h', usedPercent: 40, resetsAt: resets },
            { id: 'seven_day', windowMinutes: 10080, usedPercent: 91, resetsAt: resets },
          ],
        },
      },
    });
    // No size: tokens; rate-limit windows are rendered in the status bar by the AI Usage plugin, not here (#1).
    expect(q('[role="meter"]')).toBeNull();
    await click(q('.conv-ctx-ring-btn')!);
    const pop = document.body.querySelector<HTMLElement>('[data-popover="context"]')!;
    expect(pop.querySelector('.conv-usage-tokens')?.textContent).toBe(t('conversation.usage.tokens', { n: '1k' }));
    expect(pop.querySelector('.conv-usage-cost')?.textContent).toBe('$1.50');
    expect(pop.querySelector('.conv-usage-limit')).toBeNull();
    await click(q('.conv-ctx-ring-btn')!);
    // The agent's own measure.
    await emit(s, { seq: next(), t: 'info', chat: { usage: { used: 1000, size: 0, percentage: 12 } } });
    expect(q('[role="meter"]')?.getAttribute('aria-valuenow')).toBe('12');
  });

  it('focuses the composer, or the list without one', async () => {
    const s = new FakeSource();
    const ref = createRef<ConversationHandle>();
    await show(s, { ref });
    act(() => ref.current!.focus());
    expect(document.activeElement).toBe(q('textarea'));
    await show(s, { ref, viewOnly: true });
    act(() => ref.current!.focus());
    expect(document.activeElement).toBe(q('[role="log"]'));
  });
});

describe('the conversation view with events of shapes no parser makes', () => {
  it('draws what it can, never an object as text, and does not fail', async () => {
    const s = new FakeSource();
    const obj = { toString: 'no' };
    s.emit(
      null as unknown as SourceEvent,
      42 as unknown as SourceEvent,
      {
        seq: next(),
        t: 'user',
        content: [null, 7, { type: 'text', text: obj }, text('real prompt'), { type: 'image', data: obj, mimeType: obj }],
      } as never,
      { seq: next(), t: 'user', at: obj } as never,
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: obj } }),
      update({ sessionUpdate: 'agent_message_chunk', content: text('real answer'), messageId: 'm1' }),
      update({
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm1',
        content: { type: 'resource_link', uri: obj, name: obj, title: obj },
      }),
      update({
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm1',
        content: { type: 'resource_link', uri: 'file:///p/a.txt', name: obj, title: ['x'] },
      }),
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'resource', resource: obj } }),
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'resource', resource: 'x' } }),
      call({
        toolCallId: 'e',
        title: obj,
        kind: 'edit',
        status: obj,
        locations: [{ path: obj }, null, { path: '/p/b.txt', line: obj }],
        content: [
          { type: 'diff', path: obj, oldText: obj, newText: 'new\n' },
          { type: 'diff', changes: [{ operation: obj, path: '/p/c.txt' }, { operation: 'add', path: obj }, null], patch: obj },
          { type: 'diff', changes: 'x', patch: { text: obj } },
          { type: 'content', content: { type: 'text', text: obj } },
          { type: 'content', content: obj },
        ],
        rawInput: { command: obj, file_path: obj },
      }),
      call({ toolCallId: 'r', kind: 'execute', status: 'failed', rawInput: { command: [obj] }, rawOutput: { exitCode: obj }, _meta: obj }),
      call({ toolCallId: 'o', kind: 'other', title: 'Custom', rawInput: obj }),
      update({ sessionUpdate: 'plan', entries: [{ content: obj }, { content: 'step', status: obj, priority: obj }] }),
      update({ sessionUpdate: 'usage_update', used: obj, size: obj }),
      update({ sessionUpdate: 'session_info_update', title: obj }),
      notice(NOTICES.command, { name: obj, args: obj, output: obj }),
      notice(NOTICES.error, obj),
      notice(STOPPED, { stopReason: obj }),
      { seq: next(), t: 'turn', state: 'error', error: { message: obj } } as never,
      { seq: next(), t: 'turn', state: 'error', error: 'x' } as never,
    );
    await show(s);
    await until(() => q('.conv-agent')?.textContent?.includes('real answer'));
    for (const row of qa('.conv-toggle:not(.static)')) await click(row);
    await settle();
    expect(q('.conv-user-text')?.textContent).toBe('real prompt');
    // The image without its data is a chip; of the links, only the one with a URI as text.
    expect(qa('.conv-user .conv-chip').map((c) => c.textContent)).toEqual([t('conversation.image')]);
    expect(qa('.conv-agent .conv-chip').map((c) => c.getAttribute('data-tip'))).toEqual(['file:///p/a.txt']);
    expect(host.innerHTML).not.toContain('[object Object]');
    expect(host.textContent).toContain('step');
  });
});

/** For tests that draw SHOWN_ITEMS items several times: seconds in jsdom on a 4-vCPU Windows runner. */
const LONG_LIST_MS = 30_000;

describe('the conversation view’s list', () => {
  it(
    'virtualizes long lists to viewport + overscan, scrolls up to earlier items, and asks the source for more',
    async () => {
      const s = new FakeSource();
      for (let i = 0; i < SHOWN_ITEMS + 10; i++) s.emit(prompt(`p${i}`));
      let more = true;
      s.loadEarlier = vi.fn(async () => {
        s.emit({ seq: 1, t: 'user', content: [text('the very first')] });
        return (more = false);
      });
      await show(s);
      // Only a viewport + overscan slice mounts at the tail (far fewer than 300),
      // with a top spacer representing unmounted earlier items.
      const tailNodes = qa('.conv-item');
      expect(tailNodes.length).toBeGreaterThan(0);
      expect(tailNodes.length).toBeLessThan(60);
      expect(q('.conv-spacer-top')).not.toBeNull();
      expect(qa('.conv-user-text').at(-1)?.textContent).toBe(`p${SHOWN_ITEMS + 9}`);
      expect(s.loadEarlier).not.toHaveBeenCalled();

      // Scrolling to the top mounts the first items and exposes the source's Load earlier button.
      const log = q('[role="log"]')!;
      let top = 0;
      Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => 26000 });
      Object.defineProperty(log, 'clientHeight', { configurable: true, get: () => 500 });
      Object.defineProperty(log, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => (top = v) });
      await act(async () => void log.dispatchEvent(new Event('scroll')));
      expect(qa('.conv-item').length).toBeLessThan(60);
      expect(q('.conv-user-text')?.textContent).toBe('p0');
      expect(q('.conv-spacer-top')).toBeNull();
      expect(q('.conv-spacer-bottom')).not.toBeNull();
      expect(s.loadEarlier).not.toHaveBeenCalled();

      // Requesting earlier from the source prepends the older item and hides the button once exhausted.
      await click(q('.conv-earlier button'));
      await settle();
      expect(s.loadEarlier).toHaveBeenCalledTimes(1);
      expect(more).toBe(false);
      // Re-anchor to top in jsdom where scrollHeight is mocked flat.
      top = 0;
      await act(async () => void log.dispatchEvent(new Event('scroll')));
      expect(q('.conv-user-text')?.textContent).toBe('the very first');
      expect(qa('.conv-item').length).toBeLessThan(60);
      expect(q('.conv-earlier')).toBeNull();
    },
    LONG_LIST_MS,
  );

  it('offers the latest when the user scrolled away from it', async () => {
    const s = new FakeSource();
    s.emit(prompt('a'), say('b'));
    await show(s);
    const log = q('[role="log"]')!;
    let top = 0;
    Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => 2000 });
    Object.defineProperty(log, 'clientHeight', { configurable: true, get: () => 500 });
    Object.defineProperty(log, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => (top = v) });
    await act(async () => void log.dispatchEvent(new Event('scroll')));
    expect(q('.conv-jump')).not.toBeNull();
    // New items do not move a list the user scrolled away from.
    await emit(s, say('c'));
    expect(top).toBe(0);
    await click(q('.conv-jump'));
    expect(top).toBe(2000);
    await act(async () => void log.dispatchEvent(new Event('scroll')));
    expect(q('.conv-jump')).toBeNull();
  });

  // Sending is going on with the conversation: the list goes to its end
  // and follows the message as it arrives, a queued one too; the handle's
  // scrollToEnd does the same (the terminal preview's, after it sent).
  it('goes to its end when the user sends a message, queued too, and when its handle asks', async () => {
    const s = new FakeSource();
    s.emit(prompt('a'), say('b'));
    const ref = createRef<ConversationHandle>();
    await show(s, { ref });
    const log = q('[role="log"]')!;
    let height = 2000;
    let top = 0;
    Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => height });
    Object.defineProperty(log, 'clientHeight', { configurable: true, get: () => 500 });
    Object.defineProperty(log, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => (top = Math.min(v, height - 500)) });
    const away = async () => {
      top = 0;
      await act(async () => void log.dispatchEvent(new Event('scroll')));
      expect(q('.conv-jump')).not.toBeNull();
    };
    const sendText = async (value: string) => {
      const ta = q<HTMLTextAreaElement>('textarea')!;
      await act(async () => setValue(ta, value));
      await act(async () => void ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
      await settle();
    };

    await away();
    await sendText('next');
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(top).toBe(1500);
    expect(q('.conv-jump')).toBeNull();
    // The message arrives after the send: the list follows it.
    height = 2400;
    await emit(s, prompt('next'));
    expect(top).toBe(1900);

    // Queued while a turn runs: the same.
    await emit(s, { seq: next(), t: 'info', chat: { state: 'working', capabilities: { queue: true } } } as ChatEvent);
    await away();
    await sendText('later');
    expect((s.send.mock.calls[1] as unknown[])[2]).toBe('queue');
    expect(top).toBe(1900);
    expect(q('.conv-jump')).toBeNull();

    await away();
    await act(async () => ref.current!.scrollToEnd());
    expect(top).toBe(1900);
    expect(q('.conv-jump')).toBeNull();
  });

  it('leaves the end on the smallest move up, so new output no longer pulls a slow scroll back; a wheel up leaves it at once', async () => {
    const s = new FakeSource();
    s.emit(prompt('a'), say('b'));
    await show(s);
    const log = q('[role="log"]')!;
    let height = 2000;
    let top = 1500;
    Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => height });
    Object.defineProperty(log, 'clientHeight', { configurable: true, get: () => 500 });
    Object.defineProperty(log, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => (top = Math.min(v, height - 500)) });
    const scrolled = () => act(async () => void log.dispatchEvent(new Event('scroll')));
    await scrolled();
    expect(q('.conv-jump')).toBeNull();
    // Content that got shorter clamps the list at its end: still there.
    height = 1990;
    top = 1490;
    await scrolled();
    expect(q('.conv-jump')).toBeNull();
    // Three pixels up, well within the slack: away, and output stays put.
    top = 1487;
    await scrolled();
    expect(q('.conv-jump')).not.toBeNull();
    height = 2400;
    await emit(s, say('c'));
    expect(top).toBe(1487);
    // Back down near the end: it holds there again.
    top = 1890;
    await scrolled();
    expect(q('.conv-jump')).toBeNull();
    // A wheel up leaves the end before any scroll event says so.
    await act(async () => void log.dispatchEvent(new WheelEvent('wheel', { deltaY: -4, bubbles: true })));
    expect(q('.conv-jump')).not.toBeNull();
    height = 2600;
    await emit(s, say('d'));
    expect(top).toBe(1890);
  });

  it('a wheel up that moves the list a few pixels stays away: neither its scroll within the slack nor output drawn in the frame of the move pulls it back', async () => {
    const s = new FakeSource();
    s.emit(prompt('a'), say('b'));
    await show(s);
    const log = q('[role="log"]')!;
    let height = 2000;
    let top = 1500;
    Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => height });
    Object.defineProperty(log, 'clientHeight', { configurable: true, get: () => 500 });
    Object.defineProperty(log, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => (top = Math.min(v, height - 500)) });
    const scrolled = () => act(async () => void log.dispatchEvent(new Event('scroll')));
    const wheel = (deltaY: number) => act(async () => void log.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true })));
    await scrolled();
    // The wheel, then the scroll it makes: 4 px up, within the slack.
    await wheel(-4);
    top = 1496;
    await scrolled();
    expect(q('.conv-jump')).not.toBeNull();
    height = 2400;
    await emit(s, say('c'));
    expect(top).toBe(1496);

    // At the end again, output comes and is followed, before the scroll
    // event that tells of it; the wheel up in that frame moves the list up
    // less than the output moved it down.
    await click(q('.conv-jump'));
    await scrolled();
    expect(top).toBe(1900);
    height = 2500;
    await emit(s, say('d'));
    expect(top).toBe(2000);
    await wheel(-4);
    top = 1996;
    await scrolled();
    expect(q('.conv-jump')).not.toBeNull();
    height = 2600;
    await emit(s, say('e'));
    expect(top).toBe(1996);
    // A move up within a pixel of the end (a trackpad's slowest) leaves it too.
    await click(q('.conv-jump'));
    await scrolled();
    await wheel(-0.5);
    top = 2099.5;
    await scrolled();
    expect(q('.conv-jump')).not.toBeNull();

    // The scroll told before its wheel event: the move up is the user's still.
    await click(q('.conv-jump'));
    await scrolled();
    top = 2096;
    await scrolled();
    await wheel(-4);
    top = 2092;
    await scrolled();
    expect(q('.conv-jump')).not.toBeNull();
    height = 2650;
    await emit(s, say('e2'));
    expect(top).toBe(2092);
    height = 2600;

    // Brought back down near the end by the user: it holds there again.
    await wheel(4);
    top = 2090;
    await scrolled();
    expect(q('.conv-jump')).toBeNull();
    height = 2700;
    await emit(s, say('f'));
    expect(top).toBe(2200);
  });

  it(
    'keeps the item read away from the end mounted while new items arrive without growing DOM count',
    async () => {
      const s = new FakeSource();
      for (let i = 0; i < SHOWN_ITEMS; i++) s.emit(prompt(`p${i}`));
      await show(s);
      const log = q('[role="log"]')!;
      let top = 0;
      Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => 20000 });
      Object.defineProperty(log, 'clientHeight', { configurable: true, get: () => 500 });
      Object.defineProperty(log, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => (top = v) });
      await act(async () => void log.dispatchEvent(new Event('scroll')));
      expect(q('.conv-jump')).not.toBeNull();
      expect(q('.conv-user-text')?.textContent).toBe('p0');
      const countBefore = qa('.conv-item').length;
      expect(countBefore).toBeLessThan(60);
      for (let i = SHOWN_ITEMS; i < SHOWN_ITEMS + 5; i++) await emit(s, prompt(`p${i}`));
      // The reader's item stays anchored at the top and mounted DOM count stays bounded.
      expect(q('.conv-user-text')?.textContent).toBe('p0');
      expect(qa('.conv-item')).toHaveLength(countBefore);
      // Back at the end the window holds the newest tail again.
      await click(q('.conv-jump'));
      expect(qa('.conv-item').length).toBeLessThan(60);
      expect(qa('.conv-user-text').at(-1)?.textContent).toBe(`p${SHOWN_ITEMS + 4}`);
    },
    LONG_LIST_MS,
  );

  it('pauses event flushing while hidden and catches up in one commit when shown again', async () => {
    const s = new FakeSource();
    s.emit(prompt('initial'));
    let commits = 0;
    const render = async (shown: boolean) => {
      await act(async () => {
        root.render(
          createElement(
            Profiler,
            { id: 'conv', onRender: () => void commits++ },
            createElement(Conversation, { source: s, kind: 'claude', shown }),
          ),
        );
      });
    };
    await render(true);
    expect(qa('.conv-user-text').map((e) => e.textContent)).toEqual(['initial']);

    // Hide the pane.
    await render(false);
    commits = 0;

    // Stream stored and live events while hidden: zero React commits should occur.
    vi.useFakeTimers();
    try {
      await act(async () => {
        for (let i = 0; i < 10; i++) s.emit(prompt(`queued-${i}`));
        s.emit({ ...say('live-1'), live: true });
        s.emit({ ...say('-2'), live: true });
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(50);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(commits).toBe(0);
    // DOM still shows pre-hide content until shown again.
    expect(qa('.conv-user-text').map((e) => e.textContent)).toEqual(['initial']);

    // Show the pane again: catches up all queued events synchronously in one catch-up commit
    // (1 commit for the prop change + 1 synchronous flush commit = <= 2 total).
    await render(true);
    expect(commits).toBeLessThanOrEqual(2);
    expect(qa('.conv-user-text').at(-1)?.textContent).toBe('queued-9');
    expect(host.textContent).toContain('live-1-2');
  });

  it('starts over when its source starts over', async () => {
    const s = new FakeSource();
    s.emit(prompt('old'));
    await show(s);
    await emit(s, { t: 'reset', seq: 99 }, prompt('new'));
    expect(qa('.conv-user-text').map((e) => e.textContent)).toEqual(['new']);
  });

  it('preserves browsing scroll state across unmount/remount for stopped chats and across shown toggles', async () => {
    const s = new FakeSource();
    s.id = 'chat-scroll-1';
    s.emit(prompt('first'), say('reply one'), prompt('second'), say('reply two'));
    await show(s);
    const log = q('[role="log"]')!;
    let top = 420;
    let hiddenHeight = false;
    Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => (hiddenHeight ? 0 : 2000) });
    Object.defineProperty(log, 'clientHeight', { configurable: true, get: () => (hiddenHeight ? 0 : 500) });
    Object.defineProperty(log, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => (top = v) });
    await act(async () => void log.dispatchEvent(new Event('scroll')));
    expect(q('.conv-jump')).not.toBeNull();

    // Hiding the kept pane (display: none -> clientHeight 0, browser resets scrollTop to 0)
    // and showing it again restores the saved scrollTop before paint.
    hiddenHeight = true;
    top = 0;
    await show(s, { shown: false });
    await act(async () => void log.dispatchEvent(new Event('scroll')));
    hiddenHeight = false;
    await show(s, { shown: true });
    expect(top).toBe(420);
    expect(q('.conv-jump')).not.toBeNull();

    // Unmounting and remounting a stopped chat restores the exact saved scroll position.
    await act(async () => root.unmount());
    root = createRoot(host);
    let restoredTop = 0;
    await act(async () => root.render(createElement(Conversation, { source: s, kind: 'claude' })));
    const log2 = q('[role="log"]')!;
    Object.defineProperty(log2, 'scrollHeight', { configurable: true, get: () => 2000 });
    Object.defineProperty(log2, 'clientHeight', { configurable: true, get: () => 500 });
    Object.defineProperty(log2, 'scrollTop', { configurable: true, get: () => restoredTop, set: (v: number) => (restoredTop = v) });
    // Trigger layout update after mocking jsdom geometry.
    await emit(s, say('more text while away'));
    expect(restoredTop).toBe(420);
    expect(q('.conv-jump')).not.toBeNull();
  });

  it('suppresses empty-state flash while loading and supports bidirectional historical window controls', async () => {
    const s = new FakeSource();
    s.id = 'chat-window-1';
    s.enableWindow({ loading: true, hasEarlier: false, hasLater: false });
    s.loadEarlier = vi.fn(async () => false);
    s.loadLater = vi.fn(async () => {
      s.emit(prompt('newer'));
      s.setWindow({ hasLater: false });
      return false;
    });
    s.jumpToLatest = vi.fn(async () => {
      s.setWindow({ hasLater: false });
    });

    await show(s);
    // While loading with 0 items, shows loading text rather than the empty-chat prompt.
    expect(q('.conv-empty')).not.toBeNull();
    expect(q('.conv-empty')?.textContent).toContain(t('conversation.loading'));
    expect(q('.conv-empty')?.textContent).not.toContain(t('conversation.empty', { agent: 'Claude Code' }));

    // Historical window arrives: hasEarlier + hasLater both true.
    const p1 = prompt('mid one');
    const p2 = prompt('mid two');
    await act(async () => {
      s.emit(p1, p2);
      s.setWindow({ loading: false, hasEarlier: true, hasLater: true });
    });
    await settle();
    expect(q('.conv-empty')).toBeNull();
    expect(q('.conv-earlier button')).not.toBeNull();
    expect(q('.conv-later button')?.textContent).toBe(t('conversation.loadLater'));
    // Jump to latest is always visible while browsing a historical window even when scrolled to bottom of the window.
    expect(q('.conv-jump')).not.toBeNull();

    // Clicking "Jump to latest" delegates to source.jumpToLatest().
    await click(q('.conv-jump'));
    expect(s.jumpToLatest).toHaveBeenCalledTimes(1);

    // Re-enter historical window and test loadLater button.
    await act(async () => s.setWindow({ hasLater: true }));
    await click(q('.conv-later button'));
    await settle();
    expect(s.loadLater).toHaveBeenCalledTimes(1);
    expect(q('.conv-later')).toBeNull();
    expect(host.textContent).toContain('newer');

    // Scrolling away records scrollState with sessionStorage persistence.
    const log = q('[role="log"]')!;
    let top = 250;
    Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => 2000 });
    Object.defineProperty(log, 'clientHeight', { configurable: true, get: () => 500 });
    Object.defineProperty(log, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => (top = v) });
    await act(async () => void log.dispatchEvent(new Event('scroll')));
    expect(peekSavedScroll('chat-window-1')).toMatchObject({ atEnd: false, scrollTop: 250 });

    // Scrolling upward near top auto-triggers loadEarlier.
    await act(async () => s.setWindow({ hasEarlier: true }));
    top = 120;
    await act(async () => void log.dispatchEvent(new Event('scroll')));
    await settle();
    expect(s.loadEarlier).toHaveBeenCalledTimes(1);
  });
});

// The minimap (chat.minimap): a mark for each of the user's messages and
// for each reply of the agent (its last message before the user's next),
// placed by the virtual layout; a click shows the message at the list's top,
// the keyboard staying on the rail (one Tab stop, its arrows moving along
// it); a tooltip with the first line and the time; a mark at its top that
// loads earlier messages; hidden while all is in view, absent when off.
describe('the minimap', () => {
  const at = '2026-01-02T03:04:05Z';
  const user = (text: string): ChatEvent => ({ seq: next(), t: 'user', content: [{ type: 'text', text }], at }) as ChatEvent;
  const marks = () => qa<HTMLButtonElement>('.conv-minimap-mark');

  it('is on unless the setting is off', () => {
    expect(minimapEnabled({})).toBe(true);
    expect(minimapEnabled({ 'chat.minimap': { value: false } } as never)).toBe(false);
    expect(minimapEnabled({ 'chat.minimap': { value: true } } as never)).toBe(true);
  });

  it('marks the user’s messages and the agent’s replies where the layout has them', () => {
    const items = [
      { kind: 'message', id: 'u1', role: 'user', content: [text('  \n first question \nmore')], at },
      { kind: 'message', id: 'a1', role: 'agent', content: [text('looking')] },
      { kind: 'tool', id: 'tool:t1', title: 'ls', content: [], locations: [] },
      { kind: 'message', id: 'a2', role: 'agent', content: [text('the answer')] },
      { kind: 'message', id: 'u2', role: 'user', content: [{ type: 'image', mimeType: 'image/png', data: '' }] },
      { kind: 'message', id: 'a3', role: 'agent', content: [text('x'.repeat(500))] },
    ] as never;
    const measured = new Map([
      ['u1', 100],
      ['a1', 100],
      ['tool:t1', 100],
      ['a2', 100],
      ['u2', 100],
      ['a3', 500],
    ]);
    const got = minimapMarks(items, buildVirtualLayout(items, measured));
    expect(got.map((m) => [m.id, m.role, m.pos])).toEqual([
      ['u1', 'user', 0],
      ['a2', 'agent', 0.3],
      ['u2', 'user', 0.4],
      ['a3', 'agent', 0.5],
    ]);
    expect(got[0]).toMatchObject({ text: 'first question', at });
    expect(got[2].text).toBe('');
    expect(got[3].text).toHaveLength(MARK_TEXT_MAX);
    expect(minimapMarks([], buildVirtualLayout([], new Map()))).toEqual([]);
  });

  it('shows a message on a click, moves along the rail by the keyboard and tells each mark in a tooltip', async () => {
    const s = new FakeSource();
    s.emit(
      user('first question\nmore'),
      say('looking'),
      call({ toolCallId: 't1', title: 'ls', kind: 'read', status: 'completed' }),
      say('the answer'),
      user('second'),
      say('reply two'),
    );
    await show(s, { minimap: true });
    expect(qa('.conv-minimap')).toHaveLength(1);
    expect(q('.conv-minimap [role="toolbar"]')?.getAttribute('aria-label')).toBe(t('conversation.minimap.label'));
    expect(marks().map((m) => m.dataset.role)).toEqual(['user', 'agent', 'user', 'agent']);
    expect(marks()[0].getAttribute('aria-label')).toContain('first question');
    expect(marks()[0].getAttribute('aria-label')).not.toContain('more');
    expect(marks()[1].getAttribute('aria-label')).toContain('the answer');
    // One stop of the Tab key: the newest mark.
    expect(marks().map((m) => m.tabIndex)).toEqual([-1, -1, -1, 0]);

    // All in view: hidden; with more than the view, the part in view drawn.
    const rail = q('.conv-minimap')!;
    expect(rail.hasAttribute('data-fits')).toBe(true);
    const log = q('[role="log"]')!;
    let top = 1500;
    Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => 2000 });
    Object.defineProperty(log, 'clientHeight', { configurable: true, get: () => 500 });
    Object.defineProperty(log, 'scrollTop', {
      configurable: true,
      get: () => top,
      set: (v: number) => (top = Math.max(0, Math.min(v, 1500))),
    });
    await act(async () => void log.dispatchEvent(new Event('scroll')));
    expect(rail.hasAttribute('data-fits')).toBe(false);
    const view = q('.conv-minimap-view')!;
    expect(view.style.top).toBe('75%');
    expect(view.style.height).toBe('25%');

    // A click shows the message at the list's top, the keyboard staying.
    const id = marks()[1].dataset.mark!;
    const item = q(`[data-item="${CSS.escape(id)}"]`)!;
    item.getBoundingClientRect = () => ({
      top: -700,
      bottom: -600,
      left: 0,
      right: 0,
      width: 0,
      height: 100,
      x: 0,
      y: -700,
      toJSON: () => ({}),
    });
    await act(async () => marks()[1].focus());
    await click(marks()[1]);
    expect(top).toBe(1500 - 700 - 12);
    expect(document.activeElement).toBe(marks()[1]);
    await act(async () => void log.dispatchEvent(new Event('scroll')));
    expect(q('.conv-jump')).not.toBeNull();

    // The arrows move along the rail; Home and End to its ends.
    const press = async (k: string) => {
      const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
      await act(async () => void (document.activeElement as HTMLElement).dispatchEvent(ev));
      return ev.defaultPrevented;
    };
    expect(await press('ArrowUp')).toBe(true);
    expect(document.activeElement).toBe(marks()[0]);
    expect(marks().map((m) => m.tabIndex)).toEqual([0, -1, -1, -1]);
    expect(await press('End')).toBe(true);
    expect(document.activeElement).toBe(marks()[3]);
    expect(await press('a')).toBe(false);

    // The tooltip: who, when, and the first line.
    await act(async () => void marks()[0].dispatchEvent(new PointerEvent('pointerover', { bubbles: true })));
    const tip = q('.conv-minimap-tip')!;
    expect(tip.textContent).toContain(t('conversation.you'));
    expect(tip.textContent).toContain('first question');
    expect(q('.conv-minimap-tip-time')?.textContent).toBeTruthy();
  });

  it('loads earlier messages from its top, and is not drawn when off', async () => {
    const s = new FakeSource();
    s.enableWindow({ loading: false, hasEarlier: true, hasLater: false });
    s.loadEarlier = vi.fn(async () => false);
    s.emit(user('one'), say('two'));
    const props = await show(s, { minimap: true });
    const earlier = q<HTMLButtonElement>('.conv-minimap-earlier')!;
    expect(earlier.getAttribute('aria-label')).toBe(t('conversation.loadEarlier'));
    // Earlier messages to go to: shown although all loaded is in view.
    expect(q('.conv-minimap')!.hasAttribute('data-fits')).toBe(false);
    await click(earlier);
    await settle();
    expect(s.loadEarlier).toHaveBeenCalledTimes(1);
    expect(q('.conv-minimap-earlier')).toBeNull();

    await act(async () => root.render(createElement(Conversation, { ...props, minimap: false })));
    expect(q('.conv-minimap')).toBeNull();
  });
});

describe('user message edit & rewind and fork-from-here (#6)', () => {
  it('offers Edit & Rewind (with optional restoreFiles) and Fork from here when idle and capable', async () => {
    const s = new FakeSource();
    const rewind = vi.fn(async () => {});
    const onFork = vi.fn(async () => {});
    Object.assign(s, { rewind });
    const first = prompt('original prompt');
    s.emit(
      { seq: next(), t: 'info', chat: { state: 'idle', capabilities: { rewind: true, rewindFiles: true, fork: true } } },
      first,
      say('answer'),
    );
    await show(s, { onFork });

    const editBtn = q<HTMLButtonElement>(`button[aria-label="${t('conversation.user.editRewind')}"]`)!;
    const forkBtn = q<HTMLButtonElement>(`button[aria-label="${t('conversation.user.forkHere')}"]`)!;
    expect(editBtn).not.toBeNull();
    expect(forkBtn).not.toBeNull();

    // Fork-from-here passes the message seq.
    await click(forkBtn);
    expect(onFork).toHaveBeenCalledWith(first.seq);

    // Clicking Edit & Rewind opens inline editor with warning and restoreFiles checkbox.
    await click(editBtn);
    const input = q<HTMLTextAreaElement>('.conv-edit-input')!;
    expect(input.value).toBe('original prompt');
    expect(q('.conv-edit-warn')?.textContent).toContain(t('conversation.rewind.warning'));
    const restoreBox = q<HTMLInputElement>('.conv-edit-check input[type="checkbox"]')!;
    expect(restoreBox.checked).toBe(false);
    await click(restoreBox);
    expect(restoreBox.checked).toBe(true);
    await act(async () => setValue(input, 'edited prompt'));
    await click(q('.conv-edit-actions .primary'));
    await settle();

    expect(rewind).toHaveBeenCalledWith(first.seq, {
      content: [text('edited prompt')],
      clientId: expect.any(String),
      restoreFiles: true,
    });
    expect(q('.conv-user-edit')).toBeNull();
  });

  it('hides restoreFiles when caps.rewindFiles is false, reports rewind errors, and hides actions while working or read-only', async () => {
    const s = new FakeSource();
    const rewind = vi.fn(async () => {
      throw Object.assign(new Error('offline'), { code: 'offline' });
    });
    const onFork = vi.fn();
    Object.assign(s, { rewind });
    s.emit({ seq: next(), t: 'info', chat: { state: 'idle', capabilities: { rewind: true, rewindFiles: false } } }, prompt('try edit'));
    await show(s, { onFork });

    await click(q(`button[aria-label="${t('conversation.user.editRewind')}"]`));
    expect(q('.conv-edit-check')).toBeNull();
    await click(q('.conv-edit-actions .primary'));
    await settle();
    expect(q('.conv-user-edit [role="alert"]')?.textContent).toBe(t('conversation.error.offline'));

    // Escape closes editor.
    await act(async () => {
      q<HTMLTextAreaElement>('.conv-edit-input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(q('.conv-user-edit')).toBeNull();

    // Edit/rewind/fork buttons are hidden while working, while built-in Copy stays available.
    await emit(s, { seq: next(), t: 'state', state: 'working' });
    expect(q(`button[aria-label="${t('conversation.user.editRewind')}"]`)).toBeNull();
    expect(q(`button[aria-label="${t('conversation.user.rewind')}"]`)).toBeNull();
    expect(q(`button[aria-label="${t('conversation.user.forkHere')}"]`)).toBeNull();
    expect(q(`button[aria-label="${t('conversation.copyMessage')}"]`)).not.toBeNull();

    // Edit/rewind/fork buttons are hidden when viewOnly, while built-in Copy stays available.
    await emit(s, { seq: next(), t: 'state', state: 'idle' });
    await show(s, { onFork, viewOnly: true });
    expect(q(`button[aria-label="${t('conversation.user.editRewind')}"]`)).toBeNull();
    expect(q(`button[aria-label="${t('conversation.user.forkHere')}"]`)).toBeNull();
    expect(q(`button[aria-label="${t('conversation.copyMessage')}"]`)).not.toBeNull();
  });

  it('supports truncate-only native rewind prefilling the composer, reports unsupported rewind on ACP, and warns before lossy in-message fork', async () => {
    // 1. Native rewind-only prefills the rewound prompt text into the composer.
    const nativeSrc = new FakeSource();
    nativeSrc.id = 'native-rewind-chat';
    const nativeRewind = vi.fn(async () => {});
    Object.assign(nativeSrc, { rewind: nativeRewind });
    const turn = prompt('rewrite this prompt');
    nativeSrc.emit(
      { seq: next(), t: 'info', chat: { state: 'idle', capabilities: { rewind: true, rewindFiles: false, fork: true } } },
      turn,
      say('claude reply'),
    );
    await show(nativeSrc, { kind: 'claude' });

    await click(q<HTMLButtonElement>(`button[aria-label="${t('conversation.user.rewind')}"]`));
    expect(q('[data-edit="rewind"]')).not.toBeNull();
    await click(q('.conv-edit-actions .primary'));
    await settle();
    expect(nativeRewind).toHaveBeenCalledWith(turn.seq, {});
    expect(q<HTMLTextAreaElement>('textarea.conv-input')?.value).toBe('rewrite this prompt');

    // 2. ACP agent without native rewind/fork (agy): shows explicit unsupported rewind notice
    //    (never invokes source.rewind) and warns that in-message fork is lossy before proceeding.
    const agySrc = new FakeSource();
    agySrc.id = 'acp-unsupported-chat';
    const agyRewind = vi.fn(async () => {});
    const onFork = vi.fn();
    Object.assign(agySrc, { rewind: agyRewind });
    const agyTurn = prompt('agy prompt');
    agySrc.emit(
      { seq: next(), t: 'info', chat: { state: 'idle', capabilities: { rewind: false, rewindFiles: false, fork: false } } },
      agyTurn,
      say('agy reply'),
      notice(CHAT_NOTICES.forked, { native: false }),
    );
    await show(agySrc, { kind: 'agy', onFork });

    expect(qa('.conv-notice-text').map((n) => n.textContent)).toContain(t('conversation.notice.forkedLossy'));
    expect(q(`button[aria-label="${t('conversation.user.editRewind')}"]`)).toBeNull();
    const unsupBtn = q<HTMLButtonElement>(`button[aria-label="${t('conversation.user.rewindUnsupported', { agent: 'Antigravity' })}"]`)!;
    expect(unsupBtn).not.toBeNull();
    expect(unsupBtn.classList.contains('is-unsupported')).toBe(true);
    await click(unsupBtn);
    expect(q('[data-edit="info"]')?.textContent).toContain(t('conversation.rewind.unsupported', { agent: 'Antigravity' }));
    expect(agyRewind).not.toHaveBeenCalled();
    await click(q('[data-edit="info"] .conv-edit-actions button'));
    expect(q('[data-edit="info"]')).toBeNull();

    // Clicking Fork on a lossy turn opens inline confirmation rather than forking immediately.
    const forkBtn = q<HTMLButtonElement>(`button[aria-label="${t('conversation.user.forkHere')}"]`)!;
    expect(forkBtn.dataset.lossy).toBe('true');
    await click(forkBtn);
    expect(onFork).not.toHaveBeenCalled();
    expect(q('.conv-user-fork-lossy')?.textContent).toContain(t('conversation.fork.lossyWarning', { agent: 'Antigravity' }));
    await click(q('.conv-user-fork-lossy .conv-edit-actions .primary'));
    await settle();
    expect(onFork).toHaveBeenCalledWith(agyTurn.seq);

    // 3. ACP agent with full-session fork only (kimi): earlier turn warns lossy, last turn forks natively without warning.
    const kimiSrc = new FakeSource();
    kimiSrc.id = 'kimi-fork-chat';
    const onKimiFork = vi.fn();
    const k1 = prompt('kimi first');
    const k2 = prompt('kimi second');
    kimiSrc.emit(
      { seq: next(), t: 'info', chat: { state: 'idle', capabilities: { rewind: false, rewindFiles: false, fork: true } } },
      k1,
      say('kimi a1'),
      k2,
      say('kimi a2'),
    );
    await show(kimiSrc, { kind: 'kimi', onFork: onKimiFork });
    const forkBtns = qa<HTMLButtonElement>(`button[aria-label="${t('conversation.user.forkHere')}"]`);
    expect(forkBtns).toHaveLength(2);
    expect(forkBtns[0].dataset.lossy).toBe('true');
    expect(forkBtns[1].dataset.lossy).toBeUndefined();
    await click(forkBtns[1]);
    expect(onKimiFork).toHaveBeenCalledWith(k2.seq);
    expect(q('.conv-user-fork-lossy')).toBeNull();
    await click(forkBtns[0]);
    expect(onKimiFork).toHaveBeenCalledTimes(1);
    expect(q('.conv-user-fork-lossy')).not.toBeNull();
  });
});

describe('Batch 2 chat UX: copy buttons, tool path links, and virtualizer selection preservation', () => {
  it('provides built-in Copy buttons on AgentMessage, UserMessage, Plan, and ToolCallView even without AI plugin', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });

    const s = new FakeSource();
    s.emit(
      prompt('Check **src/a.ts**'),
      say('Reply with `code` and **bold**.', 'm1'),
      update({
        sessionUpdate: 'plan',
        entries: [
          { content: 'Step one', status: 'completed', priority: 'high' },
          { content: 'Step two', status: 'pending', priority: 'medium' },
        ],
      }),
      call({
        toolCallId: 't1',
        title: 'Run tests',
        kind: 'execute',
        status: 'completed',
        rawInput: { command: 'pnpm test' },
      }),
      callUpdate({
        toolCallId: 't1',
        content: [{ type: 'content', content: text('\x1b[32mPASS\x1b[0m src/a.ts:12:4\n') }],
      }),
    );
    await show(s);
    await until(() => q('.conv-agent .conv-agent-actions button'));

    // Agent message copy button copies raw Markdown and shows copied state.
    const agentCopy = q<HTMLButtonElement>(`.conv-agent button[aria-label="${t('conversation.copyMessage')}"]`)!;
    expect(agentCopy).not.toBeNull();
    await click(agentCopy);
    expect(writeText).toHaveBeenLastCalledWith('Reply with `code` and **bold**.');
    expect(agentCopy.dataset.copied).toBe('true');

    // User message copy button copies raw Markdown.
    const userCopy = q<HTMLButtonElement>(`.conv-user button[aria-label="${t('conversation.copyMessage')}"]`)!;
    await click(userCopy);
    expect(writeText).toHaveBeenLastCalledWith('Check **src/a.ts**');

    // Plan copy button copies Markdown task list.
    const planCopy = q<HTMLButtonElement>(`.conv-plan button[aria-label="${t('conversation.copyPlan')}"]`)!;
    await click(planCopy);
    expect(writeText).toHaveBeenLastCalledWith('- [x] Step one\n- [ ] Step two');

    // Tool call copy button copies cleaned command output lazily even before expanding.
    const toolCopy = q<HTMLButtonElement>(`.conv-tool button[aria-label="${t('conversation.copyTool')}"]`)!;
    await click(toolCopy);
    expect(writeText).toHaveBeenLastCalledWith('PASS src/a.ts:12:4\n');
  });

  it('linkifies compiler and stack-trace file locations inside tool output <pre> blocks', async () => {
    const onOpenFile = vi.fn();
    const s = new FakeSource();
    s.emit(
      call({
        toolCallId: 'exec1',
        title: 'Build',
        kind: 'execute',
        status: 'failed',
        rawInput: { command: 'tsc' },
      }),
      callUpdate({
        toolCallId: 'exec1',
        content: [
          {
            type: 'content',
            content: text('src/foo.ts:42:10 - error TS2345\n  File "/abs/app.py", line 7\n'),
          },
        ],
      }),
    );
    await show(s, { base: { m: 'box', dir: '/home/u/proj', home: '/home/u' }, onOpenFile });
    await click(toggle('execute'));
    const pre = q('.conv-tool .conv-pre')!;
    expect(pre.textContent).toBe('src/foo.ts:42:10 - error TS2345\n  File "/abs/app.py", line 7\n');
    const links = qa<HTMLAnchorElement>('.conv-tool .conv-pre .conv-file-link');
    expect(links.map((a) => a.textContent)).toEqual(['src/foo.ts:42:10', '/abs/app.py']);

    await click(links[0]);
    expect(onOpenFile).toHaveBeenLastCalledWith('/home/u/proj/src/foo.ts', 42, 10);

    await click(links[1]);
    expect(onOpenFile).toHaveBeenLastCalledWith('/abs/app.py', 7);
  });

  it('places data-select-scope on .conv-scroll and preserves selection-anchored items across virtualizer scroll', async () => {
    const s = new FakeSource();
    const count = 120;
    for (let i = 0; i < count; i++) s.emit(prompt(`msg-${i}`));
    await show(s);

    const log = q('.conv-scroll')!;
    const list = q('.conv-list')!;
    expect(log.hasAttribute('data-select-scope')).toBe(true);
    expect(list.hasAttribute('data-select-scope')).toBe(false);

    const totalH = 12_000;
    let top = 0;
    Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => totalH });
    Object.defineProperty(log, 'clientHeight', { configurable: true, get: () => 500 });
    Object.defineProperty(log, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => (top = v) });

    // Scroll to the top so item 0 is mounted.
    top = 0;
    await act(async () => void log.dispatchEvent(new Event('scroll')));
    await settle();
    const firstItem = q('[data-item]')!;
    expect(firstItem.textContent).toContain('msg-0');

    // Select text inside item 0, then scroll far down (where virtualizer would otherwise unmount item 0).
    const range = document.createRange();
    range.selectNodeContents(firstItem);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    onTestFinished(() => window.getSelection()?.removeAllRanges());

    top = 7000;
    await act(async () => void log.dispatchEvent(new Event('scroll')));
    await settle();

    // Item 0 stays mounted and selection anchor remains connected!
    expect(firstItem.isConnected).toBe(true);
    expect(sel.anchorNode?.isConnected).toBe(true);

    // Clearing the selection relaxes the virtualizer back to bounded O(viewport) items.
    sel.removeAllRanges();
    await act(async () => void document.dispatchEvent(new Event('selectionchange')));
    await settle();
    expect(firstItem.isConnected).toBe(false);
    expect(qa('.conv-item').length).toBeLessThan(60);

    // Active pointer-down drag also pins the item even before a selection range forms.
    const currentTopItem = q('[data-item]')!;
    await act(async () => {
      currentTopItem.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, buttons: 1 }));
    });
    top = 0;
    await act(async () => void log.dispatchEvent(new Event('scroll')));
    await settle();
    expect(currentTopItem.isConnected).toBe(true);
    await act(async () => {
      window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0, buttons: 0 }));
    });
    await settle();
    expect(currentTopItem.isConnected).toBe(false);
  });

  it('offers an Open Settings link on fullAccessOff notices when conversationHost.openSettings is set', async () => {
    const openSettings = vi.fn();
    const prev = conversationHost.openSettings;
    setConversationHost({ openSettings });
    try {
      const s = new FakeSource();
      s.emit(notice(CHAT_NOTICES.fullAccessOff));
      await show(s, { base: { m: 'm1', dir: '/w' } });
      const btn = [...qa<HTMLButtonElement>('.conv-notice .conv-link')].find(
        (b) => b.textContent === t('conversation.notice.openSettings'),
      )!;
      expect(btn).not.toBeNull();
      await click(btn);
      expect(openSettings).toHaveBeenCalledWith({ page: 'chat', machine: 'm1', row: 'chat.allowFullAccess' });
    } finally {
      setConversationHost({ openSettings: prev });
    }
  });
});
