import { useMemo, type ComponentProps } from 'react';
import type { EditorPreview } from '@host/preview';
import { Markdown } from '@workspace/session-views/markdown/Markdown';

export default function MarkdownDocument({ machine, directory, text, onOpenPath }: ComponentProps<EditorPreview['Body']>) {
  const base = useMemo(() => ({ m: machine, dir: directory }), [machine, directory]);
  return <Markdown text={text} variant="document" base={base} onOpenPath={onOpenPath} />;
}
