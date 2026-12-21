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
import { act, createRef } from 'react';
import { conversationHost, setConversationHost } from '@workspace/session-views/conversation/host';
import { APP_SLUG } from '@workspace/client-core/brand';
import { registerConversationAiHooks } from '@workspace/session-views/conversation/aiHooks';
import {
  clearDrafts,
  Composer,
  grow,
  GROW_SLACK_PX,
  matchSlashCommands,
  UsageLine,
  type ComposerProps,
} from '@workspace/session-views/conversation/Composer';
import {
  addToDraft,
  DRAFT_RETENTION_MS,
  draftOf,
  emptyDraft,
  flushKeptDrafts,
  keepDraft,
  MAX_KEPT_DRAFT_CHARS,
  MAX_KEPT_DRAFTS,
} from '@workspace/conversation/drafts';
import { forgetClientScope } from '@workspace/client-core/clientScope';
import { setToastSink } from '@workspace/ui/toast';
import { HOVER_CLOSE_MS, HOVER_OPEN_MS } from '@workspace/ui/HoverCard';
import { errorText } from '@workspace/session-views/conversation/parts';
import { FakeSource, info, next, pendingReply, prompt, sourceError, text } from '@workspace/conversation/testing/fakeSource';
import {
  click,
  emit,
  field,
  host,
  key,
  q,
  qa,
  render,
  settle,
  show,
  showEvents,
  type,
  unmount,
  until,
  useConversation,
} from './conversationFixture';
import { clearInputHistory, inputHistory, recordInput } from '@workspace/conversation/inputHistory';
import { MAX_IMAGE, NO_CAPABILITIES, type Capabilities, type ChatEvent, type QueuedMessage } from '@workspace/conversation/model';
import type { ChatSource } from '@workspace/conversation/source';
import { setLocale } from '@workspace/ui/kit';
import { t } from '@workspace/session-i18n';
import { pathRef } from '@workspace/ui/objects';
import { registerMentions } from '@workspace/session-views/mentions/model';
import { endObjectDrag, objectClipboardData, startObjectDrag } from '@workspace/ui/objectTransfer';
import { closeMenu, isItem, useMenu, type MenuItem } from '@workspace/ui/contextMenu';
import { pointer, tooltipText } from '@workspace/ui/testing';

beforeEach(() => clearDrafts());
afterEach(() => {
  clearDrafts();
  setLocale('en');
});
useConversation({ portals: true });

const options = () => qa('[role="option"]').map((o) => o.querySelector('.picker-label')?.textContent);
/** An item of the open menu (the `+` button's: the kit's menu) by its name. */
const plusItem = (label: string): MenuItem | undefined =>
  (useMenu.getState().menu?.entries ?? []).filter(isItem).find((e) => e.label === label);
const caps = (enabled: Partial<Capabilities>) => ({ ...NO_CAPABILITIES, ...enabled });
const session = (enabled: Partial<Capabilities>) => ({ config: [], commands: [], capabilities: caps(enabled) });
const queuedEv = (message: string, value: string, clientId?: string): ChatEvent => ({
  seq: next(),
  t: 'queued',
  message,
  clientId,
  state: 'queued',
  content: [text(value)],
});

/** A PNG of n bytes (its content does not matter here). */
const png = (name: string, n = 8) => new File([new Uint8Array(n)], name, { type: 'image/png' });

async function paste(files: File[], types = ['Files']) {
  const ev = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'clipboardData', { value: { files, types } });
  await act(async () => void field().dispatchEvent(ev));
  return ev;
}
async function drop(data: unknown) {
  const box = q('.conv-box')!;
  const over = new Event('dragover', { bubbles: true, cancelable: true });
  Object.defineProperty(over, 'dataTransfer', { value: data });
  await act(async () => void box.dispatchEvent(over));
  const said = box.getAttribute('data-drop');
  const hint = q('.ui-drop-hint')?.textContent;
  const ev = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'dataTransfer', { value: data });
  await act(async () => void box.dispatchEvent(ev));
  return { over, ev, said, hint };
}

const images = () => qa<HTMLImageElement>('.conv-attachment img');
const imageNames = () => images().map((i) => i.alt);
async function imageChat(id: string) {
  const source = new FakeSource(id);
  source.emit(info({ capabilities: caps({ images: true }) }));
  await show(source);
  return source;
}

describe('a draft kept in the browser’s storage', () => {
  const keptPrefix = `${APP_SLUG}.composerDraft.`;
  const keptKeyOf = (id: string) => `${keptPrefix}${id}`;
  const setKept = (id: string, row: Record<string, unknown>) => localStorage.setItem(keptKeyOf(id), JSON.stringify(row));
  const kept = () => {
    const rows: [string, Record<string, unknown>][] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(keptPrefix)) continue;
      const raw = localStorage.getItem(key);
      if (raw === null) continue;
      try {
        rows.push([key.slice(keptPrefix.length), JSON.parse(raw) as Record<string, unknown>]);
      } catch {
        // Skip corrupted entries in helper; tests assert raw value directly.
      }
    }
    return rows;
  };

  it('outlives a reload as text and file chips, never images, and goes when sent', async () => {
    const s = await imageChat('chat-keep');
    await paste([png('shot.png')]);
    await until(() => qa('.conv-attachment').length === 1);
    await type('half a thought');
    flushKeptDrafts();
    const stored = kept();
    expect(stored).toMatchObject([['chat-keep', { text: 'half a thought', files: [], mentions: [] }]]);
    expect(JSON.stringify(stored)).not.toContain('shot.png');

    // A page loaded again (a fresh module) finds the text, without the image.
    vi.resetModules();
    const fresh = await import('@workspace/conversation/drafts');
    expect(fresh.draftOf(s)).toEqual({ ...emptyDraft(), text: 'half a thought' });

    // Sending empties it at once: a reload right after brings nothing back.
    await key();
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(kept()).toEqual([]);
  });

  it('preserves unreadable entries and retries local edits and removals once storage recovers', () => {
    const saved = { text: 'other', files: [], mentions: [], at: Date.now() };
    setKept('a\u001fchat', saved);
    setKept('b\u001fchat', saved);
    const futureRaw = JSON.stringify({ version: 2 });
    localStorage.setItem(keptKeyOf('future'), futureRaw);
    localStorage.setItem(keptKeyOf('new'), '[');
    expect(draftOf(new FakeSource('b\u001fchat')).text).toBe('other');
    addToDraft('new', { text: 'local' });
    forgetClientScope('a');
    expect(localStorage.getItem(keptKeyOf('future'))).toBe(futureRaw);
    expect(localStorage.getItem(keptKeyOf('new'))).toBe('[');
    expect(localStorage.getItem(keptKeyOf('a\u001fchat'))).toBeNull();

    localStorage.removeItem(keptKeyOf('new'));
    const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new Error('quota');
    });
    try {
      flushKeptDrafts();
      expect(localStorage.getItem(keptKeyOf('new'))).toBeNull();
    } finally {
      quota.mockRestore();
    }
    flushKeptDrafts();
    expect(JSON.parse(localStorage.getItem(keptKeyOf('b\u001fchat'))!)).toEqual(saved);
    expect(JSON.parse(localStorage.getItem(keptKeyOf('new'))!)).toEqual(expect.objectContaining({ text: 'local' }));
    expect(localStorage.getItem(keptKeyOf('future'))).toBe(futureRaw);
  });

  it('is bounded, dropped after its retention, and forgotten with the client’s scope', async () => {
    const old = Date.now() - DRAFT_RETENTION_MS - 1000;
    setKept('chat-stale', { text: 'long ago', files: [], mentions: [], at: old });
    setKept('hubA\u001fchat-1', { text: 'of hub A', files: [], mentions: [], at: Date.now() });
    expect(draftOf({ id: 'chat-stale' }).text).toBe('');
    expect(draftOf({ id: 'hubA\u001fchat-1' }).text).toBe('of hub A');

    for (let i = 0; i < MAX_KEPT_DRAFTS + 5; i++) {
      keepDraft({ id: `chat-n${i}` }, { ...emptyDraft(), text: `draft ${i}` }, false);
    }
    flushKeptDrafts();
    const ids = kept().map(([id]) => id);
    expect(ids).toHaveLength(MAX_KEPT_DRAFTS);
    expect(ids).not.toContain('chat-n0');
    expect(ids).toContain(`chat-n${MAX_KEPT_DRAFTS + 4}`);

    keepDraft({ id: 'hubA\u001fchat-2' }, { ...emptyDraft(), text: 'also hub A' }, false);
    flushKeptDrafts();
    const other = { id: 'other-hubA\u001fchat-2' };
    keepDraft(other, { ...emptyDraft(), text: 'keep this draft' }, false);
    flushKeptDrafts();
    recordInput('chat:hubA\u001fchat-2', 'removed');
    recordInput('chat:' + other.id, 'kept');
    forgetClientScope('hubA');
    expect(inputHistory('chat:hubA\u001fchat-2')).toEqual([]);
    expect(inputHistory('chat:' + other.id)).toEqual(['kept']);
    expect(draftOf(other).text).toBe('keep this draft');
    expect(kept().map(([id]) => id)).toContain(other.id);
    expect(kept().some(([id]) => id.startsWith('hubA'))).toBe(false);
    expect(draftOf({ id: 'hubA\u001fchat-2' }).text).toBe('');
  });
});

describe('images', () => {
  it('are attached by pasting, dropping or picking them, shown, removable, and sent before the text', async () => {
    const s = await showEvents(info({ capabilities: caps({ images: true }) }));
    const pasted = await paste([png('shot.png')]);
    expect(pasted.defaultPrevented).toBe(true);
    await until(() => qa('.conv-attachment').length === 1);
    const dropped = await drop({ files: [png('dropped.png')], types: ['Files'], dropEffect: 'none' });
    expect(dropped.over.defaultPrevented).toBe(true);
    expect(dropped.said).not.toBeNull();
    await until(() => qa('.conv-attachment').length === 2);
    const input = q<HTMLInputElement>('input[type="file"]')!;
    expect(input.accept).toBe('image/png,image/jpeg,image/gif,image/webp');
    Object.defineProperty(input, 'files', { configurable: true, value: [png('picked.png')] });
    await act(async () => void input.dispatchEvent(new Event('change', { bubbles: true })));
    await until(() => qa('.conv-attachment').length === 3);
    expect(imageNames()).toEqual(['shot.png', 'dropped.png', 'picked.png']);
    expect(q<HTMLImageElement>('.conv-attachment img')!.src).toMatch(/^blob:/);
    await click(q(`[aria-label="${t('conversation.attach.remove', { name: 'dropped.png' })}"]`));
    expect(qa('.conv-attachment')).toHaveLength(2);
    await type('what is this?');
    await key();
    const [content] = s.send.mock.calls[0];
    expect(content.map((b) => b.type)).toEqual(['image', 'image', 'text']);
    expect(content[0]).toEqual({ type: 'image', mimeType: 'image/png', data: 'AAAAAAAAAAA=' });
    expect(qa('.conv-attachment')).toHaveLength(0);
    // Images alone are a message too.
    await paste([png('alone.png')]);
    await until(() => qa('.conv-attachment').length === 1);
    expect(q('.conv-send')!.hasAttribute('aria-disabled')).toBe(false);
  });

  it('keep to the host’s limits and its types; text pasted with them stays the field’s', async () => {
    await showEvents(info({ capabilities: caps({ images: true }) }));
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
    await showEvents(info({ capabilities: caps({}) }));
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
    // The kit's list in a popover over the page (the overlay stack's), the
    // field keeping the keyboard.
    const list = document.getElementById(ta.getAttribute('aria-controls')!)!;
    expect(list.getAttribute('role')).toBe('listbox');
    expect(list.closest('.ui-popover[data-float]')).not.toBeNull();
    await key({ key: 'ArrowDown' });
    expect(qa('[role="option"]')[1].getAttribute('aria-selected')).toBe('true');
    await key();
    expect(ta.value).toBe('look at @src/api.ts ');
    expect(q('[role="listbox"]')).toBeNull();
    expect(s.send).not.toHaveBeenCalled();
    await key();
    expect(s.send.mock.calls[0][0]).toEqual([
      { type: 'resource_link', uri: 'file:///w/src/api.ts', name: 'src/api.ts' },
      text('look at @src/api.ts'),
    ]);
  });

  it('offers the agent’s commands after /, and compact where the agent can; Escape closes it', async () => {
    const s = await showEvents(
      info({
        capabilities: caps({ compact: true }),
        commands: [{ name: 'review', description: 'Review a PR', argumentHint: '[pr]' }, { name: 'init' }],
      }),
    );
    await type('/');
    expect(options()).toEqual(['/review', '/init', '/compact']);
    expect(q('[role="option"] .hint')?.textContent).toBe('[pr]');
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
    await act(async () => field().focus());
    await click(qa('[role="option"]')[0]);
    expect(field().value).toBe('/review ');
    expect(document.activeElement).toBe(field());
    // Compact, chosen: sent as compact.
    await type('/comp');
    await key({ key: 'Tab' });
    expect(field().value).toBe('/compact ');
    // Valid leading slash command is highlighted in the backdrop layer.
    expect(q('.conv-field')?.getAttribute('data-valid-slash')).toBe('/compact');
    expect(q('.conv-slash-highlight')?.textContent).toBe('/compact');
    await key();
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

    await showEvents(
      info({
        capabilities: caps({ compact: true }),
        commands: [{ name: 'plan-review' }, { name: 'plan', description: 'Enter plan' }],
      }),
    );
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

  // The kit's list of a dropdown, by the option's name (its accessible name).
  const LABELS: Record<string, string> = {
    model: 'conversation.config.model',
    mode: 'conversation.config.mode',
    thought_level: 'conversation.config.effort',
  };
  const menuOf = (cat: string) => q(`[role="listbox"][aria-label="${t(LABELS[cat] as 'conversation.config.model')}"]`);
  const menuOptions = (cat: string) => Array.from(menuOf(cat)?.querySelectorAll<HTMLElement>('[role="option"]') ?? []);
  const names = (cat: string) => menuOptions(cat).map((o) => o.querySelector('.picker-label')?.textContent);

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
    await show(s, { allowFull: true });
    const mode = q<HTMLButtonElement>('button.conv-select')!;
    expect(mode.textContent).toBe(names[1]);
    await click(mode);
    expect(menuOptions('mode').map((o) => o.querySelector('.picker-label')?.textContent)).toEqual(names);
    await click(menuOptions('mode')[2]);
    expect(s.setConfig).toHaveBeenCalledWith('mode', 'bypassPermissions');
    await emit(s, info({ config: [{ ...modeConfig, currentValue: 'bypassPermissions' }] }));
    expect(mode.textContent).toBe(names[2]);
    expect(t('vocab.chat.mode.plan')).toBe(names[0]);
  });

  it('are chosen with the kit’s dropdowns: the model, the effort where there is a choice, the mode in the view’s words', async () => {
    const s = await showEvents(info({ config }));
    const selects = qa<HTMLButtonElement>('button.conv-select');
    expect(selects.map((x) => x.getAttribute('aria-label'))).toEqual([t('conversation.config.model'), t('conversation.config.mode')]);
    const [model, mode] = selects;
    expect(model.dataset.value).toBe('claude-haiku-5-5');
    expect(model.textContent).toBe('Haiku');
    await click(model);
    // The model's values are this session's (their header).
    expect(names('model')).toEqual(['Haiku', 'Opus']);
    expect(menuOf('model')!.closest('.ui-popover')!.textContent).toContain(t('conversation.config.modelSession'));
    await click(model); // close
    expect(menuOf('model')).toBeNull();
    await click(mode);
    expect(names('mode')).toEqual([
      t('vocab.chat.mode.default'),
      t('vocab.chat.mode.acceptEdits'),
      t('vocab.chat.mode.plan'),
      t('vocab.chat.mode.full'),
      'agent custom',
    ]);
    await click(mode); // close

    const change = pendingReply();
    s.setConfig.mockReturnValueOnce(change.promise);
    await click(model);
    await click(menuOptions('model')[1]);
    expect(s.setConfig).toHaveBeenCalledWith('model', 'claude-opus-5-5');
    expect(menuOf('model')).toBeNull();
    // Shown as asked, and not changed again until the host took it.
    expect(model.dataset.value).toBe('claude-opus-5-5');
    expect(model.getAttribute('aria-disabled')).toBe('true');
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
    await act(async () => change.resolve());
    await settle();
    expect(model.getAttribute('aria-disabled')).toBeNull();
    expect(model.dataset.value).toBe('claude-opus-5-5');
    // The new model has a choice of effort: its own dropdown beside the model's.
    expect(qa<HTMLButtonElement>('button.conv-select').map((x) => x.dataset.config)).toEqual(['model', 'thought_level', 'mode']);
    expect(model.textContent).toBe('Opus');
    const effort = q<HTMLButtonElement>('button.conv-select[data-config="thought_level"]')!;
    expect(effort.textContent).toBe('High');
    expect(tooltipText(effort)).toContain(t('conversation.config.effortHint'));
    await click(effort);
    expect(names('thought_level')).toEqual(['Low', 'High']);
    await click(menuOptions('thought_level')[0]);
    expect(s.setConfig).toHaveBeenCalledWith('effort', 'low');
    s.setConfig.mockRejectedValueOnce(sourceError('busy'));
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

  it('take the keyboard as every dropdown does, giving it back to their button', async () => {
    const s = await showEvents(info({ config }));
    const model = q<HTMLButtonElement>('button.conv-select[data-config="model"]')!;
    const keyOn = (el: Element, k: string) =>
      act(async () => void el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })));
    await act(async () => model.focus());
    await keyOn(model, 'ArrowDown');
    await settle();
    expect(menuOf('model')).not.toBeNull();
    // The list's search field has the keyboard (hidden in a short list).
    const search = document.activeElement as HTMLElement;
    expect(search.getAttribute('role')).toBe('combobox');
    await keyOn(search, 'ArrowDown');
    expect(menuOptions('model')[1].classList.contains('active')).toBe(true);
    await keyOn(search, 'Escape');
    await settle();
    expect(menuOf('model')).toBeNull();
    expect(document.activeElement).toBe(model);
    // Open again and pick with Enter.
    await keyOn(model, 'ArrowDown');
    await settle();
    const again = document.activeElement as HTMLElement;
    await keyOn(again, 'End');
    await keyOn(again, 'Enter');
    await settle();
    expect(s.setConfig).toHaveBeenCalledWith('model', 'claude-opus-5-5');
    expect(document.activeElement).toBe(model);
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
    const off = (el: HTMLElement) => el.getAttribute('aria-disabled') === 'true';
    const shown = async () => {
      const mode = q<HTMLButtonElement>('button.conv-select[data-config="mode"]')!;
      if (!off(mode)) await click(mode);
      const opts = menuOptions('mode').map((o) => [
        o.dataset.value,
        o.querySelector('.picker-label')?.textContent,
        o.getAttribute('aria-disabled') === 'true',
        o.querySelector('.picker-reason')?.textContent,
      ]);
      if (menuOf('mode')) await click(mode);
      return { mode, options: opts };
    };
    await show(s, { allowFull: false });
    let { mode, options } = await shown();
    const fullName = t('vocab.chat.mode.full');
    // Each says why it cannot be chosen, as its second line.
    const why = t('conversation.config.fullOffHint');
    expect(options).toEqual([
      ['default', t('vocab.chat.mode.default'), false, undefined],
      ['full', fullName, true, why],
      ['yolo', 'YOLO', true, why],
    ]);
    expect(tooltipText(mode)).toContain(why);
    expect(off(mode)).toBe(false);
    // Disabled options cannot be clicked.
    await click(mode);
    await click(menuOptions('mode')[1]);
    expect(s.setConfig).not.toHaveBeenCalled();
    await click(mode);
    // Allowed: offered as any other.
    await show(s, { allowFull: true });
    ({ mode, options } = await shown());
    expect(options).toEqual([
      ['default', t('vocab.chat.mode.default'), false, undefined],
      ['full', fullName, false, undefined],
      ['yolo', 'YOLO', false, undefined],
    ]);
    expect(tooltipText(mode)).not.toContain(why);
    // The wheel never changes what an agent may do.
    const wheel = new WheelEvent('wheel', { deltaY: 100, deltaMode: 1, bubbles: true, cancelable: true });
    await act(async () => void mode.dispatchEvent(wheel));
    expect(s.setConfig).not.toHaveBeenCalled();
    // View only: nothing is chosen, and it says why.
    await show(s, { viewOnly: true, allowFull: true });
    ({ mode } = await shown());
    expect(off(mode)).toBe(true);
    expect(tooltipText(mode)).toContain(t('ui.disabled.viewOnly'));
  });
});

describe('Send', () => {
  it('with nothing to send says so in its hint, stays focusable, and neither a press nor Enter sends', async () => {
    const s = await showEvents();
    const send = q<HTMLButtonElement>('.conv-send')!;
    expect(send.disabled).toBe(false);
    expect(send.getAttribute('aria-disabled')).toBe('true');
    expect(tooltipText(send)).toBe(`${t('conversation.sendHint')}${t('conversation.send.empty')}`);
    await click(send);
    await key();
    expect(s.send).not.toHaveBeenCalled();
    // With text it sends, and says no reason.
    await type('hello');
    expect(send.hasAttribute('aria-disabled')).toBe(false);
    expect(tooltipText(send)).toBe(t('conversation.sendHint'));
    await click(send);
    expect(s.send).toHaveBeenCalledTimes(1);
  });
});

describe('a message sent while a turn runs', () => {
  it('is queued, shown in the queue and withdrawn where the agent can', async () => {
    const s = await showEvents(info({ state: 'working', capabilities: caps({ queue: true, cancelQueued: true }) }));
    const send = q<HTMLButtonElement>('.conv-send')!;
    expect(send.getAttribute('aria-label')).toBe(t('conversation.queue'));
    expect(field().placeholder).toBe(t('conversation.composer.queuePlaceholder', { agent: 'Claude Code' }));
    await type('and also this');
    expect(tooltipText(send)).toBe(t('conversation.queueHint', { agent: 'Claude Code' }));
    await key();
    const [content, clientId, delivery] = s.send.mock.calls[0];
    expect(content).toEqual([text('and also this')]);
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
    await emit(s, queuedEv('q2', 'next', 'c2'), { seq: next(), t: 'queued', message: 'q2', state: 'taken' });
    expect(qa('.conv-queued-item')).toHaveLength(0);
    expect(qa('.conv-user-text').map((x) => x.textContent)).toEqual(['next']);
  });

  it('waits for the turn where the agent takes none, and cannot be withdrawn where it cannot', async () => {
    const s = await showEvents(info({ state: 'working', capabilities: caps({}) }), queuedEv('q1', 'x'));
    await type('more');
    expect(q('.conv-send')!.getAttribute('aria-disabled')).toBe('true');
    expect(tooltipText(q('.conv-send')!)).toContain(t('conversation.send.working', { agent: 'Claude Code' }));
    expect(q('.conv-queued-item button')).toBeNull();
    // Compact waits for the turn's end too.
    await emit(s, info({ state: 'idle', capabilities: caps({ compact: true }) }));
    await type('/compact');
    expect(q('.conv-send')!.hasAttribute('aria-disabled')).toBe(false);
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

  it('comes back by Undo, sent again in its order, queued while the turn runs', async () => {
    const s = await showEvents(
      info({ state: 'working', capabilities: caps({ queue: true, cancelQueued: true }) }),
      queuedEv('q1', 'one', 'c-q1'),
      queuedEv('q2', 'two', 'c-q2'),
      queuedEv('q3', 'three', 'c-q3'),
    );

    // One withdrawn.
    await click(qa('.conv-queued-item')[0]!.querySelector('button[data-action="withdraw"]'));
    expect(s.cancelQueued).toHaveBeenCalledWith('q1');
    expect(shown.at(-1)).toMatchObject({ msg: t('conversation.queued.withdrawn'), action: { label: t('ui.undo') } });
    await act(async () => shown.at(-1)!.action!.run());
    await settle();
    expect(s.send).toHaveBeenLastCalledWith([text('one')], expect.any(String), 'queue');

    // All cleared, then put back in their order.
    s.send.mockClear();
    await click(q('.conv-queued-clear'));
    await settle();
    expect(s.cancelQueued.mock.calls.map((c) => c[0])).toEqual(['q1', 'q1', 'q2', 'q3']);
    expect(shown.at(-1)).toMatchObject({ msg: t('conversation.queued.cleared', { n: 3 }) });
    await act(async () => shown.at(-1)!.action!.run());
    await settle();
    expect(s.send.mock.calls.map(([content]) => content)).toEqual([[text('one')], [text('two')], [text('three')]]);
  });

  it('Esc stops the turn and says so', async () => {
    const s = await showEvents(info({ state: 'working', capabilities: caps({}) }));
    await key({ key: 'Escape' });
    await settle();
    expect(s.cancel).toHaveBeenCalledTimes(1);
    expect(shown.at(-1)?.msg).toBe(t('conversation.stoppedByKey', { agent: 'Claude Code' }));
  });
});

describe('a message whose outcome is not known', () => {
  const unsure = (code: string) => Object.assign(sourceError(code), { unsure: true });

  async function reopen(id: string, machine = 'm') {
    await unmount();
    const source = new FakeSource(id, machine);
    source.emit(info({ capabilities: caps({}) }));
    await show(source);
    return source;
  }

  it('reports a message to dictation only when the same composer sees delivery', async () => {
    const onSent = vi.fn();
    const release = registerConversationAiHooks({ prepareSend: (id) => (text) => onSent(id, text) });
    try {
      const source = await reopen('voice-receipt');
      source.send.mockRejectedValueOnce(unsure('lost'));
      await type('confirmed later');
      await key();
      const clientId = source.send.mock.calls[0][1];
      expect(onSent).not.toHaveBeenCalled();
      await emit(source, prompt('confirmed later', clientId));
      expect(onSent.mock.calls).toEqual([['voice-receipt', 'confirmed later']]);
      await type('accepted');
      await key();
      expect(onSent).toHaveBeenLastCalledWith('voice-receipt', 'accepted');
      expect(onSent).toHaveBeenCalledTimes(2);
    } finally {
      release();
    }
  });

  async function reopenDuringSend(chat: string) {
    const original = await reopen(chat);
    const reply = pendingReply();
    original.send.mockReturnValueOnce(reply.promise);
    await type('hello');
    await key();
    const id = original.send.mock.calls[0][1];
    return { reply, id, replacement: await reopen(chat) };
  }

  it('keeps a pending send and its uncertain retry identity across pane replacements', async () => {
    const { reply, id, replacement } = await reopenDuringSend('lost-reply');
    await key();
    expect(replacement.send).not.toHaveBeenCalled();
    await act(async () => reply.reject(unsure('lost')));
    expect(q('[data-unsure]')).not.toBeNull();
    const retry = await reopen('lost-reply');
    expect(q('[data-unsure]')).not.toBeNull();
    expect(retry.send).not.toHaveBeenCalled();
    await key();
    expect(retry.send.mock.calls[0][1]).toBe(id);
    expect(field().value).toBe('');
  });

  it('applies a late acknowledgement to the reopened view without resending', async () => {
    const { reply, replacement } = await reopenDuringSend('in-flight');
    await act(async () => reply.resolve());
    expect(field().value).toBe('');
    expect(draftOf(replacement).text).toBe('');
    expect(replacement.send).not.toHaveBeenCalled();
  });

  it('keeps a retyped identical draft when the original prompt arrives after reconnect', async () => {
    const original = await reopen('retyped');
    original.send.mockRejectedValueOnce(unsure('lost'));
    await type('hello');
    await key();
    const id = original.send.mock.calls[0][1];
    const other = await reopen('retyped', 'other');
    expect(q('[data-unsure]')).toBeNull();
    expect(other.send).not.toHaveBeenCalled();
    const replacement = await reopen('retyped');
    expect(q('[data-unsure]')).not.toBeNull();
    await type('');
    await type('hello');
    await emit(replacement, prompt('hello', id));
    expect(field().value).toBe('hello');
    await key();
    expect(replacement.send.mock.calls[0][1]).not.toBe(id);
  });

  it('stays in the field, is sent again under its id, and goes once the conversation shows it', async () => {
    const s = new FakeSource();
    s.emit(info({ capabilities: caps({}) }));
    s.send.mockRejectedValueOnce(unsure('lost'));
    await show(s);
    await type('hello');
    await key();
    expect(s.send).toHaveBeenCalledTimes(1);
    const id = s.send.mock.calls[0][1];
    expect(field().value).toBe('hello');
    expect(q('.conv-banner.error')).toBeNull();
    expect(q('[data-unsure]')?.textContent).toBe(t('conversation.sendUnsure', { agent: 'Claude Code' }));
    // Sent again, under the same id; refused again, unsure.
    s.send.mockRejectedValueOnce(unsure('timeout'));
    await key();
    expect(s.send.mock.calls[1][1]).toBe(id);
    expect(field().value).toBe('hello');
    // The host had it: the message is in the conversation, the draft goes.
    await emit(s, prompt('hello', id));
    expect(field().value).toBe('');
    expect(q('[data-unsure]')).toBeNull();
    // A new message has an id of its own.
    await type('again');
    await key();
    expect(s.send.mock.calls[2][1]).not.toBe(id);
  });

  it('that the user changed is a new message; a queued one counts as shown; a definite refusal is said', async () => {
    const s = new FakeSource();
    s.emit(info({ capabilities: caps({ queue: true }) }));
    s.send.mockRejectedValueOnce(unsure('offline'));
    await show(s);
    await type('one');
    await key();
    const first = s.send.mock.calls[0][1];
    await type('one more');
    expect(q('[data-unsure]')).toBeNull();
    s.send.mockRejectedValueOnce(unsure('lost'));
    await key();
    const second = s.send.mock.calls[1][1];
    expect(second).not.toBe(first);
    // The first arriving changes nothing of the draft that is another.
    await emit(s, prompt('one', first));
    expect(field().value).toBe('one more');
    expect(q('[data-unsure]')).not.toBeNull();
    await emit(s, queuedEv('q1', 'one more', second));
    expect(field().value).toBe('');
    expect(q('[data-unsure]')).toBeNull();
    // A refusal that is sure is an error, and the text stays.
    s.send.mockRejectedValueOnce(sourceError('busy'));
    await type('three');
    await key();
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
    await key();
    expect(q('.conv-banner.error')?.textContent).toContain('A list is open.');
    expect(q('[data-failure-action]')?.textContent).toBe('Show it');
    await click(q('[data-failure-action]'));
    expect(run).toHaveBeenCalledTimes(1);
    expect(field().value).toBe('hello');
    await type('hello!');
    expect(q('.conv-banner.error')).toBeNull();
    // A refusal with a code only says the code's text, with no action.
    s.send.mockRejectedValueOnce(sourceError('busy'));
    await key();
    expect(q('.conv-banner.error')?.textContent).toContain(t('conversation.error.busy', { agent: 'Claude Code' }));
    expect(q('[data-failure-action]')).toBeNull();
  });

  it('takes text only, with its own placeholder and name, tells of each message sent and recalls by the caller’s key', async () => {
    clearInputHistory();
    const s = new FakeSource('field-1');
    const onSend = vi.fn();
    await renderComposer({ source: s, textOnly: true, placeholder: 'Type here', label: 'Send it', historyKey: 'shared', onSend });
    expect(q('[data-plus]')).toBeNull();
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
    await key();
    expect(onSend).not.toHaveBeenCalled();
    await type('first');
    await key();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(s.send).toHaveBeenCalledWith([text('first')], expect.any(String));
    // Another field of the same key recalls what was sent from this one.
    await render(null);
    await renderComposer({ source: new FakeSource('field-2'), textOnly: true, historyKey: 'shared' });
    await key({ key: 'ArrowUp' });
    expect(field().value).toBe('first');
  });

  // A turn, its queue and what they offer are a chat's (what its ChatInfo
  // states), never inferred from a working flag: a composer without a chat
  // (the terminal preview's) sends each message at once.
  it('without a chat has no turn: no queue, steering or Stop, and each message sent at once', async () => {
    const s = new FakeSource('terminal:m\nt1');
    const queued = [{ message: 'q1', content: [text('held')] }];
    await renderComposer({ source: s, textOnly: true, working: true, waiting: true, queued });
    expect(q('.conv-queued')).toBeNull();
    expect(q('.conv-stop')).toBeNull();
    expect(q('.conv-steer')).toBeNull();
    expect(q('.conv-banner')).toBeNull();
    const send = q<HTMLButtonElement>('.conv-send')!;
    expect(send.getAttribute('aria-label')).toBe(t('conversation.send'));
    await type('now');
    expect(send.hasAttribute('aria-disabled')).toBe(false);
    const esc = await key({ key: 'Escape' });
    expect(esc.defaultPrevented).toBe(false);
    expect(s.cancel).not.toHaveBeenCalled();
    await click(send);
    // Sent without a delivery: nothing queued, nothing held for a turn.
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(s.send.mock.calls[0]).toEqual([[text('now')], expect.any(String)]);
    expect(field().value).toBe('');
    // A chat's composer, its turn running, queues instead.
    await render(null);
    const c = new FakeSource();
    await renderComposer({ source: c, working: true, queued, chat: session({ queue: true }) });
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
      chat: session({ queue: true, cancelQueued: true, steer: true }),
    });
    const row = q('.conv-input-row')!;
    expect(row.dataset.layout).toBe('stacked');
    const shown = Array.from(row.children).filter((c) => !(c as HTMLElement).hidden);
    expect(shown.map((c) => c.className)).toEqual(['conv-field', 'ui-icon-button', 'conv-input-actions']);
    expect(shown[1].hasAttribute('data-plus')).toBe(true);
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
    await act(async () => void q('[data-plus]')!.dispatchEvent(onButton));
    expect(onButton.defaultPrevented).toBe(false);
    expect(document.activeElement).not.toBe(field());

    await render(null);
    await renderComposer({ source: new FakeSource(), textOnly: true });
    const inline = q('.conv-input-row')!;
    expect(inline.dataset.layout).toBe('inline');
    expect(Array.from(inline.children).map((c) => c.className)).toEqual(['conv-field', 'conv-input-actions']);
  });

  it('shows no scrollbar, and lines the slash highlight up with the text (its stylesheets)', () => {
    const conv = '../packages/session-views/src/conversation/conversation.css';
    const composer = '../packages/session-views/src/conversation/composer.css';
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
    expect(ruleBody('../packages/session-views/src/conversation/conversation.css', '.conv-input-actions button > *')).toMatch(
      /pointer-events: none/,
    );
    const s = await showEvents(info({ state: 'working', capabilities: caps({ queue: true }) }));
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
      prompt('first prompt'),
      prompt('second\nprompt'),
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
    await key();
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
    expect(tooltipText(banner.querySelector('span')!)).toBe(error.stderr);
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
      queuedEv('q1', 'x'),
    );
    await show(s, { viewOnly: true });
    expect(field().disabled).toBe(true);
    // Each says why (the page only views).
    expect(q<HTMLButtonElement>('button.conv-select')!.getAttribute('aria-disabled')).toBe('true');
    expect(q<HTMLButtonElement>('[data-plus]')!.getAttribute('aria-disabled')).toBe('true');
    expect(q('.conv-send')!.getAttribute('aria-disabled')).toBe('true');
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
  await render(<Composer {...props} />);
  await settle();
}

describe('the composer’s controls and attachments', () => {
  it('filters model picker options by visibleModels, preserves currentValue, and omits More models', async () => {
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
    const menu = q(`[role="listbox"][aria-label="${t('conversation.config.model')}"]`)!;
    const labels = Array.from(menu.querySelectorAll<HTMLElement>('[role="option"]')).map((o) => o.dataset.value);
    // Current model (Haiku) stays visible alongside the allowlisted Opus; Sonnet is hidden; no "More models" footer.
    expect(labels).toEqual(['claude-haiku-5-5', 'claude-opus-5-5']);
    expect(menu.closest('.ui-popover')!.querySelector('.picker-footer')).toBeNull();
    // A model chosen, once the chat took it, is told (for chat.lastModel.<kind>).
    await click(menu.querySelector<HTMLElement>('[role="option"][data-value="claude-opus-5-5"]'));
    await settle();
    expect(s.setConfig).toHaveBeenCalledWith('model', 'claude-opus-5-5');
    expect(onModelChosen).toHaveBeenCalledWith('claude-opus-5-5');
  });

  it('edits a queued message and steers it with the button or shortcut', async () => {
    const s = new FakeSource();
    s.steerQueued = vi.fn(async () => {});
    const queued = [
      {
        message: 'q1',
        content: [{ type: 'resource_link' as const, uri: 'file:///w/src/a.ts', name: 'src/a.ts' }, text('first queued')],
      },
      { message: 'q2', content: [text('second queued')] },
    ];
    await renderComposer({
      source: s,
      working: true,
      queued,
      chat: session({ queue: true, cancelQueued: true, steer: true }),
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

    // Explicit steer button & Cmd+Enter send with delivery 'steer'.
    await click(q('.conv-steer'));
    await settle();
    expect(s.send.mock.calls[0][2]).toBe('steer');
    expect(s.send.mock.calls[0][0]).toEqual([{ type: 'resource_link', uri: 'file:///w/src/a.ts', name: 'src/a.ts' }, text('first queued')]);

    await type('urgent change');
    await key({ key: 'Enter', metaKey: true });
    expect(s.send.mock.calls[1][2]).toBe('steer');
  });

  it('keeps additions made after a send began', async () => {
    const s = new FakeSource('pending-send');
    const reply = pendingReply();
    s.send.mockReturnValueOnce(reply.promise);
    await renderComposer({ source: s });
    await type('first');
    await key();
    await act(async () => addToDraft('pending-send', { text: 'second', files: [{ path: '/c.txt', label: 'c.txt' }] }));
    await act(async () => reply.resolve());
    expect(field().value).toBe('second');
    expect(draftOf(s).attachedFiles.map((f) => f.path)).toEqual(['/c.txt']);
  });

  async function renderImageQueue(
    source: FakeSource,
    queued: QueuedMessage[] = [
      { message: 'q', content: Array.from({ length: 20 }, () => ({ type: 'image' as const, mimeType: 'image/png', data: 'AAAA' })) },
    ],
  ) {
    await renderComposer({ source, working: true, queued, chat: session({ queue: true, cancelQueued: true, images: true }) });
  }

  it('preserves images added while queued cancellation was pending and refuses an oversized send', async () => {
    const s = new FakeSource();
    const reply = pendingReply();
    s.cancelQueued.mockReturnValueOnce(reply.promise);
    await renderImageQueue(s);
    await click(q('.conv-queued-item button[data-action="edit"]'));
    await paste([png('mine.png')]);
    await until(() => qa('.conv-attachment').length === 1);
    await act(async () => reply.resolve());
    await settle();
    expect(qa('.conv-attachment img')).toHaveLength(21);
    await key();
    expect(s.send).not.toHaveBeenCalled();
  });

  it('leaves the queued message alone if the draft has no room', async () => {
    const s = new FakeSource();
    await renderImageQueue(s);
    await paste([png('mine.png')]);
    await until(() => qa('.conv-attachment').length === 1);
    await click(q('.conv-queued-item button[data-action="edit"]'));
    await settle();
    expect(s.cancelQueued).not.toHaveBeenCalled();
    expect(qa('.conv-attachment img')).toHaveLength(1);
  });

  it('preserves image attachments alongside text and file links when editing a queued message', async () => {
    const s = new FakeSource();
    const imgBlock = { type: 'image' as const, mimeType: 'image/png', data: 'AAAAAAAAAAA=' };
    const queued = [
      {
        message: 'q-img',
        content: [imgBlock, { type: 'resource_link' as const, uri: 'file:///w/src/a.ts', name: 'src/a.ts' }, text('check screenshot')],
      },
      {
        message: 'q-img-only',
        content: [{ type: 'image' as const, mimeType: 'image/jpeg', data: 'BBBB' }],
      },
    ];
    await renderImageQueue(s, queued);

    await click(q('.conv-queued-item[data-message="q-img"] button[data-action="edit"]'));
    await settle();
    expect(s.cancelQueued).toHaveBeenCalledWith('q-img');
    expect(field().value).toBe('check screenshot');
    expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['src/a.ts']);
    expect(images()).toHaveLength(1);
    expect(images()[0].src).toMatch(/^blob:/);

    // Image-only queued message also restores without inserting empty newlines.
    await click(q('.conv-queued-item[data-message="q-img-only"] button[data-action="edit"]'));
    await settle();
    expect(field().value).toBe('check screenshot');
    expect(images()).toHaveLength(2);
    expect(images().every((i) => i.src.startsWith('blob:'))).toBe(true);

    // Re-sending includes the restored images, file chip, and text.
    await key();
    expect(s.send.mock.calls[0][0]).toEqual([
      { type: 'image', mimeType: 'image/jpeg', data: 'BBBB' },
      imgBlock,
      { type: 'resource_link', uri: 'file:///w/src/a.ts', name: 'src/a.ts' },
      text('check screenshot'),
    ]);
  });

  // A message steered already waits in the agent's hands: it says so and
  // offers no second steer (which the agent would refuse), still editing and
  // withdrawing.
  it('shows a steered queued message without its steer button', async () => {
    const s = new FakeSource();
    s.steerQueued = vi.fn(async () => {});
    await renderComposer({
      source: s,
      working: true,
      queued: [
        { message: 'q1', content: [text('steered')], steered: true },
        { message: 'q2', content: [text('waiting')] },
      ],
      chat: session({ queue: true, cancelQueued: true, steer: true }),
    });
    const item = (m: string) => q(`.conv-queued-item[data-message="${m}"]`)!;
    expect(item('q1').querySelector('.conv-queued-tag')?.textContent).toBe(t('conversation.queued.steered'));
    expect(item('q1').querySelector('button[data-action="steer"]')).toBeNull();
    expect(item('q1').querySelector('button[data-action="edit"]')).not.toBeNull();
    expect(item('q2').querySelector('.conv-queued-tag')?.textContent).toBe(t('conversation.queued.tag'));
    expect(item('q2').querySelector('button[data-action="steer"]')).not.toBeNull();
  });

  it('falls back to interrupt delivery when steer is unsupported', async () => {
    const s = new FakeSource();
    await renderComposer({
      source: s,
      working: true,
      chat: session({ queue: true, steer: false }),
    });
    await type('stop and do this');
    const steerBtn = q<HTMLButtonElement>('.conv-steer')!;
    expect(steerBtn.dataset.delivery).toBe('interrupt');
    await click(steerBtn);
    await settle();
    expect(s.send.mock.calls[0][2]).toBe('interrupt');
  });

  it('drills into directories on @ autocomplete, attaches space-containing paths as chips, and opens FilePicker without images cap', async () => {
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
    const prevPicker = conversationHost.FilePicker;
    setConversationHost({
      FilePicker: ({ rootDir, selected, onSelect }) => (
        <div className="file-picker">
          <button
            type="button"
            className="file-picker-row"
            data-path={`${rootDir}/notes.md`}
            onClick={() =>
              onSelect([
                ...(selected ?? []).map((p) => ({ path: p, label: p.split('/').pop() ?? p })),
                { path: `${rootDir}/notes.md`, label: 'notes.md' },
              ])
            }
          >
            notes.md
          </button>
        </div>
      ),
    });
    try {
      await renderComposer({
        source: s,
        base: { m: 'local', dir: '/w' },
        chat: session({ images: false }),
      });

      // Directory selection inserts @src/ without trailing space and drills down.
      await type('@s');
      await until(() => options().length === 2);
      await key();
      expect(field().value).toBe('@src/');
      await until(() => options().length === 1 && options()[0] === 'src/index.ts');

      // Space-containing path from @ becomes a removable file chip instead of broken @ text.
      await type('check @s');
      await until(() => options().length === 2);
      await key({ key: 'ArrowDown' });
      await key();
      expect(field().value).toBe('check ');
      expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['my doc.md']);

      // Attach-file item lives inside the `+` menu (the kit's) and works even when caps.images is false.
      await click(q<HTMLButtonElement>('[data-plus]')!);
      const pick = plusItem(t('conversation.attach.filesItem'))!;
      expect(pick).toBeDefined();
      expect(plusItem(t('conversation.attach.imagesItem'))).toBeUndefined();
      await act(async () => {
        closeMenu(true);
        pick.run?.();
      });
      // The kit's popover at `+`, its filter taking the keyboard.
      expect(q('.ui-popover.conv-file-picker-popover')).not.toBeNull();
      await until(() => q('.file-picker-row[data-path="/w/notes.md"]'));
      await click(q('.file-picker-row[data-path="/w/notes.md"]'));
      await settle();
      expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['my doc.md', 'notes.md']);

      await key();
      expect(s.send.mock.calls[0][0]).toEqual([
        { type: 'resource_link', uri: 'file:///w/my%20doc.md', name: 'my doc.md' },
        { type: 'resource_link', uri: 'file:///w/notes.md', name: 'notes.md' },
        text('check'),
      ]);
    } finally {
      setConversationHost({ FilePicker: prevPicker });
    }
  });

  it('attaches the files and folders of its machine dropped on it as files, refusing another machine’s, saying why', async () => {
    const s = new FakeSource();
    await renderComposer({ source: s, base: { m: 'local', dir: '/w' }, chat: session({}) });
    const box = q('.conv-box')!;
    /** Drags files of machine m (the explorer's rows) over the box and drops them. */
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
      startObjectDrag(
        dt as unknown as DataTransfer,
        paths.map((p) => pathRef(m, p, dirs.includes(p))),
      );
      try {
        return await drop(dt);
      } finally {
        endObjectDrag();
      }
    }
    const other = await dropRows('remote', ['/w/a.ts']);
    // Refused with its reason by the pointer: nothing attaches.
    expect([other.said, other.hint]).toEqual(['refuse', t('conversation.drop.otherMachine')]);
    expect(qa('.conv-file-chip')).toHaveLength(0);
    const own = await dropRows('local', ['/w/src', '/w/my doc.md', '/etc/hosts'], ['/w/src']);
    expect([own.over.defaultPrevented, own.ev.defaultPrevented, own.said, own.hint]).toEqual([
      true,
      true,
      'accept',
      t('conversation.drop.attachN', { n: 3 }),
    ]);
    expect(box.hasAttribute('data-drop')).toBe(false);
    expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['src', 'my doc.md', '/etc/hosts']);
    await type('look');
    await key();
    expect(s.send.mock.calls[0][0]).toEqual([
      { type: 'resource_link', uri: 'file:///w/src', name: 'src' },
      { type: 'resource_link', uri: 'file:///w/my%20doc.md', name: 'my doc.md' },
      { type: 'resource_link', uri: 'file:///etc/hosts', name: '/etc/hosts' },
      text('look'),
    ]);
  });

  it('attaches files cut elsewhere (⌘X) when pasted, as their drop does; text pastes as text', async () => {
    const s = new FakeSource();
    await renderComposer({ source: s, base: { m: 'local', dir: '/w' }, chat: session({}) });
    /** A paste of what the clipboard holds into the field. */
    async function pasteData(data: Record<string, string>) {
      const ev = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'clipboardData', {
        value: { files: [], items: [], types: Object.keys(data), getData: (k: string) => data[k] ?? '' },
      });
      await act(async () => void field().dispatchEvent(ev));
      return ev;
    }
    const cut = objectClipboardData([pathRef('local', '/w/notes.md'), pathRef('local', '/w/src', true)]);
    expect((await pasteData(cut)).defaultPrevented).toBe(true);
    expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['notes.md', 'src']);
    // Another machine's: refused, nothing attached nor typed.
    expect((await pasteData(objectClipboardData([pathRef('remote', '/w/a.ts')]))).defaultPrevented).toBe(true);
    expect(qa('.conv-file-chip')).toHaveLength(2);
    // Text copied since is text.
    expect((await pasteData({ 'text/plain': 'just text' })).defaultPrevented).toBe(false);
  });

  it('supports Markdown list continuation on Shift+Enter, bold shortcut, and Write/Preview toggle in the + menu', async () => {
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
    await click(q<HTMLButtonElement>('[data-plus]')!);
    const toggle = plusItem(t('conversation.markdown.preview'))!;
    expect(toggle.hint).toMatch(/⇧P$/);
    await act(async () => {
      closeMenu(true);
      toggle.run?.();
    });
    await settle();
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

  it('renders project directory and Git branch at the bottom-left of the composer meta bar', async () => {
    const s = new FakeSource();
    await renderComposer({
      source: s,
      kind: 'agy',
      agent: 'Antigravity',
      base: { m: 'local', dir: '/home/u/projects/webherdr' },
      branch: 'main',
    });
    expect(q('.conv-meta-left [data-meta="project"]')?.textContent).toBe('webherdr');
    expect(tooltipText(q('.conv-meta-left [data-meta="project"]')!)).toContain('/home/u/projects/webherdr');
    expect(q('.conv-meta-left .conv-branch')?.textContent).toBe('main');
    // As text unless the pane gives what they open.
    expect(q('.conv-meta-left button')).toBeNull();
  });

  it('opens the project folder’s menu and the Git panel from the meta bar when the pane offers them', async () => {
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

  it('compacts context immediately by default and via options popover when compactOptions is enabled, plus /compact instructions', async () => {
    const s = new FakeSource();
    const chat = session({ compact: true });
    const usage = { used: 100_000, size: 200_000 };
    await renderComposer({ source: s, usage, chat });
    const card = () => q('[data-popover="context"]');
    const btn = q<HTMLButtonElement>('[data-compact]')!;
    expect(btn.disabled).toBe(false);

    // Default (compactOptions off): pressing the ring pins its card with a direct compact link (no input/confirm).
    await click(btn);
    let pop = card()!;
    expect(pop).not.toBeNull();
    expect(pop.querySelector('.conv-compact-input')).toBeNull();
    expect(pop.querySelector('.conv-compact-actions')).toBeNull();
    expect(s.compact).not.toHaveBeenCalled();
    const directLink = pop.querySelector<HTMLButtonElement>('.conv-ctx-compact-link')!;
    expect(directLink.textContent).toBe(t('conversation.compact.clickHint'));
    await click(directLink);
    await settle();
    expect(s.compact).toHaveBeenCalledTimes(1);
    expect(s.compact).toHaveBeenCalledWith();
    expect(card()).toBeNull();

    // With compactOptions enabled: pressing the ring asks for focus instructions and a confirmation.
    s.compact.mockClear();
    await renderComposer({ source: s, usage, chat, compactOptions: true });
    await click(q<HTMLButtonElement>('[data-compact]')!);
    pop = card()!;
    const input = pop.querySelector<HTMLInputElement>('.conv-compact-input')!;
    expect(input).not.toBeNull();
    expect(document.activeElement).toBe(input);
    await type('keep tests', input);
    // IME composition Enter must not submit compaction prematurely.
    await key({ isComposing: true }, input);
    expect(s.compact).not.toHaveBeenCalled();
    expect(card()).not.toBeNull();
    await click(pop.querySelector('.conv-compact-actions .primary'));
    await settle();
    expect(s.compact).toHaveBeenCalledWith('keep tests');
    expect(card()).toBeNull();

    // Cancel closes it, compacting nothing.
    await click(q<HTMLButtonElement>('[data-compact]')!);
    await click(q('.conv-compact-actions .ghost'));
    expect(card()).toBeNull();
    expect(s.compact).toHaveBeenCalledTimes(1);

    // While compacting: spinner shown in ring and running label inside details popover.
    await renderComposer({ source: s, usage, chat, activity: 'compacting' });
    expect(q('[data-compact] .ui-spinner')).not.toBeNull();
    await click(q('[data-compact]')!);
    expect(card()?.textContent).toContain(t('conversation.compact.running'));
    await click(q('[data-compact]')!);

    // Slash command with instructions forwards them too even when compactOptions is off.
    s.compact.mockClear();
    await renderComposer({ source: s, chat });
    await type('/compact preserve diff');
    await key();
    expect(s.compact).toHaveBeenCalledWith('preserve diff');

    // Stale/invalidated context usage after compact renders 0% with data-stale="true" and waiting hint.
    await renderComposer({ source: s, usage: { used: 0, size: 1_048_576, stale: true }, chat });
    const staleBtn = q<HTMLButtonElement>('[data-compact]')!;
    expect(staleBtn.dataset.stale).toBe('true');
    expect(staleBtn.getAttribute('aria-valuenow')).toBe('0');
    await click(staleBtn);
    const stalePop = card()!.closest<HTMLElement>('.ui-popover')!;
    expect(stalePop.textContent).toContain('0%');
    expect(stalePop.textContent).toContain(t('conversation.usage.stale'));
  });

  it('shows the ring’s card as the kit’s hover card: the mouse’s rest opens it, touch does not, and leaving closes it', async () => {
    vi.useFakeTimers();
    try {
      const onCompact = vi.fn();
      await render(<UsageLine usage={{ used: 100_000, size: 200_000 }} canCompact compactReady onCompact={onCompact} />);
      const ring = q<HTMLButtonElement>('[data-compact]')!;
      const card = () => q('[data-popover="context"]');
      // Touch has no hover.
      await pointer(ring, 'pointerover', { pointerType: 'touch' });
      await pointer(ring, 'pointermove', { pointerType: 'touch' });
      await act(() => void vi.advanceTimersByTime(HOVER_OPEN_MS * 2));
      expect(card()).toBeNull();
      // The mouse resting on the ring opens it.
      await pointer(ring, 'pointerover');
      await pointer(ring, 'pointermove');
      await act(() => void vi.advanceTimersByTime(HOVER_OPEN_MS));
      expect(card()).not.toBeNull();
      // Away from the ring and the card, it closes.
      await pointer(ring, 'pointerout', { relatedTarget: document.body });
      await pointer(document.body, 'pointermove');
      await act(() => void vi.advanceTimersByTime(HOVER_CLOSE_MS * 2));
      expect(card()).toBeNull();
      expect(onCompact).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows Unknown cost in UsageLine when pricing is disabled or session cost is absent while keeping token stats', async () => {
    const withCost = { used: 100_000, size: 200_000, cost: { amount: 0.12, currency: 'USD' } };

    // Pricing enabled + cost present: displays formatted currency amount and context tokens.
    await render(<UsageLine usage={withCost} />);
    await click(q<HTMLButtonElement>('.conv-ctx-ring-btn')!);
    let pop = q('[data-popover="context"]')!;
    expect(pop.textContent).toContain('100k');
    expect(pop.textContent).toContain('$0.12');
    expect(pop.textContent).not.toContain(t('conversation.usage.costUnknown'));

    // Pricing disabled + cost present: updates live while open, preserving context tokens and showing Unknown instead of currency.
    await render(<UsageLine usage={withCost} pricingEnabled={false} />);
    pop = q('[data-popover="context"]')!;
    expect(pop.textContent).toContain('100k');
    expect(pop.textContent).toContain(t('conversation.usage.costLabel'));
    expect(pop.textContent).toContain(t('conversation.usage.costUnknown'));
    expect(pop.textContent).not.toContain('$0.12');
    expect(pop.textContent).not.toContain('$0.00');

    // Pricing enabled + no cost, tokens present: preserves tokens and shows Unknown (never $0.00).
    await unmount();
    await render(<UsageLine usage={{ used: 42_000, size: 0 }} pricingEnabled />);
    await click(q<HTMLButtonElement>('.conv-ctx-ring-btn')!);
    pop = q('[data-popover="context"]')!;
    expect(pop.textContent).toContain(t('conversation.usage.tokens', { n: '42k' }));
    expect(pop.textContent).toContain(t('conversation.usage.costUnknown'));
    expect(pop.textContent).not.toContain('$0.00');
  });

  it('restores pasted images and text on remount and clears them on send', async () => {
    const reopen = async () => {
      await unmount();
      return imageChat('chat-draft-img');
    };
    await reopen();

    await type('explain this screenshot');
    await paste([png('shot-1.png', 10), png('shot-2.png', 12)]);
    await until(() => qa('.conv-attachment').length === 2);

    await reopen();

    expect(field().value).toBe('explain this screenshot');
    expect(imageNames()).toEqual(['shot-1.png', 'shot-2.png']);

    // Removing an image updates the persisted draft so a subsequent remount reflects it.
    await click(qa('.conv-attachment-remove button')[0]);
    expect(imageNames()).toEqual(['shot-2.png']);

    const restored = await reopen();
    expect(imageNames()).toEqual(['shot-2.png']);

    // Sending sends the restored image + text and clears the persisted draft.
    await key();
    expect(restored.send).toHaveBeenCalledTimes(1);
    expect(restored.send.mock.calls[0][0]).toEqual([
      expect.objectContaining({ type: 'image', mimeType: 'image/png' }),
      text('explain this screenshot'),
    ]);

    await reopen();
    expect(field().value).toBe('');
    expect(qa('.conv-attachment')).toHaveLength(0);
  });

  it.each([false, true])('restores a late image after unmount only for a retained pairing (removed: %s)', async (remove) => {
    const id = 'hub\u001fchat-inflight-img';
    await imageChat(id);
    const read = FileReader.prototype.readAsDataURL;
    let finish!: () => Promise<void>;
    const hold = vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementationOnce(function (this: FileReader, file) {
      finish = () =>
        new Promise<void>((resolve) => {
          this.addEventListener('loadend', () => resolve(), { once: true });
          read.call(this, file);
        });
    });
    try {
      await paste([png('fast-switch.png', 16)]);
    } finally {
      hold.mockRestore();
    }
    await unmount();
    if (remove) forgetClientScope('hub');
    await finish();
    await imageChat(id);
    expect(imageNames()).toEqual(remove ? [] : ['fast-switch.png']);
  });

  function stubDraftChannel() {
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
    clearDrafts();
    return { posted, FakeBroadcastChannel };
  }

  it('keeps another window’s edits and local images when an earlier send is acknowledged', async () => {
    stubDraftChannel();
    const s = await imageChat('shared');
    await type('first');
    flushKeptDrafts();
    const reply = pendingReply();
    s.send.mockReturnValueOnce(reply.promise);
    await key();

    vi.resetModules();
    const peer = await import('@workspace/conversation/drafts');
    const heard = vi.fn();
    const off = peer.subscribeDraft('shared', heard);
    try {
      const original = peer.draftOf(s);
      expect(original.text).toBe('first');
      const image = { id: 'pic', name: 'peer.png', mimeType: 'image/png', data: 'AAAA', size: 3 };
      peer.keepDraft(s, { ...original, text: 'second', attachments: [image] });
      peer.flushKeptDrafts();
      await act(async () => reply.resolve());
      expect(s.send).toHaveBeenCalledTimes(1);
      expect(field().value).toBe('');
      expect(heard).not.toHaveBeenCalled();
      expect(peer.draftOf(s)).toMatchObject({ text: 'second', attachments: [image] });
      expect(JSON.parse(localStorage.getItem(`${APP_SLUG}.composerDraft.shared`)!)).toEqual(expect.objectContaining({ text: 'second' }));
    } finally {
      off();
      peer.clearDrafts();
      clearDrafts();
      vi.unstubAllGlobals();
    }
  });

  it('syncs pasted image drafts across windows via BroadcastChannel', async () => {
    const { FakeBroadcastChannel } = stubDraftChannel();
    try {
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

      await imageChat('chat-peer-img');

      expect(field().value).toBe('from main window');
      expect(imageNames()).toEqual(['peer.png']);
      peer.close();
    } finally {
      clearDrafts();
      vi.unstubAllGlobals();
    }
  });

  it('revokes attachment object URLs on remove and unmount, and throttles draft broadcast without base64', async () => {
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL');
    const { posted } = stubDraftChannel();
    try {
      await imageChat('chat-throttle');
      await paste([png('a.png'), png('b.png')]);
      await until(() => qa('.conv-attachment').length === 2);
      const urls = images().map((i) => i.src);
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
      await unmount();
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
    const fullOpt = q(`[role="listbox"][aria-label="${t('conversation.config.mode')}"] [data-value="full"]`)!;
    expect(fullOpt).not.toBeNull();
    expect(fullOpt.getAttribute('aria-disabled')).toBeNull();
    await click(fullOpt);
    await settle();
    expect(s.setConfig).toHaveBeenCalledWith('mode', 'full');
  });
});

describe('cross-window draft conflict, unsaved recovery, and receipt consistency', () => {
  const keptPrefix = `${APP_SLUG}.composerDraft.`;
  const keptKeyOf = (id: string) => `${keptPrefix}${id}`;
  const setKept = (id: string, row: Record<string, unknown>) => localStorage.setItem(keptKeyOf(id), JSON.stringify(row));
  const kept = () => {
    const rows: [string, Record<string, unknown>][] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(keptPrefix)) continue;
      const raw = localStorage.getItem(key);
      if (raw === null) continue;
      rows.push([key.slice(keptPrefix.length), JSON.parse(raw) as Record<string, unknown>]);
    }
    return rows;
  };

  it.each(['en', 'zh-CN'] as const)(
    'shows conflict NoticeBar and Compare dialog on concurrent edit (%s), letting the user keep mine or load theirs without overwriting the other window',
    async (locale) => {
      setLocale(locale);
      const s = await imageChat('chat-ui-conflict');
      await paste([png('local.png')]);
      await until(() => qa('.conv-attachment').length === 1);
      await type('my local draft');

      // Peer window writes a competing draft to localStorage before this window flushes.
      setKept('chat-ui-conflict', {
        text: 'other window draft',
        files: [{ path: '/w/peer.ts', label: 'peer.ts' }],
        mentions: [],
        at: Date.now(),
        revision: 'peer-rev-1',
      });
      await act(async () => flushKeptDrafts());

      const notice = q('[data-draft-sync="conflict"]')!;
      expect(notice).not.toBeNull();
      expect(notice.textContent).toContain(t('conversation.draft.conflict'));
      expect(field().value).toBe('my local draft');

      // Open the Compare dialog: Cancel takes initial focus; both drafts and copy buttons are shown.
      await click(notice.querySelector('[data-action="compare"]'));
      await settle();
      const dialog = q('[data-draft-conflict-dialog]')!;
      expect(dialog).not.toBeNull();
      expect(dialog.textContent).toContain('my local draft');
      expect(dialog.textContent).toContain('other window draft');
      expect(dialog.textContent).toContain('peer.ts');
      expect(dialog.textContent).toContain(t('conversation.draft.imagesCount', { n: 1 }));
      expect((document.activeElement as HTMLElement | null)?.textContent).toBe(t('dialog.cancel'));

      // Choosing Load Theirs adopts the peer text & file chip while preserving this window's local image.
      await click(dialog.querySelector('[data-action="theirs"]'));
      expect(q('[data-draft-conflict-dialog]')).toBeNull();
      expect(q('[data-draft-sync="conflict"]')).toBeNull();
      expect(field().value).toBe('other window draft');
      expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['peer.ts']);
      expect(imageNames()).toEqual(['local.png']);

      // A subsequent storage event from another window triggers conflict again; Keep Mine persists local draft.
      await type('edited after loading');
      setKept('chat-ui-conflict', { text: 'third window edit', files: [], mentions: [], at: Date.now(), revision: 'peer-rev-2' });
      await act(async () => void window.dispatchEvent(new StorageEvent('storage', { key: keptKeyOf('chat-ui-conflict') })));
      expect(q('[data-draft-sync="conflict"]')).not.toBeNull();
      expect(field().value).toBe('edited after loading');
      await click(q('[data-draft-sync="conflict"] [data-action="mine"]'));
      expect(q('[data-draft-sync="conflict"]')).toBeNull();
      expect(kept()).toMatchObject([['chat-ui-conflict', { text: 'edited after loading' }]]);
      expect(draftOf(s).text).toBe('edited after loading');
    },
  );

  it('shows unsaved NoticeBar on QuotaExceededError with Retry Save and Copy Draft recovery actions', async () => {
    const toasts: string[] = [];
    setToastSink((msg) => (toasts.push(msg), toasts.length));
    const writeText = vi.fn(async () => {});
    const origClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      await imageChat('chat-quota-ui');
      await type('draft under quota');
      const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      });
      try {
        await act(async () => flushKeptDrafts());
      } finally {
        quota.mockRestore();
      }

      const notice = q('[data-draft-sync="unsaved"]')!;
      expect(notice).not.toBeNull();
      expect(notice.getAttribute('data-draft-reason')).toBe('quotaExceeded');
      expect(notice.textContent).toContain(t('conversation.draft.unsavedQuota'));

      // Copy Draft copies the text safely to the clipboard.
      await click(notice.querySelector('[data-action="copy-draft"]'));
      await settle();
      expect(writeText).toHaveBeenCalledWith('draft under quota');
      expect(toasts).toContain(t('conversation.draft.copied'));

      // Retry Save persists once storage recovers and clears the unsaved banner.
      await click(notice.querySelector('[data-action="retry-save"]'));
      expect(q('[data-draft-sync="unsaved"]')).toBeNull();
      expect(kept()).toMatchObject([['chat-quota-ui', { text: 'draft under quota' }]]);

      // Oversized draft (> MAX_KEPT_DRAFT_CHARS) shows tooLarge banner with Copy Draft (no Retry Save) and clears once shortened.
      await type('x'.repeat(MAX_KEPT_DRAFT_CHARS + 5));
      await act(async () => flushKeptDrafts());
      const largeNotice = q('[data-draft-sync="unsaved"]')!;
      expect(largeNotice.getAttribute('data-draft-reason')).toBe('tooLarge');
      expect(largeNotice.querySelector('[data-action="retry-save"]')).toBeNull();
      expect(largeNotice.querySelector('[data-action="copy-draft"]')).not.toBeNull();
      await type('back within limit');
      await act(async () => flushKeptDrafts());
      expect(q('[data-draft-sync="unsaved"]')).toBeNull();
      expect(kept()).toMatchObject([['chat-quota-ui', { text: 'back within limit' }]]);
    } finally {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: origClipboard });
      setToastSink(undefined);
    }
  });

  it('preserves post-send edits across late receipts and pane remounts, and commits text, attachments, and mentions atomically', async () => {
    const toasts: string[] = [];
    setToastSink((msg) => (toasts.push(msg), toasts.length));
    try {
      // 1. Late send receipt must NOT clear newer edits (e.g. a quote appended during send).
      const s = new FakeSource('chat-late-receipt');
      s.emit(info({ capabilities: caps({ images: true }) }));
      const reply = pendingReply();
      s.send.mockReturnValueOnce(reply.promise);
      const composerRef = createRef<{ append(value: string): void }>();
      await renderComposer({ source: s, chat: session({ images: true }), composerRef });
      await paste([png('one.png')]);
      await until(() => qa('.conv-attachment').length === 1);
      await type('first prompt');
      await key();
      expect(s.send).toHaveBeenCalledTimes(1);
      expect(s.send.mock.calls[0][0]).toEqual([expect.objectContaining({ type: 'image', mimeType: 'image/png' }), text('first prompt')]);

      // User appends new text via quote/rewind while the first send is still in flight.
      await act(async () => composerRef.current!.append('follow-up edit'));
      await act(async () => reply.resolve());
      await settle();
      expect(field().value).toBe('first prompt\n\nfollow-up edit');
      expect(toasts).toContain(t('conversation.send.changed'));

      // 2. Pane remount receiving alreadyAccepted keeps post-send hand-off additions instead of wiping to empty.
      await unmount();
      const s2 = new FakeSource('chat-remount-keep', 'm');
      const reply2 = pendingReply();
      s2.send.mockReturnValueOnce(reply2.promise);
      await renderComposer({ source: s2, chat: session({}) });
      await type('initial');
      await key();
      await unmount();
      // Hand-off arrives while unmounted, then original send acknowledges.
      addToDraft('chat-remount-keep', { text: 'kept after remount' });
      await act(async () => reply2.resolve());
      // Remounting shows the kept post-send addition, not an empty field.
      const s2Again = new FakeSource('chat-remount-keep', 'm');
      await renderComposer({ source: s2Again, chat: session({}) });
      expect(field().value).toBe('kept after remount');

      // 3. Clearing text after selecting an @mention leaves no ghost mention in storage.
      await unmount();
      const s3 = new FakeSource('chat-ghost-mention');
      s3.suggestFiles = vi.fn(async () => [{ path: '/w/src/a.ts', label: 'src/a.ts' }]);
      await renderComposer({ source: s3, chat: session({}) });
      await type('see @src/a');
      await until(() => options().length === 1);
      await key();
      expect(field().value).toBe('see @src/a.ts ');
      await type('');
      await act(async () => flushKeptDrafts());
      expect(draftOf(s3)).toEqual(emptyDraft());
      expect(kept().some(([id]) => id === 'chat-ghost-mention')).toBe(false);
    } finally {
      setToastSink(undefined);
    }
  });

  it('preserves post-send attachment, file-chip, and mention edits when a late receipt or unsure prompt arrives', async () => {
    const toasts: string[] = [];
    setToastSink((msg) => (toasts.push(msg), toasts.length));
    async function dropPaths(m: string, paths: string[]) {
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
      startObjectDrag(
        dt as unknown as DataTransfer,
        paths.map((p) => pathRef(m, p)),
      );
      try {
        return await drop(dt);
      } finally {
        endObjectDrag();
      }
    }
    try {
      // 1. Text + image + file chip + inline @mention commit atomically as one draft version;
      //    editing attachments/file chips while send is in flight prevents the late receipt from clearing them.
      const s = new FakeSource('chat-atomic-late-ack');
      s.suggestFiles = vi.fn(async () => [{ path: '/w/src/app.ts', label: 'src/app.ts' }]);
      const reply = pendingReply();
      s.send.mockReturnValueOnce(reply.promise);
      await renderComposer({ source: s, base: { m: 'local', dir: '/w' }, chat: session({ images: true }) });

      await paste([png('one.png')]);
      await until(() => qa('.conv-attachment').length === 1);
      await dropPaths('local', ['/w/a.ts']);
      await type('check @src/a');
      await until(() => options().length === 1);
      await key();
      expect(field().value).toBe('check @src/app.ts ');

      await key();
      expect(s.send).toHaveBeenCalledTimes(1);
      expect(s.send.mock.calls[0][0]).toEqual([
        expect.objectContaining({ type: 'image', mimeType: 'image/png' }),
        { type: 'resource_link', uri: 'file:///w/a.ts', name: 'a.ts' },
        { type: 'resource_link', uri: 'file:///w/src/app.ts', name: 'src/app.ts' },
        text('check @src/app.ts'),
      ]);

      // Continue editing attachments while the first send is still in flight: remove image and drop a new file chip.
      await click(q(`[aria-label="${t('conversation.attach.remove', { name: 'one.png' })}"]`));
      await dropPaths('local', ['/w/b.ts']);
      expect(qa('.conv-attachment')).toHaveLength(0);
      expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['a.ts', 'b.ts']);

      // Late receipt for v1 MUST NOT clear the newly edited draft (text, file chips, or @mention).
      await act(async () => reply.resolve());
      await settle();
      expect(field().value).toBe('check @src/app.ts ');
      expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['a.ts', 'b.ts']);
      expect(toasts).toContain(t('conversation.send.changed'));

      // Submitting the edited version sends the updated file chips + preserved @mention with a new clientId.
      await key();
      expect(s.send).toHaveBeenCalledTimes(2);
      expect(s.send.mock.calls[1][1]).not.toBe(s.send.mock.calls[0][1]);
      expect(s.send.mock.calls[1][0]).toEqual([
        { type: 'resource_link', uri: 'file:///w/a.ts', name: 'a.ts' },
        { type: 'resource_link', uri: 'file:///w/b.ts', name: 'b.ts' },
        { type: 'resource_link', uri: 'file:///w/src/app.ts', name: 'src/app.ts' },
        text('check @src/app.ts'),
      ]);

      // 2. After an unsure send, editing ONLY an attachment (keeping identical text and @mention)
      //    detaches from the old receipt so a late prompt event for clientId1 does NOT clear the new draft.
      await unmount();
      const s2 = new FakeSource('chat-unsure-attach-edit', 'm');
      s2.emit(info({ capabilities: caps({ images: true }) }));
      s2.suggestFiles = vi.fn(async () => [{ path: '/w/src/app.ts', label: 'src/app.ts' }]);
      s2.send.mockRejectedValueOnce(Object.assign(sourceError('lost'), { unsure: true }));
      await show(s2, { base: { m: 'local', dir: '/w' } });

      await paste([png('shot.png')]);
      await until(() => qa('.conv-attachment').length === 1);
      await type('inspect @src/a');
      await until(() => options().length === 1);
      await key();
      await key();
      const firstId = s2.send.mock.calls[0][1];
      expect(q('[data-unsure]')).not.toBeNull();

      // Remove the image while keeping the exact same text and @mention.
      await click(q(`[aria-label="${t('conversation.attach.remove', { name: 'shot.png' })}"]`));
      expect(q('[data-unsure]')).toBeNull();

      // Late delivery confirmation for the first send arrives: MUST NOT clear the edited draft.
      await emit(s2, prompt('inspect @src/app.ts', firstId));
      expect(field().value).toBe('inspect @src/app.ts ');
      await key();
      expect(s2.send).toHaveBeenCalledTimes(2);
      expect(s2.send.mock.calls[1][1]).not.toBe(firstId);
      expect(s2.send.mock.calls[1][0]).toEqual([
        { type: 'resource_link', uri: 'file:///w/src/app.ts', name: 'src/app.ts' },
        text('inspect @src/app.ts'),
      ]);
    } finally {
      setToastSink(undefined);
    }
  });

  it('keeps a post-send image read that finishes after an in-flight send acknowledges', async () => {
    const s = await imageChat('chat-post-send-image');
    const reply = pendingReply();
    s.send.mockReturnValueOnce(reply.promise);
    await type('first');
    await key();
    expect(s.send).toHaveBeenCalledTimes(1);

    // Paste a new image while the first send is in flight, holding its FileReader until after ack.
    const read = FileReader.prototype.readAsDataURL;
    let finishImage!: () => Promise<void>;
    const hold = vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementationOnce(function (this: FileReader, file) {
      finishImage = () =>
        new Promise<void>((resolve) => {
          this.addEventListener('loadend', () => resolve(), { once: true });
          read.call(this, file);
        });
    });
    try {
      await paste([png('after-send.png', 16)]);
    } finally {
      hold.mockRestore();
    }

    // First send acknowledges and clears 'first'; post-send image finishes reading right after.
    await act(async () => reply.resolve());
    await settle();
    expect(field().value).toBe('');

    await act(async () => {
      await finishImage();
    });
    await settle();
    expect(imageNames()).toEqual(['after-send.png']);
  });

  it('updates a mounted replacement pane when a late receipt consumes an extended pending draft or /compact and /btw commands', async () => {
    // 1. Replacement pane + addToDraft during pending send (including re-handing a sent file chip).
    const s1 = new FakeSource('chat-replace-extend', 'm');
    const reply = pendingReply();
    s1.send.mockReturnValueOnce(reply.promise);
    await renderComposer({ source: s1, base: { m: 'local', dir: '/w' }, chat: session({ images: true }) });
    await paste([png('sent.png')]);
    await until(() => qa('.conv-attachment').length === 1);
    await act(async () => addToDraft('chat-replace-extend', { files: [{ path: '/w/a.ts', label: 'a.ts' }] }));
    await settle();
    await type('first prompt');
    await key();
    expect(s1.send).toHaveBeenCalledTimes(1);

    // Replace the pane while send is still in flight, then extend the pending draft via addToDraft.
    await unmount();
    const s2 = new FakeSource('chat-replace-extend', 'm');
    await renderComposer({ source: s2, base: { m: 'local', dir: '/w' }, chat: session({ images: true }) });
    expect(field().value).toBe('first prompt');
    await act(async () => {
      addToDraft('chat-replace-extend', {
        text: 'follow-up handoff',
        files: [
          { path: '/w/a.ts', label: 'a.ts' },
          { path: '/w/b.ts', label: 'b.ts' },
        ],
      });
    });
    expect(field().value).toBe('first prompt\n\nfollow-up handoff');

    // Original pane's late receipt settles: mounted replacement pane MUST immediately strip the sent
    // text and image while keeping follow-up text plus both re-handed a.ts and new b.ts.
    await act(async () => reply.resolve());
    await settle();
    expect(field().value).toBe('follow-up handoff');
    expect(qa('.conv-attachment')).toHaveLength(0);
    expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['a.ts', 'b.ts']);

    // 2. /compact and /btw participate in DraftDelivery so addToDraft while pending survives acknowledgement.
    await unmount();
    const sCompact = new FakeSource('chat-compact-extend', 'm');
    const compactReply = pendingReply();
    sCompact.compact.mockReturnValueOnce(compactReply.promise);
    await renderComposer({ source: sCompact, chat: session({ compact: true }) });
    await type('/compact focus');
    await key();
    expect(sCompact.compact).toHaveBeenCalledWith('focus');
    await act(async () => addToDraft('chat-compact-extend', { text: 'after compact' }));
    await act(async () => compactReply.resolve());
    await settle();
    expect(field().value).toBe('after compact');

    await unmount();
    const sSide = new FakeSource('chat-side-extend', 'm');
    const sideReply = pendingReply();
    const openSide = vi.fn(() => sideReply.promise);
    await renderComposer({ source: sSide, chat: session({ fork: true }), side: { unsupported: false, open: openSide } });
    await type('/btw why?');
    await key();
    expect(openSide).toHaveBeenCalledWith('why?');
    await act(async () => addToDraft('chat-side-extend', { text: 'after side' }));
    await act(async () => sideReply.resolve());
    await settle();
    expect(field().value).toBe('after side');
  });

  it('preserves inline @mentions alongside images and file chips when editing a queued message', async () => {
    const s = new FakeSource('chat-edit-queued-mention');
    const imgBlock = { type: 'image' as const, mimeType: 'image/png', data: 'AAAAAAAAAAA=' };
    const queued: QueuedMessage[] = [
      {
        message: 'q-mention',
        content: [
          imgBlock,
          { type: 'resource_link', uri: 'file:///w/notes.md', name: 'notes.md' },
          { type: 'resource_link', uri: 'file:///w/src/app.ts', name: 'src/app.ts' },
          text('check @src/app.ts'),
        ],
      },
    ];
    await renderComposer({
      source: s,
      working: true,
      queued,
      chat: session({ queue: true, cancelQueued: true, images: true }),
    });

    await click(q('.conv-queued-item[data-message="q-mention"] button[data-action="edit"]'));
    await settle();
    expect(field().value).toBe('check @src/app.ts');
    expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['notes.md']);
    expect(images()).toHaveLength(1);

    // Re-sending MUST include the inline @mention resource_link alongside the image, file chip, and text.
    await key();
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(s.send.mock.calls[0][0]).toEqual([
      imgBlock,
      { type: 'resource_link', uri: 'file:///w/notes.md', name: 'notes.md' },
      { type: 'resource_link', uri: 'file:///w/src/app.ts', name: 'src/app.ts' },
      text('check @src/app.ts'),
    ]);
  });

  it('keeps standalone and duplicate-name files as file chips when editing a queued message', async () => {
    // 1. Standalone file whose name is a prefix of an inline @mention must not be pruned when the mention is deleted.
    const s = new FakeSource('chat-edit-queued-prefix');
    const queued: QueuedMessage[] = [
      {
        message: 'q-prefix',
        content: [
          { type: 'resource_link', uri: 'file:///a/foo', name: 'foo' },
          { type: 'resource_link', uri: 'file:///b/foobar', name: 'foobar' },
          text('see @foobar '),
        ],
      },
    ];
    await renderComposer({
      source: s,
      working: true,
      queued,
      chat: session({ queue: true, cancelQueued: true }),
    });

    await click(q('.conv-queued-item[data-message="q-prefix"] button[data-action="edit"]'));
    await settle();
    expect(field().value).toBe('see @foobar ');
    expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['foo']);

    await type('see ');
    await key();
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(s.send.mock.calls[0][0]).toEqual([{ type: 'resource_link', uri: 'file:///a/foo', name: 'foo' }, text('see')]);

    // 2. Duplicate-name resource_links cannot be uniquely mapped to one inline @mention, so both stay as file chips.
    await unmount();
    const sDup = new FakeSource('chat-edit-queued-dup');
    const queuedDup: QueuedMessage[] = [
      {
        message: 'q-dup',
        content: [
          { type: 'resource_link', uri: 'file:///a/foo', name: 'foo' },
          { type: 'resource_link', uri: 'file:///b/foo', name: 'foo' },
          text('see @foo'),
        ],
      },
    ];
    await renderComposer({
      source: sDup,
      working: true,
      queued: queuedDup,
      chat: session({ queue: true, cancelQueued: true }),
    });

    await click(q('.conv-queued-item[data-message="q-dup"] button[data-action="edit"]'));
    await settle();
    expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['foo', 'foo']);

    await type('see ');
    await key();
    expect(sDup.send).toHaveBeenCalledTimes(1);
    expect(sDup.send.mock.calls[0][0]).toEqual([
      { type: 'resource_link', uri: 'file:///a/foo', name: 'foo' },
      { type: 'resource_link', uri: 'file:///b/foo', name: 'foo' },
      text('see'),
    ]);
  });

  it('preserves exact attachment vs mention roles by clientId when editing a queued message (same-named files and literal @name)', async () => {
    async function dropPaths(m: string, paths: string[]) {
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
      startObjectDrag(
        dt as unknown as DataTransfer,
        paths.map((p) => pathRef(m, p)),
      );
      try {
        return await drop(dt);
      } finally {
        endObjectDrag();
      }
    }

    // 1. Same-named files: /a/foo attached as an independent file chip AND /b/foo inserted as an inline @foo mention.
    const s1 = new FakeSource('chat-h5-same-name');
    s1.suggestFiles = vi.fn(async () => [{ path: '/b/foo', label: 'foo' }]);
    await renderComposer({
      source: s1,
      base: { m: 'local', dir: '/a' },
      working: true,
      queued: [],
      chat: session({ queue: true, cancelQueued: true }),
    });

    await dropPaths('local', ['/a/foo']);
    expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['foo']);

    await type('see @fo');
    await until(() => options().length === 1);
    await key();
    expect(field().value).toBe('see @foo ');

    await key();
    await settle();
    expect(s1.send).toHaveBeenCalledTimes(1);
    const [sentContent1, clientId1] = s1.send.mock.calls[0]!;
    expect(clientId1).toBeTruthy();

    await renderComposer({
      source: s1,
      base: { m: 'local', dir: '/a' },
      working: true,
      queued: [{ message: 'q-same', clientId: clientId1, content: sentContent1 }],
      chat: session({ queue: true, cancelQueued: true }),
    });
    await click(q('.conv-queued-item[data-message="q-same"] button[data-action="edit"]'));
    await settle();
    // Only /a/foo is restored as a file chip; /b/foo stays an inline mention.
    expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['foo']);
    // Removing @foo from the text drops /b/foo while keeping the standalone file chip /a/foo.
    await type('see ');
    await key();
    await settle();
    expect(s1.send).toHaveBeenCalledTimes(2);
    expect(s1.send.mock.calls[1]![0]).toEqual([{ type: 'resource_link', uri: 'file:///a/foo', name: 'foo' }, text('see')]);

    // 2. Literal typed @foo in text alongside a standalone attached file /a/foo (not a mention).
    await unmount();
    const s2 = new FakeSource('chat-h5-typed-at');
    await renderComposer({
      source: s2,
      base: { m: 'local', dir: '/a' },
      working: true,
      queued: [],
      chat: session({ queue: true, cancelQueued: true }),
    });

    await dropPaths('local', ['/a/foo']);
    await type('mentioning @foo literally');
    await key();
    await settle();
    expect(s2.send).toHaveBeenCalledTimes(1);
    const [sentContent2, clientId2] = s2.send.mock.calls[0]!;

    await renderComposer({
      source: s2,
      base: { m: 'local', dir: '/a' },
      working: true,
      queued: [{ message: 'q-lit', clientId: clientId2, content: sentContent2 }],
      chat: session({ queue: true, cancelQueued: true }),
    });
    await click(q('.conv-queued-item[data-message="q-lit"] button[data-action="edit"]'));
    await settle();
    // Standalone attachment /a/foo must still be a file chip even though text contains "@foo".
    expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['foo']);
    await type('changed text');
    await key();
    await settle();
    expect(s2.send).toHaveBeenCalledTimes(2);
    expect(s2.send.mock.calls[1]![0]).toEqual([{ type: 'resource_link', uri: 'file:///a/foo', name: 'foo' }, text('changed text')]);
  });

  it('preserves attachment vs mention roles across withdrawQueued/clearAllQueued and Undo requeue', async () => {
    const shown: Array<{ msg: string; action?: { label: string; run(): void } }> = [];
    setToastSink((msg, action) => (shown.push({ msg, action }), shown.length));
    async function dropPaths(m: string, paths: string[]) {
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
      startObjectDrag(
        dt as unknown as DataTransfer,
        paths.map((p) => pathRef(m, p)),
      );
      try {
        return await drop(dt);
      } finally {
        endObjectDrag();
      }
    }

    try {
      // 1. Single withdraw -> Undo -> editQueued preserves standalone attachment /a/foo despite literal "@foo" in text.
      const s1 = new FakeSource('chat-h5-undo-withdraw');
      await renderComposer({
        source: s1,
        base: { m: 'local', dir: '/a' },
        working: true,
        queued: [],
        chat: session({ queue: true, cancelQueued: true }),
      });

      await dropPaths('local', ['/a/foo']);
      await type('check @foo literally');
      await key();
      await settle();
      expect(s1.send).toHaveBeenCalledTimes(1);
      const [content1, clientId1] = s1.send.mock.calls[0]!;

      await renderComposer({
        source: s1,
        base: { m: 'local', dir: '/a' },
        working: true,
        queued: [{ message: 'q-w1', clientId: clientId1, content: content1 }],
        chat: session({ queue: true, cancelQueued: true }),
      });

      await click(q('.conv-queued-item[data-message="q-w1"] button[data-action="withdraw"]'));
      await settle();
      expect(s1.cancelQueued).toHaveBeenCalledWith('q-w1');

      await act(async () => shown.at(-1)!.action!.run());
      await settle();
      expect(s1.send).toHaveBeenCalledTimes(2);
      const [requeuedContent1, requeuedClientId1] = s1.send.mock.calls[1]!;
      expect(requeuedClientId1).not.toBe(clientId1);

      await renderComposer({
        source: s1,
        base: { m: 'local', dir: '/a' },
        working: true,
        queued: [{ message: 'q-w2', clientId: requeuedClientId1, content: requeuedContent1 }],
        chat: session({ queue: true, cancelQueued: true }),
      });
      await click(q('.conv-queued-item[data-message="q-w2"] button[data-action="edit"]'));
      await settle();
      expect(draftOf(s1).attachedFiles.map((f) => f.path)).toEqual(['/a/foo']);
      expect(draftOf(s1).mentions).toEqual([]);
      expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['foo']);

      // 2. clearAllQueued -> Undo -> editQueued preserves standalone attachment /a/foo for all cleared items.
      await unmount();
      shown.length = 0;
      const s2 = new FakeSource('chat-h5-undo-clearall');
      await renderComposer({
        source: s2,
        base: { m: 'local', dir: '/a' },
        working: true,
        queued: [],
        chat: session({ queue: true, cancelQueued: true }),
      });

      await dropPaths('local', ['/a/foo']);
      await type('batch @foo literally');
      await key();
      await settle();
      const [content2a, clientId2a] = s2.send.mock.calls[0]!;

      await type('second plain item');
      await key();
      await settle();
      const [content2b, clientId2b] = s2.send.mock.calls[1]!;

      await renderComposer({
        source: s2,
        base: { m: 'local', dir: '/a' },
        working: true,
        queued: [
          { message: 'q-c1', clientId: clientId2a, content: content2a },
          { message: 'q-c2', clientId: clientId2b, content: content2b },
        ],
        chat: session({ queue: true, cancelQueued: true }),
      });

      await click(q('.conv-queued-clear'));
      await settle();
      await act(async () => shown.at(-1)!.action!.run());
      await settle();
      expect(s2.send).toHaveBeenCalledTimes(4);
      const [requeuedContent2a, requeuedClientId2a] = s2.send.mock.calls[2]!;
      expect(requeuedClientId2a).not.toBe(clientId2a);

      await renderComposer({
        source: s2,
        base: { m: 'local', dir: '/a' },
        working: true,
        queued: [{ message: 'q-c1-redo', clientId: requeuedClientId2a, content: requeuedContent2a }],
        chat: session({ queue: true, cancelQueued: true }),
      });
      await click(q('.conv-queued-item[data-message="q-c1-redo"] button[data-action="edit"]'));
      await settle();
      expect(draftOf(s2).attachedFiles.map((f) => f.path)).toEqual(['/a/foo']);
      expect(draftOf(s2).mentions).toEqual([]);
      expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['foo']);
    } finally {
      setToastSink(undefined);
    }
  });

  it('discards a late async terminal @mention that resolves after the draft was sent', async () => {
    let resolveScreen!: (text: string) => void;
    const screenPromise = new Promise<string>((resolve) => {
      resolveScreen = resolve;
    });
    const unregister = registerMentions('terminal', {
      suggest: (q) =>
        'build-term'.includes(q)
          ? [{ ref: { kind: 'terminal', m: 'local', terminal: 't1' }, label: 'build-term', detail: 'workspace' }]
          : [],
      content: () => screenPromise,
    });
    try {
      const s = new FakeSource('chat-async-mention-send');
      await renderComposer({ source: s, base: { m: 'local', dir: '/w' }, chat: session({}) });
      await type('check @build');
      await until(() => options().length === 1);
      // Choose the terminal mention (starts async screen read).
      await key();
      expect(q('[role="listbox"]')).toBeNull();

      // User sends immediately before the async terminal screen read completes, then starts a new draft.
      await key();
      expect(s.send).toHaveBeenCalledTimes(1);
      expect(field().value).toBe('');
      await type('fresh draft after send');

      // Late terminal screen read resolves: MUST NOT inject stale terminal output into the new draft.
      await act(async () => {
        resolveScreen('STALE TERMINAL OUTPUT');
        await Promise.resolve();
      });
      await settle();
      expect(field().value).toBe('fresh draft after send');
      expect(field().value).not.toContain('STALE TERMINAL OUTPUT');
    } finally {
      unregister();
    }
  });
});
