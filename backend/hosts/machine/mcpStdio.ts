import type { ServeMcp } from '#machine/mcp.ts';

const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;

/** The process owns the command's stdio and signals until every call ends. */
export async function runMcp<O>(serve: ServeMcp<O>, options: O): Promise<number> {
  const ac = new AbortController();
  const stop = () => ac.abort();
  for (const sig of signals) process.on(sig, stop);
  try {
    await serve(options, process.stdin, process.stdout, ac.signal);
    return 0;
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    return 1;
  } finally {
    for (const sig of signals) process.off(sig, stop);
  }
}
