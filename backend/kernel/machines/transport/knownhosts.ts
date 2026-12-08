// The hub's own known hosts file (hubssh.ts names it to ssh): read, its
// entries listed and removed, and, once, filled from the user's files with
// the lines of the hosts the hub's machines reach. ssh itself adds a key
// the user accepted (askpass.ts) and checks every connection against it;
// the hub never writes a key of its own choosing. The format is OpenSSH's
// (sshd(8) SSH_KNOWN_HOSTS FILE FORMAT): `[@marker] patterns keytype key
// [comment]`, the patterns a comma list with * ? and ! or one hashed name
// `|1|salt|HMAC-SHA1(salt, name)`, a name being `host` or `[host]:port`.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, openSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { Fail } from '#kernel/fail.ts';
import { blobFingerprint } from '#shared/lib/sshkey.ts';

/** The most of a known hosts file read: the user's may be long, the
 * hub's holds a few machines'. */
export const MAX_KNOWN_HOSTS = 1 << 20;
/** The most entries listed. */
export const MAX_ENTRIES = 2000;

export interface KnownHost {
  /** The line's id: what removes it, stable while the line is. */
  id: string;
  /** The names it is for as written; empty when hashed. */
  hosts: string[];
  hashed: boolean;
  /** @cert-authority or @revoked. */
  marker?: 'cert-authority' | 'revoked';
  keyType: string;
  fingerprint: string;
}

/** A line's parts; undefined for a comment, a blank or what is no entry. */
function parse(line: string): { marker?: KnownHost['marker']; patterns: string; keyType: string; key: string } | undefined {
  const t = line.trim();
  if (t === '' || t.startsWith('#')) return undefined;
  const f = t.split(/\s+/);
  let marker: KnownHost['marker'];
  if (f[0]!.startsWith('@')) {
    const m = f.shift()!.slice(1);
    if (m !== 'cert-authority' && m !== 'revoked') return undefined;
    marker = m;
  }
  const [patterns, keyType, key] = f;
  if (!patterns || !keyType || !key) return undefined;
  return { ...(marker ? { marker } : {}), patterns, keyType, key };
}

const lineId = (line: string) => createHash('sha256').update(line.trim()).digest('hex').slice(0, 16);

/** OpenSSH's wildcard match: * any run, ? one character, case ignored. */
function wildcard(pattern: string, name: string): boolean {
  const re = new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.')}$`,
    'i',
  );
  return re.test(name);
}

/** Whether a line's patterns are for name (`host` or `[host]:port`). */
export function patternsMatch(patterns: string, name: string): boolean {
  if (patterns.startsWith('|1|')) {
    const [, , salt, hash] = patterns.split('|');
    if (!salt || !hash) return false;
    const mac = createHmac('sha1', Buffer.from(salt, 'base64')).update(name).digest('base64');
    return mac === hash;
  }
  let hit = false;
  for (const p of patterns.split(',')) {
    if (p.startsWith('!')) {
      if (wildcard(p.slice(1), name)) return false;
    } else if (wildcard(p, name)) hit = true;
  }
  return hit;
}

/** The name a host is known by: `host` on port 22, `[host]:port` otherwise. */
export const knownName = (host: string, port = 22): string => (port === 22 ? host : `[${host}]:${port}`);

/** A file's text, at most MAX_KNOWN_HOSTS of it; '' when there is none. */
export function readKnownHosts(file: string): string {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return '';
  }
  try {
    const buf = Buffer.alloc(MAX_KNOWN_HOSTS);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/** The entries of a known hosts text. */
export function knownHosts(text: string): KnownHost[] {
  const out: KnownHost[] = [];
  for (const line of text.split('\n')) {
    const e = parse(line);
    if (!e) continue;
    const fingerprint = blobFingerprint(e.key);
    if (!fingerprint) continue;
    const hashed = e.patterns.startsWith('|1|');
    out.push({
      id: lineId(line),
      hosts: hashed ? [] : e.patterns.split(','),
      hashed,
      ...(e.marker ? { marker: e.marker } : {}),
      keyType: e.keyType,
      fingerprint,
    });
    if (out.length >= MAX_ENTRIES) break;
  }
  return out;
}

/** Writes a file private to the user, by a rename. */
function writePrivate(file: string, text: string): void {
  const tmp = `${file}.${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** Removes the entry of id from the file; whether it was there. A file
 * longer than what is read is refused rather than written back cut. */
export function removeKnownHost(file: string, id: string): boolean {
  if (existsSync(file) && statSync(file).size > MAX_KNOWN_HOSTS)
    throw new Fail('too_large', 413, 'the known hosts file is too long to edit here');
  const text = readKnownHosts(file);
  const lines = text.split('\n');
  const keep = lines.filter((l) => !parse(l) || lineId(l) !== id);
  if (keep.length === lines.length) return false;
  writePrivate(file, keep.join('\n'));
  return true;
}

/** The names ssh checks a target's key under, and those of its jump
 * hosts: what `ssh -G` resolves of each (resolve). */
export interface Resolved {
  /** Names as known hosts lines have them (knownName). */
  names: string[];
  /** The files the user's ssh reads for them. */
  files: string[];
}

/** The lines of files that are for names, each once, markers kept: what
 * the user's ssh already trusts for them. */
export function linesFor(texts: readonly string[], names: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const text of texts)
    for (const line of text.split('\n')) {
      const e = parse(line);
      if (!e || !blobFingerprint(e.key)) continue;
      if (!names.some((n) => patternsMatch(e.patterns, n))) continue;
      const t = line.trim();
      if (seen.has(t)) continue;
      seen.add(t);
      out.push(t);
    }
  return out;
}

/** Makes the hub's known hosts file once: none there yet (the first start
 * of a hub of this release) takes the lines the user's files have for the
 * names resolved (the hub's machines and their jump hosts), so that what
 * ssh trusted before is trusted still; a key no file had is asked for
 * again. Nothing is read from the user's files after. Whether it made the
 * file, and how many lines it took. */
export function importKnownHosts(file: string, resolved: Resolved, header: string): { made: boolean; lines: number } {
  if (existsSync(file)) return { made: false, lines: 0 };
  const texts = [...new Set(resolved.files)].map(readKnownHosts);
  const lines = linesFor(texts, resolved.names);
  writePrivate(file, [header, ...lines, ''].join('\n'));
  return { made: true, lines: lines.length };
}
