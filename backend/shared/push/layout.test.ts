// Where a machine's sessions are on screen, for the phones' notifications
// (layout.ts): the terminals and chats of a layout document's panes, muted by
// their tab or workspace; a document of an unknown shape is unknown; what was
// read is kept until it changes, a read nothing follows a short while.
import { describe, expect, test } from 'bun:test';
import { LayoutCache, layoutPlacements, placementOf, type LayoutPlacements, type LayoutRead } from './index.ts';

const chat = (id: string) => ({ view: { id: `v_${id}`, plugin: 'chat', kind: 'chat', chat: id, agent: 'claude' } });
const split = (a: unknown, b: unknown) => ({ split: 'horizontal', ratio: 0.5, children: [a, b] });

const LAYOUT = {
  version: 2,
  selected: 0,
  workspaces: [
    {
      id: 'w1',
      name: '',
      cwd: '/p',
      selected: 0,
      tabs: [
        { root: split({ terminal: 't1' }, chat('c1')), focused: 't1' },
        {
          root: split({ terminal: 't2' }, split(chat('c2'), { view: { id: 'v9', plugin: 'git', kind: 'diff' } })),
          focused: 't2',
          muted: true,
        },
      ],
    },
    { id: 'w2', name: 'quiet', cwd: '', selected: 0, muted: true, tabs: [{ root: split({ terminal: 't3' }, chat('c3')), focused: 't3' }] },
    // A session in a muted and an unmuted pane is shown.
    { id: 'w3', name: '', cwd: '', selected: 0, tabs: [{ root: chat('c2'), focused: 'view:v_c2' }] },
    // A workspace whose id an earlier one has is none.
    { id: 'w1', name: '', cwd: '', selected: 0, tabs: [{ root: { terminal: 't9' }, focused: 't9' }] },
  ],
};

const where = (p: LayoutPlacements | null, s: { terminal?: string; chatId?: string }) => (p ? placementOf(p, s) : 'unknown');

describe('layoutPlacements', () => {
  test('terminals and chats in panes, muted by their tab or workspace', () => {
    for (const doc of [LAYOUT, { name: 'layout', version: 4, value: LAYOUT }]) {
      const p = layoutPlacements(doc);
      expect(where(p, { terminal: 't1' })).toBe('shown');
      expect(where(p, { chatId: 'c1' })).toBe('shown');
      expect(where(p, { terminal: 't2' })).toBe('muted');
      expect(where(p, { terminal: 't3' })).toBe('muted');
      expect(where(p, { chatId: 'c3' })).toBe('muted');
      expect(where(p, { chatId: 'c2' })).toBe('shown');
      expect(where(p, { terminal: 't9' })).toBe('unplaced');
      expect(where(p, { terminal: 'none' })).toBe('unplaced');
      expect(where(p, { chatId: 'c404' })).toBe('unplaced');
      // A chat's id is no terminal's address.
      expect(where(p, { terminal: 'c1' })).toBe('unplaced');
    }
  });

  test('a version 1 document is one workspace with its tabs', () => {
    const p = layoutPlacements({ value: { tabs: [{ root: { terminal: 't1' } }, { root: chat('c1'), muted: true }] }, version: 1 });
    expect(where(p, { terminal: 't1' })).toBe('shown');
    expect(where(p, { chatId: 'c1' })).toBe('muted');
  });

  test('a document never written has no panes; one of an unknown shape is unknown', () => {
    expect(where(layoutPlacements({ name: 'layout', version: 0, value: null }), { chatId: 'c1' })).toBe('unplaced');
    for (const value of ['layout', 42, [{ terminal: 't1' }], { version: 3, panes: [] }]) {
      expect(layoutPlacements({ name: 'layout', version: 1, value })).toBeNull();
    }
  });

  test('read tolerantly: what is not a pane is passed over, a muted flag is only true', () => {
    const p = layoutPlacements({
      version: 2,
      workspaces: [
        'nonsense',
        { tabs: 'none' },
        {
          id: 'w',
          muted: 'yes',
          tabs: [null, { root: null }, { root: { children: [{ terminal: '' }, { terminal: 't1' }, chat('')] }, muted: 1 }],
        },
      ],
    });
    expect(where(p, { terminal: 't1' })).toBe('shown');
    expect(p?.chats.size).toBe(0);
  });
});

describe('LayoutCache', () => {
  const rig = (first: LayoutRead | Error = { doc: LAYOUT, watched: true }) => {
    let now = 1_000_000;
    const reads: string[] = [];
    const logs: string[] = [];
    let answer: LayoutRead | Error = first;
    const cache = new LayoutCache({
      read: async (m) => {
        reads.push(m);
        if (answer instanceof Error) throw answer;
        return answer;
      },
      logger: (l) => void logs.push(l),
      now: () => now,
      maxMachines: 2,
    });
    return {
      cache,
      reads,
      logs,
      answer: (a: LayoutRead | Error) => (answer = a),
      advance: (ms: number) => (now += ms),
    };
  };

  test('a watched read is kept until the layout changes', async () => {
    const r = rig();
    expect(where(await r.cache.placements('m1'), { terminal: 't1' })).toBe('shown');
    r.advance(5 * 60_000);
    expect(where(await r.cache.placements('m1'), { terminal: 't1' })).toBe('shown');
    expect(r.reads).toEqual(['m1']);
    // The user mutes the tab: the change is told, and the next read has it.
    r.answer({ doc: { version: 2, workspaces: [{ id: 'w', tabs: [{ root: { terminal: 't1' }, muted: true }] }] }, watched: true });
    r.cache.invalidate('m2');
    expect(where(await r.cache.placements('m1'), { terminal: 't1' })).toBe('shown');
    r.cache.invalidate('m1');
    expect(where(await r.cache.placements('m1'), { terminal: 't1' })).toBe('muted');
    expect(r.reads).toEqual(['m1', 'm1']);
    // At most 10 minutes, followed or not.
    r.advance(10 * 60_000);
    await r.cache.placements('m1');
    expect(r.reads).toHaveLength(3);
  });

  test('a read nothing follows is kept a minute', async () => {
    const r = rig({ doc: LAYOUT, watched: false });
    await r.cache.placements('m1');
    r.advance(59_000);
    await r.cache.placements('m1');
    expect(r.reads).toHaveLength(1);
    r.advance(1_000);
    await r.cache.placements('m1');
    expect(r.reads).toHaveLength(2);
  });

  test('a layout that cannot be read, or of an unknown shape, is unknown, logged, and tried again later', async () => {
    const r = rig(new Error('terminal core is not connected'));
    expect(await r.cache.placements('m1')).toBeNull();
    expect(r.logs).toEqual([expect.stringContaining('terminal core is not connected')]);
    expect(await r.cache.placements('m1')).toBeNull();
    expect(r.reads).toHaveLength(1);
    r.advance(15_000);
    r.answer({ doc: { value: 'garbage' }, watched: true });
    expect(await r.cache.placements('m1')).toBeNull();
    expect(r.logs[1]).toContain('shape');
    r.advance(15_000);
    r.answer({ doc: LAYOUT, watched: true });
    expect(where(await r.cache.placements('m1'), { chatId: 'c1' })).toBe('shown');
    expect(r.reads).toHaveLength(3);
  });

  test('a read the layout changed during is used but not kept; the machines kept are bounded', async () => {
    let release!: () => void;
    const r = rig();
    const gate = new Promise<void>((res) => (release = res));
    const slow = new LayoutCache({
      read: async () => {
        await gate;
        return { doc: LAYOUT, watched: true };
      },
      logger: () => {},
    });
    const pending = slow.placements('m1');
    slow.invalidate();
    release();
    expect(where(await pending, { terminal: 't1' })).toBe('shown');
    // Not kept: read again (and wait no more).
    let again = 0;
    const counted = new LayoutCache({
      read: async () => {
        again++;
        return { doc: LAYOUT, watched: true };
      },
      logger: () => {},
    });
    const p1 = counted.placements('m1');
    counted.invalidate('m1');
    await p1;
    await counted.placements('m1');
    expect(again).toBe(2);

    for (const m of ['a', 'b', 'c']) await r.cache.placements(m);
    await r.cache.placements('a');
    expect(r.reads).toEqual(['a', 'b', 'c', 'a']);
  });
});
