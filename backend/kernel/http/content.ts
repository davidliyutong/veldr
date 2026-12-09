// What a machine's file is served with (the file routes, git's raw blobs):
// a content type and a policy that never make it an active document of the
// UI's origin.
import { getMimeType } from 'hono/utils/mime';

/** Keeps a file opened as a document from running script on the origin. */
export const FILE_CSP = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox";

const TEXT = 'text/plain; charset=utf-8';

/** Types for files the common table does not know, or knows otherwise
 * (.ts is TypeScript here, not an MPEG stream). */
const EXTRA_TYPES: Record<string, string> = {
  mkv: 'video/x-matroska',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  avif: 'image/avif',
  webp: 'image/webp',
  heic: 'image/heic',
  flac: 'audio/flac',
  opus: 'audio/ogg',
  md: 'text/markdown; charset=utf-8',
  log: TEXT,
  py: TEXT,
  ts: TEXT,
  go: TEXT,
  rs: TEXT,
  toml: TEXT,
  yaml: TEXT,
  yml: TEXT,
  sh: TEXT,
  svg: 'image/svg+xml',
};

/** The content type a file named name is served with. HTML, scripts and
 * XHTML are plain text: opened from the UI's origin, they would run there. */
export function contentType(name: string): string {
  const dot = name.lastIndexOf('.');
  const ext = dot > name.lastIndexOf('/') ? name.slice(dot + 1).toLowerCase() : '';
  if (ext in EXTRA_TYPES) return EXTRA_TYPES[ext];
  const t = ext ? getMimeType(`x.${ext}`) : undefined;
  if (!t) return 'application/octet-stream';
  if (t.startsWith('text/html') || t.includes('javascript') || t.includes('xhtml')) return TEXT;
  return t;
}
