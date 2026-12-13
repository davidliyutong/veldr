// What can follow a chord's first strokes (which-key): a strip at the
// bottom of the window, above the status bar, lists each next key with the
// command it runs (greyed while that cannot run), from the keybindings in
// effect where the chord was typed (keymap.ts chordNext). It shows
// WHICH_KEY_DELAY_MS after the chord starts, so a chord typed from memory
// never flashes it, and goes when the chord completes, is cancelled
// (Escape: no binding follows) or times out. Once it shows, the chord
// waits WHICH_KEY_WAIT_MS for its next key instead of 3 s, the time to
// read the list, and a press anywhere or the window losing the focus ends
// it. It lies over the panes rather than pushing them up, which would
// resize every terminal (their programs redraw); it takes no press and no
// key, and native views give way to it as to a toast.
import { useEffect, useReducer, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { t } from '../i18n';
import { keyLabel } from '../commands/keys';
import { cancelChord, chordNext, commandEnabled, commandLabel, onChordChange, pendingChord, waitForChord } from '../commands/keymap';
import { useOverlay } from '../ui/overlay';

/** How long a chord's first strokes wait before the strip shows. */
export const WHICH_KEY_DELAY_MS = 400;
/** How long a chord waits for its next key once the strip shows. */
export const WHICH_KEY_WAIT_MS = 10_000;

/** The strip while a chord waits (corner: a window without a status bar,
 * the detached tab's). */
export function ChordHints({ corner = false }: { corner?: boolean }) {
  const [shown, setShown] = useState(false);
  const [, step] = useReducer((n: number) => n + 1, 0);
  const showing = useRef(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = onChordChange((active) => {
      clearTimeout(timer);
      timer = undefined;
      if (!active) {
        showing.current = false;
        setShown(false);
        return;
      }
      // A longer chord's next stroke: the strip says what follows it.
      if (showing.current) {
        waitForChord(WHICH_KEY_WAIT_MS);
        step();
        return;
      }
      timer = setTimeout(() => {
        timer = undefined;
        showing.current = true;
        waitForChord(WHICH_KEY_WAIT_MS);
        setShown(true);
      }, WHICH_KEY_DELAY_MS);
    });
    return () => {
      off();
      clearTimeout(timer);
    };
  }, []);
  return shown ? <Strip corner={corner} /> : null;
}

function Strip({ corner }: { corner: boolean }) {
  const overlay = useOverlay<HTMLDivElement>({
    layer: 'tooltip',
    onClose: () => cancelChord(),
    escape: false,
    closeOnOutside: false,
    returnFocus: false,
    float: 'edge',
  });
  // A press elsewhere or the window left: the chord is over.
  useEffect(() => {
    const end = () => cancelChord();
    window.addEventListener('pointerdown', end, true);
    window.addEventListener('blur', end);
    return () => {
      window.removeEventListener('pointerdown', end, true);
      window.removeEventListener('blur', end);
    };
  }, []);
  const chord = pendingChord();
  const next = chordNext();
  return createPortal(
    <div
      ref={overlay.ref}
      data-float="edge"
      {...overlay.props}
      className="chord-hints"
      data-chord-hints=""
      data-corner={corner ? '' : undefined}
      role="status"
      aria-label={t('chord.label', { chord })}
    >
      <kbd className="chord-hints-prefix">{chord}</kbd>
      <ul className="chord-hints-list">
        {next.map((n) => (
          <li key={n.key} data-key={n.key} data-disabled={n.command && !commandEnabled(n.command) ? '' : undefined}>
            <kbd>{keyLabel(n.key)}</kbd>
            <span className="chord-hints-command">
              {n.command ? commandLabel(n.command) : t('chord.more', { n: n.more })}
              {n.command && n.more > 0 ? ` ${t('chord.more', { n: n.more })}` : ''}
            </span>
          </li>
        ))}
      </ul>
      <span className="chord-hints-help">{t('chord.cancel')}</span>
    </div>,
    document.body,
  );
}
