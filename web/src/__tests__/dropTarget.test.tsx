// @vitest-environment jsdom
//
// The kit's drop targets and what carries objects to them
// (ui/DropTarget.tsx, ui/objectTransfer.ts): a drag of objects names their
// kinds in its types and is known whole in its own window; a target takes
// the kinds it names, outlines itself and says by the pointer what
// releasing does, or why it does nothing; a paste of objects cut (⌘X) is
// the drop's keyboard way; rows of the kit's collections that stand for
// objects are dragged and cut as them.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useState, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import '../i18n';
import { t } from '../i18n';
import { isMac } from '../commands/keys';
import { OBJECTS_MIME, pathRef, type ObjectRef } from '../objects';
import { List, RowContent, setToastSink } from '../ui';
import { hideDropHint, pastedObjects, useDropTarget, type DropTargetOptions, type ObjectDrop } from '../ui/DropTarget';
import {
  clearCut,
  clipboardObjects,
  cutObjects,
  cutRefs,
  dragOffer,
  endObjectDrag,
  isCut,
  markCut,
  objectClipboardData,
  objectKindType,
  objectText,
  pathRefs,
  startObjectDrag,
  writeClipboard,
} from '../ui/objectTransfer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A drag's data as Chromium keeps it: types in the order set. */
class FakeTransfer {
  data = new Map<string, string>();
  dropEffect = 'none';
  effectAllowed = 'all';
  files: File[] = [];
  items: DataTransferItem[] = [];
  get types() {
    return [...this.data.keys()];
  }
  setData(type: string, value: string) {
    this.data.set(type, value);
  }
  getData(type: string) {
    return this.data.get(type) ?? '';
  }
}

const dt = () => new FakeTransfer() as unknown as DataTransfer & FakeTransfer;

function fire(el: Element, type: string, data: DataTransfer, init: { altKey?: boolean; clientX?: number; clientY?: number } = {}) {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(ev, { clientX: init.clientX ?? 10, clientY: init.clientY ?? 10, altKey: !!init.altKey });
  Object.defineProperty(ev, 'dataTransfer', { value: data });
  act(() => void el.dispatchEvent(ev));
  return ev;
}

const FILE: ObjectRef = pathRef('a', '/w/notes.md');
const DIR: ObjectRef = pathRef('a', '/w/src', true);
const COMMIT: ObjectRef = { kind: 'commit', m: 'a', repo: '/w', hash: 'abc123' };

let host: HTMLDivElement;
let root: Root;
const toasts: string[] = [];
const realExec = document.execCommand;

/** The page's clipboard writes, as Chromium makes them: execCommand('copy')
 * dispatches a copy event the page fills (jsdom has none). */
function stubCopy(written: Record<string, string> = {}) {
  const exec = vi.fn(() => {
    const ev = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'clipboardData', { value: { setData: (k: string, v: string) => (written[k] = v) } });
    document.body.dispatchEvent(ev);
    return true;
  });
  document.execCommand = exec;
  return exec;
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  toasts.length = 0;
  setToastSink((msg) => (toasts.push(msg), 1));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  endObjectDrag();
  clearCut();
  hideDropHint();
  document.execCommand = realExec;
});

const hint = () => document.querySelector<HTMLElement>('.ui-drop-hint');

describe('objects carried', () => {
  it('names the kinds of a drag in its types, and knows a drag of this window whole', () => {
    const data = dt();
    startObjectDrag(data, [FILE, DIR]);
    expect(data.types).toEqual([OBJECTS_MIME, objectKindType('file'), objectKindType('dir')]);
    expect(dragOffer(data)).toEqual({ refs: [FILE, DIR], kinds: new Set(['file', 'dir']), files: false, alt: false });
    // From another window: the kinds only, the objects at the drop.
    endObjectDrag();
    expect(dragOffer(data, true)).toEqual({ kinds: new Set(['file', 'dir']), files: false, alt: true });
    // A drag of files from the computer, and one of text.
    const files = dt();
    files.setData('Files', '');
    expect(dragOffer(files)).toEqual({ kinds: new Set(), files: true, alt: false });
    const text = dt();
    text.setData('text/plain', 'hi');
    expect(dragOffer(text)).toBeUndefined();
  });

  it('says what objects name as text and finds the files of one machine', () => {
    expect(
      [FILE, COMMIT, { kind: 'process', m: 'a', pid: 42 } as ObjectRef, { kind: 'chat', m: 'a', chat: 'c' } as ObjectRef].map(objectText),
    ).toEqual(['/w/notes.md', 'abc123', '42', '']);
    expect(pathRefs([FILE, DIR])).toEqual({ m: 'a', paths: ['/w/notes.md', '/w/src'], dirs: new Set(['/w/src']) });
    expect(pathRefs([FILE, pathRef('b', '/x')])).toBeUndefined();
    expect(pathRefs([FILE, COMMIT])).toBeUndefined();
  });

  it('puts cut objects on the clipboard with their text, and shows them cut until something else is copied', () => {
    const data = objectClipboardData([FILE, DIR]);
    expect(data['text/plain']).toBe('/w/notes.md\n/w/src');
    expect(clipboardObjects({ types: Object.keys(data), getData: (k) => data[k] })).toEqual([FILE, DIR]);
    expect(clipboardObjects({ types: ['text/plain'], getData: () => '/w' })).toBeUndefined();
    // A paste as plain text only (Ctrl+Shift+V) of what was written here.
    expect(clipboardObjects({ types: ['text/plain'], getData: () => '/w/notes.md\n/w/src' })).toEqual([FILE, DIR]);

    const written: Record<string, string> = {};
    stubCopy(written);
    const seen = vi.fn();
    document.addEventListener('copy', seen);
    expect(cutObjects([FILE])).toBe(true);
    // Its own copy reaches nothing else, and did not forget the cut.
    expect(seen).not.toHaveBeenCalled();
    document.removeEventListener('copy', seen);
    expect(Object.keys(written).sort()).toEqual([OBJECTS_MIME, 'text/plain'].sort());
    expect(cutRefs()).toEqual([FILE]);
    expect([isCut(FILE), isCut(DIR)]).toEqual([true, false]);
    // A copy of anything else since forgets it.
    act(() => void document.body.dispatchEvent(new Event('copy', { bubbles: true })));
    expect(cutRefs()).toBeUndefined();
    markCut([DIR]);
    expect(isCut(DIR)).toBe(true);
  });

  it('writes nothing where the page cannot write the clipboard', () => {
    document.execCommand = () => false;
    expect(writeClipboard({ 'text/plain': 'x' })).toBe(false);
  });
});

function Target({ options, onState }: { options: DropTargetOptions; onState?(hint: string | undefined): void }): ReactElement {
  const drop = useDropTarget<HTMLDivElement>(options);
  onState?.(drop.hint?.text);
  return (
    <div className="target" tabIndex={0} {...drop.props}>
      <span className="inside">content</span>
      {drop.overlay}
    </div>
  );
}

function target(options: Partial<DropTargetOptions> = {}) {
  const dropped: ObjectDrop[] = [];
  const opts: DropTargetOptions = {
    kinds: ['file', 'dir'],
    describe: (offer) =>
      offer.refs?.some((r) => r.m !== 'a') ? { refuse: 'Not on a' } : offer.refs ? `Insert ${offer.refs.length}` : 'Insert',
    onDrop: (d) => void dropped.push(d),
    ...options,
  };
  act(() => root.render(<Target options={opts} />));
  return { el: host.querySelector<HTMLElement>('.target')!, dropped };
}

describe('a drop target', () => {
  it('takes the kinds it names: outlined, its line by the pointer, released with the objects', () => {
    const { el, dropped } = target();
    const data = dt();
    startObjectDrag(data, [FILE, DIR]);
    const over = fire(el, 'dragover', data, { clientX: 100, clientY: 50 });
    expect(over.defaultPrevented).toBe(true);
    expect(data.dropEffect).toBe('copy');
    expect(el.getAttribute('data-drop')).toBe('accept');
    expect(el.querySelector('.ui-drop-overlay')?.getAttribute('data-tone')).toBe('accept');
    expect(hint()?.textContent).toBe('Insert 2');
    expect(hint()?.hidden).toBe(false);
    expect(hint()?.getAttribute('role')).toBe('status');
    expect(fire(el, 'drop', data).defaultPrevented).toBe(true);
    expect(dropped).toEqual([{ refs: [FILE, DIR], dataTransfer: data, alt: false }]);
    expect(el.hasAttribute('data-drop')).toBe(false);
    expect(hint()?.hidden).toBe(true);
  });

  it('lets a drag of other kinds pass it by, unmarked', () => {
    const { el, dropped } = target();
    const data = dt();
    startObjectDrag(data, [FILE, COMMIT]);
    expect(fire(el, 'dragover', data).defaultPrevented).toBe(false);
    expect(el.hasAttribute('data-drop')).toBe(false);
    fire(el, 'drop', data);
    expect(dropped).toEqual([]);
  });

  it('refuses with a reason: outlined without the accent, nothing dropped', () => {
    const { el, dropped } = target();
    const data = dt();
    startObjectDrag(data, [pathRef('b', '/x')]);
    expect(fire(el, 'dragover', data).defaultPrevented).toBe(true);
    expect(data.dropEffect).toBe('none');
    expect(el.getAttribute('data-drop')).toBe('refuse');
    expect(hint()?.textContent).toBe('Not on a');
    expect(hint()?.dataset.tone).toBe('refuse');
    fire(el, 'drop', data);
    expect(dropped).toEqual([]);
  });

  it('asks again at the drop about a drag from another window, whose objects it learns only then', () => {
    const { el, dropped } = target();
    const data = dt();
    startObjectDrag(data, [pathRef('b', '/x')]);
    endObjectDrag();
    fire(el, 'dragover', data);
    expect(hint()?.textContent).toBe('Insert');
    fire(el, 'drop', data);
    expect(dropped).toEqual([]);
    expect(toasts).toEqual(['Not on a']);
  });

  it('takes files from the computer only when it says so', () => {
    const files = dt();
    files.setData('Files', '');
    const none = target({ describe: () => 'Upload' });
    expect(fire(none.el, 'dragover', files).defaultPrevented).toBe(false);
    const { el, dropped } = target({ files: true, describe: (o) => (o.files ? 'Upload' : undefined) });
    expect(fire(el, 'dragover', files).defaultPrevented).toBe(true);
    expect(hint()?.textContent).toBe('Upload');
    fire(el, 'drop', files);
    expect(dropped).toEqual([{ dataTransfer: files, alt: false }]);
  });

  it('goes unmarked when the drag leaves it, not when it moves onto its own content', () => {
    const { el } = target();
    const data = dt();
    startObjectDrag(data, [FILE]);
    fire(el, 'dragover', data);
    const leave = (to: Element | null) => {
      const ev = new Event('dragleave', { bubbles: true });
      Object.defineProperty(ev, 'relatedTarget', { value: to });
      act(() => void el.dispatchEvent(ev));
    };
    leave(el.querySelector('.inside'));
    expect(el.getAttribute('data-drop')).toBe('accept');
    leave(document.body);
    expect(el.hasAttribute('data-drop')).toBe(false);
    expect(hint()?.hidden).toBe(true);
  });

  it('does on a paste of objects cut what their drop does; text pastes as text', () => {
    const { el, dropped } = target();
    const paste = (data: Record<string, string>) => {
      const ev = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'clipboardData', { value: { types: Object.keys(data), getData: (k: string) => data[k] ?? '' } });
      act(() => void el.dispatchEvent(ev));
      return ev;
    };
    markCut([FILE]);
    expect(paste(objectClipboardData([FILE])).defaultPrevented).toBe(true);
    expect(dropped).toEqual([{ refs: [FILE], alt: false, paste: true }]);
    // Pasted: no longer shown cut.
    expect(cutRefs()).toBeUndefined();
    expect(paste(objectClipboardData([pathRef('b', '/x')])).defaultPrevented).toBe(true);
    expect(toasts).toEqual(['Not on a']);
    expect(paste(objectClipboardData([COMMIT])).defaultPrevented).toBe(false);
    expect(paste({ 'text/plain': 'hello' }).defaultPrevented).toBe(false);
    expect(dropped).toHaveLength(1);
    // For a target that reads its own pastes (a field, a terminal).
    const own = pastedObjects(
      { kinds: ['file'], describe: () => 'Attach' },
      { types: [OBJECTS_MIME], getData: () => objectClipboardData([FILE])[OBJECTS_MIME] },
    );
    expect(own?.hint.text).toBe('Attach');
  });
});

interface Row {
  id: string;
}

function Rows({ refOf = true }: { refOf?: boolean }): ReactElement {
  const [items] = useState<Row[]>([{ id: 'a.txt' }, { id: 'b.txt' }, { id: 'c.txt' }]);
  return (
    <List
      label="Files"
      items={items}
      getKey={(r) => r.id}
      textValue={(r) => r.id}
      refOf={refOf ? (r) => pathRef('a', `/w/${r.id}`) : undefined}
      multiple
      renderRow={(r) => <RowContent title={r.id} />}
    />
  );
}

describe('rows of the kit’s collections', () => {
  const rowEl = (id: string) => host.querySelector<HTMLElement>(`[role="row"][data-sel-id="${id}"]`)!;
  const click = (el: Element, init: MouseEventInit = {}) =>
    act(() => void el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init })));

  it('are dragged as their objects: the row, or the selection it is part of', () => {
    act(() => root.render(<Rows />));
    expect(rowEl('a.txt').getAttribute('draggable')).toBe('true');
    const one = dt();
    fire(rowEl('b.txt'), 'dragstart', one);
    expect(dragOffer(one)?.refs).toEqual([pathRef('a', '/w/b.txt')]);
    click(rowEl('a.txt'), isMac ? { metaKey: true } : { ctrlKey: true });
    click(rowEl('c.txt'), isMac ? { metaKey: true } : { ctrlKey: true });
    const several = dt();
    fire(rowEl('c.txt'), 'dragstart', several);
    expect(dragOffer(several)?.refs).toEqual([pathRef('a', '/w/a.txt'), pathRef('a', '/w/c.txt')]);
  });

  it('are not dragged without objects', () => {
    act(() => root.render(<Rows refOf={false} />));
    expect(rowEl('a.txt').hasAttribute('draggable')).toBe(false);
  });

  it('are cut with ⌘X (Ctrl+X), shown cut, and Escape leaves the cut', () => {
    const exec = stubCopy();
    act(() => root.render(<Rows />));
    const row = rowEl('b.txt');
    act(() => row.focus());
    const key = (init: KeyboardEventInit) => {
      const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      act(() => void row.dispatchEvent(ev));
      return ev;
    };
    expect(key({ key: 'x', ...(isMac ? { metaKey: true } : { ctrlKey: true }) }).defaultPrevented).toBe(true);
    expect(exec).toHaveBeenCalledWith('copy');
    expect(cutRefs()).toEqual([pathRef('a', '/w/b.txt')]);
    expect(rowEl('b.txt').hasAttribute('data-cut')).toBe(true);
    expect(rowEl('a.txt').hasAttribute('data-cut')).toBe(false);
    expect(toasts).toEqual([t('ui.drop.cut', { n: 1, key: isMac ? '⌘V' : 'Ctrl+V' })]);
    key({ key: 'Escape' });
    expect(cutRefs()).toBeUndefined();
    expect(rowEl('b.txt').hasAttribute('data-cut')).toBe(false);
  });
});
