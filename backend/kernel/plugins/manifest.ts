import type { HubManifest } from '#shared/plugins/manifest.ts';

export interface Entry {
  readonly id: string;
  readonly order: number;
  readonly hub?: HubManifest;
  readonly ui?: string;
  readonly machine?: boolean | string;
  readonly desktop?: boolean;
  readonly extension?: boolean;
  readonly panel?: string;
  readonly commands?: readonly unknown[];
  readonly shortcuts?: readonly unknown[];
}

export function needsReload(entry: Entry): boolean {
  return (
    entry.hub?.reload ??
    !!(entry.machine || entry.desktop || entry.extension || entry.ui || entry.panel || entry.commands?.length || entry.shortcuts?.length)
  );
}

/** Group entries into topological readiness levels so an unrelated optional edge
 * cannot move a provider forward. Each level holds entries whose required
 * providers belong strictly to earlier levels, sorted deterministically. */
export function activationLevels<T extends Entry>(entries: readonly T[], { allowMissing = false } = {}): T[][] {
  const pending = new Map(entries.filter((e) => e.hub).map((e) => [e.id, e]));
  const tokens = new Set<string>();
  for (const entry of pending.values()) {
    const hub = entry.hub!;
    for (const token of hub.provides ?? []) {
      const name = entry.id + '.' + token;
      if (tokens.has(name)) throw Error('duplicate service: ' + name);
      tokens.add(name);
    }
    for (const id of [...(hub.requires ?? []), ...(hub.uses ?? [])]) {
      const provider = pending.get(id);
      if ((!provider && !allowMissing) || entry.id === id || (hub.requires?.includes(id) && hub.uses?.includes(id)))
        throw Error('invalid hub dependency: ' + entry.id + ' -> ' + id);
      if (provider && hub.requires?.includes(id) && needsReload(entry) && !needsReload(provider) && provider.hub?.toggle !== false)
        throw Error('reload depends on switchable hot plugin: ' + entry.id + ' -> ' + id);
    }
  }
  const levels: T[][] = [];
  while (pending.size) {
    const ready = [...pending.values()].filter((e) => !e.hub!.requires?.some((id) => pending.has(id)));
    if (!ready.length) throw Error('cyclic hub dependencies: ' + [...pending.keys()].join(', '));
    ready.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
    for (const entry of ready) pending.delete(entry.id);
    levels.push(ready);
  }
  return levels;
}

/** Sort whole readiness levels so an unrelated optional edge cannot move a provider forward. */
export function activationOrder<T extends Entry>(entries: readonly T[], options?: { allowMissing?: boolean }): T[] {
  return activationLevels(entries, options).flat();
}
