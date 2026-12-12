// The portal's questions: the kit's Dialog (centered in the wide layout, a
// sheet at the screen's foot in the narrow one: styles/portal.css), played
// in and out by the kit's Presence.
import { useState, type FormEvent, type ReactNode } from 'react';
import { Dialog } from '../../../../web/src/ui/Dialog.tsx';
import { Presence } from '../../../../web/src/ui/presence.tsx';
import { ErrorState } from '../../../../web/src/ui/States.tsx';
import { useI18n } from '../i18n/index.tsx';
import { ActionButton } from './fields.tsx';

/** A question that cannot be undone once answered (docs/features/52-ui-
 * components.md, the guards): what is lost, Cancel first (the keyboard
 * starts on it), the answer last; red when it destroys or ends something. */
export interface ConfirmRequest {
  title: string;
  message?: string;
  confirm: string;
  danger?: boolean;
  /** Runs the answer; a failure is said in the dialog, which stays. */
  run(): Promise<void>;
}

export function ConfirmDialog({ request, onClose }: { request: ConfirmRequest | null; onClose(): void }) {
  return <Presence value={request}>{(r) => <ConfirmFrame request={r} onClose={onClose} />}</Presence>;
}

function ConfirmFrame({ request, onClose }: { request: ConfirmRequest; onClose(): void }) {
  const { t, errMsg } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const answer = async () => {
    setBusy(true);
    setError(null);
    try {
      await request.run();
      onClose();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };
  return (
    <Dialog title={request.title} onCancel={() => !busy && onClose()} data-confirm="">
      <div className="dialog-body">
        {request.message}
        {error != null && <ErrorState>{errMsg(error)}</ErrorState>}
      </div>
      <div className="dialog-actions">
        <button type="button" onClick={onClose}>
          {t('common.cancel')}
        </button>
        <ActionButton primary danger={request.danger ?? true} busy={busy} onPress={() => void answer()} data-answer="confirm">
          {request.confirm}
        </ActionButton>
      </div>
    </Dialog>
  );
}

/** A dialog that is a form: Enter in a field submits it; its failure is
 * said above its buttons. */
export function FormDialog({
  open,
  title,
  description,
  wide,
  error,
  busy,
  submitLabel,
  danger,
  onSubmit,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  description?: string;
  /** Room for fields two to a row (wide layout). */
  wide?: boolean;
  error?: unknown;
  busy?: boolean;
  submitLabel: string;
  danger?: boolean;
  onSubmit(e: FormEvent<HTMLFormElement>): void;
  onClose(): void;
  children: ReactNode;
}) {
  const { t, errMsg } = useI18n();
  return (
    <Presence value={open || undefined}>
      {() => (
        <Dialog
          title={title}
          className={wide ? 'portal-dialog-wide' : undefined}
          onCancel={() => !busy && onClose()}
          onSubmit={(e) => {
            if (!busy) onSubmit(e);
          }}
        >
          <div className="dialog-body portal-dialog-body">
            {description && <p className="portal-dialog-desc">{description}</p>}
            {children}
            {error != null && <ErrorState>{errMsg(error)}</ErrorState>}
          </div>
          <div className="dialog-actions">
            <button type="button" onClick={onClose}>
              {t('common.cancel')}
            </button>
            <ActionButton submit primary danger={danger} busy={busy} data-answer="submit">
              {submitLabel}
            </ActionButton>
          </div>
        </Dialog>
      )}
    </Presence>
  );
}
