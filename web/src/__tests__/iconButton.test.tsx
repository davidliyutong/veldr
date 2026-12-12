// @vitest-environment jsdom
//
// The kit's IconButton (web/src/ui/IconButton.tsx): its size comes from
// where it is (a row's 'sm', else 'md'), never from its caller; its label is
// its name and its tooltip, with a command's key; a reason it cannot act
// makes it aria-disabled (still focusable) and keeps its press from acting;
// a toggle says pressed; what it opens it says; data-* attributes pass
// through. And the kit's own buttons drawn with it.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createRef, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Pencil, Trash2 } from 'lucide-react';

import { t } from '../i18n';
import { configureTooltips, CopyButton, Dialog, disabledReasonText, IconButton, RefreshButton } from '../ui';
import { IconButtonSize } from '../ui/IconButton';
import { resetOverlays } from '../ui/overlay';
import { tooltipText } from './tooltipText';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetOverlays();
  configureTooltips({ shortcut: () => '' });
  vi.useRealTimers();
});

const render = (el: ReactElement) => act(() => root.render(el));
const q = (sel: string) => document.querySelector<HTMLButtonElement>(sel)!;
const click = (el: HTMLElement) => act(() => el.click());
function key(el: HTMLElement, k: string) {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
  act(() => void el.dispatchEvent(e));
  return e;
}

describe('IconButton', () => {
  it('takes its size from where it is: md by default, sm in a row', () => {
    render(
      <div>
        <IconButton icon={Pencil} label="Rename" data-b="head" />
        <IconButtonSize.Provider value="sm">
          <span>
            <IconButton icon={Pencil} label="Rename" data-b="row" />
          </span>
        </IconButtonSize.Provider>
      </div>,
    );
    const head = q('[data-b="head"]');
    const row = q('[data-b="row"]');
    expect(head.className).toBe('ui-icon-button');
    expect(head.dataset.size).toBe('md');
    expect(row.dataset.size).toBe('sm');
    // A lucide icon, hidden from assistive technology: the label names it.
    expect(head.querySelector('svg.lucide')?.getAttribute('aria-hidden')).toBe('true');
    expect(head.type).toBe('button');
  });

  it('has no size of its caller', () => {
    // @ts-expect-error: the size is where it is, not a prop.
    render(<IconButton icon={Pencil} label="Rename" size="sm" data-b="x" />);
    expect(q('[data-b="x"]').dataset.size).toBe('md');
  });

  it('draws an element given as its icon as it is', () => {
    render(<IconButton icon={<svg data-icon="own" />} label="Own" data-b="x" />);
    expect(q('[data-b="x"]').querySelector('[data-icon="own"]')).not.toBeNull();
  });

  it('is named by its label, which its tooltip shows with the key of its command', () => {
    configureTooltips({ shortcut: (c) => (c === 'file.rename' ? 'F2' : '') });
    render(
      <div>
        <IconButton icon={Pencil} label="Rename" command="file.rename" data-b="cmd" />
        <IconButton icon={Pencil} label="Rename" shortcut="⌘R" data-b="key" />
      </div>,
    );
    expect(q('[data-b="cmd"]').getAttribute('aria-label')).toBe('Rename');
    expect(q('[data-b="cmd"]').hasAttribute('title')).toBe(false);
    expect(tooltipText(q('[data-b="cmd"]'))).toBe('RenameF2');
    expect(tooltipText(q('[data-b="key"]'))).toBe('Rename⌘R');
  });

  it('says more in its tooltip than its name when told to, its label still its name', () => {
    render(<IconButton icon={Pencil} label="Collapse" tooltip="Collapse: close this window, the program goes on" data-b="x" />);
    expect(q('[data-b="x"]').getAttribute('aria-label')).toBe('Collapse');
    expect(tooltipText(q('[data-b="x"]'))).toBe('Collapse: close this window, the program goes on');
  });

  it('presses on a click, and on Enter or Space as the browser makes them clicks', () => {
    const onPress = vi.fn();
    render(<IconButton icon={Pencil} label="Rename" onPress={onPress} data-b="x" />);
    click(q('[data-b="x"]'));
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(onPress.mock.calls[0]![0].type).toBe('click');
  });

  it('lets the click reach the row around it', () => {
    const row = vi.fn();
    const onPress = vi.fn();
    render(
      <div onClick={row} onMouseDown={row}>
        <IconButton icon={Pencil} label="Rename" onPress={onPress} data-b="x" />
      </div>,
    );
    act(() => void q('[data-b="x"]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    click(q('[data-b="x"]'));
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(row).toHaveBeenCalledTimes(2);
  });

  it('cannot act with a reason: aria-disabled, focusable, its press stopped, the reason in its tooltip', () => {
    const onPress = vi.fn();
    const around = vi.fn();
    render(
      <div onClick={around}>
        <IconButton icon={Trash2} label="Delete" disabledReason="offline" onPress={onPress} data-b="x" />
      </div>,
    );
    const b = q('[data-b="x"]');
    expect(b.getAttribute('aria-disabled')).toBe('true');
    expect(b.disabled).toBe(false);
    act(() => b.focus());
    expect(document.activeElement).toBe(b);
    click(b);
    expect(onPress).not.toHaveBeenCalled();
    expect(around).not.toHaveBeenCalled();
    expect(key(b, 'Enter').defaultPrevented).toBe(true);
    expect(key(b, ' ').defaultPrevented).toBe(true);
    expect(tooltipText(b)).toBe(`Delete${disabledReasonText('offline')}`);

    render(
      <div onClick={around}>
        <IconButton icon={Trash2} label="Delete" disabledReason={{ text: 'Being deleted' }} onPress={onPress} data-b="x" />
      </div>,
    );
    expect(tooltipText(q('[data-b="x"]'))).toBe('DeleteBeing deleted');

    // Able again: it acts.
    render(<IconButton icon={Trash2} label="Delete" onPress={onPress} data-b="x" />);
    expect(q('[data-b="x"]').hasAttribute('aria-disabled')).toBe(false);
    click(q('[data-b="x"]'));
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('says whether a toggle is on, whether it is destructive, and what it opens', () => {
    render(
      <div>
        <IconButton icon={Pencil} label="Wrap" pressed data-b="on" />
        <IconButton icon={Pencil} label="Wrap" pressed={false} data-b="off" />
        <IconButton icon={Pencil} label="Plain" data-b="plain" />
        <IconButton icon={Trash2} label="Delete" danger data-b="danger" />
        <IconButton icon={Pencil} label="More" hasPopup="menu" expanded controls="menu-1" data-b="menu" />
        <IconButton icon={Pencil} label="Refresh" busy data-b="busy" />
      </div>,
    );
    expect(q('[data-b="on"]').getAttribute('aria-pressed')).toBe('true');
    expect(q('[data-b="off"]').getAttribute('aria-pressed')).toBe('false');
    const plain = q('[data-b="plain"]');
    for (const a of ['aria-pressed', 'aria-haspopup', 'aria-expanded', 'aria-controls', 'aria-busy', 'aria-disabled', 'data-danger'])
      expect(plain.hasAttribute(a)).toBe(false);
    expect(q('[data-b="danger"]').hasAttribute('data-danger')).toBe(true);
    const menu = q('[data-b="menu"]');
    expect(menu.getAttribute('aria-haspopup')).toBe('menu');
    expect(menu.getAttribute('aria-expanded')).toBe('true');
    expect(menu.getAttribute('aria-controls')).toBe('menu-1');
    expect(q('[data-b="busy"]').getAttribute('aria-busy')).toBe('true');
  });

  it('passes data-* attributes, its id, tab index and ref through', () => {
    const ref = createRef<HTMLButtonElement>();
    render(<IconButton icon={Pencil} label="Rename" id="rn" tabIndex={-1} ref={ref} data-action="rename" data-count={3} />);
    const b = q('#rn');
    expect(ref.current).toBe(b);
    expect(b.tabIndex).toBe(-1);
    expect(b.dataset.action).toBe('rename');
    expect(b.dataset.count).toBe('3');
  });
});

describe("the kit's buttons drawn with it", () => {
  it("draw a dialog's close button", async () => {
    const onCancel = vi.fn();
    // The dialog gives its first control the keyboard in a microtask.
    await act(async () =>
      root.render(
        <Dialog title="Edit" onCancel={onCancel}>
          <p>Body</p>
        </Dialog>,
      ),
    );
    const close = q('.modal-head .ui-icon-button');
    expect(close.getAttribute('aria-label')).toBe(t('dialog.cancel'));
    expect(close.dataset.size).toBe('md');
    click(close);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('draw the copy button, which passes its data-* through and shows it copied', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    try {
      render(<CopyButton text="abc" label="Copy name" data-action="copy" />);
      const b = q('[data-action="copy"]');
      expect(b.className).toBe('ui-icon-button');
      expect(b.getAttribute('aria-label')).toBe('Copy name');
      await act(async () => b.click());
      expect(writeText).toHaveBeenCalledWith('abc');
      expect(b.dataset.copied).toBe('true');
      // With its name it is a button with text.
      render(<CopyButton text="abc" withText className="ghost" data-action="copy" />);
      expect(q('[data-action="copy"]').className).toBe('sm ui-copy-text ghost');
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('draw the refresh button, busy and unable to refresh while a refresh runs', () => {
    const onRefresh = vi.fn();
    render(<RefreshButton state={{ busy: false }} onRefresh={onRefresh} />);
    const b = q('.ui-refresh .ui-icon-button');
    expect(b.getAttribute('aria-label')).toBe(t('ui.refresh'));
    click(b);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    render(<RefreshButton state={{ busy: true }} onRefresh={onRefresh} />);
    expect(b.getAttribute('aria-busy')).toBe('true');
    expect(b.getAttribute('aria-disabled')).toBe('true');
    expect(b.querySelector('.spin')).not.toBeNull();
    click(b);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});
