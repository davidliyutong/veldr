// The vault panel's variables: the list (never their values, except one
// revealed on request), user-defined groups with ungrouped fallback, what
// machines may read each, changes of several at once and the editor in a
// dialog. Variables are chosen with their boxes (Shift takes a range) or
// with ⌘/Ctrl- and Shift-clicks on their rows (ui/useSelection.ts): the
// rows shown only, so a filter or a folded group takes rows out of the
// choice; Escape clears it, ⌘/Ctrl+A takes every row, Delete removes the
// chosen after one question. A double click on a name, or F2, renames it
// in place.
import { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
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
  Search,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { useStore } from '../../state/store';
import { confirmDialog } from '../../dialog';
import { t } from '../../i18n';
import { selectScope } from '../../selectionScope';
import { errorText, loadVault, useVault, vaultApi, VaultCode, VaultError, type VaultGroup, type VaultVariable } from './api';
import { Picker, type PickerItem } from '../../components/Picker';
import { FreshPassphrase } from './fields';
import { openVaultExport, openVaultImport } from './dialogs';
import { ways, widens, withFresh } from './proof';
import { machineItems } from './shared';
import { Badge, CopyButton, Dialog, EmptyState, InlineRename, Switch, renameClick, useSelection } from '../../ui';
import { clickSelection, rangeOf } from '../../ui/selection';
import { takeFocusedVariable, useVaultFocus } from './focus';

const FILTER_ALL = '__all__';
const FILTER_UNGROUPED = '__ungrouped__';

export function Variables({ session }: { session: boolean }) {
  const variables = useVault((s) => s.variables);
  const groups = useVault((s) => s.groups);
  const viewOnly = useStore((s) => s.viewOnly);
  const [query, setQuery] = useState('');
  // A variable pointed at (focus.ts) is found by its name.
  const focus = useVaultFocus((s) => s.seq);
  useEffect(() => {
    const name = takeFocusedVariable();
    if (name !== undefined) setQuery(name);
  }, [focus]);
  const [groupFilter, setGroupFilter] = useState<string>(FILTER_ALL);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [editing, setEditing] = useState<VaultVariable | 'new' | undefined>();
  const [editingGroup, setEditingGroup] = useState<VaultGroup | 'new' | undefined>();
  const [renaming, setRenaming] = useState<string>();
  const [renamingGroup, setRenamingGroup] = useState<string>();
  const [bulkAccess, setBulkAccess] = useState(false);
  const [bulkGroup, setBulkGroup] = useState(false);
  const [bulkErr, setBulkErr] = useState('');

  // Fall back to All if the filtered group was deleted.
  const activeFilter =
    groupFilter === FILTER_ALL || groupFilter === FILTER_UNGROUPED || groups.some((g) => g.id === groupFilter) ? groupFilter : FILTER_ALL;

  const groupIds = useMemo(() => new Set(groups.map((g) => g.id)), [groups]);
  const counts = useMemo(() => {
    const byGroup = new Map<string, number>();
    let ungrouped = 0;
    for (const v of variables) {
      if (v.group && groupIds.has(v.group)) byGroup.set(v.group, (byGroup.get(v.group) ?? 0) + 1);
      else ungrouped++;
    }
    return { byGroup, ungrouped };
  }, [variables, groupIds]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return variables.filter((v) => {
      if (activeFilter === FILTER_UNGROUPED) {
        if (v.group && groupIds.has(v.group)) return false;
      } else if (activeFilter !== FILTER_ALL) {
        if (v.group !== activeFilter) return false;
      }
      return !q || v.name.toLowerCase().includes(q) || v.description.toLowerCase().includes(q);
    });
  }, [variables, activeFilter, groupIds, query]);

  const activeGroupObj =
    activeFilter !== FILTER_ALL && activeFilter !== FILTER_UNGROUPED ? groups.find((g) => g.id === activeFilter) : undefined;
  const showGroupedSections = groups.length > 0 && activeFilter === FILTER_ALL;

  const groupedSections = useMemo(() => {
    if (!showGroupedSections) return [];
    const q = query.trim();
    const sections: Array<{ id: string; group?: VaultGroup; title: string; description?: string; items: VaultVariable[] }> = [];
    for (const g of groups) {
      const items = shown.filter((v) => v.group === g.id);
      if (items.length > 0 || !q) sections.push({ id: g.id, group: g, title: g.name, description: g.description, items });
    }
    const ungrouped = shown.filter((v) => !v.group || !groupIds.has(v.group));
    if (ungrouped.length > 0) sections.push({ id: FILTER_UNGROUPED, title: t('vault.group.none'), items: ungrouped });
    return sections;
  }, [showGroupedSections, groups, shown, groupIds, query]);

  const visibleNames = useMemo(
    () =>
      showGroupedSections
        ? groupedSections.flatMap((sec) => (collapsed[sec.id] ? [] : sec.items.map((v) => v.name)))
        : shown.map((v) => v.name),
    [showGroupedSections, groupedSections, collapsed, shown],
  );
  const canChange = session && !viewOnly;
  // The choice holds rows that are shown: one a filter or a folded group
  // hides leaves it, so nothing is deleted or changed out of sight. The
  // filter and the bar are outside the rows: a press there keeps it.
  const sel = useSelection({
    ids: visibleNames,
    selectOnClick: true,
    keepOutside: true,
    onDelete: canChange ? (names) => void removeNames(names) : undefined,
    onRename: canChange ? (name) => setRenaming(name) : undefined,
  });
  const selected = sel.selected;
  const allShown = visibleNames.length > 0 && selected.length === visibleNames.length;
  const someShown = selected.length > 0;

  /** A row's checkbox: shift extends from the last one clicked in visible order. */
  const toggle = (name: string, on: boolean, range: boolean) => {
    const cur = sel.state;
    const names = range && cur.anchor ? rangeOf(visibleNames, cur.anchor, name) : [name];
    const rest = cur.selection.filter((n) => !names.includes(n));
    sel.set({ selection: on ? [...rest, ...names] : rest, cursor: name, anchor: name });
  };

  /** Deletes variables after one question that names them: one request
   * (the pages reload once); those another page removed first are not
   * failures. */
  const removeNames = async (names: string[]) => {
    if (!names.length) return;
    const ok = await confirmDialog({
      title: t('vault.bulk.deleteTitle', { n: names.length }),
      message: t('vault.bulk.deleteMessage', { names: names.join(', ') }),
      confirm: t('vault.bulk.deleteConfirm', { n: names.length }),
      danger: true,
    });
    if (!ok) return;
    try {
      await vaultApi.removeMany(names);
      setBulkErr('');
    } catch (e) {
      setBulkErr(errorText(e));
    }
    sel.clear();
    await loadVault();
  };
  const removeSelected = () => removeNames(selected);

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

  const toggleCollapse = (id: string) => setCollapsed((c) => ({ ...c, [id]: !c[id] }));

  const rowOf = (v: VaultVariable) => ({
    v,
    session,
    selected: sel.isSelected(v.name),
    onSelect: (on: boolean, range: boolean) => toggle(v.name, on, range),
    // A click on the row with ⌘/Ctrl or Shift chooses, as its box does; a
    // plain click on a row changes nothing (its boxes hold the choice).
    onPick: (ev: React.MouseEvent) => {
      if (clickSelection(ev) !== 'only') sel.click(ev, v.name);
    },
    onEdit: () => setEditing(v),
    renaming: renaming === v.name,
    onRename: canChange ? (on: boolean) => setRenaming(on ? v.name : undefined) : undefined,
  });

  return (
    <>
      <div className="vault-toolbar">
        <label className="vault-search">
          <Search />
          <input
            type="search"
            placeholder={t('vault.search')}
            aria-label={t('vault.search')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <button
          className="icon sm"
          data-action="add-group"
          disabled={!session}
          title={session ? t('vault.group.add') : t('vault.needSession')}
          aria-label={t('vault.group.add')}
          onClick={() => setEditingGroup('new')}
        >
          <FolderPlus />
        </button>
        <button
          className="icon sm"
          data-action="import"
          disabled={viewOnly}
          title={t('vault.import.title')}
          aria-label={t('vault.import.open')}
          onClick={() => openVaultImport()}
        >
          <FileUp />
        </button>
        <button
          className="icon sm"
          data-action="export"
          disabled={viewOnly || variables.length === 0}
          title={t('vault.export.title')}
          aria-label={t('vault.export.open')}
          onClick={() => openVaultExport(selected)}
        >
          <Download />
        </button>
        <button
          className="primary sm"
          disabled={!session}
          title={session ? undefined : t('vault.needSession')}
          onClick={() => setEditing('new')}
        >
          <Plus /> {t('vault.add')}
        </button>
      </div>
      {groups.length > 0 && (
        <div className="vault-group-bar" role="group" aria-label={t('vault.group')}>
          <button
            type="button"
            className={`vault-group-pill${activeFilter === FILTER_ALL ? ' on' : ''}`}
            data-group-filter="all"
            onClick={() => setGroupFilter(FILTER_ALL)}
          >
            {t('vault.group.all')} <span className="muted">{variables.length}</span>
          </button>
          {groups.map((g) => (
            <button
              key={g.id}
              type="button"
              className={`vault-group-pill${activeFilter === g.id ? ' on' : ''}`}
              data-group-filter={g.id}
              title={g.name}
              onClick={() => setGroupFilter(g.id)}
            >
              <Folder /> <span className="ellipsis">{g.name}</span> <span className="muted">{counts.byGroup.get(g.id) ?? 0}</span>
            </button>
          ))}
          <button
            type="button"
            className={`vault-group-pill${activeFilter === FILTER_UNGROUPED ? ' on' : ''}`}
            data-group-filter="ungrouped"
            onClick={() => setGroupFilter(FILTER_UNGROUPED)}
          >
            {t('vault.group.none')} <span className="muted">{counts.ungrouped}</span>
          </button>
        </div>
      )}
      {activeGroupObj && (
        <div className="vault-active-group" data-group-header={activeGroupObj.id}>
          <div className="vault-active-group-text">
            {renamingGroup === activeGroupObj.id && session && !viewOnly ? (
              <InlineRename
                value={activeGroupObj.name}
                className="vault-name-edit"
                label={t('vault.group.name')}
                maxLength={128}
                empty="cancel"
                unchanged="cancel"
                commit={(name) =>
                  vaultApi
                    .updateGroup(activeGroupObj.id, { name })
                    .then(() => loadVault())
                    .catch((e: unknown) => Promise.reject(new Error(errorText(e))))
                }
                onDone={() => setRenamingGroup(undefined)}
              />
            ) : (
              <b
                title={session && !viewOnly ? t('vault.renameHint') : undefined}
                onDoubleClick={(e) => {
                  if (session && !viewOnly && renameClick(e)) setRenamingGroup(activeGroupObj.id);
                }}
              >
                {activeGroupObj.name}
              </b>
            )}
            {activeGroupObj.description && <small className="muted">{activeGroupObj.description}</small>}
          </div>
          {session && (
            <div className="vault-group-actions">
              <button
                type="button"
                className="icon sm"
                data-action="edit-group"
                title={t('vault.group.rename')}
                aria-label={t('vault.group.rename')}
                onClick={() => setEditingGroup(activeGroupObj)}
              >
                <Pencil />
              </button>
              <button
                type="button"
                className="icon sm danger"
                data-action="delete-group"
                title={t('vault.group.delete')}
                aria-label={t('vault.group.delete')}
                onClick={() => void removeGroup(activeGroupObj)}
              >
                <Trash2 />
              </button>
            </div>
          )}
        </div>
      )}
      {variables.length === 0 && groups.length === 0 ? (
        <EmptyState icon={<KeyRound />}>{t('vault.empty')}</EmptyState>
      ) : (
        <>
          {shown.length > 0 && (
            <div className="vault-select-bar" data-selected={selected.length} data-selection-keep="">
              <input
                type="checkbox"
                aria-label={t('vault.bulk.selectAll')}
                title={t('vault.bulk.selectAll')}
                checked={allShown}
                ref={(el) => {
                  if (el) el.indeterminate = someShown && !allShown;
                }}
                onChange={(e) => (e.target.checked ? sel.selectAll() : sel.clear())}
              />
              {selected.length > 0 && (
                <>
                  <b>{t('vault.bulk.selected', { n: selected.length })}</b>
                  <span className="spacer" />
                  <button className="sm ghost" data-bulk="export" disabled={viewOnly} onClick={() => openVaultExport(selected)}>
                    <Download /> {t('vault.export.open')}
                  </button>
                  {groups.length > 0 && (
                    <button
                      className="sm ghost"
                      data-bulk="group"
                      disabled={!session}
                      title={session ? undefined : t('vault.needSession')}
                      onClick={() => setBulkGroup(true)}
                    >
                      <FolderInput /> {t('vault.bulk.group')}
                    </button>
                  )}
                  <button
                    className="sm ghost"
                    data-bulk="access"
                    disabled={!session}
                    title={session ? undefined : t('vault.needSession')}
                    onClick={() => setBulkAccess(true)}
                  >
                    <Monitor /> {t('vault.bulk.access')}
                  </button>
                  <button
                    className="sm ghost danger"
                    data-bulk="delete"
                    disabled={!session}
                    title={session ? undefined : t('vault.needSession')}
                    onClick={() => void removeSelected()}
                  >
                    <Trash2 /> {t('vault.bulk.deleteConfirm', { n: selected.length })}
                  </button>
                  <button className="icon sm" title={t('vault.bulk.clear')} aria-label={t('vault.bulk.clear')} onClick={sel.clear}>
                    <X />
                  </button>
                </>
              )}
            </div>
          )}
          {bulkErr && <div className="callout error">{bulkErr}</div>}
          <div className="vault-rows" {...sel.listProps}>
            {showGroupedSections ? (
              groupedSections.length === 0 ? (
                <EmptyState>{t('vault.noMatch')}</EmptyState>
              ) : (
                <div className="vault-groups">
                  {groupedSections.map((sec) => {
                    const isCollapsed = !!collapsed[sec.id];
                    return (
                      <section key={sec.id} className="vault-group-section" data-group-section={sec.id}>
                        <div className="vault-group-head">
                          {sec.group && renamingGroup === sec.group.id && session && !viewOnly ? (
                            <div className="vault-group-toggle">
                              {isCollapsed ? <ChevronRight /> : <ChevronDown />}
                              <Folder />
                              <InlineRename
                                value={sec.group.name}
                                className="vault-name-edit"
                                label={t('vault.group.name')}
                                maxLength={128}
                                empty="cancel"
                                unchanged="cancel"
                                commit={(name) =>
                                  vaultApi
                                    .updateGroup(sec.group!.id, { name })
                                    .then(() => loadVault())
                                    .catch((e: unknown) => Promise.reject(new Error(errorText(e))))
                                }
                                onDone={() => setRenamingGroup(undefined)}
                              />
                              <span className="muted small">{sec.items.length}</span>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="vault-group-toggle"
                              aria-expanded={!isCollapsed}
                              onClick={() => toggleCollapse(sec.id)}
                            >
                              {isCollapsed ? <ChevronRight /> : <ChevronDown />}
                              {sec.group && <Folder />}
                              <span
                                className="ellipsis"
                                title={sec.description || (sec.group && session && !viewOnly ? t('vault.renameHint') : undefined)}
                                onDoubleClick={(e) => {
                                  if (sec.group && session && !viewOnly && renameClick(e)) {
                                    e.stopPropagation();
                                    setRenamingGroup(sec.group.id);
                                  }
                                }}
                              >
                                {sec.title}
                              </span>
                              <span className="muted small">{sec.items.length}</span>
                            </button>
                          )}
                          {sec.group && session && (
                            <div className="vault-group-actions">
                              <button
                                type="button"
                                className="icon sm"
                                data-action="edit-group"
                                title={t('vault.group.rename')}
                                aria-label={t('vault.group.rename')}
                                onClick={() => setEditingGroup(sec.group)}
                              >
                                <Pencil />
                              </button>
                              <button
                                type="button"
                                className="icon sm danger"
                                data-action="delete-group"
                                title={t('vault.group.delete')}
                                aria-label={t('vault.group.delete')}
                                onClick={() => void removeGroup(sec.group!)}
                              >
                                <Trash2 />
                              </button>
                            </div>
                          )}
                        </div>
                        {!isCollapsed &&
                          (sec.items.length === 0 ? (
                            <div className="vault-group-empty muted small">{t('vault.group.empty')}</div>
                          ) : (
                            <ul className="vault-list">
                              {sec.items.map((v) => (
                                <Row key={v.name} {...rowOf(v)} />
                              ))}
                            </ul>
                          ))}
                      </section>
                    );
                  })}
                </div>
              )
            ) : shown.length === 0 ? (
              <EmptyState>{query.trim() ? t('vault.noMatch') : t('vault.group.empty')}</EmptyState>
            ) : (
              <ul className="vault-list">
                {shown.map((v) => (
                  <Row key={v.name} {...rowOf(v)} />
                ))}
              </ul>
            )}
          </div>
        </>
      )}
      {editing && (
        <Editor
          variable={editing === 'new' ? undefined : editing}
          defaultGroup={editing === 'new' && activeGroupObj ? activeGroupObj.id : undefined}
          onDone={() => setEditing(undefined)}
        />
      )}
      {editingGroup && <GroupEditor group={editingGroup === 'new' ? undefined : editingGroup} onDone={() => setEditingGroup(undefined)} />}
      {bulkAccess && (
        <BulkAccess
          names={selected}
          onDone={(err) => {
            setBulkAccess(false);
            setBulkErr(err ?? '');
          }}
        />
      )}
      {bulkGroup && (
        <BulkGroup
          names={selected}
          onDone={(err) => {
            setBulkGroup(false);
            setBulkErr(err ?? '');
            if (!err) sel.clear();
          }}
        />
      )}
    </>
  );
}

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

function Row({
  v,
  session,
  selected,
  onSelect,
  onPick,
  onEdit,
  renaming,
  onRename,
}: {
  v: VaultVariable;
  session: boolean;
  selected: boolean;
  onSelect(on: boolean, range: boolean): void;
  /** A click on the row outside its controls. */
  onPick(ev: React.MouseEvent): void;
  onEdit(): void;
  renaming: boolean;
  /** Starts or ends renaming in place; undefined where names cannot change. */
  onRename?(on: boolean): void;
}) {
  const guard = useVault((s) => s.guard);
  const [value, setValue] = useState<string>();
  const [err, setErr] = useState('');
  // Where every Allow is verified and no authenticator can answer, the
  // passphrase is asked here.
  const [asking, setAsking] = useState(false);
  const [pass, setPass] = useState('');
  // A revealed value hides itself after a while.
  useEffect(() => {
    if (value === undefined) return;
    const id = window.setTimeout(() => setValue(undefined), 30_000);
    return () => window.clearTimeout(id);
  }, [value]);
  const reveal = async () => {
    if (value !== undefined) return setValue(undefined);
    const ok = await confirmDialog({
      title: t('vault.revealTitle'),
      message: t('vault.revealMessage', { name: v.name }),
      confirm: t('vault.reveal'),
    });
    if (ok) await show();
  };
  const show = async (passphrase?: string) => {
    try {
      const r = await withFresh({
        guard,
        purpose: { for: 'reveal', request: v.name },
        needed: !!guard?.verifyEachAllow,
        passphrase,
        send: (fresh) => vaultApi.reveal(v.name, fresh),
      });
      if (r.done) {
        setValue(r.value.value);
        setErr('');
        setAsking(false);
        setPass('');
      } else if (r.reason === 'passphrase') {
        setErr('');
        setAsking(true);
      } else setErr(t('vault.proof.cancelled'));
    } catch (e) {
      setErr(errorText(e));
    }
  };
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
    <li
      className={`vault-row${selected ? ' selected' : ''}`}
      data-name={v.name}
      data-sel-id={v.name}
      onClick={(e) => {
        if (!(e.target as HTMLElement).closest('button, input, a, form, .vault-value')) onPick(e);
      }}
      // A Shift-click chooses rows; it does not select their text.
      onMouseDown={(e) => {
        if (e.shiftKey && !(e.target as HTMLElement).closest('input, textarea')) e.preventDefault();
      }}
    >
      <input
        type="checkbox"
        className="vault-row-check"
        aria-label={t('vault.bulk.select', { name: v.name })}
        checked={selected}
        onClick={(e) => onSelect(e.currentTarget.checked, e.shiftKey)}
        onChange={() => {}}
      />
      <div className="vault-row-main">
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
            <code
              className="vault-name ellipsis"
              title={onRename ? t('vault.renameHint') : undefined}
              onDoubleClick={(e) => {
                if (onRename && renameClick(e)) onRename(true);
              }}
            >
              {v.name}
            </code>
          )}
          <CopyButton text={v.name} label={t('vault.copyName')} className="vault-copy" data-action="copy-name" />
          {v.injectOnly && <Badge>{t('vault.injectOnly.badge')}</Badge>}
        </div>
        {v.description && <div className="vault-desc">{v.description}</div>}
        <Access v={v} />
      </div>
      <div className="vault-row-actions">
        <button
          className="icon sm"
          title={value === undefined ? t('vault.reveal') : t('vault.hide')}
          aria-label={value === undefined ? t('vault.reveal') : t('vault.hide')}
          data-action="reveal"
          disabled={!session && value === undefined}
          onClick={() => void reveal()}
        >
          {value === undefined ? <Eye /> : <EyeOff />}
        </button>
        <button
          className="icon sm"
          title={t('vault.edit')}
          aria-label={t('vault.edit')}
          data-action="edit"
          disabled={!session}
          onClick={onEdit}
        >
          <Pencil />
        </button>
      </div>
      {asking && value === undefined && (
        <form
          className="vault-request-actions"
          data-fresh="reveal"
          onSubmit={(e) => {
            e.preventDefault();
            void show(pass);
          }}
        >
          <FreshPassphrase value={pass} onChange={setPass} />
          <div className="vault-request-buttons">
            <button
              type="button"
              onClick={() => {
                setAsking(false);
                setPass('');
                setErr('');
              }}
            >
              {t('dialog.cancel')}
            </button>
            <span className="spacer" />
            <button className="primary" type="submit" disabled={!pass}>
              {t('vault.reveal')}
            </button>
          </div>
        </form>
      )}
      {value !== undefined && (
        <div className="vault-value">
          <code {...selectScope}>{value}</code>
          <CopyButton text={value} label={t('vault.copy')} className="vault-copy" />
        </div>
      )}
      {err && <div className="callout error">{err}</div>}
    </li>
  );
}

type AccessMode = 'ask' | 'some' | 'all';

/** Who may read without asking: ask every time, chosen machines (with
 * their state), all machines. */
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
    <fieldset className="vault-field">
      <legend>{t('vault.machines')}</legend>
      <div className="vault-modes" role="radiogroup">
        {(['ask', 'some', 'all'] as const).map((m) => (
          <label key={m} className={`vault-mode ${mode === m ? 'on' : ''}`}>
            <input type="radio" name="access" checked={mode === m} onChange={() => onMode(m)} />
            <b>{t(`vault.access.${m}`)}</b>
            <small>{t(`vault.access.${m}Hint`)}</small>
          </label>
        ))}
      </div>
      {mode === 'some' && (
        <Picker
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
    </fieldset>
  );
}

const machinesFor = (mode: AccessMode, picked: string[]): string[] => (mode === 'all' ? ['*'] : mode === 'some' ? picked : []);

/** Searchable single-choice selector for a variable's group (or ungrouped). */
function GroupPicker({ groups, value, onChange }: { groups: readonly VaultGroup[]; value: string; onChange(groupId: string): void }) {
  const current = value && groups.some((g) => g.id === value) ? value : '';
  const items: PickerItem[] = useMemo(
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
    <Picker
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

/** Creates or renames a group in a dialog. */
function GroupEditor({ group, onDone }: { group?: VaultGroup; onDone(): void }) {
  const [name, setName] = useState(group?.name ?? '');
  const [description, setDescription] = useState(group?.description ?? '');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const trimmed = name.trim();
  const nameOk = trimmed.length > 0 && trimmed.length <= 128;

  const save = async () => {
    if (!nameOk) return;
    setErr('');
    setBusy(true);
    try {
      if (group) await vaultApi.updateGroup(group.id, { name: trimmed, description: description.trim() });
      else await vaultApi.createGroup({ name: trimmed, description: description.trim() });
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
      title={group ? t('vault.group.editTitle') : t('vault.group.add')}
      className="vault-editor"
      onCancel={onDone}
      onSubmit={() => void save()}
    >
      <div className="dialog-body vault-fields">
        <label className="vault-field">
          <span>{t('vault.group.name')}</span>
          <input className="input" value={name} autoFocus maxLength={128} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="vault-field">
          <span>{t('vault.group.description')}</span>
          <textarea className="input" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
        </label>
        {err && <div className="callout error">{err}</div>}
      </div>
      <div className="dialog-actions">
        <span className="spacer" />
        <button type="button" onClick={onDone}>
          {t('dialog.cancel')}
        </button>
        <button className="primary" type="submit" disabled={busy || !nameOk}>
          {t('vault.save')}
        </button>
      </div>
    </Dialog>
  );
}

/** Moves several variables to a chosen group (or ungrouped) in one call. */
function BulkGroup({ names, onDone }: { names: string[]; onDone(err?: string): void }) {
  const groups = useVault((s) => s.groups);
  const presets = useVault((s) => s.presets);
  const workspaceLinks = useVault((s) => s.workspaceLinks);
  const guard = useVault((s) => s.guard);
  const [group, setGroup] = useState('');
  const [asking, setAsking] = useState(false);
  const [pass, setPass] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  // Drop deleted group IDs so the dialog never submits 404 group_not_found.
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
    <Dialog
      title={t('vault.bulk.groupTitle', { n: names.length })}
      className="vault-editor"
      onCancel={() => onDone()}
      onSubmit={() => void save()}
    >
      <div className="dialog-body vault-fields">
        <div className="vault-chips">
          {names.map((n) => (
            <code key={n}>{n}</code>
          ))}
        </div>
        <div className="vault-field">
          <span>{t('vault.group')}</span>
          <GroupPicker groups={groups} value={effectiveGroup} onChange={setGroup} />
        </div>
        {asking && (
          <div className="vault-field" data-fresh="group-assign">
            <small>{t('vault.fresh.groupAssign')}</small>
            <FreshPassphrase value={pass} onChange={setPass} />
          </div>
        )}
        {err && <div className="callout error">{err}</div>}
      </div>
      <div className="dialog-actions">
        <span className="spacer" />
        <button type="button" onClick={() => onDone()}>
          {t('dialog.cancel')}
        </button>
        <button className="primary" type="submit" disabled={busy || names.length === 0 || (asking && !pass)}>
          {t('vault.save')}
        </button>
      </div>
    </Dialog>
  );
}

/** Changes who may read the variables named without asking, one call
 * each (their values are sealed again with their machines). */
function BulkAccess({ names, onDone }: { names: string[]; onDone(err?: string): void }) {
  const [mode, setMode] = useState<AccessMode>('ask');
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const guard = useVault((s) => s.guard);
  const variables = useVault((s) => s.variables);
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
    <Dialog
      title={t('vault.bulk.accessTitle', { n: names.length })}
      className="vault-editor"
      onCancel={() => onDone()}
      onSubmit={() => void save()}
    >
      <div className="dialog-body vault-fields">
        <div className="vault-chips">
          {names.map((n) => (
            <code key={n}>{n}</code>
          ))}
        </div>
        <AccessChooser mode={mode} picked={picked} onMode={setMode} onPicked={setPicked} />
        {asking && <FreshPassphrase value={pass} onChange={setPass} />}
      </div>
      <div className="dialog-actions">
        <span className="spacer" />
        <button type="button" onClick={() => onDone()}>
          {t('dialog.cancel')}
        </button>
        <button
          className="primary"
          type="submit"
          disabled={busy || names.length === 0 || (mode === 'some' && !picked.length) || (asking && !pass)}
        >
          {t('vault.save')}
        </button>
      </div>
    </Dialog>
  );
}

/** Adds or changes a variable, in a dialog: the value field only sets a new
 * value; optional group assignment; who may read it without asking; inject-only. */
function Editor({ variable, defaultGroup, onDone }: { variable?: VaultVariable; defaultGroup?: string; onDone(): void }) {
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
            <button
              type="button"
              className="icon sm"
              title={showValue ? t('vault.hide') : t('vault.showTyped')}
              aria-label={showValue ? t('vault.hide') : t('vault.showTyped')}
              onClick={() => setShowValue(!showValue)}
            >
              {showValue ? <EyeOff /> : <Eye />}
            </button>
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
