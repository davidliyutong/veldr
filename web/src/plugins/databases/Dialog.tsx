// The frame of the database viewer's dialogs (a connection, a row): the
// kit's Dialog (ui/Dialog.tsx) as a form, over the whole window. Escape,
// Cancel, a press beside it and Close close it; the keyboard goes back to
// where it was.
import type { FormEvent, ReactNode } from 'react';
import { t } from '../../i18n';
import { Dialog, Switch } from '../../ui';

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
  return (
    <Dialog
      title={title}
      className={['db-dialog', className, formClassName].filter(Boolean).join(' ')}
      onCancel={onClose}
      onSubmit={onSubmit}
    >
      {children}
    </Dialog>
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

/** A setting of a dialog's form: the kit's switch and its label. */
export function SwitchField({ label, checked, onChange }: { label: string; checked: boolean; onChange(v: boolean): void }) {
  return (
    <label className="db-switch">
      <Switch checked={checked} aria-label={label} onChange={onChange} />
      <span>{label}</span>
    </label>
  );
}
