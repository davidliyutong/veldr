// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../app/desktopHosts';
import { storage } from '@workspace/client-core/brand';
import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  ENTER_DELAY_MS,
  sendToTerminal,
} from '@workspace/session-views/terminalPreview/sendToTerminal';
import {
  CurtainMode,
  TERMINAL_PREVIEW_STORAGE_KEY,
  previewKey,
  reloadTerminalPreviewState,
  useTerminalPreviewState,
} from '@workspace/session-views/terminalPreview/state';
import { clearInputHistory, inputHistory, recordInput } from '@workspace/conversation/inputHistory';
import { forgetClientScope, setClientScope } from '@workspace/client-core/clientScope';
import { terminalComposerId } from '@workspace/session-views/terminalPreview/terminalComposer';
import { terms } from '../../state/terms';
import { CODEX_RATE_LIMIT, previewPane } from './previewPane';

const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '01a2378b-9432-75c2-88a8-d2fa1d9a90e0';

describe('Desktop terminal preview host', () => {
  let pane: Awaited<ReturnType<typeof previewPane>>;
  beforeEach(async () => {
    pane = await previewPane('claude', S1, 'pid');
  });
  afterEach(() => {
    pane.dispose();
    vi.useRealTimers();
  });

  it('persists curtain mode & split ratio in localStorage only (never mutates layout)', () => {
    const beforeLayout = JSON.stringify(terms.layout('m'));
    useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Split);
    useTerminalPreviewState.getState().setSplitRatio('m', 't1', 0.62);

    const raw = storage.get(TERMINAL_PREVIEW_STORAGE_KEY);
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!);
    // The stored values are the modes' (CurtainMode), which a release keeps.
    expect(parsed[previewKey('m', 't1')]).toMatchObject({ mode: 'split', splitRatio: 0.62 });

    // Layout document on hub is completely untouched.
    expect(JSON.stringify(terms.layout('m'))).toBe(beforeLayout);

    // Reloading state from localStorage restores mode and ratio.
    useTerminalPreviewState.setState({ panes: {} });
    reloadTerminalPreviewState();
    expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]).toMatchObject({
      mode: CurtainMode.Split,
      splitRatio: 0.62,
    });
  });

  it('keys a terminal by its machine and address, in the client’s scope where it sets one, and forgets a scope', () => {
    // The desktop app sets no scope: the keys are as they were.
    expect(previewKey('m', 't1')).toBe('m\0t1');
    expect(terminalComposerId('m', 't1')).toBe('terminal:m\nt1');
    try {
      setClientScope('acc/hub_a');
      useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Split);
      recordInput(terminalComposerId('m', 't1'), 'typed on hub a');
      const a = previewKey('m', 't1');
      setClientScope('acc/hub_b');
      expect(previewKey('m', 't1')).not.toBe(a);
      expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]).toBeUndefined();
      expect(inputHistory(terminalComposerId('m', 't1'))).toEqual([]);
      useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Fullscreen);
      forgetClientScope('acc/hub_a');
      expect(Object.keys(JSON.parse(storage.get(TERMINAL_PREVIEW_STORAGE_KEY)!))).toEqual([previewKey('m', 't1')]);
      setClientScope('acc/hub_a');
      expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]).toBeUndefined();
      expect(inputHistory(terminalComposerId('m', 't1'))).toEqual([]);
    } finally {
      setClientScope('');
      clearInputHistory();
    }
  });

  it('sendToTerminal wraps text in bracketed paste, strips embedded markers, waits 250ms, and sends Enter', async () => {
    vi.useFakeTimers();
    const p = sendToTerminal('m', 't1', `hello${BRACKETED_PASTE_END} world${BRACKETED_PASTE_START}\r\nnext`);
    const paste = `${BRACKETED_PASTE_START}hello world\nnext${BRACKETED_PASTE_END}`;
    expect(pane.sent).toEqual([paste]);

    await vi.advanceTimersByTimeAsync(ENTER_DELAY_MS - 10);
    expect(pane.sent).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(20);
    expect(await p).toEqual({ ok: true });
    expect(pane.sent).toEqual([paste, '\r']);
  });

  it.each(['registration', 'session', 'hub visit'])('cancels delayed Enter after a change of %s', async (change) => {
    vi.useFakeTimers();
    const pending = sendToTerminal('m', 't1', 'hello');
    if (change === 'registration') pane.register();
    else if (change === 'hub visit') {
      setClientScope('acc/other');
      setClientScope('');
      forgetClientScope('acc/other');
    } else pane.hub.event('m', 'agent', 't1', { agent: 'claude', agent_status: 'idle', agent_session: S2, agent_session_source: 'pid' });
    await vi.advanceTimersByTimeAsync(ENTER_DELAY_MS);
    expect(await pending).toEqual({ ok: false, reason: 'aborted' });
    expect(pane.sent).toHaveLength(1);
  });

  it.each(['blocked', 'menu'] as const)('checks for %s before paste and again before Enter', async (reason) => {
    vi.useFakeTimers();
    const block = (on: boolean) => {
      if (reason === 'menu') pane.screen.text = on ? CODEX_RATE_LIMIT : '› ';
      else pane.status(on ? 'blocked' : 'idle');
    };
    block(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(await sendToTerminal('m', 't1', 'next step')).toEqual({ ok: false, reason });
    expect(pane.sent).toEqual([]);
    block(false);
    await vi.advanceTimersByTimeAsync(1);
    const pending = sendToTerminal('m', 't1', 'next step');
    expect(pane.sent).toEqual([BRACKETED_PASTE_START + 'next step' + BRACKETED_PASTE_END]);
    await vi.advanceTimersByTimeAsync(100);
    block(true);
    await vi.advanceTimersByTimeAsync(ENTER_DELAY_MS);
    expect(await pending).toEqual({ ok: false, reason });
    expect(pane.sent).toHaveLength(1);
  });
});

// Node's file system, without its types in the browser project; the tests
// run in the web UI's directory.
const fsModule = 'node:fs';
const { readFileSync } = (await import(/* @vite-ignore */ fsModule)) as { readFileSync(p: string, enc: 'utf8'): string };

/** The declarations of a stylesheet's top-level rule for a selector. */
function ruleBody(file: string, selector: string): string | undefined {
  const text = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\})\\s*${esc}\\s*\\{([^{}]*)\\}`).exec(text)?.[1];
}

describe("the curtain and its pull pill in the page's stacking order", () => {
  it("stay in the terminal host's stacking context, under the app's overlays and other panes' menus", () => {
    // The layer goes over the terminal's own layers by a z-index…
    expect(ruleBody('../packages/session-views/src/terminalPreview/terminalPreview.css', '.tp-layer')).toMatch(/z-index:\s*\d+/);
    // …which a pane does not keep its own: it has style containment only,
    // no stacking context (Monaco's fixed widgets go by the window)…
    expect(ruleBody('src/styles/workspace.css', '.pane')).toMatch(/contain:\s*style;/);
    // …so the terminal's host is the stacking context that does. Without it
    // the pill was drawn over the page's overlays below its z-index: a GUI
    // pane's menu, a browser pane's popover, the split handles, the
    // sidebar's switcher and resizer.
    expect(ruleBody('../plugins/terminals/ui/terminals.css', '.term-host')).toMatch(/isolation:\s*isolate;/);
  });
});
