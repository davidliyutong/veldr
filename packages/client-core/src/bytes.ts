const encoder = new TextEncoder();

/** The desktop runs in a secure context. Files, upload leases and review
 * cache entries must keep the same digest across views and restarts. */
export async function sha256Hex(data: string | Uint8Array<ArrayBuffer>) {
  const hash = await crypto.subtle.digest('SHA-256', typeof data === 'string' ? encoder.encode(data) : data);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function utf8Length(text: string) {
  return encoder.encode(text).length;
}

/** Limit work to the requested bytes even for an entire file on one line.
 * Slice the original string so a BOM and unpaired surrogates round-trip. */
export function sliceUtf8Head(text: string, limit: number) {
  if (limit <= 0) return '';
  if (text.length * 3 <= limit) return text;
  return text.slice(0, encoder.encodeInto(text, new Uint8Array(limit)).read);
}

export function sliceUtf8Tail(text: string, limit: number) {
  if (limit <= 0) return '';
  if (text.length * 3 <= limit) return text;
  let start = text.length;
  while (start > 0) {
    let i = start - 1;
    if ((text.charCodeAt(i) & 0xfc00) === 0xdc00 && (text.charCodeAt(i - 1) & 0xfc00) === 0xd800) i--;
    const code = text.codePointAt(i)!;
    limit -= code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (limit < 0) break;
    start = i;
  }
  return text.slice(start);
}
