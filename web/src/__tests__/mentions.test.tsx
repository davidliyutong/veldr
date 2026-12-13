// @vitest-environment jsdom
//
// `@` mentions (web/src/mentions): one source for every multi-line input
// that takes them. The `@` word at the caret; what each kind inserts in a
// chat (what its agent can use) and in a plain field (a commit message);
// the desktop page's machines and terminals (by their tabs' names, the
// input's machine first; a terminal's screen, never its scrollback); the
// list of a plain field (typing filters, arrows move, Enter and Tab take,
// Escape closes, the field keeps the keyboard); and the chat composer's
// list, which offers terminals and machines after its files.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, createRef, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { clearDrafts, Composer, type ComposerProps } from '../conversation/Composer';
import type { ContentBlock, SourceEvent } from '../conversation/model';
import type { ChatSource, FileSuggestion } from '../conversation/source';
import type { MachineState } from '../lib/machine';
import { installDesktopMentions, MAX_SCREEN, screenOf } from '../mentions/desktop';
import { fenceFor, mentionInsert, placeMention } from '../mentions/insert';
import { mentionAt, rankByName, registerMentions, suggestMentions, type Mention, type MentionProvider } from '../mentions/model';
import { useMentionField } from '../mentions/useMentions';
import { setLocale, t } from '../i18n';
import { registerPane } from '../state/panes';
import { useStore } from '../state/store';
import { terms, useTerms } from '../state/terms';
import * as L from '../workbench/layout';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const off: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  for (const f of off.splice(0)) f();
  clearDrafts();
  setLocale('en');
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const q = <E extends Element = HTMLElement>(sel: string) => document.body.querySelector<E>(sel as never) as E | null;
const qa = (sel: string) => Array.from(document.body.querySelectorAll<HTMLElement>(sel));
// The clock is the test's (files are asked for SUGGEST_MS after a key).
const settle = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
/** Moves the clock on until fn holds. */
async function until(fn: () => unknown) {
  for (let i = 0; i < 100; i++) {
    if (fn()) return;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
  }
  expect(fn()).toBeTruthy();
}
const options = () => qa('[role="option"]').map((o) => o.querySelector('.picker-label')?.textContent);
const field = () => q<HTMLTextAreaElement>('textarea')!;
/** Types the text as the user would: the value, the caret at its end. */
async function type(value: string) {
  await act(async () => {
    const ta = field();
    ta.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, value);
    ta.setSelectionRange(value.length, value.length);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle();
}
async function key(init: KeyboardEventInit) {
  let ev!: KeyboardEvent;
  await act(async () => {
    ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    field().dispatchEvent(ev);
  });
  await settle();
  return ev;
}

/** A provider of fixed mentions, matched by name. */
function fake(list: Mention[], content?: MentionProvider['content']): MentionProvider {
  return { suggest: (query) => rankByName(list, query, (x) => x.label), content };
}
const machine = (m: string, label: string, address?: string): Mention => ({
  ref: { kind: 'machine', m },
  label,
  ...(address ? { detail: address, address } : {}),
});
const terminal = (m: string, id: string, label: string, detail?: string): Mention => ({
  ref: { kind: 'terminal', m, terminal: id },
  label,
  ...(detail ? { detail } : {}),
});

describe('the @ word at the caret', () => {
  it('begins at an @ that begins a word, and ends where the word does', () => {
    expect(mentionAt('look at @src/a', 14)).toEqual({ start: 8, end: 14, query: 'src/a' });
    expect(mentionAt('@', 1)).toEqual({ start: 0, end: 1, query: '' });
    // The caret inside the word: the word runs on to its end.
    expect(mentionAt('see @build now', 7)).toEqual({ start: 4, end: 10, query: 'bu' });
    // An address's @ and a word after a space are not mentions.
    expect(mentionAt('mail me@host', 12)).toBeUndefined();
    expect(mentionAt('@src done', 9)).toBeUndefined();
  });
});

describe('what a mention inserts', () => {
  beforeEach(() => {
    off.push(
      registerMentions(
        'terminal',
        fake([], async () => 'npm test\n12 passing ```'),
      ),
    );
  });

  it('puts inline text in place of the word, one space after; a block on lines of its own', () => {
    expect(placeMention('fix @de now', { start: 4, end: 7 }, { text: 'dev' })).toEqual({ text: 'fix dev now', caret: 8 });
    expect(placeMention('fix @de', { start: 4, end: 7 }, { text: 'dev' })).toEqual({ text: 'fix dev ', caret: 8 });
    expect(placeMention('see @b', { start: 4, end: 6 }, { text: 'out\n', block: true })).toEqual({ text: 'see \nout\n', caret: 9 });
    expect(placeMention('@b\nnext', { start: 0, end: 2 }, { text: 'out', block: true })).toEqual({ text: 'out\nnext', caret: 4 });
  });

  it('fences a screen with more backticks than it holds', () => {
    expect(fenceFor('plain')).toBe('```');
    expect(fenceFor('a ```` b')).toBe('`````');
  });

  it('gives a chat a machine’s ssh target, its own machine as such, and a terminal’s screen under a line naming it', async () => {
    expect(await mentionInsert(machine('gpu', 'gpu', 'me@gpu.lan'), 'chat', { m: 'local' })).toEqual({ text: 'gpu (ssh me@gpu.lan)' });
    expect(await mentionInsert(machine('local', 'laptop'), 'chat', { m: 'local' })).toEqual({
      text: t('mentions.chat.thisMachine', { name: 'laptop' }),
    });
    const ins = await mentionInsert(terminal('local', 't1', 'tests', 'web · laptop'), 'chat');
    expect(ins.block).toBe(true);
    expect(ins.text).toBe(
      `${t('mentions.chat.terminalIn', { name: 'tests', where: 'web · laptop' })}\n\`\`\`\`text\nnpm test\n12 passing \`\`\`\n\`\`\`\``,
    );
  });

  it('gives a plain field names and text without markup', async () => {
    expect(await mentionInsert(machine('gpu', 'gpu', 'me@gpu.lan'), 'plain')).toEqual({ text: 'gpu' });
    expect(await mentionInsert({ ref: { kind: 'file', m: 'local', path: '/r/src/a.ts' }, label: 'src/a.ts' }, 'plain')).toEqual({
      text: 'src/a.ts',
    });
    expect(await mentionInsert(terminal('local', 't1', 'tests'), 'plain')).toEqual({ text: 'npm test\n12 passing ```', block: true });
  });
});

describe('the desktop page’s machines and terminals', () => {
  const layout = (m: string) =>
    L.parseLayout({
      version: 2,
      selected: 0,
      workspaces: [
        {
          id: `w-${m}`,
          name: m === 'local' ? 'web' : 'infra',
          cwd: '',
          selected: 0,
          tabs: [
            { name: 'build', root: { terminal: `${m}-1` }, focused: `${m}-1` },
            {
              name: 'servers',
              root: { split: 'horizontal', ratio: 0.5, children: [{ terminal: `${m}-2` }, { terminal: `${m}-3` }] },
              focused: `${m}-2`,
            },
          ],
        },
      ],
    });
  beforeEach(() => {
    useStore
      .getState()
      .setMachines([
        { id: 'local', label: 'laptop', kind: 'local', status: 'ready' } as unknown as MachineState,
        { id: 'gpu', label: 'gpu', kind: 'ssh', target: 'me@gpu.lan', status: 'ready' } as unknown as MachineState,
      ]);
    useTerms.setState({
      machines: {
        local: { terminals: {}, layout: layout('local') },
        gpu: { terminals: {}, layout: layout('gpu') },
      } as never,
    });
    off.push(installDesktopMentions());
  });
  afterEach(() => {
    useTerms.setState({ machines: {} });
    useStore.getState().setMachines([]);
  });

  it('lists machines by name, an ssh machine with its target', () => {
    const ms = suggestMentions('', {}, ['machine']);
    expect(ms.map((x) => [x.label, x.detail])).toEqual([
      ['laptop', undefined],
      ['gpu', 'me@gpu.lan'],
    ]);
    expect(suggestMentions('gp', {}, ['machine']).map((x) => x.label)).toEqual(['gpu']);
  });

  it('lists terminals by their tabs’ names, each pane of a split tab named too, the input’s machine first', () => {
    const ts = suggestMentions('build', { m: 'gpu' }, ['terminal']);
    expect(ts.map((x) => [x.label, x.detail, x.ref])).toEqual([
      ['build', 'infra · gpu', { kind: 'terminal', m: 'gpu', terminal: 'gpu-1' }],
      ['build', 'web · laptop', { kind: 'terminal', m: 'local', terminal: 'local-1' }],
    ]);
    const split = suggestMentions('servers', { m: 'local' }, ['terminal']).filter((x) => x.ref.m === 'local');
    expect(split.map((x) => (x.ref as { terminal: string }).terminal)).toEqual(['local-2', 'local-3']);
    expect(split.every((x) => x.label.startsWith('servers · '))).toBe(true);
  });

  it('reads a terminal’s screen: the pane’s when one shows it, else the core’s, never with history lines', async () => {
    off.push(
      registerPane('local', 'local-1', {
        focus() {},
        type() {},
        paste() {},
        openFind() {},
        screenText: () => '\n$ make\nok   \n\n',
      }),
    );
    const call = vi.spyOn(terms, 'call').mockResolvedValue({ text: 'remote screen\n' });
    const [shown] = suggestMentions('build', { m: 'local' }, ['terminal']);
    expect(await mentionInsert(shown, 'plain')).toEqual({ text: '$ make\nok', block: true });
    expect(call).not.toHaveBeenCalled();
    const [away] = suggestMentions('build', { m: 'gpu' }, ['terminal']);
    expect(await mentionInsert(away, 'plain')).toEqual({ text: 'remote screen', block: true });
    expect(call).toHaveBeenCalledWith('gpu', 'terminal.read', { terminal: 'gpu-1', lines: 0 });
  });

  it('keeps at most MAX_SCREEN characters of a screen, its last whole lines', () => {
    const long = Array.from({ length: 4000 }, (_, i) => `line ${i}`).join('\n');
    const kept = screenOf(long);
    expect(kept.length).toBeLessThanOrEqual(MAX_SCREEN);
    expect(kept.endsWith('line 3999')).toBe(true);
    expect(kept.startsWith('line ')).toBe(true);
  });
});

/** A plain field that takes mentions, as the commit message does. */
function PlainField({ files, onError }: { files?: (q: string) => Promise<FileSuggestion[]>; onError(msg: string): void }) {
  const [text, setText] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);
  const mention = useMentionField({
    text,
    setText,
    inputRef: ref,
    ctx: { m: 'local', dir: '/r' },
    files: files && ((query) => files(query)),
    style: 'plain',
    placement: 'bottom start',
    onError,
  });
  return (
    <>
      <textarea
        ref={ref}
        value={text}
        {...mention.fieldProps}
        onChange={(e) => {
          setText(e.target.value);
          mention.onCaret(e.target.selectionStart);
        }}
        onSelect={(e) => mention.onCaret(e.currentTarget.selectionStart)}
        onKeyDown={(e) => void mention.onKeyDown(e)}
      />
      {mention.popup}
    </>
  );
}

describe('the list of a plain field', () => {
  const screens: Record<string, string> = { t1: 'PASS 3 tests' };
  beforeEach(() => {
    off.push(registerMentions('machine', fake([machine('gpu', 'gpu', 'me@gpu.lan'), machine('local', 'laptop')])));
    off.push(
      registerMentions(
        'terminal',
        fake([terminal('local', 't1', 'tests'), terminal('local', 't2', 'broken')], async (ref) => {
          const text = screens[(ref as { terminal: string }).terminal];
          if (text === undefined) throw new Error('gone');
          return text;
        }),
      ),
    );
  });

  it('lists the files of its directory, then terminals and machines; the keys move, take and close it, the field keeping the keyboard', async () => {
    const files = vi.fn(async (query: string) =>
      [
        { path: '/r/src/app.ts', label: 'src/app.ts' },
        { path: '/r/src', label: 'src/', isDir: true },
      ].filter((f) => f.label.startsWith(query)),
    );
    const errors: string[] = [];
    await act(async () => root.render(<PlainField files={files} onError={(m) => errors.push(m)} />));
    await type('Fix @');
    await until(() => options().length > 0);
    expect(options()).toEqual(['src/app.ts', 'src/', 'tests', 'broken', 'gpu', 'laptop']);
    const ta = field();
    expect(document.activeElement).toBe(ta);
    expect(ta.getAttribute('aria-activedescendant')).toBe(qa('[role="option"]')[0].id);
    expect(document.getElementById(ta.getAttribute('aria-controls')!)?.getAttribute('role')).toBe('listbox');
    // Typing filters: files by the source's search, the others by name.
    await type('Fix @gp');
    await until(() => options().join() === 'gpu');
    // Up from the first row wraps to the last.
    await type('Fix @');
    await until(() => options().length === 6);
    await key({ key: 'ArrowUp' });
    expect(qa('[role="option"]')[5].getAttribute('aria-selected')).toBe('true');
    // Escape closes it until the word ends; Tab opens it again.
    const esc = await key({ key: 'Escape' });
    expect(esc.defaultPrevented).toBe(true);
    expect(q('[role="listbox"]')).toBeNull();
    const tab = await key({ key: 'Tab' });
    expect(tab.defaultPrevented).toBe(true);
    await until(() => options().length === 6);
    // Down from the last row wraps to the first; Enter takes the file:
    // its path, plain.
    await key({ key: 'ArrowDown' });
    await key({ key: 'Enter' });
    await until(() => field().value === 'Fix src/app.ts ');
    expect(q('[role="listbox"]')).toBeNull();
    expect(errors).toEqual([]);
  });

  it('goes into a folder, inserts a machine’s name and a terminal’s screen as plain text, and says when a screen cannot be read', async () => {
    const files = vi.fn(async (query: string) =>
      [
        { path: '/r/src/app.ts', label: 'src/app.ts' },
        { path: '/r/src', label: 'src/', isDir: true },
      ].filter((f) => (query.startsWith('src/') ? f.label.startsWith(query) : f.isDir && f.label.startsWith(query))),
    );
    const errors: string[] = [];
    await act(async () => root.render(<PlainField files={files} onError={(m) => errors.push(m)} />));
    await type('@sr');
    await until(() => options()[0] === 'src/');
    await key({ key: 'Tab' });
    expect(field().value).toBe('@src/');
    await until(() => options()[0] === 'src/app.ts');
    await key({ key: 'Escape' });

    await type('On @gp');
    await until(() => options().join() === 'gpu');
    await key({ key: 'Enter' });
    await until(() => field().value === 'On gpu ');

    await type('Tests:\n@tes');
    await until(() => options().join() === 'tests');
    await act(async () => qa('[role="option"]')[0].click());
    await until(() => field().value === 'Tests:\nPASS 3 tests\n');
    expect(document.activeElement).toBe(field());

    await type('Broken: @brok');
    await until(() => options().join() === 'broken');
    await key({ key: 'Enter' });
    await until(() => errors.length === 1);
    expect(errors[0]).toBe(t('mentions.unreadable', { name: 'broken' }));
    expect(field().value).toBe('Broken: @brok');
  });
});

class FakeSource implements ChatSource {
  id = 'chat-1';
  subs = new Set<(ev: SourceEvent) => void>();
  send = vi.fn(async (_content: ContentBlock[], _clientId: string) => {});
  cancel = vi.fn(async () => {});
  respond = vi.fn(async () => {});
  answer = vi.fn(async () => {});
  setConfig = vi.fn(async () => {});
  cancelQueued = vi.fn(async () => {});
  compact = vi.fn(async () => {});
  suggestFiles = vi.fn(async (query: string): Promise<FileSuggestion[]> =>
    [{ path: '/w/build.ts', label: 'build.ts' }].filter((f) => f.label.startsWith(query)),
  );
  subscribe(fn: (ev: SourceEvent) => void) {
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  }
}

describe('the chat composer’s mentions', () => {
  beforeEach(() => {
    off.push(registerMentions('machine', fake([machine('gpu', 'gpu', 'me@gpu.lan')])));
    off.push(
      registerMentions(
        'terminal',
        fake([terminal('local', 't1', 'build', 'web · laptop')], async () => 'ok: built'),
      ),
    );
  });

  async function compose(source: ChatSource) {
    const props: ComposerProps = {
      source,
      agent: 'Claude Code',
      viewOnly: false,
      inputRef: createRef<HTMLTextAreaElement>(),
      base: { m: 'local', dir: '/w' },
      chat: { config: [], commands: [], capabilities: { images: false, compact: false, queue: true, cancelQueued: true } } as never,
    };
    await act(async () => root.render(createElement(Composer, props)));
    await settle();
  }

  it('lists the chat’s files first, then terminals and machines, and puts a terminal’s screen in a fenced block', async () => {
    const s = new FakeSource();
    await compose(s);
    await type('see @bu');
    await until(() => options().length === 2);
    expect(options()).toEqual(['build.ts', 'build']);
    expect(qa('[role="option"]')[1].querySelector('.picker-description')?.textContent).toBe('web · laptop');
    // Escape closes it until the word ends; Tab on the word opens it again.
    await key({ key: 'Escape' });
    expect(q('[role="listbox"]')).toBeNull();
    const reopen = await key({ key: 'Tab' });
    expect(reopen.defaultPrevented).toBe(true);
    await until(() => options().length === 2);
    await key({ key: 'ArrowDown' });
    await key({ key: 'Enter' });
    const head = t('mentions.chat.terminalIn', { name: 'build', where: 'web · laptop' });
    await until(() => field().value === `see \n${head}\n\`\`\`text\nok: built\n\`\`\`\n`);
    // A machine: its name and how it is reached.
    await type(`${field().value}on @gp`);
    await until(() => options().join() === 'gpu');
    await key({ key: 'Enter' });
    await until(() => field().value.endsWith('on gpu (ssh me@gpu.lan) '));
    // Sent as text: the agent reads the screen and the target as written.
    await key({ key: 'Enter' });
    const sent = s.send.mock.calls[0][0];
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'text' });
    expect((sent[0] as { text: string }).text).toContain('ok: built');
    expect((sent[0] as { text: string }).text).toContain('on gpu (ssh me@gpu.lan)');
  });

  it('offers none in a composer without a chat whose source finds no files (the terminal preview’s)', async () => {
    const s = new FakeSource();
    (s as Partial<FakeSource>).suggestFiles = undefined;
    const props: ComposerProps = {
      source: s,
      agent: 'Claude Code',
      viewOnly: false,
      inputRef: createRef<HTMLTextAreaElement>(),
      textOnly: true,
    };
    await act(async () => root.render(createElement(Composer, props)));
    await settle();
    await type('@bu');
    await settle();
    expect(q('[role="listbox"]')).toBeNull();
  });
});
