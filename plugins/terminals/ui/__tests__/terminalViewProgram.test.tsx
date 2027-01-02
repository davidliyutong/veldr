// @vitest-environment jsdom
//
// A terminal's view (plugins/terminals/ui/TerminalView.tsx) tells its pane the pid
// of the terminal's program from the machine's records while the terminal
// is live, and when it changes (onProgram), so that a pane whose program
// ended attaches again when the terminal core starts another at its
// address (vt/pane.ts setProgram, tested with the real pane in
// termPane.test.ts); the notice of the end goes when it does. The focused
// terminal shown takes the keyboard, also from a pane no longer on screen,
// since its focus marks the agent's finished turn seen. The pane is a
// stand-in that records what it is told.

import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeMenu, isItem, useMenu } from '@workspace/ui/contextMenu';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const { made } = vi.hoisted(() => ({
  made: [] as Array<{
    programs: Array<number | undefined>;
    focuses: number;
    shownCalls: boolean[];
    o: Record<string, (...a: unknown[]) => void>;
  }>,
}));
vi.mock('@workspace/terminal/vt/pane', () => ({
  TermPane: class {
    attached = false;
    programs: Array<number | undefined> = [];
    focuses = 0;
    shownCalls: boolean[] = [];
    o: Record<string, (...a: unknown[]) => void>;
    off: () => void;
    t: HTMLTextAreaElement;
    constructor(_h: HTMLElement, _c: HTMLCanvasElement, t: HTMLTextAreaElement, o: Record<string, (...a: unknown[]) => void>) {
      this.t = t;
      this.o = o;
      made.push(this);
      const onProgram = o.onProgram as unknown as (fn: (pid: number | undefined) => void) => () => void;
      this.off = onProgram((pid) => void this.programs.push(pid));
    }
    focus() {
      this.focuses++;
      this.t.focus();
    }
    canSend() {
      return this.attached;
    }
    setShown(shown: boolean) {
      this.shownCalls.push(shown);
    }
    setAppearance() {}
    type() {}
    paste() {}
    openFind() {}
    screenText() {
      return '';
    }
    scrollTo() {}
    dispose() {
      this.off();
    }
  },
}));

import { install as installTerminals } from '..';
import { TerminalTabIcon } from '../../../../renderer/src/terminal/programs';
import { TerminalView } from '@host/terminalView';
import { terminalRegistration } from '@host/terminalHooks';
import { terms } from '@host/terminals';
import { useStore } from '../../../../renderer/src/state/store';
import { FakeHub, settle } from '@test/hub';
import { mountResidents } from '../../../../renderer/src/plugin-host/platform/resident';

beforeAll(() => mountResidents(installTerminals));

let hub: FakeHub;
let host: HTMLDivElement;
let root: Root;
const flush = () => act(async () => void (await settle()));

beforeEach(async () => {
  made.length = 0;
  hub = new FakeHub();
  hub.machine('a', [FakeHub.term('t1', { pid: 200 })], {
    version: 2,
    workspaces: [{ id: 'w1', name: '', cwd: '/home/u', tabs: [{ root: { terminal: 't1' }, focused: 't1' }], selected: 0 }],
    selected: 0,
  });
  hub.install().subscribe('a');
  await settle();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(TerminalView, { m: 'a', terminal: 't1', focused: true, onActivate: () => {} })));
});

afterEach(async () => {
  await act(async () => root.unmount());
  closeMenu(false);
  vi.unstubAllGlobals();
  host.remove();
});

describe('a terminal’s view', () => {
  it('updates the registered tab icon when an agent starts and exits', async () => {
    const tab = { id: 't1', root: { terminal: 't1' }, focused: 't1' };
    await act(async () => root.render(createElement(TerminalTabIcon, { m: 'a', tab })));
    const icon = () => host.querySelector<HTMLElement>('.tab-kind.ai-logo');
    await act(async () => {
      hub.event('a', 'agent', 't1', { agent: 'kimi', agent_status: 'idle' });
      await settle();
    });
    expect(icon()?.style.color).toBe('var(--fg)');
    expect(icon()?.querySelector('svg')).toBeTruthy();
    await act(async () => {
      hub.event('a', 'agent', 't1', { agent: null, agent_status: null });
      await settle();
    });
    expect(icon()).toBeNull();
  });

  it('shows a replacement shell once per program and keeps the existing pane when dismissed', async () => {
    const notice = () => host.querySelector<HTMLElement>('[data-terminal-recovery]');
    expect(notice()).toBeNull();
    const restart = async (started: number) =>
      act(async () => {
        hub.event('a', 'restarted', 't1', FakeHub.term('t1', { pid: 200, created_ms: started, restored_shell: true }));
        await settle();
      });
    await restart(22);
    expect(notice()?.textContent).toContain('new shell');
    await act(async () => notice()!.querySelector<HTMLButtonElement>('[data-action="dismiss"]')!.click());
    expect(notice()).toBeNull();
    await restart(22);
    expect(notice()).toBeNull();
    await restart(31);
    expect(notice()).not.toBeNull();
    expect(made).toHaveLength(1);
  });

  it('tells its pane the program of the terminal while it is live, and takes the notice of its end away when it has another', async () => {
    expect(made).toHaveLength(1);
    const pane = made[0];
    expect(pane.programs).toEqual([200]);
    // The terminal core stops: the program ends, then its record says so.
    act(() => pane.o.onClosed('exited', 1));
    expect(host.querySelector('.term-ended')?.textContent).toBe('The program ended (exit code 1).');
    await act(async () => {
      hub.event('a', 'finished', 't1', { reason: 'server_stop' });
      await settle();
    });
    expect(pane.programs).toEqual([200, undefined]);
    // Started again: the kept terminal has a new shell at its address.
    await act(async () => {
      hub.event('a', 'restarted', 't1', FakeHub.term('t1', { pid: 201 }));
      await settle();
    });
    expect(pane.programs).toEqual([200, undefined, 201]);
    // The pane attaches again and says so.
    act(() => pane.o.onReopen());
    expect(host.querySelector('.term-ended')).toBeNull();
    // Other changes of the record tell it nothing new.
    await act(async () => {
      hub.event('a', 'title', 't1', { title: 'vim' });
      await settle();
    });
    expect(pane.programs).toEqual([200, undefined, 201]);
    expect(made).toHaveLength(1);
    // Gone, it is told nothing more.
    await act(async () => root.unmount());
    hub.event('a', 'restarted', 't1', FakeHub.term('t1', { pid: 202 }));
    await flush();
    expect(pane.programs).toEqual([200, undefined, 201]);
    root = createRoot(host);
  });

  it('waits for an explicit recovery choice and validates the native session id before typing', async () => {
    const pane = made[0] as unknown as { attached: boolean; type: ReturnType<typeof vi.fn> };
    pane.attached = true;
    pane.type = vi.fn();
    const resolve = vi.fn(async () => new Response(JSON.stringify({ ok: true })));
    vi.stubGlobal('fetch', resolve);
    await act(async () => {
      hub.event('a', 'agent', 't1', { agent: 'opencode', agent_session: 'ses_native987', agent_session_source: 'user' });
      await settle();
      await settle();
      hub.event('a', 'restarted', 't1', FakeHub.term('t1', { pid: 211, restored_shell: true }));
      await settle();
      await settle();
    });
    expect(pane.type).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    const button = host.querySelector<HTMLButtonElement>('[data-action="resume-last"]');
    expect(button).toBeTruthy();
    await act(async () => button!.click());
    await flush();
    await flush();
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(pane.type).toHaveBeenCalledWith('opencode --session ses_native987\r');
  });

  it.each(['choose-session', 'fresh-session'])('offers %s even if no prior session was confirmed', async (action) => {
    const pane = made[0] as unknown as { attached: boolean; type: ReturnType<typeof vi.fn> };
    pane.attached = true;
    pane.type = vi.fn();
    const id = '0b6f5c1e-8d3a-4c2b-9e1f-2a3b4c5d6e7f';
    const fetch = vi.fn(
      async (url: string) =>
        new Response(
          JSON.stringify(url.includes('/candidates?') ? { kind: 'codex', candidates: [{ id, title: 'Review' }] } : { ok: true }),
        ),
    );
    vi.stubGlobal('fetch', fetch);
    await act(async () => {
      hub.event('a', 'agent', 't1', { agent: 'codex', agent_session: id, agent_session_source: 'start' });
      await settle();
      await settle();
      hub.event('a', 'restarted', 't1', FakeHub.term('t1', { pid: 211, restored_shell: true }));
      await settle();
      await settle();
    });
    expect(host.querySelector('[data-action="resume-last"]')).toBeNull();
    const button = host.querySelector<HTMLButtonElement>(`[data-action="${action}"]`);
    await act(async () => button!.click());
    if (action === 'choose-session') {
      const item = useMenu.getState().menu?.entries.find(isItem);
      expect(item?.label).toBe('Review');
      await act(async () => item!.run!());
    }
    await flush();
    await flush();
    expect(fetch).toHaveBeenCalledTimes(action === 'choose-session' ? 2 : 0);
    expect(pane.type).toHaveBeenCalledWith(action === 'choose-session' ? `codex resume ${id}\r` : 'codex\r');
  });

  it('delivers the fresh-session command via terminal connection when TerminalView unmounts during mutateReported, and toasts if attach fails', async () => {
    const pane = made[0] as unknown as { attached: boolean; type: ReturnType<typeof vi.fn> };
    pane.attached = true;
    pane.type = vi.fn();
    useStore.setState({ toasts: [] });
    await act(async () => {
      hub.event('a', 'agent', 't1', { agent: 'codex' });
      await settle();
      await settle();
      hub.event('a', 'restarted', 't1', FakeHub.term('t1', { pid: 211, restored_shell: true }));
      await settle();
      await settle();
    });

    const attachSpy = vi.spyOn(terms.connection, 'attach');
    const writeSpy = vi.spyOn(terms.connection, 'write');
    const detachSpy = vi.spyOn(terms.connection, 'detach');

    // Pause layout write, trigger New session, then unmount TerminalView before doc.set commits.
    const writing = hub.holdLayoutWrite();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-action="fresh-session"]')!.click());
    const commit = await writing;
    await act(async () => root.unmount());
    root = createRoot(host);

    await act(async () => commit());
    await vi.waitFor(() => expect(writeSpy).toHaveBeenCalledTimes(1));
    expect(pane.type).not.toHaveBeenCalled();
    expect(attachSpy).toHaveBeenCalledWith(expect.objectContaining({ machine: 'a', terminal: 't1', observe: false }), expect.any(Object));
    expect(new TextDecoder().decode(writeSpy.mock.calls[0]![1])).toBe('codex\r');
    expect(detachSpy).toHaveBeenCalledWith(writeSpy.mock.calls[0]![0]);

    // If attach fails after unmount, surface a clear error toast instead of silently dropping.
    attachSpy.mockRejectedValueOnce(new Error('unavailable'));
    await act(async () => {
      hub.event('a', 'agent', 't1', { agent: 'codex' });
      await settle();
      await settle();
      hub.event('a', 'restarted', 't1', FakeHub.term('t1', { pid: 212, restored_shell: true }));
      await settle();
      await settle();
      root.render(createElement(TerminalView, { m: 'a', terminal: 't1', focused: true, onActivate: () => {} }));
    });
    const pane2 = made.at(-1) as unknown as { attached: boolean; type: ReturnType<typeof vi.fn> };
    pane2.attached = true;
    pane2.type = vi.fn();
    const writing2 = hub.holdLayoutWrite();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-action="fresh-session"]')!.click());
    const commit2 = await writing2;
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => commit2());
    await vi.waitFor(() => expect(useStore.getState().toasts.at(-1)).toMatchObject({ kind: 'error' }));
  });

  it('retries resumeAgent automatically when shell startup foreground returns to the shell prompt', async () => {
    const pane = made[0] as unknown as {
      attached: boolean;
      type: ReturnType<typeof vi.fn>;
    };
    const session = '0b6f5c1e-8d3a-4c2b-9e1f-2a3b4c5d6e7f';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true }))),
    );
    pane.attached = true;
    const typed: string[] = [];
    pane.type = vi.fn((text: string) => void typed.push(text));

    // Shell is still running a startup child process (pid 201 !== shell pid 200).
    await act(async () => {
      hub.event('a', 'foreground', 't1', { pid: 201, name: 'git', argv: ['git'], cwd: '/home/u' });
      const fm = hub.machines.get('a')!;
      fm.layout = {
        version: 2,
        workspaces: [
          {
            id: 'w1',
            name: '',
            cwd: '/home/u',
            tabs: [{ root: { terminal: 't1', resume: 'claude', resumeFor: '200/1', session }, focused: 't1' }],
            selected: 0,
          },
        ],
        selected: 0,
      };
      fm.version++;
      hub.event('a', 'doc', '', { name: 'layout', version: fm.version });
      await settle();
      await settle();
    });
    // Must not type into the running startup command.
    expect(typed).toEqual([]);

    // Startup command exits and foreground returns to the shell itself (pid 200).
    await act(async () => {
      hub.event('a', 'foreground', 't1', { pid: 200, name: 'zsh', argv: ['zsh'], cwd: '/home/u' });
      await settle();
      await settle();
    });
    await flush();
    await flush();
    expect(typed).toEqual([`claude --resume ${session}\r`]);
  });

  it('syncs setShown(false) when mounted hidden or switching terminals while hidden, and calls setShown(true) when shown', async () => {
    const hiddenHost = document.createElement('div');
    document.body.append(hiddenHost);
    const hiddenRoot = createRoot(hiddenHost);
    try {
      const before = made.length;
      await act(async () =>
        hiddenRoot.render(createElement(TerminalView, { m: 'a', terminal: 't1', focused: false, shown: false, onActivate: () => {} })),
      );
      expect(made).toHaveLength(before + 1);
      const pane1 = made[before];
      expect(pane1.shownCalls).toEqual([false]);

      await act(async () =>
        hiddenRoot.render(createElement(TerminalView, { m: 'a', terminal: 't1', focused: false, shown: true, onActivate: () => {} })),
      );
      expect(pane1.shownCalls).toEqual([false, true]);

      // Switching (m, terminal) while hidden creates a new pane and immediately marks it hidden.
      await act(async () =>
        hiddenRoot.render(createElement(TerminalView, { m: 'a', terminal: 't2', focused: false, shown: false, onActivate: () => {} })),
      );
      expect(made).toHaveLength(before + 2);
      const pane2 = made[before + 1];
      expect(pane2.shownCalls).toEqual([false]);

      await act(async () =>
        hiddenRoot.render(createElement(TerminalView, { m: 'a', terminal: 't2', focused: false, shown: true, onActivate: () => {} })),
      );
      expect(pane2.shownCalls).toEqual([false, true]);
    } finally {
      await act(async () => hiddenRoot.unmount());
      hiddenHost.remove();
    }
  });
});

describe('the keyboard', () => {
  const show = (focused: boolean, shown = true) =>
    act(async () => root.render(createElement(TerminalView, { m: 'a', terminal: 't1', focused, shown, onActivate: () => {} })));
  const input = () => host.querySelector<HTMLTextAreaElement>('.term-input')!;

  it('keeps the dictation registration across focus changes and retires it when hidden', async () => {
    const registration = () => terminalRegistration('a\0t1');
    const original = registration();
    expect(original).toBeDefined();
    await show(false);
    expect(registration()).toBe(original);
    await show(true);
    expect(registration()).toBe(original);
    await show(true, false);
    expect(registration()).toBeUndefined();
    await show(true);
    expect(registration()).toBeDefined();
    expect(registration()).not.toBe(original);
  });

  it('goes to the focused terminal shown from a field of a pane no longer on screen, and stays in a field on screen', async () => {
    const pane = made[0];
    // A field of another tab's pane, kept hidden while this tab is shown.
    const kept = document.createElement('div');
    kept.className = 'pane kept';
    const hiddenField = document.createElement('textarea');
    kept.append(hiddenField);
    // A field on screen outside the panes (a sidebar's search).
    const field = document.createElement('input');
    document.body.append(kept, field);
    try {
      await show(false);
      hiddenField.focus();
      const before = pane.focuses;
      await show(true);
      expect(pane.focuses).toBe(before + 1);
      expect(document.activeElement).toBe(input());

      await show(false);
      field.focus();
      await show(true);
      expect(pane.focuses).toBe(before + 1);
      expect(document.activeElement).toBe(field);
    } finally {
      kept.remove();
      field.remove();
    }
  });
});
