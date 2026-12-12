// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { en as collabEn } from '../plugins/collab/i18n/en';
import { zhCN as collabZhCN } from '../plugins/collab/i18n/zh-CN';
import { CollabError, collabErrorText, collabMessage, loadCollab, saveManagedConfig, useCollab } from '../plugins/collab/api';
import { actionText, CollabOverlays, reasonText } from '../plugins/collab/Approvals';
import { CollabPanel } from '../plugins/collab/CollabPanel';
import { inPanel } from './inPanel';
import { duration } from '../ui/time';
import { locale, t } from '../i18n';
import { filesPlugin } from '../plugins/files';
import { useRevealable } from '../plugins/files/ops';
import { definePlugins } from '../plugins/registry';
import { useAccess } from '../access';
import { useStore } from '../state/store';
import { useTerms } from '../state/terms';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** A message as the hub tells it: queued for sess_1 by sess_0. */
const MESSAGE = {
  chainId: 'chain_1',
  fromSessionId: 'sess_0',
  toSessionId: 'sess_1',
  subject: '',
  body: '',
  bodyBytes: 0,
  priority: 'normal',
  awaitsReply: false,
  status: 'queued',
  createdAt: 1,
};

const EMPTY_SNAPSHOT = {
  hubId: 'hub_1',
  workspaces: [],
  sessions: [],
  approvals: [],
  questions: [],
  configReleases: [],
  nodeActivations: [],
};

/** The hub's local machine and an ssh one, the ssh one shown. */
const MACHINES = {
  local: { id: 'local', label: 'Studio', kind: 'local', status: 'ready', info: { os: 'darwin', home: '/Users/me', hostname: 'studio' } },
  gpu: { id: 'gpu', label: 'GPU Box', kind: 'ssh', target: 'gpu-host', status: 'ready', info: { os: 'linux', home: '/home/me' } },
};

/** Opens the picker of a form's field and returns its rows' texts. */
async function openPicker(field: string): Promise<string[]> {
  await act(async () => {
    document.querySelector<HTMLButtonElement>(`[data-field="${field}"] .picker-button`)!.click();
  });
  return [...document.querySelectorAll<HTMLElement>('.picker-row')].map((r) => r.textContent ?? '');
}

async function chooseRow(text: string) {
  const row = [...document.querySelectorAll<HTMLElement>('.picker-row')].find((r) => r.textContent?.startsWith(text));
  await act(async () => {
    row!.click();
  });
}

async function typeQuery(q: string) {
  const search = document.querySelector<HTMLInputElement>('.picker-search')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, q);
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const pickerText = (field: string) => document.querySelector(`[data-field="${field}"] .picker-button`)?.textContent;

describe('collab web plugin', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    // What the panel keeps between showings (its tab, filters) starts afresh.
    localStorage.clear();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    useStore.setState({ connected: true, viewOnly: false, machines: { local: { id: 'local', label: 'Local', status: 'ready' } as never } });
    useCollab.setState({
      hubId: 'hub_1',
      loading: false,
      error: '',
      workspaces: [],
      sessions: [],
      approvals: {},
      questions: {},
      notifications: [],
      messagesBySession: {},
      configWorking: null,
      configReleases: [],
      nodeActivations: [],
      pendingConfirmation: null,
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    useTerms.setState({ machines: {} });
    useRevealable.setState({}, true);
    useAccess.setState({ capabilities: null });
  });

  it('has complete English and Chinese i18n keys with no empty values', () => {
    const enKeys = Object.keys(collabEn).sort();
    const zhKeys = Object.keys(collabZhCN).sort();
    expect(zhKeys).toEqual(enKeys);
    for (const k of enKeys) {
      expect(collabEn[k as keyof typeof collabEn].trim().length).toBeGreaterThan(0);
      expect(collabZhCN[k as keyof typeof collabZhCN].trim().length).toBeGreaterThan(0);
    }
  });

  it('renders live approval, ask_user, and notification overlays and removes cancelled ones when MCP disables', async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (url === '/api/p/collab') {
          return jsonResponse({
            hubId: 'hub_1',
            workspaces: [],
            sessions: [],
            approvals: [],
            questions: [],
            configReleases: [],
            nodeActivations: [],
          });
        }
        if (url === '/api/p/collab/config') return jsonResponse({ releases: [], activations: [], files: [] });
        return jsonResponse({ ok: true });
      }),
    );

    await act(async () => {
      root.render(createElement(CollabOverlays));
    });

    // Receive live approval, question, and notification pushes over /ws.
    act(() => {
      collabMessage('local', {
        kind: 'approval_created',
        approval: {
          id: 'appr_1',
          hubId: 'hub_1',
          nodeId: 'local',
          workspaceId: 'ws1',
          workspaceKey: 'hub_1/local/ws1',
          agentSessionId: 'sess_1',
          objectId: 't_user',
          objectKind: 'terminal',
          action: 'close_terminal',
          reason: 'close_user_terminal',
          detail: {},
          status: 'pending',
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        },
      });
      collabMessage('local', {
        kind: 'question_created',
        question: {
          id: 'q_1',
          hubId: 'hub_1',
          nodeId: 'local',
          workspaceId: 'ws1',
          workspaceKey: 'hub_1/local/ws1',
          agentSessionId: 'sess_1',
          question: 'Run migrations?',
          options: ['Yes', 'No'],
          status: 'pending',
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        },
      });
      collabMessage('local', {
        kind: 'notify',
        notification: {
          id: 'n_1',
          sessionId: 'sess_1',
          nodeId: 'local',
          workspaceId: 'ws1',
          title: 'Tests passed',
          body: 'All green',
          level: 'info',
          createdAt: Date.now(),
        },
      });
    });

    expect(document.body.querySelector('[data-approval="appr_1"]')).not.toBeNull();
    expect(document.body.querySelector('[data-question="q_1"]')).not.toBeNull();
    expect(document.body.querySelector('[data-notification="n_1"]')).not.toBeNull();

    // Approve button calls POST /api/p/collab/approvals/appr_1 and clears card.
    const approveBtn = document.body.querySelector('[data-approval="appr_1"] [data-decision="approve"]') as HTMLButtonElement;
    await act(async () => {
      approveBtn.click();
    });
    expect(calls.some((c) => c.url === '/api/p/collab/approvals/appr_1' && (c.body as { decision: string }).decision === 'approve')).toBe(
      true,
    );
    expect(document.body.querySelector('[data-approval="appr_1"]')).toBeNull();

    // Disabling workspace MCP via /ws cancels pending question immediately.
    act(() => {
      collabMessage('local', {
        kind: 'workspace',
        workspace: {
          hubId: 'hub_1',
          nodeId: 'local',
          workspaceId: 'ws1',
          workspaceKey: 'hub_1/local/ws1',
          mcpEnabled: false,
          managedConfigEnabled: false,
          explicit: true,
          updatedAt: Date.now(),
        },
        cancelledApprovals: [],
        cancelledQuestions: ['q_1'],
      });
    });
    expect(document.body.querySelector('[data-question="q_1"]')).toBeNull();
  });

  it('supports workspace toggles, turning auto-wake off, the messages viewer, and executable MCP publisher confirmation', async () => {
    useAccess.setState({ loaded: true, rev: 1, capabilities: { canAdmin: true } as never });
    const working = { files: [{ path: 'mcp/tool.json', state: 'added' }], removed: [], problems: [], dirty: true };
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url, method: init?.method, body });
        if (url === '/api/p/collab') {
          return jsonResponse({
            hubId: 'hub_1',
            workspaces: [
              {
                hubId: 'hub_1',
                nodeId: 'local',
                workspaceId: 'ws1',
                workspaceKey: 'hub_1/local/ws1',
                mcpEnabled: false,
                managedConfigEnabled: false,
                explicit: true,
                updatedAt: 1,
              },
            ],
            sessions: [
              {
                sessionId: 'sess_1',
                hubId: 'hub_1',
                nodeId: 'local',
                workspaceId: 'ws1',
                workspaceKey: 'hub_1/local/ws1',
                agentKind: 'claude',
                cwd: '/repo',
                status: 'idle',
                wakeEnabled: true,
                createdAt: 1,
                updatedAt: 1,
              },
            ],
            approvals: [],
            questions: [],
            configReleases: [],
            nodeActivations: [],
          });
        }
        if (url === '/api/p/collab/config') {
          return jsonResponse({
            releases: [],
            activations: [],
            working,
          });
        }
        if (url === '/api/p/collab/workspaces/local/ws1') {
          return jsonResponse({
            workspace: {
              hubId: 'hub_1',
              nodeId: 'local',
              workspaceId: 'ws1',
              workspaceKey: 'hub_1/local/ws1',
              mcpEnabled: true,
              managedConfigEnabled: false,
              explicit: true,
              updatedAt: 2,
            },
            cancelledApprovals: [],
            cancelledQuestions: [],
          });
        }
        if (url === '/api/p/collab/sessions/sess_1/wake') {
          return jsonResponse({
            session: {
              ...useCollab.getState().sessions[0]!,
              wakeEnabled: false,
            },
          });
        }
        if (url === '/api/p/collab/messages/sess_1') {
          return jsonResponse({
            sessionId: 'sess_1',
            received: [{ ...MESSAGE, id: 'msg_1', subject: 'Sync', body: 'Please verify API', priority: 'priority', awaitsReply: true }],
            sent: [
              { ...MESSAGE, id: 'msg_2', fromSessionId: 'sess_1', toSessionId: 'sess_0', body: 'Done', status: 'delivered', via: 'steer' },
            ],
          });
        }
        if (url === '/api/p/collab/config/save') {
          if (!body?.confirmExecutableMcp) {
            return jsonResponse(
              {
                error: 'executable_mcp_confirmation_required',
                confirmationToken: 'cfm_abc123',
                bundleDigest: 'deadbeef',
                executableMcp: [{ path: 'mcp/tool.json', serverName: 'x', command: 'npx', args: ['tool'] }],
              },
              409,
            );
          }
          return jsonResponse({
            status: 'published',
            working: { ...working, files: [{ path: 'mcp/tool.json', state: 'same' }], dirty: false },
            release: {
              version: 'v1-12345678',
              commitSha: '12345678',
              bundleDigest: 'deadbeef',
              summary: 'confirmed',
              hasExecutableMcp: true,
              executableMcp: [{ path: 'mcp/tool.json', serverName: 'x', command: 'npx', args: ['tool'] }],
              publisher: 'desktop',
              confirmed: true,
              fileCount: 1,
              createdAt: 10,
            },
          });
        }
        return jsonResponse({ ok: true });
      }),
    );

    await act(async () => {
      root.render(inPanel(CollabPanel));
    });

    // 1. Toggle MCP ON in Workspaces tab.
    const mcpToggle = host.querySelector('[data-workspace="hub_1/local/ws1"] [data-toggle="mcp"] [role="switch"]') as HTMLButtonElement;
    expect(mcpToggle.getAttribute('role')).toBe('switch');
    expect(mcpToggle.getAttribute('aria-checked')).toBe('false');
    await act(async () => {
      mcpToggle.click();
    });
    expect(
      calls.some((c) => c.url === '/api/p/collab/workspaces/local/ws1' && (c.body as { mcpEnabled: boolean }).mcpEnabled === true),
    ).toBe(true);
    expect(host.querySelector('[data-workspace="hub_1/local/ws1"] [data-toggle="mcp"] [role="switch"]')?.getAttribute('aria-checked')).toBe(
      'true',
    );

    // 2. Switch to Agents & Wake tab and turn its auto-wake off (among the
    // agent's permissions, shown on demand): on by default.
    await act(async () => {
      (host.querySelector('[role="tab"][data-value="agents"]') as HTMLButtonElement).click();
    });
    expect(host.querySelector('[data-session="sess_1"] [data-toggle="wake"]')).toBeNull();
    await act(async () => {
      (host.querySelector('[data-session="sess_1"] [data-action="settings"]') as HTMLButtonElement).click();
    });
    const wakeToggle = host.querySelector('[data-session="sess_1"] [data-toggle="wake"] [role="switch"]') as HTMLButtonElement;
    expect(wakeToggle.getAttribute('aria-checked')).toBe('true');
    expect(host.querySelector('[data-session="sess_1"]')?.textContent).not.toContain(t('collab.agents.wakeOff'));
    await act(async () => {
      wakeToggle.click();
    });
    expect(calls.some((c) => c.url === '/api/p/collab/sessions/sess_1/wake' && (c.body as { enabled: boolean }).enabled === false)).toBe(
      true,
    );
    expect(host.querySelector('[data-session="sess_1"]')?.textContent).toContain(t('collab.agents.wakeOff'));

    // 3. The Messages tab: what the agent received (still queued, how
    // urgent), kept current by the hub's events, and what it sent.
    await act(async () => {
      (host.querySelector('[role="tab"][data-value="messages"]') as HTMLButtonElement).click();
    });
    const received = () => host.querySelector('[data-message="msg_1"]')!;
    expect(received().textContent).toContain('Please verify API');
    expect(received().getAttribute('data-status')).toBe('queued');
    expect(received().textContent).toContain(t('collab.messages.priority.priority'));
    expect(received().textContent).toContain(t('collab.messages.awaitsReply'));
    await act(async () => {
      collabMessage('', {
        kind: 'message',
        message: { ...MESSAGE, id: 'msg_1', subject: 'Sync', body: 'Please verify API', status: 'delivered', via: 'call', deliveredAt: 3 },
      });
    });
    expect(received().getAttribute('data-status')).toBe('delivered');
    expect(received().textContent).toContain(t('collab.messages.via.call'));
    await act(async () => {
      (host.querySelector('[role="radio"][data-value="sent"]') as HTMLButtonElement).click();
    });
    const sent = host.querySelector('[data-message="msg_2"]')!;
    expect(sent.textContent).toContain(t('collab.messages.to', { name: 'sess_0' }));
    expect(sent.textContent).toContain(t('collab.messages.via.steer'));

    // 4. The Managed Config tab makes a version of what was saved in its
    // folders: one that runs MCP programs asks first (a dialog), then is made.
    await act(async () => {
      (host.querySelector('[role="tab"][data-value="config"]') as HTMLButtonElement).click();
    });
    await act(async () => {});
    expect(host.querySelector('[data-config-file="mcp/tool.json"]')?.getAttribute('data-state')).toBe('added');
    expect(document.querySelector('[data-exec-mcp-confirm]')).not.toBeNull();
    expect(document.querySelector('[data-exec-mcp-confirm]')?.textContent).toContain('npx');

    await act(async () => {
      (document.querySelector('[data-confirm-exec-mcp]') as HTMLButtonElement).click();
    });
    expect(
      calls.some(
        (c) =>
          c.url === '/api/p/collab/config/save' &&
          (c.body as { confirmExecutableMcp?: boolean; confirmationToken?: string })?.confirmExecutableMcp === true &&
          (c.body as { confirmationToken?: string })?.confirmationToken === 'cfm_abc123',
      ),
    ).toBe(true);
    expect(host.querySelector('[data-release="v1-12345678"]')).not.toBeNull();
    expect(document.querySelector('[data-exec-mcp-confirm]')).toBeNull();
    expect(host.querySelector('[data-config-file="mcp/tool.json"]')?.getAttribute('data-state')).toBe('same');
    expect(host.querySelector('[data-config-dirty]')).toBeNull();
  });

  it("configures a workspace by choosing among every machine and that machine's workspaces, by name", async () => {
    useStore.setState({ machines: MACHINES as never, order: ['local', 'gpu'], machineId: 'gpu', workspaceId: 'w2' });
    // The layout of the machine shown has been read; the local machine's not yet.
    useTerms.setState({
      machines: {
        gpu: {
          terminals: {},
          layout: {
            version: 2,
            selected: 1,
            workspaces: [
              { id: 'w1', name: 'Training', cwd: '/data', tabs: [], selected: 0 },
              { id: 'w2', name: 'Eval', cwd: '', tabs: [], selected: 0 },
            ],
          },
        },
      },
    });
    const puts: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/p/collab') return jsonResponse(EMPTY_SNAPSHOT);
        if (url === '/api/p/collab/config') return jsonResponse({ releases: [], activations: [], files: [], repository: null });
        const m = /^\/api\/p\/collab\/workspaces\/([^/]+)\/([^/]+)$/.exec(url);
        if (m && init?.method === 'PUT') {
          const body = JSON.parse(String(init.body));
          puts.push({ url, body });
          const [nodeId, workspaceId] = [decodeURIComponent(m[1]!), decodeURIComponent(m[2]!)];
          return jsonResponse({
            workspace: {
              hubId: 'hub_1',
              nodeId,
              workspaceId,
              workspaceKey: `hub_1/${nodeId}/${workspaceId}`,
              mcpEnabled: !!body.mcpEnabled,
              managedConfigEnabled: !!body.managedConfigEnabled,
              explicit: true,
              updatedAt: 1,
            },
            cancelledApprovals: [],
            cancelledQuestions: [],
          });
        }
        return jsonResponse({ ok: true });
      }),
    );
    await act(async () => {
      root.render(inPanel(CollabPanel));
    });
    // New in the header opens the form, a popover under it.
    const configure = async () => {
      await act(async () => host.querySelector<HTMLButtonElement>('[data-panel-header] [data-action="panel.new"]')!.click());
      return document.querySelector('[data-configure-workspace]')!;
    };
    const form = await configure();
    expect(form.getAttribute('role')).toBe('dialog');
    let apply = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;

    // A choice, not a text field; the machine and workspace shown by default, by name.
    expect(form.querySelector('input, datalist')).toBeNull();
    expect(pickerText('node')).toBe('GPU Box');
    expect(pickerText('workspace')).toBe('Eval');

    // Every machine of the hub is listed, whatever is chosen.
    const machines = await openPicker('node');
    expect(machines).toHaveLength(2);
    expect(machines[0]).toContain('Studio');
    expect(machines[1]).toContain('GPU Box');
    await chooseRow('Studio');
    expect(pickerText('node')).toBe('Studio');
    // Its workspaces are not known in this page yet: none is chosen, and Apply waits for one.
    expect(pickerText('workspace')).toBe('Choose a workspace');
    expect(apply.getAttribute('aria-disabled')).toBe('true');
    expect(await openPicker('workspace')).toEqual([]);
    expect(document.querySelector('.picker-empty')?.textContent).toContain('show the machine to list them');
    // One is chosen by its id instead.
    await typeQuery('k3j9x0ab');
    await chooseRow('Use workspace ID “k3j9x0ab”');
    expect(pickerText('workspace')).toBe('k3j9x0ab');
    await act(async () => {
      apply.click();
    });
    expect(puts.at(-1)?.url).toBe('/api/p/collab/workspaces/local/k3j9x0ab');
    // Applied, it closes.
    expect(document.querySelector('[data-configure-workspace]')).toBeNull();

    // Back on the GPU box, a workspace is found by its name and applied by its id.
    apply = (await configure()).querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await openPicker('node');
    await chooseRow('GPU Box');
    expect(pickerText('workspace')).toBe('Eval');
    const rows = await openPicker('workspace');
    expect(rows.map((r) => r.split('/')[0])).toEqual(['Training', 'Eval']);
    await typeQuery('train');
    await chooseRow('Training');
    await act(async () => {
      apply.click();
    });
    expect(puts.at(-1)?.url).toBe('/api/p/collab/workspaces/gpu/w1');
    // The configured workspace is listed by its name.
    expect(host.querySelector('[data-workspace="hub_1/gpu/w1"] .collab-row-title')?.textContent).toBe('Training');
  });

  it("shows the managed config repository and a node's active copy in Finder or the file explorer", async () => {
    useStore.setState({ machines: MACHINES as never, order: ['local', 'gpu'], machineId: 'local' });
    useAccess.setState({ loaded: true, rev: 1, capabilities: { canAdmin: true } as never });
    definePlugins([filesPlugin]);
    const repo = '/Users/me/.app/collab-config';
    const activePath = '/home/me/.app/collab-config/versions/v1-abc';
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (url === '/api/p/collab') return jsonResponse(EMPTY_SNAPSHOT);
        if (url === '/api/p/collab/config') {
          return jsonResponse({
            releases: [],
            activations: [{ nodeId: 'gpu', activeVersion: 'v1-abc', activePath, retainedVersions: ['v1-abc'], updatedAt: 1 }],
            files: [],
            repository: { node: 'local', path: repo },
          });
        }
        // The hub offers Reveal in Finder for its own machine to this page.
        if (url === '/api/m/local/p/files/reveal') return jsonResponse(init?.method === 'POST' ? { paths: [repo] } : { available: true });
        return jsonResponse({ ok: true });
      }),
    );
    await act(async () => {
      root.render(inPanel(CollabPanel));
    });
    await act(async () => {
      (host.querySelector('[role="tab"][data-value="config"]') as HTMLButtonElement).click();
    });
    await act(async () => {});

    const row = host.querySelector('[data-config-repository]')!;
    expect(row.textContent).toContain(repo);
    const finder = row.querySelector<HTMLButtonElement>('[data-reveal="system"]')!;
    expect(finder.getAttribute('aria-label')).toBe('Reveal in Finder');
    expect(row.querySelector('[data-reveal="explorer"]')).not.toBeNull();
    await act(async () => {
      finder.click();
    });
    expect(calls.find((c) => c.method === 'POST' && c.url === '/api/m/local/p/files/reveal')?.body).toEqual({ path: repo });

    // Another machine's folder: the file explorer only, never the system's file manager.
    const node = host.querySelector('[data-activation="gpu"]')!.closest('[role="row"]')!;
    expect(node.textContent).toContain('GPU Box');
    expect(node.querySelector('[data-reveal="system"]')).toBeNull();
    expect(node.querySelector('[data-reveal="explorer"]')).not.toBeNull();
    expect(calls.some((c) => c.url.startsWith('/api/m/gpu/'))).toBe(false);

    // A view-only page runs no program on the hub's computer.
    act(() => useStore.setState({ viewOnly: true }));
    expect(host.querySelector('[data-config-repository] [data-reveal="system"]')).toBeNull();
    expect(host.querySelector('[data-config-repository] [data-reveal="explorer"]')).not.toBeNull();
  });

  it('offers no repository folder to a page the hub does not tell it to, nor the explorer while it is off', async () => {
    useStore.setState({ machines: MACHINES as never, order: ['local', 'gpu'], machineId: 'local' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/p/collab') return jsonResponse(EMPTY_SNAPSHOT);
        if (url === '/api/p/collab/config') {
          return jsonResponse({
            releases: [],
            activations: [{ nodeId: 'gpu', activeVersion: 'v1-abc', activePath: '/x', retainedVersions: ['v1-abc'], updatedAt: 1 }],
            files: [],
            repository: null,
          });
        }
        return jsonResponse({ available: false });
      }),
    );
    await act(async () => {
      root.render(inPanel(CollabPanel));
    });
    await act(async () => {
      (host.querySelector('[role="tab"][data-value="config"]') as HTMLButtonElement).click();
    });
    expect(host.querySelector('[data-config-repository]')).toBeNull();
    expect(host.querySelector('[data-activation="gpu"] [data-reveal]')).toBeNull();
  });
  it('says a failure by its code, not by the hub’s message', async () => {
    expect(collabErrorText(new CollabError('session_not_found', 'session not found', 404))).toBe(t('collab.error.session_not_found'));
    // A code without a text of the plugin's has the common one; the hub's
    // English (a schema's issues) is the log's.
    expect(collabErrorText(new CollabError('bad_request', 'files.0.path: String must contain at least 1 character(s)', 400))).toBe(
      t('error.bad_request'),
    );
    expect(collabErrorText(new CollabError('plugin_disabled', 'plugin_disabled', 404))).toBe(t('error.plugin_disabled'));
    // A hub that cannot be reached.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    await loadCollab();
    expect(useCollab.getState().error).toBe(t('error.network'));
  });

  it('keeps what git printed when a publication fails', async () => {
    const detail = 'fatal: index file corrupt';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: 'git_failed', message: `git add: ${detail}`, detail }, 500)),
    );
    const e = await saveManagedConfig().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CollabError);
    expect((e as CollabError).detail).toBe(detail);
    expect(collabErrorText(e)).toContain(t('error.git_failed'));
  });

  it('says what an agent asks to do and why in the user’s words, and the time left', async () => {
    expect(reasonText('close_user_terminal')).toBe(t('collab.approval.reason.close_user_terminal'));
    expect(reasonText('end_user_agent')).toBe(t('collab.approval.reason.end_user_agent'));
    expect(reasonText('protected_terminal')).toBe(t('collab.approval.reason.protected_terminal'));
    expect(reasonText('ui_focus_change')).toBe(t('collab.approval.reason.ui_focus_change'));
    expect(reasonText('browser_automation')).toBe(t('collab.approval.reason.browser_automation'));
    expect(reasonText('cross_workspace')).toBe(t('collab.approval.reason.other', { reason: 'cross_workspace' }));
    expect(reasonText('privilege_escalation')).toBe(t('collab.approval.reason.other', { reason: 'privilege_escalation' }));
    expect(reasonText('newer_reason')).toBe(t('collab.approval.reason.other', { reason: 'newer_reason' }));
    expect(actionText('close_terminal')).toBe(t('collab.approval.action.close_terminal'));
    expect(actionText('browser_act:click')).toBe(t('collab.approval.action.browser_act', { action: t('collab.approval.browser.click') }));
    expect(actionText('browser_act:pinch')).toBe(t('collab.approval.action.browser_act', { action: 'pinch' }));
    expect(actionText('newer_tool')).toBe(t('collab.approval.action.other', { action: 'newer_tool' }));

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ ...EMPTY_SNAPSHOT, releases: [], activations: [], files: [] })),
    );
    await act(async () => {
      root.render(createElement(CollabOverlays));
    });
    const expiresAt = Date.now() + 90_000;
    act(() => {
      collabMessage('local', {
        kind: 'approval_created',
        approval: {
          id: 'appr_2',
          hubId: 'hub_1',
          nodeId: 'local',
          workspaceId: 'ws1',
          workspaceKey: 'hub_1/local/ws1',
          agentSessionId: 'sess_1',
          objectId: 'view_1',
          objectKind: 'browser',
          action: 'browser_act:navigate',
          reason: 'browser_automation',
          detail: {},
          status: 'pending',
          createdAt: Date.now(),
          expiresAt,
        },
      });
    });
    const card = document.body.querySelector('[data-approval="appr_2"]')!;
    expect(card.textContent).toContain(t('collab.approval.reason.browser_automation'));
    expect(card.textContent).toContain(actionText('browser_act:navigate'));
    expect(card.textContent).not.toContain('browser_act');
    expect(card.querySelector('[data-countdown]')?.textContent).toBe(duration(90_000));
  });

  it('names agents, lists versions in the user’s language and says a release without a summary', async () => {
    const session = {
      sessionId: 'sess_1',
      hubId: 'hub_1',
      nodeId: 'local',
      workspaceId: 'ws1',
      workspaceKey: 'hub_1/local/ws1',
      agentKind: 'claude',
      cwd: '/repo',
      status: 'idle',
      wakeEnabled: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const release = {
      version: 'v2-def',
      commitSha: 'def',
      bundleDigest: 'x',
      summary: '',
      hasExecutableMcp: false,
      executableMcp: [],
      publisher: 'desktop',
      confirmed: true,
      fileCount: 1,
      createdAt: 1,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/p/collab') return jsonResponse({ ...EMPTY_SNAPSHOT, sessions: [session] });
        if (url === '/api/p/collab/config') {
          return jsonResponse({
            releases: [release],
            activations: [
              { nodeId: 'local', activeVersion: 'v2-def', activePath: null, retainedVersions: ['v1-abc', 'v2-def'], updatedAt: 1 },
              { nodeId: 'gpu', activeVersion: null, activePath: null, retainedVersions: [], updatedAt: 1 },
            ],
            files: [],
            harnessReports: {
              claude: [
                { feature: 'mcp', status: 'native', detail: 'sdk_mcp_servers' },
                { feature: 'rules', status: 'native', detail: 'append_system_prompt' },
              ],
              agy: [
                { feature: 'mcp', status: 'native', detail: 'acp_mcp_servers' },
                { feature: 'rules', status: 'preamble_injected', detail: 'first_turn_preamble' },
              ],
              gemini: [{ feature: 'mcp', status: 'unsupported', detail: 'no_session_scoped_flag' }],
            },
          });
        }
        if (url === '/api/p/collab/messages/sess_1') return jsonResponse({ sessionId: 'sess_1', received: [], sent: [] });
        return jsonResponse({ ok: true });
      }),
    );
    await act(async () => {
      root.render(inPanel(CollabPanel));
    });
    await act(async () => {
      (host.querySelector('[role="tab"][data-value="messages"]') as HTMLButtonElement).click();
    });
    expect(host.querySelector('[data-field="session"] .picker-button')?.textContent).toBe('Claude Code sess_1');

    await act(async () => {
      (host.querySelector('[role="tab"][data-value="config"]') as HTMLButtonElement).click();
    });
    expect(host.querySelector('[data-release="v2-def"]')?.textContent).toContain(t('collab.config.noSummary'));
    const versions = new Intl.ListFormat(locale).format(['v1-abc', 'v2-def']);
    expect(host.querySelector('[data-activation="local"]')?.textContent).toContain(t('collab.config.retained', { versions }));
    expect(host.querySelector('[data-activation="gpu"]')?.textContent).toBe(t('collab.config.noneActiveOn', { node: 'gpu' }));
    // Per-agent harness compatibility report renders native, preamble_injected, and unsupported chips.
    expect(host.querySelector('[data-harness-reports]')).not.toBeNull();
    expect(host.querySelector('[data-harness-kind="claude"] [data-harness-feature="mcp"]')?.getAttribute('data-harness-status')).toBe(
      'native',
    );
    expect(host.querySelector('[data-harness-kind="agy"] [data-harness-feature="rules"]')?.getAttribute('data-harness-status')).toBe(
      'preamble_injected',
    );
    expect(host.querySelector('[data-harness-kind="gemini"] [data-harness-feature="mcp"]')?.getAttribute('data-harness-status')).toBe(
      'unsupported',
    );
  });
});
