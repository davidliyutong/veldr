// Settings › Remote Access (docs/features/46-remote-mode.md, 08): the
// hub's own page for reaching it from other devices, the same for the
// desktop app's built-in hub and for a remote hub the app is connected to.
// Every caller sees their own access; administrators get its tabs:
// Publishing (identity, SSH, WSS), Pairing (the pairing modes, codes and
// requests, and the dialog that pairs a device), Devices (the paired ones)
// and Users & Access (users, grants, resource tags). What it shows follows
// the hub: each {t: 'access'} event on /ws reloads what its kind changed.
// Opened at a place (openSettings({page: REMOTE_PAGE, row})), it shows
// that tab: `pairing`, or `access/grants` for a sub-tab; otherwise the tab
// shown last.
import { useCallback, useEffect, useRef, useState } from 'react';
import { loadCapabilities, subscribeAccessChanges, useAccess } from '../../access';
import { accessErrorText, fetchAccessSnapshot, type AccessAdminSnapshot, type ApiResult } from '../../accessApi';
import { TabPanel, Tabs } from '../../ui';
import { t, type MessageKey } from '../../i18n';
import { useStore } from '../../state/store';
import { fetchPairedDevices, type PairedDevicesSnapshot } from '../hubs/devicesApi';
import { oneOf, useSettingsMemory } from '../settings/memory';
import type { CorePageProps } from '../settings/pages';
import { AccessSummary } from './AccessSummary';
import { DevicesTab } from './DevicesTab';
import { PairDeviceDialog, PairTarget } from './PairDeviceDialog';
import { PairingTab } from './PairingTab';
import { PublishingTab } from './PublishingTab';
import { fetchPairCodes, fetchRemoteStatus, PairCodeState, type PairCodesSnapshot, type RemoteStatus } from './remoteApi';
import { AccessTab, ACCESS_TABS, UsersAccess } from './UsersAccess';
import './remote.css';

export const REMOTE_PAGE = 'remote';

export const RemoteTab = { Publishing: 'publishing', Pairing: 'pairing', Devices: 'devices', Access: 'access' } as const;
export type RemoteTab = (typeof RemoteTab)[keyof typeof RemoteTab];
export const REMOTE_TABS: readonly RemoteTab[] = [RemoteTab.Publishing, RemoteTab.Pairing, RemoteTab.Devices, RemoteTab.Access];

/** A place of the page as a row of openSettings: a tab, or `access/<sub-tab>`. */
export const remoteRow = (tab: RemoteTab, sub?: AccessTab): string => (sub ? `${tab}/${sub}` : tab);

function placeOf(row: string | undefined): { tab: RemoteTab; sub?: AccessTab } | undefined {
  if (!row) return undefined;
  const [tab, sub] = row.split('/');
  if (!(REMOTE_TABS as readonly string[]).includes(tab)) return undefined;
  return { tab: tab as RemoteTab, sub: (ACCESS_TABS as readonly string[]).includes(sub) ? (sub as AccessTab) : undefined };
}

/** Opens Settings › Remote Access at a tab. */
export function openRemoteAccess(tab: RemoteTab = RemoteTab.Publishing, sub?: AccessTab): void {
  useStore.getState().openSettings({ page: REMOTE_PAGE, row: remoteRow(tab, sub) });
}

export function RemotePage({ visit }: CorePageProps) {
  const canManage = useAccess((s) => s.capabilities?.canAdmin === true);
  useEffect(() => {
    void loadCapabilities();
  }, [visit]);
  return (
    <div className="remote-page" data-testid="remote-page">
      <h2 className="settings-page-title">{t('settings.section.remote')}</h2>
      <p className="setting-desc">{t('remote.intro')}</p>
      {canManage ? (
        <RemoteAdmin visit={visit} />
      ) : (
        <>
          <AccessSummary />
          <p className="settings-note">{t('remote.adminRequired')}</p>
        </>
      )}
    </div>
  );
}

/** What the page loads from the hub, each part on its own. */
type Part = 'status' | 'codes' | 'devices' | 'access';
const PARTS: readonly Part[] = ['status', 'codes', 'devices', 'access'];
interface Loaded {
  status: RemoteStatus;
  codes: PairCodesSnapshot;
  devices: PairedDevicesSnapshot;
  access: AccessAdminSnapshot;
}
type Slots = { [P in Part]: { value?: Loaded[P]; error?: string } };

const LOADERS: { [P in Part]: () => Promise<ApiResult<Loaded[P]>> } = {
  status: fetchRemoteStatus,
  codes: fetchPairCodes,
  devices: fetchPairedDevices,
  access: fetchAccessSnapshot,
};

/** What an {t: 'access'} event of a kind changed; any other kind, everything. */
const CHANGED: Partial<Record<string, readonly Part[]>> = {
  pair_code: ['codes', 'status', 'devices'],
  pair_request: ['access', 'status', 'devices'],
  remote: ['status', 'devices'],
  devices: ['status', 'devices'],
  user: ['access'],
  grant: ['access'],
  tags: ['access'],
};

/** A hub without remote publishing (an earlier release) has no /api/remote. */
const UNSUPPORTED: ReadonlySet<string> = new Set(['not_found', 'http_404']);

function failureText(part: Part, code: string): string {
  if (part !== 'access' && UNSUPPORTED.has(code)) return t('remote.unsupported');
  return accessErrorText(code);
}

/** The page's data, loaded when shown and again as the hub says it changed. */
function useRemoteData(visit: number): [Slots, (parts?: readonly Part[]) => void] {
  const [slots, setSlots] = useState<Slots>({ status: {}, codes: {}, devices: {}, access: {} });
  // Only the answer to the latest request of a part is kept.
  const seq = useRef<Record<Part, number>>({ status: 0, codes: 0, devices: 0, access: 0 });
  const load = useCallback((parts: readonly Part[] = PARTS) => {
    for (const part of parts) {
      const n = ++seq.current[part];
      void (LOADERS[part] as () => Promise<ApiResult<unknown>>)().then((res) => {
        if (seq.current[part] !== n) return;
        setSlots((s) => ({
          ...s,
          [part]: res.ok ? { value: res.data } : { value: s[part].value, error: failureText(part, res.error) },
        }));
      });
    }
  }, []);
  useEffect(() => load(), [load, visit]);
  useEffect(() => subscribeAccessChanges((ev) => load(CHANGED[ev.kind ?? ''] ?? PARTS)), [load]);
  return [slots, load];
}

function RemoteAdmin({ visit }: { visit: number }) {
  const asked = useStore((s) => s.settingsTab?.view.row);
  // The tab shown last is shown again (settings/memory.ts), unless asked for one.
  const [tab, setTab] = useSettingsMemory<RemoteTab>('remote.tab', RemoteTab.Publishing, oneOf(REMOTE_TABS), placeOf(asked)?.tab);
  const [sub, setSub] = useSettingsMemory<AccessTab>('remote.access', AccessTab.Users, oneOf(ACCESS_TABS), placeOf(asked)?.sub);
  const [pairing, setPairing] = useState(false);
  const [error, setError] = useState<string>();
  const [slots, load] = useRemoteData(visit);

  useEffect(() => {
    const p = placeOf(asked);
    if (!p) return;
    setTab(p.tab);
    if (p.sub) setSub(p.sub);
  }, [asked]);

  const go = (next: RemoteTab, nextSub?: AccessTab) => {
    setTab(next);
    if (nextSub) setSub(nextSub);
    setError(undefined);
  };

  // What waits for an administrator: pairing requests and claimed codes.
  const waiting =
    (slots.access.value?.pendingPairRequests.length ?? 0) +
    (slots.codes.value?.codes.filter((c) => c.state === PairCodeState.Claimed).length ?? 0);

  return (
    <>
      <Tabs<RemoteTab>
        idBase="remote"
        data-remote-tabs=""
        tabs={REMOTE_TABS.map((id) => ({
          value: id,
          label: t(`remote.tab.${id}` as MessageKey),
          ...(id === RemoteTab.Pairing && waiting > 0 ? { badge: waiting } : {}),
        }))}
        value={tab}
        aria-label={t('settings.section.remote')}
        onChange={go}
      />
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
      <TabPanel idBase="remote" value={tab}>
        {tab === RemoteTab.Publishing ? (
          <PublishingTab status={slots.status.value} error={slots.status.error} onChanged={() => load(['status'])} />
        ) : tab === RemoteTab.Pairing ? (
          <PairingTab
            status={slots.status.value}
            codes={slots.codes.value}
            codesError={slots.codes.error}
            accessError={slots.access.error}
            access={slots.access.value}
            onPair={() => setPairing(true)}
            onError={setError}
            onChanged={() => load()}
          />
        ) : tab === RemoteTab.Devices ? (
          <DevicesTab
            devices={slots.devices.value}
            users={slots.access.value?.users}
            fingerprint={slots.status.value?.fingerprint}
            error={slots.devices.error}
            onChanged={() => load(['devices'])}
          />
        ) : (
          <UsersAccess
            snapshot={slots.access.value}
            loadError={slots.access.error}
            tab={sub}
            onTab={setSub}
            onError={setError}
            onChanged={() => load(['access'])}
          />
        )}
      </TabPanel>
      {pairing && (
        <PairDeviceDialog
          status={slots.status.value}
          users={slots.access.value?.users ?? []}
          grants={slots.access.value?.grants ?? []}
          onClose={() => setPairing(false)}
          onChanged={() => load(['access', 'devices', 'status'])}
          onGo={(target) => {
            setPairing(false);
            if (target === PairTarget.Grants) go(RemoteTab.Access, AccessTab.Grants);
            else go(RemoteTab.Publishing);
          }}
        />
      )}
    </>
  );
}
