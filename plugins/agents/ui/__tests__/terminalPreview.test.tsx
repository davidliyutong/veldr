// @vitest-environment jsdom
import { fillInput } from '@workspace/ui/testing/input';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../../renderer/src/app/desktopHosts';
import { actions } from '../../../../renderer/src/actions';
import { APP_SLUG } from '@workspace/client-core/brand';
import {
  FRACTION_VAR,
  HEIGHT_VAR,
  OFFSET_VAR,
  TerminalPreviewCurtain,
} from '@workspace/session-views/terminalPreview/TerminalPreviewCurtain';
import { DragClass } from '../../../../renderer/src/workbench/drag';
import { cyclePreview, PREVIEW_CYCLE_COMMAND } from '@workspace/session-views/terminalPreview/cycle';
import { agentsPlugin } from '..';
import { definePlugins } from '../../../../renderer/src/plugin-host/registry';
import { commandEnabled, runCommand } from '../../../../renderer/src/commands/keymap';
import { useKeys } from '../../../../renderer/src/commands/keybindings';
import { BRACKETED_PASTE_END, BRACKETED_PASTE_START } from '@workspace/session-views/terminalPreview/sendToTerminal';
import { animateSpring, prefersReducedMotion, resolveSnapTarget } from '@workspace/session-views/terminalPreview/spring';
import { CurtainMode, previewKey, useTerminalPreviewState } from '@workspace/session-views/terminalPreview/state';
import type { TailResponse, TranscriptSourceOptions } from '@workspace/session-views/terminalPreview/transcript';
import { clearInputHistory } from '@workspace/conversation/inputHistory';
import { clearDrafts } from '@workspace/session-views/conversation/Composer';
import { useConversationAiHooks } from '@workspace/session-views/conversation/aiHooks';
import type { MachineState } from '@host/machine';
import { terminalComposerId } from '@workspace/session-views/terminalPreview/terminalComposer';
import { t } from '@host/i18n';
import { useStore } from '../../../../renderer/src/state/store';
import { extended } from '@test/extended';
import { readyMachine, settle } from '@test/hub';
import { withPlugins } from '@test/plugins';
import { tooltipText } from '@workspace/ui/testing';
import { CODEX_RATE_LIMIT, previewPane } from '@test/preview';

const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '01a2378b-9432-75c2-88a8-d2fa1d9a90e0';

/** The Send to Terminal bar's parts: the composer's field, its send button,
 * the banner of a refusal and that banner's action. */
const sendBar = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-send-bar="true"]');
const sendInput = (host: HTMLElement) => host.querySelector<HTMLTextAreaElement>('[data-send-bar="true"] textarea.conv-input')!;
const sendButton = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-send-bar="true"] .conv-send')!;
const sendError = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-send-bar="true"] .conv-banner.error');
const sendErrorAction = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-send-bar="true"] [data-failure-action]')!;

/** Reduced motion as the motion setting gives it (the root's data-motion),
 * and the system's query to match. */
function mockReducedMotion(reduced: boolean) {
  if (reduced) document.documentElement.dataset.motion = 'reduced';
  else delete document.documentElement.dataset.motion;
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: reduced && q === '(prefers-reduced-motion: reduce)',
    media: q,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.motion;
});

describe('Curtain motion', () => {
  it('snaps magnetically at top/bottom edges and immediately when motion is reduced', () => {
    expect(resolveSnapTarget(0.08, 0)).toEqual({ mode: CurtainMode.Cli, targetFraction: 0 });
    expect(resolveSnapTarget(0.9, 0)).toEqual({ mode: CurtainMode.Fullscreen, targetFraction: 1 });
    expect(resolveSnapTarget(0.45, 0)).toEqual({ mode: CurtainMode.Split, targetFraction: 0.45, splitRatio: 0.45 });
    // Fast downward flick expands; fast upward flick collapses.
    expect(resolveSnapTarget(0.3, 2.0).mode).toBe(CurtainMode.Split);
    expect(resolveSnapTarget(0.7, 2.0).mode).toBe(CurtainMode.Fullscreen);
    expect(resolveSnapTarget(0.4, -2.0).mode).toBe(CurtainMode.Cli);

    // With motion reduced, animateSpring jumps directly without rAF.
    mockReducedMotion(true);
    expect(prefersReducedMotion()).toBe(true);
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame');
    const updates: number[] = [];
    let completed = false;
    animateSpring({
      from: 0,
      to: 0.5,
      onUpdate: (v) => updates.push(v),
      onComplete: () => {
        completed = true;
      },
    });
    expect(updates).toEqual([0.5]);
    expect(completed).toBe(true);
    expect(rafSpy).not.toHaveBeenCalled();
    rafSpy.mockRestore();
  });

  it('springs from the first frame without a bounce, and hands its speed on when interrupted', () => {
    mockReducedMotion(false);
    const frames = new Map<number, FrameRequestCallback>();
    let ids = 0;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.set(++ids, cb);
      return ids;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    let at = 5000;
    /** n frames, 16 ms apart. */
    const run = (n: number) => {
      for (let i = 0; i < n && frames.size; i++) {
        const [id, cb] = frames.entries().next().value!;
        frames.delete(id);
        cb((at += 16));
      }
    };
    try {
      const values: Array<[number, number]> = [];
      let done = false;
      animateSpring({ from: 0, to: 0.5, onUpdate: (v, vel) => values.push([v, vel]), onComplete: () => (done = true) });
      // The first frame moves it already.
      run(1);
      expect(values[0][0]).toBeGreaterThan(0);
      run(100);
      expect(done).toBe(true);
      // Critically damped: never back, never past the target, ending on it, still.
      const vs = values.map(([v]) => v);
      for (let i = 1; i < vs.length; i++) expect(vs[i]).toBeGreaterThanOrEqual(vs[i - 1]);
      expect(Math.max(...vs)).toBeLessThanOrEqual(0.5);
      expect(values[values.length - 1]).toEqual([0.5, 0]);
      expect(values.length * 16).toBeLessThan(600);

      // Interrupted on its way down: the next spring, up, goes on down a little
      // before it turns, with no kink.
      values.length = 0;
      const cancel = animateSpring({ from: 0, to: 1, onUpdate: (v, vel) => values.push([v, vel]) });
      run(5);
      cancel();
      const [pos, vel] = values[values.length - 1];
      expect(vel).toBeGreaterThan(0);
      const next: number[] = [];
      animateSpring({ from: pos, to: 0, velocity: vel, onUpdate: (v) => next.push(v) });
      run(1);
      expect(next[0]).toBeGreaterThan(pos);
      run(100);
      expect(next[next.length - 1]).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      mockReducedMotion(true);
    }
  });
});

type FetchTail = NonNullable<TranscriptSourceOptions['fetchTail']>;
type Events = TailResponse['tails'][number]['events'];
const tail = (first: number, next: number, events: Events): TailResponse => ({
  tails: [{ kind: 'opencode', session: 'ses_live1234', file: 'f1', first, next, events }],
});
const user = { seq: 0, t: 'user', content: [{ type: 'text', text: 'Inspect screenshot' }] };
const reply = (text: string, seq = 256) => ({
  seq,
  t: 'update',
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
});
const pending = () => new Promise<never>(() => {});
const initial = (...events: Events) => vi.fn(async (url: string) => (url.includes('~0~b') ? tail(0, events.length, events) : pending()));

describe('TerminalPreviewCurtain component behavior', () => {
  withPlugins([agentsPlugin]);
  const ui = withTestRoot();

  let pane: Awaited<ReturnType<typeof previewPane>>;
  beforeEach(async () => {
    mockReducedMotion(true);
    clearInputHistory();
    clearDrafts();

    pane = await previewPane('opencode', 'ses_live1234', 'user');
  });
  afterEach(async () => {
    await ui.unmount();
    pane.dispose();
  });
  async function mount(mode: CurtainMode, fetchTail: FetchTail = pending, shown = true) {
    useTerminalPreviewState.getState().setMode('m', 't1', mode);
    await ui.renderAsync(
      createElement(TerminalPreviewCurtain, {
        m: 'm',
        terminal: 't1',
        focused: shown,
        shown,
        sourceOptions: { fetchTail, waitMs: 5000 },
        enterDelayMs: 10,
      }),
    );
  }
  async function openComposer(fetchTail: FetchTail) {
    await mount(CurtainMode.Fullscreen, fetchTail);
    for (let i = 0; i < 4; i++) await act(settle);
  }
  const setValue = (v: string) => fillInput(sendInput(ui.host), v);

  it('loads only on opening, keeps split focus and cycles back with the composer shortcut', async () => {
    const fetchTail = initial(
      { ...user, content: [...user.content, { type: 'text', text: '', _meta: { [APP_SLUG]: { image: true } } }] },
      reply('Looks sharp!'),
    );
    await mount(CurtainMode.Cli, fetchTail);
    expect(ui.host.querySelector('.tp-layer')?.getAttribute('data-curtain-mode')).toBe(CurtainMode.Cli);
    expect(ui.host.querySelector('.tp-pull-pill')).not.toBeNull();
    expect(fetchTail).not.toHaveBeenCalled();
    pane.focus.mockClear();
    await act(async () => void cyclePreview('m', 't1'));
    for (let i = 0; i < 4; i++) await act(settle);

    expect(ui.host.querySelector('.tp-curtain')?.getAttribute('data-curtain-mode')).toBe(CurtainMode.Split);
    expect(pane.focus).toHaveBeenCalled();
    expect(fetchTail).toHaveBeenCalledTimes(1); // initial ~0~b only; suspends live long-poll while agent is idle
    expect(ui.host.textContent).toContain('Inspect screenshot');
    expect(ui.host.textContent).toContain('Looks sharp!');
    // Image renders as clean placeholder block, NEVER as <img>!
    expect(ui.host.querySelector('[data-image-placeholder="true"]')).not.toBeNull();
    expect(ui.host.querySelector('img')).toBeNull();
    // Split mode does NOT render fullscreen send bar.
    expect(ui.host.querySelector('[data-send-bar="true"]')).toBeNull();
    await act(async () => void cyclePreview('m', 't1'));
    const input = sendInput(ui.host);
    // The chat's composer, text only: no `+` menu of files, images or
    // preview, so its field and Send share one row.
    expect(sendBar(ui.host)?.querySelector('.conv-composer')).not.toBeNull();
    expect(sendBar(ui.host)?.querySelector('.conv-plus-btn')).toBeNull();
    expect(sendBar(ui.host)?.querySelector<HTMLElement>('.conv-input-row')?.dataset.layout).toBe('inline');
    expect(input.getAttribute('aria-label')).toBe('Send to terminal');

    expect(document.activeElement).toBe(input);
    const savedKeys = useKeys.getState();
    try {
      useKeys.setState({ effective: [{ key: 'cmd+shift+v', command: PREVIEW_CYCLE_COMMAND, when: 'terminal' }] });
      pane.focus.mockClear();
      const ev = new KeyboardEvent('keydown', { key: 'V', code: 'KeyV', metaKey: true, shiftKey: true, bubbles: true, cancelable: true });
      await act(async () => void input.dispatchEvent(ev));
      expect(ev.defaultPrevented).toBe(true);
      expect(ui.host.querySelector('.tp-layer')?.getAttribute('data-curtain-mode')).toBe(CurtainMode.Cli);
      expect(pane.focus).toHaveBeenCalled();
    } finally {
      useKeys.setState(savedKeys);
    }
  });

  it('cycles the focused terminal only while its agent has a curtain', async ({ onTestFinished }) => {
    const { machines, order, machineId } = useStore.getState();
    onTestFinished(() => useStore.setState({ machines, order, machineId }));
    useStore.getState().setMachines([readyMachine('m')]);
    useStore.getState().selectMachine('m');
    const mode = () => useTerminalPreviewState.getState().panes[previewKey('m', 't1')]?.mode;
    expect(commandEnabled(PREVIEW_CYCLE_COMMAND)).toBe(true);
    runCommand(PREVIEW_CYCLE_COMMAND);
    expect(mode()).toBe(CurtainMode.Split);
    pane.hub.event('m', 'agent', 't1', { agent: null, agent_status: null, agent_session: null, agent_session_source: null });
    await settle();
    expect(commandEnabled(PREVIEW_CYCLE_COMMAND)).toBe(false);
    runCommand(PREVIEW_CYCLE_COMMAND);
    expect(mode()).toBe(CurtainMode.Split);
  });

  it('hides the curtain when the agents plugin is absent', async () => {
    await act(async () => definePlugins([]));
    await mount(CurtainMode.Cli);
    expect(ui.host.querySelector('.tp-layer')).toBeNull();
  });
  it('opens the files the transcript names, in split and full screen, from the terminal pane', async () => {
    const openSpy = vi.spyOn(actions, 'openPath').mockResolvedValue(undefined);
    const s = useStore.getState();
    const before = s.machines;
    s.setMachines([{ id: 'm', label: 'box', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);

    try {
      await mount(CurtainMode.Cli, initial(reply('Check `~/notes.md:12:4` and src/app.ts:42:8', 0)));
      for (const mode of [CurtainMode.Split, CurtainMode.Fullscreen]) {
        openSpy.mockClear();
        await act(async () => {
          useTerminalPreviewState.getState().setMode('m', 't1', mode);
        });
        for (let i = 0; i < 60 && ui.host.querySelectorAll('.conv-agent a[data-file-path]').length !== 2; i++) {
          await act(settle);
        }
        expect(ui.host.querySelectorAll('.conv-agent a[data-file-path]')).toHaveLength(2);
        const [homeLink, relLink] = [...ui.host.querySelectorAll<HTMLElement>('.conv-agent a[data-file-path]')];
        await act(async () => void homeLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
        expect(openSpy).toHaveBeenLastCalledWith('m', '/home/u/notes.md', { line: 12, col: 4, from: 't1' });
        await act(async () => void relLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
        expect(openSpy).toHaveBeenLastCalledWith('m', '/work/proj/src/app.ts', { line: 42, col: 8, from: 't1' });
      }
    } finally {
      openSpy.mockRestore();
      await act(async () => useStore.setState({ machines: before }));
    }
  });
  it('refuses a message into a list on screen and recalls earlier prompts with ArrowUp', async () => {
    await openComposer(initial(user));
    expect(ui.host.textContent).toContain('Inspect screenshot');

    const input = () => sendInput(ui.host);
    const send = async () => {
      vi.useFakeTimers();
      try {
        await act(async () => {
          sendButton(ui.host).click();
          await vi.advanceTimersByTimeAsync(30);
        });
      } finally {
        vi.useRealTimers();
      }
    };
    const press = async (key: string) => {
      const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      await act(async () => void input().dispatchEvent(ev));
      return ev.defaultPrevented;
    };

    pane.screen.text = CODEX_RATE_LIMIT;
    await setValue('ship it');
    await send();
    expect(pane.sent).toEqual([]);
    expect(sendError(ui.host)?.textContent).toContain('OpenCode shows a list or dialog in the terminal');
    expect(input().value).toBe('ship it');
    await act(async () => sendErrorAction(ui.host).click());
    expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]?.mode).toBe(CurtainMode.Cli);

    // The draft is the terminal's: folded and opened again, it is there.
    pane.screen.text = '';
    await act(async () => useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Fullscreen));
    for (let i = 0; i < 2; i++) await act(settle);
    expect(input().value).toBe('ship it');
    expect(sendError(ui.host)).toBeNull();
    await send();
    expect(pane.sent).toEqual([`${BRACKETED_PASTE_START}ship it${BRACKETED_PASTE_END}`, '\r']);
    expect(input().value).toBe('');

    // What was sent comes first (the transcript does not have it yet), then the transcript's.
    expect(await press('ArrowUp')).toBe(true);
    expect(input().value).toBe('ship it');
    expect(await press('ArrowUp')).toBe(true);
    expect(input().value).toBe('Inspect screenshot');
    expect(await press('ArrowUp')).toBe(false);
    expect(await press('ArrowDown')).toBe(true);
    expect(input().value).toBe('ship it');
    expect(await press('ArrowDown')).toBe(true);
    expect(input().value).toBe('');
  });

  it('sends from the chat composer: an IME composition is safe, dictation reaches it and the transcript goes to its end', async () => {
    await openComposer(initial(user, reply('Looks sharp!')));
    expect(ui.host.textContent).toContain('Looks sharp!');

    // A dictation target, by the terminal.
    const target = useConversationAiHooks.getState().composers[terminalComposerId('m', 't1')];
    expect(target?.el).toBe(sendInput(ui.host));
    await act(async () => void target!.insertText('ship it'));
    expect(sendInput(ui.host).value).toBe('ship it');

    // An Enter that ends an IME composition sends nothing.
    vi.useFakeTimers();
    try {
      const ime = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      Object.defineProperty(ime, 'keyCode', { value: 229 });
      await act(async () => void sendInput(ui.host).dispatchEvent(ime));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });
      expect(pane.sent).toEqual([]);

      // Away from the transcript's end, a message sent takes it back there.
      const log = ui.host.querySelector<HTMLElement>('[role="log"]')!;
      let top = 0;
      Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => 2000 });
      Object.defineProperty(log, 'clientHeight', { configurable: true, get: () => 500 });
      Object.defineProperty(log, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => (top = v) });
      await act(async () => void log.dispatchEvent(new Event('scroll')));
      expect(ui.host.querySelector('.conv-jump')).not.toBeNull();
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      await act(async () => void sendInput(ui.host).dispatchEvent(enter));
      expect(enter.defaultPrevented).toBe(true);
      expect(top).toBe(2000);
      expect(ui.host.querySelector('.conv-jump')).toBeNull();
      // The field keeps the keyboard while the message goes (read-only, not disabled).
      expect(sendInput(ui.host).disabled).toBe(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });
      expect(pane.sent).toEqual([`${BRACKETED_PASTE_START}ship it${BRACKETED_PASTE_END}`, '\r']);
      expect(sendInput(ui.host).value).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });
  const heldTexts = () =>
    Array.from(ui.host.querySelectorAll<HTMLElement>('[data-agent-queued]')).map((e) => e.querySelector('.conv-queued-text')?.textContent);
  const held = [
    user,
    { seq: 1, t: 'queue', state: 'enqueue', key: 'aaaaaaaaaaaaaaaa' },
    { seq: 2, t: 'queue', state: 'enqueue', key: 'bbbbbbbbbbbbbbbb', content: [{ type: 'text', text: 'and the docs' }] },
    { seq: 3, t: 'queue', state: 'enqueue', key: 'cccccccccccccccc', content: [{ type: 'text', text: 'and the tests' }] },
  ];

  it('shows the messages the agent holds in its own queue until it takes them', async () => {
    const taken = { seq: 4, t: 'queue', state: 'remove', key: 'bbbbbbbbbbbbbbbb' };
    await openComposer(initial(...held, taken));
    expect(heldTexts()).toEqual(['and the tests']);
    const item = ui.host.querySelector<HTMLElement>('[data-agent-queued]')!;
    expect(item.querySelector('.conv-queued-tag')?.textContent).toBe(t('conversation.agentQueue.tag', { agent: 'OpenCode' }));
    // Read-only, and not the send bar's: no edit, withdraw or steer.
    expect(item.querySelector('button')).toBeNull();
    expect(sendBar(ui.host)!.querySelector('[data-agent-queued], .conv-queued')).toBeNull();
  });

  // As the transcript grows: live events wait for the view's next frame.
  extended('drops a message the agent takes while the preview follows the transcript', async () => {
    let live: ((v: TailResponse) => void) | undefined;
    await openComposer(async (url) => {
      if (url.includes('~0~b')) return tail(0, 4, held);
      if (!live)
        return new Promise<TailResponse>((resolve) => {
          live = resolve;
        });
      return pending();
    });
    expect(heldTexts()).toEqual(['and the docs', 'and the tests']);
    await vi.waitFor(() => expect(live).toBeDefined());
    // One taken into the running turn; then the first of the queue (the
    // program's own entry) and the next, each as a turn's prompt.
    await act(async () =>
      live!(
        tail(4, 8, [
          { seq: 4, t: 'queue', state: 'remove', key: 'bbbbbbbbbbbbbbbb' },
          { seq: 5, t: 'user', content: [{ type: 'text', text: 'and the docs' }] },
          { seq: 6, t: 'queue', state: 'dequeue' },
          { seq: 7, t: 'queue', state: 'dequeue' },
        ]),
      ),
    );
    // The view takes live events at its next frame (FRAME_WAIT_MS at the latest).
    await act(async () => void (await new Promise((r) => setTimeout(r, 1000))));
    expect(heldTexts()).toEqual([]);
  });
  it('sends to the terminal at once while the agent works, and keeps the draft when the write fails', async () => {
    pane.status('working');
    await openComposer(initial(user));
    const bar = sendBar(ui.host)!;
    vi.useFakeTimers();
    try {
      const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

      // Nothing of a chat's turn: the field sends, as when the agent is idle.
      await setValue('and the docs');
      expect(bar.querySelector('.conv-stop')).toBeNull();
      expect(bar.querySelector('.conv-steer')).toBeNull();
      expect(bar.querySelector('.conv-queued')).toBeNull();
      expect(sendButton(ui.host).getAttribute('aria-label')).toBe(t('conversation.send'));
      expect(sendButton(ui.host).hasAttribute('aria-disabled')).toBe(false);
      await act(async () => void sendButton(ui.host).click());
      // The paste is in the terminal at once; Enter follows its delay.
      expect(pane.sent).toEqual([`${BRACKETED_PASTE_START}and the docs${BRACKETED_PASTE_END}`]);
      await wait(30);
      expect(pane.sent).toEqual([`${BRACKETED_PASTE_START}and the docs${BRACKETED_PASTE_END}`, '\r']);
      expect(sendInput(ui.host).value).toBe('');
      expect(bar.querySelector('.conv-queued')).toBeNull();
      // The agent going idle sends nothing again.

      await act(async () => {
        pane.status('idle');
      });
      await wait(30);
      expect(pane.sent).toHaveLength(2);

      // A pane that would drop the bytes (not attached) refuses them: the
      // draft stays, said in the preview's words.

      await setValue('one more');
      for (const failure of [
        { canSend: () => false },
        {
          send: () => {
            throw new Error('closed');
          },
        },
      ]) {
        pane.register(failure);
        await act(async () => void sendButton(ui.host).click());
        await wait(30);
        expect(pane.sent).toHaveLength(2);
        expect(sendError(ui.host)?.textContent).toContain(t('terminalPreview.sendFailed'));
        expect(sendInput(ui.host).value).toBe('one more');
      }
    } finally {
      vi.useRealTimers();
    }
  });
  describe('pull pill and handle', () => {
    const LAYER_H = 400;
    const pointer = (type: string, clientY: number) =>
      new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 7, clientY });
    const mode = () => useTerminalPreviewState.getState().panes[previewKey('m', 't1')]?.mode ?? CurtainMode.Cli;
    const pill = () => ui.host.querySelector<HTMLElement>('.tp-pull-pill');
    const pillShown = () => pill()?.getAttribute('data-shown') === 'true';
    const handle = () => ui.host.querySelector<HTMLElement>('.tp-curtain .tp-handle');
    /** The fraction of the pane the curtain covers (FRACTION_VAR), on the layer. */
    const fraction = () => Number(ui.host.querySelector<HTMLElement>('.tp-layer')!.style.getPropertyValue(FRACTION_VAR));
    /** The committed layout height fraction (HEIGHT_VAR), on the layer. */
    const layoutHeight = () => Number(ui.host.querySelector<HTMLElement>('.tp-layer')!.style.getPropertyValue(HEIGHT_VAR));
    /** The compositor translateY offset (OFFSET_VAR), on the layer. */
    const offsetY = () => ui.host.querySelector<HTMLElement>('.tp-layer')!.style.getPropertyValue(OFFSET_VAR);
    /** Something to take hold of: the pill shown, or the open curtain's handle. */
    const holdable = () => pillShown() || !!handle();

    async function render() {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const h = this.classList.contains('tp-layer') ? LAYER_H : 0;
        return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: h, width: 0, height: h, toJSON: () => ({}) } as DOMRect;
      });

      await mount(CurtainMode.Cli);
    }

    async function renderPressed(y = 10) {
      await render();
      expect(pillShown()).toBe(true);
      await act(async () => {
        pill()!.dispatchEvent(pointer('pointerdown', y));
      });
      // Pressed: the pill stays where it was, under the pointer; the curtain
      // comes with the first move.
      expect(pillShown()).toBe(true);
      expect(pill()!.getAttribute('aria-hidden')).toBeNull();
      expect(ui.host.querySelector('.tp-curtain')).toBeNull();
    }

    afterEach(() => vi.restoreAllMocks());

    it('opens the split curtain on a click, the handle taking over from the pill', async () => {
      await renderPressed();
      await act(async () => {
        window.dispatchEvent(pointer('pointerup', 11));
      });
      expect(mode()).toBe(CurtainMode.Split);
      const curtain = ui.host.querySelector('.tp-curtain');
      expect(curtain?.getAttribute('data-curtain-mode')).toBe(CurtainMode.Split);
      // Its wheel and clicks are its own, not the terminal's (vt/pane.ts).
      expect(curtain?.hasAttribute('data-term-overlay')).toBe(true);
      expect(fraction()).toBe(0.5);
      // The pill slipped under the edge, into the curtain's handle.
      expect(handle()).not.toBeNull();
      expect(pillShown()).toBe(false);
      expect(pill()!.getAttribute('aria-hidden')).toBe('true');
    });

    it('follows a drag and snaps where it is let go', async () => {
      // A frame between events.
      let now = 1000;
      vi.spyOn(performance, 'now').mockImplementation(() => (now += 16));
      await renderPressed(10);
      await act(async () => {
        window.dispatchEvent(pointer('pointermove', 10 + 0.5 * LAYER_H));
      });
      expect(fraction()).toBe(0.5);
      expect(document.body.classList.contains(DragClass.ResizingRow)).toBe(true);
      // Far enough to open on a release: the handle at the edge, under the pointer.
      expect(handle()?.getAttribute('data-dragging')).toBe('true');
      expect(pillShown()).toBe(false);
      // Back near the top, where a release folds it: the pill again.
      await act(async () => {
        window.dispatchEvent(pointer('pointermove', 10 + 0.05 * LAYER_H));
      });
      expect(pillShown()).toBe(true);
      expect(holdable()).toBe(true);
      await act(async () => {
        window.dispatchEvent(pointer('pointermove', 10 + 0.95 * LAYER_H));
        window.dispatchEvent(pointer('pointerup', 10 + 0.95 * LAYER_H));
      });
      expect(mode()).toBe(CurtainMode.Fullscreen);
      expect(fraction()).toBe(1);
      expect(document.body.classList.contains(DragClass.ResizingRow)).toBe(false);
    });

    it('comes back when the press is cancelled', async () => {
      await renderPressed();
      await act(async () => {
        window.dispatchEvent(pointer('pointercancel', 10));
      });
      expect(mode()).toBe(CurtainMode.Cli);
      expect(pillShown()).toBe(true);
      expect(ui.host.querySelector('.tp-curtain')).toBeNull();
      // Its listeners are gone with the press: a later release changes nothing.
      await act(async () => {
        window.dispatchEvent(pointer('pointerup', 10));
      });
      expect(mode()).toBe(CurtainMode.Cli);
    });

    it('leaves something to take hold of in every form, and folds from the handle', async () => {
      await render();
      for (const m of [CurtainMode.Split, CurtainMode.Fullscreen, CurtainMode.Cli, CurtainMode.Fullscreen, CurtainMode.Split] as const) {
        await act(async () => useTerminalPreviewState.getState().setMode('m', 't1', m));
        expect(holdable(), m).toBe(true);
        // Exactly one: the pill while folded, the handle while open.
        expect(pillShown(), m).toBe(m === CurtainMode.Cli);
        expect(!!handle(), m).toBe(m !== CurtainMode.Cli);
      }
      // Split at half the pane: the handle dragged up to the top folds it.
      await act(async () => {
        handle()!.dispatchEvent(pointer('pointerdown', 0.5 * LAYER_H - 6));
      });
      await act(async () => {
        window.dispatchEvent(pointer('pointermove', 0.02 * LAYER_H));
      });
      expect(pillShown()).toBe(true);
      expect(holdable()).toBe(true);
      await act(async () => {
        window.dispatchEvent(pointer('pointerup', 0.02 * LAYER_H));
      });
      expect(mode()).toBe(CurtainMode.Cli);
      expect(pillShown()).toBe(true);
      expect(ui.host.querySelector('.tp-curtain')).toBeNull();
    });

    it('takes no flick from a pointer held still before its release', async () => {
      let now = 1000;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      await renderPressed(0);
      // Fast enough for a flick (several panes a second)...
      for (const f of [0.3, 0.45, 0.6]) {
        now += 16;
        await act(async () => window.dispatchEvent(pointer('pointermove', f * LAYER_H)));
      }
      // ...but held still a moment: split where it was, not full.
      now += 200;
      await act(async () => window.dispatchEvent(pointer('pointerup', 0.6 * LAYER_H)));
      expect(mode()).toBe(CurtainMode.Split);
      expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]?.splitRatio).toBe(0.6);
    });

    it('animates via compositor transform during drag and spring, committing final height only on settle', async () => {
      mockReducedMotion(false);
      const frames = new Map<number, FrameRequestCallback>();
      let ids = 0;
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
        const id = ++ids;
        frames.set(id, cb);
        return id;
      });
      vi.stubGlobal('cancelAnimationFrame', (id: number) => void frames.delete(id));
      let now = 1000;
      vi.spyOn(performance, 'now').mockImplementation(() => (now += 16));

      await render();
      // Drag from collapsed Cli across multiple fractions: --tp-h locks to 1 once,
      // while --tp-f and --tp-y track the pointer without changing layout height.
      await act(async () => void pill()!.dispatchEvent(pointer('pointerdown', 10)));
      for (const f of [0.2, 0.5, 0.8]) {
        await act(async () => void window.dispatchEvent(pointer('pointermove', 10 + f * LAYER_H)));
        expect(fraction()).toBeCloseTo(f, 4);
        expect(layoutHeight()).toBe(1);
        expect(offsetY()).toBe(`${(f - 1) * 100}%`);
      }
      // Release at 0.5 (held still so no flick): settles into Split(0.5) via spring,
      // keeping --tp-h fixed at 1 on every rAF frame and committing 0.5 only on settle.
      await act(async () => void window.dispatchEvent(pointer('pointermove', 10 + 0.5 * LAYER_H)));
      now += 200;
      await act(async () => void window.dispatchEvent(pointer('pointerup', 10 + 0.5 * LAYER_H)));
      expect(mode()).toBe(CurtainMode.Split);
      // Settled at 0.5: committed layout height matches splitRatio, translateY is 0%.
      expect(layoutHeight()).toBeCloseTo(0.5, 3);
      expect(offsetY()).toBe('0%');

      // Spring from Fullscreen (1) -> Split (0.5): animates via --tp-y while --tp-h stays 1.
      await act(async () => useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Fullscreen));
      // Flush spring to Fullscreen.
      let t = 0;
      for (let i = 0; i < 120 && frames.size; i++) {
        t += 16;
        const batch = [...frames.values()];
        frames.clear();
        await act(async () => {
          for (const cb of batch) cb(t);
        });
      }
      expect(layoutHeight()).toBe(1);
      expect(offsetY()).toBe('0%');

      await act(async () => useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Split));
      const layer = ui.host.querySelector<HTMLElement>('.tp-layer')!;
      expect(layer.getAttribute('data-animating')).toBe('true');
      expect(frames.size).toBeGreaterThan(0);

      // Mid-spring frames keep --tp-h === 1 while translating --tp-y negatively.
      let midFrames = 0;
      while (frames.size && midFrames < 3) {
        t += 16;
        const batch = [...frames.values()];
        frames.clear();
        await act(async () => {
          for (const cb of batch) cb(t);
        });
        if (frames.size) {
          midFrames++;
          expect(layoutHeight()).toBe(1);
          expect(parseFloat(offsetY())).toBeLessThan(0);
        }
      }
      expect(midFrames).toBeGreaterThan(0);

      // Run spring to completion: layout height commits to 0.5 and offset resets to 0%.
      for (let i = 0; i < 120 && frames.size; i++) {
        t += 16;
        const batch = [...frames.values()];
        frames.clear();
        await act(async () => {
          for (const cb of batch) cb(t);
        });
      }
      expect(frames.size).toBe(0);
      expect(layer.hasAttribute('data-animating')).toBe(false);
      expect(layoutHeight()).toBeCloseTo(0.5, 3);
      expect(offsetY()).toBe('0%');

      // Fullscreen -> Cli -> Split must NOT inherit stale heightRef=1 when reopening from folded.
      await act(async () => useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Fullscreen));
      for (let i = 0; i < 120 && frames.size; i++) {
        t += 16;
        const batch = [...frames.values()];
        frames.clear();
        await act(async () => {
          for (const cb of batch) cb(t);
        });
      }
      expect(layoutHeight()).toBe(1);

      await act(async () => useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Cli));
      for (let i = 0; i < 120 && frames.size; i++) {
        t += 16;
        const batch = [...frames.values()];
        frames.clear();
        await act(async () => {
          for (const cb of batch) cb(t);
        });
      }
      expect(fraction()).toBe(0);

      await act(async () => useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Split));
      expect(layer.getAttribute('data-animating')).toBe('true');
      expect(layoutHeight()).toBeCloseTo(0.5, 3);
      for (let i = 0; i < 120 && frames.size; i++) {
        t += 16;
        const batch = [...frames.values()];
        frames.clear();
        await act(async () => {
          for (const cb of batch) cb(t);
        });
        expect(layoutHeight()).toBeCloseTo(0.5, 3);
      }
      expect(layoutHeight()).toBeCloseTo(0.5, 3);
      expect(offsetY()).toBe('0%');

      // With reduced motion, mode changes commit immediately with zero rAF frames.
      mockReducedMotion(true);
      await act(async () => useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Fullscreen));
      expect(frames.size).toBe(0);
      expect(layer.hasAttribute('data-animating')).toBe(false);
      expect(layoutHeight()).toBe(1);
      expect(offsetY()).toBe('0%');
    });
  });

  it.each([true, false])('folds when blocked and only restores focus if visible (shown=%s)', async (shown) => {
    const mode = shown ? CurtainMode.Fullscreen : CurtainMode.Split;
    await mount(mode, pending, shown);
    pane.focus.mockClear();
    await act(async () => {
      pane.status('blocked');
      await settle();
    });
    expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]?.mode).toBe(CurtainMode.Cli);
    if (!shown) {
      expect(pane.focus).not.toHaveBeenCalled();
      return;
    }
    expect(ui.host.querySelector('.tp-curtain')).toBeNull();
    expect(ui.host.querySelector('[data-blocked-notice="true"]')).not.toBeNull();
    expect(pane.focus).toHaveBeenCalled();

    // Clicking the × dismiss button inside .tp-blocked-toast clears the notice locally even while still blocked.
    const dismissBtn = ui.host.querySelector<HTMLButtonElement>('.tp-blocked-toast [data-dismiss]')!;
    expect(dismissBtn).not.toBeNull();
    await act(async () => dismissBtn.click());
    expect(ui.host.querySelector('[data-blocked-notice="true"]')).toBeNull();
    expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]?.mode).toBe(CurtainMode.Cli);
  });
  describe('choosing the session', () => {
    const S3 = '01a2378b-d33e-7bc0-8a16-12a18d5e6e05';
    let calls: Array<{ url: string; method: string; body?: unknown }>;
    let chooseAnswer: unknown;

    beforeEach(() => {
      calls = [];
      chooseAnswer = { ok: true };
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (url.includes('/p/agents/candidates')) {
          return new Response(
            JSON.stringify({
              kind: 'codex',
              generation: 'g',
              candidates: [
                { id: S2, reason: 'start', cwd: '~/proj', modified: Date.now() - 60_000, title: 'Fix the login bug' },
                { id: S3, reason: 'active', cwd: '~/proj', modified: Date.now() - 5_000 },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/p/agents/choose')) return new Response(JSON.stringify(chooseAnswer), { status: 200 });
        return new Response('{}', { status: 404 });
      });
    });
    afterEach(() => vi.restoreAllMocks());

    const agentEvent = async (data: Record<string, unknown>) => {
      await act(async () => {
        pane.hub.event('m', 'agent', 't1', {
          agent: 'codex',
          agent_status: 'idle',
          agent_session: null,
          agent_session_source: null,
          agent_session_status: null,
          ...data,
        });
        await settle();
      });
    };

    const render = async () => {
      const fetchTail = vi.fn(pending);
      await mount(CurtainMode.Split, fetchTail);
      await act(settle);
      return fetchTail;
    };
    const rows = () => [...ui.host.querySelectorAll<HTMLButtonElement>('.tp-picker-row')];
    const click = async (el: Element | null) => {
      expect(el).not.toBeNull();
      await act(async () => {
        (el as HTMLElement).click();
        await settle();
      });
    };

    it('keeps legacy guesses ambiguous without fetching a transcript', async () => {
      await agentEvent({ agent_session_status: 'ambiguous' });
      const fetchTail = await render();
      await agentEvent({ agent_session: S1, agent_session_source: 'guess' });
      expect(ui.host.querySelector('[data-preview-state="ambiguous"]')).not.toBeNull();
      expect(fetchTail).not.toHaveBeenCalled();
    });
    it('offers the candidates of an ambiguous session and chooses one', async () => {
      await agentEvent({ agent_session_status: 'ambiguous' });
      const fetchTail = await render();
      expect(ui.host.querySelector('[data-preview-state="ambiguous"]')).not.toBeNull();
      expect(calls[0]).toMatchObject({ url: '/api/m/m/p/agents/candidates?terminal=t1', method: 'GET' });
      expect(rows().map((r) => r.dataset.session)).toEqual([S2, S3]);
      expect(rows()[0].textContent).toContain('Fix the login bug');
      expect(rows()[0].textContent).toContain('Started with this process');
      expect(rows()[0].textContent).toContain('~/proj');
      // Untitled: its short id, which tells sessions of the same minute apart.
      expect(rows()[1].textContent).toContain('Session 01a2378b…6e05');
      expect(ui.host.querySelector('[role="dialog"]')).toBeNull();
      await click(rows()[1]);
      expect(calls.at(-1)).toEqual({
        url: '/api/m/m/p/agents/choose',
        method: 'POST',
        body: { terminal: 't1', generation: 'g', session: S3 },
      });
      expect(fetchTail).not.toHaveBeenCalled();
      // The machine reports the choice: the transcript is read.
      await agentEvent({ agent_session: S3, agent_session_source: 'user' });
      expect(ui.host.querySelector('.tp-picker')).toBeNull();
      expect(fetchTail).toHaveBeenCalled();
      expect(ui.host.querySelector('.tp-session-chip')?.textContent).toContain('Chosen by you');
    });

    it.each(['start', 'text', 'recent', 'argv'])('requires a choice for a %s suggestion', async (source) => {
      await agentEvent({ agent_session: S2, agent_session_source: source });
      await render();
      expect(rows()[0].textContent).toContain('Suggested');
      expect(calls.some((c) => c.url.includes('/tail'))).toBe(false);
      await click(ui.host.querySelector('[data-choice="none"]'));
      expect(calls.at(-1)).toEqual({
        url: '/api/m/m/p/agents/choose',
        method: 'POST',
        body: { terminal: 't1', generation: 'g', session: '' },
      });
      // The machine reports it declined: a notice that offers the choice again.
      await agentEvent({ agent_session_status: 'declined' });
      expect(ui.host.querySelector('[data-preview-state="declined"]')).not.toBeNull();
      await click(ui.host.querySelector('[data-preview-state="declined"] button'));
      expect(ui.host.querySelector('[data-preview-state="choosing"]')).not.toBeNull();
    });

    it('says why a choice failed', async () => {
      chooseAnswer = { ok: false, code: 'gone' };
      await agentEvent({ agent_session_status: 'ambiguous' });
      await render();
      await click(rows()[0]);
      expect(ui.host.querySelector('.tp-picker-failure')?.textContent).toBe('The agent in this terminal has exited.');
    });

    it('marks the pane header button while the session is to be chosen', async () => {
      await agentEvent({ agent_session_status: 'ambiguous' });
      const headerAction = agentsPlugin.headerActions![0];
      const PreviewToggle = typeof headerAction === 'function' ? headerAction : headerAction.component;
      await ui.renderAsync(createElement(PreviewToggle, { m: 'm', terminal: 't1' } as never));
      const btn = ui.host.querySelector<HTMLButtonElement>('[data-agents-preview]')!;
      expect(btn.dataset.needsChoice).toBe('true');
      expect(tooltipText(btn)).toBe('Choose which Codex session this terminal runs');
      await agentEvent({ agent_session: S2, agent_session_source: 'fd' });
      expect(btn.dataset.needsChoice).toBeUndefined();
    });
  });

  it('wakes suspended curtain tailing immediately when terminal agent_status transitions to working and suspends again when done', async () => {
    const urls: string[] = [];
    const fetchTail = vi.fn((url: string, signal: AbortSignal) => {
      urls.push(url);

      if (url.includes('~0~b')) return Promise.resolve(tail(0, 5, [user]));
      if (!url.includes('wait=')) return Promise.resolve(tail(5, 6, [reply('Final answer', 1)]));
      return new Promise<never>((_, reject) =>
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }),
      );
    });
    await mount(CurtainMode.Split, fetchTail);
    for (let i = 0; i < 4; i++) await act(settle);

    // Initially idle: only ~0~b ran, no long-poll started.
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('~0~b');

    // Transition to working -> immediately starts wait=5000 live long-poll.
    await act(async () => {
      pane.status('working');
      await settle();
    });
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain('~5&wait=5000');

    // Transition to done -> aborts wait=5000 long-poll, runs one wait=0 catch-up, renders final text, and suspends!
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
    try {
      await act(async () => {
        pane.status('done');
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(urls).toHaveLength(3);
      expect(urls[2]).not.toContain('wait=');
      expect(ui.host.textContent).toContain('Final answer');
    } finally {
      vi.useRealTimers();
    }
  });
});
