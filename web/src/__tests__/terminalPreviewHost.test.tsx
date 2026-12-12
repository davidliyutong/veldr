// @vitest-environment jsdom
// The terminal preview on a client other than the desktop app
// (components/terminalPreview/host.ts): without the client's answers no
// curtain is drawn; with them, the curtain reads the client's records and
// routes, starts in the client's default form among the forms it offers,
// and a curtain that goes back folds only while its agent waits in the
// terminal (also when first drawn with the agent waiting) and leaves the
// terminal's keyboard alone where the client says so. No desktop store is
// imported here.
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setTerminalPreviewHost } from '../components/terminalPreview/host';
import { CurtainMode, previewKey, useTerminalPreviewState } from '../components/terminalPreview/state';
import { TerminalPreviewCurtain } from '../components/terminalPreview/TerminalPreviewCurtain';
import { registerPane } from '../state/panes';
import type { TerminalRecord } from '../term/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';

Object.defineProperty(window, 'matchMedia', {
  configurable: true,
  value: (q: string) => ({ matches: q === '(prefers-reduced-motion: reduce)', media: q, addEventListener() {}, removeEventListener() {} }),
});

let host: HTMLDivElement;
let root: Root;
let record: TerminalRecord | undefined;
const listeners = new Set<() => void>();
const setRecord = (r: TerminalRecord | undefined) => {
  record = r;
  for (const fn of listeners) fn();
};

const render = async () => {
  await act(async () => {
    root.render(createElement(TerminalPreviewCurtain, { m: 'm', terminal: 't1', focused: true, shown: true }));
  });
};

beforeEach(() => {
  useTerminalPreviewState.getState().resetAll();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  record = undefined;
  // Motion reduced, as the system's query above asks: the curtain snaps.
  document.documentElement.dataset.motion = 'reduced';
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete document.documentElement.dataset.motion;
});

describe('the terminal preview without a client’s answers', () => {
  it('draws no curtain', async () => {
    await render();
    expect(host.querySelector('.tp-layer')).toBeNull();
  });
});

describe('the terminal preview on a client’s answers', () => {
  const tails: Array<{ m: string; s: string; wait: number }> = [];
  const chosen: Array<[string, string, string]> = [];
  let focus: ReturnType<typeof vi.fn<() => void>>;
  let unreg: () => void;

  beforeEach(() => {
    tails.length = 0;
    chosen.length = 0;
    focus = vi.fn<() => void>();
    setTerminalPreviewHost({
      useRecord: () =>
        useSyncExternalStore(
          (fn) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
          () => record,
        ),
      record: () => record,
      useEnabled: (r) => !!r && (typeof r.agent_session === 'string' || typeof r.agent_session_status === 'string'),
      tail: (m, s, wait) => {
        tails.push({ m, s, wait });
        if (wait > 0) return new Promise(() => {});
        return Promise.resolve({
          tails: [
            {
              kind: 'claude',
              session: S1,
              file: 'f',
              first: 0,
              next: 1,
              events: [{ seq: 0, t: 'user', content: [{ type: 'text', text: 'Fix the flaky test' }] }],
            },
          ],
        });
      },
      candidates: () => Promise.resolve({ kind: 'claude', candidates: [{ id: S2, reason: 'start', title: 'Another session' }] }),
      choose: (m, terminal, session) => {
        chosen.push([m, terminal, session]);
        return Promise.resolve({ ok: true });
      },
      defaultMode: () => CurtainMode.Fullscreen,
      useModes: () => [CurtainMode.Cli, CurtainMode.Fullscreen],
      headerModes: false,
      focusTerminal: false,
      blockedFold: 'return',
    });
    unreg = registerPane('m', 't1', { focus, type() {}, paste() {}, send() {}, openFind() {}, screenText: () => '' });
  });
  afterEach(() => unreg());

  const claude = (extra: Partial<TerminalRecord> = {}): TerminalRecord =>
    ({ address: 't1', state: 'live', agent: 'claude', agent_status: 'idle', ...extra }) as TerminalRecord;
  const shown = () => host.querySelector('.tp-curtain')?.getAttribute('data-curtain-mode') ?? 'cli';

  it('starts in the client’s form, reads the transcript through its routes, and offers no split', async () => {
    setRecord(claude({ agent_session: S1, agent_session_source: 'pid' }));
    await render();
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    expect(shown()).toBe(CurtainMode.Fullscreen);
    expect(host.querySelector('[data-send-bar="true"]')).not.toBeNull();
    expect(tails[0]).toEqual({ m: 'm', s: `claude~${S1}~0~b`, wait: 0 });
    expect(host.textContent).toContain('Fix the flaky test');
    // The forms are the client's to switch: none in the header.
    expect(host.querySelector('.tp-bar .segmented')).toBeNull();
    // Nothing is stored until the user picks a form.
    expect(useTerminalPreviewState.getState().panes[previewKey('m', 't1')]).toBeUndefined();
  });

  it('folds while the agent waits, from the start too, then goes back without touching the keyboard', async () => {
    setRecord(claude({ agent_session: S1, agent_session_source: 'pid', agent_status: 'blocked' }));
    await render();
    expect(shown()).toBe(CurtainMode.Cli);
    expect(useTerminalPreviewState.getState().folded[previewKey('m', 't1')]).toBe(true);
    await act(async () => setRecord(claude({ agent_session: S1, agent_session_source: 'pid', agent_status: 'working' })));
    expect(shown()).toBe(CurtainMode.Fullscreen);
    await act(async () => setRecord(claude({ agent_session: S1, agent_session_source: 'pid', agent_status: 'blocked' })));
    expect(shown()).toBe(CurtainMode.Cli);
    // The user opens the preview while it waits: that holds.
    await act(async () => useTerminalPreviewState.getState().setMode('m', 't1', CurtainMode.Fullscreen));
    expect(shown()).toBe(CurtainMode.Fullscreen);
    expect(focus).not.toHaveBeenCalled();
  });

  it('chooses an ambiguous session through the client’s routes', async () => {
    setRecord(claude({ agent_session_status: 'ambiguous' }));
    await render();
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    const row = host.querySelector<HTMLButtonElement>(`.tp-picker-row[data-session="${S2}"]`)!;
    expect(row).not.toBeNull();
    await act(async () => row.click());
    expect(chosen).toEqual([['m', 't1', S2]]);
    expect(tails).toEqual([]);
  });
});
