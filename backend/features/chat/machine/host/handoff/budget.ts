// Token/byte budgeting, UTF-8 boundary trimming, path normalization, and
// content block formatting for cross-agent session handoff.
import { posix } from 'node:path';
import { byId as agentById } from '#shared/agents/kinds.ts';
import { DEFAULT_HANDOFF_BYTES, MAX_HANDOFF_BYTES, MIN_HANDOFF_BYTES } from './types.ts';

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export const str = (v: unknown): string => (typeof v === 'string' ? v : '');
export const utf8Bytes = (s: string): number => Buffer.byteLength(s, 'utf8');

/** Clamps a requested byte budget into safe bounds. */
export function clampHandoffBytes(maxBytes: number | undefined): number {
  if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes <= 0) return DEFAULT_HANDOFF_BYTES;
  return Math.max(MIN_HANDOFF_BYTES, Math.min(MAX_HANDOFF_BYTES, Math.trunc(maxBytes)));
}

/** Converts a byte budget into a heuristic token budget (~4 bytes/token). */
export function bytesToTokenBudget(maxBytes: number): number {
  return Math.max(512, Math.floor(clampHandoffBytes(maxBytes) / 4));
}

/** Human-readable name for an agent kind id (falls back to kind id). */
export function agentTitle(kind: string | undefined): string {
  if (!kind) return 'Previous Agent';
  return agentById(kind)?.title || kind;
}

/** Fast, zero-dependency heuristic token estimator differentiating ASCII prose,
 * code punctuation, and CJK / Hangul / Kana characters. Monotonic and
 * deterministic for budget allocation across models. */
export function estimateTokens(s: string): number {
  if (!s) return 0;
  let cjk = 0;
  let ascii = 0;
  let punct = 0;
  let other = 0;
  for (let i = 0; i < s.length; i++) {
    const cp = s.charCodeAt(i);
    if (cp <= 0x7f) {
      if (
        (cp >= 0x30 && cp <= 0x39) ||
        (cp >= 0x41 && cp <= 0x5a) ||
        (cp >= 0x61 && cp <= 0x7a) ||
        cp === 0x20 ||
        cp === 0x0a ||
        cp === 0x09
      ) {
        ascii++;
      } else {
        punct++;
      }
    } else if (
      (cp >= 0x3000 && cp <= 0x9fff) ||
      (cp >= 0xac00 && cp <= 0xd7af) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xff00 && cp <= 0xffef)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.max(1, Math.ceil(cjk * 1.15 + ascii / 4 + punct / 2 + other / 2));
}

/** Estimates tokens occupied by a user's prompt content blocks (images count
 * toward fixed visual token overhead; text & resource links by text). */
export function estimatePromptTokens(content: readonly unknown[] | undefined): number {
  if (!Array.isArray(content) || content.length === 0) return 0;
  let total = 0;
  for (const raw of content) {
    if (!isObj(raw)) continue;
    switch (raw.type) {
      case 'text':
        total += estimateTokens(str(raw.text));
        break;
      case 'resource_link':
        total += estimateTokens(str(raw.uri) || str(raw.name)) + 8;
        break;
      case 'image':
        // Standard multimodal tile estimate; never blocks the prompt itself.
        total += 1024;
        break;
    }
  }
  return total;
}

/** Trims s to at most maxBytes UTF-8 bytes at a valid character boundary. */
export function trimUtf8End(s: string, maxBytes: number): string {
  const b = Buffer.from(s, 'utf8');
  if (b.length <= maxBytes) return s;
  const ell = '…';
  const ellBytes = Buffer.byteLength(ell, 'utf8');
  if (maxBytes <= ellBytes) {
    let cut = Math.max(0, maxBytes);
    while (cut > 0 && (b[cut]! & 0xc0) === 0x80) cut--;
    return b.subarray(0, cut).toString('utf8');
  }
  let cut = maxBytes - ellBytes;
  while (cut > 0 && (b[cut]! & 0xc0) === 0x80) cut--;
  return b.subarray(0, cut).toString('utf8') + ell;
}

/** Trims s from the middle (preserving head and tail) to at most maxBytes UTF-8. */
export function trimUtf8Middle(s: string, maxBytes: number, marker = '\n… [truncated] …\n'): string {
  const b = Buffer.from(s, 'utf8');
  if (b.length <= maxBytes) return s;
  const markBytes = Buffer.byteLength(marker, 'utf8');
  if (maxBytes <= markBytes + 32) return trimUtf8End(s, maxBytes);
  const avail = maxBytes - markBytes;
  // Slightly favor the tail for command outputs / error traces where exit diagnostics live.
  let head = Math.floor(avail * 0.45);
  let tailStart = b.length - (avail - head);
  while (head > 0 && (b[head]! & 0xc0) === 0x80) head--;
  while (tailStart < b.length && (b[tailStart]! & 0xc0) === 0x80) tailStart++;
  return b.subarray(0, head).toString('utf8') + marker + b.subarray(tailStart).toString('utf8');
}

/** Trims s to fit BOTH maxTokens and maxBytes, preserving head+tail when middle is true. */
export function trimToBudget(s: string, maxTokens: number, maxBytes: number, middle = false): string {
  if (maxTokens <= 0 || maxBytes <= 0) return '';
  let out = s;
  if (utf8Bytes(out) > maxBytes) {
    out = middle ? trimUtf8Middle(out, maxBytes) : trimUtf8End(out, maxBytes);
  }
  if (estimateTokens(out) <= maxTokens) return out;
  // Binary search UTF-8 byte ceiling that yields <= maxTokens.
  let lo = 0;
  let hi = utf8Bytes(out);
  let best = '';
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const cand = middle ? trimUtf8Middle(out, mid) : trimUtf8End(out, mid);
    if (estimateTokens(cand) <= maxTokens && utf8Bytes(cand) <= maxBytes) {
      best = cand;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/** Normalizes a file path or file:// URI relative to cwd when inside cwd. */
export function relPath(raw: string, cwd?: string): string {
  let p = raw.trim();
  if (!p) return '';
  if (p.startsWith('file://')) {
    try {
      const u = new URL(p);
      if (u.protocol === 'file:') p = decodeURIComponent(u.pathname);
    } catch {
      // keep raw
    }
  }
  if (posix.isAbsolute(p)) {
    p = posix.normalize(p);
    if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
    if (cwd) {
      const base = posix.normalize(cwd).replace(/\/+$/, '') + '/';
      if (p.startsWith(base) && p.length > base.length) return p.slice(base.length);
    }
  }
  return p;
}

/** Formats user prompt content blocks for handoff: strips image binary payloads
 * and renders resource links with workspace-relative paths (without raw `@` so
 * downstream CLIs like Claude Code do not re-expand historical file mentions). */
export function formatHandoffContent(content: unknown[] | undefined, cwd?: string, mentionStyle: 'handoff' | 'export' = 'handoff'): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const raw of content) {
    if (!isObj(raw)) continue;
    switch (raw.type) {
      case 'text': {
        const t = str(raw.text).trim();
        if (t) parts.push(t);
        break;
      }
      case 'resource_link': {
        const uri = str(raw.uri);
        const name = str(raw.name);
        const target = (uri ? relPath(uri, cwd) : '') || name;
        if (target) parts.push(mentionStyle === 'handoff' ? `[file: ${target}]` : `@${target}`);
        break;
      }
      case 'image': {
        const mime = str(raw.mimeType);
        parts.push(mentionStyle === 'handoff' ? (mime ? `[image omitted: ${mime}]` : '[image omitted]') : '[image attached]');
        break;
      }
    }
  }
  return parts.join('\n');
}
