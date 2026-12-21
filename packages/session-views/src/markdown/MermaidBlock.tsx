// A ```mermaid fenced block of rendered Markdown: its diagram (mermaidRender.ts)
// in the frame of a code block, with a button between the diagram and its
// source and the copy button of code. Until the diagram is drawn, and while
// the text still arrives and the block's fence is open, the source shows as
// code. A source that cannot be drawn shows as code with a short note; so
// does one too long to draw, which is never drawn.

import { memo, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CodeXml, Workflow } from 'lucide-react';
import { Code } from '../highlight/Code';
import { t } from '@workspace/session-i18n';
import { IconButton, IconButtonSize } from '@workspace/ui/IconButton';
import { CodeFrame } from './CodeBlock';
import { cachedDiagram, MERMAID_MAX_SOURCE, MERMAID_SETTLE_MS, renderDiagram, useDiagramTheme, type DiagramResult } from './mermaidRender';

/** The language of the source as code (highlight/languages.ts). */
const SOURCE_LANG = 'mermaid';

export interface MermaidBlockProps {
  /** The diagram's source: the block's code. */
  text: string;
  /** The fence's info string. */
  info: string;
  /** Not drawn yet: the text still arrives and the fence is open. */
  pending: boolean;
  /** No error note: an open fence whose text may still be cut short. */
  quiet: boolean;
  copyable: boolean;
  /** 1-based starting source line for scroll sync (parser-derived). */
  srcLine?: number;
  /** 1-based ending source line for scroll sync (parser-derived). */
  srcLineEnd?: number;
}

export const MermaidBlock = memo(function MermaidBlock({ text, info, pending, quiet, copyable, srcLine, srcLineEnd }: MermaidBlockProps) {
  const theme = useDiagramTheme();
  const tooLarge = text.length > MERMAID_MAX_SOURCE;
  const idle = pending || tooLarge;
  const cached = idle ? undefined : cachedDiagram(text, theme);
  // The latest result, shown (it may be of an earlier source or theme) until
  // the current one is drawn.
  const [latest, setLatest] = useState<DiagramResult>();
  const [showSource, setShowSource] = useState(false);
  const drawn = useRef(false);
  useEffect(() => {
    if (idle) return;
    if (cached) {
      drawn.current = true;
      return;
    }
    let live = true;
    // The first diagram at once; a changed source once it stops changing.
    const id = setTimeout(
      () => {
        void renderDiagram(text, theme).then((r) => {
          if (!live) return;
          drawn.current = true;
          setLatest(r);
        });
      },
      drawn.current ? MERMAID_SETTLE_MS : 0,
    );
    return () => {
      live = false;
      clearTimeout(id);
    };
  }, [text, theme, idle, cached]);
  const result = idle ? undefined : (cached ?? latest);
  const image = result?.ok ? result.image : undefined;
  const detail = result && !result.ok && !quiet ? result.detail : undefined;
  const diagram = image !== undefined && !showSource;
  // Of the inline size, as the copy button beside it.
  const toggle = image && (
    <IconButtonSize.Provider value="sm">
      <IconButton
        icon={diagram ? CodeXml : Workflow}
        label={diagram ? t('markdown.mermaid.showSource') : t('markdown.mermaid.showDiagram')}
        data-action="toggle-source"
        pressed={!diagram}
        onPress={() => setShowSource((s) => !s)}
      />
    </IconButtonSize.Provider>
  );
  return (
    <CodeFrame text={text} info={info} copyable={copyable} tools={toggle} kind="mermaid" srcLine={srcLine} srcLineEnd={srcLineEnd}>
      {diagram ? (
        <div className="md-mermaid-figure">
          <img
            src={image.src}
            width={image.width}
            height={image.height}
            alt={image.title ?? t('markdown.mermaid.alt')}
            decoding="async"
            draggable={false}
          />
        </div>
      ) : (
        <Code text={text} lang={SOURCE_LANG} />
      )}
      {(tooLarge || detail !== undefined) && (
        <div className="md-mermaid-note" role="note" data-tip={detail || undefined}>
          <AlertTriangle aria-hidden="true" />
          <span>
            {tooLarge ? t('markdown.mermaid.tooLarge', { max: MERMAID_MAX_SOURCE.toLocaleString() }) : t('markdown.mermaid.error')}
          </span>
        </div>
      )}
    </CodeFrame>
  );
});
