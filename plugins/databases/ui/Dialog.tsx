// The frame of the database viewer's dialogs (a connection, a row): the
// kit's Dialog (ui/Dialog.tsx) as a form, over the whole window. Escape,
// Cancel, a press beside it and Close close it; the keyboard goes back to
// where it was. With what was typed not saved (dirty), Escape, a press
// beside it and Close ask first; its Cancel button closes it at once.
import type { FormEvent, ReactNode } from 'react';
import { confirmDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { Dialog, Switch } from '@workspace/ui';

/** Whether what a form shows differs from what it started with. */
export const changedFrom = (start: unknown, now: unknown) => JSON.stringify(start) !== JSON.stringify(now);

export function DbDialog({
  title,
  className,
  formClassName,
  onClose,
  onSubmit,
  dirty = false,
  children,
}: {
  title: string;
  className?: string;
  formClassName?: string;
  onClose(): void;
  onSubmit(e: FormEvent<HTMLFormElement>): void;
  /** What was typed is not saved: dropping it asks first. */
  dirty?: boolean;
  children: ReactNode;
}) {
  const cancel = () => {
    if (!dirty) return onClose();
    void confirmDialog({
      title: t('databases.discardTitle'),
      message: t('databases.discardMessage', { what: title }),
      confirm: t('databases.discard'),
      danger: true,
    }).then((ok) => ok && onClose());
  };
  return (
    <Dialog
      title={title}
      className={['db-dialog', className, formClassName].filter(Boolean).join(' ')}
      onCancel={cancel}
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
