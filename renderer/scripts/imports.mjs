// The web UI's import graph, as the bundler sees it at run time: shared by
// scripts/cycles.mjs (no import cycles) and src/__tests__/cssOwnership.test.ts
// (every class a component names is styled where it renders).
//
// An import exists at run time when it is `import … from`, a side-effect
// `import '…'`, `export … from` or a dynamic `import('…')`. Imports the
// compiler erases are none: `import type`, `export type … from`, and a clause
// whose specifiers are all `type` ones.
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { parseSync, Visitor } from 'vite';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
const compilerPaths = JSON.parse(readFileSync(resolve(import.meta.dirname, '../tsconfig.json'), 'utf8')).compilerOptions.paths;
const resolvePackage = createRequire(import.meta.url).resolve;

/** The production modules below dir: .ts and .tsx files, tests
 * (__tests__) and declarations left out. */
export function sources(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name !== '__tests__' && name !== 'node_modules') out.push(...sources(path));
    } else if (/\.tsx?$/.test(name) && !name.endsWith('.d.ts') && !/\.test\.tsx?$/.test(name)) {
      out.push(path);
    }
  }
  if (dir === resolve(import.meta.dirname, '../src')) {
    for (const name of readdirSync(resolve(dir, '../../packages'))) {
      const root = resolve(dir, '../../packages', name, 'src');
      if (existsSync(root)) out.push(...sources(root));
    }
    const packages = resolve(dir, '../../plugins');
    for (const id of readdirSync(packages).sort()) {
      const entry = join(packages, id, 'ui');
      if (existsSync(entry)) out.push(...sources(entry));
      const contract = join(packages, id, 'shared/contract.ts');
      if (existsSync(contract)) out.push(contract);
      const desktopContract = join(packages, id, 'desktop/contract.ts');
      if (existsSync(desktopContract)) out.push(desktopContract);
    }
  }
  return out;
}

// Parse the original TS/TSX so a comment, regular expression or JSX text
// cannot add an edge and an import inside a template expression cannot hide.
// Type queries have their own AST nodes, distinct from lazy imports.
export function analyzeSource(text, file) {
  const parsed = parseSync(file, text, { preserveParens: false });
  if (parsed.errors.length) throw Error(file + ' ' + parsed.errors[0].message);
  const out = [];
  let nativeSelect = false;
  const visitor = new Visitor({
    JSXOpeningElement({ name }) {
      if (name.type === 'JSXIdentifier' && name.name === 'select') nativeSelect = true;
    },
    ImportDeclaration({ importKind, specifiers, source }) {
      if (importKind === 'type' || (specifiers.length && specifiers.every((s) => s.importKind === 'type'))) return;
      out.push({ spec: source.value, dynamic: false });
    },
    ExportNamedDeclaration({ exportKind, specifiers, source }) {
      if (!source || exportKind === 'type' || (specifiers.length && specifiers.every((s) => s.exportKind === 'type'))) return;
      out.push({ spec: source.value, dynamic: false });
    },
    ExportAllDeclaration({ exportKind, source }) {
      if (exportKind !== 'type') out.push({ spec: source.value, dynamic: false });
    },
    ImportExpression({ source }) {
      if (source.type === 'Literal' && typeof source.value === 'string') out.push({ spec: source.value, dynamic: true });
      if (source.type === 'TemplateLiteral' && !source.expressions.length) out.push({ spec: source.quasis[0].value.cooked, dynamic: true });
    },
  });
  visitor.visit(parsed.program);
  return { imports: out, nativeSelect };
}

/** The .ts or .tsx module a relative specifier of file names, else null. */
export function resolveModule(file, spec) {
  if (spec.startsWith('@host/')) {
    const target = compilerPaths[spec]?.[0];
    return target ? resolve(import.meta.dirname, '..', target) : null;
  }
  if (spec.startsWith('@workspace/')) return spec.endsWith('.css') ? null : resolvePackage(spec);
  if (!spec.startsWith('.')) return null;
  const base = resolve(dirname(file), spec.replace(/\?.*$/, ''));
  for (const path of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
    if (/\.tsx?$/.test(path) && existsSync(path) && statSync(path).isFile()) return path;
  }
  return null;
}

/** The stylesheet a relative specifier of file names and the bundler injects
 * into the page (no ?inline, ?url or ?raw query), else null. */
export function resolveStylesheet(file, spec) {
  if (spec.startsWith('@workspace/') && spec.endsWith('.css')) return resolvePackage(spec);
  if (!spec.startsWith('.') || spec.includes('?') || !spec.endsWith('.css')) return null;
  const path = resolve(dirname(file), spec);
  return existsSync(path) && statSync(path).isFile() ? path : null;
}
