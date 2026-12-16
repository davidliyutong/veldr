// The vault's file dialogs: exporting variables into a file encrypted
// under a passphrase of its own, and importing one. The hub opens the
// vault's values and seals them into the file, and opens a file and saves
// its values, so no value reaches the page; the page holds the file
// (ciphertext) and the passphrases typed, in memory only. Exporting is a
// bulk release: it asks for the vault's passphrase again. Whether the
// chosen or all are exported is a segmented control (two choices that stay
// two); the file is chosen with the kit's FileField.
import { ALL_MACHINES, MAX_EXPORT_FILE, MIN_EXPORT_PASSPHRASE, validName } from '../shared/contract.ts';
import { useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { Download, FileUp } from 'lucide-react';
import { useStore } from '@host/windowState';
import { t } from '@host/i18n';
import {
  errorText,
  loadVault,
  openSession,
  useVault,
  vaultApi,
  VaultError,
  type ImportAction,
  type ImportPreview,
  type ImportVariable,
} from './api';
import { StrengthBar, chars, noManager } from './fields';
import { closeVaultDialog, exportFileName, saveFile, useVaultDialog } from './dialogs';
import { Badge, Dialog, FileField, Segmented, Select, StatusBadge } from '@workspace/ui';
import './vault.css';

/** A failure's message, with the variable it is about. */
function namedError(e: unknown): string {
  const text = errorText(e);
  return e instanceof VaultError && e.variable ? `${e.variable}: ${text}` : text;
}

/** The open dialog, drawn over the page (a status item of the plugin). */
export function VaultDialogs() {
  const dialog = useVaultDialog((s) => s.dialog);
  if (!dialog) return null;
  return dialog.kind === 'export' ? <ExportDialog names={dialog.names} /> : <ImportDialog />;
}

/** A modal of the vault's. */
function Modal({ title, wide, children, onSubmit }: { title: string; wide?: boolean; children: ReactNode; onSubmit(): void }) {
  return (
    <Dialog title={title} className={`vault-transfer${wide ? ' wide' : ''}`} onCancel={closeVaultDialog} onSubmit={onSubmit}>
      {children}
    </Dialog>
  );
}

/** The vault's passphrase, asked again (an export) or to open the page's
 * session first (an import from a page without one). */
function VaultPassphrase({ value, onChange, label }: { value: string; onChange(v: string): void; label: string }) {
  return (
    <label className="vault-field">
      <span>{label}</span>
      <input className="input" type="password" {...noManager} value={value} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

/** Exporting the variables named (or all) into an encrypted file. */
function ExportDialog({ names }: { names?: string[] }) {
  const variables = useVault((s) => s.variables);

  useEffect(() => {
    if (!useVault.getState().status) void loadVault();
  }, []);
  const [scope, setScope] = useState<'selected' | 'all'>(names?.length ? 'selected' : 'all');
  const selected = useMemo(() => (names ?? []).filter((n) => variables.some((v) => v.name === n)), [names, variables]);
  const chosen = scope === 'selected' ? selected : variables.map((v) => v.name);
  const [pass, setPass] = useState('');
  const [filePass, setFilePass] = useState('');
  const [repeat, setRepeat] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setErr('');
    if (filePass !== repeat) return setErr(t('vault.error.mismatch'));
    setBusy(true);
    try {
      // A page without a session opens one with the same passphrase.
      if (!useVault.getState().session) await openSession(pass);
      const body = { passphrase: pass, filePassphrase: filePass };
      const text = await vaultApi.exportFile(scope === 'all' ? { ...body, all: true } : { ...body, names: chosen });
      saveFile(text, exportFileName());
      closeVaultDialog();
      void loadVault();
    } catch (e) {
      setErr(namedError(e));
    } finally {
      setBusy(false);
    }
  };
  const ready = chosen.length > 0 && !!pass && chars(filePass) >= MIN_EXPORT_PASSPHRASE && !!repeat;
  return (
    <Modal title={t('vault.export.title')} onSubmit={() => void submit()}>
      <div className="dialog-body vault-fields">
        {names?.length ? (
          <Segmented<'selected' | 'all'>
            aria-label={t('vault.export.scope')}
            options={[
              { value: 'selected', label: t('vault.export.selected', { n: selected.length }) },
              { value: 'all', label: t('vault.export.all', { n: variables.length }) },
            ]}
            value={scope}
            onChange={setScope}
          />
        ) : (
          <p className="vault-hint">{t('vault.export.all', { n: variables.length })}</p>
        )}
        <div className="ui-flow vault-chips" data-chosen>
          {chosen.slice(0, 40).map((n) => (
            <code key={n}>{n}</code>
          ))}
          {chosen.length > 40 && <span className="muted">{t('vault.export.more', { n: chosen.length - 40 })}</span>}
        </div>
        <VaultPassphrase label={t('vault.export.passphrase')} value={pass} onChange={setPass} />
        <label className="vault-field">
          <span>{t('vault.export.filePassphrase')}</span>
          <input className="input" type="password" {...noManager} value={filePass} onChange={(e) => setFilePass(e.target.value)} />
        </label>
        <StrengthBar value={filePass} />
        <label className="vault-field">
          <span>{t('vault.passphraseRepeat')}</span>
          <input className="input" type="password" {...noManager} value={repeat} onChange={(e) => setRepeat(e.target.value)} />
        </label>
        <p className="vault-hint">{t('vault.export.warning')}</p>

        {err && <div className="callout error">{err}</div>}
      </div>
      <div className="dialog-actions">
        <span className="spacer" />
        <button type="button" onClick={closeVaultDialog}>
          {t('dialog.cancel')}
        </button>
        <button className="primary" type="submit" disabled={busy || !ready}>
          <Download /> {t('vault.export.button', { n: chosen.length })}
        </button>
      </div>
    </Modal>
  );
}

interface Row {
  action: ImportAction;
  /** The new name of a rename. */
  as: string;
}

/** What a variable may become: taken names are skipped, overwritten or
 * renamed; a name the vault does not take only renamed; an invalid
 * variable only skipped. */
function actionsOf(v: ImportVariable): ImportAction[] {
  if (v.invalid === 'invalid_name') return ['skip', 'rename'];
  if (v.invalid) return ['skip'];
  return v.exists ? ['skip', 'overwrite', 'rename'] : ['import', 'skip', 'rename'];
}

function defaultAction(v: ImportVariable): ImportAction {
  return v.invalid || v.exists ? 'skip' : 'import';
}

type ImportStep =
  | { kind: 'choose'; file?: File; error?: string }
  | { kind: 'reading'; file: File; read: AbortController }
  | { kind: 'review' | 'saving'; file: File; text: string; phrase: string; preview: ImportPreview; rows: Row[]; error?: string };

/** Importing an export file: the file and its passphrase, a preview of
 * what it holds (without values), a choice per variable, then one write. */
function ImportDialog() {
  const machines = useStore((s) => s.machines);

  const session = useVault((s) => s.session);
  const variables = useVault((s) => s.variables);
  useEffect(() => {
    if (!useVault.getState().status) void loadVault();
  }, []);
  const [step, setStep] = useState<ImportStep>({ kind: 'choose' });
  const [filePass, setFilePass] = useState('');
  const [pass, setPass] = useState('');
  useLayoutEffect(() => {
    if (step.kind === 'reading') return () => step.read.abort();
  }, [step]);

  const pick = (file: File) =>
    setStep(file.size > MAX_EXPORT_FILE ? { kind: 'choose', error: t('vault.error.too_large') } : { kind: 'choose', file });

  const read = async () => {
    if (step.kind !== 'choose' || !step.file) return;
    const file = step.file;
    const reading = { kind: 'reading', file, read: new AbortController() } as const;
    const { signal } = reading.read;
    setStep(reading);
    try {
      const text = await file.text();
      signal.throwIfAborted();
      if (!useVault.getState().session) await openSession(pass);
      signal.throwIfAborted();
      const preview = await vaultApi.importPreview(text, filePass, signal);
      const rows = preview.variables.map((v) => ({ action: defaultAction(v), as: v.name }));
      // The choices refer to positions in these exact encrypted bytes.
      setStep((s) => (s === reading ? { kind: 'review', file, text, phrase: filePass, preview, rows } : s));
    } catch (e) {
      setStep((s) => (s === reading ? { kind: 'choose', file, error: namedError(e) } : s));
    }
  };

  if (step.kind === 'choose' || step.kind === 'reading') {
    const { file } = step;
    const err = step.kind === 'choose' && step.error;
    return (
      <Modal title={t('vault.import.title')} onSubmit={() => void read()}>
        <div className="dialog-body vault-fields">
          <div className="vault-field">
            <span>{t('vault.import.file')}</span>
            <FileField label={t('vault.import.file')} accept=".json,application/json" value={file} data-field="file" onChange={pick} />
          </div>
          <label className="vault-field">
            <span>{t('vault.import.filePassphrase')}</span>
            <input
              className="input"
              type="password"
              {...noManager}
              value={filePass}
              onChange={(e) => {
                setFilePass(e.target.value);
                if (step.kind === 'reading') pick(step.file);
              }}
            />
          </label>
          {!session && <VaultPassphrase label={t('vault.import.passphrase')} value={pass} onChange={setPass} />}

          {err && <div className="callout error">{err}</div>}
        </div>
        <div className="dialog-actions">
          <span className="spacer" />
          <button type="button" onClick={closeVaultDialog}>
            {t('dialog.cancel')}
          </button>
          <button className="primary" type="submit" disabled={step.kind === 'reading' || !file || !filePass || (!session && !pass)}>
            {t('vault.import.read')}
          </button>
        </div>
      </Modal>
    );
  }

  const { file, rows, preview, error: err } = step;
  const busy = step.kind === 'saving';
  const setRows = (change: (rows: Row[]) => Row[]) => setStep((s) => (s.kind === 'review' ? { ...s, rows: change(s.rows) } : s));
  // Where each variable lands, and why a new name cannot be.
  const targets = rows.map((r, i) => (r.action === 'skip' ? '' : r.action === 'rename' ? r.as.trim() : preview.variables[i].name));
  const renameError = (i: number): string => {
    if (rows[i]?.action !== 'rename') return '';
    const n = targets[i];
    if (!validName(n)) return t('vault.error.invalid_name');
    if (variables.some((v) => v.name === n) || targets.some((x, j) => j !== i && x === n)) return t('vault.error.exists');
    return '';
  };
  const count = targets.filter(Boolean).length;
  const valid = rows.every((_, i) => !renameError(i));
  const commit = async () => {
    if (busy || !count || !valid) return;
    const owner = useVaultDialog.getState().dialog;
    setStep({ ...step, kind: 'saving', error: undefined });
    try {
      const choices = rows.map((r, i) => ({ i, action: r.action, ...(r.action === 'rename' ? { as: r.as.trim() } : {}) }));
      await vaultApi.importFile(step.text, step.phrase, choices);
      if (useVaultDialog.getState().dialog === owner) closeVaultDialog();
      await loadVault();
    } catch (e) {
      setStep({ ...step, error: namedError(e) });
    }
  };
  const label = (id: string) => machines[id]?.label ?? preview.machines.find((m) => m.id === id)?.label ?? id;
  const access = (v: ImportVariable) =>
    v.machines.includes(ALL_MACHINES)
      ? t('vault.machines.all')
      : v.machines.length
        ? v.machines.map(label).join(', ')
        : t('vault.machines.none');
  const setRow = (i: number, r: Partial<Row>) => setRows((rs) => rs.map((x, j) => (j === i ? { ...x, ...r } : x)));
  const anyExists = preview.variables.some((v) => v.exists && !v.invalid);

  return (
    <Modal title={t('vault.import.title')} wide onSubmit={() => void commit()}>
      <div className="dialog-body vault-fields">
        {anyExists && (
          <label className="vault-import-bulk">
            <span>{t('vault.import.existing')}</span>
            <Select<ImportAction>
              aria-label={t('vault.import.existing')}
              value={undefined}
              placeholder={t('vault.import.existingPick')}
              items={(['skip', 'overwrite'] as const).map((a) => ({ value: a, label: t(`vault.import.action.${a}`) }))}
              onChange={(a) =>
                setRows((rs) => rs.map((r, i) => (preview.variables[i].exists && !preview.variables[i].invalid ? { ...r, action: a } : r)))
              }
            />
          </label>
        )}
        <ul className="vault-import-list">
          {preview.variables.map((v, i) => {
            const r = rows[i];
            const bad = renameError(i);
            return (
              <li key={i} className={`vault-import-row ${r.action}`} data-name={v.name}>
                <div className="vault-import-head">
                  <code className="vault-name ellipsis">{v.name}</code>
                  {v.injectOnly && <Badge>{t('vault.injectOnly.badge')}</Badge>}
                  {v.exists && <StatusBadge status="attention">{t('vault.import.exists')}</StatusBadge>}
                  {v.invalid && <StatusBadge status="error">{t(`vault.error.${v.invalid}` as 'vault.error.invalid')}</StatusBadge>}
                  <span className="spacer" />
                  <Select<ImportAction>
                    aria-label={t('vault.import.action', { name: v.name })}
                    value={r.action}
                    items={actionsOf(v).map((a) => ({ value: a, label: t(`vault.import.action.${a}`) }))}
                    onChange={(a) => setRow(i, { action: a })}
                  />
                </div>
                {r.action === 'rename' && (
                  <input
                    className="input mono"
                    aria-label={t('vault.import.newName', { name: v.name })}
                    spellCheck={false}
                    value={r.as}
                    onChange={(e) => setRow(i, { as: e.target.value })}
                  />
                )}
                {bad && <small className="error">{bad}</small>}
                {v.description && <div className="vault-desc">{v.description}</div>}
                <div className="vault-import-access muted">
                  {access(v)}
                  {(v.unknown ?? []).length > 0 && (
                    <span className="vault-import-unknown" data-unknown>
                      {' · '}
                      {t('vault.import.unknown', { machines: (v.unknown ?? []).map(label).join(', ') })}
                    </span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
        {err && <div className="callout error">{err}</div>}
      </div>
      <div className="dialog-actions">
        <button type="button" className="ghost" disabled={busy} onClick={() => pick(file)}>
          {t('vault.import.back')}
        </button>
        <span className="spacer" />
        <button type="button" onClick={closeVaultDialog}>
          {t('dialog.cancel')}
        </button>
        <button className="primary" type="submit" disabled={busy || !count || !valid}>
          <FileUp /> {t('vault.import.button', { n: count })}
        </button>
      </div>
    </Modal>
  );
}
