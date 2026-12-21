// An explicit observation only. Terminal state can change at any time,
// including through another hub that shares the machine.
import { useLayoutEffect, useReducer } from 'react';
import { observeConnection } from './connection';
import { SettingItem } from '@host/settingItem';
import { t } from '@host/i18n';
import { answer, request } from '@host/http';
import type { MachineState } from '@host/machine';
import { useStore } from '@host/windowState';
import { observeCore } from './coreActivity';
import { when } from '@workspace/ui/time';

type Snapshot = {
  host: string;
  instance: string;
  state: 'legacy-empty' | 'legacy-occupied' | 'internal';
  live: number;
  chatHosts: number;
  layoutVersion: number;
  chatActivity: 'busy' | 'idle' | 'unknown';
};
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

// Older nodes can answer a status request without an inventory. Never
// infer zero occupancy from the service being stopped or a partial reply.
function snapshot(reply: { running?: boolean; kind?: string; inventory?: Partial<Snapshot> }): Snapshot | undefined {
  const v = reply?.inventory;
  if (
    reply?.running !== true ||
    !v ||
    typeof v.host !== 'string' ||
    !v.host ||
    typeof v.instance !== 'string' ||
    !count(v.live) ||
    !count(v.chatHosts) ||
    !count(v.layoutVersion)
  )
    return;
  const state =
    reply.kind === 'internal'
      ? 'internal'
      : reply.kind === 'herdr-core'
        ? v.live || v.chatHosts
          ? 'legacy-occupied'
          : 'legacy-empty'
        : undefined;
  if (!state || v.state !== state) return;
  const chatActivity = v.chatHosts === 1 && (v.chatActivity === 'busy' || v.chatActivity === 'idle') ? v.chatActivity : 'unknown';
  return { state, host: v.host, instance: v.instance, layoutVersion: v.layoutVersion, live: v.live, chatHosts: v.chatHosts, chatActivity };
}

type Check = { kind: 'checking'; at: number };
type Inspection = { kind: 'idle' } | Check | { kind: 'observed'; at: number; value?: Snapshot };
type Event = { kind: 'reset' } | Check | { kind: 'finished'; check: Check; value?: Snapshot };

function transition(state: Inspection, event: Event): Inspection {
  switch (event.kind) {
    case 'reset':
      return { kind: 'idle' };
    case 'checking':
      return state.kind === 'checking' ? state : event;
    case 'finished':
      return state === event.check ? { kind: 'observed', at: state.at, value: event.value } : state;
  }
}

export function CoreInventory({ machine: m, busy }: { machine: MachineState; busy: boolean }) {
  const connected = useStore((s) => s.connected);
  const [state, dispatch] = useReducer(transition, { kind: 'idle' });
  useLayoutEffect(() => {
    const reset = () => dispatch({ kind: 'reset' });
    const offCore = observeCore(m.id, reset);
    const offConnection = observeConnection(m.id, reset);
    const offStatus = useStore.subscribe((next, prev) => {
      const a = prev.machines[m.id]?.hc,
        b = next.machines[m.id]?.hc;
      if (a?.kind !== b?.kind || a?.state !== b?.state || a?.version !== b?.version) reset();
    });
    return () => {
      offCore();
      offConnection();
      offStatus();
    };
  }, [m.id]);

  useLayoutEffect(() => {
    if (state.kind !== 'checking') return;
    const controller = new AbortController();
    const { signal } = controller;
    const finish = (value?: Snapshot) => {
      if (!signal.aborted) dispatch({ kind: 'finished', check: state, value });
    };
    void request('/api/m/' + encodeURIComponent(m.id) + '/hc?inventory=1', {
      signal,
      cache: 'no-store',
    })
      .then((r) => answer<Parameters<typeof snapshot>[0]>(r))
      .then(snapshot)
      .then(finish, () => finish());
    return () => controller.abort();
  }, [m.id, state]);
  const online = connected && m.status === 'ready';
  const pending = state.kind === 'checking';
  const result = state.kind === 'observed' ? state : undefined;
  const v = result?.value;
  return (
    <SettingItem
      data-row="inventory"
      title={t('core.inventory.title')}
      description={t(online ? 'core.inventory.note' : 'core.inventory.offline')}
      control={
        <button type="button" disabled={!online || busy || pending} onClick={() => dispatch({ kind: 'checking', at: Date.now() })}>
          {t(pending ? 'core.inventory.checking' : 'core.inventory.check')}
        </button>
      }
      wide={
        result && (
          <div role="status" className="setting-desc core-inventory">
            <strong>
              {t('core.inventory.observed', { time: when(result.at) })} · {t(v ? `core.inventory.${v.state}` : 'core.inventory.unknown')}
            </strong>
            {v && (
              <>
                <div>
                  {t('core.inventory.identity', {
                    host: v.host,
                    instance: v.instance || t('core.inventory.default'),
                    version: v.layoutVersion,
                  })}
                </div>
                <div>
                  {t('core.inventory.counts', { live: v.live, hosts: v.chatHosts })}
                  {v.chatHosts > 0 && <> · {t(`core.inventory.chat.${v.chatActivity}`)}</>}
                </div>
                {v.state !== 'internal' && <div>{t('core.inventory.drain')}</div>}
              </>
            )}
          </div>
        )
      }
    />
  );
}
