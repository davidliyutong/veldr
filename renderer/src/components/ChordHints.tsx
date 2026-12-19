import { useWindow } from '@workspace/ui/window';
// The strip floats so showing shortcuts never resizes running terminals.
import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { t } from '../i18n';
import { keyLabel } from '@workspace/input/keys';
import { cancelChord, chordNext, commandEnabled, commandLabel, useChordHints } from '../commands/keymap';
import { useOverlay } from '@workspace/ui/overlay';

export function ChordHints({ corner = false }: { corner?: boolean }) {
  const pending = useChordHints();
  return pending ? <Strip corner={corner} chord={keyLabel(pending.prefix)} next={chordNext(pending)} /> : null;
}

function Strip({ corner, chord, next }: { corner: boolean; chord: string; next: ReturnType<typeof chordNext> }) {
  const window = useWindow();
  const document = window?.document;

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
