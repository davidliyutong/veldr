// Settings › Remote Access › Users & Access (docs/features/08): the
// caller's own access, then the users (access_users), the tag-based grants
// (access_grants) and the resources' tags, each changed at once.
import { useMemo, useState, type FormEvent } from 'react';
import { Trash2 } from 'lucide-react';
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
import { useStore } from '../../state/store';
import { AccessSummary } from './AccessSummary';
import { levelLabel } from './labels';

/** The sub-tabs of Users & Access. */
export const AccessTab = { Users: 'users', Grants: 'grants', Tags: 'tags' } as const;
export type AccessTab = (typeof AccessTab)[keyof typeof AccessTab];
export const ACCESS_TABS: readonly AccessTab[] = [AccessTab.Users, AccessTab.Grants, AccessTab.Tags];

const LEVELS: readonly Level[] = ['view', 'operate', 'admin'];
const RESOURCE_KINDS: readonly ResourceKind[] = ['machine', 'workspace', 'plugin'];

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
  const order = useStore((s) => s.order);
  return (
    <div className="remote-tab">
      <AccessSummary />
      <p className="setting-desc">{t('access.intro')}</p>
      <div className="segmented sm access-tabs" role="tablist" aria-label={t('remote.tab.access')}>
        {ACCESS_TABS.map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            data-tab={id}
            aria-selected={tab === id}
            className={tab === id ? 'on' : ''}
            onClick={() => onTab(id)}
          >
            {t(`access.tab.${id}` as MessageKey)}
          </button>
        ))}
      </div>
      {snapshot?.readOnly && <p className="settings-note">{t('access.readOnlyDb')}</p>}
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
        <ResourceTagsTab snapshot={snapshot} machineIds={order} readOnly={snapshot.readOnly} {...changed} />
      )}
    </div>
  );
}

function LevelOptions() {
  return LEVELS.map((l) => (
    <option key={l} value={l}>
      {levelLabel(l)}
    </option>
  ));
}

function UsersTab({ users, readOnly, ...changed }: { users: readonly AccessUser[]; readOnly: boolean } & Changed) {
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [defaultLevel, setDefaultLevel] = useState('');
  const [busy, setBusy] = useState(false);

  const onCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!id.trim()) return;
    setBusy(true);
    const res = await createAccessUser({
      id: id.trim(),
      name: name.trim() || undefined,
      defaultLevel: defaultLevel ? (defaultLevel as Level) : null,
    });
    setBusy(false);
    if (done(res, changed)) {
      setId('');
      setName('');
      setDefaultLevel('');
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
        <div className="access-field">
          <label htmlFor="access-user-level">{t('access.users.defaultLevel')}</label>
          <select id="access-user-level" value={defaultLevel} disabled={readOnly || busy} onChange={(e) => setDefaultLevel(e.target.value)}>
            <option value="">{t('access.level.none')}</option>
            <LevelOptions />
          </select>
        </div>
        <button type="submit" className="sm" disabled={readOnly || busy || !id.trim()}>
          {t('access.users.add')}
        </button>
      </form>

      {users.length === 0 ? (
        <p className="muted small">{t('access.users.empty')}</p>
      ) : (
        <table className="access-table">
          <thead>
            <tr>
              <th>{t('access.users.id')}</th>
              <th>{t('access.users.name')}</th>
              <th>{t('access.users.defaultLevel')}</th>
              <th>{t('access.users.status')}</th>
              <th>{t('access.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id} data-user-row={u.id}>
                <td className="remote-mono">{u.id}</td>
                <td>{u.name}</td>
                <td>
                  <select
                    aria-label={t('access.users.defaultLevel')}
                    value={u.defaultLevel ?? ''}
                    disabled={readOnly}
                    onChange={(e) =>
                      void updateAccessUser(u.id, { defaultLevel: e.target.value ? (e.target.value as Level) : null }).then((r) =>
                        done(r, changed),
                      )
                    }
                  >
                    <option value="">{t('access.level.none')}</option>
                    <LevelOptions />
                  </select>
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
                      disabled={readOnly}
                      onClick={() => void updateAccessUser(u.id, { disabled: !u.disabled }).then((r) => done(r, changed))}
                    >
                      {u.disabled ? t('access.users.enable') : t('access.users.disable')}
                    </button>
                    <button
                      type="button"
                      className="icon"
                      title={t('access.users.delete')}
                      aria-label={t('access.users.delete')}
                      disabled={readOnly}
                      onClick={() => void deleteAccessUser(u.id).then((r) => done(r, changed))}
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
  );
}

function GrantsTab({
  grants,
  users,
  readOnly,
  ...changed
}: { grants: readonly AccessGrant[]; users: readonly AccessUser[]; readOnly: boolean } & Changed) {
  const [subject, setSubject] = useState('*');
  const [tag, setTag] = useState('*');
  const [level, setLevel] = useState<Level>('view');
  const [busy, setBusy] = useState(false);

  const onSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!subject.trim() || !tag.trim()) return;
    setBusy(true);
    const res = await setAccessGrant({ subject: subject.trim(), tag: tag.trim(), level });
    setBusy(false);
    done(res, changed);
  };

  return (
    <>
      <form className="access-form" onSubmit={(e) => void onSave(e)}>
        <div className="access-field">
          <label htmlFor="access-grant-subject">{t('access.grants.subject')}</label>
          <input
            id="access-grant-subject"
            list="access-grant-subjects"
            value={subject}
            placeholder={t('access.grants.subjectPlaceholder')}
            disabled={readOnly || busy}
            onChange={(e) => setSubject(e.target.value)}
          />
          <datalist id="access-grant-subjects">
            <option value="*" />
            {users.map((u) => (
              <option key={u.id} value={u.id} />
            ))}
          </datalist>
        </div>
        <div className="access-field">
          <label htmlFor="access-grant-tag">{t('access.grants.tag')}</label>
          <input
            id="access-grant-tag"
            value={tag}
            placeholder={t('access.grants.tagPlaceholder')}
            disabled={readOnly || busy}
            onChange={(e) => setTag(e.target.value)}
          />
        </div>
        <div className="access-field">
          <label htmlFor="access-grant-level">{t('access.grants.level')}</label>
          <select id="access-grant-level" value={level} disabled={readOnly || busy} onChange={(e) => setLevel(e.target.value as Level)}>
            <LevelOptions />
          </select>
        </div>
        <button type="submit" className="sm" disabled={readOnly || busy || !subject.trim() || !tag.trim()}>
          {t('access.grants.save')}
        </button>
      </form>
      <p className="setting-desc">{t('access.grants.hint')}</p>

      {grants.length === 0 ? (
        <p className="muted small">{t('access.grants.empty')}</p>
      ) : (
        <table className="access-table">
          <thead>
            <tr>
              <th>{t('access.grants.subject')}</th>
              <th>{t('access.grants.tag')}</th>
              <th>{t('access.grants.level')}</th>
              <th>{t('access.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {grants.map((g) => (
              <tr key={`${g.subject}\0${g.tag}`} data-grant-row={`${g.subject}:${g.tag}`}>
                <td className="remote-mono">{g.subject}</td>
                <td className="remote-mono">{g.tag}</td>
                <td>
                  <span className={`access-badge level-${g.level}`}>{levelLabel(g.level)}</span>
                </td>
                <td>
                  <button
                    type="button"
                    className="icon"
                    title={t('access.grants.delete')}
                    aria-label={t('access.grants.delete')}
                    disabled={readOnly}
                    onClick={() => void deleteAccessGrant(g.subject, g.tag).then((r) => done(r, changed))}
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
  );
}

function ResourceTagsTab({
  snapshot,
  machineIds,
  readOnly,
  ...changed
}: { snapshot: AccessAdminSnapshot; machineIds: readonly string[]; readOnly: boolean } & Changed) {
  const [kind, setKind] = useState<ResourceKind>('machine');
  const [resourceId, setResourceId] = useState(machineIds[0] ?? 'local');
  const [tagsText, setTagsText] = useState('');
  const [busy, setBusy] = useState(false);

  const grouped = useMemo(() => {
    const map = new Map<string, { kind: ResourceKind; resourceId: string; tags: string[] }>();
    for (const id of machineIds) map.set(`machine\0${id}`, { kind: 'machine', resourceId: id, tags: [] });
    for (const rt of snapshot.resourceTags) {
      const k = `${rt.kind}\0${rt.resourceId}`;
      const existing = map.get(k);
      if (existing) existing.tags.push(rt.tag);
      else map.set(k, { kind: rt.kind, resourceId: rt.resourceId, tags: [rt.tag] });
    }
    return [...map.values()];
  }, [snapshot.resourceTags, machineIds]);

  const onSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!resourceId.trim()) return;
    const tags = tagsText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    setBusy(true);
    const res = await setResourceTags(kind, resourceId.trim(), tags);
    setBusy(false);
    if (done(res, changed)) setTagsText('');
  };

  return (
    <>
      <form className="access-form" onSubmit={(e) => void onSave(e)}>
        <div className="access-field">
          <label htmlFor="access-tag-kind">{t('access.tags.kind')}</label>
          <select id="access-tag-kind" value={kind} disabled={readOnly || busy} onChange={(e) => setKind(e.target.value as ResourceKind)}>
            {RESOURCE_KINDS.map((k) => (
              <option key={k} value={k}>
                {t(`access.resourceKind.${k}` as MessageKey)}
              </option>
            ))}
          </select>
        </div>
        <div className="access-field">
          <label htmlFor="access-tag-resource">{t('access.tags.resourceId')}</label>
          <input
            id="access-tag-resource"
            value={resourceId}
            placeholder={t('access.tags.resourceIdPlaceholder')}
            disabled={readOnly || busy}
            onChange={(e) => setResourceId(e.target.value)}
          />
        </div>
        <div className="access-field">
          <label htmlFor="access-tag-list">{t('access.tags.tags')}</label>
          <input
            id="access-tag-list"
            value={tagsText}
            placeholder={t('access.tags.tagsPlaceholder')}
            disabled={readOnly || busy}
            onChange={(e) => setTagsText(e.target.value)}
          />
        </div>
        <button type="submit" className="sm" disabled={readOnly || busy || !resourceId.trim()}>
          {t('access.tags.save')}
        </button>
      </form>

      {grouped.length === 0 ? (
        <p className="muted small">{t('access.tags.empty')}</p>
      ) : (
        <table className="access-table">
          <thead>
            <tr>
              <th>{t('access.tags.kind')}</th>
              <th>{t('access.tags.resourceId')}</th>
              <th>{t('access.tags.tags')}</th>
            </tr>
          </thead>
          <tbody>
            {grouped.map((row) => (
              <tr key={`${row.kind}\0${row.resourceId}`} data-resource-tag-row={`${row.kind}:${row.resourceId}`}>
                <td>{t(`access.resourceKind.${row.kind}` as MessageKey)}</td>
                <td className="remote-mono">{row.resourceId}</td>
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
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
