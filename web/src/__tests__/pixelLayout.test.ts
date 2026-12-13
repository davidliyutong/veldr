// @vitest-environment jsdom
//
// Tests for the exact integer-CSS-pixel split-pane layout engine
// (term/pixelLayout.ts) and its integration in Workspace/TabView:
// - exact integer pixel coordinates with zero overlaps and zero gaps
// - odd widths/heights, deeply nested horizontal + vertical splits
// - exact area-sum and per-pixel coverage invariants
// - 0-size fallback to CSS % positioning (SSR / unmeasured jsdom)
// - drag ratio <-> integer pixel position round-trip with zero jump on commit
// - explicit 1px interior dividers (including viewOnly mode) and zero outer borders

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import * as L from '../workbench/layout';
import {
  computePixelLayout,
  DEFAULT_DIVIDER_PX,
  dividerPositionPx,
  panePixelStyle,
  pixelEdgeSpan,
  ratioFromPointerPx,
  splitSpanPx,
  type PixelRect,
} from '../term/pixelLayout';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, retry: vi.fn(), ws: null } }));
vi.mock('../components/TerminalView', () => ({
  TerminalView: ({ terminal }: { terminal: string }) => createElement('div', { className: 'mock-term', 'data-term': terminal }),
}));

import { Workspace } from '../components/Workspace';
import { useStore } from '../state/store';
import { useSettings } from '../settings';
import { definePlugins } from '../plugins/registry';
import type { MachineState } from '../lib/machine';
import { FakeHub, settle } from './fakeTerms';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function rectsOverlap(a: PixelRect, b: PixelRect): boolean {
  if (a.w <= 0 || a.h <= 0 || b.w <= 0 || b.h <= 0) return false;
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

/** Asserts every geometric invariant of an integer pixel partition:
 * integers only, bounds inside container, pairwise disjointness, exact area sum. */
function assertPartitionInvariants(root: L.Node, width: number, height: number, dividerPx = DEFAULT_DIVIDER_PX) {
  const layout = computePixelLayout(root, width, height, dividerPx);
  const expectedW = Math.max(0, Math.round(Number.isFinite(width) ? width : 0));
  const expectedH = Math.max(0, Math.round(Number.isFinite(height) ? height : 0));
  expect(layout.width).toBe(expectedW);
  expect(layout.height).toBe(expectedH);

  const pieces: PixelRect[] = [...layout.panes.values(), ...layout.dividers.map((d) => ({ x: d.x, y: d.y, w: d.w, h: d.h }))];

  let areaSum = 0;
  for (const r of pieces) {
    expect(Number.isInteger(r.x)).toBe(true);
    expect(Number.isInteger(r.y)).toBe(true);
    expect(Number.isInteger(r.w)).toBe(true);
    expect(Number.isInteger(r.h)).toBe(true);
    expect(r.x).toBeGreaterThanOrEqual(0);
    expect(r.y).toBeGreaterThanOrEqual(0);
    expect(r.w).toBeGreaterThanOrEqual(0);
    expect(r.h).toBeGreaterThanOrEqual(0);
    expect(r.x + r.w).toBeLessThanOrEqual(expectedW);
    expect(r.y + r.h).toBeLessThanOrEqual(expectedH);
    areaSum += r.w * r.h;
  }

  for (let i = 0; i < pieces.length; i++) {
    for (let j = i + 1; j < pieces.length; j++) {
      expect(rectsOverlap(pieces[i]!, pieces[j]!)).toBe(false);
    }
  }

  expect(areaSum).toBe(expectedW * expectedH);
  return layout;
}

describe('term/pixelLayout', () => {
  it('fills the entire container for a single leaf pane with zero dividers', () => {
    const layout = assertPartitionInvariants({ terminal: 't1' }, 999, 601);
    expect(layout.dividers).toEqual([]);
    expect(layout.panes.get('t1')).toEqual({ x: 0, y: 0, w: 999, h: 601 });
  });

  it('partitions odd and even widths deterministically with exact 1px interior divider', () => {
    const split: L.Split = { split: 'horizontal', ratio: 0.5, children: [{ terminal: 't1' }, { terminal: 't2' }] };

    // Odd width 999: 499 + 1 + 499 = 999 (perfectly symmetric).
    const odd = assertPartitionInvariants(split, 999, 600);
    expect(odd.panes.get('t1')).toEqual({ x: 0, y: 0, w: 499, h: 600 });
    expect(odd.panes.get('t2')).toEqual({ x: 500, y: 0, w: 499, h: 600 });
    expect(odd.dividers).toEqual([
      { path: [], axis: 'horizontal', x: 499, y: 0, w: 1, h: 600, areaPx: { x: 0, y: 0, w: 999, h: 600 }, ratio: 0.5 },
    ]);

    // Even width 1000: 500 + 1 + 499 = 1000.
    const even = assertPartitionInvariants(split, 1000, 600);
    expect(even.panes.get('t1')).toEqual({ x: 0, y: 0, w: 500, h: 600 });
    expect(even.panes.get('t2')).toEqual({ x: 501, y: 0, w: 499, h: 600 });
    expect(even.dividers[0]).toMatchObject({ x: 500, y: 0, w: 1, h: 600 });
  });

  it('maintains zero gaps, zero overlaps, and exact pixel coverage across nested horizontal + vertical splits', () => {
    // 6-pane asymmetric tree mixing horizontal and vertical splits at non-dyadic ratios.
    const tree: L.Node = {
      split: 'horizontal',
      ratio: 1 / 3,
      children: [
        {
          split: 'vertical',
          ratio: 0.37,
          children: [{ terminal: 't1' }, { terminal: 't2' }],
        },
        {
          split: 'vertical',
          ratio: 0.61,
          children: [
            {
              split: 'horizontal',
              ratio: 0.5,
              children: [{ terminal: 't3' }, { terminal: 't4' }],
            },
            {
              split: 'horizontal',
              ratio: 0.27,
              children: [{ terminal: 't5' }, { terminal: 't6' }],
            },
          ],
        },
      ],
    };

    const sizes: Array<[number, number]> = [
      [1000, 600],
      [999, 599],
      [1365, 767],
      [1441, 899],
      [1920, 1080],
      [333.4, 211.7],
      [79, 53],
    ];

    for (const [w, h] of sizes) {
      const layout = assertPartitionInvariants(tree, w, h);
      expect(layout.panes.size).toBe(6);
      expect(layout.dividers).toHaveLength(5);
    }

    // Verify per-pixel exact coverage (every single pixel painted exactly once) on an odd grid.
    const gridW = 79;
    const gridH = 53;
    const layout = computePixelLayout(tree, gridW, gridH);
    const hits = new Uint8Array(gridW * gridH);
    const mark = (r: PixelRect) => {
      for (let y = r.y; y < r.y + r.h; y++) {
        for (let x = r.x; x < r.x + r.w; x++) {
          hits[y * gridW + x]++;
        }
      }
    };
    for (const p of layout.panes.values()) mark(p);
    for (const d of layout.dividers) mark(d);
    for (let i = 0; i < hits.length; i++) {
      expect(hits[i]).toBe(1);
    }
  });

  it('handles 0-size, tiny, fractional, and degenerate containers safely without negative dimensions', () => {
    const nested: L.Node = {
      split: 'horizontal',
      ratio: 0.5,
      children: [{ terminal: 't1' }, { split: 'vertical', ratio: 0.5, children: [{ terminal: 't2' }, { terminal: 't3' }] }],
    };

    for (const [w, h] of [
      [0, 0],
      [0, 500],
      [500, 0],
      [1, 1],
      [2, 2],
      [3, 3],
      [4, 4],
      [-50, -10],
      [Number.NaN, Number.POSITIVE_INFINITY],
    ]) {
      assertPartitionInvariants(nested, w, h);
    }

    // Custom divider thickness (0px and 2px) preserves sum invariant.
    assertPartitionInvariants(nested, 999, 599, 0);
    assertPartitionInvariants(nested, 999, 599, 2);

    // splitSpanPx enforces at least 1px per child whenever avail >= 2.
    expect(splitSpanPx(5, 0.1, 1)).toEqual({ first: 1, divider: 1, second: 3 });
    expect(splitSpanPx(5, 0.9, 1)).toEqual({ first: 3, divider: 1, second: 1 });
  });

  it('round-trips drag pointer coordinates to exact integer divider positions with zero jump on commit', () => {
    const split: L.Split = { split: 'horizontal', ratio: 0.5, children: [{ terminal: 't1' }, { terminal: 't2' }] };
    const layout = computePixelLayout(split, 999, 600);
    const divider = layout.dividers[0]!;

    for (const targetPx of [120, 250, 499, 650, 880]) {
      const ratio = ratioFromPointerPx(divider, targetPx + 0.5);
      const previewPos = dividerPositionPx(divider, ratio);
      const committed = computePixelLayout({ ...split, ratio }, 999, 600);
      expect(previewPos).toBe(targetPx);
      expect(committed.dividers[0]!.x).toBe(previewPos);
    }

    // Clamps extreme pointer positions to [0.1, 0.9].
    expect(ratioFromPointerPx(divider, -500)).toBe(0.1);
    expect(ratioFromPointerPx(divider, 5000)).toBe(0.9);
  });

  it('anchors outer-edge panes to 100% while keeping interior edges at exact integer px', () => {
    expect(pixelEdgeSpan(0, 500, 1000)).toBe('500px');
    expect(pixelEdgeSpan(501, 499, 1000)).toBe('calc(100% - 501px)');
    expect(pixelEdgeSpan(0, 1000, 1000)).toBe('100%');

    expect(panePixelStyle({ x: 0, y: 0, w: 499, h: 600 }, 999, 600)).toEqual({
      left: '0px',
      top: '0px',
      width: '499px',
      height: '100%',
    });
    expect(panePixelStyle({ x: 500, y: 0, w: 499, h: 600 }, 999, 600)).toEqual({
      left: '500px',
      top: '0px',
      width: 'calc(100% - 500px)',
      height: '100%',
    });
  });
});

describe('Workspace TabView integer pixel layout integration', () => {
  let host: HTMLDivElement;
  let root: Root;
  let hub: FakeHub;
  let roEntries: Array<{ el: Element; cb: ResizeObserverCallback }>;

  const machine = (id: string, label = id): MachineState => ({
    id,
    label,
    kind: 'local',
    enabled: true,
    status: 'ready',
    updated_at: 0,
    info: { version: '1', hostname: label, os: 'darwin', arch: 'arm64', home: '/home/u', user: 'u' },
  });

  function pointerEvent(type: string, init: MouseEventInit = {}): Event {
    const Ctor = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
    return new Ctor(type, { bubbles: true, cancelable: true, button: 0, ...init });
  }

  beforeEach(() => {
    roEntries = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly cb: ResizeObserverCallback) {}
        observe(el: Element) {
          roEntries.push({ el, cb: this.cb });
        }
        disconnect() {}
      },
    );
    definePlugins([]);
    useSettings.setState({ loaded: true, values: {} });
    useStore.setState({
      machineId: 'm',
      machines: { m: machine('m', 'local') },
      order: ['m'],
      viewOnly: false,
      zoomed: undefined,
    });
    hub = new FakeHub();
    hub.machine('m', [FakeHub.term('t1', { cwd: '/home/u' }), FakeHub.term('t2', { cwd: '/home/u' })], {
      version: 2,
      workspaces: [
        {
          id: 'ws1',
          name: 'Main',
          cwd: '/home/u',
          tabs: [
            {
              name: 'Split',
              root: { split: 'horizontal', ratio: 0.5, children: [{ terminal: 't1' }, { terminal: 't2' }] },
              focused: 't1',
            },
          ],
          selected: 0,
        },
      ],
      selected: 0,
    });
    hub.install();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function mount() {
    await act(async () => {
      hub.model.subscribe('m');
      await settle();
    });
    await act(async () => {
      root.render(createElement(Workspace));
    });
    await act(async () => settle());
  }

  it('falls back to % positioning before measurement, then switches to exact integer px on ResizeObserver', async () => {
    await mount();
    const panesEl = host.querySelector<HTMLElement>('.tab-panes')!;
    const paneEls = [...host.querySelectorAll<HTMLElement>('.pane')];
    expect(paneEls).toHaveLength(2);
    // Unmeasured 0x0 fallback uses % so panes never collapse.
    expect(paneEls[0]!.style.left).toBe('0%');
    expect(paneEls[0]!.style.width).toBe('50%');
    expect(paneEls[1]!.style.left).toBe('50%');
    expect(paneEls[1]!.style.width).toBe('50%');

    // Measure odd width 999x600 via ResizeObserver -> exact integer px + 1px explicit divider.
    vi.spyOn(panesEl, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 999,
      bottom: 600,
      width: 999,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    await act(async () => {
      for (const { el, cb } of roEntries) {
        if (el === panesEl) {
          cb([{ contentRect: { width: 999, height: 600 } } as ResizeObserverEntry], {} as ResizeObserver);
        }
      }
    });

    const measuredPanes = [...host.querySelectorAll<HTMLElement>('.pane')];
    expect(measuredPanes[0]!.style.left).toBe('0px');
    expect(measuredPanes[0]!.style.width).toBe('499px');
    expect(measuredPanes[1]!.style.left).toBe('500px');
    expect(measuredPanes[1]!.style.width).toBe('calc(100% - 500px)');

    const divider = host.querySelector<HTMLElement>('.split-divider')!;
    expect(divider).not.toBeNull();
    expect(divider.style.left).toBe('499px');
    expect(divider.style.width).toBe('1px');

    const handle = host.querySelector<HTMLElement>('.split-handle')!;
    expect(handle.style.getPropertyValue('--split-pos')).toBe('499px');

    // Dragging handle snaps --split-pos to exact integer px and commits with zero jump.
    await act(async () => {
      handle.dispatchEvent(pointerEvent('pointerdown', { clientX: 499, clientY: 300 }));
      window.dispatchEvent(pointerEvent('pointermove', { clientX: 650.4, clientY: 300 }));
    });
    expect(handle.style.getPropertyValue('--split-pos')).toBe('650px');

    await act(async () => {
      window.dispatchEvent(pointerEvent('pointerup', { clientX: 650.4, clientY: 300 }));
      await settle();
    });
    expect(host.querySelector<HTMLElement>('.split-divider')!.style.left).toBe('650px');
    expect(host.querySelector<HTMLElement>('.split-handle')!.style.getPropertyValue('--split-pos')).toBe('650px');
  });

  // A double click on a split's handle shares it equally again: the ratio
  // a split starts with (term/layout.ts), saved in the layout like a drag's.
  it('shares a split equally again on a double click of its handle, the press before it leaving the ratio', async () => {
    const ratio = () => {
      const saved = hub.layout('m')?.workspaces[0].tabs[0].root;
      return saved && 'ratio' in saved ? saved.ratio : undefined;
    };
    await mount();
    const panesEl = host.querySelector<HTMLElement>('.tab-panes')!;
    const rect = { left: 0, top: 0, right: 1000, bottom: 600, width: 1000, height: 600, x: 0, y: 0, toJSON: () => ({}) };
    vi.spyOn(panesEl, 'getBoundingClientRect').mockReturnValue(rect);
    await act(async () => {
      for (const { el, cb } of roEntries) {
        if (el === panesEl) cb([{ contentRect: { width: 1000, height: 600 } } as ResizeObserverEntry], {} as ResizeObserver);
      }
    });
    const handle = () => host.querySelector<HTMLElement>('.split-handle')!;
    await act(async () => {
      handle().dispatchEvent(pointerEvent('pointerdown', { clientX: 500, clientY: 300 }));
      window.dispatchEvent(pointerEvent('pointermove', { clientX: 700, clientY: 300 }));
      window.dispatchEvent(pointerEvent('pointerup', { clientX: 700, clientY: 300 }));
      await settle();
    });
    expect(ratio()).toBeCloseTo(0.7, 2);
    await act(async () => {
      // A double click's presses move nothing: the ratio stays until it.
      handle().dispatchEvent(pointerEvent('pointerdown', { clientX: 700, clientY: 300 }));
      window.dispatchEvent(pointerEvent('pointerup', { clientX: 700, clientY: 300 }));
      await settle();
    });
    expect(ratio()).toBeCloseTo(0.7, 2);
    await act(async () => {
      handle().dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await settle();
    });
    expect(ratio()).toBe(0.5);
    expect(host.querySelector<HTMLElement>('.split-divider')!.style.left).toBe('500px');
  });

  it('keeps explicit 1px interior dividers visible in viewOnly mode and removes them when zoomed', async () => {
    useStore.setState({ viewOnly: true });
    await mount();
    expect(host.querySelectorAll('.split-divider')).toHaveLength(1);
    expect(host.querySelectorAll('.split-handle')).toHaveLength(0);

    await act(async () => {
      useStore.setState({ zoomed: { m: 'm', pane: 't1' } });
    });
    expect(host.querySelectorAll('.split-divider')).toHaveLength(0);
    expect(host.querySelectorAll('.pane:not(.kept)')).toHaveLength(1);
    expect(host.querySelectorAll('.pane.kept')).toHaveLength(1);
  });
});
