// The renderer behind Markdown.tsx, which hands it the renderer's packages
// once they are loaded. The text is untrusted (files on machines and coding
// agents' messages):
//  - HTML comments and safe GFM/VS Code HTML pass through rehype-raw and a
//    strict allowlist sanitizer (sanitize.ts), stripping HTML comments, active
//    tags (<script>, <style>, <iframe>, <object>, <embed>, <svg>, <math>,
//    <form>, raw <input>, etc.), all on* handlers, style attributes, srcdoc,
//    srcset and unsafe schemes;
//  - a link keeps its href only for http(s) and mailto (links.ts); a relative
//    one opens a file through the caller, and any other is its text; a web
//    link always names its address in its tooltip, and of a document of a
//    machine opens as one of its terminals' does (terminal/openLink.ts:
//    localhost in a browser pane, the rest outside), except that the pane
//    asks before it makes a port forward: the link's text may hide where it
//    leads;
//  - an image (Markdown or HTML <img>) loads only from a raster base64 data
//    URL, a blob or a file next to the document; a remote one becomes a link;
//  - formulas go through KaTeX with trust off (terminal/mathRender.ts);
//  - a ```mermaid block is drawn by mermaid in strict mode as an image of its
//    SVG, never as markup of the page (mermaidRender.ts).

import {
  cloneElement,
  createContext,
  createElement,
  isValidElement,
  lazy,
  memo,
  Suspense,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ComponentProps,
  type CSSProperties,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import type ReactMarkdown from 'react-markdown';
import type { Components, Options } from 'react-markdown';
import { AlertTriangle, Copy, FileText, Image as ImageIcon, Info, Lightbulb, MessageSquareWarning, OctagonAlert } from 'lucide-react';
import { copyImage } from '../lib/copyImage';
import { FileExplorerService, FileOpenerService } from '../plugins/platform/contracts';
import { serviceRegistry } from '../plugins/platform/services';
import { copyWithFeedback } from '../ui/toast';
import { openMenu, type MenuEntry } from '../contextMenu';
import { findFilePaths, formatPathLocation, parseInlineFilePath } from '../terminal/links';
import { renderMath } from '../terminal/mathRender';
import { t, type MessageKey } from '../i18n';
import {
  imageSource,
  isSafeResolvedImage,
  parseImageDimension,
  relativePath,
  resolveMarkdownFileHref,
  rewriteFileAnchorHref,
  safeLink,
  type MarkdownBase,
  type MarkdownFileTarget,
} from './links';
import { CodeBlock } from './CodeBlock';
import { markdownHost } from './host';
import { displayMath } from './math';
import { ID_PREFIX } from './sanitize';
import { isOpenFence } from './streaming';

/** The fence info string that names a Mermaid diagram. */
const MERMAID_INFO = /^mermaid$/i;

/** A Mermaid block, loaded with the first one: its code, and its chunk's list
 * of mermaid's chunks, stay out of the main bundle. */
const MermaidBlock = lazy(() => import('./MermaidBlock').then((m) => ({ default: m.MermaidBlock })));

/** Layout and typographic density of rendered Markdown. */
export type MarkdownVariant = 'document' | 'compact';

/** Every URL as written: rehype-sanitize and the components decide, where
 * react-markdown's own filter would drop some silently. */
const urlTransform = (url: string) => url;

/** Disable remark-rehype's clobberPrefix so rehype-sanitize applies
 * `user-content-` once instead of double-prefixing GFM footnote IDs. */
const REMARK_REHYPE_OPTIONS = { clobberPrefix: '' } as const;

type MdastNode = { type: string; value?: string; children?: MdastNode[] };

/** Converts soft line breaks (`\n`) inside mdast text nodes into explicit
 * `break` (`<br>`) nodes so single newlines render as visible line breaks
 * instead of collapsing into spaces (enabled by default in compact / chat mode). */
export function remarkHardBreaks() {
  const walk = (node: MdastNode): void => {
    const children = node.children;
    if (!Array.isArray(children) || children.length === 0) return;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child.type === 'text' && typeof child.value === 'string' && child.value.includes('\n')) {
        const parts = child.value.split(/\r?\n/);
        const replacement: MdastNode[] = [];
        for (let j = 0; j < parts.length; j++) {
          if (parts[j]) replacement.push({ type: 'text', value: parts[j] });
          if (j < parts.length - 1) replacement.push({ type: 'break' });
        }
        children.splice(i, 1, ...replacement);
        i += replacement.length - 1;
      } else {
        walk(child);
      }
    }
  };
  return (tree: unknown) => {
    if (tree && typeof tree === 'object') walk(tree as MdastNode);
  };
}

function textOf(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement(node)) return textOf((node.props as { children?: ReactNode }).children);
  return '';
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-');

/** Extracts leading YAML frontmatter (`---\nkey: value\n---`) when every
 * non-empty line in the block looks like YAML metadata. Returns undefined for
 * plain horizontal rules or non-YAML blocks so regular Markdown stays intact. */
export function parseFrontmatter(text: string): { entries: Array<[string, string]>; body: string } | undefined {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!m) return undefined;
  const raw = m[1];
  const lines = raw.split(/\r?\n/);
  const entries: Array<[string, string]> = [];
  let current: [string, string] | undefined;
  for (const line of lines) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const kv = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (kv) {
      const val = kv[2].trim().replace(/^(['"])(.*)\1$/, '$2');
      current = [kv[1], val];
      entries.push(current);
      continue;
    }
    if (/^\s*-\s+/.test(line) && current) {
      const item = line
        .replace(/^\s*-\s+/, '')
        .trim()
        .replace(/^(['"])(.*)\1$/, '$2');
      current[1] = current[1] ? `${current[1]}, ${item}` : item;
      continue;
    }
    if (/^\s+\S/.test(line) && current) {
      const more = line.trim();
      current[1] = current[1] ? `${current[1]} ${more}` : more;
      continue;
    }
    return undefined;
  }
  if (!entries.length) return undefined;
  return { entries, body: text.slice(m[0].length) };
}

/** Number of source lines consumed by a stripped YAML frontmatter prefix so
 * parsed body line numbers map back to exact 1-based lines in the original text. */
export function frontmatterLineOffset(text: string, body: string): number {
  const prefixLen = text.length - body.length;
  if (prefixLen <= 0) return 0;
  let lines = 0;
  for (let i = 0; i < prefixLen; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  return lines;
}

type AlertKind = 'note' | 'tip' | 'important' | 'warning' | 'caution';
const ALERT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*(?:\r?\n|$))?/i;
const ALERT_META: Record<AlertKind, { icon: typeof Info; label: MessageKey }> = {
  note: { icon: Info, label: 'markdown.alert.note' },
  tip: { icon: Lightbulb, label: 'markdown.alert.tip' },
  important: { icon: MessageSquareWarning, label: 'markdown.alert.important' },
  warning: { icon: AlertTriangle, label: 'markdown.alert.warning' },
  caution: { icon: OctagonAlert, label: 'markdown.alert.caution' },
};

/** Detects a GitHub-style alert blockquote (`> [!NOTE]\n> ...`) and strips the
 * marker from the first paragraph without using raw HTML. */
function extractAlert(children: ReactNode): { kind: AlertKind; body: ReactNode } | undefined {
  const list = Array.isArray(children) ? children : [children];
  const idx = list.findIndex((c) => isValidElement(c));
  if (idx < 0) return undefined;
  const first = list[idx] as ReactElement<{ children?: ReactNode }>;
  const inner = first.props.children;
  const parts = Array.isArray(inner) ? inner : [inner];
  const head = parts[0];
  if (typeof head !== 'string') return undefined;
  const m = ALERT_RE.exec(head);
  if (!m) return undefined;
  const kind = m[1].toLowerCase() as AlertKind;
  const restHead = head.slice(m[0].length);
  const nextParts = restHead ? [restHead, ...parts.slice(1)] : parts.slice(1);
  // Drop a leading <br /> if hard breaks were used right after `[!NOTE]`.
  const cleaned = nextParts.length > 0 && isValidElement(nextParts[0]) && nextParts[0].type === 'br' ? nextParts.slice(1) : nextParts;
  const nextList = [...list];
  if (cleaned.length > 0) nextList[idx] = cloneElement(first, undefined, ...cleaned);
  else nextList.splice(idx, 1);
  return { kind, body: nextList };
}

const MAX_MATH_CACHE = 256;
const mathHtmlCache = new Map<string, string>();

function cachedMathHtml(tex: string, display: boolean): string | null {
  const key = `${display ? '1' : '0'}\0${tex}`;
  const hit = mathHtmlCache.get(key);
  if (hit !== undefined) {
    mathHtmlCache.delete(key);
    mathHtmlCache.set(key, hit);
    return hit;
  }
  return null;
}

function storeMathHtml(tex: string, display: boolean, html: string) {
  const key = `${display ? '1' : '0'}\0${tex}`;
  if (mathHtmlCache.has(key)) mathHtmlCache.delete(key);
  else if (mathHtmlCache.size >= MAX_MATH_CACHE) {
    const oldest = mathHtmlCache.keys().next().value;
    if (oldest !== undefined) mathHtmlCache.delete(oldest);
  }
  mathHtmlCache.set(key, html);
}

const MathView = memo(function MathView({
  tex,
  display,
  srcLine,
  srcLineEnd,
}: {
  tex: string;
  display: boolean;
  srcLine?: number;
  srcLineEnd?: number;
}) {
  const syncHtml = cachedMathHtml(tex, display);
  const [asyncResult, setAsyncResult] = useState<{ tex: string; display: boolean; html: string } | null>(null);
  useEffect(() => {
    if (syncHtml !== null) return;
    let live = true;
    renderMath(tex, display).then(
      (h) => {
        if (h !== null) storeMathHtml(tex, display, h);
        if (live && h !== null) setAsyncResult({ tex, display, html: h });
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [tex, display, syncHtml]);
  const html = syncHtml ?? (asyncResult && asyncResult.tex === tex && asyncResult.display === display ? asyncResult.html : null);
  const Tag = display ? 'div' : 'span';
  const cls = display ? 'md-math md-math-display' : 'md-math';
  // KaTeX's own markup, made with trust off (terminal/mathRender.ts).
  if (html !== null)
    return <Tag className={cls} data-src-line={srcLine} data-src-line-end={srcLineEnd} dangerouslySetInnerHTML={{ __html: html }} />;
  return (
    <Tag className={`${cls} md-math-source`} data-src-line={srcLine} data-src-line-end={srcLineEnd}>
      <code>{tex}</code>
    </Tag>
  );
});

type NodeWithPos = { position?: { start?: { offset?: number }; end?: { offset?: number } } };

/** The Markdown source a node was made of, if the parser said where. */
function sourceOf(source: string, node: unknown): string | undefined {
  const pos = (node as NodeWithPos | undefined)?.position;
  const start = pos?.start?.offset;
  const end = pos?.end?.offset;
  return start !== undefined && end !== undefined ? source.slice(start, end) : undefined;
}

/** Scrolls to the element a `#fragment` link names inside the document. */
function jumpTo(from: HTMLElement, fragment: string) {
  let id = fragment;
  try {
    id = decodeURIComponent(fragment);
  } catch {
    /* used as written */
  }
  const root = from.closest('.markdown') ?? document;
  const ids = [id, ID_PREFIX + id, ID_PREFIX + slug(id)];
  const el = Array.from(root.querySelectorAll('[id]')).find((e) => ids.includes(e.id));
  el?.scrollIntoView({ block: 'start' });
}

interface SlugTracker {
  seenOffsets: Map<number, string>;
  slugCounts: Map<string, number>;
}

interface MarkdownContextValue {
  base?: MarkdownBase;
  onOpenPath?: (path: string, line?: number, col?: number) => void;
  resolveImage?: (src: string, base?: MarkdownBase) => string | undefined;
  resolveLink?: (href: string, base?: MarkdownBase) => string | undefined;
  headingAnchors: boolean;
  codeCopy: boolean;
  slugs: SlugTracker;
  /** The text the renderer parsed, which nodes' positions point into. */
  source: string;
  /** Whether the text is still arriving. */
  live: boolean;
}

const DEFAULT_CONTEXT: MarkdownContextValue = {
  headingAnchors: true,
  codeCopy: true,
  slugs: { seenOffsets: new Map(), slugCounts: new Map() },
  source: '',
  live: false,
};

const MarkdownContext = createContext<MarkdownContextValue>(DEFAULT_CONTEXT);
const InsideAnchorContext = createContext(false);

function invokeOpenPath(onOpenPath: (path: string, line?: number, col?: number) => void, target: MarkdownFileTarget): void {
  if (target.col !== undefined) onOpenPath(target.path, target.line, target.col);
  else if (target.line !== undefined) onOpenPath(target.path, target.line);
  else onOpenPath(target.path);
}

function openPathContextMenu(
  e: MouseEvent<HTMLElement>,
  target: MarkdownFileTarget,
  onOpenPath: (path: string, line?: number, col?: number) => void,
  base?: MarkdownBase,
): void {
  // Inside a conversation transcript, let transcriptContextMenu build the
  // unified menu (selection + file link + message copy actions).
  if (e.currentTarget.closest('.conv-scroll')) return;
  const entries: MenuEntry[] = [
    { label: t('conversation.menu.openFile'), icon: <FileText />, run: () => invokeOpenPath(onOpenPath, target) },
    ...(markdownHost.pathMenuEntries?.(base, target) ?? []),
  ];
  const explorer = explorerEntries(base, target.path, entries);
  if (explorer.length) entries.push('sep', ...explorer);
  else entries.push({ label: t('conversation.menu.copyPath'), icon: <Copy />, run: () => void copyWithFeedback(target.path) });
  openMenu(e, entries);
}

/** The file explorer's entries for a file of the document's machine (Open
 * to the Side, Open in Terminal, Copy Path, Copy Relative Path, Download,
 * Reveal…) when the explorer is there, without what the menu has already
 * (its Open File and Open in VS Code). */
function explorerEntries(base: MarkdownBase | undefined, path: string, have: readonly MenuEntry[]): MenuEntry[] {
  const provider = base?.m ? (serviceRegistry.peek(FileExplorerService) ?? serviceRegistry.peek(FileOpenerService)) : undefined;
  if (!provider?.fileMenuEntries || !base) return [];
  const taken = new Set(have.flatMap((e) => (e === 'sep' ? [] : [e.label])));
  return provider.fileMenuEntries(base.m, [path], { root: base.dir, omitOpen: true }).filter((e) => e === 'sep' || !taken.has(e.label));
}

function linkifyProseString(
  text: string,
  base: MarkdownBase | undefined,
  onOpenPath: (path: string, line?: number, col?: number) => void,
  keyPrefix: string,
): ReactNode {
  const matches = findFilePaths(text, { mode: 'prose', maxLinks: 64 });
  if (!matches.length) return text;
  const out: ReactNode[] = [];
  let cursor = 0;
  let linked = false;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const target = resolveMarkdownFileHref(m.text, { dir: base?.dir, home: base?.home, allowAbsolute: true });
    if (!target) continue;
    linked = true;
    if (m.start > cursor) out.push(text.slice(cursor, m.start));
    const loc = formatPathLocation(target);
    out.push(
      <a
        key={`${keyPrefix}:${i}`}
        href="#"
        data-tip={loc}
        data-file-path={target.path}
        data-file-line={target.line}
        data-file-col={target.col}
        onClick={(e) => {
          e.preventDefault();
          invokeOpenPath(onOpenPath, target);
        }}
        onContextMenu={(e) => openPathContextMenu(e, target, onOpenPath, base)}
      >
        {m.text}
      </a>,
    );
    cursor = m.end;
  }
  if (!linked) return text;
  if (cursor < text.length) out.push(text.slice(cursor));
  return out;
}

function useProseChildren(children: ReactNode): ReactNode {
  const { base, onOpenPath } = useContext(MarkdownContext);
  const inAnchor = useContext(InsideAnchorContext);
  if (!onOpenPath || inAnchor) return children;
  if (typeof children === 'string') return linkifyProseString(children, base, onOpenPath, 'p');
  if (Array.isArray(children)) {
    let changed = false;
    const mapped = children.map((child, idx) => {
      if (typeof child !== 'string') return child;
      const next = linkifyProseString(child, base, onOpenPath, `p${idx}`);
      if (next !== child) changed = true;
      return next;
    });
    return changed ? mapped : children;
  }
  return children;
}

function headingIdFor(slugs: SlugTracker, node: unknown, children: ReactNode): string | undefined {
  const baseSlug = slug(textOf(children));
  if (!baseSlug) return undefined;
  const off = (node as NodeWithPos | undefined)?.position?.start?.offset;
  if (off !== undefined) {
    const existing = slugs.seenOffsets.get(off);
    if (existing !== undefined) return existing;
  }
  const n = slugs.slugCounts.get(baseSlug) ?? 0;
  slugs.slugCounts.set(baseSlug, n + 1);
  const id = ID_PREFIX + (n === 0 ? baseSlug : `${baseSlug}-${n}`);
  if (off !== undefined) slugs.seenOffsets.set(off, id);
  return id;
}

// A click on a web link of a machine's document: it opens as a link in
// one of that machine's terminals does, but a port forward waits for the
// user's word in the pane.
function openWebHandler(base: MarkdownBase | undefined, url: string) {
  const m = base && !url.startsWith('mailto:') ? base.m : undefined;
  const open = markdownHost.openWebLink;
  return m === undefined || !open
    ? undefined
    : (e: { preventDefault(): void }) => {
        e.preventDefault();
        open(url, m, { ask: true });
      };
}

function makeHeading(Tag: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6') {
  return function MdHeading({ node, children, id, ...rest }: ComponentProps<'h1'> & { node?: unknown }) {
    const { headingAnchors, slugs } = useContext(MarkdownContext);
    const computedId = id ?? (headingAnchors ? headingIdFor(slugs, node, children) : undefined);
    const linked = useProseChildren(children);
    return (
      <Tag {...rest} id={computedId}>
        {linked}
      </Tag>
    );
  };
}

type ProseTag =
  | 'p'
  | 'li'
  | 'td'
  | 'th'
  | 'dd'
  | 'dt'
  | 'em'
  | 'strong'
  | 'del'
  | 's'
  | 'ins'
  | 'mark'
  | 'span'
  | 'summary'
  | 'div'
  | 'figcaption'
  | 'b'
  | 'i'
  | 'u'
  | 'small'
  | 'q'
  | 'cite';

function makeProse<T extends ProseTag>(Tag: T) {
  return function MdProse({ node: _node, children, ...rest }: ComponentProps<T> & { node?: unknown }) {
    const linked = useProseChildren(children);
    return createElement(Tag, rest, linked);
  };
}

function readSrcLines(rest: Record<string, unknown>): { srcLine?: number; srcLineEnd?: number } {
  const rawStart = rest['data-src-line'];
  const rawEnd = rest['data-src-line-end'];
  const srcLine = typeof rawStart === 'number' && Number.isInteger(rawStart) && rawStart >= 1 ? rawStart : undefined;
  const srcLineEnd =
    srcLine !== undefined && typeof rawEnd === 'number' && Number.isInteger(rawEnd) && rawEnd >= srcLine ? rawEnd : undefined;
  return { srcLine, srcLineEnd };
}

function MdBlockquote({ node: _node, children, ...rest }: ComponentProps<'blockquote'> & { node?: unknown }) {
  const alert = extractAlert(children);
  const linked = useProseChildren(alert ? null : children);
  if (alert) {
    const meta = ALERT_META[alert.kind];
    const Icon = meta.icon;
    const { srcLine, srcLineEnd } = readSrcLines(rest as Record<string, unknown>);
    return (
      <div className={`md-alert md-alert-${alert.kind}`} role="note" data-src-line={srcLine} data-src-line-end={srcLineEnd}>
        <div className="md-alert-title">
          <Icon className="md-alert-icon" aria-hidden="true" />
          <span>{t(meta.label)}</span>
        </div>
        <div className="md-alert-body">{alert.body}</div>
      </div>
    );
  }
  return <blockquote {...rest}>{linked}</blockquote>;
}

function MdAnchor({ node: _node, href, title, id, className, children, ...rest }: ComponentProps<'a'> & { node?: unknown }) {
  const { base, onOpenPath, resolveLink } = useContext(MarkdownContext);
  const raw = rest as Record<string, unknown>;
  const safeMeta = {
    id,
    className,
    'aria-label': typeof rest['aria-label'] === 'string' ? rest['aria-label'] : undefined,
    'aria-describedby': typeof rest['aria-describedby'] === 'string' ? rest['aria-describedby'] : undefined,
    'aria-labelledby': typeof rest['aria-labelledby'] === 'string' ? rest['aria-labelledby'] : undefined,
    ...(raw['data-footnote-ref'] !== undefined ? { 'data-footnote-ref': raw['data-footnote-ref'] } : undefined),
    ...(raw['data-footnote-backref'] !== undefined ? { 'data-footnote-backref': raw['data-footnote-backref'] } : undefined),
  };
  if (href === undefined) return <span id={id}>{children}</span>;
  if (href.startsWith('#')) {
    return (
      <a
        {...safeMeta}
        href={href}
        data-tip={title || undefined}
        onClick={(e) => {
          e.preventDefault();
          jumpTo(e.currentTarget, href.slice(1));
        }}
      >
        <InsideAnchorContext.Provider value={true}>{children}</InsideAnchorContext.Provider>
      </a>
    );
  }
  const safe = safeLink(href);
  if (safe !== undefined) {
    const tip = title && title !== safe ? `${title} — ${safe}` : safe;
    return (
      <a {...safeMeta} href={safe} data-tip={tip} target="_blank" rel="noopener noreferrer" onClick={openWebHandler(base, safe)}>
        <InsideAnchorContext.Provider value={true}>{children}</InsideAnchorContext.Provider>
      </a>
    );
  }
  const target: MarkdownFileTarget | undefined = onOpenPath
    ? resolveLink
      ? (() => {
          const p = resolveLink(href, base);
          return p !== undefined ? { path: p } : undefined;
        })()
      : resolveMarkdownFileHref(href, { dir: base?.dir, home: base?.home, allowAbsolute: true })
    : undefined;
  if (target !== undefined && onOpenPath) {
    const loc = formatPathLocation(target);
    const tip = title && title !== loc ? `${title} — ${loc}` : loc;
    return (
      <a
        {...safeMeta}
        href="#"
        data-tip={tip}
        data-file-path={target.path}
        data-file-line={target.line}
        data-file-col={target.col}
        onClick={(e) => {
          e.preventDefault();
          invokeOpenPath(onOpenPath, target);
        }}
        onContextMenu={(e) => openPathContextMenu(e, target, onOpenPath, base)}
      >
        <InsideAnchorContext.Provider value={true}>{children}</InsideAnchorContext.Provider>
      </a>
    );
  }
  return <span id={id}>{children}</span>;
}

function MdImage({ node: _node, src, alt, title, width, height, ...rest }: ComponentProps<'img'> & { node?: unknown }) {
  const { base, resolveImage } = useContext(MarkdownContext);
  const rawAlign = (rest as { align?: unknown }).align;
  const rawSource = typeof src === 'string' ? (resolveImage ? resolveImage(src, base) : imageSource(src, base)) : undefined;
  const source = rawSource !== undefined && (!resolveImage || isSafeResolvedImage(rawSource)) ? rawSource : undefined;
  // An image beside the text's file: from the media cache, followed while
  // drawn (MachineImage).
  const own =
    source !== undefined && !resolveImage && base && typeof src === 'string' && !/^(?:blob|data):/i.test(src.trim())
      ? relativePath(src, base.dir)
      : undefined;
  if (source !== undefined) {
    const w = parseImageDimension(width);
    const h = parseImageDimension(height);
    const safeAlign = typeof rawAlign === 'string' && /^(?:left|center|right)$/i.test(rawAlign) ? rawAlign.toLowerCase() : undefined;
    let style: CSSProperties | undefined;
    if (w.pct || h.pct) {
      style = {};
      if (w.pct) style.width = w.pct;
      if (h.pct) style.height = h.pct;
    }
    // Copy Image, and an image file's own entries (a transcript's menu is its own).
    const onMenu = (e: MouseEvent<HTMLImageElement>) => {
      if (e.currentTarget.closest('.conv-scroll')) return;
      const img = e.currentTarget;
      const entries: MenuEntry[] = [{ label: t('preview.copyImage'), icon: <ImageIcon />, run: () => void copyImage(img) }];
      if (own !== undefined) entries.push('sep', ...explorerEntries(base, own, entries));
      openMenu(e, entries);
    };
    const MachineImage = markdownHost.MachineImage;
    if (base && own !== undefined && MachineImage)
      return (
        <MachineImage
          m={base.m}
          path={own}
          alt={alt ?? ''}
          data-tip={title || undefined}
          width={w.attr}
          height={h.attr}
          style={style}
          data-align={safeAlign}
          onContextMenu={onMenu}
        />
      );
    return (
      <img
        src={source}
        alt={alt ?? ''}
        data-tip={title || undefined}
        width={w.attr}
        height={h.attr}
        style={style}
        data-align={safeAlign}
        loading="lazy"
        onContextMenu={onMenu}
      />
    );
  }
  const remote = typeof src === 'string' && /^https?:/i.test(src.trim()) ? safeLink(src) : undefined;
  if (remote !== undefined) {
    const tip = title && title !== remote ? `${title} — ${remote}` : remote;
    return (
      <a href={remote} data-tip={tip} target="_blank" rel="noopener noreferrer" onClick={openWebHandler(base, remote)}>
        {alt || remote}
      </a>
    );
  }
  return <span>{alt}</span>;
}

function MdPre({ node, children, ...rest }: ComponentProps<'pre'> & { node?: unknown }) {
  const { codeCopy, source, live } = useContext(MarkdownContext);
  const { srcLine, srcLineEnd } = readSrcLines(rest as Record<string, unknown>);
  const child = (Array.isArray(children) ? children[0] : children) as
    ReactElement<{ className?: string; children?: ReactNode }> | undefined;
  const cls = isValidElement(child) ? (child.props.className ?? '') : '';
  const text = textOf(isValidElement(child) ? child.props.children : children).replace(/\n$/, '');
  if (/\blanguage-math\b/.test(cls)) return <MathView tex={text} display srcLine={srcLine} srcLineEnd={srcLineEnd} />;
  const info = /\blanguage-(\S+)/.exec(cls)?.[1] ?? '';
  if (MERMAID_INFO.test(info)) {
    // A fence still open may be cut short: drawn only once the text is whole
    // or the fence closes, and its errors are not told.
    const segment = sourceOf(source, node);
    const open = segment !== undefined && isOpenFence(segment);
    return (
      <Suspense fallback={<CodeBlock text={text} info={info} copyable={codeCopy} srcLine={srcLine} srcLineEnd={srcLineEnd} />}>
        <MermaidBlock
          text={text}
          info={info}
          pending={open && live}
          quiet={open}
          copyable={codeCopy}
          srcLine={srcLine}
          srcLineEnd={srcLineEnd}
        />
      </Suspense>
    );
  }
  return <CodeBlock text={text} info={info} copyable={codeCopy} srcLine={srcLine} srcLineEnd={srcLineEnd} />;
}

/** The longest run of inline code without a place to break it. */
const MAX_CODE_RUN = 16;
/** Characters inline code may break after: those of paths, URLs and names. */
const CODE_BREAK_AFTER = /[/\\.,:;=&?#_-]/;
const LOWER = /\p{Ll}/u;
const UPPER = /\p{Lu}/u;
const SPACE = /\s/;

/** Inline code with places to break it (<wbr>) where it reads best broken:
 * after the separators of paths, URLs and names, between the words of a
 * camelCase name, and within any longer run. A narrow table cell wraps its
 * code there rather than between any two letters (markdown.css). The text
 * (and what is copied of it) is unchanged. */
function codeBreaks(text: string): ReactNode {
  const chars = Array.from(text);
  if (chars.length <= MAX_CODE_RUN) return text;
  const out: ReactNode[] = [];
  let run = '';
  let length = 0;
  const cut = (key: number) => {
    out.push(run, <wbr key={key} />);
    run = '';
    length = 0;
  };
  chars.forEach((c, i) => {
    if (run && ((UPPER.test(c) && LOWER.test(chars[i - 1])) || length >= MAX_CODE_RUN)) cut(i);
    run += c;
    length = SPACE.test(c) ? 0 : length + 1;
    if (CODE_BREAK_AFTER.test(c) && i < chars.length - 1) cut(-i - 1);
  });
  if (run) out.push(run);
  return out;
}

function MdCode({ node: _node, className, children }: ComponentProps<'code'> & { node?: unknown }) {
  const { base, onOpenPath } = useContext(MarkdownContext);
  const inAnchor = useContext(InsideAnchorContext);
  if (/\blanguage-math\b/.test(className ?? '')) {
    return <MathView tex={textOf(children)} display={/\bmath-display\b/.test(className ?? '')} />;
  }
  if (!className && typeof children === 'string' && onOpenPath && !inAnchor) {
    const parsed = parseInlineFilePath(children);
    if (parsed) {
      const target = resolveMarkdownFileHref(children.trim(), { dir: base?.dir, home: base?.home, allowAbsolute: true });
      if (target) {
        return (
          <a
            href="#"
            className="md-file-link-code"
            data-tip={formatPathLocation(target)}
            data-file-path={target.path}
            data-file-line={target.line}
            data-file-col={target.col}
            onClick={(e) => {
              e.preventDefault();
              invokeOpenPath(onOpenPath, target);
            }}
            onContextMenu={(e) => openPathContextMenu(e, target, onOpenPath, base)}
          >
            <code>{codeBreaks(children)}</code>
          </a>
        );
      }
    }
  }
  return <code className={className}>{typeof children === 'string' && !className ? codeBreaks(children) : children}</code>;
}

function MdInput({ node: _node, type, checked }: ComponentProps<'input'> & { node?: unknown }) {
  return type === 'checkbox' ? <input type="checkbox" checked={!!checked} disabled readOnly /> : null;
}

function MdTable({ node: _node, children, ...rest }: ComponentProps<'table'> & { node?: unknown }) {
  return (
    <div className="md-table">
      <table {...rest}>{children}</table>
    </div>
  );
}

/** Hoisted static component map so React reconciles Markdown subtrees in place
 * across content updates without unmounting/remounting DOM or CodeBlocks. */
const COMPONENTS: Components = {
  h1: makeHeading('h1'),
  h2: makeHeading('h2'),
  h3: makeHeading('h3'),
  h4: makeHeading('h4'),
  h5: makeHeading('h5'),
  h6: makeHeading('h6'),
  p: makeProse('p'),
  li: makeProse('li'),
  td: makeProse('td'),
  th: makeProse('th'),
  dd: makeProse('dd'),
  dt: makeProse('dt'),
  em: makeProse('em'),
  strong: makeProse('strong'),
  del: makeProse('del'),
  s: makeProse('s'),
  ins: makeProse('ins'),
  mark: makeProse('mark'),
  span: makeProse('span'),
  summary: makeProse('summary'),
  div: makeProse('div'),
  figcaption: makeProse('figcaption'),
  b: makeProse('b'),
  i: makeProse('i'),
  u: makeProse('u'),
  small: makeProse('small'),
  q: makeProse('q'),
  cite: makeProse('cite'),
  blockquote: MdBlockquote,
  a: MdAnchor,
  img: MdImage,
  pre: MdPre,
  code: MdCode,
  input: MdInput,
  table: MdTable,
};

export interface MarkdownBodyProps {
  text: string;
  variant?: MarkdownVariant;
  base?: MarkdownBase;
  onOpenPath?: (path: string, line?: number, col?: number) => void;
  resolveImage?: (src: string, base?: MarkdownBase) => string | undefined;
  resolveLink?: (href: string, base?: MarkdownBase) => string | undefined;
  frontmatter?: boolean;
  headingAnchors?: boolean;
  mathDelimiters?: boolean;
  hardBreaks?: boolean;
  codeCopy?: boolean;
  /** Whether parser-derived `data-src-line` / `data-src-line-end` block
   * attributes are attached for editor ↔ preview scroll sync. Defaults to
   * `true` for 'document' and `false` for 'compact'. */
  sourceLines?: boolean;
  live?: boolean;
}

export function sameMarkdownBodyProps(a: MarkdownBodyProps, b: MarkdownBodyProps): boolean {
  return (
    a.text === b.text &&
    a.variant === b.variant &&
    a.base?.m === b.base?.m &&
    a.base?.dir === b.base?.dir &&
    a.base?.home === b.base?.home &&
    a.onOpenPath === b.onOpenPath &&
    a.resolveImage === b.resolveImage &&
    a.resolveLink === b.resolveLink &&
    a.frontmatter === b.frontmatter &&
    a.headingAnchors === b.headingAnchors &&
    a.mathDelimiters === b.mathDelimiters &&
    a.hardBreaks === b.hardBreaks &&
    a.codeCopy === b.codeCopy &&
    a.sourceLines === b.sourceLines &&
    a.live === b.live
  );
}

type HastNode = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
  position?: { start?: { line?: number }; end?: { line?: number } };
};

/** Block-level Markdown tags eligible for parser-generated source line anchors.
 * Raw HTML `<div>` elements are intentionally excluded; alert callouts, display
 * math, code blocks and Mermaid frames inherit positions from their Markdown
 * `blockquote` and `pre` HAST ancestors. */
const SOURCE_LINE_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'pre', 'blockquote', 'ul', 'ol', 'li', 'table', 'tr', 'hr']);

/** Post-sanitization rehype plugin attaching parser-derived `data-src-line` and
 * `data-src-line-end` integer attributes (adjusted by `lineOffset` for stripped
 * YAML frontmatter). Runs strictly AFTER `rehype-sanitize`, so raw HTML
 * attributes from untrusted Markdown are stripped first and never trusted. */
export function rehypeAttachSourceLines(lineOffset = 0) {
  const offset = Number.isInteger(lineOffset) && lineOffset > 0 ? lineOffset : 0;
  return () => (tree: unknown) => {
    const walk = (node: HastNode): void => {
      if (node.type === 'element' && node.tagName && SOURCE_LINE_TAGS.has(node.tagName)) {
        const start = node.position?.start?.line;
        const end = node.position?.end?.line;
        if (typeof start === 'number' && Number.isInteger(start) && start >= 1) {
          node.properties = node.properties ?? {};
          node.properties['data-src-line'] = start + offset;
          if (typeof end === 'number' && Number.isInteger(end) && end >= start) {
            node.properties['data-src-line-end'] = end + offset;
          }
        }
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) walk(child);
      }
    };
    if (tree && typeof tree === 'object') walk(tree as HastNode);
  };
}

/** Pre-sanitization rehype pass that normalizes safe `file:///…` and bare
 * `<file>.<ext>:<loc>` anchor hrefs into scheme-less paths so `rehype-sanitize`
 * preserves them for `MdAnchor` (which still gates clicking on `onOpenPath` and
 * never allows unsafe schemes). Never touches `<img>`. */
function rehypeNormalizeFileAnchors() {
  const walk = (node: HastNode): void => {
    if (node.type === 'element' && node.tagName === 'a' && node.properties && typeof node.properties.href === 'string') {
      const rewritten = rewriteFileAnchorHref(node.properties.href);
      if (rewritten !== undefined) node.properties.href = rewritten;
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child);
    }
  };
  return (tree: unknown) => {
    if (tree && typeof tree === 'object') walk(tree as HastNode);
  };
}

const MAX_PARSE_CACHE = 256;
const MAX_PARSE_CACHE_TEXT = 200_000;

/** The renderer made of react-markdown and its remark/rehype plugins (GFM,
 * maths, and strict HTML parsing + sanitization). */
export function markdownBody(
  Renderer: typeof ReactMarkdown,
  remarkPlugins: NonNullable<Options['remarkPlugins']>,
  rehypePlugins: NonNullable<Options['rehypePlugins']>,
) {
  const hardBreakPlugins = [...remarkPlugins, remarkHardBreaks];
  const effectiveRehypePlugins: NonNullable<Options['rehypePlugins']> =
    rehypePlugins.length > 0
      ? [...rehypePlugins.slice(0, -1), rehypeNormalizeFileAnchors, rehypePlugins[rehypePlugins.length - 1]]
      : rehypePlugins;
  const parseCache = new Map<string, ReactNode>();
  const sourceLinePluginCache = new Map<number, NonNullable<Options['rehypePlugins']>>();
  const rehypePluginsFor = (useSourceLines: boolean, lineOffset: number): NonNullable<Options['rehypePlugins']> => {
    if (!useSourceLines) return effectiveRehypePlugins;
    let cached = sourceLinePluginCache.get(lineOffset);
    if (!cached) {
      cached = [...effectiveRehypePlugins, rehypeAttachSourceLines(lineOffset)];
      if (sourceLinePluginCache.size >= 64) {
        const oldest = sourceLinePluginCache.keys().next().value;
        if (oldest !== undefined) sourceLinePluginCache.delete(oldest);
      }
      sourceLinePluginCache.set(lineOffset, cached);
    }
    return cached;
  };

  function renderCached(body: string, useHardBreaks: boolean, useSourceLines: boolean, lineOffset: number): ReactNode {
    const key = `${useHardBreaks ? '1' : '0'}\0${useSourceLines ? lineOffset : -1}\0${body}`;
    const hit = parseCache.get(key);
    if (hit !== undefined) {
      parseCache.delete(key);
      parseCache.set(key, hit);
      return hit;
    }
    const element = Renderer({
      remarkPlugins: useHardBreaks ? hardBreakPlugins : remarkPlugins,
      rehypePlugins: rehypePluginsFor(useSourceLines, lineOffset),
      remarkRehypeOptions: REMARK_REHYPE_OPTIONS,
      components: COMPONENTS,
      urlTransform,
      children: body,
    });
    if (body.length <= MAX_PARSE_CACHE_TEXT) {
      if (parseCache.size >= MAX_PARSE_CACHE) {
        const oldest = parseCache.keys().next().value;
        if (oldest !== undefined) parseCache.delete(oldest);
      }
      parseCache.set(key, element);
    }
    return element;
  }

  return memo(function MarkdownBody({
    text,
    variant = 'document',
    base,
    onOpenPath,
    resolveImage,
    resolveLink,
    frontmatter,
    headingAnchors = true,
    mathDelimiters,
    hardBreaks,
    codeCopy = true,
    sourceLines,
    live = false,
  }: MarkdownBodyProps) {
    const showFrontmatter = frontmatter ?? variant !== 'compact';
    const useMathDelimiters = mathDelimiters ?? variant === 'compact';
    const useHardBreaks = hardBreaks ?? variant === 'compact';
    const useSourceLines = sourceLines ?? variant !== 'compact';
    const fm = useMemo(() => (showFrontmatter ? parseFrontmatter(text) : undefined), [text, showFrontmatter]);
    const lineOffset = useMemo(() => (fm ? frontmatterLineOffset(text, fm.body) : 0), [fm, text]);
    const body = useMemo(() => {
      const raw = fm ? fm.body : text;
      return useMathDelimiters ? displayMath(raw) : raw;
    }, [fm, text, useMathDelimiters]);
    // Reset deduplicated heading slugs whenever body changes without recreating component types.
    const slugs = useMemo<SlugTracker>(() => ({ seenOffsets: new Map(), slugCounts: new Map() }), [body]);
    const ctx = useMemo<MarkdownContextValue>(
      () => ({ base, onOpenPath, resolveImage, resolveLink, headingAnchors, codeCopy, slugs, source: body, live }),
      [base?.m, base?.dir, base?.home, onOpenPath, resolveImage, resolveLink, headingAnchors, codeCopy, slugs, body, live],
    );
    const rendered = useMemo(
      () => renderCached(body, useHardBreaks, useSourceLines, lineOffset),
      [body, useHardBreaks, useSourceLines, lineOffset],
    );
    return (
      <MarkdownContext.Provider value={ctx}>
        {fm && (
          <dl
            className="md-frontmatter"
            data-src-line={useSourceLines ? 1 : undefined}
            data-src-line-end={useSourceLines ? Math.max(1, lineOffset) : undefined}
          >
            {fm.entries.map(([k, v], i) => (
              <div key={`${k}:${i}`} className="md-frontmatter-row">
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        )}
        {rendered}
      </MarkdownContext.Provider>
    );
  }, sameMarkdownBodyProps);
}
