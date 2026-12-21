// The session's context usage as a ring under the composer, whose card (the
// kit's HoverCard: the pointer's rest opens it, a press pins it, the way to
// it is kept, Escape and a press outside close it) says the context used,
// the session's cost and, where the agent can, compacts the context:
// at once by default, or after the user's focus instructions when
// chat.compactOptions is on (the card pinned, its field takes the keyboard).
// Quota and rate-limit windows are the AI Usage plugin's status bar item's.
import { useState } from 'react';
import { locale, t } from '@workspace/session-i18n';
import { HoverCard, type HoverCardState } from '@workspace/ui/HoverCard';
import { Spinner } from '@workspace/ui/Spinner';
import { Tooltip } from '@workspace/ui/Tooltip';
import { contextPercent, formatCost, formatTokens } from '../format';
import type { Usage } from '@workspace/conversation/model';

export interface UsageLineProps {
  usage: Usage;
  /** Whether the agent supports manual compaction. */
  canCompact?: boolean;
  /** Whether manual compaction can run right now. */
  compactReady?: boolean;
  /** Why compaction is unavailable now. */
  compactDisabledReason?: string;
  /** True while compaction is running. */
  compacting?: boolean;
  /** Show focus-instructions input and confirmation before compacting
   * (chat.compactOptions; off by default so clicking compacts immediately). */
  compactOptions?: boolean;
  /** Whether the Model Pricing plugin is enabled (defaults to true). When
   * false, session cost is shown as Unknown instead of a currency amount. */
  pricingEnabled?: boolean;
  /** Runs manual compaction, optionally with user focus instructions. */
  onCompact?(instructions?: string): Promise<void> | void;
}

const RING_RADIUS = 6.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export function UsageLine({
  usage,
  canCompact,
  compactReady,
  compactDisabledReason,
  compacting,
  compactOptions = false,
  pricingEnabled = true,
  onCompact,
}: UsageLineProps) {
  const pct = contextPercent(usage);
  const level = (p: number) => (p >= 90 ? 'high' : p >= 75 ? 'mid' : undefined);
  const interactive = !!(canCompact && onCompact);
  const stale = usage.stale === true;
  const hasUsage = pct !== undefined || usage.used > 0;
  const hasAny = hasUsage || !!usage.cost || stale || (interactive && !!compacting);
  if (!hasAny) return null;

  const n = stale ? 0 : pct !== undefined ? Math.round(pct) : undefined;
  const ratio = n !== undefined ? Math.max(0, Math.min(100, n)) / 100 : 0;
  const offset = RING_CIRCUMFERENCE * (1 - ratio);
  const lvl = !stale && pct !== undefined ? level(pct) : undefined;

  return (
    <div className="conv-usage" aria-label={t('conversation.usage.label')}>
      <HoverCard
        label={t('conversation.usage.sessionTitle')}
        placement="top end"
        corridor
        title={
          <span className="conv-ctx-head">
            <span className="conv-ctx-head-title">{t('conversation.usage.sessionTitle')}</span>
            {n !== undefined && <span className="conv-ctx-pct">{n}%</span>}
          </span>
        }
        content={(card) => (
          <UsageCard
            card={card}
            usage={usage}
            n={n}
            lvl={lvl}
            stale={stale}
            interactive={interactive}
            compacting={!!compacting}
            compactReady={!!compactReady}
            compactDisabledReason={compactDisabledReason}
            compactOptions={compactOptions}
            pricingEnabled={pricingEnabled}
            hasUsage={hasUsage}
            onCompact={onCompact}
          />
        )}
      >
        <button
          type="button"
          className="conv-ctx-ring-btn"
          data-compact={interactive ? '' : undefined}
          role={n !== undefined ? 'meter' : undefined}
          aria-label={t('conversation.contextUsed')}
          aria-valuemin={n !== undefined ? 0 : undefined}
          aria-valuemax={n !== undefined ? 100 : undefined}
          aria-valuenow={n}
          aria-busy={compacting || undefined}
          data-level={lvl}
          data-stale={stale ? 'true' : undefined}
        >
          {compacting ? (
            <Spinner className="conv-ring-spin" />
          ) : (
            <svg className="conv-ring-svg" viewBox="0 0 18 18" aria-hidden="true">
              <circle className="conv-ring-track" cx="9" cy="9" r={RING_RADIUS} />
              <circle
                className="conv-ring-fill"
                cx="9"
                cy="9"
                r={RING_RADIUS}
                strokeDasharray={RING_CIRCUMFERENCE}
                strokeDashoffset={offset}
              />
            </svg>
          )}
        </button>
      </HoverCard>
    </div>
  );
}

/** The ring's card: the context and cost, and compaction. */
function UsageCard({
  card,
  usage,
  n,
  lvl,
  stale,
  interactive,
  compacting,
  compactReady,
  compactDisabledReason,
  compactOptions,
  pricingEnabled,
  hasUsage,
  onCompact,
}: {
  card: HoverCardState;
  usage: Usage;
  n: number | undefined;
  lvl: string | undefined;
  stale: boolean;
  interactive: boolean;
  compacting: boolean;
  compactReady: boolean;
  compactDisabledReason?: string;
  compactOptions: boolean;
  pricingEnabled: boolean;
  hasUsage: boolean;
  onCompact?(instructions?: string): Promise<void> | void;
}) {
  const [instructions, setInstructions] = useState('');
  // Asked for the options (the link pressed in a card the pointer opened).
  const [asking, setAsking] = useState(false);
  const knownCost = pricingEnabled && usage.cost ? formatCost(usage.cost, locale) : undefined;
  const showUnknownCost = !knownCost && (hasUsage || (!pricingEnabled && !!usage.cost));
  const runCompact = () => {
    const note = compactOptions ? instructions.trim() || undefined : undefined;
    card.close();
    void onCompact?.(note);
  };
  return (
    <div className="conv-ctx-body" data-popover="context">
      {n !== undefined && (
        <div className="conv-ctx-bar" data-level={lvl}>
          <span style={{ width: `${Math.min(100, Math.max(0, n))}%` }} />
        </div>
      )}
      <div className="conv-ctx-details">
        {stale ? (
          <div className="conv-ctx-row conv-ctx-stale">
            <span>{t('conversation.usage.stale')}</span>
          </div>
        ) : usage.size > 0 ? (
          <div className="conv-ctx-row">
            <span>{t('conversation.context', { used: formatTokens(usage.used), size: formatTokens(usage.size) })}</span>
          </div>
        ) : usage.used > 0 ? (
          <div className="conv-ctx-row">
            <span className="conv-usage-tokens">{t('conversation.usage.tokens', { n: formatTokens(usage.used) })}</span>
          </div>
        ) : null}
        {stale && usage.size > 0 && (
          <div className="conv-ctx-row">
            <span>{t('conversation.context', { used: formatTokens(0), size: formatTokens(usage.size) })}</span>
          </div>
        )}
        {(knownCost || showUnknownCost) && (
          <div className="conv-ctx-row">
            <span>{t('conversation.usage.costLabel')}</span>
            {knownCost ? (
              <Tooltip content={t('conversation.usage.costTitle')}>
                <span className="conv-usage-cost">{knownCost}</span>
              </Tooltip>
            ) : (
              <span className="conv-usage-cost">{t('conversation.usage.costUnknown')}</span>
            )}
          </div>
        )}
      </div>
      {interactive && (
        <div className="conv-ctx-compact">
          {compacting ? (
            <div className="conv-ctx-note">
              <Spinner />
              <span>{t('conversation.compact.running')}</span>
            </div>
          ) : !compactReady ? (
            compactDisabledReason ? (
              <div className="conv-ctx-note">{compactDisabledReason}</div>
            ) : null
          ) : compactOptions && (card.pinned || asking) ? (
            <form
              className="conv-compact-form"
              onSubmit={(e) => {
                e.preventDefault();
                runCompact();
              }}
            >
              <div className="conv-compact-desc">{t('conversation.compact.desc')}</div>
              <input
                type="text"
                className="conv-compact-input"
                value={instructions}
                placeholder={t('conversation.compact.instructions')}
                aria-label={t('conversation.compact.instructions')}
                // eslint-disable-next-line jsx-a11y/no-autofocus
                autoFocus
                onChange={(e) => setInstructions(e.target.value)}
              />
              <div className="conv-compact-actions">
                <button type="button" className="ghost sm" onClick={() => card.close()}>
                  {t('conversation.compact.cancel')}
                </button>
                <button type="submit" className="primary sm">
                  {t('conversation.compact.confirm')}
                </button>
              </div>
            </form>
          ) : (
            <button type="button" className="conv-ctx-compact-link" onClick={() => (compactOptions ? setAsking(true) : runCompact())}>
              {t('conversation.compact.clickHint')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
