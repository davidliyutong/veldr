// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { en as collabEn } from '../plugins/collab/i18n/en';
import { zhCN as collabZhCN } from '../plugins/collab/i18n/zh-CN';
import { collabMessage, useCollab } from '../plugins/collab/api';
import { CollabOverlays } from '../plugins/collab/Approvals';
import { CollabPanel } from '../plugins/collab/CollabPanel';
import { useStore } from '../state/store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('collab web plugin', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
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
      mailboxBySession: {},
      configFiles: [],
      configReleases: [],
      nodeActivations: [],
      pendingConfirmation: null,
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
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
          crossWorkspaceMode: 'always_ask',
          explicit: true,
          updatedAt: Date.now(),
        },
        cancelledApprovals: [],
        cancelledQuestions: ['q_1'],
      });
    });
    expect(document.body.querySelector('[data-question="q_1"]')).toBeNull();
  });

  it('supports workspace toggles, wake opt-in, mailbox viewer, and executable MCP publisher confirmation', async () => {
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
                crossWorkspaceMode: 'always_ask',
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
                wakeEnabled: false,
                permissions: { tier: 'standard', crossWorkspace: 'always_ask' },
                effectivePermissions: { tier: 'standard', crossWorkspace: 'always_ask' },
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
            files: [{ path: 'mcp/tool.json', content: '{"mcpServers":{"x":{"command":"npx","args":["tool"]}}}' }],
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
              crossWorkspaceMode: 'always_ask',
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
              wakeEnabled: true,
            },
          });
        }
        if (url === '/api/p/collab/mailbox/sess_1') {
          return jsonResponse({
            messages: [
              {
                id: 'msg_1',
                chainId: 'chain_1',
                fromSessionId: 'sess_0',
                toSessionId: 'sess_1',
                subject: 'Sync',
                body: 'Please verify API',
                bodyBytes: 17,
                createdAt: 1,
              },
            ],
          });
        }
        if (url === '/api/p/collab/config/publish') {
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
            files: body.files,
          });
        }
        return jsonResponse({ ok: true });
      }),
    );

    await act(async () => {
      root.render(createElement(CollabPanel));
    });

    // 1. Toggle MCP ON in Workspaces tab.
    const mcpToggle = host.querySelector('[data-workspace="hub_1/local/ws1"] [data-toggle="mcp"]') as HTMLInputElement;
    expect(mcpToggle.checked).toBe(false);
    await act(async () => {
      mcpToggle.click();
    });
    expect(
      calls.some((c) => c.url === '/api/p/collab/workspaces/local/ws1' && (c.body as { mcpEnabled: boolean }).mcpEnabled === true),
    ).toBe(true);

    // 2. Switch to Agents & Wake tab and opt into auto-wake.
    await act(async () => {
      (host.querySelector('[data-tab="agents"]') as HTMLButtonElement).click();
    });
    const wakeToggle = host.querySelector('[data-session="sess_1"] [data-toggle="wake"]') as HTMLInputElement;
    expect(wakeToggle.checked).toBe(false);
    await act(async () => {
      wakeToggle.click();
    });
    expect(calls.some((c) => c.url === '/api/p/collab/sessions/sess_1/wake' && (c.body as { enabled: boolean }).enabled === true)).toBe(
      true,
    );

    // 3. Switch to Mailbox tab and verify message displays.
    await act(async () => {
      (host.querySelector('[data-tab="mailbox"]') as HTMLButtonElement).click();
    });
    expect(host.querySelector('[data-message="msg_1"]')?.textContent).toContain('Please verify API');

    // 4. Switch to Managed Config tab -> Publish -> Executable MCP confirmation box -> Confirm!
    await act(async () => {
      (host.querySelector('[data-tab="config"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (host.querySelector('[data-publish-config]') as HTMLButtonElement).click();
    });
    expect(host.querySelector('[data-exec-mcp-confirm]')).not.toBeNull();
    expect(host.querySelector('[data-exec-mcp-confirm]')?.textContent).toContain('npx');

    await act(async () => {
      (host.querySelector('[data-confirm-exec-mcp]') as HTMLButtonElement).click();
    });
    expect(
      calls.some(
        (c) =>
          c.url === '/api/p/collab/config/publish' &&
          (c.body as { confirmExecutableMcp?: boolean; confirmationToken?: string })?.confirmExecutableMcp === true &&
          (c.body as { confirmationToken?: string })?.confirmationToken === 'cfm_abc123',
      ),
    ).toBe(true);
    expect(host.querySelector('[data-release="v1-12345678"]')).not.toBeNull();
  });
});
