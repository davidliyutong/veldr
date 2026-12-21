// Local declarations refer to checked-in sources and tests. Discovery never
// runs a command or contacts an address supplied by a declaration.
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

const text = z.string().trim().min(1);
const input = z.string().regex(/^(?:backend\/shared|plugins\/[a-z][a-z0-9]*\/(?:hub|shared|machine))\/(?:[\w-]+\/)*[\w-]+\.ts$/);
const test = z
  .string()
  .regex(/^(?:backend|plugins\/[a-z][a-z0-9]*\/(?:hub|machine|shared|scripts)\/__tests__)\/(?:[\w-]+\/)*[\w.-]+\.test\.ts$/);
const snapshot = z.string().regex(/^(?:spec\/(?:pricing|datasets)|plugins\/[a-z][a-z0-9]*\/data)\/(?:[\w-]+\/)*[\w.-]+\.json$/);
const common = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/),
  maintainer: text,
  authority: text,
  comparison: text,
  freshness: text,
  delivery: text,
  fallback: text,
  inputs: z.array(input).optional(),
  replay: z.array(test).min(1),
});
const declaration = z.union([
  common.extend({ scope: z.literal('private'), snapshot: z.never().optional() }),
  common.extend({ scope: z.never().optional(), snapshot: snapshot.optional() }),
]);

export function datasetDeclarations(base: string) {
  const root = realpathSync(base);
  const paths = ['backend/shared', 'plugins/*/hub', 'plugins/*/shared', 'plugins/*/machine']
    .flatMap((dir) => [...new Bun.Glob(dir + '/**/*.dataset.json').scanSync({ cwd: root })])
    .map((p) => p.replaceAll('\\', '/'))
    .sort();
  const seen = new Set<string>();
  function regular(file: string) {
    const path = join(root, file);
    try {
      return realpathSync(path) === path && lstatSync(path).isFile();
    } catch {
      return false;
    }
  }
  return paths.map((path) => {
    const owner = path.replace(/\.dataset\.json$/, '.ts');
    if (!regular(path) || !regular(owner)) throw Error('Invalid dataset owner ' + path);
    const parsed = declaration.safeParse(JSON.parse(readFileSync(join(root, path), 'utf8')));
    if (!parsed.success) throw Error('Invalid dataset declaration ' + path);
    const row = parsed.data;
    if (seen.has(row.id) || !row.replay.every(regular) || row.inputs?.some((file) => !regular(file)))
      throw Error('Invalid dataset declaration ' + path);
    seen.add(row.id);
    return {
      ...row,
      owner,
      declaration: path,
      baseline: row.scope === 'private' ? null : (row.snapshot ?? owner),
      consumers: [] as string[],
    };
  });
}

export function datasetInputs(row: ReturnType<typeof datasetDeclarations>[number]) {
  return new Set([row.declaration, row.owner, ...(row.snapshot ? [row.snapshot] : []), ...(row.inputs ?? [])]);
}
