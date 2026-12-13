// @vitest-environment jsdom
//
// A pointer drag (drag.ts: panes, tabs, panels) says under its ghost what
// releasing on the target under the pointer does, with the kit's line
// (ui/DropTarget.tsx showDropHint), as every drop target says it; the line
// goes with the target and with the drag.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {} } }));

import '../i18n';
import { trackDrag } from '../workbench/drag';
import { paneDropText } from '../workbench/paneDrag';

const hint = () => document.querySelector<HTMLElement>('.ui-drop-hint');

function pointer(type: string, x: number, y: number) {
  act(
    () =>
      void window.dispatchEvent(
        new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, clientX: x, clientY: y, screenX: x, screenY: y }),
      ),
  );
}

afterEach(() => document.body.replaceChildren());

describe('a pointer drag', () => {
  it('says under its ghost what releasing on the target does, and only there', async () => {
    const drop = vi.fn(async () => {});
    trackDrag<string>(
      { clientX: 10, clientY: 10, screenX: 10, screenY: 10, pointerId: 1 },
      {
        label: 'zsh',
        find: (x) => (x > 100 ? 'pane' : x > 50 ? 'slot' : undefined),
        marker: () => ({ box: { left: 0, top: 0, width: 10, height: 10 }, zone: 'center' }),
        describe: (tg) => (tg === 'pane' ? 'Swap with this pane' : undefined),
        drop,
      },
    );
    pointer('pointermove', 150, 40);
    expect(document.querySelector('.drag-ghost')?.textContent).toBe('zsh');
    expect(hint()?.hidden).toBe(false);
    expect(hint()?.textContent).toBe('Swap with this pane');
    // Under the ghost (its corner 12 px right of the pointer).
    expect(hint()?.style.transform).toMatch(/^translate\(162px, /);
    // A target the marker says enough about: no line.
    pointer('pointermove', 80, 40);
    expect(hint()?.hidden).toBe(true);
    pointer('pointermove', 150, 40);
    pointer('pointerup', 150, 40);
    expect(hint()?.hidden).toBe(true);
    await act(async () => {});
    expect(drop).toHaveBeenCalledWith('pane');
  });

  it('names what a pane’s drop does by its target', () => {
    const rect = new DOMRect();
    expect(paneDropText({ kind: 'pane', pane: 'p', zone: 'center', rect })).toBe('drop.swap');
    expect(paneDropText({ kind: 'pane', pane: 'p', zone: 'left', rect })).toBe('drop.moveHere');
    expect(paneDropText({ kind: 'tab', ws: 'w', index: 1, rect })).toBe('drop.intoTab');
    expect(paneDropText({ kind: 'newTab', ws: 'w', rect })).toBe('drop.newTab');
    expect(paneDropText({ kind: 'workspace', ws: 'w', rect })).toBe('drop.toWorkspace');
  });
});
