// A saved connection's dialog (new or edited): where the server is, who
// signs in, TLS and read-only. The password is sent once and kept
// encrypted on the hub; an edited connection keeps it unless one is typed
// or it is cleared.
import { useRef, type FormEvent } from 'react';
import { t } from '../../i18n';
import { DEFAULT_PORTS, Engine, REMOTE_ENGINES, type RemoteEngine } from './api';
import { changedFrom, DbDialog, SaveActions, SwitchField } from './Dialog';
import { Select } from '../../ui';
import type { ConnFormState } from './model';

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
  return (
    <DbDialog
      title={title}
      className="db-conn-dialog"
      formClassName="db-conn-form"
      dirty={changedFrom(start.current, form)}
      onClose={onClose}
      onSubmit={onSubmit}
    >
      <div className="dialog-body form">
        <div className="db-form-grid">
          <label>
            <span>{t('databases.field.name')}</span>
            <input required autoFocus spellCheck={false} value={form.name} onChange={(e) => set({ name: e.target.value })} />
          </label>
          <label>
            <span>{t('databases.field.engine')}</span>
            <Select<RemoteEngine>
              aria-label={t('databases.field.engine')}
              value={form.engine}
              items={REMOTE_ENGINES.map((e) => ({ value: e, label: t(`databases.engine.${e}`) }))}
              onChange={(engine) => set({ engine, port: String(DEFAULT_PORTS[engine]) })}
            />
          </label>
          <label>
            <span>{t('databases.field.host')}</span>
            <input required spellCheck={false} autoCapitalize="off" value={form.host} onChange={(e) => set({ host: e.target.value })} />
          </label>
          <label>
            <span>{t('databases.field.port')}</span>
            <input type="number" min={1} max={65535} value={form.port} onChange={(e) => set({ port: e.target.value })} />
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
