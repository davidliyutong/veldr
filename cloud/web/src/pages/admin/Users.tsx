import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Crown, Plus, Search, ShieldOff, Trash2, UserCheck, UserMinus, UserX } from 'lucide-react';
import { api, type AdminUpdateUserInput, type User, type UserRole } from '../../api/index.ts';
import { ConfirmDialog, Modal } from '../../components/Dialog.tsx';
import { MfaBanner } from '../../components/MfaBanner.tsx';
import { Badge, Banner, ErrorState, LoadingState, PasswordInput } from '../../components/Ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { displayName, formatRelative, generatePassword } from '../../lib/format.ts';
import { useUser } from '../../lib/session.tsx';
import { useToast } from '../../lib/toast.tsx';

const PER_PAGE = 25;

export function UsersPage() {
  const { t, locale, errMsg } = useI18n();
  const me = useUser();
  const toast = useToast();

  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [page, setPage] = useState(1);

  const [users, setUsers] = useState<User[] | null>(null);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [disabling, setDisabling] = useState<User | null>(null);
  const [resettingMfa, setResettingMfa] = useState<User | null>(null);
  const [deleting, setDeleting] = useState<User | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(query.trim());
      setPage(1);
    }, 220);
    return () => clearTimeout(timer);
  }, [query]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.admin.users({
        q: debouncedQuery || undefined,
        limit: PER_PAGE,
        offset: (page - 1) * PER_PAGE,
      });
      setUsers(res.users);
      setTotal(res.total);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [debouncedQuery, page]);

  useEffect(() => {
    void load();
  }, [load]);

  const patchUser = async (target: User, patch: AdminUpdateUserInput) => {
    setBusyId(target.id);
    try {
      await api.admin.updateUser(target.id, patch);
      toast.success(t('users.updated'));
      await load();
    } catch (err) {
      toast.error(errMsg(err));
    } finally {
      setBusyId(null);
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / PER_PAGE));
  const rangeStart = total === 0 ? 0 : (page - 1) * PER_PAGE + 1;
  const rangeEnd = Math.min(total, page * PER_PAGE);

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>{t('users.title')}</h1>
          <p>{t('users.subtitle')}</p>
        </div>
        <button type="button" className="btn btn-primary" onClick={() => setCreateOpen(true)}>
          <Plus size={15} />
          <span>{t('users.create')}</span>
        </button>
      </div>

      <div className="page-stack">
        <MfaBanner />

        <div className="toolbar">
          <div className="search-wrap">
            <Search size={15} className="search-icon" />
            <input
              type="search"
              className="input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('users.search')}
              aria-label={t('users.search')}
            />
          </div>
        </div>

        {error != null && <ErrorState error={error} onRetry={() => void load()} />}

        <div className="section-card">
          {loading && !users ? (
            <LoadingState />
          ) : users && users.length === 0 ? (
            <div className="empty-state">{t('users.empty')}</div>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>{t('common.username')}</th>
                    <th>{t('common.role')}</th>
                    <th>{t('users.lastLogin')}</th>
                    <th className="actions-cell">{t('common.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {(users ?? []).map((u) => {
                    const isSelf = u.id === me.id;
                    const rowBusy = busyId === u.id;
                    return (
                      <tr key={u.id}>
                        <td>
                          <div style={{ fontWeight: 600 }}>
                            {displayName(u)} {isSelf && <span className="muted small">({t('common.you')})</span>}
                          </div>
                          <div className="small muted">
                            <span className="mono">{u.username}</span>
                            {u.email ? ` · ${u.email}` : ''}
                          </div>
                        </td>
                        <td>
                          <div className="badge-row">
                            <Badge variant={u.role === 'admin' ? 'warning' : 'neutral'}>{t(`role.${u.role}`)}</Badge>
                            {u.status === 'disabled' && <Badge variant="danger">{t('status.disabled')}</Badge>}
                            {u.totp_enabled && <Badge variant="success">2FA</Badge>}
                            {u.oidc_linked && <Badge variant="accent">SSO</Badge>}
                          </div>
                        </td>
                        <td className="muted">{formatRelative(u.last_login_at, locale)}</td>
                        <td className="actions-cell">
                          <div className="row-actions">
                            {!isSelf && (
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                disabled={rowBusy}
                                onClick={() => void patchUser(u, { role: u.role === 'admin' ? 'user' : 'admin' })}
                              >
                                {u.role === 'admin' ? <UserMinus size={13} /> : <Crown size={13} />}
                                <span>{u.role === 'admin' ? t('users.makeUser') : t('users.makeAdmin')}</span>
                              </button>
                            )}

                            {!isSelf &&
                              (u.status === 'active' ? (
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  disabled={rowBusy}
                                  onClick={() => setDisabling(u)}
                                >
                                  <UserX size={13} />
                                  <span>{t('users.disable')}</span>
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  disabled={rowBusy}
                                  onClick={() => void patchUser(u, { status: 'active' })}
                                >
                                  <UserCheck size={13} />
                                  <span>{t('users.enable')}</span>
                                </button>
                              ))}

                            {u.totp_enabled && (
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                disabled={rowBusy}
                                onClick={() => setResettingMfa(u)}
                              >
                                <ShieldOff size={13} />
                                <span>{t('users.resetMfa')}</span>
                              </button>
                            )}

                            {!isSelf && (
                              <button
                                type="button"
                                className="btn btn-danger-outline btn-sm"
                                disabled={rowBusy}
                                onClick={() => setDeleting(u)}
                              >
                                <Trash2 size={13} />
                                <span>{t('common.delete')}</span>
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {total > 0 && (
          <div className="pager">
            <span className="small muted">{t('common.pageRange', { start: rangeStart, end: rangeEnd, total })}</span>
            {totalPages > 1 && (
              <div className="pager-actions">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  {t('common.previous')}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                >
                  {t('common.next')}
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      <CreateUserModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={async (created) => {
          toast.success(t('users.createdToast', { username: created.username }));
          await load();
        }}
      />

      <ConfirmDialog
        open={disabling != null}
        onClose={() => setDisabling(null)}
        title={t('users.disableTitle', { username: disabling?.username ?? '' })}
        description={t('users.disableDesc')}
        confirmLabel={t('users.disable')}
        onConfirm={async () => {
          if (!disabling) return;
          await api.admin.updateUser(disabling.id, { status: 'disabled' });
          toast.success(t('users.updated'));
          await load();
        }}
      />

      <ConfirmDialog
        open={resettingMfa != null}
        onClose={() => setResettingMfa(null)}
        title={t('users.resetMfaTitle', { username: resettingMfa?.username ?? '' })}
        description={t('users.resetMfaDesc')}
        confirmLabel={t('users.resetMfa')}
        onConfirm={async () => {
          if (!resettingMfa) return;
          await api.admin.resetMfa(resettingMfa.id);
          toast.success(t('users.resetMfaDone'));
          await load();
        }}
      />

      <ConfirmDialog
        open={deleting != null}
        onClose={() => setDeleting(null)}
        title={t('users.deleteTitle', { username: deleting?.username ?? '' })}
        description={t('users.deleteDesc')}
        confirmLabel={t('common.delete')}
        onConfirm={async () => {
          if (!deleting) return;
          await api.admin.deleteUser(deleting.id);
          toast.success(t('users.deleted'));
          await load();
        }}
      />
    </div>
  );
}

function CreateUserModal({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (user: User) => Promise<void> }) {
  const { t, errMsg } = useI18n();
  const [username, setUsername] = useState('');
  const [displayNameInput, setDisplayNameInput] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<UserRole>('user');
  const [shortPw, setShortPw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (open) {
      setUsername('');
      setDisplayNameInput('');
      setEmail('');
      setPassword('');
      setRole('user');
      setShortPw(false);
      setError(null);
    }
  }, [open]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (password.length < 8) {
      setShortPw(true);
      return;
    }
    setShortPw(false);
    setBusy(true);
    setError(null);
    try {
      const res = await api.admin.createUser({
        username: username.trim(),
        password,
        email: email.trim() || undefined,
        display_name: displayNameInput.trim() || undefined,
        role,
      });
      onClose();
      await onCreated(res.user);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title={t('users.createTitle')}>
      <form className="form-stack" onSubmit={handleSubmit}>
        {error != null && <Banner variant="error" title={errMsg(error)} />}

        <div className="field">
          <label htmlFor="create-username" className="field-label">
            {t('common.username')}
          </label>
          <input
            id="create-username"
            name="username"
            className="input"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            required
            autoFocus
          />
        </div>

        <div className="form-grid-2">
          <div className="field">
            <label htmlFor="create-display-name" className="field-label">
              <span>
                {t('common.displayName')} <span className="muted small">{t('common.optional')}</span>
              </span>
            </label>
            <input
              id="create-display-name"
              name="display_name"
              className="input"
              value={displayNameInput}
              onChange={(e) => setDisplayNameInput(e.target.value)}
            />
          </div>

          <div className="field">
            <label htmlFor="create-role" className="field-label">
              {t('common.role')}
            </label>
            <select id="create-role" name="role" className="select" value={role} onChange={(e) => setRole(e.target.value as UserRole)}>
              <option value="user">{t('role.user')}</option>
              <option value="admin">{t('role.admin')}</option>
            </select>
          </div>
        </div>

        <div className="field">
          <label htmlFor="create-email" className="field-label">
            <span>
              {t('common.email')} <span className="muted small">{t('common.optional')}</span>
            </span>
          </label>
          <input id="create-email" name="email" type="email" className="input" value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>

        <div className="field">
          <div className="field-label">
            <label htmlFor="create-password">{t('common.password')}</label>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setPassword(generatePassword());
                setShortPw(false);
              }}
            >
              {t('common.generate')}
            </button>
          </div>
          <PasswordInput
            id="create-password"
            name="password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              if (shortPw) setShortPw(false);
            }}
            autoComplete="new-password"
            invalid={shortPw}
            required
          />
          {shortPw ? (
            <span className="field-error">{t('setup.passwordShort')}</span>
          ) : (
            <span className="field-hint">{t('setup.passwordShort')}</span>
          )}
        </div>

        <div className="dialog-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>
            {t('common.cancel')}
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy && <span className="spinner spinner-sm" />}
            <span>{t('common.create')}</span>
          </button>
        </div>
      </form>
    </Modal>
  );
}
