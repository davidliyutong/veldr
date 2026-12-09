// Groups, presets, workspace links and authenticated workspace env resolution
// for the variable vault store.
import { randomBytes } from 'node:crypto';
import { formatRFC3339 } from '#shared/lib/times.ts';
import { open } from '../crypto.ts';
import { sealPolicy } from './file.ts';
import {
  adOf,
  ALL_MACHINES,
  dedupe,
  err,
  MAX_DESCRIPTION,
  MAX_ENTRIES,
  MAX_GROUPS,
  MAX_PRESETS,
  MAX_PRESETS_PER_WORKSPACE,
  MAX_WORKSPACE_LINKS,
  validEntityId,
  validLabel,
  validMachineID,
  validName,
  validWorkspaceId,
  type FileState,
  type Group,
  type GroupUpdate,
  type Preset,
  type PresetUpdate,
  type ResolvedWorkspaceEnv,
  type StoreInternal,
  type StoreVerifier,
  type WorkspaceLink,
} from './types.ts';

/** Variable groups sorted by name. */
export function listGroups(f: FileState): Group[] {
  return f.groups.map((g) => ({ ...g })).sort((a, b) => a.name.localeCompare(b.name));
}

export function getGroup(f: FileState, id: string): Group | undefined {
  const g = f.groups.find((x) => x.id === id);
  return g ? { ...g } : undefined;
}

/** Creates a variable group (needs an unlocked vault). */
export async function createGroupOp(ctx: StoreInternal, input: { name: string; description?: string }): Promise<Group> {
  const name = input.name.trim();
  const description = input.description?.trim() ?? '';
  if (!validLabel(name)) throw err.invalid('group name');
  if (Buffer.byteLength(description) > MAX_DESCRIPTION) throw err.invalid(`description longer than ${MAX_DESCRIPTION} bytes`);
  return ctx.run(async () => {
    const k = ctx.need();
    const f0 = ctx.getState();
    if (f0.groups.length >= MAX_GROUPS) throw err.tooManyGroups();
    if (f0.groups.some((g) => g.name.toLowerCase() === name.toLowerCase())) throw err.groupExists();
    await ctx.applyForgotten(k);
    const now = formatRFC3339(ctx.now());
    const group: Group = {
      id: 'g' + randomBytes(8).toString('hex'),
      name,
      ...(description ? { description } : {}),
      created: now,
      updated: now,
    };
    ctx.commit({ groups: [...ctx.getState().groups, group] });
    return { ...group };
  });
}

/** Renames or updates a group's description. */
export async function updateGroupOp(ctx: StoreInternal, id: string, u: GroupUpdate): Promise<Group> {
  if (!validEntityId(id)) throw err.groupNotFound();
  const name = u.name !== undefined ? u.name.trim() : undefined;
  const description = u.description !== undefined ? u.description.trim() : undefined;
  if (name !== undefined && !validLabel(name)) throw err.invalid('group name');
  if (description !== undefined && Buffer.byteLength(description) > MAX_DESCRIPTION)
    throw err.invalid(`description longer than ${MAX_DESCRIPTION} bytes`);
  return ctx.run(async () => {
    const k = ctx.need();
    const cur = ctx.findGroup(id);
    if (!cur) throw err.groupNotFound();
    if (name !== undefined && ctx.getState().groups.some((g) => g.id !== id && g.name.toLowerCase() === name.toLowerCase()))
      throw err.groupExists();
    await ctx.applyForgotten(k);
    const next: Group = {
      ...cur,
      ...(name !== undefined ? { name } : {}),
      ...(description !== undefined ? (description ? { description } : { description: undefined }) : {}),
      updated: formatRFC3339(ctx.now()),
    };
    if (!next.description) delete next.description;
    ctx.commit({ groups: ctx.getState().groups.map((g) => (g.id === id ? next : g)) });
    return { ...next };
  });
}

/** Deletes a group: its variables fall back to ungrouped, and presets drop it. */
export async function deleteGroupOp(ctx: StoreInternal, id: string): Promise<void> {
  if (!validEntityId(id)) throw err.groupNotFound();
  return ctx.run(async () => {
    const k = ctx.need();
    if (!ctx.findGroup(id)) throw err.groupNotFound();
    await ctx.verifyPolicy(k);
    await ctx.applyForgotten(k);
    const f = ctx.getState();
    const now = formatRFC3339(ctx.now());
    const groups = f.groups.filter((g) => g.id !== id);
    const entries = f.entries.map((e) => {
      if (e.group !== id) return e;
      const { group: _, ...rest } = e;
      return { ...rest, updated: now };
    });
    const presets = f.presets.map((p) => (p.groups.includes(id) ? { ...p, groups: p.groups.filter((g) => g !== id), updated: now } : p));
    const policy = await sealPolicy(k, entries, presets, f.workspaceLinks);
    ctx.commit({ groups, entries, presets, policy });
  });
}

/** Assigns variables to groupId ("" for ungrouped) in one atomic write. */
export async function assignGroupOp(
  ctx: StoreInternal,
  names: readonly string[],
  groupId: string,
  authorize?: (v: StoreVerifier) => Promise<void>,
): Promise<void> {
  const uniq = dedupe(names);
  if (!uniq.length || uniq.length > MAX_ENTRIES || !uniq.every(validName)) throw err.invalid('names');
  if (groupId !== '' && !validEntityId(groupId)) throw err.invalid('group');
  await ctx.beforeLock('assignGroup');
  return ctx.run(async () => {
    const k = ctx.need();
    if (groupId !== '' && !ctx.findGroup(groupId)) throw err.groupNotFound();
    for (const n of uniq) if (!ctx.find(n)) throw err.notFound(n);
    await ctx.verifyPolicy(k);
    if (authorize && groupId !== '' && ctx.groupInLinkedPreset(groupId)) {
      const addsMember = uniq.some((n) => ctx.find(n)?.group !== groupId);
      if (addsMember && (await ctx.strictWith(k))) await authorize(ctx.verifier(k));
    }
    await ctx.applyForgotten(k);
    const f = ctx.getState();
    const set = new Set(uniq);
    const now = formatRFC3339(ctx.now());
    const entries = f.entries.map((e) => {
      if (!set.has(e.name)) return e;
      const { group: _, ...rest } = e;
      return groupId ? { ...rest, group: groupId, updated: now } : { ...rest, updated: now };
    });
    const policy = await sealPolicy(k, entries, f.presets, f.workspaceLinks);
    ctx.commit({ entries, policy });
  });
}

/** Presets sorted by name. */
export function listPresets(f: FileState): Preset[] {
  return f.presets.map((p) => ({ ...p, variables: [...p.variables], groups: [...p.groups] })).sort((a, b) => a.name.localeCompare(b.name));
}

export function getPreset(f: FileState, id: string): Preset | undefined {
  const p = f.presets.find((x) => x.id === id);
  return p ? { ...p, variables: [...p.variables], groups: [...p.groups] } : undefined;
}

/** Creates a named preset of variables and/or groups. */
export async function createPresetOp(
  ctx: StoreInternal,
  input: {
    name: string;
    description?: string;
    variables?: readonly string[];
    groups?: readonly string[];
  },
): Promise<Preset> {
  const name = input.name.trim();
  const description = input.description?.trim() ?? '';
  const variables = dedupe(input.variables ?? []);
  const groups = dedupe(input.groups ?? []);
  if (!validLabel(name)) throw err.invalid('preset name');
  if (Buffer.byteLength(description) > MAX_DESCRIPTION) throw err.invalid(`description longer than ${MAX_DESCRIPTION} bytes`);
  if (variables.length > MAX_ENTRIES || !variables.every(validName)) throw err.invalid('variables');
  if (groups.length > MAX_GROUPS || !groups.every(validEntityId)) throw err.invalid('groups');
  return ctx.run(async () => {
    const k = ctx.need();
    const f0 = ctx.getState();
    if (f0.presets.length >= MAX_PRESETS) throw err.tooManyPresets();
    if (f0.presets.some((p) => p.name.toLowerCase() === name.toLowerCase())) throw err.presetExists();
    for (const gid of groups) if (!ctx.findGroup(gid)) throw err.groupNotFound();
    await ctx.verifyPolicy(k);
    await ctx.applyForgotten(k);
    const f = ctx.getState();
    const now = formatRFC3339(ctx.now());
    const preset: Preset = {
      id: 'p' + randomBytes(8).toString('hex'),
      name,
      ...(description ? { description } : {}),
      variables,
      groups,
      created: now,
      updated: now,
    };
    const presets = [...f.presets, preset];
    const policy = await sealPolicy(k, f.entries, presets, f.workspaceLinks);
    ctx.commit({ presets, policy });
    return { ...preset, variables: [...preset.variables], groups: [...preset.groups] };
  });
}

/** Updates a preset's name, description, variables or groups. */
export async function updatePresetOp(
  ctx: StoreInternal,
  id: string,
  u: PresetUpdate,
  authorize?: (v: StoreVerifier) => Promise<void>,
): Promise<Preset> {
  if (!validEntityId(id)) throw err.presetNotFound();
  const name = u.name !== undefined ? u.name.trim() : undefined;
  const description = u.description !== undefined ? u.description.trim() : undefined;
  const variables = u.variables !== undefined ? dedupe(u.variables) : undefined;
  const groups = u.groups !== undefined ? dedupe(u.groups) : undefined;
  if (name !== undefined && !validLabel(name)) throw err.invalid('preset name');
  if (description !== undefined && Buffer.byteLength(description) > MAX_DESCRIPTION)
    throw err.invalid(`description longer than ${MAX_DESCRIPTION} bytes`);
  if (variables !== undefined && (variables.length > MAX_ENTRIES || !variables.every(validName))) throw err.invalid('variables');
  if (groups !== undefined && (groups.length > MAX_GROUPS || !groups.every(validEntityId))) throw err.invalid('groups');
  await ctx.beforeLock('updatePreset');
  return ctx.run(async () => {
    const k = ctx.need();
    const cur = ctx.findPreset(id);
    if (!cur) throw err.presetNotFound();
    if (name !== undefined && ctx.getState().presets.some((p) => p.id !== id && p.name.toLowerCase() === name.toLowerCase()))
      throw err.presetExists();
    if (groups !== undefined) for (const gid of groups) if (!ctx.findGroup(gid)) throw err.groupNotFound();
    await ctx.verifyPolicy(k);
    if (authorize && ctx.presetLinked(id)) {
      const widensPreset = !!variables?.some((n) => !cur.variables.includes(n)) || !!groups?.some((g) => !cur.groups.includes(g));
      if (widensPreset && (await ctx.strictWith(k))) await authorize(ctx.verifier(k));
    }
    await ctx.applyForgotten(k);
    const f = ctx.getState();
    const next: Preset = {
      ...cur,
      ...(name !== undefined ? { name } : {}),
      ...(description !== undefined ? (description ? { description } : { description: undefined }) : {}),
      ...(variables !== undefined ? { variables } : {}),
      ...(groups !== undefined ? { groups } : {}),
      updated: formatRFC3339(ctx.now()),
    };
    if (!next.description) delete next.description;
    const presets = f.presets.map((p) => (p.id === id ? next : p));
    const policy = await sealPolicy(k, f.entries, presets, f.workspaceLinks);
    ctx.commit({ presets, policy });
    return { ...next, variables: [...next.variables], groups: [...next.groups] };
  });
}

/** Deletes a preset and unlinks it from all workspaces. */
export async function deletePresetOp(ctx: StoreInternal, id: string): Promise<void> {
  if (!validEntityId(id)) throw err.presetNotFound();
  return ctx.run(async () => {
    const k = ctx.need();
    if (!ctx.findPreset(id)) throw err.presetNotFound();
    await ctx.verifyPolicy(k);
    await ctx.applyForgotten(k);
    const f = ctx.getState();
    const now = formatRFC3339(ctx.now());
    const presets = f.presets.filter((p) => p.id !== id);
    const workspaceLinks = f.workspaceLinks
      .map((l) => (l.presets.includes(id) ? { ...l, presets: l.presets.filter((x) => x !== id), updated: now } : l))
      .filter((l) => l.presets.length > 0);
    const policy = await sealPolicy(k, f.entries, presets, workspaceLinks);
    ctx.commit({ presets, workspaceLinks, policy });
  });
}

/** Workspace preset links (excluding forgotten machines). */
export function listWorkspaceLinks(f: FileState, machine?: string): WorkspaceLink[] {
  return f.workspaceLinks
    .filter((l) => !f.forgotten.includes(l.machine) && (!machine || l.machine === machine))
    .map((l) => ({ ...l, presets: [...l.presets] }));
}

export function getWorkspaceLink(f: FileState, machine: string, workspace: string): WorkspaceLink | undefined {
  if (f.forgotten.includes(machine)) return undefined;
  const l = f.workspaceLinks.find((x) => x.machine === machine && x.workspace === workspace);
  return l ? { ...l, presets: [...l.presets] } : undefined;
}

/** Whether presetId is linked to at least one workspace. */
export function presetLinked(f: FileState, presetId: string): boolean {
  return f.workspaceLinks.some((l) => !f.forgotten.includes(l.machine) && l.presets.includes(presetId));
}

/** Whether groupId belongs to a preset linked to at least one workspace. */
export function groupInLinkedPreset(f: FileState, groupId: string): boolean {
  if (!groupId) return false;
  return f.presets.some((p) => p.groups.includes(groupId) && presetLinked(f, p.id));
}

/** Whether variable name is directly referenced by a preset linked to at least one workspace. */
export function variableInLinkedPreset(f: FileState, name: string): boolean {
  if (!name) return false;
  return f.presets.some((p) => p.variables.includes(name) && presetLinked(f, p.id));
}

/** Links presetIds (empty removes the link) to a workspace on machine. */
export async function setWorkspacePresetsOp(
  ctx: StoreInternal,
  machine: string,
  workspace: string,
  presetIds: readonly string[],
  authorize?: (v: StoreVerifier) => Promise<void>,
): Promise<WorkspaceLink | null> {
  if (!validMachineID(machine) || machine === ALL_MACHINES) throw err.invalid('machine');
  if (!validWorkspaceId(workspace)) throw err.invalid('workspace');
  const presets = dedupe(presetIds);
  if (presets.length > MAX_PRESETS_PER_WORKSPACE || !presets.every(validEntityId)) throw err.invalid('presets');
  await ctx.beforeLock('setWorkspacePresets');
  return ctx.run(async () => {
    const k = ctx.need();
    for (const pid of presets) if (!ctx.findPreset(pid)) throw err.presetNotFound();
    await ctx.verifyPolicy(k);
    if (authorize) {
      const cur = getWorkspaceLink(ctx.getState(), machine, workspace);
      const addsPreset = presets.some((pid) => !cur?.presets.includes(pid));
      if (addsPreset && (await ctx.strictWith(k))) await authorize(ctx.verifier(k));
    }
    await ctx.applyForgotten(k);
    const f = ctx.getState();
    const rest = f.workspaceLinks.filter((l) => !(l.machine === machine && l.workspace === workspace));
    if (presets.length > 0 && rest.length >= MAX_WORKSPACE_LINKS) throw err.tooManyLinks();
    const link: WorkspaceLink | null = presets.length ? { machine, workspace, presets, updated: formatRFC3339(ctx.now()) } : null;
    const workspaceLinks = link ? [...rest, link] : rest;
    const policy = await sealPolicy(k, f.entries, f.presets, workspaceLinks);
    ctx.commit({ workspaceLinks, policy });
    return link ? { ...link, presets: [...link.presets] } : null;
  });
}

/** Resolves all variables from presets linked to (machine, workspace).
 * Uses only the master-key-authenticated policy while unlocked so disk
 * edits to vault.json cannot inject variables. Returns locked: true when
 * presets are linked but the vault is locked. Missing variables are
 * reported without failing resolution of the remaining variables. */
export function resolveWorkspaceEnvOp(ctx: StoreInternal, machine: string, workspace: string): Promise<ResolvedWorkspaceEnv> {
  return ctx.run(async () => {
    const empty: ResolvedWorkspaceEnv = { presets: [], env: {}, names: [], missing: [], locked: false };
    const f = ctx.getState();
    if (!machine || !workspace || f.forgotten.includes(machine)) return empty;
    const key = ctx.getKey();
    if (!key) {
      const clear = f.workspaceLinks.find((l) => l.machine === machine && l.workspace === workspace);
      if (!clear?.presets.length) return empty;
      return { presets: [...clear.presets], env: {}, names: [], missing: [], locked: true };
    }
    const policy = await ctx.verifyPolicy(key);
    if (!policy) return empty;
    const link = policy.workspaceLinks.find((l) => l.machine === machine && l.workspace === workspace);
    if (!link?.presets.length) return empty;
    const wanted = new Set<string>();
    for (const pid of link.presets) {
      const p = policy.presets.find((x) => x.id === pid);
      if (!p) continue;
      for (const gid of p.groups) {
        const members = Object.entries(policy.entryGroups)
          .filter(([, g]) => g === gid)
          .map(([n]) => n)
          .sort();
        for (const n of members) wanted.add(n);
      }
      for (const n of p.variables) wanted.add(n);
    }
    const env: Record<string, string> = {};
    const names: string[] = [];
    const missing: string[] = [];
    for (const n of wanted) {
      const e = ctx.find(n);
      if (!e) {
        missing.push(n);
        continue;
      }
      const b = await open(key, e.value, adOf(e));
      env[n] = b.toString('utf8');
      b.fill(0);
      names.push(n);
    }
    return { presets: [...link.presets], env, names, missing, locked: false };
  });
}
