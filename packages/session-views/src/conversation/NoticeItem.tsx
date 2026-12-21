// Conversation notice separator items (compacted, command output, errors, untrusted folder trust toggle, handoffs).
import { useState } from 'react';
import { SquareSlash } from 'lucide-react';
import { hasMessage, t } from '@workspace/session-i18n';
import { Tooltip } from '@workspace/ui/Tooltip';
import { plainOutput } from './format';
import { conversationHost } from './host';
import { agentKind } from '@workspace/client-core/agents';
import { asText, CHAT_NOTICES, NOTICES, STOPPED, type NoticeItem } from '@workspace/conversation/model';
import { errorText, type ItemContext } from './parts';
import { useItemOpen } from './view/openItems';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => asText(v)?.trim() || undefined;

/** Where the folder of a notice that it is not trusted is: trusted from
 * the notice (and not taken back since), a request under way, and why the
 * last one failed. */
interface Trusting {
  trusted: boolean;
  busy?: boolean;
  failed?: string;
}

export function Notice({ item, ctx }: { item: NoticeItem; ctx: ItemContext }) {
  const [open, setOpen] = useItemOpen(item.id);
  const [trusting, setTrusting] = useState<Trusting>({ trusted: false });
  const p = isObject(item.params) ? item.params : {};
  let text: string;
  let error = false;
  let untrusted = false;
  let command: string | undefined;
  let output: string | undefined;
  let sourceChat: { id: string; kind?: string } | undefined;
  switch (item.method) {
    case NOTICES.branchChanged:
      text = t('conversation.notice.branchChanged');
      break;
    case NOTICES.unsupportedVersion:
      text = t('conversation.notice.unsupportedVersion');
      break;
    case NOTICES.branchSummary:
      text = t('conversation.notice.branchSummary');
      output = str(p.text);
      break;
    case NOTICES.compacted:
      text = t('conversation.notice.compacted');
      break;
    case NOTICES.skipped:
      text = t('conversation.notice.skipped');
      break;
    case NOTICES.model: {
      const model = str(p.model);
      text = model ? t('conversation.notice.model', { model }) : t('conversation.notice.modelUnknown');
      break;
    }
    case NOTICES.error: {
      const message = str(p.message) ?? str(p.text) ?? str(p.error);
      if (p.willRetry === true)
        text = message ? t('conversation.notice.retrying', { message }) : t('conversation.notice.retryingNoMessage');
      else {
        error = true;
        text = message ?? t('conversation.notice.error');
      }
      break;
    }
    case CHAT_NOTICES.handedOff:
      text = t('conversation.notice.handedOff');
      break;
    case CHAT_NOTICES.imported:
      text = t(p.lossy === true ? 'conversation.notice.importedLossy' : 'conversation.notice.imported');
      break;
    case CHAT_NOTICES.restarted: {
      const mode = str(p.mode);
      const key = `vocab.chat.mode.${mode ?? ''}`;
      text = mode ? t('conversation.notice.restartedFor', { mode: hasMessage(key) ? t(key) : mode }) : t('conversation.notice.restarted');
      break;
    }
    case CHAT_NOTICES.untrustedFolder:
      untrusted = true;
      text = trusting.trusted ? t('conversation.notice.trusted') : t('conversation.notice.untrustedFolder');
      break;
    case CHAT_NOTICES.fullAccessOff:
      text = t('conversation.notice.fullAccessOff');
      break;
    case CHAT_NOTICES.forked: {
      text = t(p.native === false ? 'conversation.notice.forkedLossy' : 'conversation.notice.forked');
      // A fork names the chat it came from: a link to it, as a switch's.
      const fromChat = str(p.fromChat);
      if (fromChat) sourceChat = { id: fromChat };
      break;
    }
    case CHAT_NOTICES.switched: {
      const fromKind = str(p.fromKind);
      const fromChat = str(p.fromChat);
      if (fromChat) sourceChat = { id: fromChat, kind: fromKind };
      const fromAgent = fromKind ? (agentKind(fromKind)?.title ?? fromKind) : undefined;
      const total = typeof p.totalTurns === 'number' && p.totalTurns > 0 ? Math.trunc(p.totalTurns) : undefined;
      const kept = typeof p.keptTurns === 'number' && p.keptTurns >= 0 ? Math.trunc(p.keptTurns) : undefined;
      const omitted = typeof p.omittedTurns === 'number' && p.omittedTurns >= 0 ? Math.trunc(p.omittedTurns) : 0;
      const est = typeof p.estimatedTokens === 'number' && p.estimatedTokens > 0 ? Math.trunc(p.estimatedTokens) : undefined;
      const native = p.injection === 'native_history';
      if (fromAgent && total !== undefined && kept !== undefined && est !== undefined) {
        const tokens = est >= 1000 ? `${(est / 1000).toFixed(1)}k` : String(est);
        text =
          omitted > 0
            ? t(native ? 'conversation.notice.switchedBudgetedNative' : 'conversation.notice.switchedBudgeted', {
                agent: fromAgent,
                kept,
                total,
                omitted,
                tokens,
              })
            : t(native ? 'conversation.notice.switchedFullNative' : 'conversation.notice.switchedFull', {
                agent: fromAgent,
                kept,
                tokens,
              });
      } else {
        text = fromAgent ? t('conversation.notice.switchedFrom', { agent: fromAgent }) : t('conversation.notice.switched');
      }
      break;
    }
    case CHAT_NOTICES.rewound:
      text = t(p.restoreFiles === true || p.restoredFiles === true ? 'conversation.notice.rewoundFiles' : 'conversation.notice.rewound');
      break;
    case NOTICES.command: {
      const name = str(p.name);
      command = name ? (name.startsWith('/') ? name : `/${name}`) : undefined;
      if (command && str(p.args)) command += ` ${str(p.args)}`;
      output = str(p.output);
      text = command ?? t('conversation.notice.command');
      break;
    }
    case STOPPED: {
      const key = `conversation.notice.stopped.${asText(p.stopReason) ?? ''}`;
      text = hasMessage(key) ? t(key) : t('conversation.notice.stopped.cancelled');
      break;
    }
    default:
      text = item.method;
  }
  return (
    <div className={error ? 'conv-item conv-notice error' : 'conv-item conv-notice'} data-item={item.id}>
      <div className="conv-notice-line">
        {command && <SquareSlash aria-hidden />}
        <span className={command ? 'conv-notice-text mono' : 'conv-notice-text'} data-tip={text} data-tip-cut="">
          {text}
        </span>
        {output && (
          <button type="button" className="conv-link" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            {t('conversation.notice.output')}
          </button>
        )}
        {sourceChat && ctx.openChat && (
          <button type="button" className="conv-link" onClick={() => ctx.openChat?.(sourceChat!.id, sourceChat!.kind)}>
            {t('conversation.notice.openSourceChat')}
          </button>
        )}
        {item.method === CHAT_NOTICES.fullAccessOff && conversationHost.openSettings && ctx.base?.m && (
          <button
            type="button"
            className="conv-link"
            onClick={() => conversationHost.openSettings?.({ page: 'chat', machine: ctx.base!.m, row: 'chat.allowFullAccess' })}
          >
            {t('conversation.notice.openSettings')}
          </button>
        )}
        {untrusted && <TrustButton cwd={str(p.cwd) ?? ''} ctx={ctx} trusting={trusting} set={setTrusting} />}
      </div>
      {untrusted && trusting.failed && (
        <div className="conv-notice-failed" role="alert">
          {trusting.failed}
        </div>
      )}
      {open && output && <pre className="conv-pre conv-term">{plainOutput(output)}</pre>}
    </div>
  );
}

/** The action of a notice that the folder is not trusted: trust it, or,
 * once trusted from the notice, take that back (the source's trust and
 * untrust); the other one follows when it is done. */
function TrustButton({ cwd, ctx, trusting, set }: { cwd: string; ctx: ItemContext; trusting: Trusting; set: (t: Trusting) => void }) {
  const trusted = trusting.trusted;
  const ask = trusted ? ctx.untrust : ctx.trust;
  if (!ask) return null;
  return (
    <Tooltip content={t(trusted ? 'conversation.notice.untrustHint' : 'conversation.notice.trustHint', { cwd })}>
      <button
        type="button"
        className="conv-link"
        disabled={!!trusting.busy}
        onClick={() => {
          set({ trusted, busy: true });
          ask().then(
            () => set({ trusted: !trusted }),
            (e: unknown) =>
              set({
                trusted,
                failed: errorText(e, ctx.agent, trusted ? 'conversation.notice.untrustFailed' : 'conversation.notice.trustFailed'),
              }),
          );
        }}
      >
        {t(trusted ? 'conversation.notice.untrust' : 'conversation.notice.trust')}
      </button>
    </Tooltip>
  );
}
