// @vitest-environment jsdom
//
// The chat plugin's section of its Settings page (plugins/chat/SettingsExtra.tsx):
// in the user's scope the machines whose chat host runs, with their sessions
// (open, stop, stop the host after a confirmation when chats run), the
// others folded into one line; in a machine's scope that machine's host and
// its trusted folders (surviving refresh via POST fallback, revoked one by
// one, read-only pages starting nothing).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../../../lib/conn', () => ({ conn: { setTheme: () => {}, retry: vi.fn() } }));

import { t } from '../../../i18n';
import type { MachineState } from '../../../lib/machine';
import { chatPlugin } from '..';
import type { ChatHostOverview } from '../protocol';
import { ChatSettingsExtra } from '../SettingsExtra';
import { resetChats } from '../state';
import { useDialog } from '../../../dialog';
import { useStore } from '../../../state/store';
import * as L from '../../../workbench/layout';
import { HOLD_MS } from '../../../ui/HoldButton';
import { FakeHub, settle } from '../../../__tests__/fakeTerms';
import { withPlugins } from '../../../__tests__/fixtures';
import { tooltipText } from '../../../__tests__/tooltipText';

const A = 'c00000000000000a1';
const B = 'c00000000000000b2';

type Call = { method: string; url: string };
let calls: Call[];
let answers: Record<string, () => Response | Promise<Response>>;
let hub: FakeHub;
let host: HTMLDivElement;
let root: Root;

const q = <E extends Element = HTMLElement>(sel: string) => host.querySelector<E>(sel as never) as E | null;
const qa = <E extends Element = HTMLElement>(sel: string) => Array.from(host.querySelectorAll<E>(sel as never)) as E[];

function routeOf(url: string, method: string) {
  const u = new URL(url, 'http://x');
  return `${method} ${u.pathname}`;
}

withPlugins([chatPlugin]);

beforeEach(async () => {
  calls = [];
  answers = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ method, url: String(url) });
      const a = answers[routeOf(String(url), method)];
      return a ? a() : new Response('{}', { status: 200 });
    }),
  );
  resetChats();
  hub = new FakeHub();
  hub.machine('m1', [FakeHub.term('t1')], {
    version: 2,
    workspaces: [{ id: 'w1w1w1w1', name: 'one', cwd: '/w', tabs: [{ root: { terminal: 't1' }, focused: 't1' }], selected: 0 }],
    selected: 0,
  });
  hub.install();
  const s = useStore.getState();
  s.setViewOnly(false);
  s.setMachines([
    { id: 'm1', label: 'box-1', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState,
    { id: 'm2', label: 'box-2', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState,
  ]);
  s.selectMachine('m1');
  s.openSettings({ page: 'chat' });
  hub.model.subscribe('m1');
  await settle();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useStore.getState().openSettings(false);
  resetChats();
  vi.unstubAllGlobals();
});

const renderPanel = async (viewOnly = false, machine?: string) => {
  await act(async () => root.render(createElement(ChatSettingsExtra, { viewOnly, machine })));
  await act(async () => void (await settle()));
};

/** Answers the confirmation shown (confirmDialog). */
const answer = async (ok: boolean) => {
  const req = useDialog.getState().current;
  expect(req?.kind).toBe('confirm');
  await act(async () => {
    useDialog.setState({ current: undefined });
    if (req?.kind === 'confirm') req.resolve(ok);
  });
  await act(settle);
};

const hostOf = (machine: string, over: Partial<ChatHostOverview> = {}): ChatHostOverview => ({
  machine,
  label: machine === 'm1' ? 'box-1' : 'box-2',
  machineStatus: 'ready',
  running: false,
  status: 'stopped',
  totalChats: 0,
  sessions: [],
  ...over,
});

const trustedRows = () => qa('[data-chat-trusted] [data-cwd]').map((r) => r.dataset.cwd);

describe('the chat section of Settings', () => {
  it('shows running hosts with their sessions, folds the others, stops sessions and hosts', async () => {
    let hostsPayload: { hosts: ChatHostOverview[] } = {
      hosts: [
        hostOf('m1', {
          running: true,
          status: 'running',
          pid: 4321,
          version: '1.2.3',
          liveAgents: 1,
          totalChats: 2,
          totalBytes: 2048,
          conns: 2,
          watchers: 1,
          startedAt: '2026-11-22T09:00:00Z',
          sessions: [
            {
              chat: A,
              kind: 'claude',
              title: 'Refactor auth',
              cwd: '/srv/app',
              sessionId: '00000000-0000-0000-0000-000000000001',
              state: 'working',
              status: 'working',
              pid: 9901,
              updated: '2026-11-22T09:05:00Z',
              bytes: 1024,
            },
            {
              chat: B,
              kind: 'codex',
              title: 'Closed task',
              cwd: '/srv/lib',
              sessionId: '',
              state: 'closed',
              status: 'idle',
              updated: '2026-11-22T08:00:00Z',
              bytes: 512,
            },
          ],
        }),
        hostOf('m2'),
      ],
    };
    answers['GET /api/p/chat/hosts'] = () => new Response(JSON.stringify(hostsPayload), { status: 200 });

    await renderPanel();

    // The running host is a card; the stopped one is folded with its state.
    const cards = qa('[data-chat-hosts] .ui-card');
    expect(cards.map((c) => c.dataset.host)).toEqual(['m1']);
    expect(cards[0].textContent).toContain('box-1');
    expect(cards[0].querySelector('.ui-badge')?.className).toContain('tone-success');
    expect(cards[0].textContent).toContain('PID 4321');
    const idle = q('.chat-idle-hosts [data-host="m2"]')!;
    expect(idle.textContent).toContain(t('chat.manage.hostStatus.stopped'));
    expect(idle.querySelector('.ui-badge')?.className).toContain('tone-neutral');
    expect(idle.textContent).not.toContain(t('chat.manage.totalChats', { n: 0 }));

    const sessions = qa('[data-host="m1"] [data-chat]');
    expect(sessions).toHaveLength(2);
    expect(sessions[0].textContent).toContain('Refactor auth');
    expect(sessions[0].textContent).toContain('PID 9901');
    expect(sessions[0].textContent).toContain(t('chat.manage.stopSession'));
    expect(sessions[1].textContent).not.toContain(t('chat.manage.stopSession'));

    // Stopping a session whose agent works is held; a click that cannot be
    // held asks, and cancelling stops nothing.
    const stopBtn = () => qa('[data-host="m1"] [data-chat]')[0]!.querySelector<HTMLButtonElement>('button.ui-hold')!;
    expect(tooltipText(stopBtn())).toBe(t('chat.manage.stopSessionHold', { agent: 'Claude Code' }));
    await act(async () => stopBtn().click());
    await answer(false);
    expect(calls.some((c) => c.url.includes('/p/chat/close'))).toBe(false);
    // Held for the hold's time, it stops.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => void stopBtn().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 })));
      await act(async () => void (await vi.advanceTimersByTimeAsync(HOLD_MS + 10)));
    } finally {
      vi.useRealTimers();
    }
    await act(settle);
    expect(calls.some((c) => c.method === 'POST' && c.url === `/api/m/m1/p/chat/close?chat=${A}`)).toBe(true);

    // Stopping a host with a running chat asks first; cancelling stops nothing.
    await act(async () => q<HTMLButtonElement>('.chat-host-stop')!.click());
    await answer(false);
    expect(calls.some((c) => c.url.endsWith('/host/stop'))).toBe(false);

    // A refused stop says why.
    answers['POST /api/m/m1/p/chat/host/stop'] = () => new Response(JSON.stringify({ error: 'busy' }), { status: 409 });
    await act(async () => q<HTMLButtonElement>('.chat-host-stop')!.click());
    await answer(true);
    expect(q('[data-chat-hosts] .ui-error')?.textContent).toContain(t('chat.reason.busy'));

    // A stopped host joins the folded ones.
    answers['POST /api/m/m1/p/chat/host/stop'] = () => {
      hostsPayload = { hosts: [hostOf('m1'), hostsPayload.hosts[1]] };
      return new Response('{}', { status: 200 });
    };
    await act(async () => q<HTMLButtonElement>('.chat-host-stop')!.click());
    await answer(true);
    expect(qa('[data-chat-hosts] .ui-card')).toHaveLength(0);
    expect(q('.chat-idle-hosts [data-host="m1"]')?.dataset.status).toBe('stopped');

    // Refresh says how it went; open a chat from a running host.
    hostsPayload = {
      hosts: [
        hostOf('m1', {
          running: true,
          status: 'running',
          sessions: [
            {
              chat: A,
              kind: 'claude',
              title: 'Refactor auth',
              cwd: '/srv/app',
              sessionId: '',
              state: 'idle',
              status: 'idle',
              updated: '2026-11-22T09:05:00Z',
              bytes: 1024,
            },
          ],
        }),
      ],
    };
    await act(async () => q<HTMLButtonElement>('[data-chat-hosts] .ui-refresh button')!.click());
    await act(settle);
    expect(q('[data-chat-hosts] .ui-refresh-status')?.textContent).toBe(t('ui.updatedAgo', { when: t('ui.justNow') }));
    await act(async () => q<HTMLButtonElement>(`[aria-label="${t('chat.manage.openChat')}"]`)!.click());
    await act(settle);
    expect(useStore.getState().settingsTab?.active).toBe(false);
    const ws = hub.layout('m1')!.workspaces[0];
    expect(ws.tabs).toHaveLength(2);
    expect((ws.tabs[1].root as L.PluginLeaf).view).toMatchObject({ plugin: 'chat', kind: 'chat', chat: A, agent: 'claude' });
  });

  it("manages trusted folders on a machine's page, not in the user's", async () => {
    answers['GET /api/p/chat/hosts'] = () => new Response(JSON.stringify({ hosts: [] }), { status: 200 });
    await renderPanel();
    expect(q('[data-chat-trusted]')).toBeNull();
    await act(async () => q<HTMLButtonElement>('.chat-manage button:not(.icon):not(.ui-icon-button)')!.click());
    expect(useStore.getState().settingsTab?.view).toMatchObject({ machine: 'm1', page: 'chat' });
  });

  it('lists persisted trusted folders across refresh (falling back to POST) and revokes trust per folder', async () => {
    answers['GET /api/p/chat/hosts'] = () => new Response(JSON.stringify({ hosts: [hostOf('m1')] }), { status: 200 });
    // Host not running: GET returns 409 not_running, POST starts the host and returns the persisted list.
    answers['GET /api/m/m1/p/chat/trusted'] = () => new Response(JSON.stringify({ error: 'not_running' }), { status: 409 });
    let folders = [
      { cwd: '/srv/project-a', at: '2026-11-22T09:00:00Z' },
      { cwd: '/srv/project-b', at: '2026-11-22T09:10:00Z' },
    ];
    answers['POST /api/m/m1/p/chat/trusted'] = () => new Response(JSON.stringify({ trusted: folders }), { status: 200 });
    answers['POST /api/m/m1/p/chat/untrust'] = () => {
      folders = folders.filter((f) => f.cwd !== '/srv/project-a');
      return new Response('{}', { status: 200 });
    };

    await renderPanel(false, 'm1');

    // This machine's host only, said not running rather than counted.
    expect(q('[data-chat-hosts] [data-host="m1"]')?.textContent).toContain(t('chat.manage.hostNotStarted'));
    expect(calls.map((c) => `${c.method} ${new URL(c.url, 'http://x').pathname}`)).toContain('POST /api/m/m1/p/chat/trusted');
    expect(trustedRows()).toEqual(['/srv/project-a', '/srv/project-b']);

    await act(async () => q<HTMLButtonElement>('[data-cwd="/srv/project-a"] button')!.click());
    await act(settle);
    expect(calls.some((c) => c.method === 'POST' && c.url === `/api/m/m1/p/chat/untrust?cwd=${encodeURIComponent('/srv/project-a')}`)).toBe(
      true,
    );
    expect(trustedRows()).toEqual(['/srv/project-b']);

    // Undo trusts it again.
    answers['POST /api/m/m1/p/chat/trust'] = () => {
      folders = [{ cwd: '/srv/project-a', at: '2026-11-22T11:00:00Z' }, ...folders];
      return new Response('{}', { status: 200 });
    };
    const toast = useStore.getState().toasts.at(-1)!;
    expect(toast.msg).toBe(t('chat.manage.revoked', { cwd: '/srv/project-a' }));
    expect(toast.action?.label).toBe(t('ui.undo'));
    await act(async () => toast.action!.run());
    await act(settle);
    expect(calls.some((c) => c.method === 'POST' && c.url === `/api/m/m1/p/chat/trust?cwd=${encodeURIComponent('/srv/project-a')}`)).toBe(
      true,
    );
    expect(trustedRows()).toEqual(['/srv/project-a', '/srv/project-b']);

    // Another machine's page shows its own.
    answers['GET /api/m/m2/p/chat/trusted'] = () =>
      new Response(JSON.stringify({ trusted: [{ cwd: '/opt/other', at: '2026-11-22T10:00:00Z' }] }), { status: 200 });
    await renderPanel(false, 'm2');
    expect(trustedRows()).toEqual(['/opt/other']);
  });

  it('does not start a host or show mutating controls when view only', async () => {
    answers['GET /api/p/chat/hosts'] = () =>
      new Response(
        JSON.stringify({
          hosts: [
            hostOf('m1', {
              running: true,
              status: 'running',
              totalChats: 1,
              sessions: [
                {
                  chat: A,
                  kind: 'claude',
                  title: 'S',
                  cwd: '/w',
                  sessionId: '',
                  state: 'working',
                  status: 'working',
                  updated: '',
                  bytes: 10,
                },
              ],
            }),
          ],
        }),
        { status: 200 },
      );
    answers['GET /api/m/m1/p/chat/trusted'] = () => new Response(JSON.stringify({ error: 'not_running' }), { status: 409 });

    await renderPanel(true);
    expect(q('.chat-host-stop')).toBeNull();
    expect(qa('[data-chat] button').map((b) => b.getAttribute('aria-label'))).toEqual([t('chat.manage.openChat')]);

    await renderPanel(true, 'm1');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    expect(q('[data-chat-trusted]')?.textContent).toContain(t('chat.manage.hostNotRunning'));
  });

  it("clears another machine's rows while loading and ignores answers that come too late", async () => {
    answers['GET /api/p/chat/hosts'] = () => new Response(JSON.stringify({ hosts: [] }), { status: 200 });

    let resolveM1: ((r: Response) => void) | undefined;
    let m1Calls = 0;
    answers['GET /api/m/m1/p/chat/trusted'] = () => {
      m1Calls += 1;
      if (m1Calls === 1) {
        return new Response(JSON.stringify({ trusted: [{ cwd: '/srv/m1-initial', at: '2026-11-22T09:00:00Z' }] }), { status: 200 });
      }
      return new Promise<Response>((resolve) => {
        resolveM1 = resolve;
      });
    };
    let resolveM2: ((r: Response) => void) | undefined;
    answers['GET /api/m/m2/p/chat/trusted'] = () =>
      new Promise<Response>((resolve) => {
        resolveM2 = resolve;
      });

    await renderPanel(false, 'm1');
    expect(trustedRows()).toEqual(['/srv/m1-initial']);

    // Another machine: m1's rows go while m2's are still coming.
    await renderPanel(false, 'm2');
    expect(trustedRows()).toEqual([]);
    expect(q('[data-chat-trusted] .ui-loading')).not.toBeNull();

    await act(async () => {
      resolveM2!(new Response(JSON.stringify({ trusted: [{ cwd: '/opt/m2-active', at: '2026-11-22T10:00:00Z' }] }), { status: 200 }));
    });
    await act(settle);
    expect(trustedRows()).toEqual(['/opt/m2-active']);

    // Back to m1 (kept pending), then m2 again; m1's late answer does not land.
    await renderPanel(false, 'm1');
    expect(trustedRows()).toEqual([]);
    answers['GET /api/m/m2/p/chat/trusted'] = () =>
      new Response(JSON.stringify({ trusted: [{ cwd: '/opt/m2-fresh', at: '2026-11-22T11:00:00Z' }] }), { status: 200 });
    await renderPanel(false, 'm2');
    expect(trustedRows()).toEqual(['/opt/m2-fresh']);
    await act(async () => {
      resolveM1!(new Response(JSON.stringify({ trusted: [{ cwd: '/srv/m1-stale', at: '2026-11-22T12:00:00Z' }] }), { status: 200 }));
    });
    await act(settle);
    expect(trustedRows()).toEqual(['/opt/m2-fresh']);
  });
});
