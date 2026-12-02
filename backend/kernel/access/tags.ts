// Validation and matching for user ids, resource tags, multi-tag selectors
// and pairing request fields.
import { ANY, type ResourceKind } from './types.ts';

export const MAX_USER_ID_LEN = 128;
export const MAX_USER_NAME_LEN = 128;
export const MAX_RESOURCE_ID_LEN = 256;
export const MAX_TAG_LEN = 64;
export const MAX_SELECTOR_TAGS = 8;
export const MAX_DEVICE_NAME_LEN = 64;
export const MAX_PUBKEY_LEN = 256;
export const MAX_REMOTE_LEN = 128;

const CTRL_RE = /[\u0000-\u001f\u007f]/;
const WS_OR_CTRL_RE = /[\s\u0000-\u001f\u007f]/;
const TAG_ATOM_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;
const KIND_WILDCARD_RE = /^(?:machine|workspace|plugin):\*$/;

/** Whether id is a valid named user id (non-empty, not "*", no whitespace or control chars). */
export function validUserId(id: string): boolean {
  return id.length > 0 && id.length <= MAX_USER_ID_LEN && id !== ANY && !WS_OR_CTRL_RE.test(id);
}

/** Whether subject is "*" or a valid named user id. */
export function validSubject(subject: string): boolean {
  return subject === ANY || validUserId(subject);
}

/** Whether name is a valid display name (trimmed length <= 128, no control chars). */
export function validUserName(name: string): boolean {
  return name.length <= MAX_USER_NAME_LEN && !CTRL_RE.test(name);
}

/** Whether resourceId is a valid resource identifier. */
export function validResourceId(id: string): boolean {
  return id.length > 0 && id.length <= MAX_RESOURCE_ID_LEN && !WS_OR_CTRL_RE.test(id) && !id.includes(',');
}

/** Whether tag is a valid concrete tag that can be attached to a resource. */
export function validTagAtom(tag: string): boolean {
  return tag.length > 0 && tag.length <= MAX_TAG_LEN && tag !== ANY && TAG_ATOM_RE.test(tag) && !tag.includes('..');
}

/** Whether atom is valid inside a grant tag selector (concrete tag or kind wildcard). */
export function validSelectorAtom(atom: string): boolean {
  return validTagAtom(atom) || KIND_WILDCARD_RE.test(atom);
}

/** Parses a grant tag selector into its canonical atoms:
 * - "*" -> ["*"]
 * - "gpu" -> ["gpu"]
 * - "prod, gpu" -> ["gpu", "prod"] (AND conjunction: resource must carry all listed tags)
 * Returns null if the selector is empty or invalid. */
export function parseTagSelector(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === ANY) return [ANY];
  const parts = trimmed.split(',').map((p) => p.trim());
  if (parts.length === 0 || parts.length > MAX_SELECTOR_TAGS) return null;
  const unique = new Set<string>();
  for (const part of parts) {
    if (!part || part === ANY || !validSelectorAtom(part)) return null;
    unique.add(part);
  }
  return [...unique].sort();
}

/** Canonical string form of a grant tag selector, or null when invalid. */
export function normalizeTagSelector(raw: string): string | null {
  const atoms = parseTagSelector(raw);
  if (!atoms) return null;
  return atoms.join(',');
}

/** Whether a grant's tag selector matches a resource carrying resourceTags.
 * "*" matches every resource (including untagged). A single tag matches when
 * present in resourceTags. A comma-separated selector matches when ALL its
 * constituent tags are present (multi-tag conjunction). */
export function matchesTagSelector(selector: string, resourceTags: readonly string[]): boolean {
  if (selector === ANY) return true;
  if (resourceTags.length === 0) return false;
  if (!selector.includes(',')) return resourceTags.includes(selector);
  const parts = selector.split(',');
  for (const part of parts) {
    const atom = part.trim();
    if (!atom || !resourceTags.includes(atom)) return false;
  }
  return true;
}

/** Implicit identity tags every resource of kind/resourceId automatically carries. */
export function implicitResourceTags(kind: ResourceKind, resourceId: string): string[] {
  return [`${kind}:*`, `${kind}:${resourceId}`];
}

/** Validates a device public key string (hex or base64, no whitespace/control chars). */
export function validPubkey(pubkey: string): boolean {
  const t = pubkey.trim();
  return t.length >= 16 && t.length <= MAX_PUBKEY_LEN && !WS_OR_CTRL_RE.test(t);
}

/** Control and format characters (bidi overrides and isolates, zero-width
 * ones), which would let a name a device gives itself read as another on an
 * administrator's screen. */
const CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}]/gu;

/** Strips control and format characters and caps length for a device name. */
export function sanitizeDeviceName(raw: string): string {
  const cleaned = raw.replace(CONTROL_OR_FORMAT_RE, '').trim();
  return [...cleaned].slice(0, MAX_DEVICE_NAME_LEN).join('');
}

/** Strips control and format characters and caps length for an optional remote string. */
export function sanitizeRemote(raw: string | undefined): string {
  if (!raw) return '';
  const cleaned = raw.replace(CONTROL_OR_FORMAT_RE, '').trim();
  return [...cleaned].slice(0, MAX_REMOTE_LEN).join('');
}
