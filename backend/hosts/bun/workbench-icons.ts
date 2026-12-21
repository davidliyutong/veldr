import { gunzipSync } from 'node:zlib';

export const iconFile = 'plugin-icons.gz';

// Build one tree-shakable ESM input for the offline compiler. Lucide's public
// dynamic loaders expose the icon data; its named exports include aliases
// that must resolve to the very same component. Only the renderer owns React
// and the Lucide context.
async function generate() {
  const pkg = new URL(import.meta.resolve('lucide-react/package.json'));
  const { module } = await Bun.file(pkg).json();
  const lucide = await import(new URL(module, pkg).href);
  const { default: loaders } = await import(import.meta.resolve('lucide-react/dynamicIconImports'));
  const data = new Map<object, unknown>();
  for (const load of Object.values<() => Promise<{ default: object; __iconData: unknown }>>(loaders)) {
    const icon = await load();
    data.set(icon.default, icon.__iconData);
  }
  const names = new Map(Object.entries<object>(lucide.icons).map(([name, icon]) => [icon, name]));
  const lines = [
    '/*! ' + (await Bun.file(new URL('LICENSE', pkg)).text()) + ' */',
    "import {createLucideIcon} from '@host/icons';",
    "export {createLucideIcon, Icon, LucideProvider, useLucideContext} from '@host/icons';",
  ];
  for (const [icon, name] of names) {
    const value = data.get(icon);
    if (!value) throw Error('missing Lucide icon data: ' + name);
    lines.push('export const ' + name + '=/* @__PURE__ */createLucideIcon(' + JSON.stringify(value) + ');');
  }
  for (const [alias, icon] of Object.entries<object>(lucide)) {
    const name = names.get(icon);
    if (name && alias !== name) lines.push('export {' + name + ' as ' + alias + '};');
  }
  lines.push('export const icons={' + [...names.values()].join(',') + '};');
  return lines.join('\n');
}

async function source() {
  if (!Bun.isStandaloneExecutable) return generate();
  const file = Bun.embeddedFiles.find((f) => (f as File).name === iconFile);
  if (!file) throw Error('missing icon SDK');
  return gunzipSync(await file.arrayBuffer()).toString();
}

let icons: Promise<string> | undefined;
export function iconSource() {
  return (icons ??= source());
}
