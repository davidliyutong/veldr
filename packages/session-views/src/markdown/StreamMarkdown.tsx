// Streaming-friendly wrapper around the unified Markdown component: while
// `live` is true, splits text into independent blocks (streaming.ts) so each
// arriving increment re-renders only the trailing block, and fast-paths open
// fenced code blocks straight to `<CodeBlock>` to skip full remark/rehype
// parsing on every arriving token; once complete, renders the whole document
// as one Markdown tree.

import { memo, useMemo } from 'react';
import { CodeBlock } from './CodeBlock';
import { Markdown, type MarkdownProps } from './Markdown';
import { sameMarkdownBodyProps } from './MarkdownBody';
import { parseOpenFencedCode, streamBlocks } from './streaming';

/** `live` (MarkdownProps) also splits the text into memoized blocks, so only
 * the last arriving block re-renders on each increment. */
export interface StreamMarkdownProps extends MarkdownProps {
  /** Optional class name added alongside `.md-stream` on the live wrapper. */
  streamClassName?: string;
}

const StreamBlock = memo(
  function StreamBlock(props: MarkdownProps) {
    const openFence = parseOpenFencedCode(props.text);
    if (openFence) {
      const variant = props.variant ?? 'document';
      const variantClass = variant === 'compact' ? 'markdown-compact' : 'markdown-document';
      const rootClass = props.className ? `markdown ${variantClass} ${props.className}` : `markdown ${variantClass}`;
      const useSourceLines = props.sourceLines ?? variant !== 'compact';
      return (
        <div className={rootClass}>
          <CodeBlock
            text={openFence.code}
            info={openFence.info}
            copyable={props.codeCopy ?? true}
            srcLine={useSourceLines ? 1 : undefined}
            srcLineEnd={useSourceLines ? openFence.lineCount : undefined}
            live
          />
        </div>
      );
    }
    return <Markdown {...props} />;
  },
  (a, b) => a.className === b.className && sameMarkdownBodyProps(a, b),
);

export function StreamMarkdown({ text, live, streamClassName, ...rest }: StreamMarkdownProps) {
  const blocks = useMemo(() => (live ? streamBlocks(text) : undefined), [text, live]);
  if (!blocks) return <Markdown text={text} {...rest} />;
  const cls = streamClassName ? `md-stream ${streamClassName}` : 'md-stream';
  return (
    <div className={cls} data-live>
      {blocks.map((b, i) => (
        <StreamBlock key={i} text={b} live {...rest} />
      ))}
    </div>
  );
}
