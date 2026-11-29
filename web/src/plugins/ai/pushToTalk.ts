// Global push-to-talk detector (default: hold Option / Alt >= 220 ms without
// combining with any other key, wheel swipe, or pointer click/drag; release to
// stop & flush; Esc cancels while recording). Disabled inside password inputs
// and leaves normal Alt/Option combinations and terminal Meta shortcuts untouched.
import { desktopShell } from '../../shell';

export const PUSH_TO_TALK_HOLD_MS = 220;

export interface PushToTalkOptions {
  holdMs?: number;
  isEnabled: () => boolean;
  onStart: () => void;
  onStop: () => void;
  onCancel: () => void;
  target?: Window;
}

function isPasswordInputFocused(): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.activeElement;
  return el instanceof HTMLInputElement && el.type.toLowerCase() === 'password';
}

export function installPushToTalk(opts: PushToTalkOptions): () => void {
  const win = opts.target ?? window;
  const holdMs = opts.holdMs ?? PUSH_TO_TALK_HOLD_MS;

  let altDown = false;
  let contaminated = false;
  let active = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const stopIfActive = () => {
    clearTimer();
    altDown = false;
    contaminated = false;
    if (active) {
      active = false;
      opts.onStop();
    }
  };

  const contaminate = () => {
    if (!altDown) return;
    contaminated = true;
    clearTimer();
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape' && active) {
      ev.preventDefault();
      ev.stopPropagation();
      clearTimer();
      altDown = false;
      contaminated = true;
      active = false;
      opts.onCancel();
      return;
    }

    if (ev.key === 'Alt') {
      if (ev.repeat || altDown) return;
      if (ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
      if (isPasswordInputFocused() || !opts.isEnabled()) return;
      altDown = true;
      contaminated = false;
      clearTimer();
      timer = setTimeout(() => {
        timer = undefined;
        if (!altDown || contaminated || isPasswordInputFocused() || !opts.isEnabled()) return;
        active = true;
        opts.onStart();
      }, holdMs);
      return;
    }

    // Any companion key while Alt is down marks this as a normal Alt/Option chord.
    contaminate();
  };

  const onKeyUp = (ev: KeyboardEvent) => {
    if (ev.key !== 'Alt') return;
    stopIfActive();
  };

  // Alt+wheel (Windows/Linux swipe) and Option+click/drag must not trigger PTT.
  const onWheel = () => contaminate();
  const onPointerDown = () => contaminate();
  const onMouseDown = () => contaminate();

  const onBlur = () => {
    stopIfActive();
  };

  const onVisibility = () => {
    if (typeof document !== 'undefined' && document.hidden) stopIfActive();
  };

  win.addEventListener('keydown', onKeyDown, true);
  win.addEventListener('keyup', onKeyUp, true);
  win.addEventListener('wheel', onWheel, { capture: true, passive: true });
  win.addEventListener('pointerdown', onPointerDown, true);
  win.addEventListener('mousedown', onMouseDown, true);
  win.addEventListener('blur', onBlur);
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
  const offWebviewKeyUp = desktopShell?.browser?.onKeyUp?.((key) => {
    if (key === 'Alt') stopIfActive();
  });

  return () => {
    clearTimer();
    win.removeEventListener('keydown', onKeyDown, true);
    win.removeEventListener('keyup', onKeyUp, true);
    win.removeEventListener('wheel', onWheel, true);
    win.removeEventListener('pointerdown', onPointerDown, true);
    win.removeEventListener('mousedown', onMouseDown, true);
    win.removeEventListener('blur', onBlur);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    offWebviewKeyUp?.();
  };
}
