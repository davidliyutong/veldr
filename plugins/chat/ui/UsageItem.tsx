// The status bar's item of the chat in the focused pane (chat.usage): what
// its session cost so far and the share of the context window in use, as the
// chat states them (source.ts). Rate-limit windows live in the AI Usage
// plugin's own status bar item instead. Nothing shows while the focused pane
// is no chat or its chat told neither. Its hover card (the kit's) says the
// same in full; with the AI Usage plugin on, a click and the card's Pin as
// Panel show its panel, else a click pins the card.
import { showPanel } from '@host/panelPanes';
import { togglePanel } from '@host/panelToggle';
import { contextPercent, formatCost, formatTokens } from '@workspace/session-views/conversation/format';
import { locale, t } from '@host/i18n';
import { useStore } from '@host/windowState';
import { useTerms } from '@host/terminals';
import * as L from '@host/layout';
import { HoverCard } from '@workspace/ui';
import { usePluginOn } from '@host/registry';
import { agentName, kindIcon } from './ops';
import { liveKey, useChats } from './state';
import { CHAT_PLUGIN, CHAT_VIEW, chatRef } from './view';

/** The chat of the focused pane of the machine shown: its machine, id and
 * the agent's kind. */
function useFocusedChat(): { m: string; chat: string; kind?: string } | undefined {
  const m = useStore((s) => s.machineId);
  const view = useTerms((s) => {
    const layout = m ? s.machines[m]?.layout : undefined;
    const pane = layout ? L.focusedPane(layout) : undefined;
    const leaf = layout && pane ? L.findLeaf(layout, pane) : null;
    return leaf && L.isPluginLeaf(leaf) && leaf.view.plugin === CHAT_PLUGIN && leaf.view.kind === CHAT_VIEW ? leaf.view : undefined;
  });
  const ref = view ? chatRef(view) : undefined;
  const stated = useChats((s) => (m && ref?.chat ? s.states[m]?.[ref.chat]?.kind : undefined));
  return m && ref?.chat ? { m, chat: ref.chat, kind: ref.agent ?? stated } : undefined;
}

export function ChatUsageItem() {
  const focused = useFocusedChat();
  const usage = useChats((s) => (focused ? s.live[liveKey(focused.m, focused.chat)]?.usage : undefined));
  const usageOn = usePluginOn('usage');
  const pricingOn = usePluginOn('pricing');
  if (!focused || !usage) return null;
  const cost = pricingOn && usage.cost ? formatCost(usage.cost, locale) : undefined;
  const pct = contextPercent(usage);
  const tokenPart =
    pct !== undefined
      ? t('chat.usage.context', { pct: Math.round(pct) })
      : usage.used > 0
        ? t('conversation.usage.tokens', { n: formatTokens(usage.used) })
        : undefined;
  if (cost === undefined && tokenPart === undefined) return null;
  const parts = [cost, tokenPart].filter((x): x is string => !!x);
  const cardCost = cost ?? t('chat.usage.costUnknown');
  const agent = agentName(focused.kind);
  const Icon = focused.kind ? kindIcon(focused.kind) : undefined;
  const label = t('chat.usage.label', { agent, usage: parts.join(', ') });
  const context =
    pct !== undefined
      ? usage.size > 0
        ? t('chat.usage.contextOf', { used: formatTokens(usage.used), size: formatTokens(usage.size), pct: Math.round(pct) })
        : t('chat.usage.context', { pct: Math.round(pct) })
      : usage.used > 0
        ? t('conversation.usage.tokens', { n: formatTokens(usage.used) })
        : undefined;
  return (
    <HoverCard
      label={t('chat.usage.title')}
      title={
        <span className="chat-usage-title">
          {Icon && <Icon />}
          <span className="ellipsis">{agent}</span>
        </span>
      }
      placement="top end"
      onPinAsPanel={usageOn ? () => showPanel('usage') : undefined}
      content={
        <dl className="chat-usage-facts" data-chat-usage-card="">
          <dt>{t('chat.usage.cost')}</dt>
          <dd>{cardCost}</dd>
          {context !== undefined && (
            <>
              <dt>{t('chat.usage.contextWindow')}</dt>
              <dd>{context}</dd>
            </>
          )}
        </dl>
      }
    >
      <button
        type="button"
        className="status-command chat-usage-item"
        aria-label={label}
        onClick={usageOn ? () => togglePanel('usage') : undefined}
      >
        {Icon && <Icon />}
        {parts.map((p, i) => (
          <span key={i} data-usage-part="">
            {p}
          </span>
        ))}
      </button>
    </HoverCard>
  );
}
