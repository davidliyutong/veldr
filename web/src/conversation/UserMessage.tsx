// User prompt message bubble with long-prompt collapsing, hover actions, and inline rewind/edit/fork panels.
import { useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { GitFork, Languages, Pencil, RotateCcw, TriangleAlert } from 'lucide-react';
import { t } from '../i18n';
import { Markdown } from '../markdown/Markdown';
import { useConversationAiHooks } from './aiHooks';
import { blocksText, type ContentBlock, type MessageItem } from './model';
import { Blocks, errorText, isShortened, Shortened, TimelineActionsContext, type ItemContext } from './parts';
import { CopyButton } from '../ui/CopyButton';
import { Tooltip } from '../ui/Tooltip';
import { Truncate } from '../ui/Truncate';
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

function newClientId(): string {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `m${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
}

export function UserMessage({ item, ctx }: { item: MessageItem; ctx: ItemContext }) {
  const actions = useContext(TimelineActionsContext);
  const messageActions = useConversationAiHooks((s) => s.messageActions);
  const text = blocksText(item.content);
  const [open, setOpen] = useItemOpen(item.id);
  const [panel, setPanel] = useState<'closed' | 'rewind' | 'edit' | 'rewind-unsupported' | 'fork-lossy'>('closed');
  const [draft, setDraft] = useState('');
  const [restoreFiles, setRestoreFiles] = useState(false);
  const [saving, setSaving] = useState(false);
  const [forking, setForking] = useState(false);
  const [failed, setFailed] = useState<string | undefined>(undefined);
  const editRef = useRef<HTMLTextAreaElement>(null);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);
  const lastRewindNonce = useRef(0);

  const canRewind = item.seq !== undefined && !!actions.rewind;
  const showUnsupportedRewind = !canRewind && item.seq !== undefined && actions.rewindUnsupported;
  const canFork = item.seq !== undefined && !!actions.fork;
  const isLastUserTurn = item.seq !== undefined && item.seq === actions.lastUserSeq;
  const losslessFork = isLastUserTurn ? actions.nativeFork : actions.nativePartialFork;

  useEffect(() => {
    if (panel === 'edit') {
      const el = editRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    } else if (panel === 'rewind' || panel === 'rewind-unsupported' || panel === 'fork-lossy') {
      confirmBtnRef.current?.focus();
    }
  }, [panel]);

  useEffect(() => {
    const req = actions.rewindTarget;
    if (!req || !canRewind || item.seq !== req.seq || req.nonce === lastRewindNonce.current) return;
    lastRewindNonce.current = req.nonce;
    setDraft(text);
    setRestoreFiles(false);
    setFailed(undefined);
    setPanel('rewind');
  }, [actions.rewindTarget, canRewind, item.seq, text]);

  let lines = 1;
  for (let i = text.indexOf('\n'); i >= 0 && lines <= LONG_PROMPT_LINES; i = text.indexOf('\n', i + 1)) lines++;
  const long = text.length > LONG_PROMPT || lines > LONG_PROMPT_LINES;

  const nonTextBlocks = useMemo(() => item.content.filter((b) => b.type !== 'text'), [item.content]);

  const startRewind = () => {
    setDraft(text);
    setRestoreFiles(false);
    setFailed(undefined);
    setPanel('rewind');
  };

  const startEdit = () => {
    setDraft(text);
    setRestoreFiles(false);
    setFailed(undefined);
    setPanel('edit');
  };

  const cancelPanel = () => {
    if (saving || forking) return;
    setPanel('closed');
    setFailed(undefined);
    actions.clearRewindTarget?.();
  };

  const submitRewindOnly = (prefillText: string) => {
    if (saving || item.seq === undefined || !actions.rewind) return;
    setSaving(true);
    setFailed(undefined);
    actions
      .rewind(item.seq, {
        ...(actions.rewindFiles && restoreFiles ? { restoreFiles: true } : {}),
      })
      .then(
        () => {
          setSaving(false);
          setPanel('closed');
          actions.clearRewindTarget?.();
          if (prefillText) actions.prefillComposer?.(prefillText);
        },
        (e: unknown) => {
          setSaving(false);
          setFailed(errorText(e, ctx.agent, 'conversation.commandFailed'));
        },
      );
  };

  const submitEdit = () => {
    if (saving || item.seq === undefined || !actions.rewind) return;
    const trimmed = draft.trim();
    if (!trimmed && !nonTextBlocks.length) return;
    const content: ContentBlock[] = [...nonTextBlocks, ...(trimmed ? [{ type: 'text' as const, text: draft }] : [])];
    setSaving(true);
    setFailed(undefined);
    actions
      .rewind(item.seq, {
        content,
        clientId: newClientId(),
        ...(actions.rewindFiles && restoreFiles ? { restoreFiles: true } : {}),
      })
      .then(
        () => {
          setSaving(false);
          setPanel('closed');
          actions.clearRewindTarget?.();
        },
        (e: unknown) => {
          setSaving(false);
          setFailed(errorText(e, ctx.agent, 'conversation.commandFailed'));
        },
      );
  };

  const onEditKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      cancelPanel();
    } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submitEdit();
    }
  };

  const executeFork = () => {
    if (forking || item.seq === undefined || !actions.fork) return;
    setForking(true);
    Promise.resolve(actions.fork(item.seq)).finally(() => {
      setForking(false);
      setPanel('closed');
    });
  };

  const onForkClick = () => {
    if (forking || item.seq === undefined || !actions.fork) return;
    if (losslessFork) {
      executeFork();
      return;
    }
    setFailed(undefined);
    setPanel('fork-lossy');
  };

  return (
    <div className="conv-item conv-user" data-item={item.id} data-seq={item.seq}>
      {panel === 'rewind-unsupported' ? (
        <div
          className="conv-bubble conv-user-edit"
          data-edit="info"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              cancelPanel();
            }
          }}
        >
          <span className="conv-sr">{t('conversation.you')}: </span>
          {text && (
            <div className="conv-user-text clamped">
              <Markdown text={text} variant="compact" base={ctx.base} onOpenPath={ctx.openFile} className="conv-user-md" />
            </div>
          )}
          <div className="conv-edit-warn" role="note">
            <TriangleAlert aria-hidden />
            <span>{t('conversation.rewind.unsupported', { agent: ctx.agent })}</span>
          </div>
          <div className="conv-edit-actions">
            <button ref={confirmBtnRef} type="button" className="sm" onClick={cancelPanel}>
              <Truncate text={t('conversation.rewind.dismiss')} />
            </button>
          </div>
        </div>
      ) : panel === 'fork-lossy' ? (
        <div
          className="conv-bubble conv-user-edit conv-user-fork-lossy"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              cancelPanel();
            }
          }}
        >
          <span className="conv-sr">{t('conversation.you')}: </span>
          {text && (
            <div className="conv-user-text clamped">
              <Markdown text={text} variant="compact" base={ctx.base} onOpenPath={ctx.openFile} className="conv-user-md" />
            </div>
          )}
          <div className="conv-edit-warn" role="note">
            <TriangleAlert aria-hidden />
            <span>{t('conversation.fork.lossyWarning', { agent: ctx.agent })}</span>
          </div>
          <div className="conv-edit-actions">
            <button ref={confirmBtnRef} type="button" className="primary sm" disabled={forking} onClick={executeFork}>
              <GitFork aria-hidden />
              <Truncate text={t('conversation.fork.lossyConfirm')} />
            </button>
            <button type="button" className="sm" disabled={forking} onClick={cancelPanel}>
              <Truncate text={t('conversation.rewind.cancel')} />
            </button>
          </div>
        </div>
      ) : panel === 'rewind' ? (
        <div
          className="conv-bubble conv-user-edit"
          data-edit="rewind"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              cancelPanel();
            }
          }}
        >
          <span className="conv-sr">{t('conversation.you')}: </span>
          {text && (
            <div className="conv-user-text clamped">
              <Markdown text={text} variant="compact" base={ctx.base} onOpenPath={ctx.openFile} className="conv-user-md" />
            </div>
          )}
          <div className="conv-edit-warn" role="note">
            <TriangleAlert aria-hidden />
            <span>{t('conversation.rewind.warning')}</span>
          </div>
          {actions.rewindFiles && (
            <label className="conv-edit-check">
              <input type="checkbox" checked={restoreFiles} disabled={saving} onChange={(e) => setRestoreFiles(e.target.checked)} />
              <span>{t('conversation.rewind.restoreFiles')}</span>
            </label>
          )}
          {failed && (
            <div className="conv-ask-error" role="alert">
              {failed}
            </div>
          )}
          <div className="conv-edit-actions">
            <button ref={confirmBtnRef} type="button" className="primary sm" disabled={saving} onClick={() => submitRewindOnly(text)}>
              <RotateCcw aria-hidden />
              <Truncate text={t('conversation.rewind.confirm')} />
            </button>
            <button type="button" className="sm" disabled={saving} onClick={startEdit}>
              <Pencil aria-hidden />
              <Truncate text={t('conversation.rewind.edit')} />
            </button>
            <button type="button" className="sm" disabled={saving} onClick={cancelPanel}>
              <Truncate text={t('conversation.rewind.cancel')} />
            </button>
          </div>
        </div>
      ) : panel === 'edit' ? (
        <div className="conv-bubble conv-user-edit">
          <span className="conv-sr">{t('conversation.you')}: </span>
          <textarea
            ref={editRef}
            className="conv-edit-input"
            value={draft}
            rows={Math.min(10, Math.max(2, draft.split('\n').length))}
            disabled={saving}
            aria-label={t('conversation.user.editRewind')}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onEditKeyDown}
          />
          <div className="conv-edit-warn" role="note">
            <TriangleAlert aria-hidden />
            <span>{t('conversation.rewind.warning')}</span>
          </div>
          {actions.rewindFiles && (
            <label className="conv-edit-check">
              <input type="checkbox" checked={restoreFiles} disabled={saving} onChange={(e) => setRestoreFiles(e.target.checked)} />
              <span>{t('conversation.rewind.restoreFiles')}</span>
            </label>
          )}
          {failed && (
            <div className="conv-ask-error" role="alert">
              {failed}
            </div>
          )}
          <div className="conv-edit-actions">
            <button type="button" className="primary sm" disabled={saving || (!draft.trim() && !nonTextBlocks.length)} onClick={submitEdit}>
              <RotateCcw aria-hidden />
              <Truncate text={t('conversation.rewind.submit')} />
            </button>
            <button type="button" className="sm" disabled={saving} onClick={() => submitRewindOnly(draft)}>
              <Truncate text={t('conversation.rewind.only')} />
            </button>
            <button type="button" className="sm" disabled={saving} onClick={cancelPanel}>
              <Truncate text={t('conversation.rewind.cancel')} />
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
                    onClick={() => setPanel('rewind-unsupported')}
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
                    disabled={forking}
                    onClick={onForkClick}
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
