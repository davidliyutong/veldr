import { followWindows } from '@workspace/ui/window';
// Desktop human-presence reporter: combines DOM input/focus/blur events,
// Electron shell window/subview/OS lock-screen snapshots, and the user's
// `notifications.mobileWhenDesktop` preference onto the `/ws` event channel.
import { host } from '../host';
import { getPrefs, usePrefs } from '../core/prefs';
import { unlockAudio } from './sound';
import { conn, mobilePushPolicyOf } from '../lib/conn';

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

  const stopWindows = followWindows((owner) => {
    for (const ev of ['pointerdown', 'keydown'] as const) {
      owner.addEventListener(ev, onInput, { capture: true, passive: true });
    }
    owner.addEventListener('focus', onFocus);
    owner.addEventListener('blur', onBlur);

    return () => {
      for (const ev of ['pointerdown', 'keydown'] as const) {
        owner.removeEventListener(ev, onInput, { capture: true });
      }
      owner.removeEventListener('focus', onFocus);
      owner.removeEventListener('blur', onBlur);
    };
  });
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
    stopWindows();
  };
}
