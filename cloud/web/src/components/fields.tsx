// The portal's form parts, on the kit's field look (ui.css `.ui-field`): a
// label above its field, what is wrong under it in red (the field's border
// too), else a grey line that says more. Fields are a control high under a
// mouse and 16 px text under a finger, which iOS does not zoom into
// (styles/base.css). A form's fields go two to a row in the wide layout
// (FormGrid), one under another in the narrow one.
import { useState, type InputHTMLAttributes, type ReactNode } from 'react';
import { Eye, EyeOff, RefreshCw } from 'lucide-react';
import { IconButton } from '../../../../web/src/ui/IconButton.tsx';
import { Spinner } from '../../../../web/src/ui/Spinner.tsx';
import { Tooltip } from '../../../../web/src/ui/Tooltip.tsx';
import { disabledTriggerProps, type DisabledReason } from '../../../../web/src/ui/disabled.ts';
import { useI18n } from '../i18n/index.tsx';

export function Field({
  id,
  label,
  optional,
  hint,
  error,
  aside,
  span,
  children,
}: {
  id: string;
  label: string;
  /** Not required: said after the label. */
  optional?: boolean;
  hint?: ReactNode;
  error?: string | null;
  /** A button at the label's end (Generate, Clear Saved Secret). */
  aside?: ReactNode;
  /** It takes the whole row of a FormGrid. */
  span?: boolean;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div className="ui-field portal-field" data-span={span ? 'all' : undefined}>
      <div className="portal-field-label">
        <label htmlFor={id} className="ui-field-label">
          {label}
          {optional && <span className="portal-optional"> {t('common.optional')}</span>}
        </label>
        {aside}
      </div>
      {children}
      {error ? (
        <span id={`${id}-message`} className="ui-field-message" role="alert">
          {error}
        </span>
      ) : (
        hint && (
          <span id={`${id}-message`} className="ui-field-description">
            {hint}
          </span>
        )
      )}
    </div>
  );
}

type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'className'> & {
  id: string;
  invalid?: boolean;
  /** A field shown in a monospace font (a URL, an id). */
  mono?: boolean;
  /** A code typed digit by digit, wide and spaced. */
  code?: boolean;
};

const inputClass = ({ mono, code }: { mono?: boolean; code?: boolean }) =>
  ['input', 'ui-field-input', 'portal-input', mono && 'mono', code && 'portal-code-input'].filter(Boolean).join(' ');

/** A text field of a Field: its message names it (aria-describedby). */
export function TextInput({ id, invalid, mono, code, ...props }: InputProps) {
  return (
    <input
      id={id}
      {...props}
      className={inputClass({ mono, code })}
      aria-invalid={invalid || undefined}
      aria-describedby={`${id}-message`}
    />
  );
}

/** A password field with a button that shows or hides what is typed. */
export function PasswordInput({ id, invalid, ...props }: Omit<InputProps, 'type' | 'mono' | 'code'>) {
  const { t } = useI18n();
  const [visible, setVisible] = useState(false);
  return (
    <div className="portal-password">
      <input
        id={id}
        {...props}
        type={visible ? 'text' : 'password'}
        className={inputClass({})}
        aria-invalid={invalid || undefined}
        aria-describedby={`${id}-message`}
      />
      <IconButton
        icon={visible ? <EyeOff aria-hidden /> : <Eye aria-hidden />}
        label={visible ? t('common.hide') : t('common.show')}
        pressed={visible}
        onPress={() => setVisible((v) => !v)}
      />
    </div>
  );
}

/** Fields two to a row in the wide layout, one per row in the narrow one. */
export function FormGrid({ children }: { children: ReactNode }) {
  return <div className="portal-form-grid">{children}</div>;
}

/** A button that runs work: while it runs it turns and cannot be pressed
 * again; one that cannot act says why. */
export function ActionButton({
  children,
  busy,
  disabledReason,
  primary,
  danger,
  submit,
  onPress,
  className,
  ...data
}: {
  children: ReactNode;
  busy?: boolean;
  disabledReason?: DisabledReason;
  primary?: boolean;
  danger?: boolean;
  /** Submits its form. */
  submit?: boolean;
  onPress?(): void;
  className?: string;
} & Record<`data-${string}`, string | undefined>) {
  const reason: DisabledReason | undefined = busy ? 'running' : disabledReason;
  const look = [primary && 'primary', danger && 'danger', className].filter(Boolean).join(' ') || undefined;
  return (
    <Tooltip disabledReason={busy ? undefined : disabledReason}>
      <button
        type={submit ? 'submit' : 'button'}
        {...data}
        className={look}
        aria-busy={busy || undefined}
        onClick={onPress}
        {...disabledTriggerProps(reason)}
      >
        {busy && <Spinner />}
        <span>{children}</span>
      </button>
    </Tooltip>
  );
}

/** A form's buttons, at its end. */
export function FormActions({ children }: { children: ReactNode }) {
  return <div className="portal-form-actions">{children}</div>;
}

/** Reads a list again: it turns while it reads, and cannot be pressed then. */
export function RefreshAction({ busy, onPress }: { busy: boolean; onPress(): void }) {
  const { t } = useI18n();
  return (
    <IconButton
      icon={<RefreshCw className={busy ? 'spin' : undefined} aria-hidden />}
      label={t('common.refresh')}
      busy={busy}
      disabledReason={busy ? 'running' : undefined}
      onPress={onPress}
      data-action="refresh"
    />
  );
}
