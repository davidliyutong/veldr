import { useMemo, type ComponentProps } from 'react';
import type { EditorPreview } from '@host/preview';
import { useStore } from '@host/windowState';
import { Markdown } from '@workspace/session-views/markdown/Markdown';

export default function MarkdownDocument({ machine, directory, text, onOpenPath }: ComponentProps<EditorPreview['Body']>) {
  const home = useStore((s) => s.machines[machine]?.info?.home);
  const base = useMemo(() => ({ m: machine, dir: directory, home }), [machine, directory, home]);
  return <Markdown text={text} variant="document" base={base} onOpenPath={onOpenPath} />;
}
