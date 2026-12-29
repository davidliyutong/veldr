import { useWindow } from '@workspace/ui/window';
// The vault panel's variables (docs/features/30-variable-vault.md): one
// list of the kit's (never their values, except one revealed on request),
// filtered by a text and by a group, a dropdown of the user's groups; with
// every group shown, the rows keep the groups' order and each names its group.
// The list selects several the kit's way (⌘/Ctrl- and Shift-clicks, or the
// header's Select); Delete removes them after one question; F2 or a double
// click on a name renames it in place. A row's menu copies its value, edits
// it, moves it to a group and deletes it; the empty space's adds a variable
// or a group, imports and exports.
import { MAX_NAME, validName } from '../shared/contract.ts';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ClipboardCopy,
  Download,
  Eye,
  EyeOff,
  FileUp,
  Folder,
  FolderInput,
  FolderPlus,
  KeyRound,
  Pencil,
  Plus,
  TextCursorInput,
  Trash2,
} from 'lucide-react';
import { confirmDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { selectScope } from '@workspace/session-views/selectionScope';
import { isVaultUnlocked, loadVault, useVault, vaultApi, VaultError, type VaultGroup, type VaultVariable } from './api';
import { openVaultExport, openVaultImport } from './dialogs';
import { anchorNow, watchPresses } from './anchor';
import { Editor, GroupFormPopover, MovePopover } from './VariableForms';
import { confirmVaultWork, runVaultWork, useVaultVisibility } from './work';
import {
  CopyButton,
  copyWithFeedback,
  disabledTriggerProps,
  Dropdown,
  EmptyState,
  IconButton,
  InlineRename,
  List,
  renameClick,
  Tooltip,
  usePanelHeader,
  useSelectionMode,
  type CollectionTargets,
  type DisabledReason,
  type DropdownItem,
  type MenuEntry,
  type PopoverAnchor,
  type SelectionStore,
} from '@workspace/ui';
import type { Selection } from '@workspace/ui/selection';
import { takeFocusedVariable, useVaultFocus } from './focus';

const FILTER_ALL = '__all__';
const FILTER_UNGROUPED = '__ungrouped__';

/** How long a value shown stays shown (ms). */
const REVEAL_MS = 30_000;

/** A small form open, where it was asked for. */
type Form = { kind: 'group'; group?: VaultGroup; anchor: PopoverAnchor } | { kind: 'move'; names: string[]; anchor: PopoverAnchor };

export function Variables({ unlocked }: { unlocked: boolean }) {
  const window = useWindow();

  const variables = useVault((s) => s.variables);
  const groups = useVault((s) => s.groups);

  const [query, setQuery] = useState('');
  // A variable pointed at (focus.ts) is found by its name.
  const focus = useVaultFocus((s) => s.seq);
  useEffect(() => {
    const name = takeFocusedVariable();
    if (name !== undefined) setQuery(name);
  }, [focus]);
  useEffect(() => watchPresses(), []);
  const [groupFilter, setGroupFilter] = useState<string>(FILTER_ALL);
  const [editing, setEditing] = useState<VaultVariable | 'new' | undefined>();
  const [renaming, setRenaming] = useState<string>();
  const [form, setForm] = useState<Form>();
  const [bulkErr, setBulkErr] = useState('');
  const mode = useSelectionMode();
  const [selection, setSelection] = useState<Selection>({ selection: [] });
  const store: SelectionStore = useMemo(() => ({ value: selection, set: setSelection }), [selection]);
  // Values shown, by name; a row's failure.
  const [values, setValues] = useState<Record<string, string>>({});
  const [rowErr, setRowErr] = useState<Record<string, string>>({});
  const list = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);

  useVaultVisibility('vars:remove');
  useVaultVisibility('vars:group-delete');
  useVaultVisibility('vars:release');
  useVaultVisibility('vars:rename');

  // Strict secret lifetime: clear revealed plaintext on unmount or whenever the vault locks.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      setValues({});
    };
  }, []);
  useEffect(() => {
    if (!unlocked) setValues({});
  }, [unlocked]);

  // A value shown hides itself a while after it was shown, each its own.
  const shownAt = useRef(new Map<string, number>());
  useEffect(() => {
    const now = Date.now();
    for (const name of [...shownAt.current.keys()]) if (values[name] === undefined) shownAt.current.delete(name);
    for (const name of Object.keys(values)) if (!shownAt.current.has(name)) shownAt.current.set(name, now);
    const ids = [...shownAt.current].map(([name, at]) =>
      window.setTimeout(() => setValues(({ [name]: _gone, ...rest }) => rest), Math.max(0, at + REVEAL_MS - now)),
    );
    return () => ids.forEach((id) => window.clearTimeout(id));
  }, [values]);

  // Fall back to All if the filtered group was deleted.
  const activeFilter =
    groupFilter === FILTER_ALL || groupFilter === FILTER_UNGROUPED || groups.some((g) => g.id === groupFilter) ? groupFilter : FILTER_ALL;
  const groupIds = useMemo(() => new Set(groups.map((g) => g.id)), [groups]);
  const groupOf = (v: VaultVariable) => (v.group && groupIds.has(v.group) ? v.group : undefined);
  const groupNames = useMemo(() => new Map(groups.map((g) => [g.id, g.name])), [groups]);

  const counts = useMemo(() => {
    const byGroup = new Map<string, number>();
    let ungrouped = 0;
    for (const v of variables) {
      if (v.group && groupIds.has(v.group)) byGroup.set(v.group, (byGroup.get(v.group) ?? 0) + 1);
      else ungrouped++;
    }
    return { byGroup, ungrouped };
  }, [variables, groupIds]);

  // The rows shown: filtered, and with every group shown in the groups'
  // order (ungrouped last), each keeping the vault's order.
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rank = new Map(groups.map((g, i) => [g.id, i]));
    const out = variables.filter((v) => {
      if (activeFilter === FILTER_UNGROUPED) {
        if (v.group && groupIds.has(v.group)) return false;
      } else if (activeFilter !== FILTER_ALL) {
        if (v.group !== activeFilter) return false;
      }
      return !q || v.name.toLowerCase().includes(q) || v.description.toLowerCase().includes(q);
    });
    if (activeFilter !== FILTER_ALL || !groups.length) return out;
    const at = (v: VaultVariable) => (v.group !== undefined ? (rank.get(v.group) ?? groups.length) : groups.length);
    return out.sort((a, b) => at(a) - at(b));
  }, [variables, activeFilter, groupIds, groups, query]);

  const activeGroup =
    activeFilter !== FILTER_ALL && activeFilter !== FILTER_UNGROUPED ? groups.find((g) => g.id === activeFilter) : undefined;
  const canChange = unlocked;
  /** Why a change cannot be made now. */
  const lockedReason: DisabledReason | undefined = !unlocked ? { text: t('vault.needSession') } : undefined;
  const picked = useMemo(() => {
    const set = new Set(selection.selection);
    return shown.filter((v) => set.has(v.name)).map((v) => v.name);
  }, [selection, shown]);

  /** Deletes variables after one question that names them: one request
   * (the pages reload once); those another page removed first are not
   * failures. */
  const removeNames = async (names: string[]) => {
    if (!names.length) return;
    const one = names.length === 1;
    const settled = await confirmVaultWork(
      'vars:remove',
      (signal) =>
        confirmDialog(
          {
            title: one ? t('vault.deleteTitle') : t('vault.bulk.deleteTitle', { n: names.length }),
            message: one ? t('vault.deleteMessage', { name: names[0] }) : t('vault.bulk.deleteMessage', { names: names.join(', ') }),
            confirm: one ? t('vault.delete') : t('vault.bulk.deleteConfirm', { n: names.length }),
            danger: true,
          },
          signal,
        ),
      async () => {
        try {
          await vaultApi.removeMany(names);
        } finally {
          await loadVault();
        }
      },
    );
    if (!settled || !mountedRef.current) return;
    if (settled.kind === 'done') setBulkErr('');
    else if (settled.kind === 'failed') setBulkErr(settled.error);
    setSelection((s) => ({ ...s, selection: s.selection.filter((n) => !names.includes(n)) }));
  };

  const removeGroup = async (group: VaultGroup) => {
    const settled = await confirmVaultWork(
      'vars:group-delete',
      (signal) =>
        confirmDialog(
          {
            title: t('vault.group.deleteTitle'),
            message: t('vault.group.deleteMessage', { name: group.name }),
            confirm: t('vault.delete'),
            danger: true,
          },
          signal,
        ),
      async () => {
        await vaultApi.deleteGroup(group.id);
        await loadVault();
      },
    );
    if (!settled || !mountedRef.current) return;
    if (settled.kind === 'done') {
      setBulkErr('');
      if (groupFilter === group.id) setGroupFilter(FILTER_ALL);
    } else if (settled.kind === 'failed') {
      setBulkErr(settled.error);
    }
  };

  /** A value released to this page (shown, or copied): after a confirmation,
   * since it is recorded in the access log. Plaintext is NEVER cached in
   * vaultWork (retain: 'none', void return); revealed values live only in
   * mounted & unlocked component-local state. */
  const release = async (name: string, purpose: 'reveal' | 'copy') => {
    const copy = purpose === 'copy';
    const settled = await confirmVaultWork(
      `vars:release:${purpose}:${name}`,
      (signal) =>
        confirmDialog(
          {
            title: copy ? t('vault.copyValueTitle') : t('vault.revealTitle'),
            message: copy ? t('vault.copyValueMessage', { name }) : t('vault.revealMessage', { name }),
            confirm: copy ? t('vault.copyValue') : t('vault.reveal'),
          },
          signal,
        ),
      async () => {
        if (!isVaultUnlocked(useVault.getState().status)) throw new VaultError('vault_locked');
        if (!copy && !mountedRef.current) return;
        const res = await vaultApi.reveal(name);
        const secret = res.value;
        if (copy) {
          if (!isVaultUnlocked(useVault.getState().status)) return;
          await copyWithFeedback(secret);
          if (mountedRef.current) setRowErr(({ [name]: _gone, ...rest }) => rest);
          return;
        }
        // Discard immediately if unmounted or vault locked while reveal was in flight.
        if (!mountedRef.current || !isVaultUnlocked(useVault.getState().status)) return;
        setRowErr(({ [name]: _gone, ...rest }) => rest);
        setValues((v) => ({ ...v, [name]: secret }));
      },
    );
    if (settled?.kind === 'failed' && mountedRef.current) {
      setRowErr((cur) => ({ ...cur, [name]: settled.error }));
    }
  };
  const toggleValue = (name: string) => {
    if (values[name] !== undefined) {
      setValues(({ [name]: _gone, ...rest }) => rest);
      return;
    }
    void release(name, 'reveal');
  };
  const copyValue = (name: string) => {
    const shownValue = values[name];
    if (shownValue !== undefined) void copyWithFeedback(shownValue);
    else void release(name, 'copy');
  };

  /** The element of a row, for a form anchored under it. */
  const rowOf = (name: string) => list.current?.querySelector(`[data-sel-id="${CSS.escape(name)}"]`) ?? null;
  const openMove = (names: string[], at?: Element | null) =>
    setForm({ kind: 'move', names, anchor: anchorNow(at ?? (names.length === 1 ? rowOf(names[0]) : null)) });
  const newGroup = (at?: Element | null) => setForm({ kind: 'group', anchor: anchorNow(at) });

  const exportReason: DisabledReason | undefined = !variables.length ? { text: t('vault.export.none') } : undefined;
  /** The empty space's menu: add, a group, import and export. */
  const blankMenu = (): MenuEntry[] => [
    { label: t('vault.add'), icon: <Plus />, disabledReason: lockedReason, disabled: !!lockedReason, run: () => setEditing('new') },
    { label: t('vault.group.add'), icon: <FolderPlus />, disabledReason: lockedReason, disabled: !!lockedReason, run: () => newGroup() },
    ...(activeGroup
      ? [
          {
            label: t('vault.group.rename'),
            icon: <Pencil />,
            disabledReason: lockedReason,
            disabled: !!lockedReason,
            run: () => setForm({ kind: 'group' as const, group: activeGroup, anchor: anchorNow() }),
          },
          {
            label: t('vault.group.delete'),
            icon: <Trash2 />,
            danger: true,
            disabledReason: lockedReason,
            disabled: !!lockedReason,
            run: () => void removeGroup(activeGroup),
          },
        ]
      : []),
    'sep',
    {
      label: t('vault.import.open'),
      icon: <FileUp />,
      run: () => openVaultImport(),
    },
    {
      label: picked.length ? t('vault.export.chosen', { n: picked.length }) : t('vault.export.open'),
      icon: <Download />,
      disabledReason: exportReason,
      disabled: !!exportReason,
      run: () => openVaultExport(picked),
    },
  ];

  /** A row's menu, on it or on the chosen it is one of. */
  const rowMenu = ({ keys: names }: CollectionTargets<VaultVariable>): MenuEntry[] => {
    const one = names.length === 1 ? names[0] : undefined;
    const entries: MenuEntry[] = [];
    if (one) {
      entries.push(
        {
          label: t('vault.copyValue'),
          icon: <ClipboardCopy />,
          disabledReason: lockedReason,
          disabled: !!lockedReason,
          run: () => copyValue(one),
        },
        {
          label: values[one] !== undefined ? t('vault.hide') : t('vault.reveal'),
          icon: values[one] !== undefined ? <EyeOff /> : <Eye />,
          disabledReason: values[one] === undefined ? lockedReason : undefined,
          disabled: values[one] === undefined && !!lockedReason,
          run: () => toggleValue(one),
        },
        'sep',
        {
          label: t('vault.editMenu'),
          icon: <Pencil />,
          disabledReason: lockedReason,
          disabled: !!lockedReason,
          run: () => setEditing(variables.find((v) => v.name === one)),
        },
        {
          label: t('vault.rename'),
          icon: <TextCursorInput />,
          disabledReason: lockedReason,
          disabled: !!lockedReason,
          run: () => setRenaming(one),
        },
      );
    } else {
      entries.push({
        label: t('vault.export.chosen', { n: names.length }),
        icon: <Download />,
        run: () => openVaultExport(names),
      });
    }
    entries.push(
      {
        label: t('vault.bulk.group'),
        icon: <FolderInput />,
        disabledReason: groups.length ? lockedReason : { text: t('vault.group.noGroups') },
        disabled: !groups.length || !!lockedReason,
        run: () => openMove(names),
      },
      'sep',
      {
        label: one ? t('vault.delete') : t('vault.bulk.deleteConfirm', { n: names.length }),
        icon: <Trash2 />,
        danger: true,
        disabledReason: lockedReason,
        disabled: !!lockedReason,
        run: () => void removeNames(names),
      },
    );
    return entries;
  };

  /** The actions on the chosen, in the selection bar. */
  const batchActions = ({ keys: names }: CollectionTargets<VaultVariable>) => {
    const button = (
      key: string,
      label: string,
      icon: ReactNode,
      onPress: (el: HTMLButtonElement) => void,
      why?: DisabledReason,
      danger?: boolean,
    ) => (
      <Tooltip key={key} disabledReason={why}>
        <button
          type="button"
          className={danger ? 'sm ghost danger' : 'sm ghost'}
          data-bulk={key}
          onClick={(e) => onPress(e.currentTarget)}
          {...disabledTriggerProps(why)}
        >
          {icon} {label}
        </button>
      </Tooltip>
    );
    return (
      <>
        {button('export', t('vault.export.open'), <Download />, () => openVaultExport(names))}
        {groups.length > 0 && button('group', t('vault.bulk.group'), <FolderInput />, (el) => openMove(names, el), lockedReason)}
        {button(
          'delete',
          t('vault.bulk.deleteConfirm', { n: names.length }),
          <Trash2 />,
          () => void removeNames(names),
          lockedReason,
          true,
        )}
      </>
    );
  };

  const groupItems: DropdownItem[] = useMemo(
    () => [
      { value: FILTER_ALL, label: t('vault.group.all'), description: String(variables.length) },
      ...groups.map((g) => ({
        value: g.id,
        label: g.name,
        icon: <Folder />,
        description: String(counts.byGroup.get(g.id) ?? 0),
      })),
      { value: FILTER_UNGROUPED, label: t('vault.group.none'), description: String(counts.ungrouped) },
    ],
    [groups, counts, variables.length],
  );

  usePanelHeader({
    onNew: () => setEditing('new'),
    newLabel: t('vault.add'),
    newDisabledReason: lockedReason,
    selection: mode,
    menu: blankMenu,
    filter: { value: query, onChange: setQuery, label: t('vault.search') },
    scope:
      groups.length > 0 ? (
        <Dropdown
          className="vault-group-filter"
          aria-label={t('vault.group')}
          label={t('vault.group')}
          placeholder={t('vault.group.search')}
          emptyText={t('vault.group.noMatch')}
          keepOrder
          items={groupItems}
          value={activeFilter}
          onChange={setGroupFilter}
        />
      ) : undefined,
  });

  const empty =
    variables.length === 0 && groups.length === 0 ? (
      <EmptyState
        icon={<KeyRound />}
        action={canChange ? { label: t('vault.addFirst'), onPress: () => setEditing('new'), 'data-action': 'add-first' } : undefined}
      >
        {t('vault.empty')}
      </EmptyState>
    ) : query.trim() ? (
      t('vault.noMatch')
    ) : (
      t('vault.group.empty')
    );

  return (
    <div className="vault-variables" ref={list}>
      {activeGroup && (
        <div className="vault-active-group" data-group-header={activeGroup.id}>
          <Folder aria-hidden />
          <span className="vault-active-group-text">
            <b className="ellipsis">{activeGroup.name}</b>
            {activeGroup.description && <small className="muted ellipsis">{activeGroup.description}</small>}
          </span>
          {canChange && (
            <>
              <IconButton
                icon={Pencil}
                label={t('vault.group.rename')}
                data-action="edit-group"
                onPress={(e) => setForm({ kind: 'group', group: activeGroup, anchor: anchorNow(e.currentTarget) })}
              />
              <IconButton
                icon={Trash2}
                label={t('vault.group.delete')}
                danger
                data-action="delete-group"
                onPress={() => void removeGroup(activeGroup)}
              />
            </>
          )}
        </div>
      )}
      {bulkErr && <div className="callout error">{bulkErr}</div>}
      <List<VaultVariable>
        className="vault-list"
        label={t('vault.tab.variables')}
        items={shown}
        getKey={(v) => v.name}
        textValue={(v) => v.name}
        refOf={(v) => ({ kind: 'variable', m: '', name: v.name })}
        multiple
        selection={store}
        keepOutside
        selectionMode={mode}
        batchActions={batchActions}
        rowMenu={rowMenu}
        blankMenu={blankMenu}
        onRename={canChange ? (name) => setRenaming(name) : undefined}
        onDelete={canChange ? ({ keys }) => void removeNames(keys) : undefined}
        empty={empty}
        renderRow={(v) => (
          <VariableRow
            v={v}
            group={activeFilter === FILTER_ALL ? groupNames.get(groupOf(v) ?? '') : undefined}
            value={values[v.name]}
            renaming={renaming === v.name && canChange}
            onRename={canChange ? (on) => setRenaming(on ? v.name : undefined) : undefined}
            err={rowErr[v.name]}
          />
        )}
        rowActions={(v) => (
          <>
            <IconButton
              icon={values[v.name] === undefined ? Eye : EyeOff}
              label={values[v.name] === undefined ? t('vault.reveal') : t('vault.hide')}
              data-action="reveal"
              disabledReason={!unlocked && values[v.name] === undefined ? { text: t('vault.needSession') } : undefined}
              onPress={() => toggleValue(v.name)}
            />
            <IconButton
              icon={Pencil}
              label={t('vault.edit')}
              data-action="edit"
              disabledReason={!unlocked ? { text: t('vault.needSession') } : undefined}
              onPress={() => setEditing(v)}
            />
          </>
        )}
      />
      {editing && (
        <Editor
          variable={editing === 'new' ? undefined : editing}
          defaultGroup={editing === 'new' && activeGroup ? activeGroup.id : undefined}
          onDone={() => setEditing(undefined)}
        />
      )}
      {form?.kind === 'group' && <GroupFormPopover group={form.group} anchor={form.anchor} onDone={() => setForm(undefined)} />}
      {form?.kind === 'move' && (
        <MovePopover
          names={form.names}
          anchor={form.anchor}
          onDone={(err) => {
            setForm(undefined);
            setBulkErr(err ?? '');
          }}
        />
      )}
    </div>
  );
}

/** A variable's row: its name (renamed in place), what it is for, its
 * group (with every group shown), and its value once shown. */
function VariableRow({
  v,
  group,
  value,
  renaming,
  onRename,
  err,
}: {
  v: VaultVariable;
  group?: string;
  value?: string;
  renaming: boolean;
  /** Starts or ends renaming in place; undefined where names cannot change. */
  onRename?(on: boolean): void;
  err?: string;
}) {
  const rename = async (to: string) => {
    const settled = await runVaultWork(`vars:rename:${v.name}`, async () => {
      await vaultApi.set(v.name, { to });
      await loadVault();
    });
    if (settled?.kind === 'failed') throw new Error(settled.error);
  };
  return (
    <div className="vault-row" data-name={v.name}>
      <div className="vault-row-head">
        {renaming && onRename ? (
          <InlineRename
            value={v.name}
            className="vault-name-edit"
            label={t('vault.name')}
            maxLength={MAX_NAME}
            empty="cancel"
            unchanged="cancel"
            validate={(name) => (validName(name) ? undefined : t('vault.error.invalid_name'))}
            commit={rename}
            onDone={() => onRename(false)}
          />
        ) : (
          <Tooltip content={onRename ? t('vault.renameHint') : undefined}>
            <code
              className="vault-name ellipsis"
              onDoubleClick={(e) => {
                if (onRename && renameClick(e)) onRename(true);
              }}
            >
              {v.name}
            </code>
          </Tooltip>
        )}
        <CopyButton text={v.name} label={t('vault.copyName')} data-vault-copy="" data-action="copy-name" />
      </div>
      {(v.description || group) && (
        <div className="vault-row-meta">
          {group && (
            <span className="vault-row-group" data-group-name="">
              <Folder aria-hidden /> {group}
            </span>
          )}
          {v.description && <span className="vault-desc ellipsis">{v.description}</span>}
        </div>
      )}
      {value !== undefined && (
        <div className="vault-value">
          <code {...selectScope}>{value}</code>
          <CopyButton text={value} label={t('vault.copy')} data-vault-copy="" />
        </div>
      )}
      {err && <div className="callout error">{err}</div>}
    </div>
  );
}
