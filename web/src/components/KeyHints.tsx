// The key hints' letters (keyHints.ts): each beside the top left corner of
// the control it presses, and a line at the bottom that says what to do.
// They are the overlay stack's top layer, above menus, dialogs and the
// notification area they label, and Escape closes them before what lies
// under them; nothing in them takes a press or the keyboard. Their layer is
// a point at the window's corner, so native views (the browser's, VS
// Code's) are not hidden for it; the line gives way to them as a toast does.
import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { t } from '../i18n';
import { hideKeyHints, HINTS_ATTR, installKeyHints, useKeyHints } from '../commands/keyHints';
import { useOverlay } from '../ui/overlay';

/** Follows the hints' keys on this window and draws them while they show. */
export function KeyHints() {
  useEffect(() => installKeyHints(window), []);
  const shown = useKeyHints((s) => s.hints.length > 0);
  return shown ? <HintLayer /> : null;
}

function HintLayer() {
  const hints = useKeyHints((s) => s.hints);
  const typed = useKeyHints((s) => s.typed);
  const overlay = useOverlay<HTMLDivElement>({
    layer: 'notification',
    onClose: () => hideKeyHints(),
    escape: true,
    closeOnOutside: false,
    returnFocus: false,
  });
  return createPortal(
    <div ref={overlay.ref} data-float="" {...overlay.props} className="key-hints" {...{ [HINTS_ATTR]: '' }}>
      {hints.map((h) =>
        h.label.startsWith(typed) ? (
          <span key={h.label} className="key-hint" data-hint={h.label} aria-hidden="true" style={{ left: h.x, top: h.y }}>
            {typed && <span className="key-hint-typed">{typed}</span>}
            {h.label.slice(typed.length)}
          </span>
        ) : null,
      )}
      <div className="key-hints-caption" data-float="edge" role="status">
        {t('keyHints.caption')}
      </div>
    </div>,
    document.body,
  );
}
