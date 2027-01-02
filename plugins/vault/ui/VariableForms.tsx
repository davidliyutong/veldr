// The vault's forms about variables: the editor (a dialog: name, description,
// group, value), and two small forms anchored where they were asked for: a
// group's name and moving chosen variables to a group.
import { MAX_LABEL, validName } from '../shared/contract.ts';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Eye, EyeOff, Folder, Trash2 } from 'lucide-react';
import { confirmDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { errorText, loadVault, useVault, vaultApi, type VaultGroup, type VaultVariable } from './api';
import { confirmVaultWork, runVaultWork, useVaultVisibility, useVaultWork } from './work';
import { Dialog, Dropdown, IconButton, InlineFormPopover, Popover, type DropdownItem, type PopoverAnchor } from '@workspace/ui';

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
  useVaultVisibility('vars:group-form');
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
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
          validate: (v) => (v.trim().length > MAX_LABEL ? t('vault.group.nameTooLong') : undefined),
        },
        { name: 'description', label: t('vault.group.description'), value: group?.description },
      ]}
      errorText={(e) => (e instanceof Error ? e.message : errorText(e))}
      onCancel={onDone}
      onSubmit={async ({ name, description }) => {
        const body = { name: name.trim(), description: (description ?? '').trim() };
        const settled = await runVaultWork('vars:group-form', async () => {
          if (group) await vaultApi.updateGroup(group.id, body);
          else await vaultApi.createGroup(body);
          await loadVault();
        });
        if (settled?.kind === 'failed') throw new Error(settled.error);
        if (settled?.kind === 'done' && mountedRef.current) onDone();
      }}
    />
  );
}

/** Moves variables to a chosen group (or ungrouped) in one call. */
export function MovePopover({ names, anchor, onDone }: { names: string[]; anchor: PopoverAnchor; onDone(err?: string): void }) {
  const groups = useVault((s) => s.groups);
  const variables = useVault((s) => s.variables);
  const one = names.length === 1 ? variables.find((v) => v.name === names[0]) : undefined;
  const [group, setGroup] = useState(one?.group ?? '');
  const [err, setErr] = useState('');
  const moveState = useVaultWork('vars:move');
  const busy = moveState?.kind === 'running';
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Drop deleted group IDs so the form never submits 404 group_not_found.
  const effectiveGroup = group && groups.some((g) => g.id === group) ? group : '';

  const save = async () => {
    if (!names.length || busy) return;
    setErr('');
    const settled = await runVaultWork('vars:move', async () => {
      await vaultApi.assignGroup(names, effectiveGroup);
      await loadVault();
    });
    if (!mountedRef.current) return;
    if (settled?.kind === 'done') onDone();
    else if (settled?.kind === 'failed') setErr(settled.error);
  };

  return (
    <FormPopover
      anchor={anchor}
      title={names.length === 1 ? t('vault.move.titleOne', { name: names[0] }) : t('vault.bulk.groupTitle', { n: names.length })}
      submit={t('vault.move.submit')}
      disabled={busy || names.length === 0}
      onSubmit={() => void save()}
      onCancel={() => onDone()}
      data-form="move"
    >
      <Names names={names} />
      <GroupPicker groups={groups} value={effectiveGroup} onChange={setGroup} />
      {err && <div className="callout error">{err}</div>}
    </FormPopover>
  );
}

/** Adds or changes a variable, in a dialog: the value field only sets a new
 * value; optional group assignment. */
export function Editor({ variable, defaultGroup, onDone }: { variable?: VaultVariable; defaultGroup?: string; onDone(): void }) {
  const groups = useVault((s) => s.groups);
  const [name, setName] = useState(variable?.name ?? '');
  const [description, setDescription] = useState(variable?.description ?? '');
  const [group, setGroup] = useState(variable?.group ?? defaultGroup ?? '');
  const [value, setValue] = useState('');
  const [showValue, setShowValue] = useState(false);
  const [err, setErr] = useState('');
  const editorState = useVaultWork('vars:editor');
  const busy = editorState?.kind === 'running';
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const target = name.trim();
  const nameOk = validName(target);
  // Drop externally deleted group IDs so save never submits 404 group_not_found.
  const effectiveGroup = group && groups.some((g) => g.id === group) ? group : '';

  const save = async () => {
    if (busy) return;
    setErr('');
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
      ...groupField,
      ...(value !== '' || !variable ? { value } : {}),
    };
    const keyName = variable ? variable.name : target;
    const settled = await runVaultWork('vars:editor', async () => {
      await vaultApi.set(keyName, body);
      await loadVault();
    });
    if (!mountedRef.current) return;
    if (settled?.kind === 'done') onDone();
    else if (settled?.kind === 'failed') setErr(settled.error);
  };
  const remove = async () => {
    if (!variable || busy) return;
    setErr('');
    const settled = await confirmVaultWork(
      'vars:editor',
      (signal) =>
        confirmDialog(
          {
            title: t('vault.deleteTitle'),
            message: t('vault.deleteMessage', { name: variable.name }),
            confirm: t('vault.delete'),
            danger: true,
          },
          signal,
        ),
      async () => {
        await vaultApi.remove(variable.name);
        await loadVault();
      },
    );
    if (!mountedRef.current) return;
    if (settled?.kind === 'done') onDone();
    else if (settled?.kind === 'failed') setErr(settled.error);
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
        <button className="primary" type="submit" disabled={busy || !nameOk || (!variable && !value)}>
          {t('vault.save')}
        </button>
      </div>
    </Dialog>
  );
}
