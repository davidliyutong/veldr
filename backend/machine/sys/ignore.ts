// Shared subset for path completion and the built-in text search. The
// nearest, last matching rule wins. Excluded parents are never descended.
import { constants, type Stats } from 'node:fs';
import { openNoLinksAsync } from './fs.ts';
import { posix } from 'node:path';
import { RE2JS } from 're2js';

const MAX_GITIGNORE = 128 << 10;
export interface IgnoreRule {
  negate: boolean;
  base: string;
  re: RE2JS;
  dirOnly: boolean;
  anchored: boolean;
}

/** Compiles a single .gitignore line into a linear-time RE2JS rule; null for
 * blank/comment. */
export function compileIgnore(raw: string, base: string): IgnoreRule | null {
  // Leading spaces are part of the name. Only an unescaped final space
  // is padding. Preserve backslashes until the glob is tokenized.
  let end = raw.endsWith('\r') ? raw.length - 1 : raw.length;
  while (end && raw[end - 1] === ' ') {
    let i = end - 1;
    while (i > 0 && raw[i - 1] === '\\') i--;
    if ((end - 1 - i) % 2) break;
    end--;
  }
  let line = raw.slice(0, end);
  if (!line || line.startsWith('#')) return null;
  const negate = line.startsWith('!');
  if (negate) line = line.slice(1);
  const dirOnly = line.endsWith('/');
  let pat = dirOnly ? line.slice(0, -1) : line;
  if (!pat) return null;
  const anchored = pat.startsWith('/') || pat.includes('/');
  if (pat.startsWith('/')) pat = pat.slice(1);
  // Convert glob syntax (*, **, ?) to RE2 safely in linear time.
  let rx = '^';
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i]!;
    if (ch === '\\') {
      if (++i === pat.length) return null;
      rx += RE2JS.quote(pat[i]!);
    } else if (ch === '*') {
      const start = i;
      while (pat[i + 1] === '*') i++;
      // Only a whole ** path component can cross directory boundaries.
      const recursive = i > start && (start === 0 || pat[start - 1] === '/');
      if (recursive && pat[i + 1] === '/') {
        rx += '(?:[^/]+/)*';
        i++;
      } else if (recursive && i + 1 === pat.length) rx += '(?s:.*)';
      else rx += '[^/]*';
    } else if (ch === '?') {
      rx += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      rx += '\\' + ch;
    } else {
      rx += ch;
    }
  }
  rx += '$';
  try {
    return { base, negate, re: RE2JS.compile(rx), dirOnly, anchored };
  } catch {
    return null;
  }
}

/** The walk's calls: none is started once it stopped, which fails them
 * with Stopped. */
export interface Calls {
  call<T>(start: () => Promise<T>): Promise<T>;
  stopped(): boolean;
  // The limit spans all directories in this walk.
  rulesLeft: number;
  ruleBytesLeft: number;
  ruleError?: () => void;
  lstat(p: string): Promise<Stats>;
}

/** The walk stopped: its time ran out or the hub stopped waiting. */
export class Stopped extends Error {}
export class RuleLimit extends Error {}

/** Read only a regular rules file at its canonical location. */
export async function readRules(dir: string, name: '.gitignore' | '.gitattributes', w: Calls): Promise<string> {
  const file = posix.join(dir, name);
  try {
    if (!(await w.call(() => w.lstat(file))).isFile()) return '';
    return await w.call(async () => {
      const f = await openNoLinksAsync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      try {
        if (w.stopped()) return '';
        const st = await f.stat();
        if (!st.isFile() || st.nlink !== 1 || w.stopped()) return '';
        if (st.size > MAX_GITIGNORE || st.size > w.ruleBytesLeft) throw new RuleLimit();
        const buf = Buffer.alloc(st.size);
        if (!buf.length) return '';
        let n = 0;
        while (n < buf.length) {
          if (w.stopped()) throw new Stopped();
          const { bytesRead } = await f.read(buf, n, buf.length - n, n);
          if (!bytesRead) {
            w.ruleError?.();
            break;
          }
          n += bytesRead;
          w.ruleBytesLeft -= bytesRead;
        }
        return buf.subarray(0, n).toString('utf8');
      } finally {
        await f.close();
      }
    });
  } catch (e) {
    if (e instanceof Stopped || e instanceof RuleLimit) throw e;
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') w.ruleError?.();
    return '';
  }
}

export async function readGitignore(dir: string, relBase: string, w: Calls): Promise<IgnoreRule[]> {
  const text = await readRules(dir, '.gitignore', w);
  const rules: IgnoreRule[] = [];
  for (const line of text.split('\n')) {
    if (w.stopped()) throw new Stopped();
    const r = compileIgnore(line, relBase);
    if (r && --w.rulesLeft < 0) throw new RuleLimit();
    if (r) rules.push(r);
  }
  return rules;
}

export function isIgnored(rel: string, name: string, isDir: boolean, rules: readonly IgnoreRule[]): boolean {
  for (let i = rules.length - 1; i >= 0; i--) {
    const r = rules[i]!;
    if (r.dirOnly && !isDir) continue;
    let target = rel;
    if (r.base !== '') {
      if (!rel.startsWith(r.base + '/')) continue;
      target = rel.slice(r.base.length + 1);
    }
    if (r.re.matcher(r.anchored ? target : name).matches()) return !r.negate;
  }
  return false;
}
