// @vitest-environment jsdom
//
// The composer of a chat: images attached by pasting, dropping or picking
// them, within the host's limits, shown and removable, sent first; files
// named with @ from the source's suggestions, linked in the message; the
// agent's commands with / (and compact, sent as compact); the model,
// effort and mode selectors from the chat's options; a message sent while
// a turn runs queued, shown in the queue and withdrawn; a message whose
// outcome is not known kept, under its id, until the conversation shows it;
// read-only.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { APP_SLUG } from '../brand';
import {
  clearDrafts,
  Composer,
  grow,
  GROW_SLACK_PX,
  matchSlashCommands,
  placeConfigMenu,
  UsageLine,
  type ComposerProps,
} from '../conversation/Composer';
import { DRAFT_RETENTION_MS, draftOf, flushKeptDrafts, keepDraft, MAX_KEPT_DRAFTS } from '../conversation/composer/drafts';
import { forgetClientScope } from '../lib/clientScope';
import { setToastSink } from '../ui/toast';
import { inPopoverCorridor } from '../conversation/ComposerControls';
import { HOVER_CLOSE_MS } from '../components/useHoverOpen';
import { errorText } from '../conversation/parts';
import { Conversation } from '../conversation/Conversation';
import { clearInputHistory } from '../conversation/inputHistory';
import { MAX_IMAGE, type ChatEvent, type ContentBlock, type SourceEvent } from '../conversation/model';
import type { ChatSource, Delivery, FileSuggestion } from '../conversation/source';
import { setLocale, t } from '../i18n';
import { endPathsDrag, startPathsDrag } from '../pathsDrag';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeSource implements ChatSource {
  id?: string;
  viewOnly?: boolean;
  constructor(id?: string) {
    this.id = id;
  }
  events: SourceEvent[] = [];
  subs = new Set<(ev: SourceEvent) => void>();
  send = vi.fn(async (_content: ContentBlock[], _clientId: string, _delivery?: Delivery) => {});
  cancel = vi.fn(async () => {});
  respond = vi.fn(async () => {});
  answer = vi.fn(async () => {});
  setConfig = vi.fn(async (_id: string, _value: string) => {});
  cancelQueued = vi.fn(async (_message: string) => {});
  steerQueued?: ReturnType<typeof vi.fn<(message: string, delivery?: 'steer' | 'interrupt') => Promise<void>>>;
  compact = vi.fn(async (_instructions?: string) => {});
  suggestFiles?: (query: string) => Promise<FileSuggestion[]>;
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
  seq = 0;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  clearDrafts();
  setLocale('en');
});

const q = <E extends Element = HTMLElement>(sel: string) => host.querySelector<E>(sel as never) as E | null;
const qa = <E extends Element = HTMLElement>(sel: string) => Array.from(host.querySelectorAll<E>(sel as never)) as E[];
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
async function show(source: ChatSource, viewOnly?: boolean, allowFull?: boolean) {
  await act(async () => root.render(createElement(Conversation, { source, kind: 'claude', viewOnly, allowFull })));
  await settle();
}
async function emit(source: FakeSource, ...evs: SourceEvent[]) {
  await act(async () => source.emit(...evs));
  await settle();
}
const click = (el: Element | null | undefined) => act(async () => void (el as HTMLElement).click());
const field = () => q<HTMLTextAreaElement>('textarea')!;
async function type(value: string) {
  await act(async () => {
    const ta = field();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, value);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  });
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
const options = () => qa('[role="option"]').map((o) => o.querySelector('.conv-menu-label')?.textContent);
const caps = (c: Partial<Record<string, boolean>>) => ({
  images: false,
  compact: false,
  queue: false,
  plan: false,
  questions: false,
  effort: false,
  model: false,
  cancelQueued: false,
  ...c,
});
const info = (chat: Record<string, unknown>): ChatEvent => ({ seq: next(), t: 'info', chat: { state: 'idle', ...chat } });

/** A PNG of n bytes (its content does not matter here). */
const png = (name: string, n = 8) => new File([new Uint8Array(n)], name, { type: 'image/png' });

async function paste(files: File[], types = ['Files']) {
  const ev = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'clipboardData', { value: { files, types } });
  await act(async () => void field().dispatchEvent(ev));
  return ev;
}
async function drop(files: File[]) {
  const box = q('.conv-box')!;
  const data = { files, types: ['Files'], dropEffect: 'none' };
  const over = new Event('dragover', { bubbles: true, cancelable: true });
  Object.defineProperty(over, 'dataTransfer', { value: data });
  await act(async () => void box.dispatchEvent(over));
  expect(over.defaultPrevented).toBe(true);
  expect(box.hasAttribute('data-drop')).toBe(true);
  const ev = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'dataTransfer', { value: data });
  await act(async () => void box.dispatchEvent(ev));
}
/** Waits for the files to be read and drawn. */
async function until(fn: () => unknown) {
  for (let i = 0; i < 100; i++) {
    if (fn()) return;
    await settle();
  }
  expect(fn()).toBeTruthy();
}

describe('a draft kept in the browser’s storage', () => {
  const kept = () => JSON.parse(localStorage.getItem(`${APP_SLUG}.composerDrafts`) ?? '[]') as [string, Record<string, unknown>][];

  it('outlives a reload as text and file chips, never images, and goes when sent', async () => {
    const s = new FakeSource('chat-keep');
    s.emit(info({ capabilities: caps({ images: true }) }));
    await show(s);
    await paste([png('shot.png')]);
    await until(() => qa('.conv-attachment').length === 1);
    await type('half a thought');
    flushKeptDrafts();
    expect(kept()).toHaveLength(1);
    expect(kept()[0]![0]).toBe('chat-keep');
    expect(kept()[0]![1]).toMatchObject({ text: 'half a thought', files: [], mentions: [] });
    expect(JSON.stringify(kept())).not.toContain('shot.png');

    // A page loaded again (a fresh module) finds the text, without the image.
    vi.resetModules();
    const fresh = await import('../conversation/composer/drafts');
    expect(fresh.draftOf({ id: 'chat-keep' } as ChatSource)).toEqual({
      text: 'half a thought',
      attachments: [],
      attachedFiles: [],
      mentions: [],
    });

    // Sending empties it at once: a reload right after brings nothing back.
    await key({ key: 'Enter' });
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(kept()).toEqual([]);
  });

  it('is bounded, dropped after its retention, and forgotten with the client’s scope', async () => {
    const old = Date.now() - DRAFT_RETENTION_MS - 1000;
    localStorage.setItem(
      `${APP_SLUG}.composerDrafts`,
      JSON.stringify([
        ['chat-stale', { text: 'long ago', files: [], mentions: [], at: old }],
        ['hubA\u001fchat-1', { text: 'of hub A', files: [], mentions: [], at: Date.now() }],
      ]),
    );
    expect(draftOf({ id: 'chat-stale' } as ChatSource).text).toBe('');
    expect(draftOf({ id: 'hubA\u001fchat-1' } as ChatSource).text).toBe('of hub A');

    for (let i = 0; i < MAX_KEPT_DRAFTS + 5; i++) {
      keepDraft({ id: `chat-n${i}` } as ChatSource, { text: `draft ${i}`, attachments: [], attachedFiles: [], mentions: [] }, false);
    }
    flushKeptDrafts();
    const ids = kept().map(([id]) => id);
    expect(ids).toHaveLength(MAX_KEPT_DRAFTS);
    expect(ids).not.toContain('chat-n0');
    expect(ids).toContain(`chat-n${MAX_KEPT_DRAFTS + 4}`);

    keepDraft({ id: 'hubA\u001fchat-2' } as ChatSource, { text: 'also hub A', attachments: [], attachedFiles: [], mentions: [] }, false);
    flushKeptDrafts();
    forgetClientScope('hubA');
    expect(kept().some(([id]) => id.startsWith('hubA'))).toBe(false);
    expect(draftOf({ id: 'hubA\u001fchat-2' } as ChatSource).text).toBe('');
  });
});

describe('images', () => {
  it('are attached by pasting, dropping or picking them, shown, removable, and sent before the text', async () => {
    const s = new FakeSource();
    s.emit(info({ capabilities: caps({ images: true }) }));
    await show(s);
    const pasted = await paste([png('shot.png')]);
    expect(pasted.defaultPrevented).toBe(true);
    await until(() => qa('.conv-attachment').length === 1);
    await drop([png('dropped.png')]);
    await until(() => qa('.conv-attachment').length === 2);
    const input = q<HTMLInputElement>('input[type="file"]')!;
    expect(input.accept).toBe('image/png,image/jpeg,image/gif,image/webp');
    Object.defineProperty(input, 'files', { configurable: true, value: [png('picked.png')] });
    await act(async () => void input.dispatchEvent(new Event('change', { bubbles: true })));
    await until(() => qa('.conv-attachment').length === 3);
    expect(qa<HTMLImageElement>('.conv-attachment img').map((i) => i.alt)).toEqual(['shot.png', 'dropped.png', 'picked.png']);
    expect(q<HTMLImageElement>('.conv-attachment img')!.src).toMatch(/^blob:/);
    await click(q(`[aria-label="${t('conversation.attach.remove', { name: 'dropped.png' })}"]`));
    expect(qa('.conv-attachment')).toHaveLength(2);
    await type('what is this?');
    await key({ key: 'Enter' });
    const [content] = s.send.mock.calls[0];
    expect(content.map((b) => b.type)).toEqual(['image', 'image', 'text']);
    expect(content[0]).toEqual({ type: 'image', mimeType: 'image/png', data: 'AAAAAAAAAAA=' });
    expect(qa('.conv-attachment')).toHaveLength(0);
    // Images alone are a message too.
    await paste([png('alone.png')]);
    await until(() => qa('.conv-attachment').length === 1);
    expect(q<HTMLButtonElement>('.conv-send')!.disabled).toBe(false);
  });

  it('keep to the host’s limits and its types; text pasted with them stays the field’s', async () => {
    const s = new FakeSource();
    s.emit(info({ capabilities: caps({ images: true }) }));
    await show(s);
    await paste([png('big.png', MAX_IMAGE + 1)]);
    await until(() => q('[role="alert"]'));
    expect(q('[role="alert"]')?.textContent).toContain(t('conversation.attach.tooLarge', { name: 'big.png', max: '5 MB' }));
    expect(qa('.conv-attachment')).toHaveLength(0);
    await paste([new File(['x'], 'notes.txt', { type: 'text/plain' })]);
    await until(() => q('[role="alert"]')?.textContent?.includes('notes.txt'));
    expect(q('[role="alert"]')?.textContent).toContain(t('conversation.attach.notImage', { name: 'notes.txt' }));
    const withText = await paste([png('a.png')], ['Files', 'text/plain']);
    expect(withText.defaultPrevented).toBe(false);
    await until(() => qa('.conv-attachment').length === 1);
  });

  it('are refused by an agent that takes none', async () => {
    const s = new FakeSource();
    s.emit(info({ capabilities: caps({}) }));
    await show(s);
    expect(q('input[type="file"]')).toBeNull();
    await paste([png('a.png')]);
    expect(q('[role="alert"]')?.textContent).toContain(t('conversation.attach.noImages', { agent: 'Claude Code' }));
  });
});

describe('the list at the caret', () => {
  it('names files with @ from the source’s suggestions, and links them in the message', async () => {
    const s = new FakeSource();
    s.suggestFiles = vi.fn(async (query: string) =>
      [
        { path: '/w/src/app.ts', label: 'src/app.ts' },
        { path: '/w/src/api.ts', label: 'src/api.ts' },
      ].filter((f) => f.label.includes(query)),
    );
    await show(s);
    await type('look at @src/a');
    await until(() => options().length === 2);
    expect(s.suggestFiles).toHaveBeenLastCalledWith('src/a', expect.any(AbortSignal));
    expect(options()).toEqual(['src/app.ts', 'src/api.ts']);
    const ta = field();
    expect(ta.getAttribute('aria-activedescendant')).toBe(qa('[role="option"]')[0].id);
    await key({ key: 'ArrowDown' });
    expect(qa('[role="option"]')[1].getAttribute('aria-selected')).toBe('true');
    await key({ key: 'Enter' });
    expect(ta.value).toBe('look at @src/api.ts ');
    expect(q('[role="listbox"]')).toBeNull();
    expect(s.send).not.toHaveBeenCalled();
    await key({ key: 'Enter' });
    expect(s.send.mock.calls[0][0]).toEqual([
      { type: 'resource_link', uri: 'file:///w/src/api.ts', name: 'src/api.ts' },
      { type: 'text', text: 'look at @src/api.ts' },
    ]);
  });

  it('offers the agent’s commands after /, and compact where the agent can; Escape closes it', async () => {
    const s = new FakeSource();
    s.emit(
      info({
        capabilities: caps({ compact: true }),
        commands: [{ name: 'review', description: 'Review a PR', argumentHint: '[pr]' }, { name: 'init' }],
      }),
    );
    await show(s);
    await type('/');
    expect(options()).toEqual(['/review', '/init', '/compact']);
    expect(q('.conv-menu-hint')?.textContent).toBe('[pr]');
    await type('/re');
    expect(options()).toEqual(['/review']);
    const esc = await key({ key: 'Escape' });
    expect(esc.defaultPrevented).toBe(true);
    expect(q('[role="listbox"]')).toBeNull();
    // Closed until the word ends.
    await type('/rev');
    expect(q('[role="listbox"]')).toBeNull();
    await type('');
    await type('/r');
    await click(qa('[role="option"]')[0]);
    expect(field().value).toBe('/review ');
    // Compact, chosen: sent as compact.
    await type('/comp');
    await key({ key: 'Tab' });
    expect(field().value).toBe('/compact ');
    // Valid leading slash command is highlighted in the backdrop layer.
    expect(q('.conv-field')?.getAttribute('data-valid-slash')).toBe('/compact');
    expect(q('.conv-slash-highlight')?.textContent).toBe('/compact');
    await key({ key: 'Enter' });
    expect(s.compact).toHaveBeenCalledTimes(1);
    expect(s.send).not.toHaveBeenCalled();
    expect(field().value).toBe('');
  });

  it('ranks exact, prefix, segment-prefix and substring slash commands, re-opens dismissed menu on Tab, and highlights only valid commands', async () => {
    expect(
      matchSlashCommands([{ name: 'plan-review' }, { name: 'codex:plan' }, { name: 'replan' }, { name: 'plan' }], 'plan').map(
        (c) => c.name,
      ),
    ).toEqual(['plan', 'plan-review', 'codex:plan', 'replan']);

    const s = new FakeSource();
    s.emit(
      info({
        capabilities: caps({ compact: true }),
        commands: [{ name: 'plan-review' }, { name: 'plan', description: 'Enter plan' }],
      }),
    );
    await show(s);
    await type('/plan');
    // Exact match comes first and valid command is highlighted.
    expect(options()).toEqual(['/plan', '/plan-review']);
    expect(q('.conv-slash-highlight')?.textContent).toBe('/plan');
    // Dismiss with Escape, then press Tab to re-open the menu instead of guessing blindly.
    await key({ key: 'Escape' });
    expect(q('[role="listbox"]')).toBeNull();
    await key({ key: 'Tab' });
    expect(q('[role="listbox"]')).not.toBeNull();
    expect(options()).toEqual(['/plan', '/plan-review']);
    // Unrecognized command is not highlighted.
    await type('/unknowncmd');
    expect(q('.conv-slash-highlight')).toBeNull();
  });
});

describe('the chat’s options', () => {
  const config = [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'claude-haiku-5-5',
      options: [
        { value: 'claude-haiku-5-5', name: 'Haiku' },
        { value: 'claude-opus-5-5', name: 'Opus' },
      ],
    },
    {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      currentValue: 'high',
      options: [{ value: 'high', name: 'High' }],
    },
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: 'default',
      options: ['default', 'acceptEdits', 'plan', 'full', 'custom'].map((value) => ({ value, name: `agent ${value}` })),
    },
  ];

  const menuOf = (cat: string) => document.body.querySelector<HTMLElement>(`.conv-select-menu[data-config="${cat}"]`);
  const menuOptions = (cat: string) => Array.from(menuOf(cat)?.querySelectorAll<HTMLElement>('[role="option"]') ?? []);

  it.each([
    { locale: 'en', names: ['Plan mode', 'Auto mode', 'Full access', 'agent custom'] },
    { locale: 'zh-CN', names: ['计划模式', '自动模式', '完全访问', 'agent custom'] },
  ] as const)('localizes provider mode names in $locale while keeping their protocol values', async ({ locale, names }) => {
    setLocale(locale);
    const s = new FakeSource();
    const modeConfig = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: 'auto',
      options: ['plan', 'auto', 'bypassPermissions', 'custom'].map((value) => ({
        value,
        name: `agent ${value}`,
        full: value === 'bypassPermissions',
      })),
    };
    s.emit(info({ config: [modeConfig] }));
    await show(s, false, true);
    const mode = q<HTMLButtonElement>('button.conv-select')!;
    expect(mode.textContent).toBe(names[1]);
    await click(mode);
    expect(menuOptions('mode').map((o) => o.textContent)).toEqual(names);
    await click(menuOptions('mode')[2]);
    expect(s.setConfig).toHaveBeenCalledWith('mode', 'bypassPermissions');
    await emit(s, info({ config: [{ ...modeConfig, currentValue: 'bypassPermissions' }] }));
    expect(mode.textContent).toBe(names[2]);
    expect(t('vocab.chat.mode.plan')).toBe(names[0]);
  });

  it('are chosen with custom selectors: the model, the effort where there is a choice, the mode in the view’s words', async () => {
    const s = new FakeSource();
    s.emit(info({ config }));
    await show(s);
    const selects = qa<HTMLButtonElement>('button.conv-select');
    expect(selects.map((x) => x.getAttribute('aria-label'))).toEqual([t('conversation.config.model'), t('conversation.config.mode')]);
    const [model, mode] = selects;
    expect(model.dataset.value).toBe('claude-haiku-5-5');
    expect(model.textContent).toBe('Haiku');
    await click(model);
    expect(menuOptions('model').map((o) => o.textContent)).toEqual(['Haiku', 'Opus']);
    await click(model); // close
    await click(mode);
    expect(menuOptions('mode').map((o) => o.textContent)).toEqual([
      t('vocab.chat.mode.default'),
      t('vocab.chat.mode.acceptEdits'),
      t('vocab.chat.mode.plan'),
      t('vocab.chat.mode.full'),
      'agent custom',
    ]);
    await click(mode); // close

    let done!: () => void;
    s.setConfig.mockImplementationOnce(() => new Promise<void>((r) => (done = r)));
    await click(model);
    await click(menuOptions('model')[1]);
    expect(s.setConfig).toHaveBeenCalledWith('model', 'claude-opus-5-5');
    expect(menuOf('model')).toBeNull();
    // Shown as asked, and not changed again until the host took it.
    expect(model.dataset.value).toBe('claude-opus-5-5');
    expect(model.disabled).toBe(true);
    await emit(
      s,
      info({
        config: [
          { ...config[0], currentValue: 'claude-opus-5-5' },
          {
            ...config[1],
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
            ],
          },
          config[2],
        ],
      }),
    );
    await act(async () => done());
    await settle();
    expect(model.disabled).toBe(false);
    expect(model.dataset.value).toBe('claude-opus-5-5');
    // The new model has a choice of effort, combined into the Model + Effort trigger and flyout submenu.
    expect(qa('button.conv-select')).toHaveLength(2);
    expect(model.dataset.effort).toBe('high');
    expect(model.textContent).toContain('Opus');
    expect(model.textContent).toContain('High');
    await click(model);
    const effortRow = document.body.querySelector<HTMLElement>('.conv-me-effort-row')!;
    expect(effortRow).not.toBeNull();
    await click(effortRow);
    expect(menuOptions('thought_level').map((o) => o.textContent)).toEqual(['Low', 'High']);
    await click(menuOptions('thought_level')[0]);
    expect(s.setConfig).toHaveBeenCalledWith('effort', 'low');
    s.setConfig.mockImplementationOnce(async () => {
      throw Object.assign(new Error('x'), { code: 'busy' });
    });
    await click(mode);
    await click(menuOptions('mode').find((o) => o.dataset.value === 'plan'));
    await settle();
    expect(q('[role="alert"]')?.textContent).toContain(t('conversation.error.busy', { agent: 'Claude Code' }));
    expect(mode.dataset.value).toBe('default');
  });

  it('displays Antigravity "Extra" and raw "xhigh" effort options clearly as XHigh while preserving protocol values', async () => {
    const s = new FakeSource();
    const effortOpt = {
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: 'high',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra' },
      ],
    };
    s.emit(info({ config: [effortOpt] }));
    await show(s);
    const btn = q<HTMLButtonElement>('button.conv-select[data-config="thought_level"]')!;
    await click(btn);
    expect(menuOptions('thought_level').map((o) => o.textContent)).toEqual(['Low', 'Medium', 'High', 'XHigh']);
    await click(menuOptions('thought_level')[3]);
    expect(s.setConfig).toHaveBeenCalledWith('thought_level', 'xhigh');
    await emit(s, info({ config: [{ ...effortOpt, currentValue: 'xhigh' }] }));
    expect(btn.textContent).toBe('XHigh');
  });

  it('support keyboard navigation and upward popover positioning near the bottom', async () => {
    const s = new FakeSource();
    s.emit(info({ config }));
    await show(s);
    const model = q<HTMLButtonElement>('button.conv-select[data-config="model"]')!;
    vi.spyOn(model, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      right: 220,
      top: 710,
      bottom: 734,
      width: 120,
      height: 24,
      x: 100,
      y: 710,
      toJSON: () => ({}),
    });
    await act(async () => {
      model.focus();
      model.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    });
    await settle();
    const popup = menuOf('model')!;
    expect(popup).not.toBeNull();
    expect(popup.dataset.placement).toBe('top');
    expect(popup.style.bottom).toBeTruthy();
    expect(document.activeElement).toBe(popup);
    await act(async () => {
      popup.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    });
    expect(menuOptions('model')[1].classList.contains('active')).toBe(true);
    await act(async () => {
      popup.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(menuOf('model')).toBeNull();
    expect(document.activeElement).toBe(model);
    // Open again and pick with Enter.
    await act(async () => {
      model.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    });
    const popup2 = menuOf('model')!;
    await act(async () => {
      popup2.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
    });
    await act(async () => {
      popup2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await settle();
    expect(s.setConfig).toHaveBeenCalledWith('model', 'claude-opus-5-5');
    expect(placeConfigMenu({ left: 10, top: 20, right: 150, bottom: 44 }, 160, { width: 1024, height: 768 }).placement).toBe('bottom');
    expect(placeConfigMenu({ left: 10, top: 700, right: 150, bottom: 724 }, 160, { width: 1024, height: 768 }).placement).toBe('top');
  });

  it('that give full access are unavailable, saying why, while the machine does not allow it and read-only', async () => {
    const modes = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'full', name: 'Full', full: true },
        { value: 'yolo', name: 'YOLO', full: true },
      ],
    };
    const s = new FakeSource();
    s.emit(info({ config: [modes] }));
    const shown = async () => {
      const mode = q<HTMLButtonElement>('button.conv-select[data-config="mode"]')!;
      if (!mode.disabled) await click(mode);
      const opts = menuOptions('mode').map((o) => [o.dataset.value, o.textContent, o.getAttribute('aria-disabled') === 'true']);
      if (menuOf('mode')) await click(mode);
      return { mode, options: opts };
    };
    await show(s, false, false);
    let { mode, options } = await shown();
    const fullName = t('vocab.chat.mode.full');
    expect(options).toEqual([
      ['default', t('vocab.chat.mode.default'), false],
      ['full', t('conversation.config.fullOff', { name: fullName }), true],
      ['yolo', t('conversation.config.fullOff', { name: 'YOLO' }), true],
    ]);
    expect(mode.title).toContain(t('conversation.config.fullOffHint'));
    expect(mode.disabled).toBe(false);
    // Disabled options cannot be clicked.
    await click(mode);
    await click(menuOptions('mode')[1]);
    expect(s.setConfig).not.toHaveBeenCalled();
    await click(mode);
    // Allowed: offered as any other.
    await show(s, false, true);
    ({ mode, options } = await shown());
    expect(options).toEqual([
      ['default', t('vocab.chat.mode.default'), false],
      ['full', fullName, false],
      ['yolo', 'YOLO', false],
    ]);
    expect(mode.title).not.toContain(t('conversation.config.fullOffHint'));
    // View only: nothing is chosen.
    await show(s, true, true);
    ({ mode } = await shown());
    expect(mode.disabled).toBe(true);
  });
});

describe('a message sent while a turn runs', () => {
  it('is queued, shown in the queue and withdrawn where the agent can', async () => {
    const s = new FakeSource();
    s.emit(info({ state: 'working', capabilities: caps({ queue: true, cancelQueued: true }) }));
    await show(s);
    const send = q<HTMLButtonElement>('.conv-send')!;
    expect(send.getAttribute('aria-label')).toBe(t('conversation.queue'));
    expect(send.getAttribute('title')).toBe(t('conversation.queueHint', { agent: 'Claude Code' }));
    expect(field().placeholder).toBe(t('conversation.composer.queuePlaceholder', { agent: 'Claude Code' }));
    await type('and also this');
    await key({ key: 'Enter' });
    const [content, clientId, delivery] = s.send.mock.calls[0];
    expect(content).toEqual([{ type: 'text', text: 'and also this' }]);
    expect(delivery).toBe('queue');
    await emit(s, { seq: next(), t: 'queued', message: 'q1', clientId, state: 'queued', content });
    const items = qa('.conv-queued-item');
    expect(items).toHaveLength(1);
    expect(items[0].querySelector('.conv-queued-text')?.textContent).toBe('and also this');
    await click(items[0].querySelector('button[data-action="withdraw"]'));
    expect(s.cancelQueued).toHaveBeenCalledWith('q1');
    await emit(s, { seq: next(), t: 'queued', message: 'q1', state: 'cancelled' });
    expect(qa('.conv-queued-item')).toHaveLength(0);
    // Taken: a prompt in the list.
    await emit(
      s,
      { seq: next(), t: 'queued', message: 'q2', clientId: 'c2', state: 'queued', content: [{ type: 'text', text: 'next' }] },
      { seq: next(), t: 'queued', message: 'q2', state: 'taken' },
    );
    expect(qa('.conv-queued-item')).toHaveLength(0);
    expect(qa('.conv-user-text').map((x) => x.textContent)).toEqual(['next']);
  });

  it('waits for the turn where the agent takes none, and cannot be withdrawn where it cannot', async () => {
    const s = new FakeSource();
    s.emit(info({ state: 'working', capabilities: caps({}) }), {
      seq: next(),
      t: 'queued',
      message: 'q1',
      state: 'queued',
      content: [{ type: 'text', text: 'x' }],
    });
    await show(s);
    await type('more');
    expect(q<HTMLButtonElement>('.conv-send')!.disabled).toBe(true);
    expect(q('.conv-queued-item button')).toBeNull();
    // Compact waits for the turn's end too.
    await emit(s, info({ state: 'idle', capabilities: caps({ compact: true }) }));
    await type('/compact');
    expect(q<HTMLButtonElement>('.conv-send')!.disabled).toBe(false);
  });
});

describe('what is withdrawn from the queue, or stopped by Esc', () => {
  type Shown = { msg: string; kind?: string; action?: { label: string; run(): void } };
  let shown: Shown[];
  beforeEach(() => {
    shown = [];
    setToastSink((msg, action, _ttl, kind) => (shown.push({ msg, kind, action }), shown.length));
  });
  afterEach(() => setToastSink(undefined));
  const queuedEv = (message: string, text: string): SourceEvent => ({
    seq: next(),
    t: 'queued',
    message,
    clientId: `c-${message}`,
    state: 'queued',
    content: [{ type: 'text', text }],
  });

  it('comes back by Undo, sent again in its order, queued while the turn runs', async () => {
    const s = new FakeSource();
    s.emit(
      info({ state: 'working', capabilities: caps({ queue: true, cancelQueued: true }) }),
      queuedEv('q1', 'one'),
      queuedEv('q2', 'two'),
      queuedEv('q3', 'three'),
    );
    await show(s);

    // One withdrawn.
    await click(qa('.conv-queued-item')[0]!.querySelector('button[data-action="withdraw"]'));
    expect(s.cancelQueued).toHaveBeenCalledWith('q1');
    expect(shown.at(-1)).toMatchObject({ msg: t('conversation.queued.withdrawn'), action: { label: t('ui.undo') } });
    await act(async () => shown.at(-1)!.action!.run());
    await settle();
    expect(s.send.mock.calls.at(-1)!.slice(0, 1)).toEqual([[{ type: 'text', text: 'one' }]]);
    expect(s.send.mock.calls.at(-1)![2]).toBe('queue');

    // All cleared, then put back in their order.
    s.send.mockClear();
    await click(q('.conv-queued-clear'));
    await settle();
    expect(s.cancelQueued.mock.calls.map((c) => c[0])).toEqual(['q1', 'q1', 'q2', 'q3']);
    expect(shown.at(-1)).toMatchObject({ msg: t('conversation.queued.cleared', { n: 3 }) });
    await act(async () => shown.at(-1)!.action!.run());
    await settle();
    expect(s.send.mock.calls.map((c) => (c[0][0] as { text: string }).text)).toEqual(['one', 'two', 'three']);
  });

  it('Esc stops the turn and says so', async () => {
    const s = new FakeSource();
    s.emit(info({ state: 'working', capabilities: caps({}) }));
    await show(s);
    await key({ key: 'Escape' });
    await settle();
    expect(s.cancel).toHaveBeenCalledTimes(1);
    expect(shown.at(-1)?.msg).toBe(t('conversation.stoppedByKey', { agent: 'Claude Code' }));
  });
});

describe('a message whose outcome is not known', () => {
  const unsure = (code: string) => Object.assign(new Error(code), { code, unsure: true });

  it('stays in the field, is sent again under its id, and goes once the conversation shows it', async () => {
    const s = new FakeSource();
    s.emit(info({ capabilities: caps({}) }));
    s.send.mockRejectedValueOnce(unsure('lost'));
    await show(s);
    await type('hello');
    await key({ key: 'Enter' });
    expect(s.send).toHaveBeenCalledTimes(1);
    const id = s.send.mock.calls[0][1];
    expect(field().value).toBe('hello');
    expect(q('.conv-banner.error')).toBeNull();
    expect(q('[data-unsure]')?.textContent).toBe(t('conversation.sendUnsure', { agent: 'Claude Code' }));
    // Sent again, under the same id; refused again, unsure.
    s.send.mockRejectedValueOnce(unsure('timeout'));
    await key({ key: 'Enter' });
    expect(s.send.mock.calls[1][1]).toBe(id);
    expect(field().value).toBe('hello');
    // The host had it: the message is in the conversation, the draft goes.
    await emit(s, { seq: next(), t: 'user', clientId: id, content: [{ type: 'text', text: 'hello' }] });
    expect(field().value).toBe('');
    expect(q('[data-unsure]')).toBeNull();
    // A new message has an id of its own.
    await type('again');
    await key({ key: 'Enter' });
    expect(s.send.mock.calls[2][1]).not.toBe(id);
  });

  it('that the user changed is a new message; a queued one counts as shown; a definite refusal is said', async () => {
    const s = new FakeSource();
    s.emit(info({ capabilities: caps({ queue: true }) }));
    s.send.mockRejectedValueOnce(unsure('offline'));
    await show(s);
    await type('one');
    await key({ key: 'Enter' });
    const first = s.send.mock.calls[0][1];
    await type('one more');
    expect(q('[data-unsure]')).toBeNull();
    s.send.mockRejectedValueOnce(unsure('lost'));
    await key({ key: 'Enter' });
    const second = s.send.mock.calls[1][1];
    expect(second).not.toBe(first);
    // The first arriving changes nothing of the draft that is another.
    await emit(s, { seq: next(), t: 'user', clientId: first, content: [{ type: 'text', text: 'one' }] });
    expect(field().value).toBe('one more');
    expect(q('[data-unsure]')).not.toBeNull();
    await emit(s, {
      seq: next(),
      t: 'queued',
      message: 'q1',
      state: 'queued',
      clientId: second,
      content: [{ type: 'text', text: 'one more' }],
    });
    expect(field().value).toBe('');
    expect(q('[data-unsure]')).toBeNull();
    // A refusal that is sure is an error, and the text stays.
    s.send.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'busy' }));
    await type('three');
    await key({ key: 'Enter' });
    expect(q('.conv-banner.error')?.textContent).toContain(t('conversation.error.busy', { agent: 'Claude Code' }));
    expect(field().value).toBe('three');
  });
});

// A source may say a refusal in its own words, with an action beside them
// (the terminal preview's Show Terminal); a field may take text only, with
// a placeholder, a name and an input history of the caller's (the terminal
// preview's), and tells its view of each message sent.
describe('a composer of another source', () => {
  it('says a refusal in the source’s own words, with its action, and keeps the text', async () => {
    const s = new FakeSource();
    const run = vi.fn();
    s.send.mockRejectedValueOnce(
      Object.assign(new Error('menu'), { code: 'menu', text: 'A list is open.', action: { label: 'Show it', run } }),
    );
    await renderComposer({ source: s });
    await type('hello');
    await key({ key: 'Enter' });
    expect(q('.conv-banner.error')?.textContent).toContain('A list is open.');
    expect(q('[data-failure-action]')?.textContent).toBe('Show it');
    await click(q('[data-failure-action]'));
    expect(run).toHaveBeenCalledTimes(1);
    expect(field().value).toBe('hello');
    await type('hello!');
    expect(q('.conv-banner.error')).toBeNull();
    // A refusal with a code only says the code's text, with no action.
    s.send.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'busy' }));
    await key({ key: 'Enter' });
    expect(q('.conv-banner.error')?.textContent).toContain(t('conversation.error.busy', { agent: 'Claude Code' }));
    expect(q('[data-failure-action]')).toBeNull();
  });

  it('takes text only, with its own placeholder and name, tells of each message sent and recalls by the caller’s key', async () => {
    clearInputHistory();
    const s = new FakeSource('field-1');
    const onSend = vi.fn();
    await renderComposer({ source: s, textOnly: true, placeholder: 'Type here', label: 'Send it', historyKey: 'shared', onSend });
    expect(q('.conv-plus-btn')).toBeNull();
    expect(field().placeholder).toBe('Type here');
    expect(field().getAttribute('aria-label')).toBe('Send it');
    // Files dropped on the box are not taken, nor is the Markdown preview.
    const over = new Event('dragover', { bubbles: true, cancelable: true });
    Object.defineProperty(over, 'dataTransfer', { value: { files: [png('a.png')], types: ['Files'], dropEffect: 'none' } });
    await act(async () => void q('.conv-box')!.dispatchEvent(over));
    expect(over.defaultPrevented).toBe(false);
    await key({ key: 'p', metaKey: true, shiftKey: true });
    expect(q('.conv-composer-preview')).toBeNull();
    // Nothing to send tells nothing.
    await key({ key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    await type('first');
    await key({ key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(s.send).toHaveBeenCalledWith([{ type: 'text', text: 'first' }], expect.any(String));
    // Another field of the same key recalls what was sent from this one.
    await act(async () => root.render(createElement('div')));
    await renderComposer({ source: new FakeSource('field-2'), textOnly: true, historyKey: 'shared' });
    await key({ key: 'ArrowUp' });
    expect(field().value).toBe('first');
  });

  // A turn, its queue and what they offer are a chat's (what its ChatInfo
  // states), never inferred from a working flag: a composer without a chat
  // (the terminal preview's) sends each message at once.
  it('without a chat has no turn: no queue, steering or Stop, and each message sent at once', async () => {
    const s = new FakeSource('terminal:m\nt1');
    const queued = [{ message: 'q1', content: [{ type: 'text' as const, text: 'held' }] }];
    await renderComposer({ source: s, textOnly: true, working: true, waiting: true, queued });
    expect(q('.conv-queued')).toBeNull();
    expect(q('.conv-stop')).toBeNull();
    expect(q('.conv-steer')).toBeNull();
    expect(q('.conv-banner')).toBeNull();
    const send = q<HTMLButtonElement>('.conv-send')!;
    expect(send.getAttribute('aria-label')).toBe(t('conversation.send'));
    await type('now');
    expect(send.disabled).toBe(false);
    const esc = await key({ key: 'Escape' });
    expect(esc.defaultPrevented).toBe(false);
    expect(s.cancel).not.toHaveBeenCalled();
    await click(send);
    // Sent without a delivery: nothing queued, nothing held for a turn.
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(s.send.mock.calls[0]).toEqual([[{ type: 'text', text: 'now' }], expect.any(String)]);
    expect(field().value).toBe('');
    // A chat's composer, its turn running, queues instead.
    await act(async () => root.render(createElement('div')));
    const c = new FakeSource();
    await renderComposer({ source: c, working: true, queued, chat: { config: [], commands: [], capabilities: caps({ queue: true }) } });
    expect(qa('.conv-queued-item')).toHaveLength(1);
    expect(q('.conv-stop')).not.toBeNull();
    expect(q('.conv-send')!.getAttribute('aria-label')).toBe(t('conversation.queue'));
    await type('later');
    await click(q('.conv-send'));
    expect(c.send.mock.calls[0][2]).toBe('queue');
  });
});

// The field grows with its text: measured at its one-row height with its
// overflow hidden (no scrollbar narrows what is measured), a pixel to spare
// for text of more rows (scrollHeight is whole pixels), scrolling only past
// its max-height, whose share of the viewport is measured again when the
// window's height changes.
describe('the field’s height', () => {
  /** A field whose text measures scrollH at its one-row height of rowH. */
  function measured(scrollH: number, rowH = 28) {
    const ta = document.createElement('textarea');
    host.append(ta);
    Object.defineProperty(ta, 'scrollHeight', { configurable: true, get: () => scrollH });
    Object.defineProperty(ta, 'clientHeight', { configurable: true, get: () => rowH });
    return ta;
  }

  it('keeps one row for what one row holds, fits more rows with a pixel to spare and scrolls only past its max-height', () => {
    const one = measured(28);
    one.style.overflowY = 'auto';
    one.style.height = '80px';
    grow(one);
    expect(one.style.height).toBe('auto');
    expect(one.style.overflowY).toBe('hidden');
    const two = measured(46);
    grow(two);
    expect(two.style.height).toBe(`${46 + GROW_SLACK_PX}px`);
    expect(two.style.overflowY).toBe('hidden');
    const bordered = measured(46);
    bordered.style.borderTop = '1px solid';
    bordered.style.borderBottom = '1px solid';
    grow(bordered);
    expect(bordered.style.height).toBe(`${48 + GROW_SLACK_PX}px`);
    const tall = measured(900);
    tall.style.maxHeight = '300px';
    grow(tall);
    expect(tall.style.height).toBe('300px');
    expect(tall.style.overflowY).toBe('auto');
    // Hidden (no layout): left as it is measured.
    const hidden = measured(0, 0);
    grow(hidden);
    expect(hidden.style.height).toBe('auto');
  });

  it('measures its max-height again when the window’s height changes', async () => {
    const innerHeight = window.innerHeight;
    try {
      await renderComposer({ source: new FakeSource() });
      const ta = field();
      Object.defineProperty(ta, 'scrollHeight', { configurable: true, get: () => 900 });
      Object.defineProperty(ta, 'clientHeight', { configurable: true, get: () => 28 });
      const resize = (h: number) =>
        act(async () => {
          Object.defineProperty(window, 'innerHeight', { configurable: true, value: h });
          window.dispatchEvent(new Event('resize'));
        });
      ta.style.maxHeight = '300px';
      await resize(innerHeight + 100);
      expect(ta.style.height).toBe('300px');
      // Measured once: typing, or a resize of the same height, keeps it.
      ta.style.maxHeight = '400px';
      await type('a\nb\nc');
      expect(ta.style.height).toBe('300px');
      await resize(innerHeight + 100);
      expect(ta.style.height).toBe('300px');
      await resize(innerHeight + 200);
      expect(ta.style.height).toBe('400px');
    } finally {
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight });
    }
  });
});

const fsModule = 'node:fs';
const fs = (await import(/* @vite-ignore */ fsModule)) as { readFileSync(p: string, enc: 'utf8'): string };
/** The declarations of the top-level rule of selector in a stylesheet. */
function ruleBody(file: string, selector: string): string {
  const css = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = re.exec(css); m; m = re.exec(css)) if (m[1].trim() === selector) return m[2].replace(/\s+/g, ' ');
  throw new Error(`no rule ${selector} in ${file}`);
}

// The field spans the box's width on a row of its own, above a toolbar of
// the `+` menu (left) and the actions (right), so the actions never narrow
// the text; a text-only field keeps its few actions beside it. The keyboard
// goes in that order. No native scrollbar shows (a wheel, the keys and a
// selection still scroll the field), and the slash highlight behind the
// text has the field's padding.
describe('the box’s layout', () => {
  it('puts the field above a toolbar of the `+` menu and the actions, a text-only field beside its actions', async () => {
    await renderComposer({
      source: new FakeSource(),
      working: true,
      chat: { config: [], commands: [], capabilities: caps({ queue: true, cancelQueued: true, steer: true }) },
    });
    const row = q('.conv-input-row')!;
    expect(row.dataset.layout).toBe('stacked');
    const shown = Array.from(row.children).filter((c) => !(c as HTMLElement).hidden);
    expect(shown.map((c) => c.className)).toEqual(['conv-field', 'conv-plus-btn', 'conv-input-actions']);
    // Stop and Steer keep their names where a narrow pane shows their icons only.
    expect(q('.conv-stop')!.getAttribute('aria-label')).toBe(t('conversation.stop'));
    expect(q('.conv-stop .conv-action-label')!.textContent).toBe(t('conversation.stop'));
    expect(q('.conv-steer')!.getAttribute('aria-label')).toBe(t('conversation.steer'));
    expect(q('.conv-steer .conv-action-label')!.textContent).toBe(t('conversation.steer'));
    // A press on the toolbar's blank space puts the caret in the field; one
    // on a button is the button's.
    const blank = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
    await act(async () => void row.dispatchEvent(blank));
    expect(blank.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(field());
    field().blur();
    const onButton = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
    await act(async () => void q('.conv-plus-btn')!.dispatchEvent(onButton));
    expect(onButton.defaultPrevented).toBe(false);
    expect(document.activeElement).not.toBe(field());

    await act(async () => root.render(createElement('div')));
    await renderComposer({ source: new FakeSource(), textOnly: true });
    const inline = q('.conv-input-row')!;
    expect(inline.dataset.layout).toBe('inline');
    expect(Array.from(inline.children).map((c) => c.className)).toEqual(['conv-field', 'conv-input-actions']);
  });

  it('shows no scrollbar, and lines the slash highlight up with the text (its stylesheets)', () => {
    const conv = 'src/conversation/conversation.css';
    const composer = 'src/conversation/composer.css';
    expect(ruleBody(conv, '.conv-input-row')).toMatch(/grid-template-areas: 'field field field' 'plus \. actions'/);
    expect(ruleBody(conv, ".conv-input-row[data-layout='inline']")).toMatch(/grid-template-areas: 'field actions'/);
    expect(ruleBody(conv, '.conv-input-row > .conv-field')).toMatch(/grid-area: field/);
    const input = ruleBody(conv, '.conv-input');
    expect(input).toMatch(/scrollbar-width: none/);
    expect(ruleBody(conv, '.conv-input::-webkit-scrollbar')).toMatch(/display: none/);
    expect(ruleBody(conv, '.conv-field')).toMatch(/--conv-input-pad: /);
    expect(input).toMatch(/padding: var\(--conv-input-pad\)/);
    expect(ruleBody(composer, '.conv-input-backdrop')).toMatch(/padding: var\(--conv-input-pad\)/);
  });

  // Send's icon is another element as a turn starts or ends (Queue's) or a
  // message goes (the spinner's): a press on the icon whose element left
  // the page before the release gets no click from the browser (Chromium),
  // and the message was not sent. A press on an action's icon or label is
  // the button's own.
  it('takes a press on an action’s icon as the button’s, so a click lands while the icon changes', async () => {
    expect(ruleBody('src/conversation/conversation.css', '.conv-input-actions button > *')).toMatch(/pointer-events: none/);
    const s = new FakeSource();
    s.emit(info({ state: 'working', capabilities: caps({ queue: true }) }));
    await show(s);
    const send = q<HTMLButtonElement>('.conv-send')!;
    const icon = send.firstElementChild!;
    expect(icon.tagName.toLowerCase()).toBe('svg');
    // The turn ends: the same button, another icon element.
    await emit(s, info({ state: 'idle', capabilities: caps({ queue: true }) }));
    expect(q('.conv-send')).toBe(send);
    expect(send.firstElementChild).not.toBe(icon);
    expect(icon.isConnected).toBe(false);
  });
});

// ArrowUp recalls the user's earlier prompts of the chat (conversation/
// inputHistory.ts) where it would not move the caret, ArrowDown goes back
// to the draft; the keys stay the field's with a modifier, in an IME
// composition and while the `/` list is open.
describe('the user’s earlier prompts', () => {
  beforeEach(() => clearInputHistory());

  it('come back with ArrowUp, and ArrowDown brings the draft back', async () => {
    const s = new FakeSource('c00000000000000e1');
    s.emit(
      info({ capabilities: caps({}), commands: [{ name: 'review', description: 'Review a PR' }] }),
      { seq: next(), t: 'user', content: [{ type: 'text', text: 'first prompt' }] },
      { seq: next(), t: 'user', content: [{ type: 'text', text: 'second\nprompt' }] },
    );
    await show(s);
    const caretAt = (n: number) => act(async () => field().setSelectionRange(n, n));
    // From an empty field: the latest, the caret at its start.
    expect((await key({ key: 'ArrowUp' })).defaultPrevented).toBe(true);
    expect(field().value).toBe('second\nprompt');
    expect(field().selectionStart).toBe(0);
    await key({ key: 'ArrowUp' });
    expect(field().value).toBe('first prompt');
    // Nothing earlier: the field's.
    expect((await key({ key: 'ArrowUp' })).defaultPrevented).toBe(false);
    expect((await key({ key: 'ArrowDown' })).defaultPrevented).toBe(true);
    expect(field().value).toBe('second\nprompt');
    // ArrowDown on a recalled entry's first line moves the caret; from its
    // last line it goes on, to the draft.
    await caretAt(0);
    expect((await key({ key: 'ArrowDown' })).defaultPrevented).toBe(false);
    await caretAt(field().value.length);
    await key({ key: 'ArrowDown' });
    expect(field().value).toBe('');

    // A draft: ArrowUp after its start is the caret's; from its start it
    // recalls, and ArrowDown brings the draft back.
    await type('my draft');
    await caretAt(5);
    expect((await key({ key: 'ArrowUp' })).defaultPrevented).toBe(false);
    expect(field().value).toBe('my draft');
    await caretAt(0);
    await key({ key: 'ArrowUp' });
    expect(field().value).toBe('second\nprompt');
    await caretAt(field().value.length);
    await key({ key: 'ArrowDown' });
    expect(field().value).toBe('my draft');

    await type('');
    expect((await key({ key: 'ArrowUp', shiftKey: true })).defaultPrevented).toBe(false);
    expect((await key({ key: 'ArrowUp', isComposing: true })).defaultPrevented).toBe(false);
    expect(field().value).toBe('');
    await type('/');
    expect(options()).toEqual(['/review']);
    await key({ key: 'ArrowUp' });
    expect(field().value).toBe('/');

    // What is sent is recalled at once, before the conversation shows it.
    await type('third');
    await key({ key: 'Enter' });
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(field().value).toBe('');
    await key({ key: 'ArrowUp' });
    expect(field().value).toBe('third');
  });
});

describe('a failed agent', () => {
  it.each([
    ['en', 'Claude Code could not start: its program or saved session could not be found.'],
    ['zh-CN', '无法启动 Claude Code：未找到所需的程序或已保存的会话。'],
  ] as const)('explains a missing session without suggesting another window answered (%s)', async (locale, message) => {
    setLocale(locale);
    const s = new FakeSource();
    const error = { code: 'not_found', message: 'claude: no such session', stderr: 'No conversation found with session ID: missing' };
    s.emit(info({}), { seq: next(), t: 'state', state: 'failed', error });
    await show(s);
    const banner = q('.conv-banner.error')!;
    expect(banner.textContent).toContain(message);
    expect(banner.textContent).not.toContain(t('conversation.error.not_found'));
    expect(banner.querySelector('span')!.title).toBe(error.stderr);
    expect(errorText(error, 'Claude Code', 'conversation.commandFailed')).toBe(t('conversation.error.not_found'));
  });
});

describe('a read-only composer', () => {
  it('has every control disabled', async () => {
    const s = new FakeSource();
    s.emit(
      info({
        state: 'working',
        capabilities: caps({ images: true, queue: true, cancelQueued: true }),
        config: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'a',
            options: [
              { value: 'a', name: 'A' },
              { value: 'b', name: 'B' },
            ],
          },
        ],
      }),
      { seq: next(), t: 'queued', message: 'q1', state: 'queued', content: [{ type: 'text', text: 'x' }] },
    );
    await show(s, true);
    expect(field().disabled).toBe(true);
    expect(q<HTMLButtonElement>('button.conv-select')!.disabled).toBe(true);
    expect(q<HTMLButtonElement>('.conv-plus-btn')!.disabled).toBe(true);
    expect(q<HTMLButtonElement>('.conv-send')!.disabled).toBe(true);
    expect(q('.conv-stop')).toBeNull();
    expect(q('.conv-queued-item button')).toBeNull();
    await paste([png('a.png')]);
    await settle();
    expect(qa('.conv-attachment')).toHaveLength(0);
  });
});

async function renderComposer(overrides: Partial<ComposerProps> & { source: ChatSource }) {
  const inputRef = createRef<HTMLTextAreaElement>();
  const props: ComposerProps = {
    agent: 'Claude Code',
    kind: 'claude',
    queued: [],
    working: false,
    waiting: false,
    viewOnly: false,
    allowFull: true,
    onShowWaiting: () => {},
    inputRef,
    ...overrides,
  };
  await act(async () => root.render(createElement(Composer, props)));
  await settle();
  return props;
}

describe('Composer enhancements (#1, #3, #4, #5, #7, #8, #9)', () => {
  it('#1 renders circular session context ring with hover/click details and cost, hiding rate-limit windows', async () => {
    await act(async () =>
      root.render(
        createElement(UsageLine, {
          usage: {
            used: 60_000,
            size: 200_000,
            cost: { amount: 0.75, currency: 'USD' },
            limits: [{ id: '5h', label: '5h', usedPercent: 95, resetsAt: Math.round(Date.now() / 1000) + 3600 }],
          },
        }),
      ),
    );
    const ring = q<HTMLButtonElement>('.conv-ctx-ring-btn')!;
    expect(ring.getAttribute('role')).toBe('meter');
    expect(ring.getAttribute('aria-valuenow')).toBe('30');
    await click(ring);
    const pop = document.body.querySelector<HTMLElement>('[data-popover="context"]')!;
    expect(pop).not.toBeNull();
    expect(pop.querySelector('.conv-ctx-pct')?.textContent).toBe('30%');
    expect(pop.querySelector('.conv-usage-cost')?.textContent).toBe('$0.75');
    expect(pop.querySelector('.conv-usage-limit')).toBeNull();
  });

  it('#3 filters model picker options by visibleModels, preserves currentValue, and omits More models', async () => {
    const s = new FakeSource();
    const modelOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select' as const,
      currentValue: 'claude-haiku-5-5',
      options: [
        { value: 'claude-haiku-5-5', name: 'Haiku' },
        { value: 'claude-sonnet-5-5', name: 'Sonnet' },
        { value: 'claude-opus-5-5', name: 'Opus' },
      ],
    };
    const onModelChosen = vi.fn();
    await renderComposer({
      source: s,
      chat: { config: [modelOption], commands: [], capabilities: caps({ model: true }) },
      modelPicker: { visibleModels: ['claude-opus-5-5'], onModelChosen },
    });
    const btn = q<HTMLButtonElement>('button.conv-select[data-config="model"]')!;
    await click(btn);
    const menu = document.body.querySelector<HTMLElement>('.conv-select-menu[data-config="model"]')!;
    const labels = Array.from(menu.querySelectorAll<HTMLElement>('[role="option"]')).map((o) => o.dataset.value);
    // Current model (Haiku) stays visible alongside the allowlisted Opus; Sonnet is hidden; no "More models" footer.
    expect(labels).toEqual(['claude-haiku-5-5', 'claude-opus-5-5']);
    expect(menu.querySelector('.conv-select-manage')).toBeNull();
    // A model chosen, once the chat took it, is told (for chat.lastModel.<kind>).
    await click(menu.querySelector<HTMLElement>('[role="option"][data-value="claude-opus-5-5"]'));
    await settle();
    expect(s.setConfig).toHaveBeenCalledWith('model', 'claude-opus-5-5');
    expect(onModelChosen).toHaveBeenCalledWith('claude-opus-5-5');
  });

  it('#4 supports Slack-style queue edit, steer, clear-all, and explicit steer/interrupt while working', async () => {
    const s = new FakeSource();
    s.steerQueued = vi.fn(async () => {});
    const queued = [
      {
        message: 'q1',
        content: [
          { type: 'resource_link' as const, uri: 'file:///w/src/a.ts', name: 'src/a.ts' },
          { type: 'text' as const, text: 'first queued' },
        ],
      },
      { message: 'q2', content: [{ type: 'text' as const, text: 'second queued' }] },
    ];
    await renderComposer({
      source: s,
      working: true,
      queued,
      chat: { config: [], commands: [], capabilities: caps({ queue: true, cancelQueued: true, steer: true }) },
    });
    expect(q('.conv-queued-head')?.textContent).toContain(t('conversation.queued.heading', { n: 2 }));
    expect(q('.conv-queued-chip')?.textContent).toContain('a.ts');

    // Steer a queued item immediately.
    await click(q('.conv-queued-item[data-message="q2"] button[data-action="steer"]'));
    expect(s.steerQueued).toHaveBeenCalledWith('q2', 'steer');

    // Edit moves queued text + file link back into composer after withdrawing.
    await click(q('.conv-queued-item[data-message="q1"] button[data-action="edit"]'));
    await settle();
    expect(s.cancelQueued).toHaveBeenCalledWith('q1');
    expect(field().value).toBe('first queued');
    expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['src/a.ts']);

    // Clear all withdraws every queued message.
    s.cancelQueued.mockClear();
    await click(q('.conv-queued-clear'));
    await settle();
    expect(s.cancelQueued).toHaveBeenCalledWith('q1');
    expect(s.cancelQueued).toHaveBeenCalledWith('q2');

    // Explicit steer button & Cmd+Enter send with delivery 'steer'.
    await click(q('.conv-steer'));
    await settle();
    expect(s.send.mock.calls[0][2]).toBe('steer');
    expect(s.send.mock.calls[0][0]).toEqual([
      { type: 'resource_link', uri: 'file:///w/src/a.ts', name: 'src/a.ts' },
      { type: 'text', text: 'first queued' },
    ]);

    await type('urgent change');
    await key({ key: 'Enter', metaKey: true });
    expect(s.send.mock.calls[1][2]).toBe('steer');
  });

  it('#4 preserves image attachments alongside text and file links when editing a queued message', async () => {
    const s = new FakeSource();
    const imgBlock = { type: 'image' as const, mimeType: 'image/png', data: 'AAAAAAAAAAA=' };
    const queued = [
      {
        message: 'q-img',
        content: [
          imgBlock,
          { type: 'resource_link' as const, uri: 'file:///w/src/a.ts', name: 'src/a.ts' },
          { type: 'text' as const, text: 'check screenshot' },
        ],
      },
      {
        message: 'q-img-only',
        content: [{ type: 'image' as const, mimeType: 'image/jpeg', data: 'BBBB' }],
      },
    ];
    await renderComposer({
      source: s,
      working: true,
      queued,
      chat: { config: [], commands: [], capabilities: caps({ queue: true, cancelQueued: true, images: true }) },
    });

    await click(q('.conv-queued-item[data-message="q-img"] button[data-action="edit"]'));
    await settle();
    expect(s.cancelQueued).toHaveBeenCalledWith('q-img');
    expect(field().value).toBe('check screenshot');
    expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['src/a.ts']);
    expect(qa<HTMLImageElement>('.conv-attachment img')).toHaveLength(1);
    expect(qa<HTMLImageElement>('.conv-attachment img')[0].src).toMatch(/^blob:/);

    // Image-only queued message also restores without inserting empty newlines.
    await click(q('.conv-queued-item[data-message="q-img-only"] button[data-action="edit"]'));
    await settle();
    expect(field().value).toBe('check screenshot');
    expect(qa<HTMLImageElement>('.conv-attachment img')).toHaveLength(2);
    expect(qa<HTMLImageElement>('.conv-attachment img').every((i) => i.src.startsWith('blob:'))).toBe(true);

    // Re-sending includes the restored images, file chip, and text.
    await key({ key: 'Enter' });
    expect(s.send.mock.calls[0][0]).toEqual([
      { type: 'image', mimeType: 'image/jpeg', data: 'BBBB' },
      imgBlock,
      { type: 'resource_link', uri: 'file:///w/src/a.ts', name: 'src/a.ts' },
      { type: 'text', text: 'check screenshot' },
    ]);
  });

  // A message steered already waits in the agent's hands: it says so and
  // offers no second steer (which the agent would refuse), still editing and
  // withdrawing.
  it('#4 shows a steered queued message without its steer button', async () => {
    const s = new FakeSource();
    s.steerQueued = vi.fn(async () => {});
    await renderComposer({
      source: s,
      working: true,
      queued: [
        { message: 'q1', content: [{ type: 'text' as const, text: 'steered' }], steered: true },
        { message: 'q2', content: [{ type: 'text' as const, text: 'waiting' }] },
      ],
      chat: { config: [], commands: [], capabilities: caps({ queue: true, cancelQueued: true, steer: true }) },
    });
    const item = (m: string) => q(`.conv-queued-item[data-message="${m}"]`)!;
    expect(item('q1').querySelector('.conv-queued-tag')?.textContent).toBe(t('conversation.queued.steered'));
    expect(item('q1').querySelector('button[data-action="steer"]')).toBeNull();
    expect(item('q1').querySelector('button[data-action="edit"]')).not.toBeNull();
    expect(item('q2').querySelector('.conv-queued-tag')?.textContent).toBe(t('conversation.queued.tag'));
    expect(item('q2').querySelector('button[data-action="steer"]')).not.toBeNull();
  });

  it('#4 falls back to interrupt delivery when steer is unsupported', async () => {
    const s = new FakeSource();
    await renderComposer({
      source: s,
      working: true,
      chat: { config: [], commands: [], capabilities: caps({ queue: true, steer: false }) },
    });
    await type('stop and do this');
    const steerBtn = q<HTMLButtonElement>('.conv-steer')!;
    expect(steerBtn.dataset.delivery).toBe('interrupt');
    await click(steerBtn);
    await settle();
    expect(s.send.mock.calls[0][2]).toBe('interrupt');
  });

  it('#5 drills into directories on @ autocomplete, attaches space-containing paths as chips, and opens FilePicker without images cap', async () => {
    const s = new FakeSource();
    s.suggestFiles = vi.fn(async (query: string) => {
      if (query === 's') {
        return [
          { path: '/w/src', label: 'src/', isDir: true },
          { path: '/w/my doc.md', label: 'my doc.md' },
        ];
      }
      if (query === 'src/') {
        return [{ path: '/w/src/index.ts', label: 'src/index.ts' }];
      }
      return [];
    });
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ dir: { name: 'w' }, entries: [{ name: 'notes.md', is_dir: false, size: 12 }] }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      await renderComposer({
        source: s,
        base: { m: 'local', dir: '/w' },
        chat: { config: [], commands: [], capabilities: caps({ images: false }) },
      });

      // Directory selection inserts @src/ without trailing space and drills down.
      await type('@s');
      await until(() => options().length === 2);
      await key({ key: 'Enter' });
      expect(field().value).toBe('@src/');
      await until(() => options().length === 1 && options()[0] === 'src/index.ts');

      // Space-containing path from @ becomes a removable file chip instead of broken @ text.
      await type('check @s');
      await until(() => options().length === 2);
      await key({ key: 'ArrowDown' });
      await key({ key: 'Enter' });
      expect(field().value).toBe('check ');
      expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['my doc.md']);

      // Attach-file item lives inside the `+` menu and works even when caps.images is false.
      await click(q<HTMLButtonElement>('.conv-plus-btn')!);
      const pickBtn = document.body.querySelector<HTMLButtonElement>('.conv-plus-menu [data-action="attach-files"]')!;
      expect(pickBtn).not.toBeNull();
      expect(document.body.querySelector('.conv-plus-menu [data-action="attach-images"]')).toBeNull();
      await click(pickBtn);
      await until(() => document.body.querySelector('.file-picker-row[data-path="/w/notes.md"]'));
      await click(document.body.querySelector('.file-picker-row[data-path="/w/notes.md"]'));
      await click(document.body.querySelector('.file-picker-foot .primary'));
      await settle();
      expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['my doc.md', 'notes.md']);

      await key({ key: 'Enter' });
      expect(s.send.mock.calls[0][0]).toEqual([
        { type: 'resource_link', uri: 'file:///w/my%20doc.md', name: 'my doc.md' },
        { type: 'resource_link', uri: 'file:///w/notes.md', name: 'notes.md' },
        { type: 'text', text: 'check' },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('attaches the file explorer’s rows of its machine dropped on it as files (folders too), refusing rows of another machine', async () => {
    const s = new FakeSource();
    await renderComposer({ source: s, base: { m: 'local', dir: '/w' }, chat: { config: [], commands: [], capabilities: caps({}) } });
    const box = q('.conv-box')!;
    /** Drags rows of machine m from the explorer over the box and drops them. */
    async function dropRows(m: string, paths: string[], dirs: string[] = []) {
      const data = new Map<string, string>();
      const dt = {
        types: [] as string[],
        dropEffect: 'none',
        setData(type: string, value: string) {
          data.set(type, value);
          this.types = [...data.keys()];
        },
        getData: (type: string) => data.get(type) ?? '',
      };
      startPathsDrag(dt as unknown as DataTransfer, { m, paths, dirs });
      const over = new Event('dragover', { bubbles: true, cancelable: true });
      Object.defineProperty(over, 'dataTransfer', { value: dt });
      await act(async () => void box.dispatchEvent(over));
      const ev = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'dataTransfer', { value: dt });
      await act(async () => void box.dispatchEvent(ev));
      endPathsDrag();
      return { over, ev };
    }
    const other = await dropRows('remote', ['/w/a.ts']);
    expect([other.over.defaultPrevented, other.ev.defaultPrevented]).toEqual([false, false]);
    expect(qa('.conv-file-chip')).toHaveLength(0);
    const own = await dropRows('local', ['/w/src', '/w/my doc.md', '/etc/hosts'], ['/w/src']);
    expect([own.over.defaultPrevented, own.ev.defaultPrevented]).toEqual([true, true]);
    expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['src', 'my doc.md', '/etc/hosts']);
    await type('look');
    await key({ key: 'Enter' });
    expect(s.send.mock.calls[0][0]).toEqual([
      { type: 'resource_link', uri: 'file:///w/src', name: 'src' },
      { type: 'resource_link', uri: 'file:///w/my%20doc.md', name: 'my doc.md' },
      { type: 'resource_link', uri: 'file:///etc/hosts', name: '/etc/hosts' },
      { type: 'text', text: 'look' },
    ]);
  });

  it('#7 supports Markdown list continuation on Shift+Enter, bold shortcut, and Write/Preview toggle in the + menu', async () => {
    const s = new FakeSource();
    await renderComposer({ source: s });
    await type('- first item');
    field().setSelectionRange(12, 12);
    const ev = await key({ key: 'Enter', shiftKey: true });
    expect(ev.defaultPrevented).toBe(true);
    expect(field().value).toBe('- first item\n- ');

    // Bold shortcut wraps selected word.
    await type('hello world');
    field().setSelectionRange(6, 11);
    await key({ key: 'b', ctrlKey: true });
    expect(field().value).toBe('hello **world**');

    // Toggle Markdown preview from the + menu: preview carries data-select-scope,
    // receives focus, and toggles back on Ctrl/Cmd+Shift+P.
    await click(q<HTMLButtonElement>('.conv-plus-btn')!);
    const toggle = document.body.querySelector<HTMLButtonElement>('.conv-plus-menu .conv-preview-toggle')!;
    await click(toggle);
    expect(field().hidden).toBe(true);
    const previewEl = q<HTMLElement>('.conv-composer-preview')!;
    expect(previewEl).not.toBeNull();
    expect(previewEl.hasAttribute('data-select-scope')).toBe(true);
    expect(document.activeElement).toBe(previewEl);
    await act(async () => {
      previewEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'P', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(field().hidden).toBe(false);
    expect(q('.conv-composer-preview')).toBeNull();
  });

  it('#8 renders project directory and Git branch at the bottom-left of the composer meta bar', async () => {
    const s = new FakeSource();
    await renderComposer({
      source: s,
      kind: 'agy',
      agent: 'Antigravity',
      base: { m: 'local', dir: '/home/u/projects/webherdr' },
      branch: 'main',
    });
    expect(q('.conv-meta-left [data-meta="project"]')?.textContent).toBe('webherdr');
    expect(q('.conv-meta-left [data-meta="project"]')?.getAttribute('title')).toContain('/home/u/projects/webherdr');
    expect(q('.conv-meta-left .conv-branch')?.textContent).toBe('main');
    // As text unless the pane gives what they open.
    expect(q('.conv-meta-left button')).toBeNull();
  });

  it('#8 opens the project folder’s menu and the Git panel from the meta bar when the pane offers them', async () => {
    const s = new FakeSource();
    const onProjectMenu = vi.fn();
    const onBranchOpen = vi.fn();
    await renderComposer({
      source: s,
      base: { m: 'local', dir: '/home/u/projects/webherdr' },
      branch: 'main',
      onProjectMenu,
      onBranchOpen,
    });
    const project = q<HTMLButtonElement>('.conv-meta-left button[data-meta="project"]')!;
    await click(project);
    expect(onProjectMenu).toHaveBeenCalledTimes(1);
    await act(async () => void project.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    expect(onProjectMenu).toHaveBeenCalledTimes(2);
    await click(q<HTMLButtonElement>('.conv-meta-left button.conv-branch')!);
    expect(onBranchOpen).toHaveBeenCalledTimes(1);
  });

  it('#9 compacts context immediately by default and via options popover when compactOptions is enabled, plus /compact instructions', async () => {
    const s = new FakeSource();
    await renderComposer({
      source: s,
      usage: { used: 100_000, size: 200_000 },
      chat: { config: [], commands: [], capabilities: caps({ compact: true }) },
    });
    const btn = q<HTMLButtonElement>('[data-compact]')!;
    expect(btn.disabled).toBe(false);
    expect(btn.title).toContain(t('conversation.compact.clickHint'));

    // Default (compactOptions off): clicking the ring pins context details with a direct compact link (no input/confirm).
    await click(btn);
    let pop = document.body.querySelector<HTMLElement>('.conv-compact-popover')!;
    expect(pop).not.toBeNull();
    expect(pop.querySelector('.conv-compact-input')).toBeNull();
    expect(pop.querySelector('.conv-compact-actions')).toBeNull();
    expect(s.compact).not.toHaveBeenCalled();
    const directLink = pop.querySelector<HTMLButtonElement>('.conv-ctx-compact-link')!;
    expect(directLink).not.toBeNull();
    await click(directLink);
    await settle();
    expect(s.compact).toHaveBeenCalledTimes(1);
    expect(s.compact).toHaveBeenCalledWith();
    expect(document.body.querySelector('.conv-compact-popover')).toBeNull();

    // Hovering the ring and clicking the link also compacts immediately when compactOptions is off.
    s.compact.mockClear();
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, clientX: 1172, clientY: 772 }));
    });
    pop = document.body.querySelector<HTMLElement>('.conv-compact-popover')!;
    expect(pop).not.toBeNull();
    expect(pop.querySelector('.conv-compact-input')).toBeNull();
    await click(pop.querySelector<HTMLButtonElement>('.conv-ctx-compact-link')!);
    await settle();
    expect(s.compact).toHaveBeenCalledTimes(1);
    expect(s.compact).toHaveBeenCalledWith();
    expect(document.body.querySelector('.conv-compact-popover')).toBeNull();

    // With compactOptions enabled: clicking the ring expands focus instructions input + confirmation.
    s.compact.mockClear();
    await renderComposer({
      source: s,
      usage: { used: 100_000, size: 200_000 },
      compactOptions: true,
      chat: { config: [], commands: [], capabilities: caps({ compact: true }) },
    });
    await click(q<HTMLButtonElement>('[data-compact]')!);
    pop = document.body.querySelector<HTMLElement>('.conv-compact-popover')!;
    expect(pop).not.toBeNull();
    const input = pop.querySelector<HTMLInputElement>('.conv-compact-input')!;
    expect(input).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'keep tests');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    // IME composition Enter must not submit compaction prematurely.
    await act(async () => {
      const ime = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      Object.defineProperty(ime, 'isComposing', { value: true });
      input.dispatchEvent(ime);
    });
    expect(s.compact).not.toHaveBeenCalled();
    expect(document.body.querySelector('.conv-compact-popover')).not.toBeNull();
    await click(pop.querySelector('.conv-compact-actions .primary'));
    await settle();
    expect(s.compact).toHaveBeenCalledWith('keep tests');
    expect(document.body.querySelector('.conv-compact-popover')).toBeNull();

    // With compactOptions enabled: hovering and clicking the link expands the options form instead of compacting immediately.
    s.compact.mockClear();
    await act(async () => {
      q<HTMLButtonElement>('[data-compact]')!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, clientX: 1172, clientY: 772 }));
    });
    pop = document.body.querySelector<HTMLElement>('.conv-compact-popover')!;
    await click(pop.querySelector<HTMLButtonElement>('.conv-ctx-compact-link')!);
    expect(s.compact).not.toHaveBeenCalled();
    expect(document.body.querySelector('.conv-compact-input')).not.toBeNull();
    await click(document.body.querySelector('.conv-compact-actions .ghost'));
    expect(document.body.querySelector('.conv-compact-popover')).toBeNull();

    // While compacting: spinner shown in ring and running label inside details popover.
    await renderComposer({
      source: s,
      usage: { used: 100_000, size: 200_000 },
      activity: 'compacting',
      chat: { config: [], commands: [], capabilities: caps({ compact: true }) },
    });
    expect(q('[data-compact] .ui-spinner')).not.toBeNull();
    await click(q('[data-compact]')!);
    expect(document.body.querySelector('[data-popover="context"]')?.textContent).toContain(t('conversation.compact.running'));
    await click(q('[data-compact]')!);

    // Slash command with instructions forwards them too even when compactOptions is off.
    s.compact.mockClear();
    await renderComposer({
      source: s,
      chat: { config: [], commands: [], capabilities: caps({ compact: true }) },
    });
    await type('/compact preserve diff');
    await key({ key: 'Enter' });
    expect(s.compact).toHaveBeenCalledWith('preserve diff');

    // Stale/invalidated context usage after compact renders 0% with data-stale="true" and waiting hint.
    await renderComposer({
      source: s,
      usage: { used: 0, size: 1_048_576, stale: true },
      chat: { config: [], commands: [], capabilities: caps({ compact: true }) },
    });
    const staleBtn = q<HTMLButtonElement>('[data-compact]')!;
    expect(staleBtn.dataset.stale).toBe('true');
    expect(staleBtn.getAttribute('aria-valuenow')).toBe('0');
    expect(staleBtn.title).toContain(t('conversation.usage.stale'));
    await click(staleBtn);
    const stalePop = document.body.querySelector<HTMLElement>('[data-popover="context"]')!;
    expect(stalePop.textContent).toContain('0%');
    expect(stalePop.textContent).toContain(t('conversation.usage.stale'));
  });

  it('protects diagonal pointer movement from the context ring toward the compact link and closes when moving away', async () => {
    const above = { left: 914, right: 1184, top: 630, bottom: 754 };
    const origin = { x: 1172, y: 772 };
    // Diagonal sweep up-left toward the bottom-left compact link (and slight initial left drift) stays inside the safe corridor.
    expect(inPopoverCorridor({ x: 1152, y: 772 }, origin, above)).toBe(true);
    expect(inPopoverCorridor({ x: 1050, y: 764 }, origin, above)).toBe(true);
    expect(inPopoverCorridor({ x: 960, y: 756 }, origin, above)).toBe(true);
    // Moving downward below the trigger or far left away from the popover leaves the corridor.
    expect(inPopoverCorridor({ x: 1172, y: 790 }, origin, above)).toBe(false);
    expect(inPopoverCorridor({ x: 860, y: 772 }, origin, above)).toBe(false);
    // Symmetric check when the popover is placed below the trigger.
    const below = { left: 914, right: 1184, top: 120, bottom: 244 };
    expect(inPopoverCorridor({ x: 1050, y: 110 }, { x: 1172, y: 102 }, below)).toBe(true);
    expect(inPopoverCorridor({ x: 1172, y: 80 }, { x: 1172, y: 102 }, below)).toBe(false);

    vi.useFakeTimers();
    try {
      const onCompact = vi.fn();
      await act(async () =>
        root.render(
          createElement(UsageLine, {
            usage: { used: 100_000, size: 200_000 },
            canCompact: true,
            compactReady: true,
            onCompact,
          }),
        ),
      );

      const ring = q<HTMLButtonElement>('[data-compact]')!;
      vi.spyOn(ring, 'getBoundingClientRect').mockReturnValue({
        left: 1160,
        right: 1184,
        top: 760,
        bottom: 784,
        width: 24,
        height: 24,
        x: 1160,
        y: 760,
        toJSON: () => ({}),
      });

      // Touch pointer does not open via hover.
      await act(async () => {
        const touch = new MouseEvent('pointerover', { bubbles: true, clientX: 1172, clientY: 772 });
        Object.defineProperty(touch, 'pointerType', { value: 'touch' });
        ring.dispatchEvent(touch);
      });
      expect(document.body.querySelector('.conv-compact-popover')).toBeNull();

      // Mouse hover opens the popover.
      await act(async () => {
        ring.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, clientX: 1172, clientY: 772 }));
      });
      const pop = document.body.querySelector<HTMLElement>('.conv-compact-popover')!;
      expect(pop).not.toBeNull();
      vi.spyOn(pop, 'getBoundingClientRect').mockReturnValue({
        ...above,
        width: above.right - above.left,
        height: above.bottom - above.top,
        x: above.left,
        y: above.top,
        toJSON: () => ({}),
      });

      // Leave the ring and move slowly along the diagonal toward the bottom-left compact link
      // (total travel > HOVER_CLOSE_MS): corridor protection keeps the popover open.
      await act(async () => {
        ring.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, clientX: 1158, clientY: 771 }));
        document.body.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 1140, clientY: 770 }));
        vi.advanceTimersByTime(HOVER_CLOSE_MS - 80);
        document.body.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 1060, clientY: 764 }));
        vi.advanceTimersByTime(HOVER_CLOSE_MS - 80);
        document.body.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 980, clientY: 758 }));
        vi.advanceTimersByTime(HOVER_CLOSE_MS - 80);
      });
      expect(document.body.querySelector('.conv-compact-popover')).not.toBeNull();

      // Arriving inside the popover cancels the close timer and lets the user click compact.
      await act(async () => {
        pop.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, clientX: 950, clientY: 745 }));
        vi.advanceTimersByTime(HOVER_CLOSE_MS * 2);
      });
      expect(document.body.querySelector('.conv-compact-popover')).not.toBeNull();
      await click(pop.querySelector<HTMLButtonElement>('.conv-ctx-compact-link')!);
      expect(onCompact).toHaveBeenCalledTimes(1);
      expect(document.body.querySelector('.conv-compact-popover')).toBeNull();

      // Moving away outside the corridor closes cleanly even if the pointer keeps moving elsewhere.
      await act(async () => {
        ring.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, clientX: 1172, clientY: 772 }));
      });
      const pop2 = document.body.querySelector<HTMLElement>('.conv-compact-popover')!;
      vi.spyOn(pop2, 'getBoundingClientRect').mockReturnValue({
        ...above,
        width: above.right - above.left,
        height: above.bottom - above.top,
        x: above.left,
        y: above.top,
        toJSON: () => ({}),
      });
      await act(async () => {
        ring.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, clientX: 1172, clientY: 790 }));
        document.body.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 1172, clientY: 800 }));
        vi.advanceTimersByTime(150);
        document.body.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 1172, clientY: 820 }));
        vi.advanceTimersByTime(HOVER_CLOSE_MS);
      });
      expect(document.body.querySelector('.conv-compact-popover')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('persists pasted images, attached files, and text across unmount/remount and clears them on send', async () => {
    const s1 = new FakeSource('chat-draft-img');
    s1.emit(info({ capabilities: caps({ images: true }) }));
    await show(s1);

    await type('explain this screenshot');
    await paste([png('shot-1.png', 10), png('shot-2.png', 12)]);
    await until(() => qa('.conv-attachment').length === 2);

    // Simulate switching away to another workspace/window (unmounting the chat pane).
    await act(async () => root.unmount());
    root = createRoot(host);

    // Remount with a fresh ChatSource instance for the same chat id.
    const s2 = new FakeSource('chat-draft-img');
    s2.emit(info({ capabilities: caps({ images: true }) }));
    await show(s2);

    expect(field().value).toBe('explain this screenshot');
    expect(qa<HTMLImageElement>('.conv-attachment img').map((i) => i.alt)).toEqual(['shot-1.png', 'shot-2.png']);

    // Removing an image updates the persisted draft so a subsequent remount reflects it.
    await click(qa('.conv-attachment-remove')[0]);
    expect(qa<HTMLImageElement>('.conv-attachment img').map((i) => i.alt)).toEqual(['shot-2.png']);

    await act(async () => root.unmount());
    root = createRoot(host);
    const s3 = new FakeSource('chat-draft-img');
    s3.emit(info({ capabilities: caps({ images: true }) }));
    await show(s3);
    expect(qa<HTMLImageElement>('.conv-attachment img').map((i) => i.alt)).toEqual(['shot-2.png']);

    // Sending sends the restored image + text and clears the persisted draft.
    await key({ key: 'Enter' });
    expect(s3.send).toHaveBeenCalledTimes(1);
    expect(s3.send.mock.calls[0][0]).toEqual([
      expect.objectContaining({ type: 'image', mimeType: 'image/png' }),
      { type: 'text', text: 'explain this screenshot' },
    ]);

    await act(async () => root.unmount());
    root = createRoot(host);
    const s4 = new FakeSource('chat-draft-img');
    s4.emit(info({ capabilities: caps({ images: true }) }));
    await show(s4);
    expect(field().value).toBe('');
    expect(qa('.conv-attachment')).toHaveLength(0);
  });

  it('keeps an image pasted right before switching away while FileReader is still in flight', async () => {
    const s1 = new FakeSource('chat-inflight-img');
    s1.emit(info({ capabilities: caps({ images: true }) }));
    await show(s1);

    // Paste and immediately unmount before FileReader finishes.
    await paste([png('fast-switch.png', 16)]);
    await act(async () => root.unmount());
    await settle();
    await settle();

    // Returning to the chat restores the decoded image.
    root = createRoot(host);
    const s2 = new FakeSource('chat-inflight-img');
    s2.emit(info({ capabilities: caps({ images: true }) }));
    await show(s2);
    await until(() => qa('.conv-attachment').length === 1);
    expect(qa<HTMLImageElement>('.conv-attachment img').map((i) => i.alt)).toEqual(['fast-switch.png']);
  });

  it('syncs pasted image drafts across windows via BroadcastChannel', async () => {
    const channels = new Set<{ name: string; onmessage: ((ev: MessageEvent) => void) | null }>();
    class FakeBroadcastChannel {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor(readonly name: string) {
        channels.add(this);
      }
      postMessage(data: unknown) {
        for (const ch of channels) {
          if (ch !== this && ch.name === this.name) ch.onmessage?.({ data } as MessageEvent);
        }
      }
      close() {
        channels.delete(this);
      }
    }
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
    try {
      clearDrafts();
      // Simulate a detached window mounting empty while a peer window holds a draft with an image.
      const peer = new FakeBroadcastChannel(`${APP_SLUG}:composer-drafts`);
      peer.onmessage = (ev) => {
        const msg = ev.data as { type?: string; id?: string };
        if (msg.type === 'need' && msg.id === 'chat-peer-img') {
          peer.postMessage({
            type: 'draft',
            id: 'chat-peer-img',
            reply: true,
            draft: {
              text: 'from main window',
              attachments: [{ id: 'a99', name: 'peer.png', mimeType: 'image/png', data: 'AAAA', size: 3 }],
              attachedFiles: [],
              mentions: [],
            },
          });
        }
      };

      const s = new FakeSource('chat-peer-img');
      s.emit(info({ capabilities: caps({ images: true }) }));
      await show(s);

      expect(field().value).toBe('from main window');
      expect(qa<HTMLImageElement>('.conv-attachment img').map((i) => i.alt)).toEqual(['peer.png']);
      peer.close();
    } finally {
      clearDrafts();
      vi.unstubAllGlobals();
    }
  });

  it('revokes attachment object URLs on remove and unmount, and throttles draft broadcast without base64', async () => {
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL');
    const posted: unknown[] = [];
    const channels = new Set<{ name: string; onmessage: ((ev: MessageEvent) => void) | null }>();
    class FakeBroadcastChannel {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor(readonly name: string) {
        channels.add(this);
      }
      postMessage(data: unknown) {
        posted.push(data);
        for (const ch of channels) {
          if (ch !== this && ch.name === this.name) ch.onmessage?.({ data } as MessageEvent);
        }
      }
      close() {
        channels.delete(this);
      }
    }
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
    try {
      clearDrafts();
      const s = new FakeSource('chat-throttle');
      s.emit(info({ capabilities: caps({ images: true }) }));
      await show(s);
      await paste([png('a.png'), png('b.png')]);
      await until(() => qa('.conv-attachment').length === 2);
      const urls = qa<HTMLImageElement>('.conv-attachment img').map((i) => i.src);
      expect(urls.every((u) => u.startsWith('blob:'))).toBe(true);

      // Removing one attachment revokes its object URL immediately.
      await click(q(`[aria-label="${t('conversation.attach.remove', { name: 'a.png' })}"]`));
      expect(revokeSpy).toHaveBeenCalledWith(urls[0]);

      // Rapid typing is throttled into one broadcast and never includes base64 image payloads.
      posted.length = 0;
      vi.useFakeTimers();
      try {
        await type('one');
        await type('one two');
        await type('one two three');
        expect(posted).toHaveLength(0);
        await act(async () => void (await vi.advanceTimersByTimeAsync(300)));
        expect(posted).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
      const msg = posted[0] as { type: string; draft: { text: string; attachments: unknown[] } };
      expect(msg.type).toBe('draft');
      expect(msg.draft.text).toBe('one two three');
      expect(msg.draft.attachments).toEqual([]);

      // Unmounting revokes the remaining attachment's object URL.
      await act(async () => root.unmount());
      expect(revokeSpy).toHaveBeenCalledWith(urls[1]);
    } finally {
      revokeSpy.mockRestore();
      clearDrafts();
      vi.unstubAllGlobals();
    }
  });

  it('renders Grok permission mode selector and allows switching to full access when enabled', async () => {
    const s = new FakeSource('grok-mode-chat');
    await renderComposer({
      source: s,
      kind: 'grok',
      agent: 'Grok',
      allowFull: true,
      chat: {
        config: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'grok-4.7',
            options: [{ value: 'grok-4.7', name: 'Grok 4.7' }],
          },
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            currentValue: 'default',
            options: [
              { value: 'default', name: 'Default' },
              { value: 'acceptEdits', name: 'Accept Edits' },
              { value: 'full', name: 'Full Access', full: true },
            ],
          },
        ],
        commands: [],
        capabilities: caps({ images: true, model: true }),
      },
    });

    const modeBtn = q<HTMLButtonElement>('button.conv-select[data-config="mode"]')!;
    expect(modeBtn).not.toBeNull();
    expect(modeBtn.dataset.value).toBe('default');
    await click(modeBtn);
    const fullOpt = document.body.querySelector<HTMLElement>('.conv-select-menu[data-config="mode"] [data-value="full"]')!;
    expect(fullOpt).not.toBeNull();
    expect(fullOpt.getAttribute('aria-disabled')).toBeNull();
    await click(fullOpt);
    await settle();
    expect(s.setConfig).toHaveBeenCalledWith('mode', 'full');
  });
});
