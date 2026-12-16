// Export and import routes under /api/p/vault: variables leave in an encrypted
// file the hub builds, so values never reach a browser, and come back in one
// write. An export is a bulk release: the passphrase again, recorded before
// the file is sent. An import sends the file and its passphrase twice, for the
// preview and the changes: the hub keeps nothing of a file between the two.
import { MAX_EXPORT_FILE, MIN_EXPORT_PASSPHRASE, type ImportPreview } from '../../shared/contract.ts';
import type { MiddlewareHandler } from '../../../../backend/shared/vendor/hono.ts';
import { z } from '../../../../backend/shared/vendor/zod.ts';
import type { FeatureContext } from '../../../../backend/kernel/feature.ts';
import { Fail } from '../../../../backend/kernel/fail.ts';
import type { Ctx, Env } from '../../../../backend/kernel/http/env.ts';
import { SLUG } from '../../../../backend/shared/lib/brand.ts';
import { formatRFC3339 } from '../../../../backend/shared/lib/times.ts';
import { Result } from '../accesslog.ts';
import { isCode } from '../crypto.ts';
import { openExport, sealExport, weakExport, type ExportMachine } from '../exportfile.ts';
import { ALL_MACHINES, checkImport, MAX_ENTRIES, MODE_PASSPHRASE, type ExportVariable, type Import } from '../store.ts';
import type { Vault } from '../vault.ts';
import { bad, body, str } from './common.ts';

export function transferRoutes(ctx: FeatureContext, v: Vault, gatedPassphrase: MiddlewareHandler<Env>): void {
  const { api } = ctx;

  /** The machines the variables' lists name, with their labels, kinds and
   * targets here. */
  const exportMachines = (vars: ExportVariable[]): ExportMachine[] => {
    const seen = new Set<string>();
    const out: ExportMachine[] = [];
    for (const id of vars.flatMap((x) => x.machines)) {
      if (id === ALL_MACHINES || seen.has(id)) continue;
      seen.add(id);
      const mc = ctx.machines.get(id);
      const local = mc ? mc.local : id === 'local';
      out.push({
        id,
        ...(mc?.label ? { label: mc.label } : {}),
        ...(local ? { local } : {}),
        ...(mc ? { kind: mc.kind } : {}),
        ...(mc?.target ? { target: mc.target } : {}),
      });
    }
    return out;
  };

  /** A variable's machines in a file mapped to this hub's: "*" stays; an
   * ssh machine by its id only with the same kind and target here; the
   * local machine only when its label is the same too; labels alone map
   * nothing. The others leave the list (they ask every time). */
  const mapMachines = (file: ExportMachine[], ms: string[]) => {
    const mapped: string[] = [];
    const unknown: string[] = [];
    for (const id of ms) {
      if (id === ALL_MACHINES) {
        mapped.push(id);
        continue;
      }
      const mc = ctx.machines.get(id);
      const f = file.find((m) => m.id === id);
      const ok = !!mc && !!f && (mc.local ? !!f.label && f.label === mc.label : f.kind === mc.kind && !!f.target && f.target === mc.target);
      (ok ? mapped : unknown).push(id);
    }
    return { mapped, unknown };
  };

  api.post('/export', ctx.mutating('export'), gatedPassphrase, async (c) => {
    const s = v.open();
    const b = await body(
      c,
      z.object({
        passphrase: z.string().default(''),
        filePassphrase: z.string().default(''),
        names: z.array(z.string()).nullish(),
        all: z.boolean().nullish(),
      }),
      1 << 20,
    );
    if ([...b.filePassphrase].length < MIN_EXPORT_PASSPHRASE) throw weakExport();
    const names = [...new Set(b.all ? s.list().map((i) => i.name) : (b.names ?? []))];
    if (!names.length || names.length > MAX_ENTRIES) throw bad('names to export, or all');
    if (s.status().mode !== MODE_PASSPHRASE) throw new Fail('no_passphrase', 409, 'the vault has no passphrase yet');
    // A bulk release: the vault's passphrase again, checked as any other.
    await v.passphraseChecked(c, s, b.passphrase);
    const file = await v.fileWork(c, async () => {
      const vars = await s.exportVariables(names);
      try {
        return await sealExport(
          { exported: formatRFC3339(new Date()), machines: exportMachines(vars), variables: vars },
          b.filePassphrase,
          s.kdf,
        );
      } finally {
        for (const x of vars) x.value = '';
      }
    });
    c.var.audit.count = names.length;
    // The file leaves only once its record is written.
    if (!(await v.record(c, 'vault.exported', v.pageAccess(c, 'export', names, Result.Exported)))) v.failLog();
    const d = new Date();
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return c.body(new Uint8Array(file), 200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="${SLUG}-vault-${day}.json"`,
      'Content-Length': String(file.length),
    });
  });

  const importSchema = z.object({
    file: z.string().default(''),
    passphrase: z.string().default(''),
    choices: z.array(z.object({ i: z.number().int(), action: z.string().default(''), as: str })).nullish(),
  });
  /** An import's request and its file opened. */
  const readImport = async (c: Ctx) => {
    const b = await body(c, importSchema, 2 * MAX_EXPORT_FILE + (1 << 20));
    if (Buffer.byteLength(b.file) > MAX_EXPORT_FILE) throw new Fail('too_large', 413, 'the export file is too large');
    return { b, e: await v.fileWork(c, () => openExport(Buffer.from(b.file), b.passphrase)) };
  };
  const importOf = (x: ExportVariable, machines: string[], overwrite: boolean): Import => ({
    name: x.name,
    value: x.value,
    description: x.description ?? '',
    machines,
    injectOnly: !!x.injectOnly,
    created: x.created,
    overwrite,
  });

  // What a file holds, without values.
  api.post('/import/preview', ctx.mutating('import_preview'), gatedPassphrase, async (c) => {
    const s = v.open();
    const { e } = await readImport(c);
    const variables = e.variables.map((x) => {
      const { mapped, unknown } = mapMachines(e.machines, x.machines);
      const invalid = checkImport(importOf(x, mapped, false))?.code;
      return {
        name: x.name,
        description: x.description ?? '',
        injectOnly: !!x.injectOnly,
        machines: mapped,
        ...(unknown.length ? { unknown } : {}),
        exists: !!s.get(x.name),
        ...(invalid ? { invalid } : {}),
      };
    });
    for (const x of e.variables) x.value = '';
    const machines = e.machines.map((m) => ({
      id: m.id,
      label: m.label ?? '',
      local: !!m.local,
      known: !mapMachines(e.machines, [m.id]).unknown.length,
    }));
    return c.json({ exported: e.exported, variables, machines } satisfies ImportPreview);
  });

  // Imports a file's variables as chosen, in one write.
  api.post('/import', ctx.mutating('import'), gatedPassphrase, async (c) => {
    const s = v.open();
    const { b, e } = await readImport(c);
    const list: Import[] = [];
    const names: string[] = [];
    const overwritten: string[] = [];
    const renamed: Record<string, string> = {};
    const done = new Set<number>();
    try {
      for (const ch of b.choices ?? []) {
        if (ch.i < 0 || ch.i >= e.variables.length || done.has(ch.i)) throw bad('a choice names no variable of the file, or one twice');
        done.add(ch.i);
        const x = e.variables[ch.i];
        const im = importOf(x, mapMachines(e.machines, x.machines).mapped, false);
        if (ch.action === 'skip') continue;
        if (ch.action === 'overwrite') {
          im.overwrite = true;
          overwritten.push(x.name);
        } else if (ch.action === 'rename') {
          im.name = ch.as ?? '';
          renamed[im.name] = x.name;
        } else if (ch.action !== 'import') throw bad('action is import, overwrite, rename or skip');
        list.push(im);
        names.push(im.name);
      }
      if (!list.length) throw bad('nothing to import');
      await s.importVariables(list).catch((x) => {
        if (isCode(x, 'vault_locked')) v.changed();
        throw x;
      });
    } finally {
      for (const x of [...list, ...e.variables]) x.value = '';
    }
    v.audit(c, 'vault.imported', {
      names,
      ...(overwritten.length ? { overwritten } : {}),
      ...(Object.keys(renamed).length ? { renamed } : {}),
    });
    v.changed();
    return c.json({ imported: names });
  });
}
