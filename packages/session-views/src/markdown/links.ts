// What a link or an image of rendered Markdown may point to. The text is not
// trusted (a file of a machine, a coding agent's message), so every URL passes
// here and anything not named is refused.

import { fileUrl } from '@workspace/client-core/fileUrl';
import { safeWebUrl } from '@workspace/client-core/webUrl';
import { LOC_SRC, parseLocation, type ResolvedPath } from '@workspace/terminal/links';

/** Whether a file path is a Markdown document (.md, .mdx, .markdown, …). */
export const isMarkdownPath = (path: string): boolean => /\.(?:md|mdx|markdown|mdown|mkd|mkdn|mdwn)$/i.test(path);

/** Where relative references of a document resolve: the machine, the
 * directory of the document, and optionally the machine's home directory
 * (for `~/...` expansion in clickable file links). */
export interface MarkdownBase {
  m: string;
  dir: string;
  home?: string;
}

// Browsers drop tabs, newlines and other controls and leading spaces from a
// URL before reading its scheme (`java\nscript:` is `javascript:`), so the
// scheme is read from the text cleaned the same way.
const dropped = /[\p{Cc}\p{Cf}\s]/gu;
const schemeOf = (href: string): string | undefined => /^([a-z][a-z0-9+.-]*):/i.exec(href.replace(dropped, ''))?.[1]?.toLowerCase();

/** The URL (as the browser will resolve it) when the href is an absolute
 * `http://` or `https://` URL or a `mailto:` one that does not lead to the
 * page's own origin; anything else (other schemes, `http:/x`, `http:x`,
 * protocol-relative `//host`, paths, fragments) gives undefined. Relative
 * references are `relativePath`'s. */
export function safeLink(href: string): string | undefined {
  return safeWebUrl(href);
}

/** The file path a relative reference names from directory dir, normalized
 * (`.` and `..` resolved, never above `/`), without its fragment or query;
 * undefined for anything that is not a relative reference (a scheme, a path
 * from the root, a fragment only, `//host`). */
export function relativePath(href: string, dir: string): string | undefined {
  if (schemeOf(href) !== undefined) return undefined;
  const ref = href.replace(dropped, (c) => (c === ' ' ? c : '')).replace(/[#?].*$/s, '');
  if (!ref || ref.startsWith('/') || ref.startsWith('#')) return undefined;
  let decoded = ref;
  try {
    decoded = decodeURIComponent(ref);
  } catch {
    /* not percent-encoded text: used as written */
  }
  const out: string[] = [];
  for (const seg of [...dir.split('/'), ...decoded.split('/')]) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return '/' + out.join('/');
}

/** A resolved file link target from rendered Markdown (never used for `<img src>`). */
export type MarkdownFileTarget = ResolvedPath;

export interface ResolveMarkdownFileOptions {
  /** Base working directory for relative paths. */
  dir?: string;
  /** Home directory for `~/...` paths. */
  home?: string;
  /** Whether absolute (`/…`), `file:///…`, and `~/…` paths are allowed. Defaults to `true`. */
  allowAbsolute?: boolean;
}

const CONTROL_CHARS = /[\p{Cc}\p{Cf}]/u;
const FILE_URI_PREFIX = /^file:\/\/(?:localhost)?(\/.*)$/i;
const HASH_LOC_RE = /^#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/;
const BARE_COLON_LOC_RE = new RegExp(`^[^/\\\\?#:]+\\.[A-Za-z][A-Za-z0-9_-]{0,9}${LOC_SRC}$`);

function normalizeAbsSegments(segments: readonly string[]): string {
  const out: string[] = [];
  for (const seg of segments) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return '/' + out.join('/');
}

function decodeSafePath(raw: string): string | undefined {
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    /* not percent-encoded text: used as written */
  }
  if (!decoded || CONTROL_CHARS.test(decoded)) return undefined;
  return decoded;
}

/** Rewrites safe `file:///…` and bare `<file>.<ext>:<loc>` anchor hrefs into
 * scheme-less paths before `rehype-sanitize` so its strict URL protocol filter
 * does not strip them, while keeping every non-file scheme (`javascript:`,
 * `vbscript:`, `data:`, foreign `file://host/`) untouched for sanitization.
 * Only used for `<a>` elements (never `<img>`). */
export function rewriteFileAnchorHref(href: string): string | undefined {
  if (!href || CONTROL_CHARS.test(href)) return undefined;
  const trimmed = href.trim();
  if (!trimmed) return undefined;
  const fileMatch = FILE_URI_PREFIX.exec(trimmed);
  if (fileMatch) {
    const rest = fileMatch[1];
    if (rest.startsWith('//')) return undefined;
    return rest;
  }
  if (BARE_COLON_LOC_RE.test(trimmed)) return `./${trimmed}`;
  return undefined;
}

/** Resolves a Markdown file link href (`file:///abs/path#L42`, `/abs/path:12:5`,
 * `~/rel/path`, `./rel/path#L10-L20`, or bare relative paths) into a normalized
 * `{ path, line?, col?, endLine?, endCol? }` target. Rejects control characters
 * and all non-file URI schemes (`javascript:`, `vbscript:`, `data:`, `http:`, …).
 * Strictly separate from `relativePath` / `imageSource` so `<img>` invariants
 * stay unchanged. */
export function resolveMarkdownFileHref(href: string, opts: ResolveMarkdownFileOptions = {}): MarkdownFileTarget | undefined {
  if (!href || CONTROL_CHARS.test(href)) return undefined;
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('?') || trimmed.startsWith('//')) return undefined;

  const allowAbsolute = opts.allowAbsolute !== false;
  let body = trimmed;

  const fileMatch = FILE_URI_PREFIX.exec(trimmed);
  if (fileMatch) {
    if (!allowAbsolute) return undefined;
    body = fileMatch[1];
    if (body.startsWith('//')) return undefined;
  } else {
    const scheme = schemeOf(trimmed);
    if (scheme !== undefined && !BARE_COLON_LOC_RE.test(trimmed)) return undefined;
  }

  // Extract optional `#fragment` and check whether it is a `#L…` location.
  let line: number | undefined;
  let col: number | undefined;
  let endLine: number | undefined;
  let endCol: number | undefined;
  const hashIdx = body.indexOf('#');
  if (hashIdx >= 0) {
    const frag = body.slice(hashIdx);
    body = body.slice(0, hashIdx);
    if (HASH_LOC_RE.test(frag)) {
      const parsedFrag = parseLocation(`x${frag}`);
      line = parsedFrag.line;
      col = parsedFrag.col;
      endLine = parsedFrag.endLine;
      endCol = parsedFrag.endCol;
    }
  }

  // Strip optional `?query`.
  const queryIdx = body.indexOf('?');
  if (queryIdx >= 0) body = body.slice(0, queryIdx);
  if (!body) return undefined;

  // If the fragment did not carry a line location, parse trailing `:line[:col]` / `(line,col)`.
  let rawPath = body;
  if (line === undefined) {
    const parsed = parseLocation(body);
    rawPath = parsed.path;
    line = parsed.line;
    col = parsed.col;
    endLine = parsed.endLine;
    endCol = parsed.endCol;
  }

  const decoded = decodeSafePath(rawPath);
  if (!decoded) return undefined;

  let resolvedPath: string;
  if (decoded.startsWith('/')) {
    if (!allowAbsolute || decoded.startsWith('//')) return undefined;
    resolvedPath = normalizeAbsSegments(decoded.split('/'));
    if (resolvedPath === '/') return undefined;
  } else if (decoded.startsWith('~/')) {
    if (!allowAbsolute) return undefined;
    const rel = decoded.slice(2);
    if (!rel) return undefined;
    if (opts.home) {
      resolvedPath = normalizeAbsSegments([...opts.home.split('/'), ...rel.split('/')]);
    } else {
      const out: string[] = [];
      for (const seg of rel.split('/')) {
        if (seg === '' || seg === '.') continue;
        if (seg === '..') {
          if (out.length === 0) return undefined;
          out.pop();
        } else {
          out.push(seg);
        }
      }
      if (!out.length) return undefined;
      resolvedPath = `~/${out.join('/')}`;
    }
  } else {
    if (!opts.dir) return undefined;
    resolvedPath = normalizeAbsSegments([...opts.dir.split('/'), ...decoded.split('/')]);
  }

  return {
    path: resolvedPath,
    ...(line !== undefined ? { line } : {}),
    ...(col !== undefined ? { col } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(endCol !== undefined ? { endCol } : {}),
  };
}

const dataImage = /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/]*={0,2}$/i;

/** Whether src is a safe base64-encoded raster data: image URL. */
export function isSafeRasterDataUrl(src: string): boolean {
  return dataImage.test(src);
}

/** The URL an `<img>` may load: a base64 `data:` image of a raster type or a
 * `blob:` URL as written, a relative reference as the file route of the
 * base's machine; undefined for the rest. A remote image would tell its
 * server who reads the text, and a path from the root (`/api/...`) would let
 * the text make the page send requests to the hub. */
export function imageSource(src: string, base?: MarkdownBase): string | undefined {
  if (isSafeRasterDataUrl(src)) return src;
  if (/^blob:/i.test(src)) return src;
  if (!base) return undefined;
  const p = relativePath(src, base.dir);
  return p === undefined ? undefined : fileUrl(base.m, p);
}

/** Validates an image URL returned by a caller-provided `resolveImage` hook so
 * unsafe schemes (`javascript:`, `vbscript:`, SVG/HTML `data:`, protocol-
 * relative, remote `http(s):`) can never reach `<img src>`. */
export function isSafeResolvedImage(url: string): boolean {
  const s = schemeOf(url);
  if (s === undefined) return (url.startsWith('/') || url.startsWith('./')) && !url.startsWith('//');
  if (s === 'data') return isSafeRasterDataUrl(url);
  return s === 'blob';
}

const MAX_IMAGE_DIM = 4096;

/** Parses an HTML `width` or `height` attribute into a bounded positive pixel
 * number or safe percentage (`1%`–`100%`). Anything else is dropped. */
export function parseImageDimension(raw: unknown): { attr?: number; pct?: string } {
  if (typeof raw === 'number') {
    const n = Math.round(raw);
    return Number.isFinite(n) && n >= 1 && n <= MAX_IMAGE_DIM ? { attr: n } : {};
  }
  if (typeof raw !== 'string') return {};
  const trimmed = raw.trim();
  const px = /^(\d{1,4})(?:px)?$/i.exec(trimmed);
  if (px) {
    const n = Number.parseInt(px[1], 10);
    return n >= 1 && n <= MAX_IMAGE_DIM ? { attr: n } : {};
  }
  const pct = /^(\d{1,3})%$/.exec(trimmed);
  if (pct) {
    const n = Number.parseInt(pct[1], 10);
    return n >= 1 && n <= 100 ? { pct: `${n}%` } : {};
  }
  return {};
}
