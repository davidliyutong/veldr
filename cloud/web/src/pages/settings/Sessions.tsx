// The account's sessions: browsers signed in and the tokens of the Hubs and
// command lines it authorized. Revoking one, or all, signs them out: it
// cannot be undone, so it asks first. The session in use is revoked by
// signing out (or by Revoke All), and says so.
import { useCallback, useMemo, useState } from 'react';
import { LogOut, Monitor, Terminal } from 'lucide-react';
import { useNavigate } from 'react-router';
import { Badge } from '../../../../../web/src/ui/Badge.tsx';
import { api, type SessionInfo } from '../../api/index.ts';
import { ConfirmDialog, type ConfirmRequest } from '../../components/dialogs.tsx';
import { ActionButton, RefreshAction } from '../../components/fields.tsx';
import { FilterField, matchesFilter } from '../../components/Filter.tsx';
import { Page } from '../../components/Page.tsx';
import { Rows } from '../../components/Rows.tsx';
import { useI18n } from '../../i18n/index.tsx';
import type { Command, CommandEntry } from '../../lib/commands.tsx';
import { formatDate, formatRelative } from '../../lib/format.ts';
import { useResource } from '../../lib/resource.ts';
import { useSession } from '../../lib/session.tsx';
import { notify } from '../../lib/toast.tsx';

/** Times compared, one not known as `missing` (never used: first; never
 * expiring: last). */
const byTime = (a: number | null, b: number | null, missing = 0) => (a ?? missing) - (b ?? missing);

export function SessionsPage() {
  const { t, locale, errMsg } = useI18n();
  const { setUser } = useSession();
  const navigate = useNavigate();
  const sessions = useResource(useCallback(() => api.auth.sessions().then((r) => r.sessions), []));
  const [filter, setFilter] = useState('');
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);

  const kindLabel = (s: SessionInfo) => (s.kind === 'cli' ? t('sessions.kind.cli') : t('sessions.kind.web'));
  const nameOf = (s: SessionInfo) => s.name || t('sessions.unnamed');
  const shown = useMemo(
    () => sessions.data?.filter((s) => matchesFilter(`${s.name ?? ''} ${s.kind}`, filter)) ?? null,
    [sessions.data, filter],
  );

  const signedOut = () => {
    setUser(null, false);
    navigate('/login', { replace: true });
  };

  const revoke = (s: SessionInfo): ConfirmRequest => ({
    title: t('sessions.revokeTitle', { name: nameOf(s) }),
    message: t('sessions.revokeDesc'),
    confirm: t('sessions.revoke'),
    run: async () => {
      await api.auth.revokeSession(s.id);
      notify.success(t('sessions.revokedToast'));
      await sessions.reload();
    },
  });

  const revokeAll: ConfirmRequest = {
    title: t('sessions.revokeAllTitle'),
    message: t('sessions.revokeAllDesc'),
    confirm: t('sessions.revokeAll'),
    run: async () => {
      const res = await api.auth.revokeAllSessions();
      notify.success(t('sessions.revokedAllToast', { count: res.revoked }));
      signedOut();
    },
  };

  const revokeCommand = (s: SessionInfo): Command => ({
    id: 'revoke',
    label: t('sessions.revokeMenu'),
    icon: <LogOut aria-hidden />,
    danger: true,
    disabledReason: s.current ? { text: t('sessions.currentReason') } : undefined,
    run: () => setConfirm(revoke(s)),
  });
  const commands = (s: SessionInfo): CommandEntry[] => [revokeCommand(s)];

  const none = !sessions.data?.length;
  return (
    <Page
      title={t('nav.sessions')}
      description={t('sessions.desc')}
      actions={
        <>
          <RefreshAction busy={sessions.loading} onPress={() => void sessions.reload()} />
          <ActionButton danger disabledReason={none ? { text: t('sessions.empty') } : undefined} onPress={() => setConfirm(revokeAll)}>
            {t('sessions.revokeAll')}
          </ActionButton>
        </>
      }
      narrowActions={<RefreshAction busy={sessions.loading} onPress={() => void sessions.reload()} />}
    >
      <div className="portal-toolbar">
        <FilterField value={filter} onChange={setFilter} label={t('sessions.filter')} />
      </div>
      <Rows<SessionInfo>
        label={t('nav.sessions')}
        items={shown}
        loading={sessions.loading}
        error={sessions.error != null ? errMsg(sessions.error) : null}
        onRetry={() => void sessions.reload()}
        empty={filter ? t('common.noMatch') : t('sessions.empty')}
        getKey={(s) => s.id}
        title={nameOf}
        meta={(s) => [kindLabel(s), t('sessions.lastUsedAt', { when: formatRelative(s.last_used_at, locale) })].join(' · ')}
        status={(s) => (s.current ? { status: 'running', label: t('sessions.current') } : { status: 'ready', label: t('status.active') })}
        badge={(s) => s.current && <Badge tone="accent">{t('sessions.current')}</Badge>}
        defaultSort={{ column: 'lastUsed', direction: 'descending' }}
        columns={[
          {
            key: 'name',
            header: t('common.name'),
            width: 'minmax(0, 2fr)',
            compare: (a, b) => nameOf(a).localeCompare(nameOf(b)),
            cell: (s) => (
              <span className="portal-cell-name">
                {s.kind === 'cli' ? <Terminal aria-hidden /> : <Monitor aria-hidden />}
                <span className="ellipsis">{nameOf(s)}</span>
                {s.current && <Badge tone="accent">{t('sessions.current')}</Badge>}
              </span>
            ),
          },
          { key: 'kind', header: t('sessions.kind'), compare: (a, b) => kindLabel(a).localeCompare(kindLabel(b)), cell: kindLabel },
          {
            key: 'created',
            header: t('common.created'),
            compare: (a, b) => byTime(a.created_at, b.created_at),
            cell: (s) => <span className="portal-muted">{formatDate(s.created_at, locale)}</span>,
          },
          {
            key: 'lastUsed',
            header: t('sessions.lastUsed'),
            compare: (a, b) => byTime(a.last_used_at, b.last_used_at),
            cell: (s) => <span className="portal-muted">{formatRelative(s.last_used_at, locale)}</span>,
          },
          {
            key: 'expires',
            header: t('sessions.expires'),
            compare: (a, b) => byTime(a.expires_at, b.expires_at, Number.MAX_SAFE_INTEGER),
            cell: (s) => <span className="portal-muted">{s.expires_at ? formatDate(s.expires_at, locale) : t('common.never')}</span>,
          },
        ]}
        commands={commands}
        primary={(s) => (s.current ? undefined : { ...revokeCommand(s), label: t('sessions.revoke') })}
      />
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />
    </Page>
  );
}
