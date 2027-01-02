// Streaming-friendly wrapper around the unified Markdown component: while
// `live` is true, splits text incrementally into independent blocks
// (streaming.ts) so each arriving increment re-renders only the trailing block,
// settled prefix blocks immediately populate/hit parseCache & highlightCache,
// and open fenced code blocks fast-path straight to `<CodeBlock>`. Once
// streaming finishes (`live: true -> false`), keeps the exact wrapper and
// `<StreamBlock>` children mounted (toggling `.md-stream` -> `.md-settled` with
// zero DOM unmount / Shiki / Mermaid remount) unless the message contains
// cross-block reference-link or footnote definitions, in which case it
// transitions to whole-document `<Markdown>` via `startTransition`.

import { memo, startTransition, useEffect, useMemo, useRef, useState } from 'react';
import { CodeBlock } from './CodeBlock';
import { Markdown, type MarkdownProps } from './Markdown';
import { sameMarkdownBodyProps } from './MarkdownBody';
import { parseOpenFencedCode, streamBlocksIncremental, type StreamBlocksState } from './streaming';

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
            live={props.live}
          />
        </div>
      );
    }
    return <Markdown {...props} />;
  },
  (a, b) => a.className === b.className && sameMarkdownBodyProps(a, b),
);

export function StreamMarkdown({ text, live, streamClassName, ...rest }: StreamMarkdownProps) {
  'use no memo';
  const isLive = Boolean(live);
  const wasLiveRef = useRef(isLive);
  const blocksStateRef = useRef<StreamBlocksState | undefined>(undefined);
  const [collapsedForText, setCollapsedForText] = useState<string | undefined>(undefined);

  if (isLive) {
    wasLiveRef.current = true;
  } else if (wasLiveRef.current && blocksStateRef.current && !text.startsWith(blocksStateRef.current.text)) {
    wasLiveRef.current = false;
    blocksStateRef.current = undefined;
  }

  const collapseWhole = !isLive && collapsedForText === text;
  if (collapseWhole) {
    wasLiveRef.current = false;
    blocksStateRef.current = undefined;
  }

  const shouldSplit = isLive || (wasLiveRef.current && !collapseWhole);
  const state = useMemo(() => {
    if (!shouldSplit) return undefined;
    const next = streamBlocksIncremental(text, blocksStateRef.current);
    blocksStateRef.current = next;
    return next;
  }, [shouldSplit, text]);

  useEffect(() => {
    if (isLive) {
      if (collapsedForText !== undefined) setCollapsedForText(undefined);
      return;
    }
    if (wasLiveRef.current && state?.hasCrossBlock && !collapseWhole) {
      startTransition(() => {
        setCollapsedForText(text);
      });
    }
  }, [isLive, state?.hasCrossBlock, collapseWhole, collapsedForText, text]);

  if (!state) return <Markdown text={text} {...rest} />;

  const baseCls = isLive ? 'md-stream' : 'md-settled';
  const cls = streamClassName ? `${baseCls} ${streamClassName}` : baseCls;
  const lastIdx = state.blocks.length - 1;
  return (
    <div className={cls} data-live={isLive ? '' : undefined}>
      {state.blocks.map((b, i) => (
        <StreamBlock key={i} text={b} live={isLive && i === lastIdx} {...rest} />
      ))}
    </div>
  );
}
