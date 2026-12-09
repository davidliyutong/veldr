// Where a hub run from the sources finds the helpers native/build.sh built
// (dist/native of the repository): never in a compiled hub, which runs only
// the helpers it carries, installed, or bundled beside it, and never under
// the working directory. Read at the call: bundles without import.meta (the
// desktop shell's tests take the hub's modules in) find none.
import { fileURLToPath } from 'node:url';

/** The repository's dist/native when running from the sources; undefined
 * in a compiled executable (standalone: Bun's isStandaloneExecutable) and
 * where the module has no URL of its own. */
export function nativeDevDir(
  standalone = (globalThis as { Bun?: { isStandaloneExecutable?: boolean } }).Bun?.isStandaloneExecutable === true,
): string | undefined {
  if (standalone) return undefined;
  try {
    return fileURLToPath(new URL('../../../dist/native', import.meta.url));
  } catch {
    return undefined;
  }
}
