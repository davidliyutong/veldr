// @vitest-environment jsdom
//
// Wave 5C Whiteboard performance & equivalence tests:
// 1. cloneJson (structuredClone) produces identical JSON serialization output
//    to JSON.parse(JSON.stringify(...)), including through #bundle() offline
//    recovery.
// 2. 60 Hz pointermove edits while drawing defer deep-cloning (#dirtyRaw) until
//    10 Hz #flush() / pointer-up, eliminating per-tick triple-cloning.
// 3. #data() shallow-copies immutable files map entries rather than
//    deep-cloning multi-MB data URLs.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conn } from '@host/connection';
import { useStore } from '../../../../renderer/src/state/store';
import { whiteboardApi, type WhiteboardRecord } from '../api';
import { acquireBoard, DRAWING_INTERVAL_MS, dropBoards, type CanvasHandle } from '../board';
import * as sceneMod from '../scene';
import { applyWhiteboardMessage } from '../state';

function makeRecord(overrides: Partial<WhiteboardRecord> = {}): WhiteboardRecord {
  return {
    id: 'board-perf',
    title: 'Perf Board',
    version: 1,
    revision: 1,
    bindingsVersion: 1,
    bytes: 64,
    createdAt: 1000,
    updatedAt: 1000,
    workspaces: [{ machine: 'local', workspace: 'ws-a' }],
    live: { session: 's1', seq: 0 },
    data: {
      elements: [{ id: 'e1', type: 'freedraw', x: 0, y: 0, points: [[0, 0]], version: 1, versionNonce: 1 }],
      appState: { viewBackgroundColor: '#ffffff' },
      files: {
        f1: { id: 'f1', mimeType: 'image/png', dataURL: 'data:image/png;base64,' + 'A'.repeat(4096), created: 1000 },
      },
    },
    ...overrides,
  };
}

describe('whiteboard cloneJson & flush-time cloning (Wave 5C)', () => {
  let sent: Array<Record<string, unknown>>;

  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    useStore.setState({ connected: true });
    vi.spyOn(conn, 'sendNow').mockImplementation((msg: unknown) => {
      const m = msg as Record<string, unknown>;
      sent.push(m);
      if (m.t === 'whiteboard.open') {
        queueMicrotask(() =>
          applyWhiteboardMessage({
            t: 'joined',
            board: m.board as string,
            at: { session: 's1', seq: 0 },
            version: 1,
            by: { kind: 'nobody' },
          }),
        );
      }
      if (m.t === 'whiteboard.claim') {
        queueMicrotask(() =>
          applyWhiteboardMessage({
            t: 'claim',
            board: m.board as string,
            granted: true,
            seq: 0,
          }),
        );
      }
    });
    vi.spyOn(whiteboardApi, 'get').mockImplementation(async () => makeRecord());
  });

  afterEach(() => {
    dropBoards();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function openBoard() {
    const handle = acquireBoard('board-perf', null, 'local', 'pane-1');
    let liveElements: unknown[] = [];
    const canvas: CanvasHandle = {
      apply: vi.fn((els) => {
        liveElements = els;
      }),
      reset: vi.fn((data) => {
        liveElements = data.elements;
      }),
      addFiles: vi.fn(),
      elements: () => liveElements,
      endTextEditing: vi.fn(),
    };
    handle.attach(canvas);
    await vi.advanceTimersByTimeAsync(0);
    handle.restored(handle.scene().elements);
    return { handle, canvas };
  }

  it('matches JSON.parse(JSON.stringify(...)) serialization equivalence including #bundle() recovery', async () => {
    const complex = {
      id: 'stroke-1',
      type: 'freedraw',
      points: [
        [0, 0],
        [10.5, -2.25],
      ],
      nested: { a: 1, keepNull: null, dropUndef: undefined, list: [true, 'x', { k: 'v' }] },
      version: 3,
    };
    expect(JSON.stringify(sceneMod.cloneJson(complex))).toBe(JSON.stringify(JSON.parse(JSON.stringify(complex))));

    // Non-cloneable properties (e.g. functions in customData) fall back to JSON round-trip instead of throwing DataCloneError.
    const withFn = {
      id: 'stroke-fn',
      customData: { label: 'kept', helper: () => 42 },
    };
    expect(sceneMod.cloneJson(withFn)).toEqual({ id: 'stroke-fn', customData: { label: 'kept' } });

    // Verify #bundle() during offline disconnect preserves exact JSON-serialized stroke payload on reconnect.
    const { handle } = await openBoard();
    const raw = {
      id: 'e1',
      type: 'freedraw',
      x: 12,
      y: 34,
      points: [
        [0, 0],
        [12, 34],
      ],
      optional: undefined,
      version: 2,
    };
    handle.changed([raw], { cursorButton: 'down', newElement: raw }, {});
    // Mutate raw in place before going offline: #bundle() must clone the latest values.
    raw.x = 56;
    raw.points.push([56, 78]);
    raw.version = 3;

    // Disconnect while mid-drag triggers #bundle(); mutating raw afterward must not corrupt the bundled batch!
    useStore.setState({ connected: false });
    raw.x = 999;
    raw.version = 99;

    // Reconnect and grant resume claim -> bundled stroke is sent with exact serialized snapshot { x: 56, version: 3 }.
    sent.length = 0;
    useStore.setState({ connected: true });
    await vi.advanceTimersByTimeAsync(50);
    const stroke = sent.find((m) => m.t === 'whiteboard.stroke') as { elements: unknown[] } | undefined;
    expect(stroke).toBeDefined();
    const expected = [
      {
        id: 'e1',
        type: 'freedraw',
        x: 56,
        y: 34,
        points: [
          [0, 0],
          [12, 34],
          [56, 78],
        ],
        version: 3,
      },
    ];
    expect(JSON.stringify(stroke!.elements)).toBe(JSON.stringify(JSON.parse(JSON.stringify(expected))));
  });

  it('defers deep-cloning during 60 Hz pointermove drawing and materializes only at 10 Hz #flush() / pointer-up', async () => {
    const { handle } = await openBoard();
    const cloneSpy = vi.spyOn(sceneMod, 'cloneJson');
    cloneSpy.mockClear();

    // Establish drawing ownership first.
    const shape = { id: 'e1', type: 'freedraw', x: 1, y: 1, points: [[0, 0]], version: 2 };
    handle.changed([shape], { cursorButton: 'down', newElement: shape }, {});
    await vi.advanceTimersByTimeAsync(0); // claim granted -> initial flush
    cloneSpy.mockClear();

    // Simulate 60 pointermove ticks within a single 100 ms drawing flush window (every ~1.5 ms).
    for (let i = 1; i <= 60; i++) {
      shape.x = i * 2;
      shape.y = i * 3;
      shape.points.push([shape.x, shape.y]);
      shape.version = 2 + i;
      handle.changed([shape], { cursorButton: 'down', newElement: shape }, {});
    }

    // Zero cloneJson calls across all 60 pointermove ticks while drawing!
    expect(cloneSpy).toHaveBeenCalledTimes(0);

    // Advance one DRAWING_INTERVAL_MS flush tick -> materializes ONCE with the latest coordinates.
    await vi.advanceTimersByTimeAsync(DRAWING_INTERVAL_MS);
    expect(cloneSpy).toHaveBeenCalledTimes(1);
    const flushedStroke = sent.filter((m) => m.t === 'whiteboard.stroke').at(-1) as { elements: Array<{ x: number; version: number }> };
    expect(flushedStroke.elements[0]).toMatchObject({ id: 'e1', x: 120, version: 62 });

    // Further pointermove + pointer-up materializes once more and sends final state immediately.
    cloneSpy.mockClear();
    shape.x = 200;
    shape.version = 63;
    handle.changed([shape], { cursorButton: 'down', newElement: shape }, {});
    expect(cloneSpy).toHaveBeenCalledTimes(0);

    handle.changed([shape], { cursorButton: 'up' }, {});
    expect(cloneSpy).toHaveBeenCalledTimes(1);
    const finalStroke = sent.filter((m) => m.t === 'whiteboard.stroke').at(-1) as { elements: Array<{ x: number; version: number }> };
    expect(finalStroke.elements[0]).toMatchObject({ id: 'e1', x: 200, version: 63 });
  });

  it('shallow-copies immutable files entries in #data() without deep-cloning data URLs', async () => {
    const { handle } = await openBoard();
    const cloneSpy = vi.spyOn(sceneMod, 'cloneJson');
    cloneSpy.mockClear();

    const first = handle.scene();
    const second = handle.scene();
    const f1First = first.files?.f1 as { id: string; dataURL: string };
    const f1Second = second.files?.f1 as { id: string; dataURL: string };

    // Shallow-copied wrapper objects (distinct objects) sharing the immutable dataURL string,
    // and cloneJson is never called with the files map or dataURL payload.
    expect(f1First).not.toBe(f1Second);
    expect(f1First.dataURL).toBe(f1Second.dataURL);
    for (const [arg] of cloneSpy.mock.calls) {
      expect(JSON.stringify(arg)).not.toContain('data:image/png;base64,');
    }
  });
});
