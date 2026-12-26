// @state pricing-report | Panel and identity | pricing event or access change | load the current pricing status | abort when the view or identity changes | Hub price status
// @state-input window-access | Identity changes retire both reads and pending decisions
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useAccess } from '@host/access';
import { ApiError } from '@host/http';
import { t } from '@host/i18n';
import { ago, since } from '@workspace/ui';
import { readOwner } from '@host/listReader';
import { pricingEvidence } from '@host/pricingEvidence';
import { onReconnect } from '@host/reconnect';
import { checkPricing, pricingStatus, onPricingChanged } from './api';

async function readPrices(signal: AbortSignal) {
  const observer = pricingEvidence.capture();
  const status = await pricingStatus(signal);
  return { observer, status };
}

function usePricingReport() {
  const access = useAccess();
  const lifetime = useRef<AbortSignal | undefined>(undefined);
  const activeRef = useRef<() => boolean>(() => false);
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
    lifetime.current = owner.signal;
    activeRef.current = reader.capture();
    setValue(undefined);

    setPending(true);
    // Stop reads and mutations synchronously, before React commits the
    // new identity. An old refresh cannot acquire the new signal.
    const stop = useAccess.subscribe((next) => {
      if (next !== access) owner.abort();
    });
    const offChanged = onPricingChanged(() => refresh('refresh'));
    const offReconnect = onReconnect(() => refresh('refresh'));
    return () => {
      offChanged();
      offReconnect();
      stop();
      lifetime.current = undefined;
      activeRef.current = () => false;
      owner.abort();
    };
  }, [reader, refresh, access]);

  useLayoutEffect(() => refresh(), [refresh, access]);
  const signal = () => (activeRef.current() && access === useAccess.getState() ? lifetime.current : undefined);
  return { value, pending, refresh, signal, access };
}

/** Why a check failed, in words: the codes of POST /check and of the
 * status's failure. */
function failureText(code: string): string {
  if (code === 'offline') return t('pricing.error.offline');
  if (code === 'manifest_url_refused') return t('pricing.error.address');
  if (code === 'pricing_invalid') return t('error.pricing_invalid');
  return t('pricing.error.refresh');
}

/** The price table in force, where it comes from, when it was fetched and
 * will be next, why the last check failed, and a check now. */
export function PriceTable() {
  const report = usePricingReport();
  const status = report.value?.status;
  const [writing, setWriting] = useState(false);
  // What the last check asked here found: its error code, or whether it
  // replaced the table.
  const [outcome, setOutcome] = useState<{ failure: string } | { changed: boolean }>();
  useLayoutEffect(() => {
    setWriting(false);
    setOutcome(undefined);
  }, [report.access]);

  useLayoutEffect(() => {
    report.value?.observer.status(report.value.status);
  }, [report.value]);

  const run = async () => {
    const signal = report.signal();
    if (!signal || signal.aborted || writing) return;
    setOutcome(undefined);
    setWriting(true);
    try {
      const { changed } = await checkPricing(signal);
      if (!signal.aborted) setOutcome({ changed });
    } catch (err) {
      if (!signal.aborted) setOutcome({ failure: err instanceof ApiError && err.code ? err.code : 'failed' });
    } finally {
      if (!signal.aborted) {
        setWriting(false);
        report.refresh();
      }
    }
  };
  const failure = outcome && 'failure' in outcome ? outcome.failure : status?.failure;
  const at = (iso?: string) => (iso ? Date.parse(iso) : NaN);
  return (
    <div className="pricing-table" data-pricing-table="">
      <div className="pricing-actions">
        <span className="pricing-table-state">
          {!status
            ? '\u00a0'
            : status.offline
              ? t('pricing.table.offline')
              : status.version && status.checkedAt
                ? t('pricing.table.current', { when: since(at(status.checkedAt)), n: status.models })
                : t('pricing.table.none')}
        </span>
        <span className="spacer" />
        <button type="button" className="btn sm" disabled={writing || report.pending || status?.offline} onClick={() => void run()}>
          {writing ? t('pricing.table.checking') : t('pricing.refresh')}
        </button>
      </div>
      {status && !status.offline && (
        <p className="setting-desc">
          {t('pricing.table.source')}
          {status.nextAt && !writing ? ' ' + t('pricing.table.next', { when: ago(at(status.nextAt)) }) : ''}
        </p>
      )}
      {outcome && 'changed' in outcome && (
        <p role="status" className="setting-desc">
          {outcome.changed ? t('pricing.table.updated') : t('pricing.table.unchanged')}
        </p>
      )}
      {failure && !writing && (
        <div role="alert" className="callout error">
          {status?.attemptedAt && !(outcome && 'failure' in outcome)
            ? t('pricing.table.failedAt', { when: since(at(status.attemptedAt)), reason: failureText(failure) })
            : failureText(failure)}
        </div>
      )}
    </div>
  );
}
