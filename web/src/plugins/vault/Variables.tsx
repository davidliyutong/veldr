// The vault panel's variables (docs/features/30-variable-vault.md): one
// list of the kit's (never their values, except one revealed on request),
// filtered by a text and by a group, a dropdown of the user's groups (they
// grow, so not pills); with every group shown, the rows keep the groups'
// order and each names its group. The list selects several the kit's way
// (⌘/Ctrl- and Shift-clicks, or the header's Select, whose bar holds Select
// all, the count and what acts on the chosen); Delete removes them after
// one question; F2 or a double click on a name renames it in place. A row's
// menu copies its value, edits it, moves it to a group, says who may read it
// and deletes it; the empty space's adds a variable or a group, imports and
// exports. Groups, moves and who may read are small forms anchored where
// they were asked for; a variable is edited in a dialog.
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
  Monitor,
  Pencil,
  Plus,
  ShieldCheck,
  TextCursorInput,
  Trash2,
} from 'lucide-react';
import { useStore } from '../../state/store';
import { confirmDialog } from '../../dialog';
import { t } from '../../i18n';
import { selectScope } from '../../selectionScope';
import { errorText, loadVault, useVault, vaultApi, type VaultGroup, type VaultVariable } from './api';
import { FreshPassphrase } from './fields';
import { openVaultExport, openVaultImport } from './dialogs';
import { withFresh } from './proof';
import { anchorNow, watchPresses } from './anchor';
import { AccessPopover, Editor, GroupFormPopover, MovePopover } from './VariableForms';
import {
  Badge,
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
} from '../../ui';
import type { Selection } from '../../ui/selection';
import { takeFocusedVariable, useVaultFocus } from './focus';

const FILTER_ALL = '__all__';
const FILTER_UNGROUPED = '__ungrouped__';

/** How long a value shown stays shown (ms). */
const REVEAL_MS = 30_000;

/** A small form open, where it was asked for. */
type Form =
  | { kind: 'group'; group?: VaultGroup; anchor: PopoverAnchor }
  | { kind: 'move'; names: string[]; anchor: PopoverAnchor }
  | { kind: 'access'; names: string[]; anchor: PopoverAnchor };

/** A value asked for that needs the passphrase first, and what it is for. */
type Asking = { name: string; purpose: 'reveal' | 'copy' };

export function Variables({ session }: { session: boolean }) {
  const variables = useVault((s) => s.variables);
  const groups = useVault((s) => s.groups);
  const guard = useVault((s) => s.guard);
  const viewOnly = useStore((s) => s.viewOnly);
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
  // Values shown, by name; a value asked for that waits for the passphrase;
  // a row's failure.
  const [values, setValues] = useState<Record<string, string>>({});
  const [asking, setAsking] = useState<Asking>();
  const [pass, setPass] = useState('');
  const [rowErr, setRowErr] = useState<Record<string, string>>({});
  const list = useRef<HTMLDivElement>(null);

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
  const canChange = session && !viewOnly;
  /** Why a change cannot be made now. */
  const changeReason: DisabledReason | undefined = viewOnly ? 'viewOnly' : !session ? { text: t('vault.needSession') } : undefined;
  const picked = useMemo(() => {
    const set = new Set(selection.selection);
    return shown.filter((v) => set.has(v.name)).map((v) => v.name);
  }, [selection, shown]);

  /** Deletes variables after one question that names them: one request
   * (the pages reload once); those another page removed first are not
   * failures. Deleting cannot be undone (52, guards: a confirmation). */
  const removeNames = async (names: string[]) => {
    if (!names.length) return;
    const one = names.length === 1;
    const ok = await confirmDialog({
      title: one ? t('vault.deleteTitle') : t('vault.bulk.deleteTitle', { n: names.length }),
      message: one ? t('vault.deleteMessage', { name: names[0] }) : t('vault.bulk.deleteMessage', { names: names.join(', ') }),
      confirm: one ? t('vault.delete') : t('vault.bulk.deleteConfirm', { n: names.length }),
      danger: true,
    });
    if (!ok) return;
    try {
      await vaultApi.removeMany(names);
      setBulkErr('');
    } catch (e) {
      setBulkErr(errorText(e));
    }
    setSelection((s) => ({ ...s, selection: s.selection.filter((n) => !names.includes(n)) }));
    await loadVault();
  };

  const removeGroup = async (group: VaultGroup) => {
    const ok = await confirmDialog({
      title: t('vault.group.deleteTitle'),
      message: t('vault.group.deleteMessage', { name: group.name }),
      confirm: t('vault.delete'),
      danger: true,
    });
    if (!ok) return;
    try {
      await vaultApi.deleteGroup(group.id);
      if (groupFilter === group.id) setGroupFilter(FILTER_ALL);
      await loadVault();
    } catch (e) {
      setBulkErr(errorText(e));
    }
  };

  /** A value released to this page (shown, or copied): after a question,
   * since it is recorded in the access log; where every Allow is verified
   * and no authenticator can answer, the row asks for the passphrase. */
  const release = async (name: string, purpose: Asking['purpose'], passphrase?: string) => {
    if (passphrase === undefined) {
      const copy = purpose === 'copy';
      const ok = await confirmDialog({
        title: copy ? t('vault.copyValueTitle') : t('vault.revealTitle'),
        message: copy ? t('vault.copyValueMessage', { name }) : t('vault.revealMessage', { name }),
        confirm: copy ? t('vault.copyValue') : t('vault.reveal'),
      });
      if (!ok) return;
    }
    const setErr = (text: string) => setRowErr((e) => ({ ...e, [name]: text }));
    try {
      const r = await withFresh({
        guard,
        purpose: { for: 'reveal', request: name },
        needed: !!guard?.verifyEachAllow,
        passphrase,
        send: (fresh) => vaultApi.reveal(name, fresh),
      });
      if (r.done) {
        setRowErr(({ [name]: _gone, ...rest }) => rest);
        setAsking(undefined);
        setPass('');
        if (purpose === 'copy') await copyWithFeedback(r.value.value);
        else setValues((v) => ({ ...v, [name]: r.value.value }));
      } else if (r.reason === 'passphrase') {
        setRowErr(({ [name]: _gone, ...rest }) => rest);
        setAsking({ name, purpose });
      } else setErr(t('vault.proof.cancelled'));
    } catch (e) {
      setErr(errorText(e));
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
  const openForm = (kind: 'move' | 'access', names: string[], at?: Element | null) =>
    setForm({ kind, names, anchor: anchorNow(at ?? (names.length === 1 ? rowOf(names[0]) : null)) });
  const newGroup = (at?: Element | null) => setForm({ kind: 'group', anchor: anchorNow(at) });

  const exportReason: DisabledReason | undefined = viewOnly ? 'viewOnly' : !variables.length ? { text: t('vault.export.none') } : undefined;
  /** The empty space's menu: add, a group, import and export. */
  const blankMenu = (): MenuEntry[] => [
    { label: t('vault.add'), icon: <Plus />, disabledReason: changeReason, disabled: !!changeReason, run: () => setEditing('new') },
    { label: t('vault.group.add'), icon: <FolderPlus />, disabledReason: changeReason, disabled: !!changeReason, run: () => newGroup() },
    ...(activeGroup
      ? [
          {
            label: t('vault.group.rename'),
            icon: <Pencil />,
            disabledReason: changeReason,
            disabled: !!changeReason,
            run: () => setForm({ kind: 'group' as const, group: activeGroup, anchor: anchorNow() }),
          },
          {
            label: t('vault.group.delete'),
            icon: <Trash2 />,
            danger: true,
            disabledReason: changeReason,
            disabled: !!changeReason,
            run: () => void removeGroup(activeGroup),
          },
        ]
      : []),
    'sep',
    {
      label: t('vault.import.open'),
      icon: <FileUp />,
      disabledReason: viewOnly ? 'viewOnly' : undefined,
      disabled: viewOnly,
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
    const sessionReason: DisabledReason | undefined = !session ? { text: t('vault.needSession') } : undefined;
    const entries: MenuEntry[] = [];
    if (one) {
      entries.push(
        {
          label: t('vault.copyValue'),
          icon: <ClipboardCopy />,
          disabledReason: sessionReason,
          disabled: !!sessionReason,
          run: () => copyValue(one),
        },
        {
          label: values[one] !== undefined ? t('vault.hide') : t('vault.reveal'),
          icon: values[one] !== undefined ? <EyeOff /> : <Eye />,
          disabledReason: values[one] === undefined ? sessionReason : undefined,
          disabled: values[one] === undefined && !!sessionReason,
          run: () => toggleValue(one),
        },
        'sep',
        {
          label: t('vault.editMenu'),
          icon: <Pencil />,
          disabledReason: sessionReason,
          disabled: !!sessionReason,
          run: () => setEditing(variables.find((v) => v.name === one)),
        },
        {
          label: t('vault.rename'),
          icon: <TextCursorInput />,
          disabledReason: changeReason,
          disabled: !!changeReason,
          run: () => setRenaming(one),
        },
      );
    } else {
      entries.push({
        label: t('vault.export.chosen', { n: names.length }),
        icon: <Download />,
        disabledReason: viewOnly ? 'viewOnly' : undefined,
        disabled: viewOnly,
        run: () => openVaultExport(names),
      });
    }
    entries.push(
      {
        label: t('vault.bulk.group'),
        icon: <FolderInput />,
        disabledReason: groups.length ? sessionReason : { text: t('vault.group.noGroups') },
        disabled: !groups.length || !!sessionReason,
        run: () => openForm('move', names),
      },
      {
        label: t('vault.bulk.access'),
        icon: <Monitor />,
        disabledReason: sessionReason,
        disabled: !!sessionReason,
        run: () => openForm('access', names),
      },
      'sep',
      {
        label: one ? t('vault.delete') : t('vault.bulk.deleteConfirm', { n: names.length }),
        icon: <Trash2 />,
        danger: true,
        disabledReason: sessionReason,
        disabled: !!sessionReason,
        run: () => void removeNames(names),
      },
    );
    return entries;
  };

  /** The actions on the chosen, in the selection bar. */
  const batchActions = ({ keys: names }: CollectionTargets<VaultVariable>) => {
    const reason: DisabledReason | undefined = !session ? { text: t('vault.needSession') } : undefined;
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
        {button('export', t('vault.export.open'), <Download />, () => openVaultExport(names), viewOnly ? 'viewOnly' : undefined)}
        {groups.length > 0 && button('group', t('vault.bulk.group'), <FolderInput />, (el) => openForm('move', names, el), reason)}
        {button('access', t('vault.bulk.access'), <Monitor />, (el) => openForm('access', names, el), reason)}
        {button('delete', t('vault.bulk.deleteConfirm', { n: names.length }), <Trash2 />, () => void removeNames(names), reason, true)}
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
    newDisabledReason: changeReason,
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
            onEdit={() => setEditing(v)}
            asking={asking?.name === v.name ? asking : undefined}
            pass={pass}
            onPass={setPass}
            onAsked={() => void release(v.name, asking!.purpose, pass)}
            onCancelAsk={() => {
              setAsking(undefined);
              setPass('');
            }}
            err={rowErr[v.name]}
          />
        )}
        rowActions={(v) => (
          <>
            <IconButton
              icon={values[v.name] === undefined ? Eye : EyeOff}
              label={values[v.name] === undefined ? t('vault.reveal') : t('vault.hide')}
              data-action="reveal"
              disabledReason={!session && values[v.name] === undefined ? { text: t('vault.needSession') } : undefined}
              onPress={() => toggleValue(v.name)}
            />
            <IconButton
              icon={Pencil}
              label={t('vault.edit')}
              data-action="edit"
              disabledReason={!session ? { text: t('vault.needSession') } : undefined}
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
      {form?.kind === 'access' && (
        <AccessPopover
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

/** Who may read a variable without asking, as a badge: asking each time
 * (the safest), chosen machines, every machine (the widest). */
function Access({ v }: { v: VaultVariable }) {
  const ms = useStore((s) => s.machines);
  if (v.machines.includes('*'))
    return (
      <Badge tone="warning" className="vault-access" data-access="all" title={t('vault.access.allTitle')}>
        <Monitor /> {t('vault.machines.all')}
      </Badge>
    );
  if (!v.machines.length)
    return (
      <Badge tone="success" className="vault-access" data-access="ask" title={t('vault.access.askTitle')}>
        <ShieldCheck /> {t('vault.machines.none')}
      </Badge>
    );
  const names = v.machines.map((m) => ms[m]?.label ?? m);
  return (
    <Badge tone="accent" className="vault-access" data-access="some" title={names.join(', ')}>
      <Monitor /> {names.length === 1 ? names[0] : t('vault.access.someCount', { n: names.length })}
    </Badge>
  );
}

/** A variable's row: its name (renamed in place), what it is for, its
 * group (with every group shown), who may read it, and its value once
 * shown. */
function VariableRow({
  v,
  group,
  value,
  renaming,
  onRename,
  onEdit,
  asking,
  pass,
  onPass,
  onAsked,
  onCancelAsk,
  err,
}: {
  v: VaultVariable;
  group?: string;
  value?: string;
  renaming: boolean;
  /** Starts or ends renaming in place; undefined where names cannot change. */
  onRename?(on: boolean): void;
  onEdit(): void;
  asking?: Asking;
  pass: string;
  onPass(v: string): void;
  onAsked(): void;
  onCancelAsk(): void;
  err?: string;
}) {
  const guard = useVault((s) => s.guard);
  /** Renames in place: the name only, kept as an identifier. Under the
   * verify-every-Allow rule a name a linked preset waits for needs the
   * user's word: an authenticator's here, else the editor asks for the
   * passphrase. */
  const rename = async (to: string) => {
    const r = await withFresh({
      guard,
      purpose: { for: 'change', request: v.name },
      needed: false,
      send: (fresh) => vaultApi.set(v.name, { to }, fresh),
    });
    if (r.done) return void (await loadVault());
    if (r.reason === 'passphrase') return onEdit();
    throw new Error(t('vault.proof.cancelled'));
  };
  return (
    <div className="vault-row" data-name={v.name}>
      <div className="vault-row-head">
        {renaming && onRename ? (
          <InlineRename
            value={v.name}
            className="vault-name-edit"
            label={t('vault.name')}
            maxLength={128}
            empty="cancel"
            unchanged="cancel"
            validate={(name) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? undefined : t('vault.error.invalid_name'))}
            commit={(name) => rename(name).catch((e: unknown) => Promise.reject(new Error(errorText(e))))}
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
        {v.injectOnly && <Badge>{t('vault.injectOnly.badge')}</Badge>}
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
      <Access v={v} />
      {asking && value === undefined && (
        <form
          className="vault-request-actions"
          data-fresh="reveal"
          onSubmit={(e) => {
            e.preventDefault();
            onAsked();
          }}
        >
          <FreshPassphrase value={pass} onChange={onPass} />
          <div className="vault-request-buttons">
            <button type="button" onClick={onCancelAsk}>
              {t('dialog.cancel')}
            </button>
            <span className="spacer" />
            <button className="primary" type="submit" disabled={!pass}>
              {asking.purpose === 'copy' ? t('vault.copyValue') : t('vault.reveal')}
            </button>
          </div>
        </form>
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
