// Build the optional packages for a local folder source. This task never
// uses release credentials, even when the calling shell has them set.
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { distributedIds, packageIds } from '../hosts/common/distributions.ts';
import { shippedArchive } from '../hosts/bun/distributions.ts';
import { checkModule } from '../hosts/bun/plugin-build.ts';
import { digest, readPackage } from '../shared/plugins/archive.ts';
import { write } from '../shared/host/userfile.ts';

const out = resolve('dist/plugin-test');
const archives = new Map<string, Buffer>();
for (const id of packageIds.filter((id) => !distributedIds.includes(id)).sort()) {
  const bytes = await shippedArchive(id, undefined, { nativeDir: 'dist/native', requireNative: true, requireNativeSums: true });
  const { manifest, signer } = await readPackage(bytes, checkModule);
  if (signer || manifest.id !== id) throw Error('Unexpected development package: ' + id);
  archives.set(id + '.zip', bytes);
  console.log(id + '@' + manifest.version);
}

mkdirSync(out, { recursive: true, mode: 0o700 });
const sums = join(out, 'SHA256SUMS');
const prior = existsSync(sums) ? readFileSync(sums, 'utf8') : '';
const options = { private: true, preserveDirectoryMode: true, lock: false } as const;
const lines = [];
for (const [name, bytes] of archives) {
  write(join(out, name), bytes, options);
  lines.push(digest(bytes) + '  ' + name);
}
// Only clean up retired outputs that still match the previous build.
for (const [, sha, name] of prior.matchAll(/^([0-9a-f]{64})  ([a-z][a-z0-9]*\.zip)$/gm)) {
  if (archives.has(name!)) continue;
  const file = join(out, name!);
  if (existsSync(file) && digest(readFileSync(file)) === sha) unlinkSync(file);
}
write(sums, lines.join('\n') + '\n', options);
console.log(archives.size + ' unsigned packages in ' + out);
