// Names the host a process runs on, for files that must be kept per host
// although the directory holding them may be on a home that several hosts
// share (NFS): databases, logs, executables, runtime directories and the
// terminal core's session. A key or id names files that already exist, so
// how one is made never changes: the hashes, the white space trimmed and
// the case folded are part of it (hostid.test.ts holds its vectors).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

/** A machine id: the system's text, or its bytes when they are not UTF-8
 * (a binary /etc/hostid), which are hashed as they are. */
export type MachineID = string | Uint8Array;

let thisMachineID: MachineID | undefined;
let thisKey: string | undefined;
let thisID: string | undefined;
let thisSuffix: string | undefined;
let machineIDReader: () => MachineID = readMachineID;

/** Adopts a parent-resolved host id (CORE_CONTROL_FD) for id() without
 * re-deriving it independently. */
export function bindHostID(hostId: string): void {
  if (!validKey(hostId)) throw new Error(`invalid host id ${JSON.stringify(hostId)}`);
  thisID = hostId;
}

/** Resets cached host identity values (tests). */
export function resetHostIDCache(reader?: () => MachineID): void {
  thisMachineID = undefined;
  thisKey = undefined;
  thisID = undefined;
  thisSuffix = undefined;
  machineIDReader = reader ?? readMachineID;
}

/** This host's key: its whole name (name) and, when the system has one,
 * "-" with the first 8 hex digits of the SHA-256 of its machine id
 * (machineID). Two hosts of one name (cloned machines, or node01 of two
 * clusters that share a home) get different keys; the name is there for
 * people looking at the files. The id is hashed (systemd asks programs not
 * to show it), with a prefix of its own, so that the hash names no id
 * elsewhere. Without an id (a container without /etc/machine-id) the key
 * is the host's name alone. */
export function key(): string {
  thisKey ??= keyOf(hostname(), machineID());
  return thisKey;
}

/** The key of host name h with machine id id ("" for none). */
export function keyOf(h: string, id: MachineID): string {
  let k = name(h);
  id = trimID(id);
  if (id.length) k += '-' + idHash('store host', id);
  return k;
}

/** A short id of this host that does not change with its name: the first
 * 8 hex digits of a hash of its machine id; without one, its name (name),
 * or a hash of it when it is longer than 24 bytes. It names what a host
 * must find again after its name changed (macOS changes it with the
 * network): its runtime directory when it has no /run/user, and its
 * terminal core's session. */
export function id(): string {
  thisID ??= idOf(hostname(), machineID());
  return thisID;
}

/** id for host name h with machine id id ("" for none). */
export function idOf(h: string, id: MachineID): string {
  id = trimID(id);
  if (id.length) return idHash('host id', id);
  const n = name(h);
  return n.length <= 24 ? n : idHash('host name', n);
}

/** What this host's files are named with (hostentry.ts): its id (id) when
 * the system has a machine id, which the host's name never changes; else
 * its key (key), the host's name, as a host without a machine id has
 * nothing else to tell it from another. */
export function fileKey(): string {
  return keySuffix() !== '' ? id() : key();
}

/** What every key of this machine ends with, whatever its name was: "-"
 * and the hash of its machine id (keyOf); "" without a machine id. */
export function keySuffix(): string {
  thisSuffix ??= keySuffixOf(machineID());
  return thisSuffix;
}

/** keySuffix for machine id id ("" for none). */
export function keySuffixOf(id: MachineID): string {
  id = trimID(id);
  return id.length ? '-' + idHash('store host', id) : '';
}

/** Whether k names this machine in a file's name: its fileKey, its key,
 * or a key it had under another name (name-<hash of its machine id>;
 * macOS changes a host's name with the network). */
export function ofThisMachine(k: string): boolean {
  return ofMachine(k, key(), fileKey(), keySuffix());
}

/** ofThisMachine for a machine of key, fileKey and keySuffix. */
export function ofMachine(k: string, key: string, fileKey: string, suffix: string): boolean {
  if (k === key || k === fileKey) return true;
  return suffix !== '' && k.length > suffix.length && k.endsWith(suffix) && validKey(k);
}

function idHash(prefix: string, s: MachineID): string {
  return createHash('sha256')
    .update(prefix + '\0')
    .update(s)
    .digest('hex')
    .slice(0, 8);
}

/** The white space a name or an id loses at its ends: the ASCII spaces
 * and Unicode's White_Space, which takes U+0085 and not U+FEFF (unlike
 * String.prototype.trim): with another set some host's key would change. */
const SPACE = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const SPACE_AT_ENDS = new RegExp(`^[${SPACE}]+|[${SPACE}]+$`, 'g');

/** s without white space (SPACE) at its ends. */
function trimWhiteSpace(s: string): string {
  return s.replace(SPACE_AT_ENDS, '');
}

/** id without white space at its ends; bytes that are not UTF-8 lose
 * ASCII white space only. */
function trimID(id: MachineID): MachineID {
  if (typeof id === 'string') return trimWhiteSpace(id);
  let a = 0;
  let b = id.length;
  const space = (c: number) => c === 0x20 || (c >= 0x09 && c <= 0x0d);
  while (a < b && space(id[a])) a++;
  while (b > a && space(id[b - 1])) b--;
  return id.subarray(a, b);
}

/** The machine's own id, which the system keeps on the machine (not on a
 * home that hosts share), "" for none. Cached once per process so repeated
 * identity lookups neither re-spawn ioreg/reg.exe nor drift on timeout. */
export function machineID(): MachineID {
  if (thisMachineID !== undefined) return thisMachineID;
  thisMachineID = machineIDReader();
  return thisMachineID;
}

function readMachineID(): MachineID {
  if (process.platform === 'win32') return windowsMachineID();
  if (process.platform === 'darwin') return platformUUID();
  return machineIDOfFiles(MACHINE_ID_FILES);
}

/** Where systems other than macOS keep the machine's id: systemd's (and
 * dbus's, which systemd links to it) and FreeBSD's. */
export const MACHINE_ID_FILES: readonly string[] = ['/etc/machine-id', '/var/lib/dbus/machine-id', '/etc/hostid'];

/** The id in the first of files that has one (at most 256 bytes). */
export function machineIDOfFiles(files: readonly string[]): MachineID {
  for (const p of files) {
    let b: Buffer;
    try {
      b = readFileSync(p);
    } catch {
      continue;
    }
    const s = b.toString('utf8');
    // Bytes that are not UTF-8 stay bytes, hashed as they are.
    const id = Buffer.from(s, 'utf8').equals(b) ? trimWhiteSpace(s) : trimID(b);
    const bytes = typeof id === 'string' ? Buffer.byteLength(id) : id.length;
    if (bytes > 0 && bytes <= 256) return id;
  }
  return '';
}

/** macOS's hardware UUID, as ioreg shows it, "" when it cannot be read in
 * 5 s. */
function platformUUID(): string {
  try {
    const out = execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return ioregUUID(out);
  } catch {
    return '';
  }
}

/** The IOPlatformUUID of ioreg's output. */
export function ioregUUID(out: string): string {
  for (const line of out.split('\n')) {
    const eq = line.indexOf('=');
    if (eq >= 0 && line.slice(0, eq).trim() === '"IOPlatformUUID"') return trimQuotes(line.slice(eq + 1).trim());
  }
  return '';
}

const trimQuotes = (s: string) => s.replace(/^"+|"+$/g, '');

/** The id Windows gives the installation (MachineGuid, in the registry's
 * 64-bit view), "" when it cannot be read. reg.exe reads it: Node has no
 * registry API. */
function windowsMachineID(): string {
  try {
    const reg = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe');
    const out = execFileSync(reg, ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return regQueryValue(out, 'MachineGuid');
  } catch {
    return '';
  }
}

/** The string value of name in the output of reg query:
 *
 *     HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Cryptography
 *         MachineGuid    REG_SZ    0b6e…
 */
export function regQueryValue(out: string, name: string): string {
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s+(\S+)\s+REG_(?:EXPAND_)?SZ\s+(.*)$/.exec(line);
    if (m && m[1].toLowerCase() === name.toLowerCase()) return m[2].trim();
  }
  return '';
}

/** The length of a host's name in keys at most: with the hash and a
 * file's name, a file name stays far below the 255 bytes file systems
 * take. */
export const MAX_NAME = 128;

/** Host name h as keys have it: the whole name, lowercase, with what is
 * not a letter, a digit, -, _ or . replaced by _, without dots at its
 * ends, at most MAX_NAME bytes; "localhost" for none. */
export function name(h: string): string {
  let b = '';
  for (const ch of trimWhiteSpace(h)) {
    if (b.length >= MAX_NAME) break;
    const c = lowerASCII(ch);
    b += c !== '' && /^[a-z0-9_.-]$/.test(c) ? c : '_';
  }
  const n = b.replace(/^\.+|\.+$/g, '');
  return n !== '' ? n : 'localhost';
}

/** The lowercase of ch when it is an ASCII letter by its simple case
 * mapping (ASCII, U+0130 to i, the Kelvin sign to k); "" for any other. */
function lowerASCII(ch: string): string {
  const c = ch.codePointAt(0)!;
  if (c < 0x80) return ch.toLowerCase();
  if (c === 0x130) return 'i';
  if (c === 0x212a) return 'k';
  return '';
}

/** Whether k may be a host's key (key of some host, or of an earlier
 * version: the host's first label): of the letters, digits, -, _ and .
 * name leaves, without a dot at its ends, at most as long as a name and a
 * hash. */
export function validKey(k: string): boolean {
  return k !== '' && k.length <= MAX_NAME + 9 && !k.startsWith('.') && !k.endsWith('.') && /^[a-z0-9_.-]+$/.test(k);
}

const LEGACY_SUFFIX = /-[0-9a-f]{8}$/;

/** The trailing "-<8 hex>" machine-id suffix of a legacy host key
 * (<name>-<hash>), or "" for a bare host id or a key without one. */
export function legacyKeySuffix(k: string): string {
  if (!validKey(k)) return '';
  const m = LEGACY_SUFFIX.exec(k);
  return m && m.index > 0 ? m[0] : '';
}

/** Legacy machine-id suffixes that appear more than once in keys (another
 * machine's ambiguous legacy candidates left behind after its host name
 * changed, which pruning on a shared home must leave untouched). */
export function ambiguousLegacySuffixes(keys: readonly string[]): Set<string> {
  const counts = new Map<string, number>();
  for (const k of keys) {
    const s = legacyKeySuffix(k);
    if (s !== '') counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  const out = new Set<string>();
  for (const [s, n] of counts) if (n > 1) out.add(s);
  return out;
}
