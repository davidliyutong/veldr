// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sockets: FakeSocket[] = [];

class FakeSocket {
  static readonly OPEN = 1;
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly path: string) {
    sockets.push(this);
  }
  send(raw: string) {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
  }
  close() {
    this.readyState = 3;
  }
}

vi.mock('../../host/transport', () => ({
  openChannel: (path: string) => new FakeSocket(path) as unknown as WebSocket,
}));

vi.mock('../../attention/sound', () => ({
  unlockAudio: vi.fn(),
}));

import { conn, mobilePushPolicyOf } from '../../lib/conn';
import { initDesktopPresence } from '../../attention/presence';
import { setHostForTest } from '../../host';
import { type DesktopPresenceState, type DesktopShell } from '@workspace/desktop-contract';
import { usePrefs } from '../../core/prefs';

const emptyListener = {
  onMachines: () => {},
  onMachine: () => {},
  onAgent: () => {},
  onConnection: () => {},
};

describe('web desktop presence reporting', () => {
  const g = window as unknown as { desktopShell?: DesktopShell };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T12:00:00Z'));
    vi.stubGlobal('WebSocket', FakeSocket);
    sockets.length = 0;
    delete g.desktopShell;
    setHostForTest(undefined);
    conn.close();
    conn.setMobilePushPolicy('suppress_when_desktop_active');
    conn.reportPresence({ idleMs: 0, focused: false, screenLocked: false });
    usePrefs.setState((s) => ({ prefs: { ...s.prefs, notifyMobileWhenDesktop: 'suppress_active' } }));
  });

  afterEach(() => {
    conn.close();
    delete g.desktopShell;
    setHostForTest(undefined);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('discards queued commands and retries when the owner closes its session', () => {
    conn.start({ ...emptyListener, onConnection: () => conn.close() });
    conn.retry('old');
    sockets[0].onopen!();
    expect(sockets[0].sent).toEqual([]);
    conn.start(emptyListener);
    sockets[1].onopen!();
    expect(sockets[1].sent.map((m) => m.t)).toEqual(['active']);
    sockets[1].onclose!({ code: 1006 });
    expect(conn.nextAttempt).toBeDefined();
    conn.close();
    vi.advanceTimersByTime(10000);
    expect(conn.nextAttempt).toBeUndefined();
    expect(sockets).toHaveLength(2);
  });

  it('maps UI mobileWhenDesktop values to wire MobilePushPolicy strings', () => {
    expect(mobilePushPolicyOf('suppress_active')).toBe('suppress_when_desktop_active');
    expect(mobilePushPolicyOf('suppress_open')).toBe('never_when_desktop_open');
    expect(mobilePushPolicyOf('always')).toBe('always');
    expect(mobilePushPolicyOf('unknown')).toBe('suppress_when_desktop_active');
  });

  it('sends presence on /ws open, throttles continuous input to 2s, and bypasses throttle on lock/focus/policy changes', () => {
    conn.start(emptyListener);
    const ws = sockets[0]!;
    expect(ws.path).toBe('/ws');
    ws.onopen?.();

    expect(ws.sent.length).toBe(1);
    expect(ws.sent[0]).toMatchObject({
      t: 'active',
      focused: false,
      screenLocked: false,
      mobilePolicy: 'suppress_when_desktop_active',
    });

    // Focus transition bypasses throttle.
    conn.markActive();
    expect(ws.sent.length).toBe(2);
    expect(ws.sent[1]).toEqual({
      t: 'active',
      idle: 0,
      focused: true,
      screenLocked: false,
      mobilePolicy: 'suppress_when_desktop_active',
    });

    // Repeated input within 2s is throttled.
    vi.advanceTimersByTime(1000);
    conn.markActive();
    expect(ws.sent.length).toBe(2);

    // After 2s, input emits again.
    vi.advanceTimersByTime(1000);
    conn.markActive();
    expect(ws.sent.length).toBe(3);

    // Urgent screenLocked bypasses throttle immediately and forces focused: false.
    vi.advanceTimersByTime(100);
    conn.reportPresence({ idleMs: 0, focused: true, screenLocked: true, force: true });
    expect(ws.sent.length).toBe(4);
    expect(ws.sent[3]).toEqual({
      t: 'active',
      idle: 0,
      focused: false,
      screenLocked: true,
      mobilePolicy: 'suppress_when_desktop_active',
    });

    // Policy switch sends immediately; duplicate policy is ignored.
    conn.setMobilePushPolicy('never_when_desktop_open');
    expect(ws.sent.length).toBe(5);
    expect(ws.sent[4]?.mobilePolicy).toBe('never_when_desktop_open');
    conn.setMobilePushPolicy('never_when_desktop_open');
    expect(ws.sent.length).toBe(5);
  });

  it('relays Electron shell presence, suppresses DOM blur when shell tracks presence, and syncs policy pref', () => {
    let shellCb: ((snap: DesktopPresenceState) => void) | undefined;
    g.desktopShell = {
      mode: 'local',
      materials: [],
      onCommand: () => () => {},
      setDisabledCommands: () => {},
      setUnsaved: () => {},
      onCloseRequest: () => () => {},
      answerClose: () => {},
      pathForFile: () => '',
      windows: {
        openTab: async () => 'token',
        dock: async () => true,
        isOverMain: async () => false,
        onPresence: (fn) => {
          shellCb = fn;
          return () => {
            shellCb = undefined;
          };
        },
      },
    };
    setHostForTest(undefined);

    conn.start(emptyListener);
    const ws = sockets[0]!;
    ws.onopen?.();
    ws.sent.length = 0;

    const cleanup = initDesktopPresence();
    // Initial focus via keydown marks active.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    expect(ws.sent.at(-1)).toMatchObject({ t: 'active', idle: 0, focused: true, screenLocked: false });

    // DOM blur is ignored when Electron shell provides authoritative presence (e.g. clicking into embedded WebContentsView).
    const beforeBlur = ws.sent.length;
    window.dispatchEvent(new Event('blur'));
    expect(ws.sent.length).toBe(beforeBlur);

    // Shell lock-screen event flushes immediately over /ws.
    shellCb?.({ idleMs: 2500, focused: false, screenLocked: true });
    expect(ws.sent.at(-1)).toEqual({
      t: 'active',
      idle: 2500,
      focused: false,
      screenLocked: true,
      mobilePolicy: 'suppress_when_desktop_active',
    });

    // Updating UI preference syncs mobilePolicy immediately.
    usePrefs.setState((s) => ({ prefs: { ...s.prefs, notifyMobileWhenDesktop: 'always' } }));
    expect(ws.sent.at(-1)?.mobilePolicy).toBe('always');

    cleanup();
    expect(shellCb).toBeUndefined();
  });

  it('forwards DOM blur as focused=false when shell does not track presence', () => {
    conn.start(emptyListener);
    const ws = sockets[0]!;
    ws.onopen?.();
    ws.sent.length = 0;

    const cleanup = initDesktopPresence({ unlockSound: false });
    window.dispatchEvent(new Event('focus'));
    expect(ws.sent.at(-1)).toMatchObject({ focused: true });

    window.dispatchEvent(new Event('blur'));
    expect(ws.sent.at(-1)).toMatchObject({ focused: false });

    cleanup();
  });
});
