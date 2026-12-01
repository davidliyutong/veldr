// The frame of the database viewer's dialogs (a connection, a row): the
// app's dialog (styles/dialogs.css) over the whole window, so a portal to
// the body, as a pane clips what it holds. Escape, Cancel, a press beside
// it and Close (useClosable) close it; the keyboard goes back to where it
// was.
import type { FormEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useClosable } from '../../dialogClose';
import { useReturnFocus } from '../../components/useDismiss';
import { t } from '../../i18n';

export function DbDialog({
  title,
  className,
  formClassName,
  onClose,
  onSubmit,
  children,
}: {
  title: string;
  className?: string;
  formClassName?: string;
  onClose(): void;
  onSubmit(e: FormEvent<HTMLFormElement>): void;
  children: ReactNode;
}) {
  useClosable(onClose);
  useReturnFocus(true);
  return createPortal(
    <div className="modal-backdrop" data-float="" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className={['modal dialog db-dialog', className].filter(Boolean).join(' ')}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onClose();
        }}
      >
        <div className="modal-head">
          <span className="modal-title">{title}</span>
          <span className="spacer" />
          <button type="button" className="icon" title={t('databases.cancel')} aria-label={t('databases.cancel')} onClick={onClose}>
            <X />
          </button>
        </div>
        <form className={formClassName} aria-label={title} onSubmit={onSubmit}>
          {children}
        </form>
      </div>
    </div>,
    document.body,
  );
}

/** A form's Cancel and Save (submit, off while saving). */
export function SaveActions({ saving, onClose }: { saving: boolean; onClose(): void }) {
  return (
    <div className="dialog-actions">
      <button type="button" onClick={onClose}>
        {t('databases.cancel')}
      </button>
      <button type="submit" className="primary" disabled={saving}>
        {t('databases.save')}
      </button>
    </div>
  );
}

/** A setting of a dialog's form: the app's on/off switch and its label. */
export function SwitchField({ label, checked, onChange }: { label: string; checked: boolean; onChange(v: boolean): void }) {
  return (
    <label className="db-switch">
      <button type="button" role="switch" className="switch" aria-checked={checked} aria-label={label} onClick={() => onChange(!checked)} />
      <span>{label}</span>
    </label>
  );
}
