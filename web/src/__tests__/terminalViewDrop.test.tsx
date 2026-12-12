// @vitest-environment jsdom
//
// A terminal's view is a drop target of the kit (components/TerminalView.tsx,
// ui/DropTarget.tsx): files and folders of its machine dragged over it
// outline it and say what releasing does; released, their paths go into the
// terminal, which becomes the focused one. A paste of files cut (⌘V after
// ⌘X) does what their drop does, and any other paste is the pane's own.
// The pane is a stand-in that records what it is told.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, retry: () => {} } }));

const { made } = vi.hoisted(() => ({
  made: [] as Array<{ pasted: string[]; focuses: number; o: Record<string, (...a: unknown[]) => unknown> }>,
}));
vi.mock('../vt/pane', () => ({
  TermPane: class {
    attached = false;
    pasted: string[] = [];
    focuses = 0;
    o: Record<string, (...a: unknown[]) => unknown>;
    constructor(_h: HTMLElement, _c: HTMLCanvasElement, _t: HTMLTextAreaElement, o: Record<string, (...a: unknown[]) => unknown>) {
      this.o = o;
      made.push(this);
    }
    focus() {
      this.focuses++;
    }
    setShown() {}
    setAppearance() {}
    type() {}
    paste(text: string) {
      this.pasted.push(text);
    }
    openFind() {}
    screenText() {
      return '';
    }
    scrollTo() {}
    dispose() {}
  },
}));

import { TerminalView } from '../components/TerminalView';
import { useStore } from '../state/store';
import { pathRef } from '../objects';
import { endObjectDrag, objectClipboardData, startObjectDrag } from '../ui/objectTransfer';
import { hideDropHint } from '../ui/DropTarget';
import { FakeHub, settle } from './fakeTerms';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const activated = vi.fn();

beforeEach(async () => {
  made.length = 0;
  activated.mockClear();
  useStore.setState({ viewOnly: false });
  const hub = new FakeHub();
  hub.machine('a', [FakeHub.term('t1', { pid: 200, cwd: '/home/u/proj' })], {
    version: 2,
    workspaces: [{ id: 'w1', name: '', cwd: '/home/u', tabs: [{ root: { terminal: 't1' }, focused: 't1' }], selected: 0 }],
    selected: 0,
  });
  hub.install().subscribe('a');
  await settle();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(TerminalView, { m: 'a', terminal: 't1', focused: true, onActivate: activated })));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  endObjectDrag();
  hideDropHint();
});

/** A drag of files of machine m, as the explorer's rows start one. */
function drag(m: string, paths: string[]) {
  const data = new Map<string, string>();
  const dt = {
    dropEffect: 'none',
    get types() {
      return [...data.keys()];
    },
    setData: (k: string, v: string) => void data.set(k, v),
    getData: (k: string) => data.get(k) ?? '',
    items: [],
  } as unknown as DataTransfer;
  startObjectDrag(
    dt,
    paths.map((p) => pathRef(m, p)),
  );
  return dt;
}

async function fire(el: Element, type: string, dt: DataTransfer) {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'dataTransfer', { value: dt });
  await act(async () => void el.dispatchEvent(ev));
  return ev;
}

describe('a terminal’s view', () => {
  it('takes its machine’s files dropped on it as their paths, saying so first, and takes the keyboard', async () => {
    const term = host.querySelector<HTMLElement>('.term-host')!;
    const dt = drag('a', ['/home/u/my file.txt']);
    expect((await fire(term, 'dragover', dt)).defaultPrevented).toBe(true);
    expect(term.getAttribute('data-drop')).toBe('accept');
    expect(term.querySelector('.ui-drop-overlay')).not.toBeNull();
    expect(document.querySelector('.ui-drop-hint')?.textContent).toBe('Insert its path');
    await fire(term, 'drop', dt);
    await act(async () => void (await settle()));
    expect(made[0].pasted).toEqual(["'/home/u/my file.txt' "]);
    expect(activated).toHaveBeenCalledTimes(1);
    expect(made[0].focuses).toBeGreaterThan(0);
    expect(term.hasAttribute('data-drop')).toBe(false);
  });

  it('pastes files cut as their drop does, and leaves any other paste to the pane', async () => {
    const onPasteData = made[0].o.onPasteData as (dt: Pick<DataTransfer, 'types' | 'getData'>) => Promise<string | undefined> | undefined;
    const clip = (data: Record<string, string>) => ({ types: Object.keys(data), getData: (k: string) => data[k] ?? '' });
    expect(await onPasteData(clip(objectClipboardData([pathRef('a', '/home/u/a.txt')])))).toBe('/home/u/a.txt ');
    expect(onPasteData(clip({ 'text/plain': 'echo hi' }))).toBeUndefined();
  });

  it('on a view-only page refuses a drop, saying why', async () => {
    useStore.setState({ viewOnly: true });
    const term = host.querySelector<HTMLElement>('.term-host')!;
    const dt = drag('a', ['/home/u/a.txt']);
    await fire(term, 'dragover', dt);
    expect(term.getAttribute('data-drop')).toBe('refuse');
    expect(document.querySelector('.ui-drop-hint')?.textContent).toBe('This page is view only.');
    await fire(term, 'drop', dt);
    expect(made[0].pasted).toEqual([]);
  });
});
