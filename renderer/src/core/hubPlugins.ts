import type { UiCapabilities } from '@workspace/hub-contract/plugins';
import { localParts } from './hubPlugins.gen';
import { create } from 'zustand';
import { acceptPlugins, type PluginsDocument } from '@workspace/client-core/plugins';
import { waitForDelay } from '@workspace/client-core/retry';

export type HubPlugin = PluginsDocument['plugins'][number];

interface Runtime {
  local?: UiCapabilities;
  document?: PluginsDocument;
  /** Keep an already mounted editor during a generation change. Its work
   * is paused until the replacement is active. */
  retained: ReadonlySet<string>;
}

export const useHubPlugins = create<Runtime>(() => ({ retained: new Set() }));

// The local catalog includes packages waiting for a matching workspace
// release. Only the Workbench can report that its contribution mounted.
type Mount = { digest: string; state: 'mounted' | 'failed' };
export const usePackageMounts = create<{ entries: ReadonlyMap<string, Mount> }>(() => ({ entries: new Map() }));

export function pluginRow(id: string, state = useHubPlugins.getState()) {
  return state.document?.plugins.find((p) => p.id === id);
}

// The registration owns the association. Replacing a contribution with
// an independent one of the same name cannot transfer its hub binding.
type Registration = { readonly id: string };
const managed = new WeakSet<Registration>();
export const bindHubPlugin = (owner: Registration) => managed.add(owner);
export const hasHubPlugin = (owner: Registration) => managed.has(owner);

export function activation(id: string, state = useHubPlugins.getState()) {
  if (localParts.has(id)) {
    const seq = state.local?.available[id];
    return seq ? state.local!.bootId + '/' + seq : undefined;
  }
  const row = pluginRow(id, state);
  if (row?.state.kind !== 'active') return;
  return state.document!.bootId + '/' + row.state.activation.seq;
}

export function onHubActivation(id: string, changed: (active: boolean) => void) {
  return useHubPlugins.subscribe((next, prev) => {
    const current = activation(id, next);
    if (current !== activation(id, prev)) changed(!!current);
  });
}

export function retainingPlugin(id: string) {
  return useHubPlugins.getState().retained.has(id);
}

export function refreshPlugins(raw: unknown) {
  const current = useHubPlugins.getState().document;
  const next = acceptPlugins(current, raw);
  if (current && next && current !== next) publish(next);
}

function publish(document: PluginsDocument) {
  const prior = useHubPlugins.getState();
  const retained = new Set<string>();
  for (const p of document.plugins) {
    if (p.state.kind === 'active' || (!prior.retained.has(p.id) && !activation(p.id, prior))) continue;
    if (
      p.applied &&
      (p.state.kind === 'retiring' ||
        p.state.kind === 'activating' ||
        (p.state.kind === 'off' && document.restart && document.restart.phase !== 'finished'))
    )
      retained.add(p.id);
  }
  useHubPlugins.setState({ document, retained });
}

/** The /ws attempt owns both the snapshot request and subsequent pushes.
 * Keep the previous view across a dropped socket until this attempt answers. */
export function pluginFeed() {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let received = false;
  const receive = (raw: unknown) => {
    if (signal.aborted) return;
    const current = received ? useHubPlugins.getState().document : undefined;
    const next = acceptPlugins(current, raw);
    if (!next || next === current) return;
    received = true;
    publish(next);
  };
  void (async () => {
    let backoff = 500;
    while (!signal.aborted && !received) {
      try {
        const response = await fetch('/api/plugins', { cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
        if (response.ok) receive(await response.json());
      } catch {
        // A push may have arrived while this read was in flight.
      }
      if (received || !(await waitForDelay(backoff, signal))) return;
      backoff = Math.min(10_000, backoff * 2);
    }
  })();
  return { receive, close: () => lifetime.abort() };
}
