import { describe, expect, test } from 'bun:test';
import {
  CHAT_LAYOUT_VIEW_KIND,
  CHAT_WIRE_PLUGIN,
  LAYOUT_DOCUMENT,
  isChatPluginEnvelope,
  isTerminalPluginEnvelope,
  layoutPlacements,
  layoutTerminalWorkspaces,
  makeChatLayoutView,
  parseChatLayoutView,
  placementOf,
} from './layout.ts';

describe('shared/lib/layout', () => {
  test('layoutTerminalWorkspaces extracts nested terminal placements from wrapped and bare docs', () => {
    const bare = {
      version: 2,
      selected: 0,
      workspaces: [
        { id: 'ws1', tabs: [{ root: { terminal: 't_user' } }] },
        {
          id: 'ws2',
          tabs: [{ root: { split: 'horizontal', ratio: 0.5, children: [{ code: { id: 'c' } }, { terminal: 't_vis' }] } }],
        },
      ],
    };
    const wrapped = { name: LAYOUT_DOCUMENT, version: 3, value: bare };

    expect([...layoutTerminalWorkspaces(wrapped).entries()]).toEqual([
      ['t_user', 'ws1'],
      ['t_vis', 'ws2'],
    ]);
    expect([...layoutTerminalWorkspaces(bare).entries()]).toEqual([
      ['t_user', 'ws1'],
      ['t_vis', 'ws2'],
    ]);
  });

  test('layoutTerminalWorkspaces deduplicates duplicate workspace ids and respects max depth', () => {
    const dupDoc = {
      version: 2,
      workspaces: [
        { id: 'ws1', tabs: [{ root: { terminal: 't_first' } }] },
        // Duplicate workspace id ignored (matches layoutPlacements).
        { id: 'ws1', tabs: [{ root: { terminal: 't_dup' } }] },
        // Empty workspace id ignored.
        { id: '', tabs: [{ root: { terminal: 't_empty_ws' } }] },
      ],
    };
    expect([...layoutTerminalWorkspaces(dupDoc).entries()]).toEqual([['t_first', 'ws1']]);

    // Depth > 64 is truncated safely.
    let deep: Record<string, unknown> = { terminal: 't_too_deep' };
    for (let i = 0; i < 70; i++) deep = { split: 'horizontal', children: [deep] };
    expect(layoutTerminalWorkspaces({ version: 2, workspaces: [{ id: 'ws1', tabs: [{ root: deep }] }] }).size).toBe(0);

    // Malformed / empty docs return an empty map.
    expect(layoutTerminalWorkspaces(null).size).toBe(0);
    expect(layoutTerminalWorkspaces({ value: null }).size).toBe(0);
    expect(layoutTerminalWorkspaces('bad').size).toBe(0);
  });

  test('chat wire-layout helpers round-trip and filter non-chat views and envelopes', () => {
    expect(CHAT_WIRE_PLUGIN).toBe('chat');
    expect(CHAT_LAYOUT_VIEW_KIND).toBe('chat');

    const wire = makeChatLayoutView({ id: 'v-c1', chat: 'c1', agent: 'claude', title: 'Review' });
    expect(wire).toEqual({ id: 'v-c1', plugin: 'chat', kind: 'chat', chat: 'c1', agent: 'claude', title: 'Review' });
    expect(parseChatLayoutView(wire)).toEqual({ chatId: 'c1', id: 'v-c1', agent: 'claude', title: 'Review' });

    expect(makeChatLayoutView({ chat: 'c2' })).toEqual({ plugin: 'chat', kind: 'chat', chat: 'c2' });
    expect(parseChatLayoutView({ plugin: 'chat', kind: 'chat', chat: 'c2' })).toEqual({ chatId: 'c2' });

    // Non-chat or malformed views return null.
    expect(parseChatLayoutView(null)).toBeNull();
    expect(parseChatLayoutView({ plugin: 'files', kind: 'editor', chat: 'c1' })).toBeNull();
    expect(parseChatLayoutView({ plugin: 'chat', kind: 'other', chat: 'c1' })).toBeNull();
    expect(parseChatLayoutView({ plugin: 'chat', kind: 'chat', chat: '' })).toBeNull();

    // Chat placements integrate cleanly with layoutPlacements / placementOf.
    const placements = layoutPlacements({
      version: 2,
      workspaces: [{ id: 'ws1', tabs: [{ root: { view: wire } }] }],
    });
    expect(placements).not.toBeNull();
    expect(placementOf(placements!, { chatId: 'c1' })).toBe('shown');

    // /ws plugin envelope guard.
    expect(isChatPluginEnvelope({ t: 'plugin', plugin: 'chat', m: 'local', data: { states: [] } })).toBe(true);
    expect(isChatPluginEnvelope({ t: 'plugin', plugin: 'terminals', m: 'local', data: {} })).toBe(false);
    expect(isChatPluginEnvelope({ t: 'machine', plugin: 'chat', data: {} })).toBe(false);
    expect(isChatPluginEnvelope({ t: 'plugin', plugin: 'chat', data: null })).toBe(false);
    expect(isChatPluginEnvelope({ t: 'plugin', plugin: 'chat', data: [] })).toBe(false);
    expect(isChatPluginEnvelope(null)).toBe(false);
    const terminal = { t: 'plugin', plugin: 'terminals', m: 'local', data: { t: 'changed' } };
    expect(isTerminalPluginEnvelope(terminal)).toBe(true);
    expect(isTerminalPluginEnvelope({ ...terminal, m: '' })).toBe(false);
    expect(isTerminalPluginEnvelope({ ...terminal, data: [] })).toBe(false);
  });
});
