import { useEffect, useRef } from 'react';
import { useAccess } from '@host/access';
import { clearProviderReads, invalidateMachineModels, modelKey, resumeProviders, useProviders } from '@host/owned/providers';
import { onReconnect } from '@host/reconnect';
import { shareResident } from '@host/resident';
import { useStore } from '@host/windowState';
import type { ProviderView } from '../shared/contract.ts';

export const installDiscovery = shareResident((own) => {
  const reset = () => {
    clearProviderReads();
    resumeProviders();
  };
  own(clearProviderReads);
  own(useAccess.subscribe(reset));
  own(onReconnect(reset));
  own(
    useStore.subscribe((next, previous) => {
      if (next.machines === previous.machines) return;
      const retired = new Set<string>();
      for (const id of Object.keys(previous.machines)) {
        const before = previous.machines[id];
        const after = next.machines[id];
        if (
          !after ||
          before.kind !== after.kind ||
          before.target !== after.target ||
          (before.status === 'ready') !== (after.status === 'ready')
        )
          retired.add(id);
      }
      if (retired.size) invalidateMachineModels(retired);
    }),
  );
  resumeProviders();
});

/** A new consumer can retry a transient failure. A publication to a
 * mounted consumer only triggers a read when its result was invalidated. */
export function useModelLists(entries: readonly ProviderView[], machine: string | undefined) {
  const models = useProviders((s) => s.models);
  const ready = useStore((s) => !machine || s.machines[machine]?.status === 'ready');
  const inView = useRef(new Set<string>());
  useEffect(() => {
    const keys = new Set<string>();
    for (const entry of entries) {
      const target = entry.type === 'agent' ? machine : undefined;
      if (target && !ready) continue;
      const key = modelKey(entry.id, target);
      keys.add(key);
      if (!models[key] || !inView.current.has(key)) useProviders.getState().ensureModels(entry.id, target);
    }
    inView.current = keys;
  }, [entries, machine, models, ready]);
  return { models, ready };
}
