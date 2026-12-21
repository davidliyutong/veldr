// @vitest-environment jsdom
//
// F6 in a terminal goes to the window's regions and never to the program,
// even when no region is registered, while other keys still reach the
// program.

import { afterEach, describe, expect, it } from 'vitest';
import { act, useRef, type ReactNode } from 'react';
import { withTestRoot } from '@test/teardown';
import { useRegion, type RegionRole } from '@workspace/ui';
import { PaneInputController, type PaneInputHost } from '@workspace/terminal/vt/pane/inputController';
import { terminalKey } from '../TerminalView';

const ui = withTestRoot();
const byId = (id: string) => document.getElementById(id)!;
const active = () => document.activeElement?.id || document.activeElement?.getAttribute('aria-label') || document.activeElement?.tagName;

function Region({
  label,
  role,
  initial,
  children,
}: {
  label: string;
  role?: RegionRole;
  initial?: () => HTMLElement | null;
  children?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const props = useRegion(ref, { label, role, initialFocus: initial });
  return (
    <div ref={ref} {...props}>
      {children}
    </div>
  );
}

function Shell() {
  return (
    <>
      <Region label="Tabs" role="navigation" initial={() => byId('tab2')}>
        <div role="tablist">
          <div role="tab" id="tab1" tabIndex={-1} />
          <div role="tab" id="tab2" tabIndex={0} />
        </div>
      </Region>
      <Region label="Panes" role="main" initial={() => document.getElementById('focused-pane')}>
        <div id="focused-pane" tabIndex={0} />
      </Region>
      <Region label="Panel" role="complementary">
        <button id="p1" />
      </Region>
    </>
  );
}

afterEach(() => {
  ui.unmount();
  document.body.innerHTML = '';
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
    ui.render(<Shell />);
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
    const term = terminal(ui.host);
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
