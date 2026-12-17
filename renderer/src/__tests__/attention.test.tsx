// @vitest-environment jsdom
// The host combines terminal alerts and contributions from pane providers.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { resetUndoHistory, undoLatest } from '@workspace/ui/undoHistory';
import { actions, dismissAllAttentionItems, attentionList, attentionName, attentionTitle, focusAttention } from '../actions';
import { useDetachedTabs } from '../workbench/detachedWindow';
import { useStore } from '../state/store';
import { Palette } from '../components/Palette';
import * as L from '../core/layout';
import { type FakeHub, readyMachine, settle } from './fakeTerms';
import { withPlugins } from './fixtures';
import { withTestRoot } from './teardown';
import { dummyPlugin, mountAttention, seenCalls, seenOpts, setUnopenedAgents, setViewStatus } from './viewStatusPlugin';

withPlugins([dummyPlugin]);
let hub: FakeHub;

beforeEach(async () => {
  hub = await mountAttention();
});
afterEach(() => {
  useDetachedTabs.setState({ records: {} });
  useStore.getState().setPalette(undefined);
});

describe('the attention list', () => {
  it("orders plugins' panes among the terminals' agents, terminals first within a status, the terminals of none of the panes left out", () => {
    const list = attentionList();
    expect(list.map((i) => [i.terminal, i.status])).toEqual([
      ['view:v1', 'blocked'],
      ['d', 'done'],
      ['view:v2', 'done'],
      ['w', 'working'],
      ['view:v3', 'idle'],
    ]);
    expect(list[0].view?.id).toBe('v1');
    expect(list[0].record).toBeUndefined();
    expect(list[1].record?.address).toBe('d');
    // A pane goes by its title, a terminal by its agent.
    expect([attentionName(list[0]), attentionTitle(list[0])]).toEqual(['thing one', 'thing one']);
    expect(attentionName(list[1])).toBe('claude');
  });

  it('acknowledges only original alerts after Undo expires, even if another turn finished under the same title', async () => {
    vi.useFakeTimers();
    useStore.setState({ toasts: [] });
    const dismiss = vi.fn();
    const alert = (seq: number) => ({ id: 'chat:1', title: 'Build', seq, status: 'done' as const, open: vi.fn(), dismiss });
    const done = () => attentionList().filter((i) => i.status === 'done' && !i.record);
    try {
      setUnopenedAgents('m', [alert(1)]);
      dismissAllAttentionItems(done());
      expect(done()).toEqual([]);
      expect(useStore.getState().toasts.at(-1)).toMatchObject({ msg: '2 notifications cleared.', action: { label: 'Undo' } });
      expect(await undoLatest()).toBe(true);
      expect(done()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(seenCalls).toEqual([]);
      expect(dismiss).not.toHaveBeenCalled();
      dismissAllAttentionItems(done());
      setUnopenedAgents('m', [alert(2)]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(seenCalls).toEqual(['m:v2']);
      expect(dismiss).not.toHaveBeenCalled();
      expect(done().map((i) => i.unopened?.seq)).toEqual([2]);
    } finally {
      resetUndoHistory();
      vi.useRealTimers();
    }
  });

  it('goes to the pane that most needs the user, a blocked one of a plugin', async () => {
    actions.openAttention();
    await settle();
    const layout = hub.layout('m')!;
    expect(L.selectedTab(layout)?.focused).toBe('view:v1');
    setViewStatus('v1', 'idle');
    // Then the done terminal, before the done pane.
    actions.openAttention();
    await settle();
    expect(L.selectedTab(hub.layout('m')!)?.focused).toBe('d');
  });

  it('acknowledges a finished pane even when it belongs to a detached window', () => {
    useDetachedTabs.setState({ records: { w1: { winId: 'w1', m: 'm', initialPane: 'view:v2', panes: ['w', 'view:v2'] } } });
    focusAttention(attentionList().find((i) => i.terminal === 'view:v2')!);
    expect(seenCalls).toEqual(['m:v2']);
    expect(seenOpts).toEqual([{ force: true }]);
  });

  it('leaves offline and disabled machines out until they reconnect', () => {
    const machine = readyMachine('m');
    for (const conn of [{ status: 'error', recovery: 'retrying' }, { status: 'disabled' }] as const) {
      useStore.getState().setMachines([{ ...machine, ...conn }]);
      expect(attentionList()).toEqual([]);
    }
    useStore.getState().setMachines([machine]);
    expect(attentionList()).toHaveLength(5);
  });
});

describe('attention in the workspace palette', () => {
  const ui = withTestRoot();
  it('names placed panes and opens a background conversation from the palette and Go to Agent', async () => {
    const open = vi.fn();
    setUnopenedAgents('m', [{ id: 'chat:u1', title: 'Background chat', status: 'blocked', open }]);
    expect(
      attentionList()
        .slice(0, 2)
        .map((i) => i.terminal),
    ).toEqual(['view:v1', 'chat:u1']);
    useStore.getState().setPalette('workspaces');
    await ui.renderAsync(<Palette />);
    const items = [...ui.host.querySelectorAll<HTMLElement>('.palette-item')];
    const labels = items.map((item) => item.textContent);
    expect(labels).toEqual(
      expect.arrayContaining([expect.stringContaining('thing one · api · 2'), expect.stringContaining('claude · api · 1')]),
    );
    expect(labels.join('')).not.toContain('view:');
    await act(async () => items.find((item) => item.textContent?.includes('Background chat'))!.click());
    expect(open).toHaveBeenCalledTimes(1);
    setViewStatus('v1', 'idle');
    actions.openAttention();
    expect(open).toHaveBeenCalledTimes(2);
  });
});
