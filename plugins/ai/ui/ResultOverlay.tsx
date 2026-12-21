import { useWindow } from '@workspace/ui/window';
// The floating card of Quick Explain and Translate results, drawn over the
// page (a portal to the body, opaque under window materials) beside what
// it is about: below the selection's end in an editor or a chat message's
// action, above it when there is no room below and more above, else at the
// bottom right of the workspace (anchoredFloat.ts). It is a float of the
// overlay stack (escape.ts): Escape closes it wherever the keyboard is, and
// closed with the keyboard in it, the keyboard goes back to the selection's
// place. Explanations, chat translations and Markdown files read as
// Markdown, other translations from a file as the text they are; the target
// language is a dropdown (languages grow; any other is taken by its tag),
// which translates again. Its body is a selection scope (selectionScope.ts):
// select-all and drags select only the result. Its head: Copy, Regenerate
// (the same request asked again), Hand to Agent (the result, as selected
// text, into an agent's composer: the command agent.handTo), Pin as Pane
// (the result moves into a pane beside the work and stays there,
// pinned.ts), Close; Cancel while it runs;
// its foot names the provider (by its name in the registry) and the model
// that answered. It plays its exit, then leaves the page.
import { useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { Languages, MessageSquareShare, RefreshCw, Sparkles, SquareArrowOutUpLeft, X } from 'lucide-react';
import { actions } from '@host/workspace';
import { t } from '@host/i18n';
import { useStore } from '@host/windowState';
import * as L from '@host/layout';
import { CopyButton, IconButton, MenuButton, Presence, Spinner, Tooltip } from '@workspace/ui';
import { commandItem } from '@host/commands';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { Markdown } from '@workspace/session-views/markdown/Markdown';
import { useAnchoredFloat, workspaceRect, type FloatSpot } from '@host/float';
import { selectScope } from '@workspace/session-views/selectionScope';
import { useAiFloat } from './escape';
import { LanguagePicker } from './LanguagePicker';
import { AI_PLUGIN, keepPinned, RESULT_VIEW } from './pinned';
import { resultIsMarkdown, useAi, type OverlayState } from './state';
import { fixedInSettings, openTaskSettings, sourceLabel } from './api';

export function ResultOverlay() {
  const document = useWindow()?.document;

  const overlay = useAi((s) => s.overlay);
  if (typeof document === 'undefined') return null;
  return <Presence value={overlay}>{(o) => <ResultCard overlay={o} />}</Presence>;
}

/** Moves the result into a pane of the machine shown, beside the focused
 * pane, and closes the card; false when no machine is shown. */
export function pinResult(overlay: OverlayState): boolean {
  const m = useStore.getState().machineId;
  if (!m || overlay.status !== 'ready' || !overlay.result) return false;
  const id = L.newId();
  const lang = overlay.task === 'translate' ? overlay.targetLanguage : undefined;
  const kept = keepPinned(m, id, {
    task: overlay.task,
    ...(lang ? { lang } : {}),
    result: overlay.result,
    markdown: resultIsMarkdown(overlay),
    provider: overlay.provider,
    model: overlay.model,
    at: Date.now(),
  });
  if (!kept) {
    useStore.getState().toast(t('ai.error.io'), undefined, undefined, 'error');
    return false;
  }
  useAi.getState().closeOverlay();
  void actions.openView(m, { plugin: AI_PLUGIN, kind: RESULT_VIEW, task: overlay.task, ...(lang ? { lang } : {}) }, { id });
  return true;
}

/** The agents to hand the result to, as Hand to Agent offers them for
 * selected text (the command's submenu); its reason when it cannot. */
function handEntries(result: string, m: string | undefined): MenuEntry[] {
  const item = commandItem('agent.handTo', [{ kind: 'textSelection', m: m ?? '', text: result }]);
  return item.submenu ?? [{ label: item.label, disabled: true, ...(item.disabledReason ? { disabledReason: item.disabledReason } : {}) }];
}

function renderOverlayBody(overlay: OverlayState, plain: boolean) {
  switch (overlay.status) {
    case 'running':
      return (
        <div className="ai-overlay-status muted">
          <Spinner /> {t('ai.running')}
        </div>
      );
    case 'cancelled':
      return <div className="ai-overlay-status muted">{t('ai.cancelled')}</div>;
    case 'error':
      return (
        <div className="ai-overlay-error" role="alert">
          {overlay.error}
          {fixedInSettings(overlay.errorCode) && (
            <button type="button" className="sm" onClick={() => openTaskSettings(overlay.task)}>
              {t('ai.setup')}
            </button>
          )}
        </div>
      );
    case 'ready':
      if (!overlay.result) return null;
      return plain ? (
        <pre className="ai-overlay-plain">{overlay.result}</pre>
      ) : (
        <Markdown text={overlay.result} variant="compact" className="ai-overlay-md" />
      );
  }
}

function ResultCard({ overlay }: { overlay: OverlayState }) {
  const document = useWindow()?.document;

  const setTranslateLanguage = useAi((s) => s.setTranslateLanguage);
  const cancelOverlay = useAi((s) => s.cancelOverlay);
  const closeOverlay = useAi((s) => s.closeOverlay);
  const regenerate = useAi((s) => s.regenerateOverlay);
  const machine = useStore((s) => s.machineId);
  const anchor = overlay.anchor;
  const card = useAiFloat<HTMLDivElement>(true, closeOverlay);

  const watch = useMemo(() => (anchor?.watch ? (changed: () => void) => anchor.watch!(changed) : undefined), [anchor]);
  const float = useAnchoredFloat(
    (): FloatSpot => {
      const rect = anchor?.rect();
      if (rect) return { rect, side: 'below', align: anchor?.align ?? 'start' };
      return { rect: workspaceRect(), side: 'inside-bottom', align: 'end' };
    },
    { watch },
  );
  const floatRef = float.ref;
  const cardRef = card.ref;
  const setRoot = useCallback(
    (el: HTMLDivElement | null) => {
      floatRef(el);
      cardRef(el);
    },
    [floatRef, cardRef],
  );

  const title = t(overlay.task === 'explain' ? 'ai.explain.title' : 'ai.translate.title');
  const plain = !resultIsMarkdown(overlay);
  const isRunning = overlay.status === 'running';
  const readyResult = overlay.status === 'ready' && overlay.result ? overlay.result : undefined;
  const source = overlay.status === 'ready' ? sourceLabel(overlay.provider, overlay.model, overlay.fallback) : '';

  // A portal whose React parent is the status bar: a right click in it
  // stays here (the browser's menu: copy the result), never the bar's menu.
  return createPortal(
    <div
      ref={setRoot}
      className="ai-result"
      data-float=""
      {...card.props}
      style={float.style}
      role="dialog"
      aria-modal="false"
      aria-label={title}
      data-placement={float.placement?.side}
      onContextMenu={(e) => e.stopPropagation()}
    >
      <div className="ai-overlay">
        <div className="ai-overlay-head">
          <span className="ai-overlay-title">
            {overlay.task === 'explain' ? <Sparkles aria-hidden /> : <Languages aria-hidden />}
            <span className="ellipsis">{title}</span>
          </span>
          {overlay.task === 'translate' && (
            <LanguagePicker
              value={overlay.targetLanguage}
              onChange={setTranslateLanguage}
              className="sm"
              aria-label={t('ai.translate.targetLanguage')}
            />
          )}
          <span className="spacer" />
          {readyResult && <CopyButton text={readyResult} data-ai-result-action="copy" />}
          <IconButton
            icon={RefreshCw}
            label={t('ai.result.regenerate')}
            disabledReason={isRunning ? 'running' : undefined}
            onPress={() => regenerate()}
            data-ai-result-action="regenerate"
          />
          {readyResult && (
            <MenuButton
              icon={MessageSquareShare}
              label={t('ai.result.handToAgent')}
              entries={() => handEntries(readyResult, machine)}
              data-ai-result-action="hand"
            />
          )}
          {readyResult && (
            <IconButton
              icon={SquareArrowOutUpLeft}
              label={t('ai.result.pinAsPane')}
              disabledReason={machine ? undefined : { text: t('ai.result.noMachine') }}
              onPress={() => void pinResult(overlay)}
              data-ai-result-action="pin"
            />
          )}
          <IconButton icon={X} label={t('ai.close')} onPress={closeOverlay} data-ai-result-action="close" />
        </div>
        <div className="ai-overlay-body" {...selectScope}>
          {renderOverlayBody(overlay, plain)}
        </div>
        {(isRunning || source) && (
          <div className="ai-overlay-foot">
            <Tooltip content={source ? t('ai.generatedBy', { source }) : undefined}>
              <span className="muted small ellipsis">{source}</span>
            </Tooltip>
            <span className="spacer" />
            {isRunning && (
              <button type="button" className="ghost sm" onClick={cancelOverlay}>
                {t('ai.cancel')}
              </button>
            )}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
