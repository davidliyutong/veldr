import type { manifest } from '../../manifest.gen.ts';
type Context = PluginContext<typeof manifest>;
// Export and import routes under /api/p/vault: variables leave in an encrypted
// file the hub builds, so values never reach a browser, and come back in one
// write. An export is recorded durably before the file is sent. An import sends
// the file and its passphrase twice, for the preview and the changes: the hub
// keeps nothing of a file between the two.
import { MAX_EXPORT_FILE, MIN_EXPORT_PASSPHRASE, type ImportPreview } from '../../shared/contract.ts';
import type { MiddlewareHandler } from '../../../../backend/shared/vendor/hono.ts';
import { z } from '../../../../backend/shared/vendor/zod.ts';
import type { PluginContext } from '../../../../backend/plugin-api/plugin.ts';
import { Fail } from '../../../../backend/plugin-api/errors.ts';
import type { Ctx, Env } from '../../../../backend/plugin-api/http.ts';
import { SLUG } from '../../../../backend/plugin-api/brand.ts';
import { formatRFC3339 } from '../../../../backend/plugin-api/async.ts';
import { Result } from '../accesslog.ts';
import { isCode } from '../crypto.ts';
import { openExport, sealExport, weakExport } from '../exportfile.ts';
import { checkImport, MAX_ENTRIES, MODE_PASSPHRASE, type ExportVariable, type Import } from '../store.ts';
import type { Vault } from '../vault.ts';
import { bad, body, str } from './common.ts';

export function transferRoutes(ctx: Context, v: Vault, unlocked: MiddlewareHandler<Env>): void {
  const { api } = ctx.http;

  api.post('/export', unlocked, async (c) => {
    const s = v.open();
    const b = await body(
      c,
      z.object({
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
    const gen = v.unlockGeneration();
    if (gen === null) throw v.lockedFail();
    const file = await v.fileWork(c, async () => {
      const vars = await s.exportVariables(names);
      try {
        if (v.unlockGeneration() !== gen) return null;
        return await sealExport({ exported: formatRFC3339(new Date()), variables: vars }, b.filePassphrase, s.kdf);
      } finally {
        for (const x of vars) x.value = '';
      }
    });
    c.var.audit.count = names.length;
    // The file leaves only once its record is written and the unlock
    // generation still matches.
    const outcome = await v.commitRelease(gen, c, 'vault.exported', v.pageAccess(c, 'export', names, Result.Exported));
    if (outcome !== 'ok' || !file) {
      file?.fill(0);
      if (outcome === 'log_failed') v.failLog();
      throw v.lockedFail();
    }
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
  const importOf = (x: ExportVariable, overwrite: boolean): Import => ({
    name: x.name,
    value: x.value,
    description: x.description ?? '',
    created: x.created,
    overwrite,
  });

  // What a file holds, without values.
  api.post('/import/preview', unlocked, async (c) => {
    const s = v.open();
    const { e } = await readImport(c);
    const variables = e.variables.map((x) => {
      const invalid = checkImport(importOf(x, false))?.code;
      return {
        name: x.name,
        description: x.description ?? '',
        exists: !!s.get(x.name),
        ...(invalid ? { invalid } : {}),
      };
    });
    for (const x of e.variables) x.value = '';
    return c.json({ exported: e.exported, variables } satisfies ImportPreview);
  });

  // Imports a file's variables as chosen, in one write.
  api.post('/import', unlocked, async (c) => {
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
        const im = importOf(x, false);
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
