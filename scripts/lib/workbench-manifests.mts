// The standalone compiler substitutes the manifest at pack time. Editors
// and tsc need its current literal types even before the first pack.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function manifestSource(text: string) {
  const { defaultInstall: _, ...manifest } = JSON.parse(text);
  return 'export const manifest = ' + JSON.stringify(manifest) + ' as const;\n';
}

export function writeProjectManifest(dir: string) {
  const base = join(dir, 'manifest');
  let source = manifestSource(readFileSync(base + '.json', 'utf8'));
  if (existsSync(join(dir, 'ui/i18n/en.ts'))) {
    source +=
      "type ProjectLabels = typeof import('./ui/i18n/en').en;\n" +
      "declare module '../../sdk/renderer/src/i18n/en' { interface PackageMessages extends ProjectLabels {} }\n";
  }
  writeFileSync(base + '.gen.ts', source);
}

if (import.meta.main) {
  for (const entry of readdirSync('plugins', { withFileTypes: true })) {
    if (entry.isDirectory()) writeProjectManifest(join('plugins', entry.name));
  }
}
