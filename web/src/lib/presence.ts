// Desktop human-presence reporter: combines DOM input/focus/blur events,
// Electron shell window/subview/OS lock-screen snapshots, and the user's
// `notifications.mobileWhenDesktop` preference onto the `/ws` event channel.
import { host } from '../host';
import { getPrefs, usePrefs } from '../prefs';
import { unlockAudio } from '../attention/sound';
import { conn, mobilePushPolicyOf } from './conn';

export interface InitPresenceOptions {
  /** Whether user gestures should also unlock Web Audio for notification chimes. */
  readonly unlockSound?: boolean;
}

/** Attaches desktop presence listeners on the current window (main, detached,
 * or standalone) and returns a cleanup function. */
export function initDesktopPresence(opts: InitPresenceOptions = {}): () => void {
  const unlockSound = opts.unlockSound !== false;
  const syncPolicy = () => {
    conn.setMobilePushPolicy(mobilePushPolicyOf(getPrefs().notifyMobileWhenDesktop));
  };
  syncPolicy();
  const offPrefs = usePrefs.subscribe((s, prev) => {
    if (s.prefs.notifyMobileWhenDesktop !== prev.prefs.notifyMobileWhenDesktop) syncPolicy();
  });

  const onInput = () => {
    conn.markActive();
    if (unlockSound && getPrefs().notifySound) unlockAudio();
  };
  const onFocus = () => {
    conn.markActive();
  };
  const windowPort = host().window;
  const tracksShellPresence = windowPort.canTrackPresence;
  const onBlur = () => {
    // Inside the desktop shell, clicking into an embedded VS Code or Browser
    // WebContentsView blurs the outer page DOM while the window stays focused;
    // the shell's presence stream reports the authoritative focused state.
    if (!tracksShellPresence) {
      conn.reportPresence({ focused: false });
    }
  };

  for (const ev of ['pointerdown', 'keydown'] as const) {
    window.addEventListener(ev, onInput, { capture: true, passive: true });
  }
  window.addEventListener('focus', onFocus);
  window.addEventListener('blur', onBlur);

  const offHost = windowPort.onPresence((snap) => {
    conn.reportPresence({
      idleMs: snap.idleMs,
      focused: snap.focused,
      screenLocked: snap.screenLocked,
      force: snap.screenLocked,
    });
  });

  return () => {
    offPrefs();
    offHost();
    for (const ev of ['pointerdown', 'keydown'] as const) {
      window.removeEventListener(ev, onInput, { capture: true });
    }
    window.removeEventListener('focus', onFocus);
    window.removeEventListener('blur', onBlur);
  };
}
