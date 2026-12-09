// The variable vault's panel in the right sidebar. At the top, the gate
// (Gate.tsx): creating the vault's passphrase, unlocking this page's
// session with it or with biometrics, or the session's bar with the
// auto-lock's countdown and the lock (biometrics are set in the vault's
// page of Settings: Biometrics.tsx). Then requests waiting for an answer
// and three tabs: the
// variables (Variables.tsx: never their values, except one revealed on
// request; an editor in a dialog), the access log (AccessLog.tsx: filtered
// by machine and outcome, by day) and how to connect a coding agent's CLI
// on each machine (SetupGuide.tsx).
import { useEffect, useId, useState } from 'react';
import { History, Layers, Plug, Variable as VariableIcon, type LucideIcon } from 'lucide-react';
import { EmptyState, ErrorState, LoadingState, PanelActions, TabPanel, Tabs, usePersistentState } from '../../ui';
import { t } from '../../i18n';
import { loadErrorText, loadRequests, loadVault, useVault } from './api';
import { RequestCard } from './Approvals';
import { Gate } from './Gate';
import { Variables } from './Variables';
import { Presets } from './Presets';
import { AccessLog } from './AccessLog';
import { SetupGuide } from './SetupGuide';

export { passStrength } from './fields';
import './vault.css';
import { useVaultFocus } from './focus';

type Tab = 'variables' | 'presets' | 'log' | 'connect';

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

const TABS: ReadonlyArray<readonly [Tab, LucideIcon]> = [
  ['variables', VariableIcon],
  ['presets', Layers],
  ['log', History],
  ['connect', Plug],
];

export function VaultPanel() {
  const { status, variables, presets, error, requests, session } = useVault();
  // The tab shown last is shown again (the panel unmounts when another is shown).
  const [saved, setTab] = usePersistentState<Tab>('vault.tab', 'variables');
  const tab: Tab = TABS.some(([id]) => id === saved) ? saved : 'variables';
  // A variable pointed at (a name in the access log) is on the Variables tab.
  const focus = useVaultFocus((s) => s.seq);
  useEffect(() => {
    if (focus) setTab('variables');
  }, [focus, setTab]);
  const idBase = useId();
  useEffect(() => {
    void loadVault();
    void loadRequests();
  }, []);
  if (error === 'unavailable') return <EmptyState>{t('vault.unavailable')}</EmptyState>;
  if (!status) return error ? <LoadError code={error} /> : <LoadingState />;
  const pending = Object.values(requests);
  const count: Partial<Record<Tab, number>> = { variables: variables.length, presets: presets.length };
  const name = (id: Tab) =>
    id === 'variables'
      ? t('vault.tab.variables', { n: variables.length })
      : id === 'presets'
        ? t('vault.tab.presets', { n: presets.length })
        : t(`vault.tab.${id}`);
  const tabbed = status.mode === 'passphrase' || variables.length > 0 || presets.length > 0;
  return (
    <div className="vault">
      {tabbed && (
        <PanelActions>
          <span className="vault-tabs">
            <Tabs<Tab>
              size="sm"
              idBase={idBase}
              aria-label={t('plugins.vault.title')}
              value={tab}
              onChange={setTab}
              tabs={TABS.map(([id, Icon]) => ({
                value: id,
                label: (
                  <span title={name(id)} data-tab={id}>
                    <Icon aria-hidden />
                    <span className="vault-tab-name">{name(id)}</span>
                  </span>
                ),
                badge: count[id] !== undefined ? <span aria-hidden>{count[id]}</span> : undefined,
              }))}
            />
          </span>
        </PanelActions>
      )}
      {error && <LoadError code={error} />}
      <Gate />
      {pending.length > 0 && (
        <section className="vault-pending" aria-label={t('vault.requests')}>
          {pending.map((r) => (
            <RequestCard key={r.id} req={r} />
          ))}
        </section>
      )}
      {tabbed && (
        <TabPanel idBase={idBase} value={tab}>
          {tab === 'variables' && <Variables session={session} />}
          {tab === 'presets' && <Presets session={session} />}
          {tab === 'log' && <AccessLog />}
          {tab === 'connect' && <SetupGuide />}
        </TabPanel>
      )}
    </div>
  );
}
