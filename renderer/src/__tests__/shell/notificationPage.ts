import { afterEach, beforeEach, onTestFinished, vi } from 'vitest';
import { resetNotifyForTests } from '../../attention/notify';
import { useSettings } from '../../core/settings';
import { FakeHub, readyMachine } from '../fakeTerms';
import { withPlugins } from '../fixtures';
import { dummyPlugin, resetViewStatuses, thing } from '../viewStatusPlugin';

export function withNotificationPage() {
  const shown: WebNotice[] = [];
  const badge: Array<number | 'clear'> = [];
  let focused = false;
  class WebNotice {
    static permission: NotificationPermission = 'granted';
    static requestPermission = vi.fn(async () => (WebNotice.permission = 'granted'));
    readonly title: string;
    readonly body?: string;
    readonly tag?: string;
    onclick?: () => void;
    onclose?: () => void;
    closed = 0;
    constructor(title: string, opts?: NotificationOptions) {
      this.title = title;
      this.body = opts?.body;
      this.tag = opts?.tag;
      shown.push(this);
    }
    close() {
      this.closed++;
      this.onclose?.();
    }
  }
  beforeEach(() => {
    // Host teardown restores the attention list and can republish its badge.
    // Reset the last published count after those subscriptions have run.
    onTestFinished(resetNotifyForTests);
    focused = false;
    shown.length = badge.length = 0;
    WebNotice.permission = 'granted';
    WebNotice.requestPermission.mockClear();
    vi.stubGlobal('Notification', WebNotice);
    vi.spyOn(window, 'focus').mockImplementation(() => {});
    vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (focused ? 'visible' : 'hidden'));
    const previous = Object.getOwnPropertyDescriptors(navigator);
    Object.assign(navigator, {
      setAppBadge: async (n: number) => void badge.push(n),
      clearAppBadge: async () => void badge.push('clear'),
    });
    const settings = useSettings.getState();
    useSettings.setState({ values: {} });
    return () => {
      for (const k of ['setAppBadge', 'clearAppBadge']) {
        if (previous[k]) Object.defineProperty(navigator, k, previous[k]);
        else Reflect.deleteProperty(navigator, k);
      }
      useSettings.setState(settings, true);
    };
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  return { shown, badge, WebNotice, visible: (value: boolean) => (focused = value) };
}

/** A terminal tab and a split tab with a terminal and a plugin view. */
export function withNotificationViews() {
  const page = withNotificationPage();
  withPlugins([dummyPlugin]);
  let hub: FakeHub;
  beforeEach(async () => {
    resetViewStatuses();
    hub = new FakeHub();
    const terminal = (id: string) => FakeHub.term(id, { agent: 'claude', agent_status: 'working' });
    hub.machine('m', [terminal('t1'), terminal('t2')], {
      version: 2,
      workspaces: [
        {
          id: 'aaaaaaaa',
          name: 'api',
          cwd: '',
          tabs: [
            { root: { terminal: 't1' }, focused: 't1' },
            { root: { split: 'horizontal', ratio: 0.5, children: [{ terminal: 't2' }, thing('v1', 'one')] }, focused: 't2' },
          ],
          selected: 0,
        },
      ],
      selected: 0,
    });
    await hub.mount(readyMachine('m', { label: 'gpu' }));
  });
  return {
    ...page,
    get hub() {
      return hub;
    },
  };
}
