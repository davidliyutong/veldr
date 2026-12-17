// @vitest-environment jsdom
// The AI assistant's floats: the result card and the dictation HUD are
// portals to the body marked data-float (a status bar item's styles and a
// window material's see-through films do not reach them), placed beside
// their anchors (below or above with a flip, inside a pane's bottom,
// within the window less a gutter); explain and chat translations read as
// Markdown, translated code comments as plain text; the target language
// comes from a searchable list (by its name, its own name, its code, or
// any valid tag); and one Escape closes only the float opened last.
import { fillInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useState } from 'react';
import { host, mountRoot, root, unmountRoot } from './fixtures';
import { placeFloat, useAnchoredFloat, type FloatSpot } from '@host/float';
import { dropdownRows } from '@workspace/ui';
import { registerComposerDictationTarget } from '@workspace/session-views/conversation/aiHooks';
import { registerTerminalDictationTarget } from '@host/terminalHooks';
import { DictationHud } from '../DictationHud';
import { useDictation } from '../dictation';
import { canonicalLanguageTag, languageLabel, nativeLanguageName } from '../languages';
import { LanguagePicker, languagePickerItems } from '../LanguagePicker';
import { ResultOverlay } from '../ResultOverlay';
import { editorSourceHint, useAi } from '../state';
import { TranslateLanguageItem } from '../TranslateLanguageItem';
import { defaultTargetLanguage, sourceLabel } from '../api';
import { supplyProviders, testProvider } from '@test/providers';
import { containSelections } from '@workspace/session-views/selectionScope';
import { useSettings } from '@host/settings';
import { locale, t } from '@host/i18n';
import { isMac } from '@workspace/input/keys';
import { actions } from '../../../../renderer/src/actions';
import { useStore } from '../../../../renderer/src/state/store';
import { FakeHub, settle } from '@test/hub';
import { storage } from '@workspace/client-core/brand';
import { followPinned, keepPinned, MAX_PINNED, pinnedResult, RESULT_VIEW } from '../pinned';
import { resultPaneView } from '../ResultPane';
import { resultTitle } from '../resultView';

const view = { width: 1000, height: 800 };

/** el measures as r (jsdom lays nothing out). */
function measure(el: Element, r: { left?: number; top?: number; width: number; height: number }) {
  const left = r.left ?? 0;
  const top = r.top ?? 0;
  el.getBoundingClientRect = () =>
    ({ left, top, right: left + r.width, bottom: top + r.height, width: r.width, height: r.height, x: left, y: top }) as DOMRect;
}

/** Floats measure as w × h wherever they are rendered. */
function measureFloats(w: number, h: number) {
  const orig = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.matches('.ai-result, .ai-dictation'))
      return { left: 0, top: 0, right: w, bottom: h, width: w, height: h, x: 0, y: 0 } as DOMRect;
    return orig.call(this);
  });
}

beforeEach(() => {
  Object.defineProperty(window, 'innerWidth', { value: view.width, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: view.height, configurable: true });
  useAi.setState({ status: undefined, overlay: undefined });
  // Mounted as the AI plugin's status item is: inside the status bar.
  mountRoot('footer');
  host.className = 'statusbar';
});

afterEach(async () => {
  await act(async () => {
    useDictation.getState().cancel();
    useAi.getState().closeOverlay();
  });
  await unmountRoot();
  vi.restoreAllMocks();
});

const render = async (...els: Parameters<typeof createElement>[0][]) => {
  await act(async () => {
    root.render(createElement('div', null, ...els.map((c, i) => createElement(c as never, { key: i }))));
  });
};

describe('placeFloat', () => {
  const size = { width: 300, height: 200 };
  const spot = (rect: FloatSpot['rect'], side: FloatSpot['side'] = 'below', align: FloatSpot['align'] = 'start'): FloatSpot => ({
    rect,
    side,
    align,
  });

  it('goes below its anchor, and above when below is too short and above has more room', () => {
    const below = placeFloat(spot({ left: 100, top: 100, right: 120, bottom: 120 }), size, view, 6);
    expect(below).toEqual({ left: 100, top: 126, maxHeight: 800 - 120 - 6 - 8, side: 'below' });
    const flipped = placeFloat(spot({ left: 100, top: 700, right: 120, bottom: 720 }), size, view, 6);
    expect(flipped.side).toBe('above');
    expect(flipped.top).toBe(700 - 6 - 200);
    // Too short either way: the side with more room, and no more than it.
    const tall = placeFloat(spot({ left: 100, top: 300, right: 120, bottom: 320 }), { width: 300, height: 900 }, view, 6);
    expect(tall.side).toBe('below');
    expect(tall.maxHeight).toBe(800 - 320 - 6 - 8);
  });

  it('prefers above when asked, flipping below when there is no room above', () => {
    expect(placeFloat(spot({ left: 0, top: 500, right: 600, bottom: 560 }, 'above', 'center'), size, view, 6)).toMatchObject({
      side: 'above',
      top: 500 - 6 - 200,
      left: 300 - 150,
    });
    expect(placeFloat(spot({ left: 0, top: 40, right: 600, bottom: 80 }, 'above'), size, view, 6).side).toBe('below');
  });

  it('stays within the window less the gutter, and goes inside a bottom edge', () => {
    // Past the right edge: moved in; past the left: at the gutter.
    expect(placeFloat(spot({ left: 950, top: 10, right: 960, bottom: 20 }), size, view).left).toBe(1000 - 300 - 8);
    expect(placeFloat(spot({ left: -50, top: 10, right: -40, bottom: 20 }, 'below', 'end'), size, view).left).toBe(8);
    // Wider than the window: as wide as it less the gutters.
    expect(placeFloat(spot({ left: 0, top: 0, right: 10, bottom: 10 }), { width: 2000, height: 10 }, view).left).toBe(8);
    // Inside a pane's bottom, centred.
    const inside = placeFloat(spot({ left: 200, top: 100, right: 800, bottom: 600 }, 'inside-bottom', 'center'), size, view, 6);
    expect(inside).toMatchObject({ side: 'inside', left: 350, top: 600 - 6 - 200 });
    // An anchor scrolled off the top: clamped to the gutter.
    expect(placeFloat(spot({ left: 0, top: -400, right: 10, bottom: -380 }), size, view).top).toBe(8);
  });
});

describe('useAnchoredFloat', () => {
  it('places its element beside the anchor and again when the window changes', async () => {
    const anchor = { rect: { left: 100, top: 100, right: 200, bottom: 120 } };
    let el: HTMLElement | null = null;
    function Probe() {
      const f = useAnchoredFloat(() => ({ rect: anchor.rect, side: 'below', align: 'start' }));
      return createElement('div', {
        ref: (e: HTMLDivElement | null) => {
          f.ref(e);
          el = e;
          if (e) measure(e, { width: 200, height: 100 });
        },
        style: f.style,
        className: 'probe',
      });
    }
    await render(Probe);
    expect(el!.style.position).toBe('fixed');
    expect(el!.style.top).toBe('126px');
    expect(el!.style.left).toBe('100px');
    expect(el!.style.visibility).toBe('');
    // The anchor moved near the bottom: on resize the float flips above it (once per frame).
    anchor.rect = { left: 100, top: 750, right: 200, bottom: 770 };
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
      await new Promise((r) => requestAnimationFrame(() => r(undefined)));
    });
    expect(el!.style.top).toBe(`${750 - 6 - 100}px`);
  });

  it('calls the anchor’s watch and stops watching when disabled', async () => {
    const stop = vi.fn();
    const watch = vi.fn(() => stop);
    let setOn: (v: boolean) => void = () => {};
    function Probe() {
      const [on, set] = useState(true);
      setOn = set;
      const f = useAnchoredFloat(() => undefined, { enabled: on, watch });
      return createElement('div', { ref: f.ref, style: f.style });
    }
    await render(Probe);
    expect(watch).toHaveBeenCalledTimes(1);
    await act(async () => setOn(false));
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe('result overlay and dictation HUD', () => {
  it('are portals to the body marked data-float, outside the status bar', async () => {
    await render(ResultOverlay, DictationHud);
    vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>(() => {}));
    await act(async () => {
      useAi.getState().openExplain({ text: 'x' });
      useDictation.setState({ phase: 'listening', target: { kind: 'chat', id: 'c', label: 'Claude' }, recent: ['hello'] });
    });
    const card = document.querySelector('.ai-result')!;
    const hud = document.querySelector('.ai-dictation')!;
    for (const el of [card, hud]) {
      expect(el).toBeTruthy();
      expect(el.parentElement).toBe(document.body);
      expect(el.hasAttribute('data-float')).toBe(true);
      expect(el.closest('.statusbar')).toBeNull();
    }
    expect(host.querySelector('.ai-result, .ai-dictation')).toBeNull();
  });

  // Portals pass React events to their React parent, the status bar, whose
  // right click opens the bar's menu: a right click in a float stays there.
  it('keep a right click to themselves, never the status bar’s menu', async () => {
    const barMenu = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>(() => {}));
    await act(async () => {
      root.render(createElement('div', { onContextMenu: barMenu }, createElement(ResultOverlay), createElement(DictationHud)));
    });
    await act(async () => {
      useAi.getState().openExplain({ text: 'x' });
      useDictation.setState({ phase: 'listening', target: { kind: 'chat', id: 'c', label: 'Claude' }, recent: ['hello'] });
    });
    for (const sel of ['.ai-result .ai-overlay-body', '.ai-dictation .ai-dictation-live']) {
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      document.querySelector(sel)!.dispatchEvent(ev);
      // The browser's own menu (copy the text) is left alone.
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(barMenu).not.toHaveBeenCalled();
  });

  it('names the provider by its name in the registry and the model that answered', async () => {
    supplyProviders([testProvider({ id: 'oai', type: 'openai', name: 'Work OpenAI' })]);
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ task: 'explain', provider: 'oai', model: 'gpt-5-mini', text: 'ok', durationMs: 1 }), {
          status: 200,
        }),
    );
    await render(ResultOverlay);
    await act(async () => {
      useAi.getState().openExplain({ text: 'x' });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.querySelector('.ai-result .ai-overlay-foot')!.textContent).toBe('Work OpenAI · gpt-5-mini');
    // An entry the registry does not list goes by its id.
    expect(sourceLabel('gone', 'm')).toBe('gone · m');
    expect(sourceLabel('oai', '')).toBe('Work OpenAI');
  });

  it("marks an answer the task's backup gave", async () => {
    supplyProviders([testProvider({ id: 'oai', type: 'openai', name: 'Work OpenAI' })]);
    const fallbackFrom = { provider: 'local', model: 'qwen', reason: 'model_not_installed' };
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ task: 'explain', provider: 'oai', model: 'gpt-5-mini', text: 'ok', durationMs: 1, fallbackFrom }), {
          status: 200,
        }),
    );
    await render(ResultOverlay);
    await act(async () => {
      useAi.getState().openExplain({ text: 'x' });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.querySelector('.ai-result .ai-overlay-foot')!.textContent).toBe(
      t('ai.source.fallback', { source: 'Work OpenAI · gpt-5-mini' }),
    );
  });

  it('places the card below an anchor it is given, else at the bottom right of the workspace', async () => {
    measureFloats(300, 200);
    const ws = document.createElement('div');
    ws.className = 'workspace-body';
    measure(ws, { left: 200, top: 40, width: 700, height: 700 });
    document.body.append(ws);
    try {
      await render(ResultOverlay);
      vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>(() => {}));
      await act(async () => {
        useAi.getState().openTranslate({
          text: 'hola',
          sourceHint: 'chat_message',
          anchor: { rect: () => ({ left: 400, top: 300, right: 420, bottom: 320 }), align: 'end' },
        });
      });
      const card = document.querySelector<HTMLElement>('.ai-result')!;
      expect(card.style.top).toBe('326px');
      expect(card.style.left).toBe(`${420 - 300}px`);
      await act(async () => {
        useAi.getState().openExplain({ text: 'x' });
      });
      // No anchor: inside the workspace's bottom edge, at its right.
      expect(document.querySelector<HTMLElement>('.ai-result')!.style.top).toBe(`${740 - 6 - 200}px`);
      expect(document.querySelector<HTMLElement>('.ai-result')!.style.left).toBe(`${900 - 300}px`);
    } finally {
      ws.remove();
    }
  });

  it('places the HUD above a composer and at the bottom of a terminal', async () => {
    measureFloats(400, 120);
    const composer = document.createElement('div');
    composer.className = 'conv-composer';
    const ta = document.createElement('textarea');
    composer.append(ta);
    measure(composer, { left: 100, top: 600, width: 600, height: 100 });
    const term = document.createElement('div');
    term.className = 'term-host';
    const termInput = document.createElement('textarea');
    term.append(termInput);
    measure(term, { left: 0, top: 50, width: 800, height: 500 });
    document.body.append(composer, term);
    const offChat = registerComposerDictationTarget({
      id: 'c1',
      label: 'Claude',
      viewOnly: false,
      el: ta,
      focusedAt: 1,
      getDraft: () => '',
      insertText: () => {},
      setDraft: () => {},
      focus: () => {},
    });
    const offTerm = registerTerminalDictationTarget({
      id: 'm\0t',
      machine: 'm',
      terminal: 't',
      label: 'zsh',
      el: termInput,
      focusedAt: 1,
      insertText: () => {},
      sendBackspaces: () => {},
      focus: () => {},
    });
    try {
      await render(DictationHud);
      await act(async () => {
        useDictation.setState({ phase: 'listening', target: { kind: 'chat', id: 'c1', label: 'Claude' } });
      });
      const hud = () => document.querySelector<HTMLElement>('.ai-dictation')!;
      expect(hud().style.top).toBe(`${600 - 6 - 120}px`);
      expect(hud().style.left).toBe(`${400 - 200}px`);
      expect(hud().textContent).toContain('Chat · Claude');
      await act(async () => {
        useDictation.setState({ phase: 'paused', target: { kind: 'terminal', id: 'm\0t', label: 'zsh' }, buffer: 'ls' });
      });
      expect(hud().style.top).toBe(`${550 - 6 - 120}px`);
      expect(hud().textContent).toContain('Terminal · zsh');
    } finally {
      await act(async () => {
        offChat();
        offTerm();
      });
      composer.remove();
      term.remove();
    }
  });

  it('shows a translated code comment as plain text, explanations and chat translations as Markdown', async () => {
    const answer = (text: string) =>
      new Response(JSON.stringify({ task: 'translate', provider: 'openai', model: 'm', text, durationMs: 1 }), { status: 200 });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => answer('// 计算 *总和*\n//   保留缩进'));
    await render(ResultOverlay);
    await act(async () => {
      useAi.getState().openTranslate({ text: '// sum', sourceHint: 'code_comment', targetLanguage: 'zh-CN' });
      await new Promise((r) => setTimeout(r, 0));
    });
    const plain = document.querySelector('.ai-result .ai-overlay-plain')!;
    expect(plain.tagName).toBe('PRE');
    expect(plain.textContent).toBe('// 计算 *总和*\n//   保留缩进');
    expect(document.querySelector('.ai-result .ai-overlay-md')).toBeNull();

    await act(async () => {
      useAi.getState().openTranslate({ text: 'hi', sourceHint: 'chat_message', targetLanguage: 'zh-CN' });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.querySelector('.ai-result .ai-overlay-md')).toBeTruthy();
    expect(document.querySelector('.ai-result .ai-overlay-plain')).toBeNull();

    await act(async () => {
      useAi.getState().openExplain({ text: 'x' });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.querySelector('.ai-result .ai-overlay-md')).toBeTruthy();
  });

  it("sends an editor's language with its text, translating prose files whole and code's comments only", async () => {
    const sent: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ task: 'translate', provider: 'openai', model: 'm', text: '# 标题\n\n正文', durationMs: 1 }), {
        status: 200,
      });
    });
    await render(ResultOverlay);
    const translate = async (lang: string) =>
      act(async () => {
        useAi.getState().openTranslate({ text: 'x', sourceHint: editorSourceHint(lang), codeLanguage: lang, targetLanguage: 'zh-CN' });
        await new Promise((r) => setTimeout(r, 0));
      });
    await translate('markdown');
    expect(sent.at(-1)).toMatchObject({ task: 'translate', sourceHint: 'text', codeLanguage: 'markdown', targetLanguage: 'zh-CN' });
    expect(document.querySelector('.ai-result .ai-overlay-md')).toBeTruthy();
    await translate('plaintext');
    expect(sent.at(-1)).toMatchObject({ sourceHint: 'text', codeLanguage: 'plaintext' });
    expect(document.querySelector('.ai-result .ai-overlay-plain')?.textContent).toBe('# 标题\n\n正文');
    await translate('typescript');
    expect(sent.at(-1)).toMatchObject({ sourceHint: 'code_comment', codeLanguage: 'typescript' });
    expect(document.querySelector('.ai-result .ai-overlay-plain')).toBeTruthy();
  });

  it("keeps select-all and a drag that starts in the result to the result's text", async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ task: 'explain', provider: 'openai', model: 'm', text: 'the answer', durationMs: 1 }), {
          status: 200,
        }),
    );
    const page = document.createElement('div');
    page.textContent = 'the rest of the window';
    document.body.prepend(page);
    const off = containSelections(window);
    try {
      await render(ResultOverlay);
      await act(async () => {
        useAi.getState().openExplain({ text: 'x' });
        await new Promise((r) => setTimeout(r, 0));
      });
      const body = document.querySelector<HTMLElement>('.ai-result .ai-overlay-body')!;
      // A click in the result leaves the keyboard on the page and a caret in the result.
      const text = body.querySelector('p')!.firstChild!;
      document.getSelection()!.collapse(text, 3);
      const key = new KeyboardEvent('keydown', { key: 'a', metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true });
      document.body.dispatchEvent(key);
      expect(key.defaultPrevented).toBe(true);
      expect(document.getSelection()!.toString().trim()).toBe('the answer');

      // A drag from the result: nothing else can be selected while it lasts.
      const pointer = (type: string, target: Element, buttons: number) =>
        target.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, buttons }));
      pointer('pointerdown', body.querySelector('p')!, 1);
      expect(document.documentElement.classList.contains('select-scoped')).toBe(false);
      pointer('pointermove', page, 1);
      expect(document.documentElement.classList.contains('select-scoped')).toBe(true);
      expect(body.hasAttribute('data-select-active')).toBe(true);
      pointer('pointerup', page, 0);
      expect(document.documentElement.classList.contains('select-scoped')).toBe(false);
      expect(body.hasAttribute('data-select-active')).toBe(false);
    } finally {
      off();
      page.remove();
    }
  });

  it('closes only the float opened last on Escape, then the one under it', async () => {
    vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>(() => {}));
    await render(ResultOverlay, DictationHud);
    const esc = async () =>
      act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });

    // The card, then a recording: Escape cancels the recording, the card stays.
    await act(async () => {
      useAi.getState().openExplain({ text: 'x' });
    });
    await act(async () => {
      useDictation.setState({ phase: 'listening', target: { kind: 'chat', id: 'c', label: 'Claude' } });
    });
    await esc();
    expect(useDictation.getState().phase).toBe('idle');
    expect(useAi.getState().overlay?.status).toBe('running');
    await esc();
    expect(useAi.getState().overlay).toBeUndefined();

    // A paused dictation, then the card: Escape closes the card, the dictation stays.
    await act(async () => {
      useDictation.setState({ phase: 'paused', target: { kind: 'terminal', id: 't', label: 'zsh' }, buffer: 'ls' });
    });
    await act(async () => {
      useAi.getState().openTranslate({ text: 'x', targetLanguage: 'ja' });
    });
    await esc();
    expect(useAi.getState().overlay).toBeUndefined();
    expect(useDictation.getState().phase).toBe('paused');
    await esc();
    expect(useDictation.getState().phase).toBe('idle');
  });

  it('gives the keyboard back to the selection’s place when Escape closes it with the keyboard in it', async () => {
    vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>(() => {}));
    const editor = document.createElement('textarea');
    document.body.append(editor);
    try {
      await render(ResultOverlay);
      act(() => editor.focus());
      await act(async () => {
        useAi.getState().openExplain({ text: 'x', anchor: { rect: () => ({ left: 10, top: 10, right: 20, bottom: 20 }) } });
      });
      // It is a float of the overlay stack, drawn at its popover layer.
      const card = document.querySelector<HTMLElement>('.ai-result')!;
      expect(card.dataset.overlay).toBe('popover');
      expect(card.style.zIndex).toContain('--ds-layer-popover');
      // The keyboard stayed in the editor; then the user tabs into the card.
      expect(document.activeElement).toBe(editor);
      const close = card.querySelector<HTMLButtonElement>('[data-ai-result-action="close"]')!;
      act(() => close.focus());
      await act(async () => {
        close.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(useAi.getState().overlay).toBeUndefined();
      expect(document.querySelector('.ai-result')).toBeNull();
      expect(document.activeElement).toBe(editor);
    } finally {
      editor.remove();
    }
  });

  it('regenerates the same request, and pins the result as a pane beside the work that this browser keeps', async () => {
    const answers = ['first answer', 'second answer'];
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ task: 'explain', provider: 'openai', model: 'm', text: answers.shift() ?? 'again', durationMs: 1 }), {
          status: 200,
        }),
    );
    const opened: unknown[][] = [];
    const openView = vi.spyOn(actions, 'openView').mockImplementation(async (...args: unknown[]) => {
      opened.push(args);
      return 'view:x';
    });
    const machine = useStore.getState().machineId;
    useStore.setState({ machineId: 'm1' });
    localStorage.clear();
    try {
      await render(ResultOverlay);
      await act(async () => {
        useAi.getState().openExplain({ text: 'const x = 1' });
        await new Promise((r) => setTimeout(r, 0));
      });
      const action = (name: string) => document.querySelector<HTMLButtonElement>(`.ai-result [data-ai-result-action="${name}"]`)!;
      expect(document.querySelector('.ai-result .ai-overlay-body')!.textContent).toContain('first answer');
      await act(async () => {
        action('regenerate').click();
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(fetch.mock.calls[1]![1]!.body)).text).toBe('const x = 1');
      expect(document.querySelector('.ai-result .ai-overlay-body')!.textContent).toContain('second answer');
      // A failed pin keeps the only copy visible and leaves the store intact.
      storage.set('ai.pinned', '{');
      await act(async () => action('pin').click());
      expect(openView).not.toHaveBeenCalled();
      expect(useAi.getState().overlay).toMatchObject({ status: 'ready', result: 'second answer' });
      expect(storage.get('ai.pinned')).toBe('{');
      expect(useStore.getState().toasts.at(-1)?.msg).toBe(t('ai.error.io'));
      storage.remove('ai.pinned');
      // Pinned: a pane of the machine shown opens with what it is; the card goes.
      await act(async () => action('pin').click());
      expect(openView).toHaveBeenCalledTimes(1);
      const [m, view, opts] = opened[0] as [string, Record<string, unknown>, { id: string }];
      expect(m).toBe('m1');
      expect(view).toEqual({ plugin: 'ai', kind: RESULT_VIEW, task: 'explain' });
      expect(useAi.getState().overlay).toBeUndefined();
      expect(pinnedResult('m1', opts.id)).toMatchObject({ task: 'explain', result: 'second answer', markdown: true, provider: 'openai' });
      // The pane shows it, with Copy; one this browser does not keep says so.
      await act(async () => {
        root.render(
          createElement(resultPaneView.component, {
            m: 'm1',
            pane: `view:${opts.id}`,
            view: { id: opts.id, plugin: 'ai', kind: RESULT_VIEW, task: 'explain' },
            focused: true,
          }),
        );
      });
      expect(host.querySelector('[data-ai-result-pane]')!.textContent).toContain('second answer');
      expect(resultTitle({ id: 'x', plugin: 'ai', kind: RESULT_VIEW, task: 'translate', lang: 'ja' })).toBe(
        `${t('ai.translate.title')} · Japanese`,
      );
      await act(async () => {
        root.render(
          createElement(resultPaneView.component, {
            m: 'm1',
            pane: 'view:elsewhere',
            view: { id: 'elsewhere', plugin: 'ai', kind: RESULT_VIEW, task: 'explain' },
            focused: true,
          }),
        );
      });
      expect(host.textContent).toContain(t('ai.result.notHere'));
      // It goes with its pane: a layout without it forgets it.
      const hub = new FakeHub();
      hub.machine('m1', [], { version: 2, workspaces: [], selected: 0 });
      hub.install();
      const stop = followPinned();
      try {
        expect(pinnedResult('m1', opts.id)).toBeDefined();
        hub.model.subscribe('m1');
        await settle();
        expect(pinnedResult('m1', opts.id)).toBeUndefined();
      } finally {
        stop();
        hub.model.forget('m1');
      }
    } finally {
      useStore.setState({ machineId: machine });
      localStorage.clear();
    }
  });

  it('keeps at most MAX_PINNED results, forgetting the oldest', () => {
    localStorage.clear();
    storage.write('ai.pinned', { 'm\nunknown': null });
    for (let i = 0; i <= MAX_PINNED; i++) keepPinned('m', `p${i}`, { task: 'explain', result: `r${i}`, markdown: true, at: i });
    expect(storage.read('ai.pinned', {})).toHaveProperty('m\nunknown', null);
    expect(pinnedResult('m', 'p0')).toBeUndefined();
    expect(pinnedResult('m', 'p1')?.result).toBe('r1');
    expect(pinnedResult('m', `p${MAX_PINNED}`)?.result).toBe(`r${MAX_PINNED}`);
    localStorage.clear();
  });

  it('leaves Escape to the language list open from the card', async () => {
    vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>(() => {}));
    await render(ResultOverlay);
    await act(async () => {
      useAi.getState().openTranslate({ text: 'x', targetLanguage: 'ja' });
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('.ai-result .picker-button')!.click();
    });
    const search = document.querySelector<HTMLInputElement>('.picker-search')!;
    await act(async () => {
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('.picker')).toBeNull();
    expect(useAi.getState().overlay?.status).toBe('running');
  });
});

describe('language picker', () => {
  it('names languages in the interface language and in themselves, and takes valid tags', () => {
    expect(languageLabel('ja', 'en')).toBe('Japanese');
    expect(languageLabel('ja', 'zh-CN')).toBe('日语');
    expect(nativeLanguageName('ja')).toBe('日本語');
    expect(languageLabel('zh-TW', 'en')).toBe('Traditional Chinese');
    expect(languageLabel('xx-unknown-tag', 'en')).toBe('xx-unknown-tag');
    expect(canonicalLanguageTag('zh-cn')).toBe('zh-CN');
    expect(canonicalLanguageTag(' eo ')).toBe('eo');
    expect(canonicalLanguageTag('Japanese')).toBeUndefined();
    expect(canonicalLanguageTag('en_US')).toBeUndefined();
    expect(canonicalLanguageTag('a-b-c-d')).toBeUndefined();
  });

  it('finds a language by its localized name, its own name and its code', () => {
    const items = languagePickerItems('', true, 'en');
    expect(items[0]).toMatchObject({ value: '', label: 'Follow interface language', description: 'English' });
    const first = (q: string) => dropdownRows(items, q).find((r) => r.kind === 'item');
    expect(first('Japanese')).toMatchObject({ item: { value: 'ja' } });
    expect(first('日本語')).toMatchObject({ item: { value: 'ja' } });
    expect(first('Deutsch')).toMatchObject({ item: { value: 'de' } });
    expect(first('pt-BR')).toMatchObject({ item: { value: 'pt-BR' } });
    // In the Chinese interface, by its Chinese name and its English one.
    const zh = languagePickerItems('', false, 'zh-CN');
    expect(dropdownRows(zh, '日语').find((r) => r.kind === 'item')).toMatchObject({ item: { value: 'ja' } });
    expect(dropdownRows(zh, 'Korean').find((r) => r.kind === 'item')).toMatchObject({ item: { value: 'ko' } });
    // A language chosen by a tag of its own stays listed.
    expect(languagePickerItems('eo', false, 'en')[0]).toMatchObject({ value: 'eo', label: 'Esperanto' });
  });

  it('switches the translation language from the status bar while translation has a model', async () => {
    const saved = useSettings.getState();
    const put = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
      const { key, value } = JSON.parse(String(init?.body));
      return Response.json({ values: { ...useSettings.getState().values, [key]: { value, source: 'global' } }, problems: [] });
    });
    try {
      useSettings.setState({
        values: {
          ...saved.values,
          'purpose.ai.translate': { value: '', source: 'default' },
          'ai.translate.defaultLanguage': { value: '', source: 'default' },
        },
      });
      await act(async () => {
        root.render(createElement(TranslateLanguageItem));
      });
      expect(host.querySelector('.ai-translate-status')).toBeNull();
      await act(async () => {
        useSettings.setState((s) => ({
          values: { ...s.values, 'purpose.ai.translate': { value: 'openai/gpt-4.1-mini', source: 'global' } },
        }));
      });
      const button = host.querySelector<HTMLButtonElement>('.ai-translate-status')!;
      // Following the interface's language.
      expect(button.textContent).toBe(languageLabel(defaultTargetLanguage(locale, '')));
      await act(async () => {
        button.click();
      });
      const search = document.querySelector<HTMLInputElement>('.picker-search')!;
      await fillInput(search, 'Japanese');
      await act(async () => {
        [...document.querySelectorAll<HTMLElement>('.picker-row')].find((r) => r.textContent?.includes('Japanese'))!.click();
      });
      expect(put).toHaveBeenCalledWith(
        '/api/settings',
        expect.objectContaining({ method: 'PUT', body: JSON.stringify({ key: 'ai.translate.defaultLanguage', value: 'ja' }) }),
      );
      expect(host.querySelector('.ai-translate-status')!.textContent).toBe('Japanese');
      // A typed language tag no row has is a row of its own (any language).
      await act(async () => {
        host.querySelector<HTMLButtonElement>('.ai-translate-status')!.click();
      });
      const field = document.querySelector<HTMLInputElement>('.picker-search')!;
      await fillInput(field, 'gsw');
      await act(async () => {
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      });
      expect(put).toHaveBeenLastCalledWith(
        '/api/settings',
        expect.objectContaining({ method: 'PUT', body: JSON.stringify({ key: 'ai.translate.defaultLanguage', value: 'gsw' }) }),
      );
      // A different window changes the language while the menu is open.
      await act(async () => button.click());
      const pendingSearch = document.querySelector<HTMLInputElement>('.picker-search')!;
      await fillInput(pendingSearch, 'Japanese');
      await act(async () => {
        useSettings.setState((s) => ({ values: { ...s.values, 'ai.translate.defaultLanguage': { value: 'fr', source: 'global' } } }));
      });
      await act(async () => {
        [...document.querySelectorAll<HTMLElement>('.picker-row')].find((r) => r.textContent?.includes('Japanese'))!.click();
      });
      expect(put).toHaveBeenCalledTimes(2);
      expect(button.textContent).toBe('French');
    } finally {
      await act(async () => {
        useSettings.setState(saved, true);
      });
    }
  });

  it('offers a row for any valid tag not listed, and none for other text', async () => {
    const onChange = vi.fn();
    await act(async () => {
      root.render(createElement(LanguagePicker, { value: 'en', onChange }));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.picker-button')!.click();
    });
    const search = document.querySelector<HTMLInputElement>('.picker-search')!;
    const type = async (q: string) => fillInput(search, q);
    const createRow = () => [...document.querySelectorAll('.picker-row')].find((r) => r.textContent?.startsWith('Use language'));
    await type('not a tag');
    expect(createRow()).toBeUndefined();
    await type('ja');
    expect(createRow()).toBeUndefined();
    await type('eo');
    expect(createRow()?.textContent).toContain('Use language “eo”');
    await act(async () => {
      (createRow() as HTMLElement).click();
    });
    expect(onChange).toHaveBeenCalledWith('eo');
  });
});
