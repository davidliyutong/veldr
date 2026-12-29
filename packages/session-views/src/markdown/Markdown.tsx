// Rendered Markdown, safe for text that is not trusted (links.ts, sanitize.ts
// and MarkdownBody.tsx say how). The renderer's packages load when the first
// text is shown (packages.ts), so the main bundle does not carry them; the
// text shows as it is meanwhile. A text first shown once they are loaded is
// rendered from its first paint. Its hints (where a link goes, an image's
// or an author's title) are `data-tip`s the kit's ContentHints shows, one
// for the record it is drawn in (a transcript's, else its own).

import { lazy, memo, Suspense, useRef, useState } from 'react';
import { ContentHints } from '@workspace/ui/ContentHints';
import type { MarkdownBase } from './links';
import { markdownBody, sameMarkdownBodyProps, type MarkdownVariant } from './MarkdownBody';
import { loadMarkdownPackages, markdownPackages, type MarkdownPackages } from './packages';
import { safeHtmlPlugins } from './sanitize';
import './markdown.css';

export type { MarkdownVariant };

type Body = ReturnType<typeof markdownBody>;
let body: Body | undefined;

/** The renderer, on the loaded packages. */
function bodyOf(p: MarkdownPackages): Body {
  body ??= markdownBody(p.Renderer, [p.gfm, p.math], safeHtmlPlugins(p.rehypeRaw, p.rehypeSanitize));
  return body;
}

// The package request is shared, including across panels. React caches a
// rejected lazy loader forever, so keep that wrapper local to this mount.
// Remounting a failed preview can then use the package loader's retry.
function currentBody() {
  const p = markdownPackages();
  return p ? bodyOf(p) : lazy(() => loadMarkdownPackages().then((loaded) => ({ default: bodyOf(loaded) })));
}

export interface MarkdownProps {
  text: string;
  /** Layout and typographic density: 'document' (default, file/Quick Look
   * preview) or 'compact' (Agent Native View / chat messages and cards). */
  variant?: MarkdownVariant;
  /** The machine and directory relative links and images resolve against. */
  base?: MarkdownBase;
  /** Opens the file a relative link names; without it such links are plain text. */
  onOpenPath?: (path: string, line?: number, col?: number) => void;
  /** Custom image resolver hook; defaults to `imageSource(src, base)`. */
  resolveImage?: (src: string, base?: MarkdownBase) => string | undefined;
  /** Custom relative file link resolver hook; defaults to `relativePath(href, base.dir)`. */
  resolveLink?: (href: string, base?: MarkdownBase) => string | undefined;
  /** Whether leading YAML frontmatter renders as a metadata card. Defaults to
   * `true` for 'document' and `false` for 'compact'. */
  frontmatter?: boolean;
  /** Whether headings receive deduplicated `user-content-*` anchor IDs.
   * Defaults to `true`. */
  headingAnchors?: boolean;
  /** Whether LaTeX `\[...\]` / `\(...\)` and single-line `$$...$$` paragraphs
   * are converted into remark-math delimiters. Defaults to `false` for
   * 'document' and `true` for 'compact'. */
  mathDelimiters?: boolean;
  /** Whether single newlines render as hard line breaks (`<br>`) instead of
   * CommonMark soft-break continuation. Defaults to `false` for 'document'
   * and `true` for 'compact' (Agent Native View). */
  hardBreaks?: boolean;
  /** Whether fenced code blocks offer the copy button. Defaults to `true`. */
  codeCopy?: boolean;
  /** Whether parser-derived `data-src-line` / `data-src-line-end` block
   * attributes are attached for editor ↔ preview scroll sync. Defaults to
   * `true` for 'document' and `false` for 'compact'. */
  sourceLines?: boolean;
  /** Whether the text is still arriving (a chat's message as it streams): a
   * Mermaid diagram whose fence is still open shows its source until the
   * fence closes. */
  live?: boolean;
  className?: string;
}

export const Markdown = memo(
  function Markdown({
    text,
    variant = 'document',
    base,
    onOpenPath,
    resolveImage,
    resolveLink,
    frontmatter,
    headingAnchors,
    mathDelimiters,
    hardBreaks,
    codeCopy,
    sourceLines,
    live,
    className,
  }: MarkdownProps) {
    // Fixed for the element's life: changing it would mount the text again.
    const [MarkdownBody] = useState(currentBody);
    const variantClass = variant === 'compact' ? 'markdown-compact' : 'markdown-document';
    const rootClass = className ? `markdown ${variantClass} ${className}` : `markdown ${variantClass}`;
    const root = useRef<HTMLDivElement>(null);
    return (
      <ContentHints container={root}>
        <div ref={root} className={rootClass}>
          <Suspense fallback={<pre className="markdown-plain">{text}</pre>}>
            <MarkdownBody
              text={text}
              variant={variant}
              base={base}
              onOpenPath={onOpenPath}
              resolveImage={resolveImage}
              resolveLink={resolveLink}
              frontmatter={frontmatter}
              headingAnchors={headingAnchors}
              mathDelimiters={mathDelimiters}
              hardBreaks={hardBreaks}
              codeCopy={codeCopy}
              sourceLines={sourceLines}
              live={live}
            />
          </Suspense>
        </div>
      </ContentHints>
    );
  },
  (a, b) => a.className === b.className && sameMarkdownBodyProps(a, b),
);
