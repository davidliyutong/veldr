// Settings › Remote Access › Users & Access (docs/features/08): the
// caller's own access, then the users (access_users), the tag-based grants
// (access_grants) and the resources' tags, each changed at once. Pickers
// name users, machines, workspaces and plugins as people know them (the id
// beside), each table is the kit's Table (table.tsx: filter, sort, rows
// selected together, a row's menu and the empty space's), and tags are
// typed as chips.
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { create } from 'zustand';
import { Copy, Pencil, Plus, RefreshCw, Trash2, UserCheck, UserX } from 'lucide-react';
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
import type { MenuEntry } from '../../contextMenu';
import { confirmDialog } from '../../dialog';
import { usePluginList } from '../../plugins/registry';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import { workspaceTitle } from '../../workbench/layout';
import {
  copyWithFeedback,
  EmptyState,
  InlineRename,
  Segmented,
  Select,
  TabPanel,
  Tabs,
  Tooltip,
  undoToast,
  type CollectionTargets,
  type DisabledReason,
  type SelectionStore,
  type SelectItem,
} from '../../ui';
import { AccessSummary } from './AccessSummary';
import { EVERYONE, LEVELS, levelLabel, levelRank, userItems, userName } from './labels';
import { AccessTable, eachAccess, namesOf, TableButton, useTableView } from './table';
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

/** Why nothing can be changed: the access database is read only. */
const readOnlyReason = (readOnly: boolean): DisabledReason | undefined => (readOnly ? { text: t('access.readOnlyDb') } : undefined);

/** A menu item's state while reason says it cannot run. */
const offIf = (reason: DisabledReason | undefined) => ({ disabled: !!reason, disabledReason: reason });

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
  // The user whose name is being edited in place (double-click, F2 or Rename).
  const [renaming, setRenaming] = useState<string>();
  const reason = readOnlyReason(readOnly);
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

  // The selection is kept here, so that a user pointed at (showUser) is
  // found by its id and selected.
  const [selection, setSelection] = useState<SelectionStore['value']>({ selection: [] });
  const store = useMemo<SelectionStore>(() => ({ value: selection, set: setSelection }), [selection]);
  const named = (list: readonly AccessUser[]) => namesOf(list.map((u) => u.name || u.id));
  const shownUser = useUserShown((s) => s.id);
  const { setQuery } = view;
  useEffect(() => {
    if (!shownUser) return;
    useUserShown.setState({ id: undefined });
    setQuery(shownUser);
    setSelection({ selection: [shownUser], cursor: shownUser, anchor: shownUser });
  }, [shownUser, setQuery]);

  const disableMany = async (list: readonly AccessUser[]) => {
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
  const enableMany = (list: readonly AccessUser[]) =>
    eachAccess(
      list.filter((u) => u.disabled),
      (u) => updateAccessUser(u.id, { disabled: false }),
      changed,
    );
  const removeMany = async (list: readonly AccessUser[]) => {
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
      setSelection({ selection: [] });
    }
  };
  // An action that applies to one of the users selected says so without a count.
  const disableLabel = (n: number) => (n === 1 ? t('access.users.disable') : t('access.users.disableN', { n }));
  const enableLabel = (n: number) => (n === 1 ? t('access.users.enable') : t('access.users.enableN', { n }));
  /** What acts on several users, counting those each applies to. */
  const counts = (list: readonly AccessUser[]) => {
    const enabled = list.filter((u) => !u.disabled).length;
    return { enabled, disabled: list.length - enabled };
  };
  /** A user's menu: rename, the id, the devices and grants, disable, delete;
   * on one of several selected, the menu of them all. */
  const userMenu = ({ items: list }: CollectionTargets<AccessUser>): MenuEntry[] => {
    const off = { disabled: !!reason, disabledReason: reason };
    if (list.length === 1) {
      const u = list[0]!;
      return [
        { label: t('access.users.rename'), icon: <Pencil />, ...off, run: () => setRenaming(u.id) },
        { label: t('access.users.copyId'), icon: <Copy />, run: () => void copyWithFeedback(u.id) },
        'sep',
        { label: t('access.users.showDevices'), run: () => useStore.getState().openSettings({ page: 'remote', row: 'devices' }) },
        { label: t('access.users.showGrants'), run: onShowGrants },
        'sep',
        {
          label: u.disabled ? t('access.users.enable') : t('access.users.disable'),
          icon: u.disabled ? <UserCheck /> : <UserX />,
          ...off,
          run: () => void toggleDisabled(u),
        },
        { label: t('access.users.delete'), icon: <Trash2 />, danger: true, ...off, run: () => void remove(u) },
      ];
    }
    const { enabled, disabled } = counts(list);
    const out: MenuEntry[] = [];
    if (enabled) out.push({ label: disableLabel(enabled), icon: <UserX />, ...off, run: () => void disableMany(list) });
    if (disabled) out.push({ label: enableLabel(disabled), icon: <UserCheck />, ...off, run: () => void enableMany(list) });
    out.push(
      {
        label: t('access.users.copyIdsN', { n: list.length }),
        icon: <Copy />,
        run: () => void copyWithFeedback(list.map((x) => x.id).join('\n')),
      },
      'sep',
      { label: t('access.users.deleteN', { n: list.length }), icon: <Trash2 />, danger: true, ...off, run: () => void removeMany(list) },
    );
    return out;
  };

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
            disabled={busy}
            disabledReason={reason}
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
        <AccessTable<AccessUser, 'name' | 'level' | 'status'>
          id="users"
          label={t('access.tab.users')}
          view={view}
          filterLabel={t('access.users.filter')}
          selection={store}
          getKey={(u) => u.id}
          textValue={(u) => u.name || u.id}
          onRename={readOnly ? undefined : (key) => setRenaming(key)}
          onDelete={readOnly ? undefined : ({ items }) => void removeMany(items)}
          rowMenu={userMenu}
          blankMenu={() => [
            {
              label: t('access.users.add'),
              icon: <Plus />,
              ...offIf(reason),
              run: () => document.getElementById('access-user-id')?.focus(),
            },
            'sep',
            { label: t('ui.refresh'), icon: <RefreshCw />, run: changed.onChanged },
          ]}
          batchActions={({ items }) => {
            const { enabled, disabled } = counts(items);
            return (
              <>
                {enabled > 0 && <TableButton label={disableLabel(enabled)} reason={reason} onPress={() => void disableMany(items)} />}
                {disabled > 0 && <TableButton label={enableLabel(disabled)} reason={reason} onPress={() => void enableMany(items)} />}
                <TableButton
                  danger
                  icon={<Trash2 aria-hidden />}
                  label={items.length > 1 ? t('access.users.deleteN', { n: items.length }) : t('access.users.delete')}
                  reason={reason}
                  onPress={() => void removeMany(items)}
                />
              </>
            );
          }}
          columns={[
            {
              key: 'name',
              header: t('access.users.user'),
              sortable: true,
              width: 'minmax(0, 2fr)',
              cell: (u) => (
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
                    <span className="access-who-name" onDoubleClick={() => !readOnly && setRenaming(u.id)}>
                      {u.name || u.id}
                    </span>
                  )}
                  {u.name && u.name !== u.id && <span className="muted small remote-mono">{u.id}</span>}
                </div>
              ),
            },
            {
              key: 'level',
              header: t('access.users.defaultLevel'),
              sortable: true,
              width: 'minmax(0, 1.2fr)',
              cell: (u) => (
                <Select
                  items={defaultLevelItems()}
                  value={(u.defaultLevel ?? NO_LEVEL) as LevelChoice}
                  disabledReason={reason}
                  aria-label={t('access.users.defaultLevelOf', { user: u.name || u.id })}
                  onChange={(v) => void updateAccessUser(u.id, { defaultLevel: v || null }).then((r) => done(r, changed))}
                />
              ),
            },
            {
              key: 'status',
              header: t('access.users.status'),
              sortable: true,
              width: 'minmax(0, 0.8fr)',
              cell: (u) => (
                <span className={`access-badge ${u.disabled ? 'level-disabled' : 'level-operate'}`}>
                  {u.disabled ? t('access.users.disabled') : t('access.users.active')}
                </span>
              ),
            },
          ]}
        />
      )}
    </>
  );
}

/** A grant's tag selector as its tags: `*` (every resource) as none. */
const selectorTags = (tag: string): string[] => (tag === '*' ? [] : tag.split(',').filter(Boolean));

/** Tags as a grant's selector: none (or `*` among them) is every resource. */
const selectorOf = (tags: readonly string[]): string => (tags.length === 0 || tags.includes('*') ? '*' : tags.join(','));

/** A selector's tags as chips on one line, all of them in its hint; every
 * resource in words. */
function SelectorTags({ tag }: { tag: string }) {
  const tags = selectorTags(tag);
  return (
    <Tooltip content={tags.length ? tags.join(', ') : undefined}>
      <div className="access-tags-list">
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
    </Tooltip>
  );
}

/** A grant's row key: its subject and its selector. */
const grantKey = (g: AccessGrant) => JSON.stringify([g.subject, g.tag]);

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
  const reason = readOnlyReason(readOnly);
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

  /** Deletes grants after one question: what each subject loses. */
  const removeGrants = async (list: readonly AccessGrant[]) => {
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
    )
      await eachAccess(list, (g) => deleteAccessGrant(g.subject, g.tag), changed);
  };
  /** A grant's menu; on one of several selected, the menu of them all. */
  const grantMenu = ({ items: list }: CollectionTargets<AccessGrant>): MenuEntry[] => {
    const off = { disabled: !!reason, disabledReason: reason };
    if (list.length > 1)
      return [
        {
          label: t('access.grants.deleteN', { n: list.length }),
          icon: <Trash2 />,
          danger: true,
          ...off,
          run: () => void removeGrants(list),
        },
      ];
    const g = list[0]!;
    return [
      { label: t('access.grants.copyTag'), icon: <Copy />, run: () => void copyWithFeedback(g.tag) },
      'sep',
      { label: t('access.grants.delete'), icon: <Trash2 />, danger: true, ...off, run: () => void removeGrants([g]) },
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
            disabled={busy}
            disabledReason={reason}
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
        <AccessTable<AccessGrant, 'subject' | 'tag' | 'level'>
          id="grants"
          label={t('access.tab.grants')}
          view={view}
          filterLabel={t('access.grants.filter')}
          getKey={grantKey}
          textValue={(g) => userName(g.subject, users)}
          onDelete={readOnly ? undefined : ({ items }) => void removeGrants(items)}
          rowMenu={grantMenu}
          blankMenu={() => [{ label: t('ui.refresh'), icon: <RefreshCw />, run: changed.onChanged }]}
          batchActions={({ items }) => (
            <TableButton
              danger
              icon={<Trash2 aria-hidden />}
              label={items.length > 1 ? t('access.grants.deleteN', { n: items.length }) : t('access.grants.delete')}
              reason={reason}
              onPress={() => void removeGrants(items)}
            />
          )}
          columns={[
            {
              key: 'subject',
              header: t('access.grants.subject'),
              sortable: true,
              width: 'minmax(0, 1.5fr)',
              cell: (g) => (
                <div className="access-who">
                  <span className="access-who-name">{userName(g.subject, users)}</span>
                  {userName(g.subject, users) !== g.subject && <span className="muted small remote-mono">{g.subject}</span>}
                </div>
              ),
            },
            {
              key: 'tag',
              header: t('access.grants.tag'),
              sortable: true,
              width: 'minmax(0, 2fr)',
              cell: (g) => <SelectorTags tag={g.tag} />,
            },
            {
              key: 'level',
              header: t('access.grants.level'),
              sortable: true,
              width: 'minmax(0, 0.8fr)',
              cell: (g) => <span className={`access-badge level-${g.level}`}>{levelLabel(g.level)}</span>,
            },
          ]}
        />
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

/** A resource with its tags, as the Resource Tags table lists it. */
interface TaggedResource {
  kind: ResourceKind;
  resourceId: string;
  tags: string[];
}

/** A resource's row key: its kind and id (a kind has no colon). */
const resourceKey = (r: { kind: ResourceKind; resourceId: string }) => `${r.kind}:${r.resourceId}`;

function ResourceTagsTab({ snapshot, readOnly, ...changed }: { snapshot: AccessAdminSnapshot; readOnly: boolean } & Changed) {
  const resources = useResources();
  const [kind, setKind] = useState<ResourceKind>('machine');
  // The resource chosen; until one is, the kind's first.
  const [chosen, setChosen] = useState<string>();
  const chips = useChips();
  const [busy, setBusy] = useState(false);
  const reason = readOnlyReason(readOnly);

  // Each resource with its tags: every machine, and every resource a tag names.
  const rows = useMemo(() => {
    const map = new Map<string, TaggedResource>();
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

  const clearRows = async (list: readonly TaggedResource[]) => {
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
      }
    } finally {
      setBusy(false);
    }
  };

  /** Puts a resource's tags in the form above, to change them. */
  const edit = (r: TaggedResource) => {
    setKind(r.kind);
    setChosen(r.resourceId);
    document.getElementById('access-tag-list')?.focus();
  };

  const changeWhy = reason ?? (busy ? ('running' as const) : undefined);
  const rowMenu = ({ items: list }: CollectionTargets<TaggedResource>): MenuEntry[] => {
    if (list.length > 1) {
      const tagged = list.filter((x) => x.tags.length > 0);
      const why = changeWhy ?? (tagged.length ? undefined : { text: t('access.tags.none') });
      return [
        {
          label: t('access.tags.clearN', { n: tagged.length }),
          icon: <Trash2 />,
          danger: true,
          disabled: !!why,
          disabledReason: why,
          run: () => void clearRows(tagged),
        },
      ];
    }
    const r = list[0]!;
    const clearWhy = changeWhy ?? (r.tags.length ? undefined : { text: t('access.tags.none') });
    return [
      {
        label: t('access.tags.edit', { resource: resourceName(r.kind, r.resourceId) }),
        icon: <Pencil />,
        disabled: !!reason,
        disabledReason: reason,
        run: () => edit(r),
      },
      { label: t('access.tags.copyId'), icon: <Copy />, run: () => void copyWithFeedback(r.resourceId) },
      'sep',
      {
        label: t('access.tags.clear'),
        icon: <Trash2 />,
        danger: true,
        disabled: !!clearWhy,
        disabledReason: clearWhy,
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

  return (
    <>
      <form className="access-form" onSubmit={(e) => void onSave(e)}>
        <div className="access-field" data-field="kind">
          <span className="access-field-label">{t('access.tags.kind')}</span>
          {/* The kinds of resources grow with the features: a dropdown
              (docs/features/52-ui-components.md#choosing-a-control). */}
          <Select<ResourceKind>
            items={RESOURCE_KINDS.map((k) => ({ value: k, label: kindLabel(k) }))}
            value={kind}
            disabled={busy}
            disabledReason={reason}
            aria-label={t('access.tags.kind')}
            onChange={chooseKind}
          />
        </div>
        <div className="access-field" data-field="resource">
          <span className="access-field-label">{t('access.tags.resource')}</span>
          <Select
            items={items}
            value={resourceId}
            disabled={busy || items.length === 0}
            disabledReason={reason}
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
        <AccessTable<TaggedResource, 'kind' | 'resource' | 'tags'>
          id="tags"
          label={t('access.tab.tags')}
          view={view}
          filterLabel={t('access.tags.filter')}
          getKey={resourceKey}
          textValue={(r) => resourceName(r.kind, r.resourceId)}
          onDelete={readOnly ? undefined : ({ items: list }) => void clearRows(list)}
          rowMenu={rowMenu}
          blankMenu={() => [{ label: t('ui.refresh'), icon: <RefreshCw />, run: changed.onChanged }]}
          batchActions={({ items: list }) => {
            const tagged = list.filter((r) => r.tags.length > 0);
            return (
              tagged.length > 0 && (
                <TableButton
                  danger
                  icon={<Trash2 aria-hidden />}
                  label={t('access.tags.clearN', { n: tagged.length })}
                  reason={changeWhy}
                  onPress={() => void clearRows(tagged)}
                />
              )
            );
          }}
          columns={[
            { key: 'kind', header: t('access.tags.kind'), sortable: true, width: 'minmax(0, 0.8fr)', cell: (r) => kindLabel(r.kind) },
            {
              key: 'resource',
              header: t('access.tags.resource'),
              sortable: true,
              width: 'minmax(0, 1.5fr)',
              cell: (r) => (
                <div className="access-who">
                  <span className="access-who-name">{resourceName(r.kind, r.resourceId)}</span>
                  {resourceName(r.kind, r.resourceId) !== r.resourceId && <span className="muted small remote-mono">{r.resourceId}</span>}
                </div>
              ),
            },
            {
              key: 'tags',
              header: t('access.tags.tags'),
              sortable: true,
              width: 'minmax(0, 2fr)',
              cell: (r) =>
                r.tags.length === 0 ? (
                  <span className="muted">{t('access.tags.none')}</span>
                ) : (
                  <Tooltip content={r.tags.join(', ')}>
                    <div className="access-tags-list">
                      {r.tags.map((tag) => (
                        <span key={tag} className="access-badge tag">
                          {tag}
                        </span>
                      ))}
                    </div>
                  </Tooltip>
                ),
            },
          ]}
        />
      )}
    </>
  );
}
