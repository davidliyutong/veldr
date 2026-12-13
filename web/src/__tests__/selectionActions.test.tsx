// @vitest-environment jsdom
//
// The actions on selected text outside editors (selectionActions.ts: the AI
// assistant's Explain and Translate): registered by the plugin, listed in
// the menus of a terminal's text (placed at the pointer) and of a chat's
// transcript (Copy and the actions, placed by the selection) for any
// selection that is not only white space, never without one.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
// The desktop app's transcript menu, find, links and machines' images.
import '../desktopHosts';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { isItem, useMenu, type MenuEntry } from '../contextMenu';
import { surfaceMenu } from '../commands/menus';
import {
  pointAnchor,
  rangeAnchor,
  registerSelectionAction,
  selectionMenuItems,
  selectionWithin,
  singleLineSeedWithin,
} from '../selectionActions';
import { Conversation } from '../conversation/Conversation';
import type { ChatEvent, SourceEvent } from '../conversation/model';
import type { ChatSource } from '../conversation/source';
import { definePlugins } from '../plugins/registry';
import { vscodePlugin } from '../plugins/vscode';
import { vscodeOn } from './fakeSettings';
import { t } from '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const labels = (entries: MenuEntry[]) => entries.filter(isItem).map((e) => e.label);

/** Explain and Translate as the AI plugin registers them, recording their runs. */
function registerBoth() {
  const runs: Array<{ id: string; text: string; at: Parameters<Parameters<typeof registerSelectionAction>[0]['run']>[1] }> = [];
  const offs = (['explain', 'translate'] as const).map((id) =>
    registerSelectionAction({ id, label: `ai.menu.${id}`, run: (text, at) => runs.push({ id, text, at }) }),
  );
  return { runs, off: () => offs.forEach((off) => off()) };
}

function select(node: Node) {
  const range = document.createRange();
  range.selectNodeContents(node);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  return range;
}

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  useMenu.setState({ menu: undefined });
});

describe('the registry', () => {
  it('lists the actions in the order registered, for text that is not only white space, until removed', () => {
    const { runs, off } = registerBoth();
    const at = { surface: 'chat' as const, anchor: pointAnchor(1, 2) };
    try {
      expect(labels(selectionMenuItems('hello', at))).toEqual([t('ai.menu.explain'), t('ai.menu.translate')]);
      expect(selectionMenuItems(' \n\t', at)).toEqual([]);
      selectionMenuItems('hello', at)[1]!.run!();
      expect(runs).toEqual([{ id: 'translate', text: 'hello', at }]);
      // A newer registration of an id takes its place; the older one's removal leaves it.
      const offOld = registerSelectionAction({ id: 'translate', label: 'ai.menu.translate', run: () => {} });
      offOld();
      expect(labels(selectionMenuItems('hello', at))).toEqual([t('ai.menu.explain')]);
    } finally {
      off();
    }
    expect(selectionMenuItems('hello', at)).toEqual([]);
  });

  it('opens an action’s choices beside its item, and tells a terminal’s machine and pane', () => {
    const seen: unknown[] = [];
    const off = registerSelectionAction({
      id: 'hand',
      label: 'ai.menu.explain',
      run: () => {},
      submenu: (text, at) => {
        seen.push({ text, m: at.m, pane: at.pane });
        return [{ label: 'An agent', run: () => {} }];
      },
    });
    try {
      const entries = surfaceMenu({
        ctx: { m: 'a', pane: 't1', cwd: '/' },
        copy: () => {},
        selection: { text: 'boom', anchor: pointAnchor(0, 0) },
      });
      const item = entries.filter(isItem).find((e) => e.label === t('ai.menu.explain'))!;
      expect(item.submenu).toEqual([{ label: 'An agent', run: expect.any(Function) }]);
      expect(seen).toEqual([{ text: 'boom', m: 'a', pane: 't1' }]);
    } finally {
      off();
    }
  });

  it('places a result at a point, or by a range while its text is there', () => {
    expect(pointAnchor(10, 20).rect()).toEqual({ left: 10, top: 20, right: 10, bottom: 20 });
    const p = document.createElement('p');
    p.textContent = 'selected';
    document.body.append(p);
    const range = document.createRange();
    range.selectNodeContents(p);
    const box = { left: 5, top: 6, right: 50, bottom: 20, width: 45, height: 14 } as DOMRect;
    const proto = Range.prototype as { getBoundingClientRect?: () => DOMRect };
    const orig = proto.getBoundingClientRect;
    proto.getBoundingClientRect = () => box;
    try {
      const anchor = rangeAnchor(range);
      expect(anchor.rect()).toEqual({ left: 5, top: 6, right: 50, bottom: 20 });
      p.remove();
      expect(anchor.rect()).toBeUndefined();
    } finally {
      proto.getBoundingClientRect = orig;
    }
  });

  it('takes the page’s selection only within the element and outside fields', () => {
    const root = document.createElement('div');
    root.innerHTML = '<p>inside</p><textarea>field</textarea>';
    const outside = document.createElement('p');
    outside.textContent = 'outside';
    document.body.append(root, outside);
    try {
      expect(selectionWithin(root)).toBeUndefined();
      select(root.querySelector('p')!);
      expect(selectionWithin(root)?.text).toBe('inside');
      select(outside);
      expect(selectionWithin(root)).toBeUndefined();
      select(root.querySelector('textarea')!);
      expect(selectionWithin(root)).toBeUndefined();
      // Hidden, kept and inert subtrees never report stale selections or Find seeds.
      select(root.querySelector('p')!);
      expect(singleLineSeedWithin(root)).toBe('inside');
      root.setAttribute('inert', '');
      expect(selectionWithin(root)).toBeUndefined();
      expect(singleLineSeedWithin(root)).toBeUndefined();
      root.removeAttribute('inert');
      root.classList.add('pane', 'kept');
      expect(selectionWithin(root)).toBeUndefined();
    } finally {
      root.remove();
      outside.remove();
    }
  });
});

describe('a terminal’s text menu', () => {
  it('offers the actions after Copy, Paste and Find with a selection, placed at the pointer, and none without', () => {
    const { runs, off } = registerBoth();
    try {
      const ctx = { m: 'a', pane: 't1', cwd: '/home/u' };
      const plain = surfaceMenu({ ctx, copy: () => {}, paste: () => {}, find: () => {} });
      expect(labels(plain)).not.toContain(t('ai.menu.explain'));
      expect(labels(plain)).not.toContain(t('ai.menu.translate'));

      const entries = surfaceMenu({
        ctx,
        copy: () => {},
        paste: () => {},
        find: () => {},
        selection: { text: 'ls: cannot access', anchor: pointAnchor(120, 80) },
      });
      expect(labels(entries).slice(0, 5)).toEqual([
        t('surface.copy'),
        t('surface.paste'),
        t('command.find.open'),
        t('ai.menu.explain'),
        t('ai.menu.translate'),
      ]);
      entries.filter(isItem).find((e) => e.label === t('ai.menu.translate'))!.run!();
      expect(runs[0]!.text).toBe('ls: cannot access');
      expect(runs[0]!.at.surface).toBe('terminal');
      expect(runs[0]!.at.anchor.rect()).toEqual({ left: 120, top: 80, right: 120, bottom: 80 });
      // White space only: nothing to explain.
      expect(labels(surfaceMenu({ ctx, copy: () => {}, selection: { text: '   ', anchor: pointAnchor(0, 0) } }))).not.toContain(
        t('ai.menu.explain'),
      );
    } finally {
      off();
    }
  });
});

describe('a chat transcript’s menu', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  let seq = 0;
  const events: SourceEvent[] = [
    { seq: (seq += 256), t: 'user', content: [{ type: 'text', text: 'what failed?' }] } as ChatEvent,
    {
      seq: (seq += 256),
      t: 'update',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: 'The **build** failed on step two in `src/app.ts:42`.\n\n```ts\nconst ok = false;\n```',
        },
        messageId: 'm1',
      },
    } as ChatEvent,
  ];
  const source: ChatSource = {
    subscribe(fn) {
      for (const ev of events) fn(ev);
      return () => {};
    },
    send: async () => {},
    cancel: async () => {},
    respond: async () => {},
    answer: async () => {},
    setConfig: async () => {},
    cancelQueued: async () => {},
    compact: async () => {},
  };

  const rightClick = (el: Element) => {
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 40 });
    act(() => void el.dispatchEvent(ev));
    return ev;
  };
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 60 && !cond(); i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
    expect(cond()).toBe(true);
  };

  it('offers message copy actions even with an empty selection, plus selection, code block and file link actions', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const onOpenFile = vi.fn();
    definePlugins([vscodePlugin]);
    vscodeOn();
    const { runs, off } = registerBoth();
    try {
      await act(async () =>
        root.render(createElement(Conversation, { source, kind: 'claude', base: { m: 'box', dir: '/proj' }, onOpenFile })),
      );
      await until(() => host.querySelector('.conv-scroll .md-code') !== null);
      const scroll = host.querySelector('.conv-scroll')!;
      const p = scroll.querySelector('.conv-agent p')!;

      // Empty background outside any message with no selection leaves the browser menu.
      expect(rightClick(scroll).defaultPrevented).toBe(false);
      expect(useMenu.getState().menu).toBeUndefined();

      // Empty selection right-click on a message opens message-level Markdown & plain text copy.
      expect(rightClick(p).defaultPrevented).toBe(true);
      const emptyItems = useMenu.getState().menu!.entries;
      expect(labels(emptyItems)).toEqual([
        t('conversation.menu.quote'),
        t('conversation.menu.copyMarkdown'),
        t('conversation.menu.copyPlainText'),
      ]);
      emptyItems.filter(isItem)[1]!.run!();
      expect(writeText).toHaveBeenLastCalledWith('The **build** failed on step two in `src/app.ts:42`.\n\n```ts\nconst ok = false;\n```');
      emptyItems.filter(isItem)[2]!.run!();
      expect(writeText).toHaveBeenLastCalledWith('The build failed on step two in src/app.ts:42.\n\nconst ok = false;');

      // Right-clicking a fenced code block adds Copy Code alongside message copy actions.
      const codeBlock = scroll.querySelector('.md-code pre')!;
      expect(rightClick(codeBlock).defaultPrevented).toBe(true);
      const codeItems = useMenu.getState().menu!.entries;
      expect(labels(codeItems)).toContain(t('conversation.menu.copyCode'));
      codeItems.filter(isItem).find((i) => i.label === t('conversation.menu.copyCode'))!.run!();
      expect(writeText).toHaveBeenLastCalledWith('const ok = false;');

      // Right-clicking an inline code file link offers Open File, Open in VS Code, and Copy Path.
      const fileLink = scroll.querySelector('.md-file-link-code')!;
      expect(rightClick(fileLink).defaultPrevented).toBe(true);
      const fileItems = useMenu.getState().menu!.entries;
      expect(labels(fileItems)).toEqual([
        t('conversation.menu.openFile'),
        t('code.openInCode'),
        t('conversation.menu.copyPath'),
        t('conversation.menu.copyRelativePath'),
        t('conversation.menu.quote'),
        t('conversation.menu.copyMarkdown'),
        t('conversation.menu.copyPlainText'),
      ]);
      fileItems.filter(isItem).find((i) => i.label === t('conversation.menu.openFile'))!.run!();
      expect(onOpenFile).toHaveBeenCalledWith('/proj/src/app.ts', 42);
      fileItems.filter(isItem).find((i) => i.label === t('conversation.menu.copyPath'))!.run!();
      expect(writeText).toHaveBeenLastCalledWith('/proj/src/app.ts');
      fileItems.filter(isItem).find((i) => i.label === t('conversation.menu.copyRelativePath'))!.run!();
      expect(writeText).toHaveBeenLastCalledWith('src/app.ts');

      // With text selected inside the transcript: Copy + Explain + Translate + message actions.
      select(p);
      expect(rightClick(p).defaultPrevented).toBe(true);
      const items = useMenu.getState().menu!.entries;
      expect(labels(items)).toEqual([
        t('surface.copy'),
        t('ai.menu.explain'),
        t('ai.menu.translate'),
        t('conversation.menu.quote'),
        t('conversation.menu.copyMarkdown'),
        t('conversation.menu.copyPlainText'),
      ]);
      items.filter(isItem)[2]!.run!();
      expect(runs).toEqual([expect.objectContaining({ id: 'translate', text: p.textContent })]);
      expect(runs[0]!.at.surface).toBe('chat');

      // Text selected elsewhere on the page does not add selection actions, while still keeping message copy.
      useMenu.setState({ menu: undefined });
      const other = document.createElement('p');
      other.textContent = 'elsewhere';
      document.body.append(other);
      select(other);
      expect(rightClick(p).defaultPrevented).toBe(true);
      expect(labels(useMenu.getState().menu!.entries)).toEqual([
        t('conversation.menu.quote'),
        t('conversation.menu.copyMarkdown'),
        t('conversation.menu.copyPlainText'),
      ]);
      other.remove();
    } finally {
      off();
      await act(async () => definePlugins([]));
      vi.unstubAllGlobals();
    }
  });

  it('quotes into the composer, and offers a web link’s, a command’s and the message toolbar’s actions', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    const onFork = vi.fn();
    let n = 0;
    const evs: SourceEvent[] = [
      { seq: (n += 256), t: 'user', content: [{ type: 'text', text: 'run the tests' }] } as ChatEvent,
      {
        seq: (n += 256),
        t: 'update',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'x1',
          title: 'Run tests',
          kind: 'execute',
          status: 'completed',
          rawInput: { command: 'pnpm test' },
          content: [{ type: 'content', content: { type: 'text', text: '\x1b[32mok\x1b[0m 3 passed\n' } }],
        },
      } as ChatEvent,
      {
        seq: (n += 256),
        t: 'update',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'All green, see [the report](https://example.com/report).' },
          messageId: 'm2',
        },
      } as ChatEvent,
    ];
    const src: ChatSource = { ...source, subscribe: (fn) => (evs.forEach((ev) => fn(ev)), () => {}) };
    try {
      await act(async () =>
        root.render(createElement(Conversation, { source: src, kind: 'claude', base: { m: 'box', dir: '/proj' }, onFork })),
      );
      await until(() => host.querySelector('.conv-agent a[href^="https://"]') !== null);
      const pick = (label: string) =>
        useMenu
          .getState()
          .menu!.entries.filter(isItem)
          .find((i) => i.label === label)!;

      // A web link: Open Link (as the browser opens it without a host's own way) and Copy Link.
      rightClick(host.querySelector('.conv-agent a[href^="https://"]')!);
      expect(labels(useMenu.getState().menu!.entries).slice(0, 2)).toEqual([
        t('conversation.menu.openLink'),
        t('conversation.menu.copyLink'),
      ]);
      pick(t('conversation.menu.copyLink')).run!();
      expect(writeText).toHaveBeenLastCalledWith('https://example.com/report');

      // Quote in Reply puts the message, quoted, into the composer.
      await act(async () => pick(t('conversation.menu.quote')).run!());
      expect(host.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe(
        '> All green, see [the report](https://example.com/report).\n\n',
      );

      // A command the agent ran: Copy Command and Copy Output (plain).
      rightClick(host.querySelector('.conv-tool')!);
      pick(t('conversation.menu.copyCommand')).run!();
      expect(writeText).toHaveBeenLastCalledWith('pnpm test');
      pick(t('conversation.menu.copyOutput')).run!();
      expect(writeText).toHaveBeenLastCalledWith('ok 3 passed\n');

      // The user's message offers what its toolbar does, by the same button.
      rightClick(host.querySelector('.conv-user .conv-bubble')!);
      expect(labels(useMenu.getState().menu!.entries)).toContain(t('conversation.user.forkHere'));
      await act(async () => pick(t('conversation.user.forkHere')).run!());
      // As its button: a fork that is not native asks first.
      expect(host.querySelector('.conv-user-fork-lossy')).not.toBeNull();
      expect(onFork).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
