import rows from '../../../spec/languages.json';

export interface LanguageRule {
  id: string;
  names?: string[];
  prefixes?: string[];
  extensions?: string[];
  interpreters?: string[];
  line?: string;
  block?: string[];
}

export const languageRules = new Map<string, LanguageRule>(rows.map((row) => [row.id, row]));
const lower = (s: string) => s.toLowerCase();

function index(keys: (l: LanguageRule) => string[] | undefined): Map<string, string> {
  const m = new Map<string, string>();
  for (const l of rows) for (const k of keys(l) ?? []) m.set(k, l.id);
  return m;
}

const byName = index((l) => l.names);
const byPrefix = index((l) => l.prefixes);
const byExtension = index((l) => l.extensions);
const byInterpreter = index((l) => l.interpreters);
const prefixes = [...byPrefix.keys()];
/** Endings that say a file is a copy of another kind of file
 * (`Makefile.in`, `config.yaml.example`). */
const COPY_ENDINGS = ['.in', '.example', '.sample', '.template', '.tmpl', '.dist', '.bak', '.orig'];

function byFileName(base: string): string | undefined {
  const exact = byName.get(base);
  if (exact) return exact;
  for (const p of prefixes) {
    if (base.length > p.length && base.startsWith(p) && (base[p.length] === '.' || base[p.length] === '-')) return byPrefix.get(p);
  }
  // A dotfile without another dot (`.bashrc`) has a name, no extension.
  const dot = base.lastIndexOf('.');
  if (dot > 0) return byExtension.get(base.slice(dot + 1));
  return undefined;
}

/** The program a `#!` line starts (`#!/usr/bin/env -S node --flag`: node). */
function interpreterOf(firstLine: string): string | undefined {
  // Some editors strip the BOM and split on CR before handing us a
  // line. Apply the same boundary to raw previews and machine buffers.
  const offset = firstLine.charCodeAt(0) === 0xfeff ? 1 : 0;
  if (!firstLine.startsWith('#!', offset)) return undefined;
  // Read one extra character to tell a final word from a cut-off one.
  const limit = 1024;
  const head = firstLine.slice(offset, offset + limit + 1).split(/[\r\n]/, 1)[0];
  const words = head.slice(2).trimStart().split(/\s+/);
  if (head.length > limit) words.pop();
  const base = (w: string) => lower(w.slice(w.lastIndexOf('/') + 1));
  let prog = base(words[0] ?? '');
  if (prog === 'env') {
    // Only inspect simple, literal env arguments. An assignment or an
    // option's argument can itself end in a known interpreter name.
    let i = 1;
    for (; i < words.length; i++) {
      const arg = words[i];
      if (arg === '--') {
        i++;
        break;
      }
      if (!arg.startsWith('-')) break;
      if (arg === '-u' || arg === '--unset' || arg === '-C' || arg === '--chdir') i++;
      else if (!['-S', '--split-string', '-i', '--ignore-environment', '-'].includes(arg) && !/^--(unset|chdir)=/.test(arg)) return;
    }
    while (i < words.length && /^[a-zA-Z_]\w*=/.test(words[i])) i++;
    prog = base(words[i] ?? '');
  }
  if (!prog) return undefined;
  return byInterpreter.get(prog) ?? byInterpreter.get(prog.replace(/[\d.]+$/, ''));
}

/** The id of the language of a file by its name, and for a name that says
 * nothing by the program of its first line (`#!/usr/bin/env python3`). */
export function languageOf(fileName: string, firstLine?: string): string | undefined {
  const base = lower(fileName.slice(fileName.lastIndexOf('/') + 1));
  const found = byFileName(base);
  if (found) return found;
  for (const e of COPY_ENDINGS) {
    if (base.length > e.length && base.endsWith(e)) {
      const inner = byFileName(base.slice(0, -e.length));
      if (inner) return inner;
      break;
    }
  }
  return firstLine === undefined ? undefined : interpreterOf(firstLine);
}
