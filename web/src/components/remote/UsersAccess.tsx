// Settings › Remote Access › Users & Access (docs/features/08): the
// caller's own access, then the users (access_users), the tag-based grants
// (access_grants) and the resources' tags, each changed at once. Pickers
// name users, machines, workspaces and plugins as people know them (the id
// beside), each table filters and sorts by its columns, and tags are typed
// as chips.
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { create } from 'zustand';
import { Copy, Pencil, Trash2, UserCheck, UserX } from 'lucide-react';
import type { Level, ResourceKind } from '../../access';
import {
  accessErrorText,
  createAccessUser,
  deleteAccessGrant,
  deleteAccessUser,
  deleteResourceTags,
  setAccessGrant,
  setResourceTags,
  updateAccessUser,
  type AccessAdminSnapshot,
  type AccessGrant,
  type AccessUser,
} from '../../accessApi';
import { t, type MessageKey } from '../../i18n';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { confirmDialog } from '../../dialog';
import { usePluginList } from '../../plugins/registry';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import { workspaceTitle } from '../../term/layout';
import {
  copyWithFeedback,
  EmptyState,
  InlineRename,
  Segmented,
  Select,
  TabPanel,
  Tabs,
  undoToast,
  useSelection,
  type SelectItem,
} from '../../ui';
import { AccessSummary } from './AccessSummary';
import { EVERYONE, LEVELS, levelLabel, levelRank, userItems, userName } from './labels';
import { eachAccess, namesOf, NoMatch, SelectableTable, selectableRow, SortHeader, TableFilter, useTableView } from './table';
import { TagChips, useChips } from './TagChips';

/** The sub-tabs of Users & Access. */
export const AccessTab = { Users: 'users', Grants: 'grants', Tags: 'tags' } as const;

/** A user another tab points at (a device's user): the Users tab finds
 * and selects it. */
export const useUserShown = create<{ id?: string }>(() => ({}));

/** Shows user id on Settings › Remote Access › Access › Users. */
export function showUser(id: string) {
  useUserShown.setState({ id });
  useStore.getState().openSettings({ page: 'remote', row: `access/${AccessTab.Users}` });
}
export type AccessTab = (typeof AccessTab)[keyof typeof AccessTab];
export const ACCESS_TABS: readonly AccessTab[] = [AccessTab.Users, AccessTab.Grants, AccessTab.Tags];

const RESOURCE_KINDS: readonly ResourceKind[] = ['machine', 'workspace', 'plugin'];

/** A default level's value in a picker: '' for none. */
const NO_LEVEL = '';
type LevelChoice = Level | typeof NO_LEVEL;

const levelOptions = LEVELS.map((l) => ({ value: l, label: levelLabel(l) }));
const defaultLevelItems = (): SelectItem<LevelChoice>[] => [
  { value: NO_LEVEL, label: levelLabel(null) },
  ...LEVELS.map((l) => ({ value: l, label: levelLabel(l) })),
];

const kindLabel = (k: ResourceKind) => t(`access.resourceKind.${k}` as MessageKey);

type Changed = { onError(msg: string | undefined): void; onChanged(): void };

/** The outcome of a change: its error's text, or none and a reload. */
function done(res: { ok: true } | { ok: false; error: string }, { onError, onChanged }: Changed): boolean {
  onError(res.ok ? undefined : accessErrorText(res.error));
  if (res.ok) onChanged();
  return res.ok;
}

export function UsersAccess({
  snapshot,
  loadError,
  tab,
  onTab,
  ...changed
}: { snapshot: AccessAdminSnapshot | undefined; loadError?: string; tab: AccessTab; onTab(tab: AccessTab): void } & Changed) {
  return (
    <div className="remote-tab">
      <AccessSummary />
      <p className="setting-desc">{t('access.intro')}</p>
      <div className="access-tabs">
        <Tabs
          size="sm"
          idBase="access"
          tabs={ACCESS_TABS.map((id) => ({ value: id, label: t(`access.tab.${id}` as MessageKey) }))}
          value={tab}
          onChange={onTab}
          aria-label={t('remote.tab.access')}
        />
      </div>
      {snapshot?.readOnly && <p className="settings-note">{t('access.readOnlyDb')}</p>}
      <TabPanel idBase="access" value={tab}>
        {!snapshot ? (
          loadError ? (
            <p className="error small" role="alert">
              {loadError}
            </p>
          ) : (
            <p className="muted small">{t('access.loading')}</p>
          )
        ) : tab === AccessTab.Users ? (
          <UsersTab users={snapshot.users} readOnly={snapshot.readOnly} onShowGrants={() => onTab(AccessTab.Grants)} {...changed} />
        ) : tab === AccessTab.Grants ? (
          <GrantsTab grants={snapshot.grants} users={snapshot.users} readOnly={snapshot.readOnly} {...changed} />
        ) : (
          <ResourceTagsTab snapshot={snapshot} readOnly={snapshot.readOnly} {...changed} />
        )}
      </TabPanel>
    </div>
  );
}

function UsersTab({
  users,
  readOnly,
  onShowGrants,
  ...changed
}: { users: readonly AccessUser[]; readOnly: boolean; onShowGrants(): void } & Changed) {
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [defaultLevel, setDefaultLevel] = useState<LevelChoice>(NO_LEVEL);
  const [busy, setBusy] = useState(false);
  // The user whose name is being edited in place (double-click, or Rename).
  const [renaming, setRenaming] = useState<string>();
  const toggleDisabled = async (u: AccessUser) => {
    if (
      !u.disabled &&
      !(await confirmDialog({
        title: t('access.users.disableTitle', { user: u.name || u.id }),
        message: t('access.users.disableMessage'),
        confirm: t('access.users.disable'),
        danger: true,
      }))
    )
      return;
    done(await updateAccessUser(u.id, { disabled: !u.disabled }), changed);
  };
  const remove = async (u: AccessUser) => {
    if (
      await confirmDialog({
        title: t('access.users.deleteTitle', { user: u.name || u.id }),
        message: t('access.users.deleteMessage'),
        confirm: t('access.users.delete'),
        danger: true,
      })
    )
      done(await deleteAccessUser(u.id), changed);
  };
  /** A user's menu: rename, the id, the devices and grants, disable, delete. */
  const oneUserMenu = (u: AccessUser): MenuEntry[] => [
    { label: t('access.users.rename'), icon: <Pencil />, disabled: readOnly, run: () => setRenaming(u.id) },
    { label: t('access.users.copyId'), icon: <Copy />, run: () => void copyWithFeedback(u.id) },
    'sep',
    { label: t('access.users.showDevices'), run: () => useStore.getState().openSettings({ page: 'remote', row: 'devices' }) },
    { label: t('access.users.showGrants'), run: onShowGrants },
    'sep',
    { label: u.disabled ? t('access.users.enable') : t('access.users.disable'), disabled: readOnly, run: () => void toggleDisabled(u) },
    { label: t('access.users.delete'), icon: <Trash2 />, danger: true, disabled: readOnly, run: () => void remove(u) },
  ];
  const view = useTableView(
    'users',
    users,
    { key: 'name', dir: 'asc' },
    (u) => [u.name, u.id, levelLabel(u.defaultLevel), u.disabled ? t('access.users.disabled') : t('access.users.active')].join(' '),
    {
      name: (u) => u.name || u.id,
      level: (u) => levelRank(u.defaultLevel),
      status: (u) => (u.disabled ? 1 : 0),
    },
  );

  // Users selected together (table.tsx): disabled, enabled or deleted after
  // at most one question that names them.
  const shownKey = view.shown.map((u) => u.id).join('\n');
  const ids = useMemo(() => (shownKey ? shownKey.split('\n') : []), [shownKey]);
  const usersOf = (picked: readonly string[]) => view.shown.filter((u) => picked.includes(u.id));
  const sel = useSelection({
    ids,
    selectOnClick: true,
    onDelete: readOnly ? undefined : (picked) => void removeMany(usersOf(picked)),
    onRename: readOnly ? undefined : (id) => setRenaming(id),
  });
  const named = (list: readonly AccessUser[]) => namesOf(list.map((u) => u.name || u.id));
  // A user pointed at (showUser): found by its id, and selected.
  const shownUser = useUserShown((s) => s.id);
  const { setQuery } = view;
  const { set: setSel } = sel;
  useEffect(() => {
    if (!shownUser) return;
    useUserShown.setState({ id: undefined });
    setQuery(shownUser);
    setSel({ selection: [shownUser], cursor: shownUser, anchor: shownUser });
  }, [shownUser, setQuery, setSel]);

  const disableMany = async (list: AccessUser[]) => {
    const targets = list.filter((u) => !u.disabled);
    if (!targets.length) return;
    if (targets.length === 1) return toggleDisabled(targets[0]!);
    const n = targets.length;
    if (
      await confirmDialog({
        title: t('access.users.disableNTitle', { n }),
        message: t('access.users.disableNMessage', { n, names: named(targets) }),
        confirm: t('access.users.disableNConfirm', { n }),
        danger: true,
      })
    )
      await eachAccess(targets, (u) => updateAccessUser(u.id, { disabled: true }), changed);
  };
  // Enabling gives back what the users had: it asks nothing, as for one.
  const enableMany = (list: AccessUser[]) =>
    eachAccess(
      list.filter((u) => u.disabled),
      (u) => updateAccessUser(u.id, { disabled: false }),
      changed,
    );
  const removeMany = async (list: AccessUser[]) => {
    if (!list.length) return;
    if (list.length === 1) return remove(list[0]!);
    const n = list.length;
    if (
      await confirmDialog({
        title: t('access.users.deleteNTitle', { n }),
        message: t('access.users.deleteNMessage', { n, names: named(list) }),
        confirm: t('access.users.deleteNConfirm', { n }),
        danger: true,
      })
    ) {
      await eachAccess(list, (u) => deleteAccessUser(u.id), changed);
      sel.clear();
    }
  };
  // An action that applies to one of the users selected says so without a count.
  const disableLabel = (n: number) => (n === 1 ? t('access.users.disable') : t('access.users.disableN', { n }));
  const enableLabel = (n: number) => (n === 1 ? t('access.users.enable') : t('access.users.enableN', { n }));
  /** What acts on several users, counting those each applies to. */
  const manyActions = (list: AccessUser[]) => {
    const enabled = list.filter((u) => !u.disabled).length;
    const disabled = list.length - enabled;
    return { enabled, disabled };
  };
  /** A user's menu; on one of several selected, the menu of them all. */
  const userMenu = (u: AccessUser): MenuEntry[] => {
    const picked = sel.menu(u.id);
    if (picked.length < 2) return oneUserMenu(u);
    const list = usersOf(picked);
    const { enabled, disabled } = manyActions(list);
    const out: MenuEntry[] = [];
    if (enabled) out.push({ label: disableLabel(enabled), icon: <UserX />, disabled: readOnly, run: () => void disableMany(list) });
    if (disabled) out.push({ label: enableLabel(disabled), icon: <UserCheck />, disabled: readOnly, run: () => void enableMany(list) });
    out.push(
      {
        label: t('access.users.copyIdsN', { n: list.length }),
        icon: <Copy />,
        run: () => void copyWithFeedback(list.map((x) => x.id).join('\n')),
      },
      'sep',
      {
        label: t('access.users.deleteN', { n: list.length }),
        icon: <Trash2 />,
        danger: true,
        disabled: readOnly,
        run: () => void removeMany(list),
      },
    );
    return out;
  };
  const pickedUsers = usersOf(sel.selected);
  const pickedCounts = manyActions(pickedUsers);

  const onCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!id.trim()) return;
    setBusy(true);
    const res = await createAccessUser({
      id: id.trim(),
      name: name.trim() || undefined,
      defaultLevel: defaultLevel || null,
    });
    setBusy(false);
    if (done(res, changed)) {
      setId('');
      setName('');
      setDefaultLevel(NO_LEVEL);
    }
  };

  return (
    <>
      <form className="access-form" onSubmit={(e) => void onCreate(e)}>
        <div className="access-field">
          <label htmlFor="access-user-id">{t('access.users.id')}</label>
          <input
            id="access-user-id"
            value={id}
            placeholder={t('access.users.idPlaceholder')}
            disabled={readOnly || busy}
            onChange={(e) => setId(e.target.value)}
          />
        </div>
        <div className="access-field">
          <label htmlFor="access-user-name">{t('access.users.name')}</label>
          <input
            id="access-user-name"
            value={name}
            placeholder={t('access.users.namePlaceholder')}
            disabled={readOnly || busy}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div className="access-field" data-field="default-level">
          <span className="access-field-label">{t('access.users.defaultLevel')}</span>
          <Select<LevelChoice>
            items={defaultLevelItems()}
            value={defaultLevel}
            disabled={readOnly || busy}
            aria-label={t('access.users.defaultLevel')}
            onChange={setDefaultLevel}
          />
        </div>
        <button type="submit" className="sm" disabled={readOnly || busy || !id.trim()}>
          {t('access.users.add')}
        </button>
      </form>

      {users.length === 0 ? (
        <EmptyState>{t('access.users.empty')}</EmptyState>
      ) : (
        <>
          <TableFilter
            query={view.query}
            onQuery={view.setQuery}
            label={t('access.users.filter')}
            shown={view.shown.length}
            total={users.length}
          />
          {view.shown.length === 0 ? (
            <NoMatch query={view.query} />
          ) : (
            <SelectableTable
              sel={sel}
              actions={
                !readOnly && (
                  <>
                    {pickedCounts.enabled > 0 && (
                      <button type="button" className="sm" onClick={() => void disableMany(pickedUsers)}>
                        {disableLabel(pickedCounts.enabled)}
                      </button>
                    )}
                    {pickedCounts.disabled > 0 && (
                      <button type="button" className="sm" onClick={() => void enableMany(pickedUsers)}>
                        {enableLabel(pickedCounts.disabled)}
                      </button>
                    )}
                    <button type="button" className="sm danger" onClick={() => void removeMany(pickedUsers)}>
                      <Trash2 aria-hidden /> {t('access.users.deleteN', { n: pickedUsers.length })}
                    </button>
                  </>
                )
              }
            >
              <table className="access-table" data-table="users" role="grid" aria-multiselectable>
                <thead>
                  <tr>
                    <SortHeader column="name" label={t('access.users.user')} sort={view.sort} onSort={view.toggle} />
                    <SortHeader column="level" label={t('access.users.defaultLevel')} sort={view.sort} onSort={view.toggle} />
                    <SortHeader column="status" label={t('access.users.status')} sort={view.sort} onSort={view.toggle} />
                    <th>{t('access.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {view.shown.map((u) => (
                    <tr key={u.id} data-user-row={u.id} {...selectableRow(sel, u.id)} onContextMenu={(e) => openMenu(e, userMenu(u))}>
                      <td>
                        <div className="access-who">
                          {renaming === u.id ? (
                            <InlineRename
                              value={u.name || ''}
                              label={t('access.users.rename')}
                              placeholder={u.id}
                              unchanged="cancel"
                              maxLength={128}
                              commit={async (next) => {
                                const res = await updateAccessUser(u.id, { name: next });
                                if (!res.ok) throw new Error(accessErrorText(res.error));
                                changed.onChanged();
                              }}
                              onDone={() => setRenaming(undefined)}
                            />
                          ) : (
                            <span
                              className="access-who-name"
                              title={readOnly ? undefined : t('access.users.renameHint')}
                              onDoubleClick={() => !readOnly && setRenaming(u.id)}
                            >
                              {u.name || u.id}
                            </span>
                          )}
                          {u.name && u.name !== u.id && <span className="muted small remote-mono">{u.id}</span>}
                        </div>
                      </td>
                      <td>
                        <Select
                          items={defaultLevelItems()}
                          value={(u.defaultLevel ?? NO_LEVEL) as LevelChoice}
                          disabled={readOnly}
                          aria-label={t('access.users.defaultLevelOf', { user: u.name || u.id })}
                          onChange={(v) => void updateAccessUser(u.id, { defaultLevel: v || null }).then((r) => done(r, changed))}
                        />
                      </td>
                      <td>
                        <span className={`access-badge ${u.disabled ? 'level-disabled' : 'level-operate'}`}>
                          {u.disabled ? t('access.users.disabled') : t('access.users.active')}
                        </span>
                      </td>
                      <td>
                        <div className="access-actions">
                          <button
                            type="button"
                            className="sm"
                            data-action="toggle-disabled"
                            disabled={readOnly}
                            onClick={() => void toggleDisabled(u)}
                          >
                            {u.disabled ? t('access.users.enable') : t('access.users.disable')}
                          </button>
                          <button
                            type="button"
                            className="icon danger"
                            data-action="delete"
                            title={t('access.users.delete')}
                            aria-label={t('access.users.delete')}
                            disabled={readOnly}
                            onClick={() => void remove(u)}
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </SelectableTable>
          )}
        </>
      )}
    </>
  );
}

/** A grant's tag selector as its tags: `*` (every resource) as none. */
const selectorTags = (tag: string): string[] => (tag === '*' ? [] : tag.split(',').filter(Boolean));

/** Tags as a grant's selector: none (or `*` among them) is every resource. */
const selectorOf = (tags: readonly string[]): string => (tags.length === 0 || tags.includes('*') ? '*' : tags.join(','));

/** A selector's tags as chips in a table; every resource in words. */
function SelectorTags({ tag }: { tag: string }) {
  const tags = selectorTags(tag);
  return (
    <div className="access-tags-list" title={tag}>
      {tags.length === 0 ? (
        <span className="access-badge">{t('access.grants.everyResource')}</span>
      ) : (
        tags.map((x) => (
          <span key={x} className="access-badge tag">
            {x}
          </span>
        ))
      )}
    </div>
  );
}

function GrantsTab({
  grants,
  users,
  readOnly,
  ...changed
}: { grants: readonly AccessGrant[]; users: readonly AccessUser[]; readOnly: boolean } & Changed) {
  const [subject, setSubject] = useState<string>(EVERYONE);
  const chips = useChips();
  const [level, setLevel] = useState<Level>('view');
  const [busy, setBusy] = useState(false);
  // Every user, the users, and a subject only a grant names (a user deleted since).
  const subjects = useMemo<SelectItem[]>(() => {
    const known = new Set(users.map((u) => u.id));
    const orphans = [...new Set(grants.map((g) => g.subject))].filter((s) => s !== EVERYONE && !known.has(s));
    return [
      { value: EVERYONE, label: userName(EVERYONE, users), description: EVERYONE },
      ...userItems(users),
      ...orphans.map((s) => ({ value: s, label: s })),
    ];
  }, [users, grants]);
  const view = useTableView(
    'grants',
    grants,
    { key: 'subject', dir: 'asc' },
    (g) => [userName(g.subject, users), g.subject, g.tag, levelLabel(g.level)].join(' '),
    {
      // Every user first, then by name.
      subject: (g) => (g.subject === EVERYONE ? '' : userName(g.subject, users)),
      tag: (g) => g.tag,
      level: (g) => levelRank(g.level),
    },
  );

  // Grants selected together (table.tsx): deleted after one question that
  // names them.
  const keyOf = (g: AccessGrant) => `${g.subject}\0${g.tag}`;
  const shownKey = view.shown.map(keyOf).join('\n');
  const ids = useMemo(() => (shownKey ? shownKey.split('\n') : []), [shownKey]);
  const grantsOf = (picked: readonly string[]) => view.shown.filter((g) => picked.includes(keyOf(g)));
  const sel = useSelection({ ids, selectOnClick: true, onDelete: readOnly ? undefined : (picked) => void removeGrants(grantsOf(picked)) });
  /** Deletes grants after one question: what each subject loses. */
  const removeGrants = async (list: AccessGrant[]) => {
    if (!list.length) return;
    if (list.length === 1) {
      const g = list[0]!;
      if (
        await confirmDialog({
          title: t('access.grants.deleteTitle'),
          message: t('access.grants.deleteMessage', { subject: userName(g.subject, users), tag: g.tag, level: levelLabel(g.level) }),
          confirm: t('access.grants.delete'),
          danger: true,
        })
      )
        done(await deleteAccessGrant(g.subject, g.tag), changed);
      return;
    }
    const n = list.length;
    const names = namesOf(
      list.map((g) => t('access.grants.named', { subject: userName(g.subject, users), tag: g.tag, level: levelLabel(g.level) })),
      4,
    );
    if (
      await confirmDialog({
        title: t('access.grants.deleteNTitle', { n }),
        message: t('access.grants.deleteNMessage', { n, names }),
        confirm: t('access.grants.deleteNConfirm', { n }),
        danger: true,
      })
    ) {
      await eachAccess(list, (g) => deleteAccessGrant(g.subject, g.tag), changed);
      sel.clear();
    }
  };
  /** A grant's menu; on one of several selected, the menu of them all. */
  const grantMenu = (g: AccessGrant): MenuEntry[] => {
    const picked = sel.menu(keyOf(g));
    if (picked.length > 1) {
      const list = grantsOf(picked);
      return [
        {
          label: t('access.grants.deleteN', { n: list.length }),
          icon: <Trash2 />,
          danger: true,
          disabled: readOnly,
          run: () => void removeGrants(list),
        },
      ];
    }
    return [
      { label: t('access.grants.copyTag'), icon: <Copy />, run: () => void copyWithFeedback(g.tag) },
      'sep',
      { label: t('access.grants.delete'), icon: <Trash2 />, danger: true, disabled: readOnly, run: () => void removeGrants([g]) },
    ];
  };

  const onSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!subject) return;
    const tag = selectorOf(chips.all());
    setBusy(true);
    const res = await setAccessGrant({ subject, tag, level });
    setBusy(false);
    if (done(res, changed)) chips.reset();
  };

  return (
    <>
      <form className="access-form" onSubmit={(e) => void onSave(e)}>
        <div className="access-field" data-field="subject">
          <span className="access-field-label">{t('access.grants.subject')}</span>
          <Select
            items={subjects}
            value={subject}
            disabled={readOnly || busy}
            aria-label={t('access.grants.subject')}
            onChange={setSubject}
          />
        </div>
        <div className="access-field access-field-wide">
          <label htmlFor="access-grant-tag">{t('access.grants.tag')}</label>
          <TagChips
            id="access-grant-tag"
            chips={chips}
            label={t('access.grants.tag')}
            placeholder={t('access.grants.tagPlaceholder')}
            disabled={readOnly || busy}
          />
        </div>
        <div className="access-field" data-field="level">
          <span className="access-field-label">{t('access.grants.level')}</span>
          <Segmented<Level>
            size="sm"
            options={levelOptions}
            value={level}
            disabled={readOnly || busy}
            aria-label={t('access.grants.level')}
            onChange={setLevel}
          />
        </div>
        <button type="submit" className="sm" disabled={readOnly || busy || !subject}>
          {t('access.grants.save')}
        </button>
      </form>
      <p className="setting-desc">{t('access.grants.hint')}</p>

      {grants.length === 0 ? (
        <EmptyState>{t('access.grants.empty')}</EmptyState>
      ) : (
        <>
          <TableFilter
            query={view.query}
            onQuery={view.setQuery}
            label={t('access.grants.filter')}
            shown={view.shown.length}
            total={grants.length}
          />
          {view.shown.length === 0 ? (
            <NoMatch query={view.query} />
          ) : (
            <SelectableTable
              sel={sel}
              actions={
                !readOnly && (
                  <button type="button" className="sm danger" onClick={() => void removeGrants(grantsOf(sel.selected))}>
                    <Trash2 aria-hidden /> {t('access.grants.deleteN', { n: sel.count })}
                  </button>
                )
              }
            >
              <table className="access-table" data-table="grants" role="grid" aria-multiselectable>
                <thead>
                  <tr>
                    <SortHeader column="subject" label={t('access.grants.subject')} sort={view.sort} onSort={view.toggle} />
                    <SortHeader column="tag" label={t('access.grants.tag')} sort={view.sort} onSort={view.toggle} />
                    <SortHeader column="level" label={t('access.grants.level')} sort={view.sort} onSort={view.toggle} />
                    <th>{t('access.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {view.shown.map((g) => (
                    <tr
                      key={keyOf(g)}
                      data-grant-row={`${g.subject}:${g.tag}`}
                      {...selectableRow(sel, keyOf(g))}
                      onContextMenu={(e) => openMenu(e, grantMenu(g))}
                    >
                      <td>
                        <div className="access-who">
                          <span className="access-who-name">{userName(g.subject, users)}</span>
                          {userName(g.subject, users) !== g.subject && <span className="muted small remote-mono">{g.subject}</span>}
                        </div>
                      </td>
                      <td>
                        <SelectorTags tag={g.tag} />
                      </td>
                      <td>
                        <span className={`access-badge level-${g.level}`}>{levelLabel(g.level)}</span>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="icon danger"
                          data-action="delete"
                          title={t('access.grants.delete')}
                          aria-label={t('access.grants.delete')}
                          disabled={readOnly}
                          onClick={() => void removeGrants([g])}
                        >
                          <Trash2 size={14} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </SelectableTable>
          )}
        </>
      )}
    </>
  );
}

/** The resources of each kind as people know them: machines and plugins by
 * name, workspaces by title with their machine. */
function useResources(): Record<ResourceKind, SelectItem[]> {
  const order = useStore((s) => s.order);
  const machines = useStore((s) => s.machines);
  const plugins = usePluginList((s) => s.list);
  return useMemo(() => {
    const machineLabel = (id: string) => machines[id]?.label || id;
    return {
      machine: order.map((id) => ({ value: id, label: machineLabel(id), ...(machineLabel(id) !== id ? { description: id } : {}) })),
      workspace: order.flatMap((m) =>
        (terms.layout(m)?.workspaces ?? []).map((ws) => ({
          value: ws.id,
          label: workspaceTitle(ws) || ws.id,
          description: machineLabel(m),
          keywords: ws.id,
        })),
      ),
      plugin: plugins.map((p) => ({ value: p.id, label: t(p.title), description: p.id })),
    };
  }, [order, machines, plugins]);
}

function affectedGrantsForTags(grants: readonly AccessGrant[], removedTags: readonly string[]): AccessGrant[] {
  if (!removedTags.length) return [];
  const removed = new Set(removedTags);
  return grants.filter((g) => {
    if (g.tag === '*') return false;
    return g.tag
      .split(',')
      .map((x) => x.trim())
      .some((tok) => removed.has(tok));
  });
}

function ResourceTagsTab({ snapshot, readOnly, ...changed }: { snapshot: AccessAdminSnapshot; readOnly: boolean } & Changed) {
  const resources = useResources();
  const [kind, setKind] = useState<ResourceKind>('machine');
  // The resource chosen; until one is, the kind's first.
  const [chosen, setChosen] = useState<string>();
  const chips = useChips();
  const [busy, setBusy] = useState(false);

  // Each resource with its tags: every machine, and every resource a tag names.
  const rows = useMemo(() => {
    const map = new Map<string, { kind: ResourceKind; resourceId: string; tags: string[] }>();
    for (const r of resources.machine) map.set(`machine\0${r.value}`, { kind: 'machine', resourceId: r.value, tags: [] });
    for (const rt of snapshot.resourceTags) {
      const k = `${rt.kind}\0${rt.resourceId}`;
      const existing = map.get(k);
      if (existing) existing.tags.push(rt.tag);
      else map.set(k, { kind: rt.kind, resourceId: rt.resourceId, tags: [rt.tag] });
    }
    return [...map.values()];
  }, [snapshot.resourceTags, resources.machine]);
  const tagsOf = (k: ResourceKind, id: string | undefined) => rows.find((r) => r.kind === k && r.resourceId === id)?.tags ?? [];
  const resourceName = (k: ResourceKind, id: string) => resources[k].find((r) => r.value === id)?.label ?? id;

  // The resources of the kind chosen, with those only a tag names.
  const items = useMemo<SelectItem[]>(() => {
    const listed = resources[kind];
    const extra = rows.filter((r) => r.kind === kind && !listed.some((x) => x.value === r.resourceId));
    return [...listed, ...extra.map((r) => ({ value: r.resourceId, label: r.resourceId }))];
  }, [resources, kind, rows]);
  const resourceId = chosen ?? items[0]?.value;

  // The chips start as the resource's tags: saving sets them all.
  const shownTags = tagsOf(kind, resourceId).join('\0');
  useEffect(() => {
    chips.reset(shownTags ? shownTags.split('\0') : []);
    // chips is new each render; the resource and its saved tags decide.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, resourceId, shownTags]);

  const view = useTableView(
    'tags',
    rows,
    { key: 'resource', dir: 'asc' },
    (r) => [kindLabel(r.kind), resourceName(r.kind, r.resourceId), r.resourceId, ...r.tags].join(' '),
    {
      kind: (r) => RESOURCE_KINDS.indexOf(r.kind),
      resource: (r) => resourceName(r.kind, r.resourceId),
      tags: (r) => r.tags.join(','),
    },
  );

  const keyOf = (r: { kind: ResourceKind; resourceId: string }) => `${r.kind}\0${r.resourceId}`;
  const shownKey = view.shown.map(keyOf).join('\n');
  const ids = useMemo(() => (shownKey ? shownKey.split('\n') : []), [shownKey]);
  const rowsOf = (picked: readonly string[]) => view.shown.filter((r) => picked.includes(keyOf(r)));

  const clearRows = async (list: Array<{ kind: ResourceKind; resourceId: string; tags: string[] }>) => {
    const tagged = list.filter((r) => r.tags.length > 0);
    if (!tagged.length) return;
    const removed = [...new Set(tagged.flatMap((r) => r.tags))];
    const affected = affectedGrantsForTags(snapshot.grants, removed);
    if (affected.length > 0) {
      const ok = await confirmDialog({
        title: t('access.tags.dropConfirmTitle'),
        message: t('access.tags.dropConfirmMessage', { tags: removed.join(', '), n: affected.length }),
        confirm: t('access.tags.clear'),
        danger: true,
      });
      if (!ok) return;
    } else if (tagged.length > 1) {
      const names = namesOf(
        tagged.map((r) => resourceName(r.kind, r.resourceId)),
        4,
      );
      const ok = await confirmDialog({
        title: t('access.tags.clearNTitle', { n: tagged.length }),
        message: t('access.tags.clearNMessage', { n: tagged.length, names }),
        confirm: t('access.tags.clearNConfirm', { n: tagged.length }),
        danger: true,
      });
      if (!ok) return;
    }
    setBusy(true);
    try {
      if (tagged.length === 1) {
        const r = tagged[0]!;
        const prev = [...r.tags];
        const res = await deleteResourceTags(r.kind, r.resourceId);
        if (done(res, changed) && affected.length === 0) {
          undoToast(t('access.tags.clearedUndo', { resource: resourceName(r.kind, r.resourceId) }), async () => {
            done(await setResourceTags(r.kind, r.resourceId, prev), changed);
          });
        }
      } else {
        await eachAccess(tagged, (r) => deleteResourceTags(r.kind, r.resourceId), changed);
        sel.clear();
      }
    } finally {
      setBusy(false);
    }
  };

  const sel = useSelection({ ids, selectOnClick: true, onDelete: readOnly ? undefined : (picked) => void clearRows(rowsOf(picked)) });

  const rowMenu = (r: { kind: ResourceKind; resourceId: string; tags: string[] }): MenuEntry[] => {
    const picked = sel.menu(keyOf(r));
    if (picked.length > 1) {
      const tagged = rowsOf(picked).filter((x) => x.tags.length > 0);
      return [
        {
          label: t('access.tags.clearN', { n: tagged.length }),
          icon: <Trash2 />,
          danger: true,
          disabled: readOnly || tagged.length === 0,
          run: () => void clearRows(tagged),
        },
      ];
    }
    return [
      {
        label: t('access.tags.edit', { resource: resourceName(r.kind, r.resourceId) }),
        icon: <Pencil />,
        disabled: readOnly,
        run: () => {
          setKind(r.kind);
          setChosen(r.resourceId);
          document.getElementById('access-tag-list')?.focus();
        },
      },
      { label: t('access.tags.copyId'), icon: <Copy />, run: () => void copyWithFeedback(r.resourceId) },
      'sep',
      {
        label: t('access.tags.clear'),
        icon: <Trash2 />,
        danger: true,
        disabled: readOnly || r.tags.length === 0,
        run: () => void clearRows([r]),
      },
    ];
  };

  const chooseKind = (k: ResourceKind) => {
    setKind(k);
    setChosen(undefined);
  };

  const onSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!resourceId) return;
    const before = tagsOf(kind, resourceId);
    const next = chips.all();
    const removed = before.filter((x) => !next.includes(x));
    const affected = affectedGrantsForTags(snapshot.grants, removed);
    if (affected.length > 0) {
      const ok = await confirmDialog({
        title: t('access.tags.dropConfirmTitle'),
        message: t('access.tags.dropConfirmMessage', { tags: removed.join(', '), n: affected.length }),
        confirm: t('access.tags.save'),
        danger: true,
      });
      if (!ok) return;
    }
    setBusy(true);
    const res = await setResourceTags(kind, resourceId, next);
    setBusy(false);
    done(res, changed);
  };

  const selectedTagged = rowsOf(sel.selected).filter((r) => r.tags.length > 0);

  return (
    <>
      <form className="access-form" onSubmit={(e) => void onSave(e)}>
        <div className="access-field" data-field="kind">
          <span className="access-field-label">{t('access.tags.kind')}</span>
          <Segmented
            size="sm"
            options={RESOURCE_KINDS.map((k) => ({ value: k, label: kindLabel(k) }))}
            value={kind}
            disabled={readOnly || busy}
            aria-label={t('access.tags.kind')}
            onChange={chooseKind}
          />
        </div>
        <div className="access-field" data-field="resource">
          <span className="access-field-label">{t('access.tags.resource')}</span>
          <Select
            items={items}
            value={resourceId}
            disabled={readOnly || busy || items.length === 0}
            placeholder={items.length ? t('access.tags.choose') : t('access.tags.noResources')}
            aria-label={t('access.tags.resource')}
            onChange={setChosen}
          />
        </div>
        <div className="access-field access-field-wide">
          <label htmlFor="access-tag-list">{t('access.tags.tags')}</label>
          <TagChips
            id="access-tag-list"
            chips={chips}
            label={t('access.tags.tags')}
            placeholder={t('access.tags.tagsPlaceholder')}
            disabled={readOnly || busy || !resourceId}
          />
        </div>
        <button type="submit" className="sm" disabled={readOnly || busy || !resourceId}>
          {t('access.tags.save')}
        </button>
      </form>

      {rows.length === 0 ? (
        <EmptyState>{t('access.tags.empty')}</EmptyState>
      ) : (
        <>
          <TableFilter
            query={view.query}
            onQuery={view.setQuery}
            label={t('access.tags.filter')}
            shown={view.shown.length}
            total={rows.length}
          />
          {view.shown.length === 0 ? (
            <NoMatch query={view.query} />
          ) : (
            <SelectableTable
              sel={sel}
              actions={
                !readOnly &&
                selectedTagged.length > 0 && (
                  <button type="button" className="sm danger" disabled={busy} onClick={() => void clearRows(selectedTagged)}>
                    <Trash2 aria-hidden /> {t('access.tags.clearN', { n: selectedTagged.length })}
                  </button>
                )
              }
            >
              <table className="access-table" data-table="tags" role="grid" aria-multiselectable>
                <thead>
                  <tr>
                    <SortHeader column="kind" label={t('access.tags.kind')} sort={view.sort} onSort={view.toggle} />
                    <SortHeader column="resource" label={t('access.tags.resource')} sort={view.sort} onSort={view.toggle} />
                    <SortHeader column="tags" label={t('access.tags.tags')} sort={view.sort} onSort={view.toggle} />
                    <th>{t('access.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {view.shown.map((row) => (
                    <tr
                      key={keyOf(row)}
                      data-resource-tag-row={`${row.kind}:${row.resourceId}`}
                      {...selectableRow(sel, keyOf(row))}
                      onContextMenu={(e) => openMenu(e, rowMenu(row))}
                    >
                      <td>{kindLabel(row.kind)}</td>
                      <td>
                        <div className="access-who">
                          <span className="access-who-name">{resourceName(row.kind, row.resourceId)}</span>
                          {resourceName(row.kind, row.resourceId) !== row.resourceId && (
                            <span className="muted small remote-mono">{row.resourceId}</span>
                          )}
                        </div>
                      </td>
                      <td>
                        <div className="access-tags-list">
                          {row.tags.length === 0 ? (
                            <span className="muted">{t('access.tags.none')}</span>
                          ) : (
                            row.tags.map((tag) => (
                              <span key={tag} className="access-badge tag">
                                {tag}
                              </span>
                            ))
                          )}
                        </div>
                      </td>
                      <td>
                        <div className="access-row-actions">
                          <button
                            type="button"
                            className="icon"
                            data-action="edit"
                            title={t('access.tags.edit', { resource: resourceName(row.kind, row.resourceId) })}
                            aria-label={t('access.tags.edit', { resource: resourceName(row.kind, row.resourceId) })}
                            disabled={readOnly}
                            onClick={() => {
                              setKind(row.kind);
                              setChosen(row.resourceId);
                              document.getElementById('access-tag-list')?.focus();
                            }}
                          >
                            <Pencil size={14} />
                          </button>
                          <button
                            type="button"
                            className="icon danger"
                            data-action="clear"
                            title={t('access.tags.clear')}
                            aria-label={t('access.tags.clear')}
                            disabled={readOnly || busy || row.tags.length === 0}
                            onClick={() => void clearRows([row])}
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </SelectableTable>
          )}
        </>
      )}
    </>
  );
}
