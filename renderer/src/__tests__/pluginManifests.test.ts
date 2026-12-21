// @vitest-environment jsdom
// Only relationships between packages belong here. A manifest's own
// commands, settings and view metadata are exercised by its plugin.
import { describe, expect, it } from 'vitest';
import { localParts } from '../core/hubPlugins.gen';
import { appPlugins } from '../app/plugins';
import * as contracts from '../plugin-host/platform/contracts';
import { commands as coreCommands } from '../commands/commands';
import { builtinCommandOwners } from '../plugin-host/builtins';
import { corePackageCommands } from '../plugin-host/coreCommands';
import registry from '../../../spec/generated/registry.json';

describe('installed contributions', () => {
  it('reserves unique service ids for installed owners and routes lazy requests to those owners', () => {
    const tokens = Object.values(contracts).filter((value) => typeof value === 'object');
    const owners = new Map(tokens.map(({ id, pluginId }) => [id, pluginId]));
    expect(owners.size).toBe(tokens.length);
    const installed = new Set(appPlugins.map((plugin) => plugin.id));
    for (const [id, owner] of owners) expect(installed.has(owner), id).toBe(true);
    for (const plugin of appPlugins) {
      for (const event of plugin.activationEvents ?? []) {
        if (event.startsWith('onService:')) expect(owners.get(event.slice('onService:'.length)), event).toBe(plugin.id);
      }
    }
  });

  it('routes each bindable command to exactly its declared package or the core', () => {
    const declared = registry.commands.map(({ id }) => id);
    expect(Object.keys(builtinCommandOwners).every((id) => declared.includes(id))).toBe(true);
    for (const id of declared) {
      const owners = appPlugins.filter((plugin) => plugin.commands?.[id] || plugin.panels?.some((panel) => panel.command === id));
      const owner = builtinCommandOwners[id];
      const resident = Object.hasOwn(corePackageCommands, id);
      if (resident) {
        expect(owner, id).toBeDefined();
        expect(corePackageCommands[id].run, id).toBeTypeOf('function');
      }
      expect(
        owners.map((plugin) => localParts.get(plugin.id) ?? plugin.id),
        id,
      ).toEqual(owner && !resident ? [owner] : []);
      expect(Object.hasOwn(coreCommands, id), id).toBe(resident || !owner);
    }
  });

  it('discovers each UI in dependency order', () => {
    const ids = appPlugins.map((p) => p.id).filter((id) => !localParts.has(id));
    const descriptors = import.meta.glob<{
      id: string;
      order: number;
      uiRequires?: string[];
      ui?: string;
      panel?: string;
      commands?: string[];
    }>('../../../plugins/*/manifest.json', { eager: true, import: 'default' });
    const declared = Object.values(descriptors).filter((d) => d.ui === 'startup' || d.ui === 'lazy' || d.panel || d.commands?.length);
    expect([...ids].sort()).toEqual(declared.map((d) => d.id).sort());
    // Dependencies can promote another package ahead of its numeric order.
    const required = new Set(Object.values(descriptors).flatMap((d) => d.uiRequires ?? []));
    const byOrder = declared.filter((d) => !required.has(d.id)).sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
    expect(ids.filter((id) => !required.has(id))).toEqual(byOrder.map((d) => d.id));
    for (const entry of declared)
      for (const dependency of entry.uiRequires ?? []) {
        if (ids.includes(dependency)) expect(ids.indexOf(dependency)).toBeLessThan(ids.indexOf(entry.id));
      }
  });
});
