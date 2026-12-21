import { useWindow } from '../window';
// A dialog over the window, the frame every modal uses: a title, a close
// button, Escape, a press on the backdrop and Close (Close Pane, Close Tab)
// all cancel it, and the keyboard goes back where it was. It is the overlay
// stack's (overlay.ts): Escape closes what lies over it first (a list
// opened from it), and a press on the backdrop that closed such a list
// closes only the list. It lies over the whole window (a portal to the
// body: a pane clips what it holds). Tab goes round its fields (React
// Aria's focus manager), and only while the keyboard is in it: a list, a
// menu or a notification card over it takes the keyboard when used, which
// a focus trap would pull back. With onSubmit the dialog is a form: Enter
// in a field submits it. Drawn in a Presence, it plays its exit.
import { useEffect, useRef, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { FocusScope, useFocusManager } from 'react-aria';
import { X } from 'lucide-react';
import { t } from '../i18n/kit';
import { dismissedByPress, escapeTop, useOverlay } from './overlay';
import { IconButton } from './IconButton';
import { Spinner } from './Spinner';

type Data = Record<`data-${string}`, string | undefined>;

interface DialogProps {
  title: string;
  onCancel(): void;
  onSubmit?(e: FormEvent<HTMLFormElement>): void;
  className?: string;
  /** More of the head, between the title and the close button. */
  head?: ReactNode;
  /** Override the close button's accessible name. */
  closeLabel?: string;
  children: ReactNode;
}

export function Dialog({ onCancel, ...rest }: DialogProps & Data) {
  const document = useWindow()?.document;

  const overlay = useOverlay<HTMLDivElement>({ layer: 'dialog', onClose: () => onCancel() });
  return createPortal(
    <div
      ref={overlay.ref}
      className="modal-backdrop"
      data-float=""
      {...overlay.props}
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget || !overlay.open) return;
        // The press that closed a list open over the dialog closes only that.
        if (!dismissedByPress(e.target)) onCancel();
      }}
    >
      <FocusScope>
        <Frame {...rest} onCancel={onCancel} />
      </FocusScope>
    </div>,
    document.body,
  );
}

const TAB_STOPS = { tabbable: true, wrap: true } as const;

function Frame({ title, onCancel, onSubmit, className, head, closeLabel, children, ...data }: DialogProps & Data) {
  const document = useWindow()?.document;

  const modalRef = useRef<HTMLElement | null>(null);
  const focus = useFocusManager();
  // The first field of the body takes the keyboard (else the head's
  // first control, else the dialog), unless something in it took it or a
  // dialog opened over it meanwhile.
  useEffect(() => {
    let live = true;
    queueMicrotask(() => {
      const modal = modalRef.current;
      if (!live || !modal || !modal.isConnected) return;
      const modals = document.querySelectorAll('.modal');
      if (modals[modals.length - 1] !== modal) return;
      if (document.activeElement && modal.contains(document.activeElement)) return;
      if (focus?.focusFirst({ tabbable: true, accept: (el) => !el.closest('.modal-head') })) return;
      if (focus?.focusFirst({ tabbable: true })) return;
      modal.focus({ preventScroll: true });
    });
    return () => {
      live = false;
    };
  }, []);
  const frame = {
    className: `modal dialog ${className ?? ''}`.trim(),
    role: 'dialog' as const,
    'aria-modal': true,
    'aria-label': title,
    tabIndex: -1,
    'data-overlay-box': '',
    ...data,
    onKeyDown: (e: React.KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === 'Tab' && !e.altKey && !e.ctrlKey && !e.metaKey) {
        if ((e.target as Element | null)?.closest?.('.picker')) return;
        e.preventDefault();
        const next = e.shiftKey ? focus?.focusPrevious(TAB_STOPS) : focus?.focusNext(TAB_STOPS);
        if (!next) modalRef.current?.focus({ preventScroll: true });
        return;
      }
      // Not while an input method composes (Safari ends one with keyCode 229).
      if (e.key === 'Escape' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        escapeTop();
      }
    },
  };
  const label = closeLabel ?? t('dialog.close');
  const content = (
    <>
      <div className="modal-head">
        <span className="modal-title">{title}</span>
        {head}
        <span className="spacer" />
        <IconButton icon={X} label={label} onPress={() => onCancel()} />
      </div>
      {children}
    </>
  );
  return onSubmit ? (
    <form
      ref={(el) => {
        modalRef.current = el;
      }}
      {...frame}
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(e);
      }}
    >
      {content}
    </form>
  ) : (
    <div
      ref={(el) => {
        modalRef.current = el;
      }}
      {...frame}
    >
      {content}
    </div>
  );
}

export interface ConfirmDialogProps extends Data {
  title: string;
  body?: ReactNode;
  confirm: string;
  cancel?: string;
  danger?: boolean;
  busy?: boolean;
  error?: ReactNode;
  /** Initial focus on Cancel (default: true, per docs/features/52-ui-components.md#guards). */
  cancelFocus?: boolean;
  onConfirm(): void;
  onCancel(): void;
}

/** A declarative confirmation dialog: names what happens, starts keyboard focus
 * on Cancel by default, and prevents dismissal while an async action runs. */
export function ConfirmDialog({
  title,
  body,
  confirm,
  cancel,
  danger,
  busy,
  error,
  cancelFocus = true,
  onConfirm,
  onCancel,
  ...data
}: ConfirmDialogProps) {
  return (
    <Dialog title={title} onCancel={() => !busy && onCancel()} {...data}>
      {(body != null || error != null) && (
        <div className="dialog-body">
          {body}
          {error}
        </div>
      )}
      <div className="dialog-actions">
        <button type="button" autoFocus={cancelFocus} disabled={busy} onClick={onCancel}>
          {cancel ?? t('dialog.cancel')}
        </button>
        <button
          type="button"
          className={danger ? 'primary danger' : 'primary'}
          autoFocus={!cancelFocus}
          disabled={busy}
          aria-busy={busy || undefined}
          data-answer="confirm"
          onClick={onConfirm}
        >
          {busy && <Spinner />}
          <span>{confirm}</span>
        </button>
      </div>
    </Dialog>
  );
}
