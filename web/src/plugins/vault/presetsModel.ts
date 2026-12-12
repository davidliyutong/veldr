// Pure vault preset and workspace-link helpers reading directly from useVault.
import { useVault, type VaultState, type VaultWorkspaceLink } from './api';

export interface WorkspacePresetSummary {
  id: string;
  name: string;
  description?: string;
  variables: string[];
  groups: string[];
  /** Existing vault variable names resolved from variables + groups. */
  resolved: string[];
  /** Referenced variable names that no longer exist in the vault. */
  missing: string[];
}

const EMPTY_IDS: string[] = [];

/** Key indexing a workspace's linked presets. */
export const workspaceKey = (machine: string, workspace: string): string => `${machine}\n${workspace}`;

/** Preset ids linked to (machine, workspace). */
export function workspacePresetIds(
  machine: string,
  workspace: string,
  workspaceLinks: readonly VaultWorkspaceLink[] = useVault.getState().workspaceLinks,
): string[] {
  const found = workspaceLinks.find((l) => l.machine === machine && l.workspace === workspace);
  return found && found.presets.length ? found.presets : EMPTY_IDS;
}

/** Human-readable names of the presets linked to (machine, workspace). */
export function workspacePresetNames(
  machine: string,
  workspace: string,
  state: Pick<VaultState, 'workspaceLinks' | 'presets'> = useVault.getState(),
): string[] {
  const ids = workspacePresetIds(machine, workspace, state.workspaceLinks);
  if (!ids.length) return [];
  const byId = new Map(state.presets.map((p) => [p.id, p.name]));
  return ids.map((id) => byId.get(id) ?? id);
}

/** Resolves a preset's variables and groups against the known vault variables. */
export function resolvePresetSummary(
  preset: { id: string; name: string; description?: string; variables: string[]; groups: string[] },
  variables: ReadonlyArray<{ name: string; group?: string }>,
): WorkspacePresetSummary {
  const byName = new Map(variables.map((v) => [v.name, v]));
  const byGroup = new Map<string, string[]>();
  for (const v of variables) {
    if (!v.group) continue;
    const list = byGroup.get(v.group) ?? [];
    list.push(v.name);
    byGroup.set(v.group, list);
  }
  const resolved: string[] = [];
  const seen = new Set<string>();
  const missing: string[] = [];
  const seenMissing = new Set<string>();
  for (const gid of preset.groups) {
    for (const name of byGroup.get(gid) ?? []) {
      if (!seen.has(name)) {
        seen.add(name);
        resolved.push(name);
      }
    }
  }
  for (const name of preset.variables) {
    if (byName.has(name)) {
      if (!seen.has(name)) {
        seen.add(name);
        resolved.push(name);
      }
    } else if (!seenMissing.has(name)) {
      seenMissing.add(name);
      missing.push(name);
    }
  }
  return {
    id: preset.id,
    name: preset.name,
    ...(preset.description ? { description: preset.description } : {}),
    variables: preset.variables,
    groups: preset.groups,
    resolved,
    missing,
  };
}
