// Variable, group, preset, workspace-link and reveal routes under /api/p/vault.
import { z } from '../../../../backend/shared/vendor/zod.ts';
import type { FeatureContext } from '../../../../backend/kernel/feature.ts';
import { Fail } from '../../../../backend/kernel/fail.ts';
import { Result } from '../accesslog.ts';
import { isCode } from '../crypto.ts';
import { MAX_VALUE, type Info, type Update } from '../store.ts';
import { clip, type Vault } from '../vault.ts';
import { body, opt, str, type VaultGate } from './common.ts';

/** The most variables one request deletes. */
const MAX_BATCH = 1000;

export function dataRoutes(ctx: FeatureContext, v: Vault, gate: VaultGate): void {
  const { api } = ctx;
  const { unlocked } = gate;
  const open = () => v.open();

  const setBody = z.object({
    to: str,
    description: str,
    group: str,
    value: str,
  });
  api.put('/vars/:name', ctx.mutating('set'), unlocked, async (c) => {
    const s = open();
    const b = await body(c, setBody, MAX_VALUE * 8);
    const u: Update = {
      to: opt(b.to),
      description: opt(b.description),
      group: opt(b.group),
      value: opt(b.value),
    };
    const from = c.req.param('name');
    let i: Info;
    try {
      i = await s.set(from, u);
    } catch (e) {
      if (isCode(e, 'vault_locked')) v.changed(); // pages that took it for unlocked learn otherwise
      throw e;
    }
    v.changed();
    // What changed, never the value.
    v.audit(c, 'vault.saved', {
      name: i.name,
      value_changed: u.value !== undefined,
      ...(i.group ? { group: i.group } : {}),
      ...(i.name !== from ? { from } : {}),
    });
    return c.json(i);
  });

  api.delete('/vars/:name', ctx.mutating('delete'), unlocked, async (c) => {
    const name = c.req.param('name');
    await open().delete(name);
    v.audit(c, 'vault.deleted', { name });
    v.changed();
    return c.json({ ok: true });
  });

  // Several variables in one request: pages reload once (one changed()). A name
  // that is not there is skipped and reported; any other failure stops.
  api.post('/vars/delete', ctx.mutating('delete'), unlocked, async (c) => {
    const s = open();
    const b = await body(c, z.object({ names: z.array(z.string()).max(MAX_BATCH).default([]) }), 256 << 10);
    const deleted: string[] = [];
    const missing: string[] = [];
    try {
      for (const name of new Set(b.names)) {
        try {
          await s.delete(name);
          deleted.push(name);
          v.audit(c, 'vault.deleted', { name });
        } catch (e) {
          if (!isCode(e, 'not_found')) throw e;
          missing.push(name);
        }
      }
    } finally {
      if (deleted.length) v.changed();
    }
    return c.json({ deleted, missing });
  });

  // Groups: organize variables cleanly, with ungrouped fallback on delete.
  const groupBody = z.object({ name: str, description: str });
  api.post('/groups', ctx.mutating('group_add'), unlocked, async (c) => {
    const s = open();
    const b = await body(c, groupBody, 16 << 10);
    const g = await s.createGroup({ name: b.name ?? '', description: opt(b.description) });
    v.audit(c, 'vault.group_saved', { id: g.id, name: g.name });
    v.changed();
    return c.json(g);
  });

  api.put('/groups/:id', ctx.mutating('group_set'), unlocked, async (c) => {
    const s = open();
    const id = c.req.param('id');
    const b = await body(c, groupBody, 16 << 10);
    const g = await s.updateGroup(id, { name: opt(b.name), description: opt(b.description) });
    v.audit(c, 'vault.group_saved', { id: g.id, name: g.name });
    v.changed();
    return c.json(g);
  });

  api.delete('/groups/:id', ctx.mutating('group_delete'), unlocked, async (c) => {
    const id = c.req.param('id');
    await open().deleteGroup(id);
    v.audit(c, 'vault.group_deleted', { id });
    v.changed();
    return c.json({ ok: true });
  });

  api.post('/groups/assign', ctx.mutating('group_assign'), unlocked, async (c) => {
    const s = open();
    const b = await body(c, z.object({ names: z.array(z.string()).default([]), group: z.string().default('') }), 64 << 10);
    await s.assignGroup(b.names, b.group);
    v.audit(c, 'vault.group_assigned', { names: b.names, group: b.group });
    v.changed();
    return c.json({ ok: true });
  });

  // Presets: named collections of variables and/or groups.
  const presetBody = z.object({
    name: str,
    description: str,
    variables: z.array(z.string()).nullish(),
    groups: z.array(z.string()).nullish(),
  });
  api.post('/presets', ctx.mutating('preset_add'), unlocked, async (c) => {
    const s = open();
    const b = await body(c, presetBody, 128 << 10);
    const p = await s.createPreset({
      name: b.name ?? '',
      description: opt(b.description),
      variables: b.variables ?? [],
      groups: b.groups ?? [],
    });
    v.audit(c, 'vault.preset_saved', { id: p.id, name: p.name, variables: p.variables, groups: p.groups });
    v.changed();
    return c.json(p);
  });

  api.put('/presets/:id', ctx.mutating('preset_set'), unlocked, async (c) => {
    const s = open();
    const id = c.req.param('id');
    const b = await body(c, presetBody, 128 << 10);
    const p = await s.updatePreset(id, {
      name: opt(b.name),
      description: opt(b.description),
      variables: opt(b.variables),
      groups: opt(b.groups),
    });
    v.audit(c, 'vault.preset_saved', { id: p.id, name: p.name, variables: p.variables, groups: p.groups });
    v.changed();
    return c.json(p);
  });

  api.delete('/presets/:id', ctx.mutating('preset_delete'), unlocked, async (c) => {
    const id = c.req.param('id');
    await open().deletePreset(id);
    v.audit(c, 'vault.preset_deleted', { id });
    v.changed();
    return c.json({ ok: true });
  });

  // Linking presets to a workspace on a machine: injected into new
  // terminals and chats of that workspace while the vault is unlocked.
  api.put('/workspaces/:machine/:workspace', ctx.mutating('workspace_link'), unlocked, async (c) => {
    const s = open();
    const machine = c.req.param('machine');
    const workspace = c.req.param('workspace');
    const b = await body(c, z.object({ presets: z.array(z.string()).default([]) }), 16 << 10);
    if (b.presets.length > 0 && !ctx.machines.get(machine)) throw new Fail('unknown_machine', 400, `no machine ${clip(machine, 64)}`);
    const link = await s.setWorkspacePresets(machine, workspace, b.presets);
    v.audit(c, 'vault.workspace_linked', { machine, workspace, presets: b.presets });
    v.changed();
    return c.json({ link });
  });

  // The only way a value reaches a browser: audited, and durably recorded
  // before it leaves.
  api.post('/vars/:name/reveal', ctx.mutating('reveal'), unlocked, async (c) => {
    const s = open();
    const name = c.req.param('name');
    const gen = v.unlockGeneration();
    if (gen === null) throw v.lockedFail();
    const value = await s.value(name);
    const outcome = await v.commitRelease(gen, c, 'vault.revealed', v.pageAccess(c, 'reveal', [name], Result.Revealed));
    if (outcome === 'vault_locked') throw v.lockedFail();
    if (outcome === 'log_failed') v.failLog();
    return c.json({ value });
  });
}
