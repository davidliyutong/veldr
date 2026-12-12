// The web UI's import graph, as the bundler sees it at run time: shared by
// scripts/cycles.mjs (no import cycles) and src/__tests__/cssOwnership.test.ts
// (every class a component names is styled where it renders).
//
// An import exists at run time when it is `import … from`, a side-effect
// `import '…'`, `export … from` or a dynamic `import('…')`. Imports the
// compiler erases are none: `import type`, `export type … from`, and a clause
// whose specifiers are all `type` ones.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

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
  return out;
}

/** The text without comments, and with the contents of template literals
 * blanked, so that an import named in either is not taken for one. String
 * literals stay: module specifiers are strings. */
export function code(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && text[i] !== '\n') i++;
    } else if (c === '/' && d === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      out += ' ';
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== c && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === '`') {
      let j = i + 1;
      while (j < n && text[j] !== '`') j += text[j] === '\\' ? 2 : 1;
      out += '``';
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

// Whether an import or export clause (the text between the keyword and
// `from`) names nothing that exists at run time.
function erased(clause) {
  const text = clause.trim();
  if (/^type\b/.test(text) && !/^type\s*(,|$)/.test(text)) return true;
  const braces = /^\{([^}]*)\}$/.exec(text);
  if (!braces) return false;
  const names = braces[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return names.length > 0 && names.every((s) => /^type\s/.test(s));
}

/** The run-time imports of a module's text: each specifier and whether it
 * is a dynamic import(). */
export function imports(text) {
  const out = [];
  const src = code(text);
  const from = /(?:^|[\n;}])\s*(?:import|export)\b([^'";]*?)\bfrom\s*(['"])([^'"\n]+)\2/g;
  for (let m; (m = from.exec(src));) if (!erased(m[1])) out.push({ spec: m[3], dynamic: false });
  const bare = /(?:^|[\n;}])\s*import\s*(['"])([^'"\n]+)\1/g;
  for (let m; (m = bare.exec(src));) out.push({ spec: m[2], dynamic: false });
  const dynamic = /\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g;
  for (let m; (m = dynamic.exec(src));) out.push({ spec: m[2], dynamic: true });
  return out;
}

/** The .ts or .tsx module a relative specifier of file names, else null. */
export function resolveModule(file, spec) {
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
  if (!spec.startsWith('.') || spec.includes('?') || !spec.endsWith('.css')) return null;
  const path = resolve(dirname(file), spec);
  return existsSync(path) && statSync(path).isFile() ? path : null;
}
