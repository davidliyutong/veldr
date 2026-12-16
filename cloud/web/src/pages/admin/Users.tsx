// The Cloud's accounts, for administrators: searched on the server (as
// typed, after a pause), a page at a time. What can be taken back (a role,
// enabling) runs at once; what cannot (disabling signs the user out
// everywhere, resetting two-factor, deleting) asks first. An administrator
// changes their own account on their own pages, never here, and the rows
// say so.
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Crown, Plus, ShieldOff, Trash2, UserCheck, UserMinus, UserX } from 'lucide-react';
import { Badge } from '@workspace/ui/Badge';
import { IconButton } from '@workspace/ui/IconButton';
import { Segmented } from '@workspace/ui/Segmented';
import { api, type AdminUpdateUserInput, type User, type UserRole } from '../../api/index.ts';
import { ConfirmDialog, FormDialog, type ConfirmRequest } from '../../components/dialogs.tsx';
import { ActionButton, Field, FormGrid, PasswordInput, RefreshAction, TextInput } from '../../components/fields.tsx';
import { FilterField } from '../../components/Filter.tsx';
import { MfaNotice } from '../../components/MfaNotice.tsx';
import { Page } from '../../components/Page.tsx';
import { Rows, StatusText } from '../../components/Rows.tsx';
import { useI18n } from '../../i18n/index.tsx';
import type { CommandEntry } from '../../lib/commands.tsx';
import { displayName, formatRelative, generatePassword } from '../../lib/format.ts';
import { useResource } from '../../lib/resource.ts';
import { useUser } from '../../lib/session.tsx';
import { notify } from '../../lib/toast.tsx';

const PER_PAGE = 25;
/** How long typing pauses before the search is asked for. */
const SEARCH_DEBOUNCE_MS = 220;

export function UsersPage() {
  const { t, locale, errMsg } = useI18n();
  const me = useUser();

  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [createOpen, setCreateOpen] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      setSearch(query.trim());
      setPage(1);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  const users = useResource(
    useCallback(() => api.admin.users({ q: search || undefined, limit: PER_PAGE, offset: (page - 1) * PER_PAGE }), [search, page]),
  );
  const total = users.data?.total ?? 0;

  const patch = async (target: User, body: AdminUpdateUserInput) => {
    setBusyId(target.id);
    try {
      await api.admin.updateUser(target.id, body);
      notify.success(t('users.updated'));
      await users.reload();
    } catch (err) {
      notify.error(errMsg(err));
    } finally {
      setBusyId(null);
    }
  };

  const commands = (u: User): CommandEntry[] => {
    const self = u.id === me.id ? { text: t('users.selfReason') } : undefined;
    const busy = busyId === u.id ? ('running' as const) : undefined;
    const admin = u.role === 'admin';
    const active = u.status === 'active';
    return [
      {
        id: 'role',
        label: t(admin ? 'users.makeUser' : 'users.makeAdmin'),
        icon: admin ? <UserMinus aria-hidden /> : <Crown aria-hidden />,
        disabledReason: self ?? busy,
        run: () => patch(u, { role: admin ? 'user' : 'admin' }),
      },
      active
        ? {
            id: 'disable',
            label: t('users.disableMenu'),
            icon: <UserX aria-hidden />,
            disabledReason: self ?? busy,
            run: () =>
              setConfirm({
                title: t('users.disableTitle', { username: u.username }),
                message: t('users.disableDesc'),
                confirm: t('users.disable'),
                run: async () => {
                  await api.admin.updateUser(u.id, { status: 'disabled' });
                  notify.success(t('users.updated'));
                  await users.reload();
                },
              }),
          }
        : {
            id: 'enable',
            label: t('users.enable'),
            icon: <UserCheck aria-hidden />,
            disabledReason: self ?? busy,
            run: () => patch(u, { status: 'active' }),
          },
      {
        id: 'reset-mfa',
        label: t('users.resetMfaMenu'),
        icon: <ShieldOff aria-hidden />,
        disabledReason: u.totp_enabled ? busy : { text: t('users.mfaOffReason') },
        run: () =>
          setConfirm({
            title: t('users.resetMfaTitle', { username: u.username }),
            message: t('users.resetMfaDesc'),
            confirm: t('users.resetMfa'),
            run: async () => {
              await api.admin.resetMfa(u.id);
              notify.success(t('users.resetMfaDone'));
              await users.reload();
            },
          }),
      },
      'sep',
      {
        id: 'delete',
        label: t('users.deleteMenu'),
        icon: <Trash2 aria-hidden />,
        danger: true,
        disabledReason: self ?? busy,
        run: () =>
          setConfirm({
            title: t('users.deleteTitle', { username: u.username }),
            message: t('users.deleteDesc'),
            confirm: t('common.delete'),
            run: async () => {
              await api.admin.deleteUser(u.id);
              notify.success(t('users.deleted'));
              await users.reload();
            },
          }),
      },
    ];
  };

  const roleBadges = (u: User) => (
    <span className="portal-badges">
      <Badge tone={u.role === 'admin' ? 'accent' : 'neutral'}>{t(`role.${u.role}`)}</Badge>
      {u.oidc_linked && <Badge>{t('users.sso')}</Badge>}
    </span>
  );
  const statusLabel = (u: User) => t(u.status === 'active' ? 'status.active' : 'status.disabled');
  const you = (u: User) => (u.id === me.id ? ` (${t('common.you')})` : '');

  const totalPages = Math.max(1, Math.ceil(total / PER_PAGE));
  useEffect(() => {
    if (users.data && !users.loading && !users.error && page > totalPages) setPage(totalPages);
  }, [users.data, users.loading, users.error, page, totalPages]);
  const rangeStart = total === 0 ? 0 : (page - 1) * PER_PAGE + 1;
  const rangeEnd = Math.min(total, page * PER_PAGE);

  return (
    <Page
      title={t('users.title')}
      description={t('users.subtitle')}
      actions={
        <>
          <RefreshAction busy={users.loading} onPress={() => void users.reload()} />
          <ActionButton primary onPress={() => setCreateOpen(true)} data-action="create-user">
            {t('users.create')}
          </ActionButton>
        </>
      }
      narrowActions={
        <IconButton icon={<Plus aria-hidden />} label={t('users.create')} onPress={() => setCreateOpen(true)} data-action="create-user" />
      }
    >
      <MfaNotice />
      <div className="portal-toolbar">
        <FilterField value={query} onChange={setQuery} label={t('users.search')} />
      </div>
      <Rows<User>
        label={t('users.title')}
        items={users.data?.users ?? null}
        loading={users.loading}
        error={users.error != null ? errMsg(users.error) : null}
        onRetry={() => void users.reload()}
        empty={t('users.empty')}
        getKey={(u) => u.id}
        title={(u) => displayName(u) + you(u)}
        meta={(u) => [u.username, u.email, t(`role.${u.role}`), statusLabel(u)].filter(Boolean).join(' · ')}
        status={(u) => ({ status: u.status === 'active' ? 'ready' : 'off', label: statusLabel(u) })}
        columns={[
          {
            key: 'user',
            header: t('users.user'),
            width: 'minmax(0, 2.4fr)',
            compare: (a, b) => displayName(a).localeCompare(displayName(b)),
            cell: (u) => (
              <span className="portal-cell-stack">
                <span className="ellipsis">
                  {displayName(u)}
                  {you(u) && <span className="portal-muted">{you(u)}</span>}
                </span>
                <span className="portal-muted ellipsis">
                  <span className="mono">{u.username}</span>
                  {u.email ? ` · ${u.email}` : ''}
                </span>
              </span>
            ),
          },
          { key: 'role', header: t('common.role'), compare: (a, b) => a.role.localeCompare(b.role), cell: roleBadges },
          {
            key: 'status',
            header: t('common.status'),
            compare: (a, b) => a.status.localeCompare(b.status),
            cell: (u) => <StatusText status={u.status === 'active' ? 'ready' : 'off'}>{statusLabel(u)}</StatusText>,
          },
          {
            key: 'mfa',
            header: t('users.twoFactor'),
            compare: (a, b) => Number(b.totp_enabled) - Number(a.totp_enabled),
            cell: (u) => <StatusText status={u.totp_enabled ? 'ready' : 'off'}>{t(u.totp_enabled ? 'totp.on' : 'totp.off')}</StatusText>,
          },
          {
            key: 'lastLogin',
            header: t('users.lastLogin'),
            compare: (a, b) => (a.last_login_at ?? 0) - (b.last_login_at ?? 0),
            cell: (u) => <span className="portal-muted">{formatRelative(u.last_login_at, locale)}</span>,
          },
        ]}
        commands={commands}
      />
      {total > 0 && page <= totalPages && (
        <div className="portal-pager">
          <span className="portal-muted">{t('common.pageRange', { start: rangeStart, end: rangeEnd, total })}</span>
          {totalPages > 1 && (
            <span className="portal-pager-actions">
              <ActionButton disabledReason={page <= 1 ? { text: t('common.firstPage') } : undefined} onPress={() => setPage((p) => p - 1)}>
                {t('common.previous')}
              </ActionButton>
              <ActionButton
                disabledReason={page >= totalPages ? { text: t('common.lastPage') } : undefined}
                onPress={() => setPage((p) => p + 1)}
              >
                {t('common.next')}
              </ActionButton>
            </span>
          )}
        </div>
      )}
      <CreateUserDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={async (created) => {
          notify.success(t('users.createdToast', { username: created.username }));
          await users.reload();
        }}
      />
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />
    </Page>
  );
}

function CreateUserDialog({ open, onClose, onCreated }: { open: boolean; onClose(): void; onCreated(user: User): Promise<void> }) {
  const { t } = useI18n();
  const [username, setUsername] = useState('');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<UserRole>('user');
  const [short, setShort] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (!open) return;
    setUsername('');
    setName('');
    setEmail('');
    setPassword('');
    setRole('user');
    setShort(false);
    setError(null);
  }, [open]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (password.length < 8) return setShort(true);
    setShort(false);
    setBusy(true);
    setError(null);
    try {
      const res = await api.admin.createUser({
        username: username.trim(),
        password,
        email: email.trim() || undefined,
        display_name: name.trim() || undefined,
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
    <FormDialog
      open={open}
      wide
      title={t('users.createTitle')}
      error={error}
      busy={busy}
      submitLabel={t('common.create')}
      onSubmit={(e) => void submit(e)}
      onClose={onClose}
    >
      <FormGrid>
        <Field id="create-username" label={t('common.username')}>
          <TextInput id="create-username" name="username" value={username} onChange={(e) => setUsername(e.target.value)} required />
        </Field>
        <Field id="create-display-name" label={t('common.displayName')} optional>
          <TextInput id="create-display-name" name="display_name" value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field id="create-email" label={t('common.email')} optional>
          <TextInput id="create-email" name="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
        <div className="ui-field portal-field">
          <span className="ui-field-label">{t('common.role')}</span>
          <Segmented<UserRole>
            aria-label={t('common.role')}
            value={role}
            onChange={setRole}
            options={[
              { value: 'user', label: t('role.user') },
              { value: 'admin', label: t('role.admin') },
            ]}
            data-field="role"
          />
        </div>
        <Field
          id="create-password"
          label={t('common.password')}
          span
          hint={t('setup.passwordShort')}
          error={short ? t('setup.passwordShort') : null}
          aside={
            <button
              type="button"
              className="link portal-field-aside"
              onClick={() => {
                setPassword(generatePassword());
                setShort(false);
              }}
            >
              {t('common.generate')}
            </button>
          }
        >
          <PasswordInput
            id="create-password"
            name="password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              if (short) setShort(false);
            }}
            autoComplete="new-password"
            invalid={short}
            required
          />
        </Field>
      </FormGrid>
    </FormDialog>
  );
}
