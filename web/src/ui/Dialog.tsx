// A dialog over the window, the frame every modal uses: a title, a close
// button, Escape, a press on the backdrop and Close (useClosable) all cancel
// it, and the keyboard goes back where it was. It lies over the whole
// window (a portal to the body: a pane clips what it holds). With onSubmit
// the dialog is a form: Enter in a field submits it.
import { useEffect, useRef, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useClosable } from '../dialogClose';
import { t } from '../i18n';

type Data = Record<`data-${string}`, string | undefined>;

const TABBABLE =
  'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"]), [contenteditable]:not([contenteditable="false"])';

function tabbableIn(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(TABBABLE)].filter(
    (el) => !el.closest('[hidden], [inert]') && el.getAttribute('aria-hidden') !== 'true',
  );
}

export function Dialog({
  title,
  onCancel,
  onSubmit,
  className,
  head,
  children,
  ...data
}: {
  title: string;
  onCancel(): void;
  onSubmit?(e: FormEvent<HTMLFormElement>): void;
  className?: string;
  /** More of the head, between the title and the close button. */
  head?: ReactNode;
  children: ReactNode;
} & Data) {
  useClosable(onCancel);
  const backdrop = useRef<HTMLDivElement>(null);
  const modalRef = useRef<HTMLElement | null>(null);
  // A press on the backdrop that closed a list open over the dialog (a
  // Picker's) closes only that list.
  const pickerOpen = useRef(false);
  useEffect(() => {
    let live = true;
    const before = document.activeElement;
    queueMicrotask(() => {
      const modal = modalRef.current;
      if (!live || !modal || !modal.isConnected) return;
      const modals = document.querySelectorAll('.modal');
      if (modals[modals.length - 1] !== modal) return;
      if (document.activeElement && modal.contains(document.activeElement)) return;
      const list = tabbableIn(modal);
      const bodyFirst = list.find((el) => !el.closest('.modal-head'));
      (bodyFirst ?? list[0] ?? modal).focus({ preventScroll: true });
    });
    const onPointerDown = (e: Event) => {
      pickerOpen.current = e.target === backdrop.current && !!document.querySelector('.picker');
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      live = false;
      document.removeEventListener('pointerdown', onPointerDown, true);
      const now = document.activeElement;
      const lost = !now || now === document.body || !now.isConnected;
      if (lost && before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true });
    };
  }, []);
  const frame = {
    className: `modal dialog ${className ?? ''}`.trim(),
    role: 'dialog' as const,
    'aria-modal': true,
    'aria-label': title,
    tabIndex: -1,
    ...data,
    onKeyDown: (e: React.KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === 'Tab' && !e.altKey && !e.ctrlKey && !e.metaKey) {
        if ((e.target as Element | null)?.closest?.('.picker')) return;
        const modal = modalRef.current;
        if (!modal) return;
        const list = tabbableIn(modal);
        if (!list.length) {
          e.preventDefault();
          modal.focus({ preventScroll: true });
          return;
        }
        const active = document.activeElement as HTMLElement | null;
        const idx = active ? list.indexOf(active) : -1;
        if (e.shiftKey) {
          if (idx <= 0) {
            e.preventDefault();
            list[list.length - 1]!.focus({ preventScroll: true });
          }
        } else if (idx === -1 || idx >= list.length - 1) {
          e.preventDefault();
          list[0]!.focus({ preventScroll: true });
        }
        return;
      }
      // Not while an input method composes (Safari ends one with keyCode 229).
      if (e.key === 'Escape' && !e.nativeEvent.isComposing && e.keyCode !== 229) onCancel();
    },
  };
  const content = (
    <>
      <div className="modal-head">
        <span className="modal-title">{title}</span>
        {head}
        <span className="spacer" />
        <button type="button" className="icon" title={t('dialog.cancel')} aria-label={t('dialog.cancel')} onClick={onCancel}>
          <X />
        </button>
      </div>
      {children}
    </>
  );
  return createPortal(
    <div
      ref={backdrop}
      className="modal-backdrop"
      data-float=""
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (pickerOpen.current) pickerOpen.current = false;
        else onCancel();
      }}
    >
      {onSubmit ? (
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
      )}
    </div>,
    document.body,
  );
}
