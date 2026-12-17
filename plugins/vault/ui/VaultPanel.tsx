// The variable vault's panel. Under its header the gate's bar (Gate.tsx):
// unlocked with Lock, the passphrase to unlock it, or a card creating the
// vault's passphrase (biometrics are set in the vault's page of Settings:
// Biometrics.tsx). Then four views, each a tab of the header's second row or a
// section of its own (the kit's PanelViews): the variables (Variables.tsx:
// never their values, except one revealed on request), the presets
// (Presets.tsx), the access log (AccessLog.tsx: filtered by machine and
// outcome, by day) and how to connect a coding agent's CLI on each machine
// (SetupGuide.tsx). Each view says its part of a header (New, Select, its
// filter); the panel's "⋯" ends with the gate's items.
import { useEffect, useState, type ReactNode } from 'react';
import {
  EmptyState,
  ErrorState,
  LoadingState,
  PanelViews,
  usePanelHeader,
  usePersistentChoice,
  type PanelHeaderConfig,
  type PanelView,
} from '@workspace/ui';
import { t } from '@host/i18n';
import { isVaultUnlocked, loadErrorText, loadVault, useVault } from './api';
import { Gate, useGateMenu } from './Gate';
import { Variables } from './Variables';
import { Presets } from './Presets';
import { AccessLog } from './AccessLog';
import { SetupGuide } from './SetupGuide';

export { passStrength } from './fields';
import './vault.css';
import { useVaultFocus } from './focus';

const TABS = ['variables', 'presets', 'log', 'connect'] as const;
type Tab = (typeof TABS)[number];

/** Why the vault did not load (its file of another version or unreadable,
 * the hub unreachable), with a retry: a file moved away or put back is
 * opened at the next load. */
function LoadError({ code }: { code: string }) {
  const [busy, setBusy] = useState(false);
  const retry = () => {
    setBusy(true);
    void loadVault().finally(() => setBusy(false));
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
  const { status, variables, presets, error } = useVault();
  // The tab shown last is shown again (the panel unmounts when another is shown).
  const [tab, setTab] = usePersistentChoice('vault.tab', 'variables', TABS);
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
  }, []);
  if (error === 'unavailable') return <EmptyState>{t('vault.unavailable')}</EmptyState>;
  if (!status) return error ? <LoadError code={error} /> : <LoadingState />;
  const unlocked = isVaultUnlocked(status);
  const count: Partial<Record<Tab, number>> = { variables: variables.length, presets: presets.length };
  const tabbed = status.mode === 'passphrase' || variables.length > 0 || presets.length > 0;
  const header: PanelHeaderConfig = { menu: gateMenu };
  const content: Record<Tab, () => ReactNode> = {
    variables: () => <Variables unlocked={unlocked} />,
    presets: () => <Presets unlocked={unlocked} />,
    log: () => <AccessLog />,
    connect: () => <SetupGuide />,
  };
  const views: PanelView<Tab>[] = TABS.map((id) => ({ id, label: t(`vault.tab.${id}`), badge: count[id], render: content[id] }));
  return (
    <div className="vault">
      <Gate changing={changing} onChanging={setChanging} onUnlockEntry={setUnlockEntry} />
      <div className="vault-body">
        {error && <LoadError code={error} />}
        {tabbed ? (
          <PanelViews
            id="vault"
            label={t('plugins.vault.title')}
            views={views}
            value={tab}
            onChange={setTab}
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
