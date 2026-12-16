// Both the desktop input checks and the agents overlay use the real
// terminal store and pane registration, including replacement leases.
import { vi } from 'vitest';
import { registerPane, type PaneHandle } from '@workspace/terminal/panes';
import { useTerminalPreviewState } from '@workspace/session-views/terminalPreview/state';
import { useSettings } from '../../core/settings';
import { FakeHub, settle } from '../fakeTerms';

/** Codex 0.172's question near a rate limit, in place of its composer:
 * Enter picks "Switch to …", selected. */
export const CODEX_RATE_LIMIT = [
  '› Fix the failing test',
  '',
  '• Done: the tests pass.',
  '',
  '  Approaching rate limits',
  '  Switch to gpt-5.1-codex-mini for lower credit usage?',
  '',
  '› 1. Switch to gpt-5.1-codex-mini  Uses fewer credits for upcoming turns',
  '  2. Keep current model',
  '  3. Keep current model (never show again)  Hide future rate limit reminders about switching models',
  '',
  '  Press enter to confirm or esc to go back',
].join('\n');

export async function previewPane(agent: string, session: string, source: string) {
  useTerminalPreviewState.getState().resetAll();
  useSettings.setState({ values: {} });
  const hub = new FakeHub();
  const identity = { agent, agent_session: session, agent_session_source: source };
  hub.machine('m', [FakeHub.term('t1', { cwd: '/work/proj', ...identity, agent_status: 'idle' })], {
    version: 2,
    workspaces: [{ id: 'w1', name: '', cwd: '/work/proj', tabs: [{ root: { terminal: 't1' }, focused: 't1' }], selected: 0 }],
    selected: 0,
  });
  hub.install().subscribe('m');
  await settle();
  const dec = new TextDecoder();
  const sent: string[] = [];
  const focus = vi.fn<() => void>();
  const screen = { text: '' };
  const handle: PaneHandle = {
    focus,
    type: (text) => sent.push(text),
    paste: (text) => sent.push(text),
    send: (bytes) => sent.push(dec.decode(bytes)),
    openFind: () => {},
    screenText: () => screen.text,
  };
  let unregister = registerPane('m', 't1', handle);
  return {
    hub,
    sent,
    focus,
    screen,
    status: (agent_status: string) => hub.event('m', 'agent', 't1', { ...identity, agent_status }),
    register(overrides?: Partial<PaneHandle>) {
      const release = unregister;
      unregister = registerPane('m', 't1', overrides ? { ...handle, ...overrides } : handle);
      release();
    },
    dispose() {
      unregister();
      useTerminalPreviewState.getState().resetAll();
    },
  };
}
