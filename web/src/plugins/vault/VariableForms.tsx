// The vault's forms about variables: the editor (a dialog: many fields, a
// value), and three small forms anchored where they were asked for (a
// popover each, docs/features/30-variable-vault.md): a group's name, the
// group chosen variables move to, and who may read them without asking.
// Where every Allow is verified, a change that lets more read a value asks
// for the passphrase in the same form.
import { useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Eye, EyeOff, Folder, Trash2 } from 'lucide-react';
import { useStore } from '../../state/store';
import { confirmDialog } from '../../dialog';
import { t } from '../../i18n';
import { errorText, loadVault, useVault, vaultApi, VaultCode, VaultError, type VaultGroup, type VaultVariable } from './api';
import { FreshPassphrase } from './fields';
import { ways, widens, withFresh } from './proof';
import { machineItems } from './shared';
import {
  Dialog,
  Dropdown,
  IconButton,
  InlineFormPopover,
  Popover,
  Segmented,
  Switch,
  type DropdownItem,
  type PopoverAnchor,
} from '../../ui';

export type AccessMode = 'ask' | 'some' | 'all';

export const machinesFor = (mode: AccessMode, picked: string[]): string[] => (mode === 'all' ? ['*'] : mode === 'some' ? picked : []);

/** Runs change for each variable in turn (one call each: a failure leaves
 * the others changed) and says which failed, and why. */
async function eachVariable(names: string[], change: (name: string) => Promise<unknown>): Promise<string> {
  const failed: string[] = [];
  for (const n of names) {
    try {
      await change(n);
    } catch (e) {
      failed.push(`${n}: ${errorText(e)}`);
      // Without the session, the others fail alike.
      if (e instanceof VaultError && e.code === VaultCode.Session) break;
    }
  }
  return failed.length ? t('vault.bulk.failed', { failed: failed.join('; ') }) : '';
}

/** Who may read without asking: ask every time, chosen machines (with
 * their state), all machines. Three ways that will stay three: a
 * segmented control, the chosen one explained under it. */
function AccessChooser({
  mode,
  picked,
  onMode,
  onPicked,
}: {
  mode: AccessMode;
  picked: string[];
  onMode(m: AccessMode): void;
  onPicked(f: (p: string[]) => string[]): void;
}) {
  const machines = useStore((s) => s.machines);
  const order = useStore((s) => s.order);
  return (
    <div className="vault-field" data-access-chooser="">
      <span>{t('vault.machines')}</span>
      <Segmented<AccessMode>
        aria-label={t('vault.machines')}
        options={(['ask', 'some', 'all'] as const).map((m) => ({ value: m, label: t(`vault.access.${m}`) }))}
        value={mode}
        onChange={onMode}
      />
      <small className="vault-mode-hint">{t(`vault.access.${mode}Hint`)}</small>
      {mode === 'some' && (
        <Dropdown
          multiple
          className="vault-machines-picker"
          aria-label={t('vault.machines')}
          label={t('vault.machines')}
          noneLabel={t('vault.access.pickMachines')}
          items={machineItems(order, machines, picked)}
          value={picked}
          onChange={(v) => onPicked(() => v)}
        />
      )}
    </div>
  );
}

/** Searchable single-choice selector for a variable's group (or ungrouped). */
function GroupPicker({ groups, value, onChange }: { groups: readonly VaultGroup[]; value: string; onChange(groupId: string): void }) {
  const current = value && groups.some((g) => g.id === value) ? value : '';
  const items: DropdownItem[] = useMemo(
    () => [
      { value: '', label: t('vault.group.none') },
      ...groups.map((g) => ({
        value: g.id,
        label: g.name,
        icon: <Folder />,
        description: g.description || undefined,
      })),
    ],
    [groups],
  );
  return (
    <Dropdown
      aria-label={t('vault.group')}
      label={t('vault.group')}
      placeholder={t('vault.group.search')}
      emptyText={t('vault.group.noMatch')}
      items={items}
      value={current}
      onChange={onChange}
    />
  );
}

/** A popover holding a small form of the vault's: its title, its fields,
 * Cancel and its submit; Enter submits, Escape and a press outside cancel. */
function FormPopover({
  anchor,
  title,
  submit,
  disabled,
  onSubmit,
  onCancel,
  children,
  ...data
}: {
  anchor: PopoverAnchor;
  title: string;
  submit: string;
  disabled?: boolean;
  onSubmit(): void;
  onCancel(): void;
  children: ReactNode;
} & { [key: `data-${string}`]: string | undefined }) {
  const titleId = useId();
  return (
    <Popover open anchor={anchor} label={title} focus="first" keepOnScroll className="vault-popover" onClose={() => onCancel()} {...data}>
      <form
        className="vault-popover-form"
        aria-labelledby={titleId}
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (!disabled) onSubmit();
        }}
      >
        <b id={titleId} className="vault-popover-title">
          {title}
        </b>
        {children}
        <div className="vault-popover-actions">
          <button type="button" className="ghost sm" onClick={onCancel}>
            {t('dialog.cancel')}
          </button>
          <button className="primary sm" type="submit" disabled={disabled}>
            {submit}
          </button>
        </div>
      </form>
    </Popover>
  );
}

/** The names a form acts on, when several. */
function Names({ names }: { names: string[] }) {
  if (names.length < 2) return null;
  return (
    <div className="ui-flow vault-chips">
      {names.map((n) => (
        <code key={n}>{n}</code>
      ))}
    </div>
  );
}

/** Creates a group, or renames one: its name and description, in place. */
export function GroupFormPopover({ group, anchor, onDone }: { group?: VaultGroup; anchor: PopoverAnchor; onDone(): void }) {
  return (
    <InlineFormPopover
      open
      anchor={anchor}
      label={group ? t('vault.group.editTitle') : t('vault.group.add')}
      submitLabel={group ? t('vault.save') : t('vault.group.create')}
      fields={[
        {
          name: 'name',
          label: t('vault.group.name'),
          value: group?.name,
          required: true,
          validate: (v) => (v.trim().length > 128 ? t('vault.group.nameTooLong') : undefined),
        },
        { name: 'description', label: t('vault.group.description'), value: group?.description },
      ]}
      errorText={errorText}
      onCancel={onDone}
      onSubmit={async ({ name, description }) => {
        const body = { name: name.trim(), description: (description ?? '').trim() };
        if (group) await vaultApi.updateGroup(group.id, body);
        else await vaultApi.createGroup(body);
        await loadVault();
        onDone();
      }}
    />
  );
}

/** Moves variables to a chosen group (or ungrouped) in one call. */
export function MovePopover({ names, anchor, onDone }: { names: string[]; anchor: PopoverAnchor; onDone(err?: string): void }) {
  const groups = useVault((s) => s.groups);
  const presets = useVault((s) => s.presets);
  const workspaceLinks = useVault((s) => s.workspaceLinks);
  const guard = useVault((s) => s.guard);
  const variables = useVault((s) => s.variables);
  const one = names.length === 1 ? variables.find((v) => v.name === names[0]) : undefined;
  const [group, setGroup] = useState(one?.group ?? '');
  const [asking, setAsking] = useState(false);
  const [pass, setPass] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  // Drop deleted group IDs so the form never submits 404 group_not_found.
  const effectiveGroup = group && groups.some((g) => g.id === group) ? group : '';

  const inLinkedPreset = (gid: string) => {
    if (!gid) return false;
    const linked = new Set(workspaceLinks.flatMap((l) => l.presets));
    return presets.some((p) => linked.has(p.id) && p.groups.includes(gid));
  };
  const needsFresh = inLinkedPreset(effectiveGroup);
  useEffect(() => {
    if (asking && !needsFresh) {
      setAsking(false);
      setPass('');
    }
  }, [asking, needsFresh]);

  const save = async () => {
    if (!names.length) return;
    if (!!guard?.verifyEachAllow && needsFresh && !asking) {
      setAsking(true);
      return;
    }
    setErr('');
    setBusy(true);
    try {
      await vaultApi.assignGroup(names, effectiveGroup, asking && pass ? { passphrase: pass } : undefined);
      await loadVault();
      onDone();
    } catch (e) {
      if (e instanceof VaultError && e.code === VaultCode.Proof && !asking) {
        setAsking(true);
        setErr('');
      } else {
        setErr(errorText(e));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <FormPopover
      anchor={anchor}
      title={names.length === 1 ? t('vault.move.titleOne', { name: names[0] }) : t('vault.bulk.groupTitle', { n: names.length })}
      submit={t('vault.move.submit')}
      disabled={busy || names.length === 0 || (asking && !pass)}
      onSubmit={() => void save()}
      onCancel={() => onDone()}
      data-form="move"
    >
      <Names names={names} />
      <GroupPicker groups={groups} value={effectiveGroup} onChange={setGroup} />
      {asking && (
        <div className="vault-field" data-fresh="group-assign">
          <small>{t('vault.fresh.groupAssign')}</small>
          <FreshPassphrase value={pass} onChange={setPass} />
        </div>
      )}
      {err && <div className="callout error">{err}</div>}
    </FormPopover>
  );
}

/** Changes who may read the variables named without asking, one call
 * each (their values are sealed again with their machines). */
export function AccessPopover({ names, anchor, onDone }: { names: string[]; anchor: PopoverAnchor; onDone(err?: string): void }) {
  const variables = useVault((s) => s.variables);
  // One variable's form starts at who reads it now.
  const initial = names.length === 1 ? (variables.find((v) => v.name === names[0])?.machines ?? []) : [];
  const [mode, setMode] = useState<AccessMode>(initial.includes('*') ? 'all' : initial.length ? 'some' : 'ask');
  const [picked, setPicked] = useState<string[]>(initial.filter((m) => m !== '*'));
  const [busy, setBusy] = useState(false);
  const guard = useVault((s) => s.guard);
  const [asking, setAsking] = useState(false);
  const [pass, setPass] = useState('');
  const machines = machinesFor(mode, picked);
  const anyWidens = names.some((n) => {
    const cur = variables.find((x) => x.name === n);
    return !!cur && widens(cur, { machines });
  });
  useEffect(() => {
    if (asking && !anyWidens) {
      setAsking(false);
      setPass('');
    }
  }, [asking, anyWidens]);
  const save = async () => {
    if (!names.length) return;
    const wide = (n: string) => {
      const cur = variables.find((x) => x.name === n);
      return !!guard?.verifyEachAllow && !!cur && widens(cur, { machines });
    };
    const w = ways(guard);
    // The passphrase is asked once for all, where no proof can be made.
    if (!asking && !w.desktop && !w.webauthn && names.some(wide)) return setAsking(true);
    setBusy(true);
    const err = await eachVariable(names, async (n) => {
      // A proof is made for one variable: each is asked.
      const r = await withFresh({
        guard,
        purpose: { for: 'change', request: n },
        needed: wide(n),
        passphrase: asking ? pass : undefined,
        send: (fresh) => vaultApi.set(n, { machines }, fresh),
      });
      if (!r.done) throw new VaultError('proof_cancelled');
    });
    setBusy(false);
    await loadVault();
    onDone(err);
  };
  return (
    <FormPopover
      anchor={anchor}
      title={names.length === 1 ? t('vault.access.titleOne', { name: names[0] }) : t('vault.bulk.accessTitle', { n: names.length })}
      submit={t('vault.save')}
      disabled={busy || names.length === 0 || (mode === 'some' && !picked.length) || (asking && !pass)}
      onSubmit={() => void save()}
      onCancel={() => onDone()}
      data-form="access"
    >
      <Names names={names} />
      <AccessChooser mode={mode} picked={picked} onMode={setMode} onPicked={setPicked} />
      {asking && <FreshPassphrase value={pass} onChange={setPass} />}
    </FormPopover>
  );
}

/** Adds or changes a variable, in a dialog: the value field only sets a new
 * value; optional group assignment; who may read it without asking; inject-only. */
export function Editor({ variable, defaultGroup, onDone }: { variable?: VaultVariable; defaultGroup?: string; onDone(): void }) {
  const groups = useVault((s) => s.groups);
  const presets = useVault((s) => s.presets);
  const workspaceLinks = useVault((s) => s.workspaceLinks);
  const [name, setName] = useState(variable?.name ?? '');
  const [description, setDescription] = useState(variable?.description ?? '');
  const [group, setGroup] = useState(variable?.group ?? defaultGroup ?? '');
  const [value, setValue] = useState('');
  const [showValue, setShowValue] = useState(false);
  const [injectOnly, setInjectOnly] = useState(variable?.injectOnly ?? false);
  const initial = variable?.machines ?? [];
  const [mode, setMode] = useState<AccessMode>(initial.includes('*') ? 'all' : initial.length ? 'some' : 'ask');
  const [picked, setPicked] = useState<string[]>(initial.filter((m) => m !== '*'));
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const guard = useVault((s) => s.guard);
  // Where every Allow is verified and no authenticator can answer, a change
  // that lets more read the value asks for the passphrase.
  const [asking, setAsking] = useState(false);
  const [pass, setPass] = useState('');
  const target = name.trim();
  const nameOk = /^[A-Za-z_][A-Za-z0-9_]*$/.test(target) && target.length <= 128;
  // Drop externally deleted group IDs so save never submits 404 group_not_found.
  const effectiveGroup = group && groups.some((g) => g.id === group) ? group : '';
  const machines = machinesFor(mode, picked);
  const linkedPresetIds = useMemo(() => new Set(workspaceLinks.flatMap((l) => l.presets)), [workspaceLinks]);
  const groupWidens =
    !!effectiveGroup &&
    effectiveGroup !== (variable?.group ?? '') &&
    presets.some((p) => linkedPresetIds.has(p.id) && p.groups.includes(effectiveGroup));
  const varWidens =
    !!target && (!variable || target !== variable.name) && presets.some((p) => linkedPresetIds.has(p.id) && p.variables.includes(target));
  const needsWidening = variable ? widens(variable, { machines, injectOnly }) || groupWidens || varWidens : groupWidens || varWidens;
  useEffect(() => {
    if (asking && !needsWidening) {
      setAsking(false);
      setPass('');
    }
  }, [asking, needsWidening]);
  const save = async () => {
    setErr('');
    // A new variable cannot be proved via POST /proof (it does not exist yet):
    // when verifyEachAllow requires confirmation for a linked group or name, ask
    // for the passphrase directly.
    const to = variable && target !== variable.name ? { to: target } : {};
    const groupField = variable
      ? effectiveGroup !== (variable.group ?? '')
        ? { group: effectiveGroup }
        : {}
      : effectiveGroup
        ? { group: effectiveGroup }
        : {};
    const body = {
      ...to,
      description,
      machines,
      injectOnly,
      ...groupField,
      ...(value !== '' || !variable ? { value } : {}),
    };
    if (!variable && !!guard?.verifyEachAllow && (groupWidens || varWidens) && !asking) {
      setAsking(true);
      return;
    }
    setBusy(true);
    try {
      if (!variable) {
        await vaultApi.set(target, body, asking && pass ? { passphrase: pass } : undefined);
      } else {
        const r = await withFresh({
          guard,
          purpose: { for: 'change', request: variable.name },
          needed: !!guard?.verifyEachAllow && (widens(variable, body) || groupWidens || varWidens),
          passphrase: asking ? pass : undefined,
          send: (fresh) => vaultApi.set(variable.name, body, fresh),
        });
        if (!r.done) {
          // The editor stays as it is.
          if (r.reason === 'passphrase') setAsking(true);
          else setErr(t('vault.proof.cancelled'));
          return;
        }
      }
      await loadVault();
      onDone();
    } catch (e) {
      if (!variable && e instanceof VaultError && e.code === VaultCode.Proof && !asking) {
        setAsking(true);
        setErr('');
      } else {
        setErr(errorText(e));
      }
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!variable || busy) return;
    const ok = await confirmDialog({
      title: t('vault.deleteTitle'),
      message: t('vault.deleteMessage', { name: variable.name }),
      confirm: t('vault.delete'),
      danger: true,
    });
    if (!ok) return;
    setErr('');
    setBusy(true);
    try {
      await vaultApi.remove(variable.name);
      await loadVault();
      onDone();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={variable ? t('vault.editTitle', { name: variable.name }) : t('vault.addTitle')}
      className="vault-editor"
      onCancel={onDone}
      onSubmit={() => void save()}
    >
      <div className="dialog-body vault-fields">
        <label className="vault-field">
          <span>{t('vault.name')}</span>
          <input
            className="input mono"
            value={name}
            autoFocus={!variable}
            spellCheck={false}
            placeholder="API_KEY"
            onChange={(e) => setName(e.target.value)}
          />
          {target && !nameOk && <small className="error">{t('vault.error.invalid_name')}</small>}
        </label>
        <label className="vault-field">
          <span>{t('vault.description')}</span>
          <textarea className="input" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
        </label>
        {groups.length > 0 && (
          <div className="vault-field">
            <span>{t('vault.group')}</span>
            <GroupPicker groups={groups} value={effectiveGroup} onChange={setGroup} />
          </div>
        )}
        <label className="vault-field">
          <span>{variable ? t('vault.newValue') : t('vault.value')}</span>
          <span className="vault-secret">
            <input
              className="input mono"
              type={showValue ? 'text' : 'password'}
              autoComplete="off"
              name="value"
              placeholder={variable ? t('vault.valueKeep') : ''}
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
            <IconButton
              icon={showValue ? EyeOff : Eye}
              label={showValue ? t('vault.hide') : t('vault.showTyped')}
              pressed={showValue}
              onPress={() => setShowValue(!showValue)}
            />
          </span>
        </label>
        <AccessChooser mode={mode} picked={picked} onMode={setMode} onPicked={setPicked} />
        <div className="vault-field vault-switch-row">
          <span className="vault-switch-text">
            <b>{t('vault.injectOnly.title')}</b>
            <small>{t('vault.injectOnly')}</small>
          </span>
          <Switch checked={injectOnly} aria-label={t('vault.injectOnly.title')} onChange={setInjectOnly} />
        </div>
        {asking && (
          <div className="vault-field" data-fresh="change">
            <small>{t('vault.fresh.change')}</small>
            <FreshPassphrase value={pass} onChange={setPass} />
          </div>
        )}
        {err && <div className="callout error">{err}</div>}
      </div>
      <div className="dialog-actions">
        {variable && (
          <button type="button" className="ghost danger" disabled={busy} onClick={() => void remove()}>
            <Trash2 /> {t('vault.delete')}
          </button>
        )}
        <span className="spacer" />
        <button type="button" onClick={onDone}>
          {t('dialog.cancel')}
        </button>
        <button
          className="primary"
          type="submit"
          disabled={busy || !nameOk || (!variable && !value) || (mode === 'some' && !picked.length) || (asking && !pass)}
        >
          {t('vault.save')}
        </button>
      </div>
    </Dialog>
  );
}
