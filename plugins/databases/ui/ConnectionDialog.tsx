// A saved connection's dialog (new or edited): where the server is, who
// signs in, TLS and read-only. It stays a dialog (the kit's, as a form):
// it has many fields, and its password is a secret. The password is sent
// once and kept encrypted on the hub; an edited connection keeps it unless
// one is typed or it is cleared. A field that must be filled says so under
// itself once it was left empty, or when Save is pressed with it empty
// (which then saves nothing and puts the keyboard there).
import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { t } from '@host/i18n';
import { DEFAULT_PORTS, Engine, REMOTE_ENGINES, type RemoteEngine } from './api';
import { changedFrom, DbDialog, SaveActions, SwitchField } from './Dialog';
import { NumberField, Select, validators } from '@workspace/ui';
import type { ConnFormState } from './model';

/** The fields that must be filled. */
type Required = 'name' | 'host';
const filled = validators.required();

/** A field of the form: its label above, what is wrong with it under. */
function Field({ label, error, errorId, children }: { label: string; error?: string; errorId: string; children: ReactNode }) {
  return (
    <label>
      <span>{label}</span>
      {children}
      {error && (
        <small id={errorId} className="db-field-error">
          {error}
        </small>
      )}
    </label>
  );
}

export function ConnectionDialog({
  form,
  saving,
  onChange,
  onSubmit,
  onClose,
}: {
  form: ConnFormState;
  saving: boolean;
  onChange(f: ConnFormState): void;
  onSubmit(e: FormEvent<HTMLFormElement>): void;
  onClose(): void;
}) {
  const title = t(form.editingId ? 'databases.editConnection' : 'databases.newConnection');
  const set = (patch: Partial<ConnFormState>) => onChange({ ...form, ...patch });
  const start = useRef(form);
  // What must be filled says so once it was left, or Save was pressed.
  const [shown, setShown] = useState<Partial<Record<Required, boolean>>>({});
  const errors: Record<Required, string | undefined> = { name: filled(form.name, {}), host: filled(form.host, {}) };
  const errorOf = (k: Required) => (shown[k] ? errors[k] : undefined);
  const fields = useRef<Partial<Record<Required, HTMLInputElement | null>>>({});
  const submit = (e: FormEvent<HTMLFormElement>) => {
    const wrong = (['name', 'host'] as const).filter((k) => errors[k]);
    if (wrong.length) {
      e.preventDefault();
      setShown({ name: true, host: true });
      fields.current[wrong[0]]?.focus();
      return;
    }
    onSubmit(e);
  };
  const requiredProps = (k: Required) => ({
    ref: (el: HTMLInputElement | null) => void (fields.current[k] = el),
    'aria-required': true,
    'aria-invalid': errorOf(k) ? true : undefined,
    'aria-describedby': errorOf(k) ? `db-conn-${k}-error` : undefined,
    onBlur: () => setShown((s) => ({ ...s, [k]: true })),
  });
  return (
    <DbDialog
      title={title}
      className="db-conn-dialog"
      formClassName="db-conn-form"
      dirty={changedFrom(start.current, form)}
      onClose={onClose}
      onSubmit={submit}
    >
      <div className="dialog-body form">
        <div className="db-form-grid">
          <Field label={t('databases.field.name')} error={errorOf('name')} errorId="db-conn-name-error">
            <input
              {...requiredProps('name')}
              autoFocus
              spellCheck={false}
              value={form.name}
              onChange={(e) => set({ name: e.target.value })}
            />
          </Field>
          <label>
            <span>{t('databases.field.engine')}</span>
            <Select<RemoteEngine>
              aria-label={t('databases.field.engine')}
              value={form.engine}
              items={REMOTE_ENGINES.map((e) => ({ value: e, label: t(`databases.engine.${e}`) }))}
              onChange={(engine) => set({ engine, port: String(DEFAULT_PORTS[engine]) })}
            />
          </label>
          <Field label={t('databases.field.host')} error={errorOf('host')} errorId="db-conn-host-error">
            <input
              {...requiredProps('host')}
              spellCheck={false}
              autoCapitalize="off"
              value={form.host}
              onChange={(e) => set({ host: e.target.value })}
            />
          </Field>
          <label>
            <span>{t('databases.field.port')}</span>
            {/* Emptied, the engine's own port is used. */}
            <NumberField
              aria-label={t('databases.field.port')}
              value={form.port.trim() ? Number(form.port) : NaN}
              minValue={1}
              maxValue={65535}
              steppers={false}
              formatOptions={{ useGrouping: false }}
              onChange={(n) => set({ port: Number.isFinite(n) ? String(n) : '' })}
            />
          </label>
          <label>
            <span>{t('databases.field.database')}</span>
            <input spellCheck={false} autoCapitalize="off" value={form.database} onChange={(e) => set({ database: e.target.value })} />
          </label>
          {form.engine === Engine.MongoDB && (
            <label>
              <span>{t('databases.field.authSource')}</span>
              <input
                spellCheck={false}
                autoCapitalize="off"
                value={form.authSource}
                onChange={(e) => set({ authSource: e.target.value })}
              />
            </label>
          )}
          <label>
            <span>{t('databases.field.username')}</span>
            <input
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              value={form.username}
              onChange={(e) => set({ username: e.target.value })}
            />
          </label>
          <label>
            <span>{t('databases.field.password')}</span>
            <input
              type="password"
              autoComplete="new-password"
              placeholder={form.editingId && form.hasPassword ? t('databases.field.passwordUnchanged') : ''}
              value={form.password}
              onChange={(e) => set({ password: e.target.value, clearPassword: false })}
            />
          </label>
        </div>
        <div className="db-switches">
          <SwitchField label={t('databases.field.ssl')} checked={form.ssl} onChange={(ssl) => set({ ssl })} />
          <SwitchField label={t('databases.field.readOnly')} checked={form.readOnly} onChange={(readOnly) => set({ readOnly })} />
          {form.editingId && form.hasPassword && (
            <SwitchField
              label={t('databases.field.clearPassword')}
              checked={form.clearPassword}
              onChange={(clearPassword) => set({ clearPassword, password: '' })}
            />
          )}
        </div>
      </div>
      <SaveActions saving={saving} onClose={onClose} />
    </DbDialog>
  );
}
