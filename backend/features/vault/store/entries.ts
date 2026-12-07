// Variable CRUD, machine permissions, forgotten-machine cleanup, and
// bulk export/import operations on the vault store.
import { formatRFC3339, parseRFC3339 } from '#shared/lib/times.ts';
import { open, seal, VaultError, type Key } from '../crypto.ts';
import { sealGuard, sealPolicy } from './file.ts';
import {
  adOf,
  ALL_MACHINES,
  allows,
  checkImport,
  dedupe,
  err,
  info,
  MAX_DESCRIPTION,
  MAX_ENTRIES,
  MAX_MACHINES,
  MAX_VALUE,
  validEntityId,
  validMachineID,
  validMachines,
  validName,
  ZERO_TIME,
  type Entry,
  type ExportVariable,
  type Import,
  type Info,
  type StoreInternal,
  type StoreVerifier,
  type Update,
} from './types.ts';

/** A variable's value; when authorize is supplied (page reveal), strict-mode
 * verification runs atomically inside #mu before decryption. */
export async function readValue(ctx: StoreInternal, name: string, authorize?: (v: StoreVerifier) => Promise<void>): Promise<string> {
  if (authorize) await ctx.beforeLock('value');
  return ctx.run(async () => {
    const key = ctx.getKey();
    if (authorize && key && (await ctx.strictWith(key))) {
      await authorize(ctx.verifier(key));
    }
    const e = ctx.find(name);
    if (!e) throw err.notFound();
    const k = ctx.getKey();
    if (!k) throw err.locked();
    const b = await open(k, e.value, adOf(e));
    const v = b.toString('utf8');
    b.fill(0);
    return v;
  });
}

/** Creates or changes a variable: a new one needs a value, and to
 * renames one (a taken name is refused), in one write. The value is
 * sealed again with the name, machines and flag, which needs the key.
 * When authorize is supplied, widening checks and verification execute
 * atomically inside #mu against the live policy and entry state. */
export async function setVariable(
  ctx: StoreInternal,
  name: string,
  u: Update,
  authorize?: (v: StoreVerifier, existing: boolean) => Promise<void>,
): Promise<Info> {
  if (!validName(name)) throw err.invalidName();
  const to = u.to ?? name;
  if (!validName(to)) throw err.invalidName();
  if (u.description !== undefined && Buffer.byteLength(u.description) > MAX_DESCRIPTION)
    throw err.invalid(`description longer than ${MAX_DESCRIPTION} bytes`);
  if (u.value !== undefined && Buffer.byteLength(u.value) > MAX_VALUE) throw err.invalid(`value longer than ${MAX_VALUE} bytes`);
  if (u.machines && !validMachines(u.machines)) throw err.invalid('machines');
  if (u.group !== undefined && u.group !== '' && !validEntityId(u.group)) throw err.invalid('group');
  await ctx.beforeLock('set');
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
    if (authorize) {
      const cur = e && info(e, f0.forgotten);
      const widensAccess = !!cur && ((u.injectOnly === false && cur.injectOnly) || !!u.machines?.some((m) => !allows(cur, m)));
      const widensLinkedGroup = !!u.group && u.group !== cur?.group && ctx.groupInLinkedPreset(u.group);
      const widensLinkedVar = (!cur && ctx.variableInLinkedPreset(name)) || (to !== name && ctx.variableInLinkedPreset(to));
      if ((widensAccess || widensLinkedGroup || widensLinkedVar) && (await ctx.strictWith(k))) {
        await authorize(ctx.verifier(k), !!cur);
      }
    }
    await ctx.applyForgotten(k);
    const f = ctx.getState();
    e = ctx.find(name);
    const plain = u.value !== undefined ? Buffer.from(u.value, 'utf8') : await open(k, e!.value, adOf(e!));
    try {
      const now = formatRFC3339(ctx.now());
      const n: Entry = e ? structuredClone(e) : { name, machines: [], value: null, created: now, updated: now };
      if (u.description !== undefined) n.description = u.description || undefined;
      if (u.group !== undefined) n.group = u.group || undefined;
      if (u.machines) n.machines = dedupe(u.machines);
      if (u.injectOnly !== undefined) n.injectOnly = u.injectOnly || undefined;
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
      return info(n, ctx.getState().forgotten);
    } finally {
      plain.fill(0);
    }
  });
}

/** Lets machine m read name without asking. */
export async function allowMachine(ctx: StoreInternal, name: string, m: string): Promise<void> {
  if (!validMachineID(m)) throw err.invalid('machine');
  return ctx.run(async () => {
    let e = ctx.find(name);
    if (!e) throw err.notFound();
    if (allows(info(e, ctx.getState().forgotten), m)) return;
    const k = ctx.getKey();
    if (!k) throw err.locked();
    await ctx.applyForgotten(k);
    e = ctx.find(name)!;
    if (e.machines.length >= MAX_MACHINES) throw err.invalid('machines');
    const plain = await open(k, e.value, adOf(e));
    try {
      const n = { ...e, machines: [...e.machines, m] };
      n.value = await seal(k, plain, adOf(n));
      ctx.commit({ entries: ctx.getState().entries.map((x) => (x === e ? n : x)) });
    } finally {
      plain.fill(0);
    }
  });
}

/** Removes machine m from every variable's machines, the guard's
 * exemptions and any workspace links, and its saved ssh sign-in secret (a
 * removed machine), and returns
 * the names it left. Without the key it is forgotten: no list lets it
 * read, and it leaves them at the next unlock or change. */
export function forgetMachineOp(ctx: StoreInternal, m: string): Promise<string[]> {
  return ctx.run(async () => {
    if (m === '' || m === ALL_MACHINES) return [];
    // Its saved ssh sign-in secret goes at once: removing needs no key.
    const f0 = ctx.getState();
    if (f0.ssh.some((e) => e.machine === m)) ctx.commit({ ssh: f0.ssh.filter((e) => e.machine !== m) });
    const f = ctx.getState();
    const names = f.entries.filter((e) => e.machines.includes(m)).map((e) => e.name);
    const linked = f.workspaceLinks.some((l) => l.machine === m);
    // Without the key the guard cannot be read: it may exempt an app there.
    let exempt = !!f.guard;
    const key = ctx.getKey();
    if (key) {
      const g = await ctx.guardWith(key).catch(() => null);
      if (g) exempt = !!g.exempt?.some((x) => x.machine === m);
    }
    if (!names.length && !exempt && !linked) return [];
    if (!f.forgotten.includes(m)) ctx.commit({ forgotten: [...f.forgotten, m] });
    if (key) await ctx.applyForgotten(key).catch(() => {});
    return names;
  });
}

/** Takes the forgotten machines out of every list, exemption and
 * workspace link and empties the list; a value that does not open loses
 * them too and stays unreadable. A failure changes nothing (the list
 * still applies). */
export async function applyForgotten(ctx: StoreInternal, k: Key): Promise<void> {
  const f = ctx.getState();
  const gone = f.forgotten;
  if (!gone.length) return;
  let guard = f.guard;
  const g = await ctx.guardWith(k).catch(() => null);
  if (g?.exempt?.some((x) => gone.includes(x.machine))) {
    g.exempt = g.exempt.filter((x) => !gone.includes(x.machine));
    guard = await sealGuard(k, g);
  }
  const entries: Entry[] = [];
  for (const e of f.entries) {
    if (!e.machines.some((x) => gone.includes(x))) {
      entries.push(e);
      continue;
    }
    const n = { ...e, machines: e.machines.filter((x) => !gone.includes(x)) };
    const plain = await open(k, e.value, adOf(e)).catch(() => null);
    if (plain) {
      n.value = await seal(k, plain, adOf(n));
      plain.fill(0);
    }
    entries.push(n);
  }
  const linksChanged = f.workspaceLinks.some((l) => gone.includes(l.machine));
  if (linksChanged) await ctx.verifyPolicy(k);
  const workspaceLinks = linksChanged ? f.workspaceLinks.filter((l) => !gone.includes(l.machine)) : f.workspaceLinks;
  const policy = linksChanged ? await sealPolicy(k, entries, f.presets, workspaceLinks) : f.policy;
  ctx.commit({ entries, workspaceLinks, policy, forgotten: [], guard });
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

/** The variables of names with their values and their machines without
 * those forgotten; a name not there or a value that does not open fails
 * it all. */
export function exportVariablesOp(ctx: StoreInternal, names: readonly string[]): Promise<ExportVariable[]> {
  return ctx.run(async () => {
    const k = ctx.need();
    const forgotten = ctx.getState().forgotten;
    const out: ExportVariable[] = [];
    for (const n of names) {
      const e = ctx.find(n);
      if (!e) throw err.notFound(n);
      const b = await open(k, e.value, adOf(e)).catch(() => {
        throw new VaultError('corrupt', `${n}: a value cannot be decrypted`, { variable: n });
      });
      const i = info(e, forgotten);
      out.push({
        name: i.name,
        value: b.toString('utf8'),
        ...(i.description ? { description: i.description } : {}),
        machines: i.machines,
        ...(i.injectOnly ? { injectOnly: true } : {}),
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
        machines: dedupe(im.machines),
        ...(im.injectOnly ? { injectOnly: true } : {}),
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
