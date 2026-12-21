import { TaskSlots } from '../../../backend/machine/taskSlots.ts';
import { stat } from 'node:fs/promises';
import { posix } from 'node:path';
import { defineMachine } from '../../../backend/machine/feature.ts';
import { Stopped } from '../../../backend/machine/sys/ignore.ts';
import { readProjectFile, READ_CHUNK, walkCalls, walkProject } from '../../../backend/machine/sys/project.ts';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { Pending } from '../../../backend/shared/lib/wait.ts';
import { statisticsProtocol, type Summary } from '../protocol.ts';
import { attributes, excludedBy, type Attributes } from './attributes.ts';
import { countFile } from './lines.ts';

const excluded = new Set(['.git', '.svn', '.hg', '.jj', '.bzr', 'CVS', 'node_modules', '.gitignore', '.gitattributes']);
const pathKey = (s: string) => (process.platform === 'darwin' ? s.normalize('NFC').toLowerCase() : s);

export async function scan(
  dir: string,
  signal: AbortSignal,
  options: { exclude?: string[]; pending?: Pending; timeoutMs?: number; maxBytes?: number; maxFiles?: number } = {},
): Promise<Summary> {
  const start = performance.now();
  const counts = { visited: 0, directories: 0 };
  const pending = options.pending ?? new Pending();
  const ms = options.timeoutMs ?? 30_000;
  const end = Date.now() + ms;
  const timeout = AbortSignal.timeout(ms);
  const expired = () => timeout.aborted || Date.now() >= end;
  const w = walkCalls(AbortSignal.any([signal, timeout]), expired, pending);
  const skip = new Set(options.exclude?.map(pathKey));
  const skipped = { binary: 0, large: 0, ignored: 0, link: 0, generated: 0, vendored: 0, unreadable: 0 };
  w.ruleError = () => skipped.unreadable++;
  const rows = new Map<string, Summary['languages'][number]>();
  const budget = { left: options.maxBytes ?? 256 << 20 };
  const buf = Buffer.allocUnsafe(READ_CHUNK);
  let limit = false;
  try {
    const st = await w.call(() => stat(dir));
    if (!st.isDirectory()) throw new Fail('not_dir', 400);
    const result = await walkProject<Attributes>({
      dir,
      calls: w,
      counts,
      pending,
      ignore: true,
      canonical: options.exclude !== undefined,
      maxEntries: 100_000,
      maxFiles: options.maxFiles ?? 50_000,
      initial: { generated: [], vendored: [] },
      enter: (abs, rel, parent) => attributes(abs, rel, parent, w),
      accept: ({ name, abs }) => !excluded.has(name) && !skip.has(pathKey(abs)),
      unreadable(rel) {
        if (!rel) throw new Fail('denied', 403);
        skipped.unreadable++;
      },
      skipped(reason) {
        skipped[reason]++;
      },
      async visit({ directory, abs, rel, name }, state) {
        if (directory) return true;
        const reason = excludedBy(rel, name, state);
        if (reason) {
          skipped[reason]++;
          return true;
        }
        const parts: Buffer[] = [];
        const outcome = await readProjectFile(
          abs,
          w,
          buf,
          4 << 20,
          budget,
          (chunk) => {
            parts.push(Buffer.from(chunk));
            return true;
          },
          true,
        );
        if (outcome === 'budget') {
          limit = true;
          return false;
        }
        if (outcome === 'stop') return false;
        if (outcome !== 'text') {
          skipped[outcome]++;
          return true;
        }
        const row = countFile(name, Buffer.concat(parts));
        const previous = rows.get(row.id);
        if (!previous) rows.set(row.id, row);
        else for (const key of ['files', 'lines', 'blank', 'comments', 'code', 'bytes'] as const) previous[key] += row[key];
        return true;
      },
    });
    if (result === 'limit' || result === 'rules') limit = true;
  } catch (e) {
    if (e instanceof Fail) throw e;
    if (!(e instanceof Stopped))
      throw (e as NodeJS.ErrnoException).code === 'ENOENT' ? new Fail('not_found', 404) : new Fail('denied', 403);
  }
  if (signal.aborted) throw new Fail('cancelled', 400);
  return {
    walk: { ...counts, scanMs: Math.round(performance.now() - start), pendingCalls: pending.count },
    languages: [...rows.values()].sort((a, b) => b.lines - a.lines || a.id.localeCompare(b.id)),
    skipped,
    status: expired() ? 'timeout' : limit ? 'limit' : skipped.unreadable ? 'partial' : 'complete',
  };
}

export function statisticsMachine() {
  return defineMachine(statisticsProtocol, () => {
    const scans = new TaskSlots(2);
    return {
      actions: {
        async scan(p, ctx) {
          const { result, resources } = await scans.run(
            ctx,
            (pending) => scan(posix.resolve(p.dir), ctx.signal, { pending, exclude: p.exclude }),
            (data) => (data.status === 'timeout' ? 'timedOut' : 'completed'),
          );
          return result.walk ? { ...result, walk: { ...result.walk, resources } } : result;
        },
      },
    };
  });
}

export { statisticsMachine as createPlugin };
