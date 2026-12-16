// @vitest-environment jsdom
//
// Status bar widget show/hide (right-click menu, persistence), its items folding into a "⋯" by
// priority as it narrows, the connection's popover (why it was lost,
// Retry) and Monaco scrollBeyondLastLine.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { Activity } from 'lucide-react';

const conn = vi.hoisted(() => ({
  setTheme: () => {},
  reconnectNow: () => {},
  lastClose: undefined as { code: number; at: number } | undefined,
  nextAttempt: undefined as number | undefined,
}));
vi.mock('../../lib/conn', () => ({ conn }));

import { handleForwardedShortcut, cancelChord } from '../../commands/keymap';
import { keyLabel } from '@workspace/input/keys';
import { useKeys } from '../../commands/keybindings';
import { StatusBar } from '../../app/App';
import { useMenu, isItem } from '@workspace/ui/contextMenu';
import { useStore } from '../../state/store';
import { useSettings } from '../../core/settings';
import { defaultEditorOptions } from '../../editor/monaco';
import { t } from '../../i18n';
import type { PluginDef } from '../../plugin-host/api';
import { withPlugins } from '../fixtures';

const DemoWidget = () => createElement('button', { className: 'demo-widget' }, 'Demo');

const demoPlugin: PluginDef = {
  id: 'demo',
  title: 'monitor.title',
  icon: Activity,
  statusItems: [{ id: 'demo.widget', title: 'monitor.title', component: DemoWidget }],
};

describe('status bar widget visibility and editor scroll', () => {
  const ui = withTestRoot();
  withPlugins([demoPlugin]);

  beforeEach(() => {
    useSettings.setState({ values: {} });
    useMenu.setState({ menu: undefined });
    useStore.setState({
      order: ['local'],
      machineId: 'local',
      hiddenStatusWidgets: [],
      machines: {
        local: { id: 'local', label: 'Local', kind: 'local', status: 'ready', platform: 'darwin/arm64', enabled: true, updated_at: 0 },
      },
    });
  });

  afterEach(() => {
    ui.unmount();
    useMenu.setState({ menu: undefined });
    useStore.setState({ hiddenStatusWidgets: [] });
  });

  it('hides and shows status bar widgets via context menu', async () => {
    await act(async () => {
      ui.draw(createElement(StatusBar, { connected: true }));
    });

    expect(ui.host.querySelector('.demo-widget')).not.toBeNull();
    expect(ui.host.querySelector('[data-status-widget="app.machines"]')).not.toBeNull();

    // Right-clicking directly on the demo widget offers "Hide <widget>" and checklist items.
    const widget = ui.host.querySelector<HTMLElement>('[data-status-widget="demo.widget"]')!;
    await act(async () => {
      widget.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 600 }));
    });
    const menu1 = useMenu.getState().menu!;
    expect(menu1).toBeDefined();
    const hideEntry = menu1.entries.find((e) => isItem(e) && e.label === t('statusbar.hideWidget', { name: t('monitor.title') }));
    expect(hideEntry).toBeDefined();

    await act(async () => {
      if (isItem(hideEntry)) hideEntry.run?.();
    });
    expect(ui.host.querySelector('.demo-widget')).toBeNull();

    // Right-clicking the status bar opens the checklist including "Show All Widgets" (no trailing customize button).
    expect(ui.host.querySelector('.status-widgets-btn')).toBeNull();
    const bar = ui.host.querySelector<HTMLElement>('footer.statusbar')!;
    await act(async () => {
      bar.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 220, clientY: 600 }));
    });
    const menu2 = useMenu.getState().menu!;
    const showAll = menu2.entries.find((e) => isItem(e) && e.label === t('statusbar.showAll'));
    expect(showAll).toBeDefined();

    await act(async () => {
      if (isItem(showAll)) showAll.run?.();
    });
    expect(ui.host.querySelector('.demo-widget')).not.toBeNull();
  });

  it('folds its items into a "⋯" at the far right as it narrows, the lowest priority first', async () => {
    // What the bar measures: room for two 60 px items and the overflow button.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const width = this.classList.contains('statusbar-items')
        ? 150
        : this.classList.contains('ui-action-custom')
          ? 60
          : this.hasAttribute('data-ghost-icon')
            ? 24
            : 0;
      return { width, height: 20, left: 0, top: 0, right: width, bottom: 20, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    try {
      await act(async () => {
        ui.draw(createElement(StatusBar, { connected: true }));
      });
      const items = ui.host.querySelector<HTMLElement>('.statusbar-items')!;
      expect(items.getAttribute('role')).toBe('toolbar');
      const folded = () => [...items.querySelectorAll<HTMLElement>('[data-folded]')].map((el) => el.dataset.action);
      // The notification history (60) and the plugin widget (20) stay, the
      // commands (10) fold, the last first.
      expect(folded()).toEqual(['app.keyboardShortcuts', 'app.commandPalette']);
      expect(items.querySelector('[data-status-widget="app.notifications"]')?.closest('[data-folded]')).toBeNull();
      const more = items.querySelector<HTMLElement>('[data-action-more]')!;
      expect(more.getAttribute('aria-label')).toBe(t('statusbar.more'));
      await act(async () => more.click());
      const entries = useMenu
        .getState()
        .menu!.entries.filter(isItem)
        .map((e) => e.label);
      expect(entries.some((l) => l.startsWith(t('command.app.commandPalette')))).toBe(true);
      const saved = useKeys.getState().effective;
      try {
        act(() => {
          useKeys.setState({ effective: [{ key: 'ctrl+k g x', command: 'tab.new', when: 'terminal' }] });
          handleForwardedShortcut('ctrl+k', 'terminal');
        });
        const prefix = () => ui.host.querySelector('.prefix-badge')?.textContent;
        expect(prefix()).toBe(keyLabel('ctrl+k'));
        act(() => void handleForwardedShortcut('g', 'terminal'));
        expect(prefix()).toBe(keyLabel('ctrl+k g'));
        expect(folded()).not.toContain('app.chord');
      } finally {
        act(() => {
          cancelChord();
          useKeys.setState({ effective: saved });
        });
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('says why the connection was lost and retries at once from the connection’s popover', async () => {
    const retry = vi.spyOn(conn, 'reconnectNow');
    conn.lastClose = { code: 1001, at: Date.now() - 120_000 };
    conn.nextAttempt = Date.now() + 4000;
    try {
      await act(async () => {
        ui.draw(createElement(StatusBar, { connected: false }));
      });
      const button = ui.host.querySelector<HTMLButtonElement>('.statusbar .conn.off')!;
      expect(button.getAttribute('aria-haspopup')).toBe('dialog');
      await act(async () => button.click());
      const card = document.querySelector<HTMLElement>('.statusbar-conn-card')!;
      expect(card.getAttribute('role')).toBe('dialog');
      expect(card.textContent).toContain(t('statusbar.connection.off'));
      expect(card.querySelector('[data-conn-reason]')!.textContent).toContain(t('statusbar.connection.reason.restart'));
      await act(async () => card.querySelector<HTMLButtonElement>('[data-action="retry"]')!.click());
      expect(retry).toHaveBeenCalledTimes(1);
      // Closed; opened from the keyboard, Escape gives the keyboard back to the button.
      act(() => button.focus());
      await act(async () => button.click());
      const again = document.querySelector<HTMLElement>('.statusbar-conn-card')!;
      await act(async () => again.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
      expect(document.querySelector('.statusbar-conn-card')).toBeNull();
      expect(document.activeElement).toBe(button);
      // Connected: what it says, and no Retry.
      await act(async () => {
        ui.draw(createElement(StatusBar, { connected: true }));
      });
      await act(async () => ui.host.querySelector<HTMLButtonElement>('.statusbar .conn.on')!.click());
      const on = document.querySelector<HTMLElement>('.statusbar-conn-card')!;
      expect(on.textContent).toContain(t('statusbar.connection.on'));
      expect(on.querySelector('[data-action="retry"]')).toBeNull();
    } finally {
      conn.lastClose = undefined;
      conn.nextAttempt = undefined;
    }
  });

  it('enables scrolling beyond the last line in Monaco editors', () => {
    expect(defaultEditorOptions.scrollBeyondLastLine).toBe(true);
  });
});
