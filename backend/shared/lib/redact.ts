export * from '../../../packages/redaction/src/index.ts';

function indexAny(s: string, chars: string): number {
  for (let i = 0; i < s.length; i++) if (chars.includes(s[i]!)) return i;
  return -1;
}

/** Whether s reads as a URL host with optional port (empty included, as in file:///). */
export function isHostPort(s: string): boolean {
  if (s.startsWith('[')) {
    const j = s.indexOf(']');
    if (j < 0) return false;
    s = 'h' + s.slice(j + 1);
  }
  const colon = s.indexOf(':');
  if (colon >= 0 && !/^[0-9]*$/.test(s.slice(colon + 1))) return false;
  for (const c of colon >= 0 ? s.slice(0, colon) : s) {
    if (!(c === '-' || c === '.' || c === '%' || /[0-9a-zA-Z]/.test(c) || c.codePointAt(0)! > 0x7f)) return false;
  }
  return true;
}

/** Strips userinfo credentials, query and fragment from a URL (including git
 * remote URLs with raw '/', '?', '#' or '@' in passwords, and scp-like
 * user:pass@host:path). */
export function redactRemoteURL(s: string): string {
  const i = s.indexOf('://');
  if (i > 0) {
    const head = s.slice(0, i + 3);
    let rest = s.slice(i + 3);
    const at = rest.indexOf('@');
    if (at >= 0) {
      const j = indexAny(rest, '/?#');
      const auth = j >= 0 ? rest.slice(0, j) : rest;
      if (at < auth.length || !isHostPort(auth)) {
        const k = indexAny(rest.slice(at), '/?#');
        const end = k >= 0 ? at + k : rest.length;
        rest = rest.slice(rest.slice(0, end).lastIndexOf('@') + 1);
      }
    }
    const q = indexAny(rest, '?#');
    return head + (q >= 0 ? rest.slice(0, q) : rest);
  }
  const slash = s.indexOf('/');
  const host = slash >= 0 ? s.slice(0, slash) : s;
  const at = host.lastIndexOf('@');
  if (at > 0 && s.slice(0, at).includes(':')) return s.slice(at + 1);
  return s;
}
