// The variable vault's panel. Under its header the gate's bar (Gate.tsx):
// unlocked on this page with Lock, the passphrase to unlock it, or a card
// creating the vault's passphrase (biometrics are set in the vault's page
// of Settings: Biometrics.tsx). Then requests waiting for an answer and
// four views, each a tab of the header's second row or a section of its own
// (the kit's PanelViews): the variables (Variables.tsx: never their values,
// except one revealed on request), the presets (Presets.tsx), the access log
// (AccessLog.tsx: filtered by machine and outcome, by day) and how to
// connect a coding agent's CLI on each machine (SetupGuide.tsx). Each view
// says its part of a header (New, Select, its filter); the panel's "⋯" ends
// with the gate's items.
import { useEffect, useState, type ReactNode } from 'react';
import {
  EmptyState,
  ErrorState,
  LoadingState,
  PanelViews,
  usePanelHeader,
  usePersistentState,
  type PanelHeaderConfig,
  type PanelView,
} from '../../ui';
import { t } from '../../i18n';
import { loadErrorText, loadRequests, loadVault, useVault } from './api';
import { RequestCard } from './Approvals';
import { Gate, useGateMenu } from './Gate';
import { Variables } from './Variables';
import { Presets } from './Presets';
import { AccessLog } from './AccessLog';
import { SetupGuide } from './SetupGuide';

export { passStrength } from './fields';
import './vault.css';
import { useVaultFocus } from './focus';

type Tab = 'variables' | 'presets' | 'log' | 'connect';

const TABS: readonly Tab[] = ['variables', 'presets', 'log', 'connect'];

/** Why the vault did not load (its file of another version or unreadable,
 * the hub unreachable), with a retry: a file moved away or put back is
 * opened at the next load. */
function LoadError({ code }: { code: string }) {
  const [busy, setBusy] = useState(false);
  const retry = () => {
    setBusy(true);
    void Promise.all([loadVault(), loadRequests()]).finally(() => setBusy(false));
  };
  return (
    <div className="vault-load-error" data-error={code}>
      <ErrorState onRetry={busy ? undefined : retry}>{loadErrorText(code)}</ErrorState>
    </div>
  );
}

/** Says the header when there are no views. */
function Header({ config }: { config: PanelHeaderConfig }) {
  usePanelHeader(config);
  return null;
}

export function VaultPanel() {
  const { status, variables, presets, error, requests, session } = useVault();
  // The tab shown last is shown again (the panel unmounts when another is shown).
  const [saved, setTab] = usePersistentState<Tab>('vault.tab', 'variables');
  const tab: Tab = TABS.includes(saved) ? saved : 'variables';
  // A variable pointed at (a name in the access log) is on the Variables tab.
  const focus = useVaultFocus((s) => s.seq);
  useEffect(() => {
    if (focus) setTab('variables');
  }, [focus, setTab]);
  const [changing, setChanging] = useState(false);
  const [unlockEntry, setUnlockEntry] = useState(false);
  const gateMenu = useGateMenu(changing, setChanging, unlockEntry);
  useEffect(() => {
    void loadVault();
    void loadRequests();
  }, []);
  if (error === 'unavailable') return <EmptyState>{t('vault.unavailable')}</EmptyState>;
  if (!status) return error ? <LoadError code={error} /> : <LoadingState />;
  const pending = Object.values(requests);
  const count: Partial<Record<Tab, number>> = { variables: variables.length, presets: presets.length };
  const tabbed = status.mode === 'passphrase' || variables.length > 0 || presets.length > 0;
  const header: PanelHeaderConfig = { menu: gateMenu };
  const content: Record<Tab, () => ReactNode> = {
    variables: () => <Variables session={session} />,
    presets: () => <Presets session={session} />,
    log: () => <AccessLog />,
    connect: () => <SetupGuide />,
  };
  const views: PanelView[] = TABS.map((id) => ({ id, label: t(`vault.tab.${id}`), badge: count[id], render: content[id] }));
  return (
    <div className="vault">
      <Gate changing={changing} onChanging={setChanging} onUnlockEntry={setUnlockEntry} />
      <div className="vault-body">
        {error && <LoadError code={error} />}
        {pending.length > 0 && (
          <section className="vault-pending" aria-label={t('vault.requests')}>
            {pending.map((r) => (
              <RequestCard key={r.id} req={r} />
            ))}
          </section>
        )}
        {tabbed ? (
          <PanelViews
            id="vault"
            label={t('plugins.vault.title')}
            views={views}
            value={tab}
            onChange={(v) => setTab(v as Tab)}
            header={header}
            bodyClassName="vault-view"
          />
        ) : (
          <Header config={header} />
        )}
      </div>
    </div>
  );
}
