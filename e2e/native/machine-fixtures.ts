// The raw node probes have no Hub. Use the Hub's catalog encoder and the
// packaged ZIPs, building optional services from the same tree as the core.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { packPlugin } from '../../backend/hosts/bun/plugin-build.ts';
import { digest, readPackage } from '../../backend/shared/plugins/archive.ts';
import { encodeCatalog } from '../../backend/shared/plugins/machine.ts';
import distribution from '../../spec/plugin-distribution.json';

const [exe, home, ...ids] = process.argv.slice(2);
if (!exe || !home || !ids.length) throw Error('expected executable, temporary home and plugin IDs');
const entries = [];
for (const id of ids) {
  const file = join(home, id + '.zip');
  if (distribution.bundled.includes(id)) {
    execFileSync(exe, ['plugin', 'export', id, '--out', file], { cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin' } });
  } else {
    writeFileSync(file, (await packPlugin(join(import.meta.dir, '../../plugins', id))).bytes);
  }
  const dist = await readPackage(readFileSync(file));
  if (dist.manifest.id !== id || !dist.manifest.service || !dist.modules.machine) throw Error('expected machine service ' + id);
  writeFileSync(join(home, id + '.mjs'), dist.modules.machine);
  entries.push(dist);
}
process.stdout.write(encodeCatalog(digest(Buffer.from(home)), entries));
