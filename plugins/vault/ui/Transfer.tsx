// The vault's file dialogs: exporting variables into a file encrypted
// under a passphrase of its own, and importing one. The hub opens the
// vault's values and seals them into the file, and opens a file and saves
// its values, so no value reaches the page; the page holds the file
// (ciphertext) and the passphrases typed, in memory only.
import { MAX_EXPORT_FILE, MIN_EXPORT_PASSPHRASE, validName } from '../shared/contract.ts';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Download, FileUp } from 'lucide-react';
import { useStore } from '@host/windowState';
import { t } from '@host/i18n';
import {
  isVaultUnlocked,
  loadVault,
  reloadVault,
  unlockVault,
  useVault,
  vaultApi,
  type ImportAction,
  type ImportPreview,
  type ImportVariable,
} from './api';
import { StrengthBar, chars, noManager } from './fields';
import { closeVaultDialog, exportFileName, saveFile, useVaultDialog, type VaultDialog } from './dialogs';
import { runVaultWork, useVaultWork, vaultErrorText, vaultWork } from './work';
import { Dialog, FileField, Segmented, Select, StatusBadge } from '@workspace/ui';
import './vault.css';

const EXPORT_WORK = 'transfer:export';
const IMPORT_WORK = 'transfer:import';

/** The open dialog, drawn over the page (overlay of the plugin). Also reloads
 * vault state on hub reconnect so lock state and workspace-linked presets stay
 * current before the Vault panel is opened. */
export function VaultDialogs() {
  const connected = useStore((s) => s.connected);
  useEffect(() => {
    if (connected) reloadVault();
  }, [connected]);
  const dialog = useVaultDialog((s) => s.dialog);
  if (!dialog) return null;
  return dialog.kind === 'export' ? <ExportDialog owner={dialog} names={dialog.names} /> : <ImportDialog />;
}

/** A modal of the vault's. */
function Modal({
  title,
  wide,
  children,
  onSubmit,
  onCancel = closeVaultDialog,
}: {
  title: string;
  wide?: boolean;
  children: ReactNode;
  onSubmit(): void;
  onCancel?(): void;
}) {
  return (
    <Dialog title={title} className={`vault-transfer${wide ? ' wide' : ''}`} onCancel={onCancel} onSubmit={onSubmit}>
      {children}
    </Dialog>
  );
}

/** The vault's passphrase, asked only when the vault is locked. */
function VaultPassphrase({ value, onChange, label }: { value: string; onChange(v: string): void; label: string }) {
  return (
    <label className="vault-field">
      <span>{label}</span>
      <input className="input" type="password" {...noManager} value={value} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

/** Exporting the variables named (or all) into an encrypted file. */
function ExportDialog({ owner, names }: { owner: Extract<VaultDialog, { kind: 'export' }>; names?: string[] }) {
  const variables = useVault((s) => s.variables);
  const unlocked = useVault((s) => isVaultUnlocked(s.status));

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
  const exportState = useVaultWork(EXPORT_WORK);
  const busy = exportState?.kind === 'running';
  // Closing or replacing the export dialog cancels any in-flight export so a
  // cancelled KDF/encryption never downloads a file or closes a newer dialog.
  useEffect(() => {
    return () => {
      vaultWork.cancel(EXPORT_WORK);
    };
  }, [owner]);
  const cancel = () => {
    vaultWork.cancel(EXPORT_WORK);
    if (useVaultDialog.getState().dialog === owner) closeVaultDialog();
  };
  const submit = async () => {
    if (busy) return;
    setErr('');
    if (filePass !== repeat) return setErr(t('vault.error.mismatch'));
    if (useVaultDialog.getState().dialog !== owner) return;
    const settled = await runVaultWork(
      EXPORT_WORK,
      async ({ signal }) => {
        if (!isVaultUnlocked(useVault.getState().status)) await unlockVault(pass);
        if (signal.aborted || useVaultDialog.getState().dialog !== owner) return;
        const body = { filePassphrase: filePass };
        const text = await vaultApi.exportFile(scope === 'all' ? { ...body, all: true } : { ...body, names: chosen });
        if (signal.aborted || useVaultDialog.getState().dialog !== owner) return;
        saveFile(text, exportFileName());
        closeVaultDialog();
        void loadVault();
      },
      { cancellable: true },
    );
    if (settled?.kind === 'failed' && useVaultDialog.getState().dialog === owner) setErr(settled.error);
  };
  const ready = chosen.length > 0 && (unlocked || !!pass) && chars(filePass) >= MIN_EXPORT_PASSPHRASE && !!repeat;
  return (
    <Modal title={t('vault.export.title')} onCancel={cancel} onSubmit={() => void submit()}>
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
        {!unlocked && <VaultPassphrase label={t('vault.export.passphrase')} value={pass} onChange={setPass} />}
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
        <button type="button" onClick={cancel}>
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
  const unlocked = useVault((s) => isVaultUnlocked(s.status));
  const variables = useVault((s) => s.variables);
  useEffect(() => {
    if (!useVault.getState().status) void loadVault();
  }, []);
  const [step, setStep] = useState<ImportStep>({ kind: 'choose' });
  const [filePass, setFilePass] = useState('');
  const [pass, setPass] = useState('');
  const importState = useVaultWork(IMPORT_WORK);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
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
      if (!isVaultUnlocked(useVault.getState().status)) await unlockVault(pass);
      signal.throwIfAborted();
      const preview = await vaultApi.importPreview(text, filePass, signal);
      const rows = preview.variables.map((v) => ({ action: defaultAction(v), as: v.name }));
      // The choices refer to positions in these exact encrypted bytes.
      setStep((s) => (s === reading ? { kind: 'review', file, text, phrase: filePass, preview, rows } : s));
    } catch (e) {
      setStep((s) => (s === reading ? { kind: 'choose', file, error: vaultErrorText(e) } : s));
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
          {!unlocked && <VaultPassphrase label={t('vault.import.passphrase')} value={pass} onChange={setPass} />}

          {err && <div className="callout error">{err}</div>}
        </div>
        <div className="dialog-actions">
          <span className="spacer" />
          <button type="button" onClick={closeVaultDialog}>
            {t('dialog.cancel')}
          </button>
          <button className="primary" type="submit" disabled={step.kind === 'reading' || !file || !filePass || (!unlocked && !pass)}>
            {t('vault.import.read')}
          </button>
        </div>
      </Modal>
    );
  }

  const { file, rows, preview, error: err } = step;
  const busy = step.kind === 'saving' || importState?.kind === 'running';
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
    const savedText = step.text;
    const savedPhrase = step.phrase;
    const choices = rows.map((r, i) => ({ i, action: r.action, ...(r.action === 'rename' ? { as: r.as.trim() } : {}) }));
    setStep({ ...step, kind: 'saving', error: undefined });
    const settled = await runVaultWork(IMPORT_WORK, async () => {
      await vaultApi.importFile(savedText, savedPhrase, choices);
      if (useVaultDialog.getState().dialog === owner) closeVaultDialog();
      await loadVault();
    });
    if (!mountedRef.current) return;
    if (settled?.kind === 'failed') setStep((s) => (s.kind === 'saving' ? { ...s, kind: 'review', error: settled.error } : s));
    else if (!settled || settled.kind !== 'done') setStep((s) => (s.kind === 'saving' ? { ...s, kind: 'review' } : s));
  };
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
