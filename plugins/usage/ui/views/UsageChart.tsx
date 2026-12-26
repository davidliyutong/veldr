// Daily SVG bar chart with stacked layers and interactive hover tooltip.
import { useMemo, useState } from 'react';
import { t } from '@host/i18n';
import type { Metric } from '../state';
import { dailyDetails, dayOf, money, providerName, spendText, tokens, type CostReport, type CostRow } from '../model';
import { providerColor } from '@workspace/session-views/components/AgentIcon';
import { KINDS, kindColor, shownProviders } from './shared';

import { usePanelShown } from '@workspace/ui';
import { BarChart, tipPosition } from '@workspace/ui/Chart';
import { useFloatSurface } from '@workspace/ui/overlay';
import { useMinuteClock } from '@workspace/ui/scheduler';

/** The cost or the tokens per day as bars (plain SVG): the cost in the
 * service's color, or, with `stacked`, in the services' colors; the tokens
 * stacked by service with `stacked`, else by kind. Hovering shows an
 * immediate custom tooltip with the day's breakdown. */
export function DailyBars({
  rows,
  days,
  stacked,
  metric = 'spend',
}: {
  rows: CostRow[];
  days: number;
  stacked?: boolean;
  metric?: Metric;
}) {
  const isTokens = metric === 'tokens';
  const now = useMinuteClock(usePanelShown(), 30_000);
  const todayKey = dayOf(new Date(now));
  const [hoverIdx, setHoverIdx] = useState<number>();

  const chart = useMemo(() => {
    const [year, month, day] = todayKey.split('-').map(Number);
    const today = new Date(year, month - 1, day);
    const details = dailyDetails(rows, days, today);
    const providers = stacked ? shownProviders([], { rows } as CostReport) : [];
    type Layer = { key: string; color: string; values: number[] };
    let layers: Layer[];
    if (stacked) {
      layers = providers.map((p) => ({
        key: p,
        color: providerColor(p),
        values: details.map((d) => {
          const bp = d.byProvider.find((x) => x.provider === p);
          return isTokens ? (bp?.tokens ?? 0) : (bp?.cost ?? 0);
        }),
      }));
    } else if (!isTokens) {
      layers = [{ key: 'cost', color: 'var(--brand)', values: details.map((d) => d.cost) }];
    } else {
      layers = KINDS.map((k) => ({ key: k, color: kindColor(k), values: details.map((d) => d.kinds[k]) }));
    }
    const totals = details.map((d) => (isTokens ? d.kinds.total : d.cost));
    const rawMax = Math.max(0, ...totals);
    const max = Math.max(rawMax, isTokens ? 1 : 0.01);
    const costAxisUnknown = !isTokens && rawMax === 0 && details.some((d) => !d.priced && (d.kinds.total > 0 || d.kinds.requests > 0));
    return { details, layers, totals, max, costAxisUnknown };
  }, [rows, days, stacked, isTokens, todayKey]);

  const activeIdx = hoverIdx !== undefined && hoverIdx >= 0 && hoverIdx < chart.details.length ? hoverIdx : undefined;
  const hovered = activeIdx !== undefined ? chart.details[activeIdx] : undefined;
  const tipRef = useFloatSurface<HTMLDivElement>(!!hovered && activeIdx !== undefined);
  const emptyDay = hovered ? hovered.cost === 0 && hovered.kinds.total === 0 && hovered.kinds.requests === 0 : false;

  return (
    <div className="usage-daily-box" onMouseLeave={() => setHoverIdx(undefined)}>
      <span className="usage-daily-max muted">
        {isTokens ? tokens(chart.max) : chart.costAxisUnknown ? t('usage.cost.unknown') : money(chart.max)}
      </span>
      <BarChart
        className="usage-daily"
        label={t(isTokens ? 'usage.tokens.daily' : 'usage.cost.daily')}
        max={chart.max}
        layers={chart.layers}
        active={activeIdx}
        select={setHoverIdx}
        labels={chart.details.map((d, i) => d.day + ' · ' + (isTokens ? tokens(chart.totals[i]) : spendText(d.cost, !d.priced)))}
        attributes={(i) => ({ 'data-day': chart.details[i].day })}
      />
      {hovered && activeIdx !== undefined && (
        <div ref={tipRef} className="usage-daily-tooltip" data-float="" role="tooltip" style={tipPosition(activeIdx, chart.details.length)}>
          <div className="usage-daily-tip-head">
            <span className="usage-daily-tip-date">{hovered.day}</span>
            <span className="usage-daily-tip-total">
              {isTokens ? tokens(hovered.kinds.total) : spendText(hovered.cost, !hovered.priced)}
            </span>
          </div>
          {emptyDay ? (
            <div className="usage-daily-tip-sub muted">{t('usage.daily.empty')}</div>
          ) : (
            <>
              <div className="usage-daily-tip-sub muted">
                {isTokens ? spendText(hovered.cost, !hovered.priced) : t('usage.spend.tokens', { tokens: tokens(hovered.kinds.total) })}
                {hovered.kinds.requests > 0 ? ` · ${t('usage.tokens.requests', { n: hovered.kinds.requests })}` : ''}
              </div>
              {stacked && hovered.byProvider.length > 0 && (
                <div className="usage-daily-tip-list">
                  {hovered.byProvider.map((p) => (
                    <div key={p.provider} className="usage-daily-tip-row">
                      <i style={{ background: providerColor(p.provider) }} />
                      <span>{providerName(p.provider)}</span>
                      <span className="spacer" />
                      <span className="usage-daily-tip-val">
                        {isTokens ? tokens(p.tokens) : spendText(p.cost, !p.priced)}
                        <span className="muted"> · {isTokens ? spendText(p.cost, !p.priced) : tokens(p.tokens)}</span>
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {hovered.kinds.total > 0 && (
                <div className="usage-daily-tip-kinds">
                  {KINDS.map((k) =>
                    hovered.kinds[k] > 0 ? (
                      <div key={k} className="usage-daily-tip-row">
                        <i style={{ background: kindColor(k) }} />
                        <span>{t(`usage.tokens.${k}`)}</span>
                        <span className="spacer" />
                        <span className="usage-daily-tip-val">
                          {tokens(hovered.kinds[k])}
                          {k === 'output' && hovered.kinds.reasoning > 0 && (
                            <span className="muted">
                              {' '}
                              ({t('usage.tokens.reasoning')} {tokens(hovered.kinds.reasoning)})
                            </span>
                          )}
                        </span>
                      </div>
                    ) : null,
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
