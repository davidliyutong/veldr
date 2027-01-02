// @state pricing-report | Panel and identity | pricing event or access change | load the current pricing status | abort when the view or identity changes | Hub price status
// @state-input window-access | Identity changes retire active report reads
import { useCallback, useLayoutEffect, useState } from 'react';
import { useAccess } from '@host/access';
import { t } from '@host/i18n';
import { useWork } from '@host/workOwner';
import { ago, since } from '@workspace/ui';
import { readOwner } from '@host/listReader';
import { pricingEvidence } from '@host/pricingEvidence';
import { onReconnect } from '@host/reconnect';
import { pricingStatus, onPricingChanged } from './api';
import { pricingFailureText, pricingVisibility, pricingWork, runCheckPricing } from './work';

async function readPrices(signal: AbortSignal) {
  const observer = pricingEvidence.capture();
  const status = await pricingStatus(signal);
  return { observer, status };
}

function usePricingReport() {
  const access = useAccess();
  const [value, setValue] = useState<Awaited<ReturnType<typeof readPrices>>>();
  const [pending, setPending] = useState(true);
  const [reader] = useState(() =>
    readOwner<void, Awaited<ReturnType<typeof readPrices>>>(
      (_, signal) => readPrices(signal),
      (result) => {
        setValue(() => result);
        setPending(false);
      },
      () => {
        setPending(false);
      },
    ),
  );
  const refresh = useCallback(
    (mode: 'replace' | 'refresh' = 'replace') => {
      if (!reader.enabled()) return;
      setPending(true);
      void reader.load('', undefined, mode).catch(() => {
        /* reported by the owner */
      });
    },
    [reader],
  );

  useLayoutEffect(() => {
    const owner = new AbortController();
    reader.bind(owner.signal, () => {});
    setValue(undefined);
    setPending(true);
    const stop = useAccess.subscribe((next) => {
      if (next !== access) owner.abort();
    });
    const offChanged = onPricingChanged(() => refresh('refresh'));
    const offReconnect = onReconnect(() => refresh('refresh'));
    return () => {
      offChanged();
      offReconnect();
      stop();
      owner.abort();
    };
  }, [reader, refresh, access]);

  useLayoutEffect(() => refresh(), [refresh, access]);
  return { value, pending, refresh, access };
}

/** The price table in force, where it comes from, when it was fetched and
 * will be next, why the last check failed, and a check now. */
export function PriceTable() {
  const report = usePricingReport();
  const status = report.value?.status;
  const checkState = useWork(pricingWork, 'check', {
    visibility: pricingVisibility,
  });
  const writing = checkState?.kind === 'running';

  useLayoutEffect(() => {
    report.value?.observer.status(report.value.status);
  }, [report.value]);

  const run = () => {
    if (writing) return;
    void runCheckPricing();
  };

  const manualFailure = checkState?.kind === 'failed' ? checkState.error : undefined;
  const statusFailure = status?.failure ? pricingFailureText(status.failure) : undefined;
  const at = (iso?: string) => (iso ? Date.parse(iso) : NaN);
  const failureMessage =
    manualFailure ??
    (statusFailure
      ? status?.attemptedAt
        ? t('pricing.table.failedAt', {
            when: since(at(status.attemptedAt)),
            reason: statusFailure,
          })
        : statusFailure
      : undefined);

  return (
    <div className="pricing-table" data-pricing-table="">
      <div className="pricing-actions">
        <span className="pricing-table-state">
          {!status
            ? '\u00a0'
            : status.offline
              ? t('pricing.table.offline')
              : status.version && status.checkedAt
                ? t('pricing.table.current', {
                    when: since(at(status.checkedAt)),
                    n: status.models,
                  })
                : t('pricing.table.none')}
        </span>
        <span className="spacer" />
        <button type="button" className="btn sm" disabled={writing || report.pending || status?.offline} onClick={run}>
          {writing ? t('pricing.table.checking') : t('pricing.refresh')}
        </button>
      </div>
      {status && !status.offline && (
        <p className="setting-desc">
          {t('pricing.table.source')}
          {status.nextAt && !writing ? ' ' + t('pricing.table.next', { when: ago(at(status.nextAt)) }) : ''}
        </p>
      )}
      {checkState?.kind === 'done' && (
        <p role="status" className="setting-desc">
          {checkState.value.changed ? t('pricing.table.updated') : t('pricing.table.unchanged')}
        </p>
      )}
      {failureMessage && !writing && (
        <div role="alert" className="callout error">
          {failureMessage}
        </div>
      )}
    </div>
  );
}
