import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { WebPreferences } from 'electron';
import type { ViewRect } from '@workspace/desktop-contract';
import { UNLOAD_AFTER_MS, type NativeView } from './viewLifecycle';
import type { VscodeHost } from './vscodeHost';
import type { BrowserHost } from './browserHost';

class FakeDebugger {
  attached = false;
  readonly commands: Array<{ method: string; params?: Record<string, unknown> }> = [];
  isAttached() {
    return this.attached;
  }
  attach() {
    this.attached = true;
  }
  detach() {
    this.attached = false;
  }
  async sendCommand(method: string, params?: Record<string, unknown>) {
    this.commands.push({ method, params });
    return {};
  }
}

export class FakeGuest extends EventEmitter {
  readonly debugger = new FakeDebugger();
  destroyed = false;
  lateDestroyed = false;
  audible = false;
  devtoolsOpen = false;
  url = '';
  loadedUrls: string[] = [];
  focusCount = 0;
  isDestroyed() {
    return this.destroyed;
  }
  isCurrentlyAudible() {
    return this.audible;
  }
  isDevToolsOpened() {
    return this.devtoolsOpen;
  }
  loadURL(url: string) {
    this.url = url;
    this.loadedUrls.push(url);
  }
  getURL() {
    return this.url;
  }
  focus() {
    this.focusCount++;
  }
  close() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (!this.lateDestroyed) this.emit('destroyed');
  }
}

export class FakeChild<C extends FakeGuest> implements NativeView {
  bounds: ViewRect | null = null;
  boundsCalls = 0;
  visible = false;
  visibleCalls: boolean[] = [];
  backgroundColor?: string;
  constructor(
    readonly webContents: C,
    readonly prefs: WebPreferences,
  ) {}
  setBounds(rect: ViewRect) {
    this.bounds = { ...rect };
    this.boundsCalls++;
  }
  setVisible(visible: boolean) {
    this.visible = visible;
    this.visibleCalls.push(visible);
  }
  setBackgroundColor(color: string) {
    this.backgroundColor = color;
  }
}

class FakeHostWindow {
  destroyed = false;
  scaleFactor = 1;
  readonly children: NativeView[] = [];
  readonly sent: Array<{ channel: string; payload: unknown }> = [];
  onSend?: (channel: string, payload: unknown) => void;
  focusContentsCount = 0;
  constructor(readonly id: string) {}
  isDestroyed() {
    return this.destroyed;
  }
  getScaleFactor() {
    return this.scaleFactor;
  }
  addChildView(view: NativeView) {
    if (!this.children.includes(view)) this.children.push(view);
  }
  removeChildView(view: NativeView) {
    const i = this.children.indexOf(view);
    if (i >= 0) this.children.splice(i, 1);
  }
  focusContents() {
    this.focusContentsCount++;
  }
  send(channel: string, payload: unknown) {
    this.sent.push({ channel, payload });
    this.onSend?.(channel, payload);
  }
}

export function nativeFixture(detached: string) {
  let clock = 10_000;
  let scheduled: { at: number; fn: () => void } | undefined;
  const windows = new Map(['main', detached].map((id) => [id, new FakeHostWindow(id)]));
  const activities: Array<{ windowId: string; kind: 'focus' | 'input' }> = [];
  const deps = {
    now: () => clock,
    setTimer(fn: () => void, ms: number) {
      const entry = { at: clock + ms, fn };
      scheduled = entry;
      return () => {
        if (scheduled === entry) scheduled = undefined;
      };
    },
    getWindow: (id: string) => windows.get(id),
    onUserActivity: (windowId: string, kind: 'focus' | 'input') => activities.push({ windowId, kind }),
  };
  function advanceFor(host: BrowserHost | VscodeHost) {
    return async (ms: number) => {
      clock += ms;
      if (scheduled && scheduled.at <= clock) {
        const run = scheduled.fn;
        scheduled = undefined;
        run();
      } else {
        host.sweepLifecycle();
      }
      await Promise.resolve();
    };
  }
  return { windows, activities, deps, advanceFor };
}

type Fixture = Pick<ReturnType<typeof nativeFixture>, 'windows' | 'activities'> & {
  host: BrowserHost | VscodeHost;
  advance(ms: number): Promise<void>;
};

// Run the same timing assertions through both hosts. The browser still
// exercises window.close() and VS Code tests replacement by another folder.
export async function lateDestruction<V extends FakeChild<FakeGuest>>(f: Fixture, views: V[], id: string, open: () => void) {
  const main = f.windows.get('main')!;
  const rect = { x: 0, y: 0, width: 500, height: 400 };
  const show = () => assert.equal(f.host.place('main', id, rect), true);
  const unload = async () => {
    f.host.place('main', id, null);
    await f.advance(UNLOAD_AFTER_MS);
    assert.equal(f.host.inspect(id)?.state, 'unloaded');
  };
  const verify = (old: V, fresh: V) => {
    old.webContents.emit('destroyed');
    assert.equal(f.host.inspect(id)?.visible, true);
    assert.equal(f.host.inspect(id)?.hasLiveView, true);
    assert.ok(main.children.includes(fresh));
    assert.equal(fresh.webContents.isDestroyed(), false);
  };

  open();
  show();
  const first = views[0]!;
  first.webContents.lateDestroyed = true;
  await unload();
  first.webContents.emit('destroyed');
  assert.equal(f.host.inspect(id)?.state, 'unloaded');
  show();
  const second = views[1]!;
  assert.equal(second.webContents.url, first.webContents.url);
  assert.equal(f.host.inspect(id)?.hasLiveView, true);
  second.webContents.lateDestroyed = true;
  await unload();
  show();
  const third = views[2]!;
  verify(second, third);
  third.webContents.lateDestroyed = true;
  assert.equal(f.host.destroy('main', id), true);
  open();
  show();
  const fourth = views[3]!;
  verify(third, fourth);
  show();
  return fourth;
}

export function verifyActivity(f: Fixture, id: string, guest: FakeGuest) {
  const input = () => {
    guest.emit('focus');
    guest.emit('before-input-event', {}, { type: 'keyDown', key: 'a' });
    guest.emit('before-input-event', {}, { type: 'keyUp', key: 'a' });
    for (const type of ['mouseWheel', 'mouseMove', 'mouseDown']) guest.emit('input-event', {}, { type });
  };
  input();
  assert.deepEqual(
    f.activities.map(({ windowId, kind }) => [windowId, kind]),
    [
      ['main', 'focus'],
      ['main', 'input'],
      ['main', 'input'],
      ['main', 'input'],
    ],
  );
  f.activities.length = 0;
  f.host.place('main', id, null);
  input();
  assert.deepEqual(f.activities, []);
}

export function verifyPlacement(f: Fixture, views: FakeChild<FakeGuest>[], id: string) {
  const first = { x: 10, y: 20, width: 900, height: 700 };
  const moved = { x: 30, y: 40, width: 800, height: 600 };
  const place = (rect: ViewRect | null, boundsCalls: number, visibleCalls: boolean[]) => {
    assert.equal(f.host.place('main', id, rect), true);
    const view = views[0]!;
    assert.equal(view.boundsCalls, boundsCalls);
    assert.deepEqual(view.visibleCalls, visibleCalls);
    if (rect) assert.deepEqual(view.bounds, rect);
  };
  place(first, 1, [false, true]);
  place(first, 1, [false, true]);
  place(moved, 2, [false, true]);
  place(null, 2, [false, true, false]);
  place(null, 2, [false, true, false]);
  place(moved, 2, [false, true, false, true]);
  f.host.applyBackgroundColor('#111214');
  assert.equal(views[0]!.backgroundColor, '#111214');
  return moved;
}
