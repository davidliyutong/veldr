import { act } from 'react';
import { expect, vi } from 'vitest';
import { useDialog } from '@workspace/ui/dialogState';
import type { CollabSession, CollabWorkspace } from '../api';

export const jsonResponse = (body: unknown, status = 200) => Response.json(body, { status });

export interface Call {
  url: string;
  method?: string;
  body?: Record<string, unknown>;
}

/** The panel reads its snapshot and managed configuration separately. */
export function stubCollab(snapshot: Record<string, unknown> = {}, reply?: (call: Call) => Response | Promise<Response> | undefined) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const call: Call = { url: String(input), method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      if (call.url === '/api/p/collab')
        return jsonResponse({
          hubId: 'hub_1',
          workspaces: [],
          sessions: [],
          approvals: [],
          questions: [],
          configReleases: [],
          nodeActivations: [],
          ...snapshot,
        });
      return reply?.(call) ?? jsonResponse(call.url === '/api/p/collab/config' ? { releases: [], activations: [] } : { ok: true });
    }),
  );
  return calls;
}

export async function answerConfirm(answer: boolean | 'alt') {
  const req = useDialog.getState().current;
  expect(req?.kind).toBe('confirm');
  if (req?.kind !== 'confirm') throw new Error('expected confirm dialog');
  await act(async () => {
    useDialog.setState({ current: undefined });
    req.resolve(answer === true, false, answer === 'alt');
  });
  return req;
}

export const workspace = (over: Partial<CollabWorkspace> = {}): CollabWorkspace => ({
  hubId: 'hub_1',
  nodeId: 'local',
  workspaceId: 'ws1',
  workspaceKey: 'hub_1/local/ws1',
  mcpEnabled: true,
  managedConfigEnabled: false,
  explicit: true,
  updatedAt: 1,
  ...over,
});

export const session = (id: string, over: Partial<CollabSession> = {}): CollabSession => ({
  sessionId: id,
  hubId: 'hub_1',
  nodeId: 'local',
  workspaceId: 'ws1',
  workspaceKey: 'hub_1/local/ws1',
  agentKind: 'claude',
  cwd: '/repo',
  status: 'active',
  state: 'idle',
  running: true,
  chat: true,
  wakeEnabled: true,
  createdAt: 1,
  updatedAt: 1,
  ...over,
});
