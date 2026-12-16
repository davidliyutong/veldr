// A result of Explain or Translate pinned as a pane (the result card's Pin as
// Pane): the text as the card showed it (Markdown, or the text as it is),
// Copy in the pane's header, and which provider and model wrote it under
// it. The result is kept by this browser (pinned.ts); a pane whose result
// this browser does not have (pinned in another) says so.
import { useMemo } from 'react';
import { Copy } from 'lucide-react';
import { t } from '@host/i18n';
import { Markdown } from '@workspace/session-views/markdown/Markdown';
import { selectScope } from '@workspace/session-views/selectionScope';
import { copyWithFeedback, EmptyState, usePaneHeader } from '@workspace/ui';
import type { PaneViewDef, PaneViewProps } from '@host/contributions';
import { sourceLabel } from './api';
import { pinnedResult } from './pinned';
import { RESULT_ICON, resultIconFor, resultTitle } from './resultView';

export function ResultPane({ m, view }: PaneViewProps) {
  const pinned = useMemo(() => pinnedResult(m, view.id), [m, view.id]);
  const text = pinned?.result ?? '';
  usePaneHeader({
    actions: pinned ? [{ id: 'copy', label: t('ui.copy'), icon: Copy, priority: 10, onPress: () => void copyWithFeedback(text) }] : [],
  });
  if (!pinned) return <EmptyState>{t('ai.result.notHere')}</EmptyState>;
  const source = sourceLabel(pinned.provider ?? '', pinned.model ?? '');
  return (
    <div className="ai-result-pane" data-ai-result-pane="">
      <div className="ai-result-pane-body" {...selectScope}>
        {pinned.markdown ? (
          <Markdown text={text} variant="compact" className="ai-overlay-md" />
        ) : (
          <pre className="ai-overlay-plain">{text}</pre>
        )}
      </div>
      {source && <div className="ai-result-pane-foot muted small">{t('ai.generatedBy', { source })}</div>}
    </div>
  );
}

export const resultPaneView: PaneViewDef = {
  icon: RESULT_ICON,
  iconFor: (_m, view) => resultIconFor(view),
  title: (_m, view) => resultTitle(view),
  component: ResultPane,
};
