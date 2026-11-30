// Settings › Access (docs/features/08-web-access-and-security.md):
// Displays effective per-resource capabilities for the authenticated caller
// and lets administrators manage users (access_users), tag-based grants
// (access_grants), resource tags and pending pairing requests with immediate
// live reload on /ws {t: 'access'} updates.
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Trash2 } from 'lucide-react';
import { loadCapabilities, subscribeAccessChanges, useAccess, type Level, type ResourceKind } from '../../access';
import {
  approvePairRequest,
  createAccessUser,
  deleteAccessGrant,
  deleteAccessUser,
  fetchAccessSnapshot,
  rejectPairRequest,
  setAccessGrant,
  setResourceTags,
  updateAccessUser,
  type AccessAdminSnapshot,
  type AccessGrant,
  type AccessUser,
  type PendingPairRequest,
} from '../../accessApi';
import { hasMessage, t, type MessageKey } from '../../i18n';
import { useStore } from '../../state/store';
import type { CorePageProps } from './pages';
import './access.css';

export const ACCESS_PAGE = 'access';

type Tab = 'users' | 'grants' | 'tags' | 'pairing';

const LEVELS: readonly Level[] = ['view', 'operate', 'admin'];
const RESOURCE_KINDS: readonly ResourceKind[] = ['machine', 'workspace', 'plugin'];

function accessErrorText(code: string, message?: string): string {
  const key = `access.error.${code}`;
  if (hasMessage(key)) return t(key);
  return message || code;
}

function levelLabel(level: Level | null): string {
  if (!level) return t('access.level.none');
  return t(`access.level.${level}` as MessageKey);
}

function shortPubkey(pk: string): string {
  return pk.length > 18 ? `${pk.slice(0, 10)}…${pk.slice(-6)}` : pk;
}

function formatExpiry(expiresAt: number): string {
  const remMs = expiresAt - Date.now();
  if (remMs <= 0) return t('access.pairing.expired');
  const hours = Math.floor(remMs / 3_600_000);
  const mins = Math.max(1, Math.floor((remMs % 3_600_000) / 60_000));
  return hours > 0 ? t('access.pairing.expiresHours', { hours, mins }) : t('access.pairing.expiresMins', { mins });
}

export function AccessPage({ visit }: CorePageProps) {
  const caps = useAccess((s) => s.capabilities);
  const machines = useStore((s) => s.machines);
  const order = useStore((s) => s.order);
  const canManage = caps?.canAdmin === true;

  const [tab, setTab] = useState<Tab>('users');
  const [snapshot, setSnapshot] = useState<AccessAdminSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();

  const reload = useCallback(async () => {
    await loadCapabilities();
    const latest = useAccess.getState().capabilities;
    if (!latest?.canAdmin) {
      setSnapshot(null);
      return;
    }
    setLoading(true);
    const res = await fetchAccessSnapshot();
    setLoading(false);
    if (res.ok) {
      setSnapshot(res.data);
      setError(undefined);
    } else {
      setError(accessErrorText(res.error, res.message));
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload, visit, canManage]);

  useEffect(() => subscribeAccessChanges(() => void reload()), [reload]);

  const machineRows = useMemo(() => {
    const ids = new Set<string>([...order, ...Object.keys(caps?.machines ?? {})]);
    return [...ids].map((id) => ({
      id,
      label: machines[id]?.label ?? id,
      cap: caps?.machines[id],
    }));
  }, [order, machines, caps]);

  const pendingCount = snapshot?.pendingPairRequests.length ?? 0;

  return (
    <div className="access-page" data-testid="access-page">
      <div className="settings-section-head">
        <h3>{t('settings.section.access')}</h3>
        <p className="setting-desc">{t('access.intro')}</p>
      </div>

      {/* Effective caller capabilities summary (visible to every authenticated caller) */}
      <section className="access-summary" aria-label={t('access.summary.title')}>
        <div className="access-summary-head">
          <strong>{t('access.summary.title')}</strong>
          <div className="access-summary-meta">
            <span>
              {t('access.summary.user')}: <span className="access-mono">{caps?.user ?? t('access.summary.anonymous')}</span>
            </span>
            <span className="access-badge">{t(`access.deviceClass.${caps?.deviceClass ?? 'desktop'}` as MessageKey)}</span>
            <span className={`access-badge ${caps?.level ? `level-${caps.level}` : ''}`}>{levelLabel(caps?.level ?? null)}</span>
          </div>
        </div>
        {machineRows.length > 0 && (
          <div className="access-caps-grid">
            {machineRows.map((row) => (
              <div key={row.id} className="access-cap-row" data-machine-cap={row.id}>
                <span>
                  {row.label} <span className="muted access-mono">({row.id})</span>
                </span>
                <div className="access-tags-list">
                  {(row.cap?.tags ?? []).map((tag) => (
                    <span key={tag} className="access-badge tag">
                      {tag}
                    </span>
                  ))}
                  <span className={`access-badge ${row.cap?.level ? `level-${row.cap.level}` : ''}`}>
                    {levelLabel(row.cap?.level ?? caps?.level ?? null)}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {!canManage ? (
        <p className="settings-note">{t('access.adminRequired')}</p>
      ) : (
        <>
          <div className="segmented access-tabs" role="tablist" aria-label={t('settings.section.access')}>
            {(['users', 'grants', 'tags', 'pairing'] as const).map((id) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                className={tab === id ? 'on' : ''}
                onClick={() => setTab(id)}
              >
                {t(`access.tab.${id}` as MessageKey)}
                {id === 'pairing' && pendingCount > 0 && <span className="access-tab-count">{pendingCount}</span>}
              </button>
            ))}
          </div>

          {error && (
            <p className="error small" role="alert">
              {error}
            </p>
          )}
          {snapshot?.readOnly && <p className="settings-note">{t('access.readOnlyDb')}</p>}

          {!snapshot && loading ? (
            <p className="muted small">{t('access.loading')}</p>
          ) : snapshot ? (
            tab === 'users' ? (
              <UsersTab users={snapshot.users} readOnly={snapshot.readOnly} onError={setError} onChanged={reload} />
            ) : tab === 'grants' ? (
              <GrantsTab
                grants={snapshot.grants}
                users={snapshot.users}
                readOnly={snapshot.readOnly}
                onError={setError}
                onChanged={reload}
              />
            ) : tab === 'tags' ? (
              <ResourceTagsTab snapshot={snapshot} machineIds={order} readOnly={snapshot.readOnly} onError={setError} onChanged={reload} />
            ) : (
              <PairingTab
                requests={snapshot.pendingPairRequests}
                users={snapshot.users}
                readOnly={snapshot.readOnly}
                onError={setError}
                onChanged={reload}
              />
            )
          ) : null}
        </>
      )}
    </div>
  );
}

function UsersTab({
  users,
  readOnly,
  onError,
  onChanged,
}: {
  users: readonly AccessUser[];
  readOnly: boolean;
  onError(msg: string | undefined): void;
  onChanged(): Promise<void>;
}) {
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [defaultLevel, setDefaultLevel] = useState<string>('');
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
    if (!res.ok) {
      onError(accessErrorText(res.error, res.message));
      return;
    }
    onError(undefined);
    setId('');
    setName('');
    setDefaultLevel('');
    await onChanged();
  };

  const onChangeLevel = async (u: AccessUser, next: string) => {
    const res = await updateAccessUser(u.id, { defaultLevel: next ? (next as Level) : null });
    if (!res.ok) onError(accessErrorText(res.error, res.message));
    else {
      onError(undefined);
      await onChanged();
    }
  };

  const onToggleDisabled = async (u: AccessUser) => {
    const res = await updateAccessUser(u.id, { disabled: !u.disabled });
    if (!res.ok) onError(accessErrorText(res.error, res.message));
    else {
      onError(undefined);
      await onChanged();
    }
  };

  const onDelete = async (uid: string) => {
    const res = await deleteAccessUser(uid);
    if (!res.ok) onError(accessErrorText(res.error, res.message));
    else {
      onError(undefined);
      await onChanged();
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
            {LEVELS.map((l) => (
              <option key={l} value={l}>
                {levelLabel(l)}
              </option>
            ))}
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
                <td className="access-mono">{u.id}</td>
                <td>{u.name}</td>
                <td>
                  <select
                    aria-label={t('access.users.defaultLevel')}
                    value={u.defaultLevel ?? ''}
                    disabled={readOnly}
                    onChange={(e) => void onChangeLevel(u, e.target.value)}
                  >
                    <option value="">{t('access.level.none')}</option>
                    {LEVELS.map((l) => (
                      <option key={l} value={l}>
                        {levelLabel(l)}
                      </option>
                    ))}
                  </select>
                </td>
                <td>
                  <span className={`access-badge ${u.disabled ? 'level-disabled' : 'level-operate'}`}>
                    {u.disabled ? t('access.users.disabled') : t('access.users.active')}
                  </span>
                </td>
                <td>
                  <div className="access-actions">
                    <button type="button" className="sm" disabled={readOnly} onClick={() => void onToggleDisabled(u)}>
                      {u.disabled ? t('access.users.enable') : t('access.users.disable')}
                    </button>
                    <button
                      type="button"
                      className="icon"
                      title={t('access.users.delete')}
                      aria-label={t('access.users.delete')}
                      disabled={readOnly}
                      onClick={() => void onDelete(u.id)}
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
  onError,
  onChanged,
}: {
  grants: readonly AccessGrant[];
  users: readonly AccessUser[];
  readOnly: boolean;
  onError(msg: string | undefined): void;
  onChanged(): Promise<void>;
}) {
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
    if (!res.ok) {
      onError(accessErrorText(res.error, res.message));
      return;
    }
    onError(undefined);
    await onChanged();
  };

  const onRemove = async (g: AccessGrant) => {
    const res = await deleteAccessGrant(g.subject, g.tag);
    if (!res.ok) onError(accessErrorText(res.error, res.message));
    else {
      onError(undefined);
      await onChanged();
    }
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
            {LEVELS.map((l) => (
              <option key={l} value={l}>
                {levelLabel(l)}
              </option>
            ))}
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
                <td className="access-mono">{g.subject}</td>
                <td className="access-mono">{g.tag}</td>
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
                    onClick={() => void onRemove(g)}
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
  onError,
  onChanged,
}: {
  snapshot: AccessAdminSnapshot;
  machineIds: readonly string[];
  readOnly: boolean;
  onError(msg: string | undefined): void;
  onChanged(): Promise<void>;
}) {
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
    if (!res.ok) {
      onError(accessErrorText(res.error, res.message));
      return;
    }
    onError(undefined);
    setTagsText('');
    await onChanged();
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
                <td className="access-mono">{row.resourceId}</td>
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

function PairingTab({
  requests,
  users,
  readOnly,
  onError,
  onChanged,
}: {
  requests: readonly PendingPairRequest[];
  users: readonly AccessUser[];
  readOnly: boolean;
  onError(msg: string | undefined): void;
  onChanged(): Promise<void>;
}) {
  const activeUsers = useMemo(() => users.filter((u) => !u.disabled), [users]);
  const [selected, setSelected] = useState<Record<string, string>>({});

  const chosenUser = (rid: string) => selected[rid] ?? activeUsers[0]?.id ?? '';

  const onApprove = async (req: PendingPairRequest) => {
    const uid = chosenUser(req.id);
    if (!uid) return;
    const res = await approvePairRequest(req.id, uid);
    if (!res.ok) onError(accessErrorText(res.error, res.message));
    else {
      onError(undefined);
      await onChanged();
    }
  };

  const onReject = async (rid: string) => {
    const res = await rejectPairRequest(rid);
    if (!res.ok) onError(accessErrorText(res.error, res.message));
    else {
      onError(undefined);
      await onChanged();
    }
  };

  if (requests.length === 0) {
    return <p className="muted small">{t('access.pairing.empty')}</p>;
  }

  return (
    <table className="access-table">
      <thead>
        <tr>
          <th>{t('access.pairing.device')}</th>
          <th>{t('access.pairing.class')}</th>
          <th>{t('access.pairing.pubkey')}</th>
          <th>{t('access.pairing.expires')}</th>
          <th>{t('access.pairing.assignUser')}</th>
          <th>{t('access.actions')}</th>
        </tr>
      </thead>
      <tbody>
        {requests.map((req) => (
          <tr key={req.id} data-pair-request-row={req.id}>
            <td>
              {req.deviceName}
              {req.remote && <div className="muted small access-mono">{req.remote}</div>}
            </td>
            <td>
              <span className="access-badge">{t(`access.deviceClass.${req.deviceClass}` as MessageKey)}</span>
            </td>
            <td className="access-mono" title={req.pubkey}>
              {shortPubkey(req.pubkey)}
            </td>
            <td>{formatExpiry(req.expiresAt)}</td>
            <td>
              <select
                aria-label={t('access.pairing.assignUser')}
                value={chosenUser(req.id)}
                disabled={readOnly || activeUsers.length === 0}
                onChange={(e) => setSelected((s) => ({ ...s, [req.id]: e.target.value }))}
              >
                {activeUsers.length === 0 ? (
                  <option value="">{t('access.pairing.noActiveUsers')}</option>
                ) : (
                  activeUsers.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.id}
                    </option>
                  ))
                )}
              </select>
            </td>
            <td>
              <div className="access-actions">
                <button type="button" className="sm" disabled={readOnly || !chosenUser(req.id)} onClick={() => void onApprove(req)}>
                  {t('access.pairing.approve')}
                </button>
                <button type="button" className="sm" disabled={readOnly} onClick={() => void onReject(req.id)}>
                  {t('access.pairing.reject')}
                </button>
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
