// Variable CRUD, forgotten-machine cleanup, and bulk export/import operations
// on the vault store.
import { formatRFC3339, parseRFC3339 } from '../../../../backend/shared/lib/times.ts';
import { seal, VaultError, type Key } from '../crypto.ts';
import { sealPolicy } from './file.ts';
import {
  adOf,
  checkImport,
  dedupe,
  err,
  info,
  MAX_DESCRIPTION,
  MAX_ENTRIES,
  MAX_VALUE,
  openEntry,
  validEntityId,
  validName,
  ZERO_TIME,
  type Entry,
  type ExportVariable,
  type Import,
  type Info,
  type StoreInternal,
  type Update,
} from './types.ts';

/** A variable's decrypted value. */
export async function readValue(ctx: StoreInternal, name: string): Promise<string> {
  return ctx.run(async () => {
    const e = ctx.find(name);
    if (!e) throw err.notFound();
    const k = ctx.getKey();
    if (!k) throw err.locked();
    const b = await openEntry(k, e);
    const v = b.toString('utf8');
    b.fill(0);
    return v;
  });
}

/** Creates or changes a variable: a new one needs a value, and to renames one
 * (a taken name is refused), in one write. Any edited legacy entry is re-sealed
 * under the clean AD and drops its legacy machines/injectOnly fields. */
export async function setVariable(ctx: StoreInternal, name: string, u: Update): Promise<Info> {
  if (!validName(name)) throw err.invalidName();
  const to = u.to ?? name;
  if (!validName(to)) throw err.invalidName();
  if (u.description !== undefined && Buffer.byteLength(u.description) > MAX_DESCRIPTION)
    throw err.invalid(`description longer than ${MAX_DESCRIPTION} bytes`);
  if (u.value !== undefined && Buffer.byteLength(u.value) > MAX_VALUE) throw err.invalid(`value longer than ${MAX_VALUE} bytes`);
  if (u.group !== undefined && u.group !== '' && !validEntityId(u.group)) throw err.invalid('group');
  return ctx.run(async () => {
    const f0 = ctx.getState();
    let e = ctx.find(name);
    if (!e && to !== name) throw err.notFound();
    if (!e && u.value === undefined) throw new VaultError('value_required', 'a new variable needs a value');
    if (!e && f0.entries.length >= MAX_ENTRIES) throw err.full();
    if (to !== name && ctx.find(to)) throw err.exists();
    if (u.group !== undefined && u.group !== '' && !ctx.findGroup(u.group)) throw err.groupNotFound();
    const k = ctx.need();
    await ctx.verifyPolicy(k);
    await ctx.applyForgotten(k);
    const f = ctx.getState();
    e = ctx.find(name);
    const plain = u.value !== undefined ? Buffer.from(u.value, 'utf8') : await openEntry(k, e!);
    try {
      const now = formatRFC3339(ctx.now());
      const n: Entry = e
        ? {
            name: e.name,
            ...(e.description ? { description: e.description } : {}),
            ...(e.group ? { group: e.group } : {}),
            value: null,
            created: e.created,
            updated: now,
          }
        : { name, value: null, created: now, updated: now };
      if (u.description !== undefined) {
        if (u.description) n.description = u.description;
        else delete n.description;
      }
      if (u.group !== undefined) {
        if (u.group) n.group = u.group;
        else delete n.group;
      }
      n.name = to;
      n.updated = now;
      n.value = await seal(k, plain, adOf(n));
      const entries = e ? f.entries.map((x) => (x === e ? n : x)) : [...f.entries, n];
      const presets =
        to !== name && f.presets.some((p) => p.variables.includes(name))
          ? f.presets.map((p) =>
              p.variables.includes(name) ? { ...p, variables: dedupe(p.variables.map((v) => (v === name ? to : v))), updated: now } : p,
            )
          : f.presets;
      const policy = await sealPolicy(k, entries, presets, f.workspaceLinks);
      ctx.commit({ entries, presets, policy });
      return info(n);
    } finally {
      plain.fill(0);
    }
  });
}

/** Removes machine m's workspace links and saved ssh sign-in secrets. Without
 * the key, records m in forgotten so workspace links are hidden immediately
 * and removed from #policy at the next unlock or change. Returns whether
 * anything belonging to m was removed or scheduled for removal. */
export function forgetMachineOp(ctx: StoreInternal, m: string): Promise<boolean> {
  return ctx.run(async () => {
    if (!m) return false;
    let changed = false;
    // Its saved ssh sign-in secret goes at once: removing needs no key.
    const f0 = ctx.getState();
    if (f0.ssh.some((e) => e.machine === m)) {
      ctx.commit({ ssh: f0.ssh.filter((e) => e.machine !== m) });
      changed = true;
    }
    const f = ctx.getState();
    const linked = f.workspaceLinks.some((l) => l.machine === m);
    if (!linked) return changed;
    if (!f.forgotten.includes(m)) ctx.commit({ forgotten: [...f.forgotten, m] });
    const key = ctx.getKey();
    if (key) await ctx.applyForgotten(key).catch(() => {});
    return true;
  });
}

/** Removes workspace links for forgotten machines and empties the forgotten
 * list. A failure changes nothing (the list still applies). */
export async function applyForgotten(ctx: StoreInternal, k: Key): Promise<void> {
  const f = ctx.getState();
  const gone = f.forgotten;
  if (!gone.length) return;
  const linksChanged = f.workspaceLinks.some((l) => gone.includes(l.machine));
  if (linksChanged) await ctx.verifyPolicy(k);
  const workspaceLinks = linksChanged ? f.workspaceLinks.filter((l) => !gone.includes(l.machine)) : f.workspaceLinks;
  const policy = linksChanged ? await sealPolicy(k, f.entries, f.presets, workspaceLinks) : f.policy;
  ctx.commit({ workspaceLinks, policy, forgotten: [] });
}

/** Removes a variable; ungrouped variables need no key (allowing recovery of
 * a corrupt entry), while grouped variables require the key and a verified
 * policy so deleting one never desyncs or blesses #policy. */
export function deleteVariable(ctx: StoreInternal, name: string): Promise<void> {
  return ctx.run(async () => {
    const cur = ctx.find(name);
    if (!cur) throw err.notFound();
    const f = ctx.getState();
    const entries = f.entries.filter((e) => e.name !== name);
    let policy = f.policy;
    if (cur.group) {
      const k = ctx.need();
      await ctx.verifyPolicy(k);
      policy = await sealPolicy(k, entries, f.presets, f.workspaceLinks);
    }
    ctx.commit({ entries, policy });
    const key = ctx.getKey();
    if (key) await ctx.applyForgotten(key).catch(() => {});
  });
}

/** The variables of names with their values; a name not there or a value that
 * does not open fails it all. */
export function exportVariablesOp(ctx: StoreInternal, names: readonly string[]): Promise<ExportVariable[]> {
  return ctx.run(async () => {
    const k = ctx.need();
    const out: ExportVariable[] = [];
    for (const n of names) {
      const e = ctx.find(n);
      if (!e) throw err.notFound(n);
      const b = await openEntry(k, e).catch(() => {
        throw new VaultError('corrupt', `${n}: a value cannot be decrypted`, { variable: n });
      });
      const i = info(e);
      out.push({
        name: i.name,
        value: b.toString('utf8'),
        ...(i.description ? { description: i.description } : {}),
        created: i.created,
        updated: i.updated,
      });
      b.fill(0);
    }
    return out;
  });
}

/** Adds or replaces the variables of list in one write: a name taken
 * without overwrite, an invalid variable or the bound refuses it all. */
export async function importVariablesOp(ctx: StoreInternal, list: readonly Import[]): Promise<void> {
  const seen = new Set<string>();
  for (const im of list) {
    const bad = checkImport(im);
    if (bad) throw bad;
    if (seen.has(im.name)) throw err.exists(im.name);
    seen.add(im.name);
  }
  return ctx.run(async () => {
    const k = ctx.need();
    await ctx.verifyPolicy(k);
    await ctx.applyForgotten(k);
    const f = ctx.getState();
    const entries = [...f.entries];
    const nowDate = ctx.now();
    const now = formatRFC3339(nowDate);
    for (const im of list) {
      const i = entries.findIndex((e) => e.name === im.name);
      if (i >= 0 && !im.overwrite) throw err.exists(im.name);
      if (i < 0 && entries.length >= MAX_ENTRIES) throw err.full();
      const c = parseRFC3339(im.created);
      const created =
        c && c.getTime() > new Date(ZERO_TIME).getTime() && c <= nowDate ? (im.created.endsWith('Z') ? im.created : formatRFC3339(c)) : now;
      const n: Entry = {
        name: im.name,
        ...(im.description ? { description: im.description } : {}),
        ...(i >= 0 && entries[i].group ? { group: entries[i].group } : {}),
        value: null,
        created: i >= 0 ? entries[i].created : created,
        updated: now,
      };
      const plain = Buffer.from(im.value, 'utf8');
      try {
        n.value = await seal(k, plain, adOf(n));
      } finally {
        plain.fill(0);
      }
      if (i >= 0) entries[i] = n;
      else entries.push(n);
    }
    const policy = f.policy ? await sealPolicy(k, entries, f.presets, f.workspaceLinks) : undefined;
    ctx.commit({ entries, policy });
  });
}
