// User prompt message bubble with long-prompt collapsing, hover actions, and inline rewind/edit/fork panels.
import { createContext, useContext, useEffect, useMemo, useRef, useReducer, type KeyboardEvent } from 'react';
import { GitFork, Languages, Pencil, RotateCcw, TriangleAlert } from 'lucide-react';
import { t } from '@workspace/session-i18n';
import { Markdown } from '../markdown/Markdown';
import { useConversationAiHooks } from './aiHooks';
import { blocksText, type MessageItem } from '@workspace/conversation/model';
import { newClientId } from '@workspace/conversation/drafts';
import { showToast } from '@workspace/ui/toast';
import { Blocks, errorText, isShortened, Shortened, TimelineActionsContext, type ItemContext } from './parts';
import { CopyButton } from '@workspace/ui/CopyButton';
import { Tooltip } from '@workspace/ui/Tooltip';
import { Truncate } from '@workspace/ui/Truncate';
import { useItemOpen } from './view/openItems';

/** A user's prompt longer than this (characters or lines) shows its start
 * until it is opened. */
const LONG_PROMPT = 1200;
const LONG_PROMPT_LINES = 14;

function when(at: string | undefined): string | undefined {
  if (!at) return undefined;
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? undefined : d.toLocaleString();
}

type RewindForm = { restoreFiles: boolean } & ({ kind: 'rewind' } | { kind: 'edit'; draft: string });
type Form = RewindForm | { kind: 'fork' };
type Panel =
  { phase: 'closed' | 'info' } | { phase: 'open'; form: Form; error?: string } | { phase: 'pending'; form: Form | { kind: 'direct-fork' } };
type Change =
  { type: 'open'; form: Form } | { type: 'close' | 'info' | 'submit' | 'direct-fork' | 'done' } | { type: 'failed'; error: string };

function transition(panel: Panel, change: Change): Panel {
  if (panel.phase === 'pending') {
    if (change.type === 'done') return { phase: 'closed' };
    if (change.type === 'failed') {
      if (panel.form.kind === 'direct-fork') return { phase: 'closed' };
      return { phase: 'open', form: panel.form, error: change.error };
    }
    return panel;
  }
  switch (change.type) {
    case 'open':
      return { phase: 'open', form: change.form };
    case 'info':
      return { phase: 'info' };
    case 'close':
      return { phase: 'closed' };
    case 'submit':
      return panel.phase === 'open' ? { phase: 'pending', form: panel.form } : panel;
    case 'direct-fork':
      return { phase: 'pending', form: { kind: 'direct-fork' } };
    default:
      return panel;
  }
}

export interface RewindFeedback {
  /** Whether the conversation hosting this message is currently visible to the user. */
  readonly isShown: () => boolean;
  /** Surfaces a rewind/fork failure when the inline panel is no longer visible or mounted. */
  readonly reportError: (error: string) => void;
}

const defaultRewindFeedback: RewindFeedback = {
  isShown: () => true,
  reportError: (error) => {
    showToast(error, 'error');
  },
};

export const RewindFeedbackContext = createContext<RewindFeedback>(defaultRewindFeedback);

export function UserMessage({ item, ctx }: { item: MessageItem; ctx: ItemContext }) {
  const actions = useContext(TimelineActionsContext);
  const feedback = useContext(RewindFeedbackContext);
  const messageActions = useConversationAiHooks((s) => s.messageActions);
  const text = blocksText(item.content);
  const [open, setOpen] = useItemOpen(item.id);
  const [panel, dispatch] = useReducer(transition, { phase: 'closed' });
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const busy = panel.phase === 'pending';
  const form = panel.phase === 'open' || panel.phase === 'pending' ? panel.form : undefined;
  const info = panel.phase === 'info';
  const edit = form?.kind === 'edit';
  const lossy = form?.kind === 'fork';
  const rewind = form?.kind === 'rewind' || edit;
  const editRef = useRef<HTMLTextAreaElement>(null);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);
  const lastRewindNonce = useRef(0);
  const canRewind = item.seq !== undefined && !!actions.rewind;
  const showUnsupportedRewind = !canRewind && item.seq !== undefined && actions.rewindUnsupported;
  const canFork = item.seq !== undefined && !!actions.fork;
  const losslessFork = item.seq === actions.lastUserSeq ? actions.nativeFork : actions.nativePartialFork;

  useEffect(() => {
    if (edit) {
      const el = editRef.current;
      el?.focus();
      el?.setSelectionRange(el.value.length, el.value.length);
    } else if (info || rewind || lossy) confirmBtnRef.current?.focus();
  }, [edit, info, rewind, lossy]);

  const startRewind = () => dispatch({ type: 'open', form: { kind: 'rewind', restoreFiles: false } });
  const startEdit = () => dispatch({ type: 'open', form: { kind: 'edit', draft: text, restoreFiles: false } });
  useEffect(() => {
    const req = actions.rewindTarget;
    if (!req || !canRewind || item.seq !== req.seq || req.nonce === lastRewindNonce.current) return;
    lastRewindNonce.current = req.nonce;
    startRewind();
  }, [actions.rewindTarget, canRewind, item.seq]);

  let lines = 1;
  for (let i = text.indexOf('\n'); i >= 0 && lines <= LONG_PROMPT_LINES; i = text.indexOf('\n', i + 1)) lines++;
  const long = text.length > LONG_PROMPT || lines > LONG_PROMPT_LINES;
  const nonTextBlocks = useMemo(() => item.content.filter((b) => b.type !== 'text'), [item.content]);

  const clearTarget = () => {
    if (actions.rewindTarget?.seq === item.seq) actions.clearRewindTarget?.();
  };
  const cancelPanel = () => {
    if (busy) return;
    dispatch({ type: 'close' });
    if (rewind) clearTarget();
  };

  const submitRewind = async (sendEdit: boolean) => {
    if (busy || !rewind || item.seq === undefined || !actions.rewind) return;
    const draft = edit ? form.draft : text;
    if (sendEdit && (!edit || (!draft.trim() && !nonTextBlocks.length))) return;
    dispatch({ type: 'submit' });
    try {
      await actions.rewind(item.seq, {
        ...(sendEdit
          ? { content: [...nonTextBlocks, ...(draft.trim() ? [{ type: 'text' as const, text: draft }] : [])], clientId: newClientId() }
          : {}),
        ...(actions.rewindFiles && form.restoreFiles ? { restoreFiles: true } : {}),
      });
    } catch (e) {
      const error = errorText(e, ctx.agent, 'conversation.commandFailed');
      if (mountedRef.current) dispatch({ type: 'failed', error });
      if (!mountedRef.current || !feedback.isShown()) feedback.reportError(error);
      return;
    }
    if (mountedRef.current) dispatch({ type: 'done' });
    clearTarget();
    if (!sendEdit && draft) actions.prefillComposer?.(draft);
  };

  const executeFork = async () => {
    if (busy || item.seq === undefined || !actions.fork) return;
    if (!lossy && !losslessFork) return dispatch({ type: 'open', form: { kind: 'fork' } });
    dispatch({ type: lossy ? 'submit' : 'direct-fork' });
    try {
      await actions.fork(item.seq);
      if (mountedRef.current) dispatch({ type: 'done' });
    } catch (e) {
      const error = errorText(e, ctx.agent, 'conversation.commandFailed');
      if (mountedRef.current) dispatch({ type: 'failed', error });
      if (!lossy || !mountedRef.current || !feedback.isShown()) feedback.reportError(error);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      cancelPanel();
    } else if (edit && e.target === editRef.current && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void submitRewind(true);
    }
  };

  return (
    <div className="conv-item conv-user" data-item={item.id} data-seq={item.seq}>
      {info || lossy || rewind ? (
        <div
          className={`conv-bubble conv-user-edit${lossy ? ' conv-user-fork-lossy' : ''}`}
          data-edit={info ? 'info' : form?.kind === 'rewind' ? 'rewind' : undefined}
          onKeyDown={onKeyDown}
        >
          <span className="conv-sr">{t('conversation.you')}: </span>
          {edit ? (
            <textarea
              ref={editRef}
              className="conv-edit-input"
              value={form.draft}
              rows={Math.min(10, Math.max(2, form.draft.split('\n').length))}
              disabled={busy}
              aria-label={t('conversation.user.editRewind')}
              onChange={(e) => dispatch({ type: 'open', form: { ...form, draft: e.target.value } })}
            />
          ) : (
            text && (
              <div className="conv-user-text clamped">
                <Markdown text={text} variant="compact" base={ctx.base} onOpenPath={ctx.openFile} className="conv-user-md" />
              </div>
            )
          )}
          <div className="conv-edit-warn" role="note">
            <TriangleAlert aria-hidden />
            <span>
              {info
                ? t('conversation.rewind.unsupported', { agent: ctx.agent })
                : lossy
                  ? t('conversation.fork.lossyWarning', { agent: ctx.agent })
                  : t('conversation.rewind.warning')}
            </span>
          </div>
          {rewind && actions.rewindFiles && (
            <label className="conv-edit-check">
              <input
                type="checkbox"
                checked={form.restoreFiles}
                disabled={busy}
                onChange={(e) => dispatch({ type: 'open', form: { ...form, restoreFiles: e.target.checked } })}
              />
              <span>{t('conversation.rewind.restoreFiles')}</span>
            </label>
          )}
          {panel.phase === 'open' && panel.error && (
            <div className="conv-ask-error" role="alert">
              {panel.error}
            </div>
          )}
          <div className="conv-edit-actions">
            {lossy && (
              <button ref={confirmBtnRef} type="button" className="primary sm" disabled={busy || !canFork} onClick={executeFork}>
                <GitFork aria-hidden />
                <Truncate text={t('conversation.fork.lossyConfirm')} />
              </button>
            )}
            {rewind && (
              <>
                <button
                  ref={confirmBtnRef}
                  type="button"
                  className="primary sm"
                  disabled={busy || !canRewind || (edit && !form.draft.trim() && !nonTextBlocks.length)}
                  onClick={() => submitRewind(edit)}
                >
                  <RotateCcw aria-hidden />
                  <Truncate text={edit ? t('conversation.rewind.submit') : t('conversation.rewind.confirm')} />
                </button>
                <button type="button" className="sm" disabled={busy || !canRewind} onClick={edit ? () => submitRewind(false) : startEdit}>
                  {!edit && <Pencil aria-hidden />}
                  <Truncate text={edit ? t('conversation.rewind.only') : t('conversation.rewind.edit')} />
                </button>
              </>
            )}
            <button ref={info ? confirmBtnRef : undefined} type="button" className="sm" disabled={busy} onClick={cancelPanel}>
              <Truncate text={info ? t('conversation.rewind.dismiss') : t('conversation.rewind.cancel')} />
            </button>
          </div>
        </div>
      ) : (
        <div className="conv-user-wrap">
          {(canRewind || showUnsupportedRewind || canFork || !!text.trim()) && (
            <div className="conv-user-actions" role="toolbar" aria-label={t('conversation.you')}>
              {text.trim() && <CopyButton text={text} label={t('conversation.copyMessage')} className="conv-user-action" />}
              {text.trim() &&
                messageActions.map((act) => (
                  <Tooltip key={act.id} content={act.label()}>
                    <button
                      type="button"
                      className="conv-user-action"
                      data-act={`ai:${act.id}`}
                      aria-label={act.label()}
                      onClick={(e) => act.onSelect({ text, role: 'user', itemId: item.id }, e.currentTarget)}
                    >
                      <Languages aria-hidden />
                    </button>
                  </Tooltip>
                ))}
              {canRewind && (
                <Tooltip content={t('conversation.user.rewindHint')}>
                  <button
                    type="button"
                    className="conv-user-action"
                    data-act="rewind"
                    aria-label={t('conversation.user.rewind')}
                    disabled={busy}
                    onClick={startRewind}
                  >
                    <RotateCcw aria-hidden />
                  </button>
                </Tooltip>
              )}
              {showUnsupportedRewind && (
                <Tooltip content={t('conversation.user.rewindUnsupportedHint', { agent: ctx.agent })}>
                  <button
                    type="button"
                    className="conv-user-action is-unsupported"
                    aria-disabled="true"
                    aria-label={t('conversation.user.rewindUnsupported', { agent: ctx.agent })}
                    disabled={busy}
                    onClick={() => dispatch({ type: 'info' })}
                  >
                    <RotateCcw aria-hidden />
                  </button>
                </Tooltip>
              )}
              {canRewind && (
                <Tooltip content={t('conversation.user.editRewindHint')}>
                  <button
                    type="button"
                    className="conv-user-action"
                    data-act="edit"
                    aria-label={t('conversation.user.editRewind')}
                    disabled={busy}
                    onClick={startEdit}
                  >
                    <Pencil aria-hidden />
                  </button>
                </Tooltip>
              )}
              {canFork && (
                <Tooltip
                  content={
                    losslessFork ? t('conversation.user.forkHereHint') : t('conversation.user.forkHereLossyHint', { agent: ctx.agent })
                  }
                >
                  <button
                    type="button"
                    className="conv-user-action"
                    data-act="fork"
                    data-lossy={!losslessFork || undefined}
                    aria-label={t('conversation.user.forkHere')}
                    disabled={busy}
                    onClick={executeFork}
                  >
                    <GitFork aria-hidden />
                  </button>
                </Tooltip>
              )}
            </div>
          )}
          <div className="conv-bubble" data-tip={when(item.at)}>
            <span className="conv-sr">{t('conversation.you')}: </span>
            {text && (
              <div className={long && !open ? 'conv-user-text clamped' : 'conv-user-text'}>
                <Markdown text={text} variant="compact" base={ctx.base} onOpenPath={ctx.openFile} className="conv-user-md" />
              </div>
            )}
            <Blocks blocks={item.content} ctx={ctx} />
            {item.content.some(isShortened) && <Shortened />}
            {long && (
              <button type="button" className="conv-link" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
                {open ? t('conversation.showLess') : t('conversation.showMore')}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
