// Bun macro: the Agent SDK this repository is built and tested with, read
// from the development dependency when the code is compiled, so that an
// upgrade of the dependency is the only edit a new version takes.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const NAME = '@anthropic-ai/claude-agent-sdk';

export function testedSdk(): { version: string; integrity: string; entrySha256: string } {
  // Not new URL(…, import.meta.url), which Vite rewrites in the tests it runs.
  const backend = join(dirname(fileURLToPath(import.meta.url)), '../../..');
  const read = (path: string) => readFileSync(join(backend, path));
  const version: string = JSON.parse(read('package.json').toString()).devDependencies[NAME];
  const lock = read('pnpm-lock.yaml').toString();
  const at = lock.indexOf(`\n  '${NAME}@${version}':\n`);
  const integrity = at < 0 ? undefined : /integrity: (sha512-[A-Za-z0-9+/=]+)/.exec(lock.slice(at, at + 400))?.[1];
  if (!integrity) throw new Error(`pnpm-lock.yaml has no ${NAME} ${version}`);
  const dir = `node_modules/${NAME}`;
  const installed = JSON.parse(read(`${dir}/package.json`).toString()).version;
  if (installed !== version) throw new Error(`${NAME} ${installed} is installed, not ${version}: run pnpm install in backend/`);
  return {
    version,
    integrity,
    entrySha256: createHash('sha256')
      .update(read(`${dir}/sdk.mjs`))
      .digest('hex'),
  };
}
