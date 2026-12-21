import { TaskSlots } from '../../../backend/machine/taskSlots.ts';
import { defineMachine } from '../../../backend/machine/feature.ts';
import { isExecutable } from '../../../backend/shared/host/path.ts';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { posix } from 'node:path';
import { reapJobs } from './jobs.ts';
import { compile, toolchain } from './compiler.ts';
import { source } from './source.ts';
import { latexProtocol, tools } from '../protocol.ts';

// Check fixed executable names only. Never start a tool from a project's PATH.
export async function availableTools(path: string, signal: AbortSignal) {
  const dirs = [...new Set(path.split(':').filter((dir) => dir.startsWith('/')))].slice(0, 64);
  const available: (typeof tools)[number][] = [];
  for (const tool of tools) {
    for (const dir of dirs) {
      if (signal.aborted) throw new Fail('cancelled');
      if (await isExecutable(posix.join(dir, tool))) {
        available.push(tool);
        break;
      }
    }
  }
  return { available };
}

export function latexMachine() {
  return defineMachine(latexProtocol, (env) => {
    const jobs = env.cachePath ?? env.run;
    let active = 0;
    const builds = new TaskSlots(1);
    let reads = 0;
    return {
      housekeep: (now) => reapJobs(jobs, now.getTime(), env.signal),
      actions: {
        async source(p, ctx) {
          if (reads >= 4) throw new Fail('busy', 503);
          reads++;
          try {
            return await source(p.root, p.name, ctx.signal, p.pinned);
          } finally {
            reads--;
          }
        },
        async compile(p, ctx) {
          const { result, resources } = await builds.run(
            ctx,
            async () => {
              const started = performance.now();
              const chain = await toolchain(ctx.signal);
              if (!chain) throw new Fail('unavailable', 503);
              const ready = performance.now();
              const build = await compile(p, jobs, chain, ctx.signal);
              return { ...build, nodeTiming: { prepareMs: Math.round(ready - started), compileMs: Math.round(performance.now() - ready) } };
            },
            (build) => (build.pdf ? 'completed' : 'failed'),
          );
          return { ...result, nodeTiming: { ...result.nodeTiming, resources } };
        },
        async tools(_, ctx) {
          if (active >= 2) throw new Fail('busy', 503);
          active++;
          try {
            const found = await availableTools(ctx.environ().PATH ?? '', AbortSignal.any([ctx.signal, AbortSignal.timeout(4000)]));
            const compiler = !!(await toolchain(ctx.signal));
            return { ...found, compiler, graphics: compiler };
          } finally {
            active--;
          }
        },
      },
    };
  });
}

export { latexMachine as createPlugin };
