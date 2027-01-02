// @state remote-settings | Settings visit and section | remote change or new visit | reload affected sections | release pending reads at visit end | Hub remote configuration and device registry
import { useCallback, useEffect, useRef, useState } from 'react';
import { conn } from '@host/connection';
import { readOwner } from '@host/listReader';
import { subscribeAccessChanges, useAccess } from '@host/access';
import { accessErrorText, fetchAccessSnapshot, type PairingSnapshot, type ApiResult } from './accessApi';
import { TabPanel, Tabs } from '@workspace/ui';
import { t, type MessageKey } from '@host/i18n';
import { useStore } from '@host/windowState';
import { fetchPairedDevices, type PairedDevicesSnapshot } from './devicesApi';
import { oneOf, useSettingsMemory } from '@host/settingsMemory';
import type { CorePageProps } from '@host/settingsPages';
import { DevicesTab } from './DevicesTab';
import { PairDeviceDialog } from './PairDeviceDialog';
import { PairingTab } from './PairingTab';
import { PublishingTab } from './PublishingTab';
import { fetchPairCodes, fetchRemoteStatus, PairCodeState, type PairCodesSnapshot, type RemoteStatus } from './remoteApi';
import './remote.css';

import { REMOTE_PAGE } from './pages';
export { REMOTE_PAGE };

export const RemoteTab = { Publishing: 'publishing', Pairing: 'pairing', Devices: 'devices' } as const;
export type RemoteTab = (typeof RemoteTab)[keyof typeof RemoteTab];
export const REMOTE_TABS: readonly RemoteTab[] = [RemoteTab.Publishing, RemoteTab.Pairing, RemoteTab.Devices];

export function RemotePage({ visit }: CorePageProps) {
  const identity = useAccess(({ client, deviceClass, user }) => JSON.stringify([client, deviceClass, user]));
  return (
    <div className="remote-page" data-testid="remote-page">
      <h2 className="settings-page-title">{t('settings.section.remote')}</h2>
      <p className="setting-desc">{t('remote.intro')}</p>
      <RemoteSettings key={identity} visit={visit} />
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
  access: PairingSnapshot;
}
type Slots = { [P in Part]: { value?: Loaded[P]; error?: string } };

const LOADERS: { [P in Part]: (signal: AbortSignal) => Promise<ApiResult<Loaded[P]>> } = {
  status: fetchRemoteStatus,
  codes: fetchPairCodes,
  devices: fetchPairedDevices,
  access: fetchAccessSnapshot,
};

const deviceParts = ['status', 'devices'] as const;

/** What an {t: 'access'} event of a kind changed; any other kind, everything. */
const CHANGED: Partial<Record<string, readonly Part[]>> = {
  pair_code: ['codes', 'status', 'devices'],
  pair_request: ['access', 'status', 'devices'],
  remote: deviceParts,
  devices: deviceParts,
};

/** The Hub omits its publisher when remote endpoints are unavailable. */
const UNSUPPORTED: ReadonlySet<string> = new Set(['not_found', 'http_404']);

function failureText(part: Part, code: string): string {
  if (part === 'status' && UNSUPPORTED.has(code)) return t('remote.unsupported');
  return accessErrorText(code);
}

/** The page's data, loaded when shown and again as the hub says it changed. */
function useRemoteData(visit: number): [Slots, (parts?: readonly Part[]) => void] {
  const [slots, setSlots] = useState<Slots>({ status: {}, codes: {}, devices: {}, access: {} });
  const pending = useRef<((parts: readonly Part[]) => void) | null>(null);
  const load = useCallback((parts: readonly Part[] = PARTS) => pending.current?.(parts), []);
  useEffect(() => {
    const requests = readOwner<Part, ApiResult<Loaded[Part]>>(
      (part, signal) => LOADERS[part](signal),
      (res, part) =>
        setSlots((s) => ({
          ...s,
          [part]: res.ok ? { value: res.data } : { value: s[part].value, error: failureText(part, res.error) },
        })),
      () => {}, // All four clients return failures as ApiResult.
    );
    pending.current = (parts) => {
      for (const part of parts) void requests.load(part, part, 'refresh');
    };
    const stopSessions = conn.onEvent('device.sessions', () => load(deviceParts));
    const stop = subscribeAccessChanges((ev) => load(CHANGED[ev.kind ?? ''] ?? PARTS));
    load();
    return () => {
      pending.current = null;
      stopSessions();
      stop();
      requests.reset();
    };
  }, [load, visit]);
  return [slots, load];
}

function RemoteSettings({ visit }: { visit: number }) {
  const asked = useStore((s) => REMOTE_TABS.find((tab) => tab === s.settingsTab?.view.row));
  // The tab shown last is shown again (settings/memory.ts), unless asked for one.
  const [tab, setTab] = useSettingsMemory<RemoteTab>('remote.tab', RemoteTab.Publishing, oneOf(REMOTE_TABS), asked);
  const [pairing, setPairing] = useState(false);
  const [error, setError] = useState<string>();
  const [slots, load] = useRemoteData(visit);

  const go = (next: RemoteTab) => {
    setTab(next);
    setError(undefined);
  };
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
        ) : (
          <DevicesTab
            devices={slots.devices.value}
            fingerprint={slots.status.value?.fingerprint}
            error={slots.devices.error}
            onChanged={() => load(['devices'])}
          />
        )}
      </TabPanel>
      {pairing && (
        <PairDeviceDialog
          status={slots.status.value}
          onClose={() => setPairing(false)}
          onChanged={() => load(['access', 'devices', 'status'])}
          onPublishing={() => {
            setPairing(false);
            go(RemoteTab.Publishing);
          }}
        />
      )}
    </>
  );
}
