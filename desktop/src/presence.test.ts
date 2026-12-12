import test from 'node:test';
import assert from 'node:assert/strict';
import { DESKTOP_ACTIVE_LEASE_MS, DesktopPresenceMonitor, mobilePushPolicyFromSetting, type DesktopPresencePayload } from './presence';

test('mobilePushPolicyFromSetting maps UI setting values and wire values with safe default', () => {
  assert.equal(mobilePushPolicyFromSetting('suppress_active'), 'suppress_when_desktop_active');
  assert.equal(mobilePushPolicyFromSetting('suppress_when_desktop_active'), 'suppress_when_desktop_active');
  assert.equal(mobilePushPolicyFromSetting('suppress_open'), 'never_when_desktop_open');
  assert.equal(mobilePushPolicyFromSetting('never_when_desktop_open'), 'never_when_desktop_open');
  assert.equal(mobilePushPolicyFromSetting('always'), 'always');
  assert.equal(mobilePushPolicyFromSetting(undefined), 'suppress_when_desktop_active');
  assert.equal(mobilePushPolicyFromSetting('bogus'), 'suppress_when_desktop_active');
});

test('DesktopPresenceMonitor tracks main/detached window focus, sub-view input throttling, and window removal', () => {
  let clock = 10_000;
  let osIdleSec = 0;
  const events: Array<{ payload: DesktopPresencePayload; urgent: boolean }> = [];
  const mon = new DesktopPresenceMonitor({
    getSystemIdleTime: () => osIdleSec,
    now: () => clock,
    inputThrottleMs: 2_000,
    onChange: (payload, urgent) => events.push({ payload, urgent }),
  });

  // Main window focus emits immediately.
  mon.setWindowFocused('main', true);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    payload: { idleMs: 0, focused: true, screenLocked: false, mobilePolicy: 'suppress_when_desktop_active' },
    urgent: false,
  });

  // Detached window also focuses; blurring main keeps overall focused=true.
  clock += 500;
  mon.setWindowFocused('det-1', true);
  assert.equal(events.length, 1, 'already focused and within throttle');
  mon.setWindowFocused('main', false);
  assert.equal(events.length, 1, 'detached window is still focused');

  // Sub-view input inside throttle window updates local timestamp without spamming IPC.
  clock += 1_000;
  osIdleSec = 5;
  mon.noteViewInput('det-1');
  assert.equal(events.length, 1, 'throttled within 2s');
  assert.equal(mon.snapshot().idleMs, 0, 'local input resets idleMs immediately');

  // Once 2s passes since last emit, sub-view input emits.
  clock += 1_000;
  mon.noteViewInput('det-1');
  assert.equal(events.length, 2);
  assert.deepEqual(events[1]!.payload, {
    idleMs: 0,
    focused: true,
    screenLocked: false,
    mobilePolicy: 'suppress_when_desktop_active',
  });

  // Removing the last focused window transitions focused -> false.
  clock += 3_000;
  osIdleSec = 3;
  mon.removeWindow('det-1');
  assert.equal(events.length, 3);
  assert.deepEqual(events[2]!.payload, {
    idleMs: 3_000,
    focused: false,
    screenLocked: false,
    mobilePolicy: 'suppress_when_desktop_active',
  });

  // Sub-view focus restores focused -> true.
  clock += 500;
  mon.noteViewFocus('main');
  assert.equal(events.length, 4);
  assert.equal(events[3]!.payload.focused, true);
  assert.equal(events[3]!.payload.idleMs, 0);

  mon.dispose();
});

test('DesktopPresenceMonitor handles OS lock/suspend/unlock/resume and policy switches urgently', () => {
  let clock = 50_000;
  let osIdleSec = 0;
  const events: Array<{ payload: DesktopPresencePayload; urgent: boolean }> = [];
  const mon = new DesktopPresenceMonitor({
    getSystemIdleTime: () => osIdleSec,
    now: () => clock,
    onChange: (payload, urgent) => events.push({ payload, urgent }),
  });

  mon.setWindowFocused('main', true);
  events.length = 0;

  // Lock screen emits urgent screenLocked=true, focused=false; sub-view input is ignored while locked.
  mon.onLockScreen();
  assert.equal(events.length, 1);
  assert.equal(events[0]!.urgent, true);
  assert.deepEqual(events[0]!.payload, {
    idleMs: 0,
    focused: false,
    screenLocked: true,
    mobilePolicy: 'suppress_when_desktop_active',
  });
  clock += 5_000;
  mon.noteViewInput('main');
  assert.equal(events.length, 1, 'input ignored while screenLocked');

  // Unlock emits urgent screenLocked=false, idleMs=0.
  mon.onUnlockScreen();
  assert.equal(events.length, 2);
  assert.equal(events[1]!.urgent, true);
  assert.deepEqual(events[1]!.payload, {
    idleMs: 0,
    focused: true,
    screenLocked: false,
    mobilePolicy: 'suppress_when_desktop_active',
  });

  // Suspend without lock-screen emits urgent screenLocked=true; unattended resume preserves high OS idle time.
  mon.onSuspend();
  assert.equal(events.length, 3);
  assert.equal(events[2]!.urgent, true);
  assert.equal(events[2]!.payload.screenLocked, true);

  clock += 300_000;
  osIdleSec = 300;
  mon.onResume();
  assert.equal(events.length, 4);
  assert.equal(events[3]!.urgent, true);
  assert.equal(events[3]!.payload.screenLocked, false);
  assert.equal(events[3]!.payload.idleMs, 300_000);

  // Dark-wake resume while screen is STILL locked (lock-screen + suspend -> resume) must stay locked until unlock-screen.
  mon.onLockScreen();
  mon.onSuspend();
  const lockedCount = events.length;
  clock += 30_000;
  osIdleSec = 30;
  mon.onResume();
  assert.equal(events.length, lockedCount, 'dark-wake resume does not clear active lock-screen');
  assert.equal(mon.snapshot().screenLocked, true);
  mon.onUnlockScreen();
  assert.equal(events.length, lockedCount + 1);
  assert.equal(events.at(-1)!.payload.screenLocked, false);

  // Policy change emits urgent update only when the mapped policy actually changes.
  const beforePolicy = events.length;
  mon.setMobilePolicy('suppress_open');
  assert.equal(events.length, beforePolicy + 1);
  assert.equal(events.at(-1)!.urgent, true);
  assert.equal(events.at(-1)!.payload.mobilePolicy, 'never_when_desktop_open');
  mon.setMobilePolicy('never_when_desktop_open');
  assert.equal(events.length, beforePolicy + 1, 'unchanged policy does not re-emit');

  mon.dispose();
});

test('DesktopPresenceMonitor polls OS idle time, goes quiet after 90s idle, and stops on dispose', () => {
  let clock = 100_000;
  let osIdleSec = 10;
  let pollFn: (() => void) | undefined;
  let cancelled = false;
  const events: DesktopPresencePayload[] = [];

  const mon = new DesktopPresenceMonitor({
    getSystemIdleTime: () => osIdleSec,
    now: () => clock,
    pollIntervalMs: 15_000,
    setInterval: (fn) => {
      pollFn = fn;
      return () => {
        cancelled = true;
      };
    },
    onChange: (payload) => events.push(payload),
  });

  mon.start();
  assert.ok(pollFn, 'poll interval registered');

  // While user is active in another OS app (local idle 60s, OS idle 5s), Math.min yields 5s -> heartbeat emitted.
  clock += 60_000;
  osIdleSec = 5;
  pollFn!();
  assert.equal(events.length, 1);
  assert.equal(events[0]!.idleMs, 5_000);

  // Crossing >= 90s idle emits once, then subsequent polls stay quiet while continuously idle.
  clock += DESKTOP_ACTIVE_LEASE_MS + 10_000;
  osIdleSec = 100;
  pollFn!();
  assert.equal(events.length, 2);
  assert.equal(events[1]!.idleMs, 100_000);

  clock += 15_000;
  osIdleSec = 115;
  pollFn!();
  assert.equal(events.length, 2, 'quiet while continuously idle >= 90s');

  // User moves mouse in another app (OS idle drops back to 2s) -> heartbeat resumes.
  clock += 15_000;
  osIdleSec = 2;
  pollFn!();
  assert.equal(events.length, 3);
  assert.equal(events[2]!.idleMs, 2_000);

  // Dispose cancels interval and suppresses further emissions.
  mon.dispose();
  assert.equal(cancelled, true);
  mon.setWindowFocused('main', true);
  pollFn!();
  assert.equal(events.length, 3);
});
