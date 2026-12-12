// @vitest-environment jsdom
//
// The window's regions (ui/useRegion.ts, React Aria's landmarks): F6 goes
// to the next region in the document's order, Shift+F6 to the one before,
// Alt+F6 to the panes; regions not there (no dock, no panel) are passed
// over; a region gets the keyboard back to what had it last there, else to
// its initial element or its first one, also when what had it last cannot
// take it any more; a modal dialog keeps F6; the notification area is in
// the cycle while it shows something; and F6 in a terminal goes to the
// regions and never to the program, also with no region to go to.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useRef, type ReactElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, retry: () => {} } }));

import { terminalKey } from '../components/TerminalView';
import { t } from '../i18n';
import { NotificationRegion, useOverlay, useRegion, type RegionRole } from '../ui';
import { resetNotifications } from '../ui/notifications';
import { resetOverlays } from '../ui/overlay';
import { PaneInputController, type PaneInputHost } from '../vt/pane/inputController';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const render = (el: ReactElement) => act(() => root.render(el));
const byId = (id: string) => document.getElementById(id)!;
const active = () => document.activeElement?.id || document.activeElement?.getAttribute('aria-label') || document.activeElement?.tagName;

/** Presses F6 (with modifiers) where the keyboard is. */
function f6(mods: KeyboardEventInit = {}) {
  const target = document.activeElement ?? document.body;
  const ev = new KeyboardEvent('keydown', { key: 'F6', code: 'F6', bubbles: true, cancelable: true, ...mods });
  act(() => void target.dispatchEvent(ev));
  return ev;
}

function Region({
  label,
  role,
  initial,
  enabled,
  children,
}: {
  label: string;
  role?: RegionRole;
  initial?: () => HTMLElement | null;
  enabled?: boolean;
  children?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const props = useRegion(ref, { label, role, initialFocus: initial, enabled });
  return (
    <div ref={ref} {...props}>
      {children}
    </div>
  );
}

/** The window's regions as the app draws them, in its order. */
function Shell({ panel = true, dock = true, children }: { panel?: boolean; dock?: boolean; children?: ReactNode }) {
  return (
    <>
      <Region label="Sidebar" role="navigation">
        <button id="s1" />
        <button id="s2" />
      </Region>
      <Region label="Tabs" role="navigation" initial={() => byId('tab2')}>
        <button id="toggle" />
        <div role="tablist">
          <div role="tab" id="tab1" tabIndex={-1} />
          <div role="tab" id="tab2" tabIndex={0} />
        </div>
      </Region>
      <Region label="Panes" role="main" initial={() => document.getElementById('focused-pane')}>
        <div id="kept">
          <div id="old" tabIndex={0} />
        </div>
        <button id="pane-header" />
        <div id="focused-pane" tabIndex={0} />
        {children}
      </Region>
      {panel && (
        <Region label="Panel" role="complementary">
          <button id="p1" />
        </Region>
      )}
      {dock && (
        <Region label="Dock" role="complementary">
          <button id="d1" />
        </Region>
      )}
      <Region label="Status bar" role="contentinfo">
        <button id="st1" />
      </Region>
    </>
  );
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetOverlays();
  resetNotifications();
  document.body.innerHTML = '';
});

describe('F6 through the regions', () => {
  it('goes through every region in order, and back with Shift', () => {
    render(<Shell />);
    const forward = [1, 2, 3, 4, 5, 6, 7].map(() => (f6(), active()));
    expect(forward).toEqual(['s1', 'tab2', 'focused-pane', 'p1', 'd1', 'st1', 's1']);
    const back = [1, 2, 3, 4, 5, 6].map(() => (f6({ shiftKey: true }), active()));
    expect(back).toEqual(['st1', 'd1', 'p1', 'focused-pane', 'tab2', 's1']);
  });

  it('passes over regions that are not there: no panel, no dock', () => {
    render(<Shell panel={false} dock={false} />);
    const forward = [1, 2, 3, 4, 5].map(() => (f6(), active()));
    expect(forward).toEqual(['s1', 'tab2', 'focused-pane', 'st1', 's1']);
    // The dock comes back: between the panes and the status bar.
    render(<Shell panel={false} />);
    act(() => byId('focused-pane').focus());
    f6();
    expect(active()).toBe('d1');
  });

  it('cancels the key it takes', () => {
    render(<Shell />);
    expect(f6().defaultPrevented).toBe(true);
  });

  it('gives each region back to what had the keyboard last there', () => {
    render(<Shell />);
    f6();
    act(() => byId('s2').focus());
    f6();
    expect(active()).toBe('tab2');
    act(() => byId('tab1').focus());
    f6();
    expect(active()).toBe('focused-pane');
    f6({ shiftKey: true });
    expect(active()).toBe('tab1');
    f6({ shiftKey: true });
    expect(active()).toBe('s2');
  });

  it('enters a region whose element that had the keyboard cannot take it now', () => {
    render(<Shell />);
    // A pane of another tab had it, and is kept hidden now.
    act(() => byId('old').focus());
    f6();
    expect(active()).toBe('p1');
    act(() => {
      byId('kept').setAttribute('inert', '');
      byId('old').removeAttribute('tabindex');
    });
    f6({ shiftKey: true });
    expect(active()).toBe('focused-pane');
  });

  it('enters a region at its first element without an initial one, either way, and the region itself when it has none', () => {
    render(
      <>
        <Region label="A" role="navigation">
          <span />
          <button id="a1" disabled />
          <button id="a2" />
          <button id="a3" />
        </Region>
        <Region label="B">
          <span id="b-text">text</span>
        </Region>
      </>,
    );
    f6({ shiftKey: true });
    expect(active()).toBe('B');
    expect(document.activeElement?.getAttribute('tabindex')).toBe('-1');
    f6({ shiftKey: true });
    expect(active()).toBe('a2');
    // Left, the region is focusable no more.
    expect(byId('a2').closest('[data-region]')?.nextElementSibling?.hasAttribute('tabindex')).toBe(false);
    f6();
    expect(active()).toBe('B');
    f6();
    expect(active()).toBe('a2');
  });

  it('goes to the panes with Alt+F6', () => {
    render(<Shell />);
    act(() => byId('st1').focus());
    f6({ altKey: true });
    expect(active()).toBe('focused-pane');
  });

  it('stays in a modal dialog', () => {
    function Modal() {
      const overlay = useOverlay<HTMLDivElement>({ layer: 'dialog', onClose: () => {} });
      return (
        <div ref={overlay.ref} {...overlay.props} role="dialog">
          <button id="in-dialog" />
        </div>
      );
    }
    render(
      <Shell>
        <Modal />
      </Shell>,
    );
    act(() => byId('in-dialog').focus());
    const ev = f6();
    expect(active()).toBe('in-dialog');
    expect(ev.defaultPrevented).toBe(true);
  });

  it('includes the notification area while it shows something, after the status bar', () => {
    const toasts = [{ id: 1, msg: 'Saved', kind: 'info' as const }];
    render(
      <>
        <Shell panel={false} dock={false} />
        <NotificationRegion toasts={[]} onDismiss={() => {}} />
      </>,
    );
    act(() => byId('st1').focus());
    f6();
    expect(active()).toBe('s1');
    render(
      <>
        <Shell panel={false} dock={false} />
        <NotificationRegion toasts={toasts} onDismiss={() => {}} />
      </>,
    );
    const region = document.querySelector('[data-notifications]')!;
    expect(region.getAttribute('role')).toBe('region');
    expect(region.getAttribute('aria-label')).toBe(t('ui.notifications'));
    act(() => byId('st1').focus());
    f6();
    expect(region.contains(document.activeElement)).toBe(true);
    f6();
    expect(active()).toBe('s1');
  });
});

describe('F6 in a terminal', () => {
  /** A terminal's keyboard as TerminalView wires it: its key handler, then
   * Ghostty's encoder (faked: the key's code), what it sends recorded. */
  function terminal(parent: HTMLElement) {
    const sent: string[] = [];
    const paneHost = document.createElement('div');
    const textarea = document.createElement('textarea');
    paneHost.append(textarea);
    parent.append(paneHost);
    const h = {
      host: paneHost,
      textarea,
      o: { appKey: terminalKey },
      getTerm: () => ({ encodeKey: (k: { code: string }) => new TextEncoder().encode(`<${k.code}>`), hasSelection: false }),
      getAppearance: () => ({ optionIsMeta: false }),
      getMetrics: () => undefined,
      send: (bytes: Uint8Array) => sent.push(new TextDecoder().decode(bytes)),
      hideMath: () => {},
      onFocusTransition: () => {},
    } as unknown as PaneInputHost;
    const controller = new PaneInputController(h);
    const stop = new AbortController();
    controller.install(stop.signal);
    return { textarea, sent, stop };
  }
  const key = (el: HTMLElement, init: KeyboardEventInit) => {
    const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    act(() => void el.dispatchEvent(ev));
    return ev;
  };

  it('goes to the next region and never to the program', () => {
    render(<Shell />);
    const term = terminal(byId('focused-pane'));
    act(() => term.textarea.focus());
    key(term.textarea, { key: 'F6', code: 'F6' });
    expect(active()).toBe('p1');
    act(() => term.textarea.focus());
    key(term.textarea, { key: 'F6', code: 'F6', shiftKey: true });
    expect(active()).toBe('tab2');
    expect(term.sent).toEqual([]);
    term.stop.abort();
  });

  it('is not the program’s with no region to go to, while other keys are', () => {
    const term = terminal(host);
    act(() => term.textarea.focus());
    const ev = key(term.textarea, { key: 'F6', code: 'F6' });
    key(term.textarea, { key: 'F6', code: 'F6', shiftKey: true });
    expect(ev.defaultPrevented).toBe(true);
    expect(term.sent).toEqual([]);
    key(term.textarea, { key: 'F5', code: 'F5' });
    expect(term.sent).toEqual(['<F5>']);
    term.stop.abort();
  });
});
