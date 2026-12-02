// The floating card of Quick Explain and Translate results, drawn over the
// page (a portal to the body, opaque under window materials) beside what
// it is about: below the selection's end in an editor or a chat message's
// action, else at the bottom right of the workspace. Explanations, chat
// translations and Markdown files read as Markdown, other translations
// from a file as the text they are; the target language is chosen from a
// searchable list, which translates again. Its body is a selection scope
// (selectionScope.ts): select-all and drags select only the result. Copy,
// Cancel while it runs, Close (Escape); its foot names the provider (by its
// name in the registry) and the model that answered.
import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, Languages, LoaderCircle, Sparkles, X } from 'lucide-react';
import { t } from '../../i18n';
import { Markdown } from '../../markdown/Markdown';
import { useAnchoredFloat, workspaceRect, type FloatSpot } from '../../components/anchoredFloat';
import { selectScope } from '../../selectionScope';
import { useEscapeLayer } from './escape';
import { LanguagePicker } from './LanguagePicker';
import { resultIsMarkdown, useAi } from './state';
import { fixedInSettings, openTaskSettings, sourceLabel } from './api';

export function ResultOverlay() {
  const overlay = useAi((s) => s.overlay);
  const setTranslateLanguage = useAi((s) => s.setTranslateLanguage);
  const cancelOverlay = useAi((s) => s.cancelOverlay);
  const closeOverlay = useAi((s) => s.closeOverlay);
  const [copied, setCopied] = useState(false);
  const open = !!overlay?.open;
  const anchor = overlay?.anchor;

  useEffect(() => {
    setCopied(false);
  }, [overlay?.result, overlay?.open]);

  useEscapeLayer(open, closeOverlay);

  const watch = useMemo(() => (anchor?.watch ? (changed: () => void) => anchor.watch!(changed) : undefined), [anchor]);
  const float = useAnchoredFloat(
    (): FloatSpot => {
      const rect = anchor?.rect();
      if (rect) return { rect, side: 'below', align: anchor?.align ?? 'start' };
      return { rect: workspaceRect(), side: 'inside-bottom', align: 'end' };
    },
    { enabled: open, watch },
  );

  if (!overlay?.open || typeof document === 'undefined') return null;

  const copy = () => {
    if (!overlay.result) return;
    void navigator.clipboard?.writeText(overlay.result).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  const title = t(overlay.task === 'explain' ? 'ai.explain.title' : 'ai.translate.title');
  const plain = !resultIsMarkdown(overlay);
  const source = sourceLabel(overlay.provider, overlay.model);

  // A portal whose React parent is the status bar: a right click in it
  // stays here (the browser's menu: copy the result), never the bar's menu.
  return createPortal(
    <div
      ref={float.ref}
      className="ai-result"
      data-float=""
      style={float.style}
      role="dialog"
      aria-modal="false"
      aria-label={title}
      onContextMenu={(e) => e.stopPropagation()}
    >
      <div className="ai-overlay">
        <div className="ai-overlay-head">
          <span className="ai-overlay-title">
            {overlay.task === 'explain' ? <Sparkles aria-hidden /> : <Languages aria-hidden />}
            <span>{title}</span>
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
          {overlay.result && (
            <button type="button" className="ghost sm" onClick={copy}>
              {copied ? <Check /> : <Copy />} {t(copied ? 'ai.copied' : 'ai.copy')}
            </button>
          )}
          <button type="button" className="ghost sm icon" title={t('ai.close')} aria-label={t('ai.close')} onClick={closeOverlay}>
            <X />
          </button>
        </div>
        <div className="ai-overlay-body" {...selectScope}>
          {overlay.loading && (
            <div className="ai-overlay-status muted">
              <LoaderCircle className="spin" aria-hidden /> {t('ai.running')}
            </div>
          )}
          {!overlay.loading && overlay.cancelled && !overlay.result && !overlay.error && (
            <div className="ai-overlay-status muted">{t('ai.cancelled')}</div>
          )}
          {overlay.error && (
            <div className="ai-overlay-error" role="alert">
              {overlay.error}
              {fixedInSettings(overlay.errorCode) && (
                <button type="button" className="sm ai-overlay-setup" onClick={() => openTaskSettings(overlay.task)}>
                  {t('ai.setup')}
                </button>
              )}
            </div>
          )}
          {overlay.result &&
            (plain ? (
              <pre className="ai-overlay-plain">{overlay.result}</pre>
            ) : (
              <Markdown text={overlay.result} variant="compact" className="ai-overlay-md" />
            ))}
        </div>
        {(overlay.loading || source) && (
          <div className="ai-overlay-foot">
            <span className="muted small ellipsis" title={source ? t('ai.generatedBy', { source }) : undefined}>
              {source}
            </span>
            <span className="spacer" />
            {overlay.loading && (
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
