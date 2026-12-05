// Settings › Remote Access › Users & Access (docs/features/08): the
// caller's own access, then the users (access_users), the tag-based grants
// (access_grants) and the resources' tags, each changed at once. Pickers
// name users, machines, workspaces and plugins as people know them (the id
// beside), each table filters and sorts by its columns, and tags are typed
// as chips.
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Pencil, Trash2 } from 'lucide-react';
import type { Level, ResourceKind } from '../../access';
import {
  accessErrorText,
  createAccessUser,
  deleteAccessGrant,
  deleteAccessUser,
  setAccessGrant,
  setResourceTags,
  updateAccessUser,
  type AccessAdminSnapshot,
  type AccessGrant,
  type AccessUser,
} from '../../accessApi';
import { t, type MessageKey } from '../../i18n';
import { confirmDialog } from '../../dialog';
import { usePluginList } from '../../plugins/registry';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import { workspaceTitle } from '../../term/layout';
import { EmptyState, Segmented, Select, TabPanel, Tabs, type SelectItem } from '../../ui';
import { AccessSummary } from './AccessSummary';
import { EVERYONE, LEVELS, levelLabel, levelRank, userItems, userName } from './labels';
import { NoMatch, SortHeader, TableFilter, useTableView } from './table';
import { TagChips, useChips } from './TagChips';

/** The sub-tabs of Users & Access. */
export const AccessTab = { Users: 'users', Grants: 'grants', Tags: 'tags' } as const;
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
          <UsersTab users={snapshot.users} readOnly={snapshot.readOnly} {...changed} />
        ) : tab === AccessTab.Grants ? (
          <GrantsTab grants={snapshot.grants} users={snapshot.users} readOnly={snapshot.readOnly} {...changed} />
        ) : (
          <ResourceTagsTab snapshot={snapshot} readOnly={snapshot.readOnly} {...changed} />
        )}
      </TabPanel>
    </div>
  );
}

function UsersTab({ users, readOnly, ...changed }: { users: readonly AccessUser[]; readOnly: boolean } & Changed) {
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [defaultLevel, setDefaultLevel] = useState<LevelChoice>(NO_LEVEL);
  const [busy, setBusy] = useState(false);
  const view = useTableView(
    users,
    { key: 'name', dir: 'asc' },
    (u) => [u.name, u.id, levelLabel(u.defaultLevel), u.disabled ? t('access.users.disabled') : t('access.users.active')].join(' '),
    {
      name: (u) => u.name || u.id,
      level: (u) => levelRank(u.defaultLevel),
      status: (u) => (u.disabled ? 1 : 0),
    },
  );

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
            <table className="access-table" data-table="users">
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
                  <tr key={u.id} data-user-row={u.id}>
                    <td>
                      <div className="access-who">
                        <span className="access-who-name">{u.name || u.id}</span>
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
                          onClick={async () => {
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
                          }}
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
                          onClick={async () => {
                            if (
                              await confirmDialog({
                                title: t('access.users.deleteTitle', { user: u.name || u.id }),
                                message: t('access.users.deleteMessage'),
                                confirm: t('access.users.delete'),
                                danger: true,
                              })
                            )
                              done(await deleteAccessUser(u.id), changed);
                          }}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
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
            <table className="access-table" data-table="grants">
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
                  <tr key={`${g.subject}\0${g.tag}`} data-grant-row={`${g.subject}:${g.tag}`}>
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
                        onClick={async () => {
                          if (
                            await confirmDialog({
                              title: t('access.grants.deleteTitle'),
                              message: t('access.grants.deleteMessage', {
                                subject: userName(g.subject, users),
                                tag: g.tag,
                                level: levelLabel(g.level),
                              }),
                              confirm: t('access.grants.delete'),
                              danger: true,
                            })
                          )
                            done(await deleteAccessGrant(g.subject, g.tag), changed);
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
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
    rows,
    { key: 'resource', dir: 'asc' },
    (r) => [kindLabel(r.kind), resourceName(r.kind, r.resourceId), r.resourceId, ...r.tags].join(' '),
    {
      kind: (r) => RESOURCE_KINDS.indexOf(r.kind),
      resource: (r) => resourceName(r.kind, r.resourceId),
      tags: (r) => r.tags.join(','),
    },
  );

  const chooseKind = (k: ResourceKind) => {
    setKind(k);
    setChosen(undefined);
  };

  const onSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!resourceId) return;
    setBusy(true);
    const res = await setResourceTags(kind, resourceId, chips.all());
    setBusy(false);
    done(res, changed);
  };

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
            <table className="access-table" data-table="tags">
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
                  <tr key={`${row.kind}\0${row.resourceId}`} data-resource-tag-row={`${row.kind}:${row.resourceId}`}>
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
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </>
  );
}
