// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

import { t } from '@host/i18n';
import * as L from '@host/layout';
import { useStore } from '../../../../renderer/src/state/store';
import registry from '../../../../spec/generated/registry.json';
import { useKeys, type Binding } from '../../../../renderer/src/commands/keybindings';
import { collectBrowserShortcuts } from '../BrowserLayer';
import { flushNativeViews, resetNativeViews } from '@host/nativeViews';
import { Notifications } from '@host/notifications';
import { closeMenu, isItem, useMenu } from '@workspace/ui/contextMenu';
import { forwardRequested } from '../api';
import { useWebApps } from '../../../webapps/ui/webApps';
import { click, createFakeDesktopHost, fakeBrowserApi, flush, json, mountPane, type FakeDesktopHost, type Harness } from './browserHarness';

let h: Harness | undefined;
let desktop: FakeDesktopHost;

beforeEach(() => {
  desktop = createFakeDesktopHost();
  desktop.install();
});

afterEach(() => {
  h?.unmount();
  h = undefined;
  desktop.uninstall();
  resetNativeViews();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('native browser view placement, [data-float] occlusion, shortcuts, DevTools & popups', () => {
  it('places native view over its slot, hides when an intersecting [data-float] appears, and restores when clear', async () => {
    fakeBrowserApi();
    h = await mountPane({ url: 'https://example.com/' });
    await flush();

    // No <webview> or <iframe> element is created in desktop native mode.
    expect(document.querySelector('webview')).toBeNull();
    expect(document.querySelector('iframe')).toBeNull();
    expect(desktop.browserCreates).toEqual([{ viewId: 'a|p1', url: 'https://example.com/', adopt: true, isApp: false }]);

    const slot = h.host.querySelector<HTMLElement>('.browser-slot')!;
    slot.getBoundingClientRect = () => new DOMRect(100, 80, 600, 400);
    await act(async () => flushNativeViews(document));

    expect(desktop.browserPlaces.at(-1)).toEqual({
      viewId: 'a|p1',
      rect: { x: 100, y: 80, width: 600, height: 400 },
    });

    // A non-intersecting floating layer leaves the native view visible.
    const sideFloat = document.createElement('div');
    sideFloat.setAttribute('data-float', '');
    document.body.append(sideFloat);
    sideFloat.getBoundingClientRect = () => new DOMRect(10, 10, 50, 50);
    await act(async () => flushNativeViews(document));
    expect(desktop.browserPlaces.at(-1)).toEqual({
      viewId: 'a|p1',
      rect: { x: 100, y: 80, width: 600, height: 400 },
    });

    // An intersecting [data-float] hides the native view (`place(viewId, null)`).
    const menu = document.createElement('div');
    menu.setAttribute('data-float', '');
    document.body.append(menu);
    menu.getBoundingClientRect = () => new DOMRect(150, 120, 220, 180);
    await act(async () => flushNativeViews(document));
    expect(desktop.browserPlaces.at(-1)).toEqual({ viewId: 'a|p1', rect: null });

    // Removing the intersecting float restores the view placement.
    menu.remove();
    sideFloat.remove();
    await act(async () => flushNativeViews(document));
    expect(desktop.browserPlaces.at(-1)).toEqual({
      viewId: 'a|p1',
      rect: { x: 100, y: 80, width: 600, height: 400 },
    });
  });

  it('hides native view when the Ports popover (marked data-float) opens over it', async () => {
    fakeBrowserApi({
      listening: () => json({ ports: [{ port: 3000, process: 'vite', protocol: 'http' }] }),
    });
    h = await mountPane({ url: 'https://example.com/' });
    await flush();

    const slot = h.host.querySelector<HTMLElement>('.browser-slot')!;
    slot.getBoundingClientRect = () => new DOMRect(100, 80, 600, 400);
    await act(async () => flushNativeViews(document));
    expect(desktop.browserPlaces.at(-1)?.rect).toEqual({ x: 100, y: 80, width: 600, height: 400 });

    // Open the Ports popover (from the pane's header) over the slot.
    await click(h.host.querySelector(`.pane-header [aria-label="${t('browser.ports')}"]`));
    await flush();
    const popover = document.querySelector<HTMLElement>('.browser-popover')!;
    expect(popover.hasAttribute('data-float')).toBe(true);
    popover.getBoundingClientRect = () => new DOMRect(380, 90, 300, 260);
    await act(async () => flushNativeViews(document));
    expect(desktop.browserPlaces.at(-1)).toEqual({ viewId: 'a|p1', rect: null });
  });

  it('gives way to a toast over its slot instead of hiding: a Web App opened again while Undo Close shows is placed, so it loads', async () => {
    fakeBrowserApi();
    // The toast of the tab just closed (Undo Close) is on screen for layout.undoClose seconds.
    const toastHost = document.createElement('div');
    document.body.append(toastHost);
    const toastRoot = createRoot(toastHost);
    try {
      useStore.setState({ toasts: [{ id: 1, msg: t('closed.tab'), action: { label: t('closed.undo'), run() {} } }] });
      await act(async () => toastRoot.render(createElement(Notifications)));
      const toast = document.querySelector<HTMLElement>('[data-toast]')!;
      expect(toast.getAttribute('data-float')).toBe('edge');
      toast.getBoundingClientRect = () => new DOMRect(460, 420, 230, 40);

      h = await mountPane(
        { app: 'console' },
        { webApps: { apps: [{ id: 'console', name: 'Console', url: 'https://console.example.com/' }], profiles: [] } },
      );
      await flush();
      expect(desktop.browserCreates).toEqual([
        { viewId: 'a|p1', url: 'https://console.example.com/', adopt: true, isApp: true, app: 'console' },
      ]);

      // The view is made on its first placement: beside the toast (above it), not hidden under it.
      const slot = h.host.querySelector<HTMLElement>('.browser-slot')!;
      slot.getBoundingClientRect = () => new DOMRect(100, 80, 600, 400);
      await act(async () => flushNativeViews(document));
      expect(desktop.browserPlaces.at(-1)).toEqual({ viewId: 'a|p1', rect: { x: 100, y: 80, width: 600, height: 340 } });
      expect(desktop.browserPlaces.some((p) => p.viewId === 'a|p1' && p.rect !== null)).toBe(true);

      // The toast gone, the view has its slot.
      await act(async () => useStore.setState({ toasts: [] }));
      await act(async () => flushNativeViews(document));
      expect(desktop.browserPlaces.at(-1)).toEqual({ viewId: 'a|p1', rect: { x: 100, y: 80, width: 600, height: 400 } });
    } finally {
      act(() => toastRoot.unmount());
      toastHost.remove();
      useStore.setState({ toasts: [] });
    }
  });

  it('registers <= 64 shortcuts with main process and handles browser.focusAddress from inside a webpage', async () => {
    fakeBrowserApi();
    useKeys.setState((s) => ({
      ...s,
      effective: [
        { command: 'browser.focusAddress', key: 'cmd+l', when: 'editor' },
        { command: 'browser.reload', key: 'cmd+r', when: 'terminal' },
        { command: 'invalid.chord', key: 'ctrl+b d', when: 'terminal' },
        { command: 'invalid.punct', key: 'cmd+,', when: 'always' },
      ],
    }));
    h = await mountPane({ url: 'https://example.com/' });
    await flush();

    const lastShortcuts = desktop.browserShortcuts.at(-1) ?? [];
    expect(lastShortcuts.length).toBeLessThanOrEqual(64);
    expect(lastShortcuts).toContain('cmd+l');
    expect(lastShortcuts).toContain('cmd+r');
    // Chords and non-alphanumeric strokes that violate SHORTCUT_STROKE_RE are filtered out.
    expect(lastShortcuts).not.toContain('ctrl+b d');
    expect(lastShortcuts).not.toContain('cmd+,');

    const addr = h.host.querySelector<HTMLInputElement>('.browser-address')!;
    addr.blur();
    expect(document.activeElement).not.toBe(addr);

    await act(async () => {
      desktop.emitShortcut({
        viewId: 'a|p1',
        stroke: 'cmd+l',
        key: 'l',
        code: 'KeyL',
        meta: true,
        ctrl: false,
        alt: false,
        shift: false,
      });
    });
    expect(document.activeElement).toBe(addr);
  });

  it("leaves a page its copy, cut, paste, select-all, undo and redo keys under the desktop app's default bindings", () => {
    // A stroke the main process intercepts never reaches the page, so these
    // must stay the page's (the Edit menu's roles on macOS, Chromium's own
    // editing keys on Windows and Linux).
    const editing = [
      'ctrl+c',
      'ctrl+x',
      'ctrl+v',
      'ctrl+a',
      'ctrl+z',
      'ctrl+y',
      'ctrl+shift+z',
      'ctrl+insert',
      'shift+insert',
      'shift+delete',
    ];
    const editKeys: Record<'mac' | 'windows' | 'linux', string[]> = {
      mac: ['cmd+c', 'cmd+x', 'cmd+v', 'cmd+shift+v', 'cmd+a', 'cmd+z', 'cmd+shift+z'],
      windows: editing,
      linux: editing,
    };
    const defaults = registry.keybindings as Record<string, Binding[]>;
    for (const [platform, keys] of Object.entries(editKeys)) {
      const strokes = collectBrowserShortcuts(defaults[platform]);
      expect(strokes.length, platform).toBeGreaterThan(0);
      for (const k of keys) expect(strokes, `${platform}: ${k}`).not.toContain(k);
    }
  });

  it("opens detached Developer Tools from the pane header's menu", async () => {
    fakeBrowserApi();
    h = await mountPane({ url: 'https://example.com/' });
    await flush();

    await click(h.host.querySelector('.pane-header [data-action-more]'));
    const devtools = useMenu.getState().menu?.entries.find((e) => isItem(e) && e.label === t('browser.devtools'));
    expect(devtools).toBeDefined();
    await act(async () => (devtools as { run(): void }).run());
    expect(desktop.browserDevtools).toEqual(['a|p1']);
    act(() => closeMenu(false));
  });

  it('keeps the opener profile without requesting ports and restores focus on popup close', async () => {
    fakeBrowserApi();
    h = await mountPane(
      { url: 'https://example.com/', profile: 'work' },
      { webApps: { profiles: [{ id: 'work', name: 'Work', color: '#3b82f6' }] } },
    );
    await flush();
    expect(h.layout().workspaces[0].tabs.length).toBe(2);

    await act(async () => {
      desktop.emitPopupOpen({
        viewId: 'popup-1',
        openerViewId: 'a|p1',
        url: 'https://accounts.example.com/oauth',
        profile: 'work',
      });
    });
    await flush();

    const tabs = h.layout().workspaces[0].tabs;
    expect(tabs.length).toBe(3);
    const popupLeaf = tabs[2].root as L.PluginLeaf;
    expect(popupLeaf.view).toMatchObject({
      plugin: 'browser',
      kind: 'page',
      url: 'https://accounts.example.com/oauth',
      profile: 'work',
    });
    expect(forwardRequested('a', 443)).toBe(false);

    // Popup closes itself via window.close() -> tab closes and opener regains focus.
    await act(async () => {
      desktop.emitPopupClosed({ viewId: 'popup-1', openerViewId: 'a|p1' });
    });
    await flush();

    expect(h.layout().workspaces[0].tabs.length).toBe(2);
    expect(h.layout().workspaces[0].selected).toBe(1);
    expect(desktop.browserFocuses).toContain('a|p1');
  });

  it('destroys stale native view on deleted/unknown profile so "Open with default profile" creates fresh in Default partition', async () => {
    fakeBrowserApi();
    h = await mountPane(
      { url: 'https://example.com/', profile: 'work' },
      { webApps: { profiles: [{ id: 'work', name: 'Work', color: '#3b82f6' }] } },
    );
    await flush();
    expect(desktop.browserCreates).toEqual([{ viewId: 'a|p1', url: 'https://example.com/', profile: 'work', adopt: true, isApp: false }]);
    expect(desktop.liveBrowserViews.has('a|p1')).toBe(true);

    // Profile deleted -> clearPage destroys old partition's native view.
    await act(async () => {
      useWebApps.setState((s) => ({ ...s, profiles: [], deletedProfiles: { work: true } }));
    });
    await flush();
    expect(desktop.browserDestroys).toContain('a|p1');
    expect(desktop.liveBrowserViews.has('a|p1')).toBe(false);
    expect(h.host.querySelector('[data-testid="browser-deleted-profile"]')).not.toBeNull();

    // The removed profile no longer has a live view, so
    // browser.create creates fresh in the Default partition (no `profile` field).
    await click(h.host.querySelector('[data-testid="browser-open-profile"]'));
    await flush();
    expect(desktop.browserCreates.at(-1)).toEqual({ viewId: 'a|p1', url: 'https://example.com/', adopt: true, isApp: false });
  });
});
