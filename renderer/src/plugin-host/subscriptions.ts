// @state plugin-subscriptions | Window, registration and contribution | unload, replacement or last subscriber | reconcile active contributions | release only the retired subscription | Published plugin definitions
// @state-input plugin-catalog | Replacing a definition retires its old contributions
// @state-input plugin-activation | A retired registration can no longer notify consumers
// @state-input effective-settings | A plugin switch changes the visible contributions
import { evidence } from '../platform/diagnosticEvidence';
import { useHubPlugins } from '../core/hubPlugins';
import { useSettings } from '../core/settings';
import type { PluginDef } from './api';
import { DisposableStore, pluginHost, safeInvoke, subscribeSuspendedPlugins } from './platform';
import { activePlugins, allPlugins, catalogReady, enableSetting, pluginEnabled, usePluginList } from './catalog';

type Contribution = {
  key: string;
  source: { subscribe?(changed: () => void): () => void };
};

// A listener belongs to one registration and one contribution. Loading a
// different plugin must not interrupt a title read or a status subscription.
// Install a slot before calling into the plugin: subscribe and dispose may
// both synchronously change the registry.
export function observeContributions(select: (p: PluginDef) => Contribution[], advance?: () => void) {
  interface Slot extends Contribution {
    id: string;
    lifetime: symbol;
    resources: DisposableStore;
    started?: number;
  }
  let released = 0;
  let discarded = 0;
  let cleanupFailures = 0;
  function resources() {
    const now = performance.now();
    let subscriptions = 0;
    let oldestMs = 0;
    for (const slot of slots.values()) {
      if (slot.started === undefined) continue;
      subscriptions++;
      oldestMs = Math.max(oldestMs, Math.round(now - slot.started));
    }
    return { listeners: listeners.size, subscriptions, oldestMs, released, discarded, cleanupFailures };
  }
  const listeners = new Set<() => void>();
  const slots = new Map<string, Slot>();
  let inputs: DisposableStore | undefined;
  // A nested update can request another pass, but cannot publish a
  // partially updated set of listeners.
  let pass: { rescan: boolean; changed: boolean } | undefined;
  let lastEnableKey = '';
  const enableSnapshot = (values = useSettings.getState().values) => {
    const parts: string[] = [];
    for (const p of allPlugins()) {
      const on = pluginEnabled(p, values) ? '1' : '0';
      const key = enableSetting(p);
      const machines = key ? values[key]?.machines : undefined;
      if (machines) {
        const entries = Object.entries(machines)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([m, v]) => `${m}=${v === false ? '0' : '1'}`)
          .join(',');
        parts.push(`${p.id}:${on}:${entries}`);
      } else {
        parts.push(`${p.id}:${on}`);
      }
    }
    return parts.join(';');
  };

  function changed() {
    if (pass) {
      pass.changed = true;
      return;
    }
    advance?.();
    for (const listener of [...listeners]) if (listeners.has(listener)) listener();
  }

  function sync(publish = false) {
    if (pass) {
      pass.rescan = true;
      pass.changed ||= publish;
      return;
    }
    const initial = !inputs;
    const current = (pass = { rescan: false, changed: publish });
    try {
      do {
        current.rescan = false;
        lastEnableKey = enableSnapshot();
        const wanted = new Map<string, Omit<Slot, 'resources'>>();
        if (listeners.size)
          for (const p of activePlugins()) {
            const lifetime = pluginHost.lifetime(p.id);
            if (!lifetime || (p.activate && pluginHost.getState(p.id) === 'deactivated')) continue;
            for (const item of select(p)) wanted.set(p.id + '.' + item.key, { ...item, id: p.id, lifetime });
          }
        for (const [name, slot] of slots) {
          const next = wanted.get(name);
          if (next?.source === slot.source && next.lifetime === slot.lifetime) continue;
          slots.delete(name);
          slot.resources.dispose();
          current.changed = true;
        }
        for (const [name, item] of wanted) {
          if (current.rescan) break;
          if (slots.has(name)) continue;
          const slot: Slot = { ...item, resources: new DisposableStore() };
          slots.set(name, slot);
          current.changed = true;
          const { id, source, key, lifetime } = slot;
          if (!source.subscribe) continue;
          const trace = evidence.begin('plugin-subscription', slot);
          let phase: 'live' | 'invalidated' | 'discarded' | 'failed' = 'live';
          function retire() {
            if (phase !== 'live') return;
            phase = 'invalidated';
            trace(phase);
          }
          const off = safeInvoke(id, key + '.subscribe', () =>
            source.subscribe!(() => {
              if (phase === 'live' && slots.get(name) === slot && pluginHost.lifetime(id) === lifetime) return changed();
              // A callback during teardown can precede the registry update.
              retire();
              if (phase !== 'discarded') {
                phase = 'discarded';
                trace(phase);
              }
              discarded++;
            }),
          );
          if (off) {
            slot.started = performance.now();
            slot.resources.addFn(() => {
              retire();
              try {
                off();
                released++;
              } catch (error) {
                cleanupFailures++;
                throw error;
              }
            });
          } else {
            phase = 'failed';
            trace(phase);
          }
        }
      } while (current.rescan);
    } finally {
      pass = undefined;
    }
    if (!initial && current.changed && listeners.size) changed();
  }

  const subscribe = (fn: () => void) => {
    const listener = () => fn();
    listeners.add(listener);
    if (listeners.size === 1) {
      const store = new DisposableStore();
      store.addFn(usePluginList.subscribe(() => sync(true)));
      store.addFn(
        useSettings.subscribe((next, prev) => {
          if (next.values === prev.values) return;
          const nextKey = enableSnapshot(next.values);
          if (nextKey === lastEnableKey) return;
          lastEnableKey = nextKey;
          sync(true);
        }),
      );
      store.addFn(useHubPlugins.subscribe(() => sync()));
      store.addFn(subscribeSuspendedPlugins(sync));
      store.addFn(
        pluginHost.subscribeState(() => {
          // definePlugins publishes the list after registering all of its entries.
          if (catalogReady()) sync();
        }),
      );
      sync();
      inputs = store;
    }
    return () => {
      if (!listeners.delete(listener) || listeners.size) return;
      inputs?.dispose();
      inputs = undefined;
      sync();
    };
  };
  return Object.assign(subscribe, { resources });
}
