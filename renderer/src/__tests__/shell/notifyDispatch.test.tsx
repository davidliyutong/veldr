// @vitest-environment jsdom
//
// Unified notification dispatcher tests: Electron native notification routing
// and click-to-focus, Web Notification permission UX & fallbacks, suppression
// when focused, tag deduplication, unopened chat notifications & badge counts,
// and the settings page's permission controls.

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '../teardown';

import {
  closeNotification,
  dispatchNotification,
  focusNotificationTarget,
  initNotifications,
  notificationPermission,
  notifyAgent,
  requestNotifyPermission,
  updateBadge,
} from '../../attention/notify';
import { createDesktopHost, setHostForTest, type DesktopNotifications, type NotificationTarget } from '../../host';
import { useSettings } from '../../core/settings';
import { useStore } from '../../state/store';
import { definePlugins } from '../../plugin-host/registry';
import { SettingsPage } from '../../components/SettingsPage';
import { t } from '../../i18n';
import * as L from '../../core/layout';
import { settle } from '../fakeTerms';
import { dummyPlugin } from '../viewStatusPlugin';
import { withNotificationViews } from './notificationPage';

function desktop() {
  const show = vi.fn<DesktopNotifications['show']>().mockResolvedValue(true);
  const close = vi.fn();
  const setBadgeCount = vi.fn();
  let click: ((target: NotificationTarget) => void) | undefined;
  setHostForTest(
    createDesktopHost({
      notifications: {
        supported: async () => true,
        show,
        close,
        setBadgeCount,
        onClick(fn) {
          click = fn;
          return () => {
            click = undefined;
          };
        },
      },
    }),
  );
  return { show, close, setBadgeCount, click: (target: NotificationTarget) => click!(target) };
}

describe('unified notification dispatcher', () => {
  const page = withNotificationViews();
  const { shown, WebNotice } = page;
  const ui = withTestRoot();
  afterEach(() => setHostForTest(undefined));

  it('routes native clicks and closes muted and focused notifications', async () => {
    const native = desktop();
    onTestFinished(initNotifications());
    expect(native.setBadgeCount).toHaveBeenLastCalledWith(0);
    // In Electron desktop, requestNotifyPermission does not trigger browser prompt.
    expect(notificationPermission()).toBe('desktop');
    expect(await requestNotifyPermission({ force: true })).toBe('granted');
    expect(WebNotice.requestPermission).not.toHaveBeenCalled();

    page.hub.event('m', 'agent', 't1', { agent_status: 'blocked' });
    await settle();
    expect(native.setBadgeCount).toHaveBeenLastCalledWith(1);

    notifyAgent('m', { terminal: 't1', agent: 'claude', agent_status: 'blocked', title: 'approve' }, false);
    await settle();
    expect(shown).toEqual([]);
    expect(native.show.mock.calls.map(([opts]) => opts)).toEqual([
      {
        title: 'claude needs your input',
        body: 'gpu · api · 1\napprove',
        tag: 'm|t1',
        silent: true,
        urgency: 'critical',
        target: { kind: 'pane', machine: 'm', pane: 't1' },
      },
    ]);

    // Muting the tab immediately clears the native dock badge and closes the active notification.
    page.hub.model.mutate('m', (l) => L.muteTab(l, 'aaaaaaaa', 0, true));
    await settle();
    expect(native.setBadgeCount).toHaveBeenLastCalledWith(0);
    expect(native.close.mock.calls).toEqual([['m|t1']]);

    // Unmuting the tab immediately restores the native dock badge count.
    page.hub.model.mutate('m', (l) => L.muteTab(l, 'aaaaaaaa', 0, false));
    await settle();
    expect(native.setBadgeCount).toHaveBeenLastCalledWith(1);

    // Focusing the notified pane when window becomes visible clears the next active notification.
    notifyAgent('m', { terminal: 't1', agent: 'claude', agent_status: 'done', title: 'finished' }, false);
    await settle();
    page.visible(true);
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(native.close.mock.calls).toEqual([['m|t1'], ['m|t1']]);

    // Clicking a native notification for a panel routes to that panel.
    native.click({ kind: 'panel', panel: 'usage' });
    expect(useStore.getState().panel).toBe('usage');
  });

  it('falls back to Web Notification if Electron native show returns false', async () => {
    const { show } = desktop();
    show.mockResolvedValue(false);
    const pending = () => {
      let finish!: (shown: boolean) => void;
      show.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const result = dispatchNotification({ title: 'Old', tag: 't' });
      return () => {
        finish(false);
        return result;
      };
    };
    const replaced = pending();
    const closed = pending();
    closeNotification('t');
    expect(await dispatchNotification({ title: 'Fallback test', body: 'body', tag: 't' })).toBe(true);
    await Promise.all([replaced(), closed()]);
    expect(shown.map((x) => x.title)).toEqual(['Fallback test']);
    expect(shown[0].closed).toBe(0);
  });

  it('routes unopened chat notifications through ViewStatusDef.openTarget and includes them in badge counts', async () => {
    const opened: unknown[] = [];
    const unopenedList = [{ id: 'c00000000000000a1', title: 'Unopened chat', status: 'blocked' as const, open: () => {} }];
    definePlugins([
      {
        ...dummyPlugin,
        id: 'chat',
        viewStatus: {
          ...dummyPlugin.viewStatus!,
          unopened: () => unopenedList,
          openTarget: (target) => {
            opened.push(target);
          },
        },
      },
    ]);

    updateBadge();
    expect(document.title).toMatch(/^\(1\) /);

    notifyAgent(
      'm',
      { terminal: '', chat: 'c00000000000000a1', agent: 'claude', display_agent: 'Claude Code', agent_status: 'blocked', title: 'Fix bug' },
      false,
    );
    await settle();
    expect(shown).toHaveLength(1);
    expect(shown[0].tag).toBe('m|chat:c00000000000000a1');
    expect(shown[0].body).toBe('gpu\nFix bug');

    shown[0].onclick!();
    expect(opened).toEqual([{ kind: 'chat', machine: 'm', chat: 'c00000000000000a1', agent: 'claude' }]);
  });

  it('deduplicates Web notifications by tag and closes via closeNotification', async () => {
    await dispatchNotification({ title: 'First', tag: 'dup' });
    await dispatchNotification({ title: 'Second', tag: 'dup' });
    expect(shown).toHaveLength(2);
    expect(shown[0].closed).toBe(1);
    shown[0].onclick!();
    expect(window.focus).not.toHaveBeenCalled();
    expect(shown[1].closed).toBe(0);

    closeNotification('dup');
    expect(shown[1].closed).toBe(1);
  });

  it('suppresses toast when visible and already focused on the target pane', async () => {
    page.visible(true);
    const toast = vi.spyOn(useStore.getState(), 'toast');
    // t1 is currently focused on tab 0.
    notifyAgent('m', { terminal: 't1', agent: 'claude', agent_status: 'blocked', title: 'approve' }, false);
    await settle();
    expect(shown).toEqual([]);
    expect(toast).not.toHaveBeenCalled();

    // view:v1 is on tab 1 (not focused): toast IS shown.
    focusNotificationTarget({ kind: 'pane', machine: 'm', pane: 't1' });
    await dispatchNotification({
      title: 'Other pane blocked',
      target: { kind: 'pane', machine: 'm', pane: 'view:v1' },
      visibleToast: 'Other pane blocked · gpu',
    });
    // The toast leads to the pane it names.
    expect(toast).toHaveBeenCalledWith('Other pane blocked · gpu', expect.objectContaining({ label: 'Show' }), undefined, undefined);
  });

  it('handles browser permission UX without spamming and shows status in the settings page', async () => {
    WebNotice.permission = 'default';

    // Non-forced call asks at most once per session.
    expect(await requestNotifyPermission()).toBe('granted');
    expect(WebNotice.requestPermission).toHaveBeenCalledOnce();
    WebNotice.permission = 'default';
    expect(await requestNotifyPermission()).toBe('default');
    expect(WebNotice.requestPermission).toHaveBeenCalledOnce();

    // The settings page shows Allow button when default & enabled, and denied hint when denied.
    useSettings.setState({
      loaded: true,
      sections: [{ id: 'notifications', order: 1 }],
      defs: [{ owner: 'ui', key: 'notifications.system', type: 'bool', default: true, scope: 'app', section: 'notifications', order: 20 }],
      values: { 'notifications.system': { value: true, source: 'default' } },
    });
    useStore.getState().openSettings({ page: 'notifications' });

    onTestFinished(() => useStore.getState().openSettings(false));
    await ui.renderAsync(createElement(SettingsPage));
    const allow = () => [...ui.host.querySelectorAll('button')].find((b) => b.textContent === t('settings.notifications.permission.allow'));
    expect(allow()).toBeDefined();
    await act(async () => allow()!.click());
    expect(WebNotice.requestPermission).toHaveBeenCalledTimes(2);
    expect(allow()).toBeUndefined();

    WebNotice.permission = 'denied';
    await ui.unmount();
    await ui.renderAsync(createElement(SettingsPage));
    expect(ui.host.textContent).toContain(t('settings.notifications.permission.denied'));
  });
});
