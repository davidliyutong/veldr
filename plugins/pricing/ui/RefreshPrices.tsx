// @state pricing-report | Panel and identity | pricing event or access change | load the current pricing status | abort when the view or identity changes | Hub price status
// @state-input window-access | Identity changes retire both reads and pending decisions
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useAccess } from '@host/access';
import { ApiError } from '@host/http';
import { t } from '@host/i18n';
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
      owner.abort();
    };
  }, [reader, refresh, access]);

  useLayoutEffect(() => refresh(), [refresh, access]);
  const active = reader.capture();
  const signal = () => (active() && access === useAccess.getState() ? lifetime.current : undefined);
  return { value, pending, refresh, signal, access };
}

export function RefreshPrices() {
  const report = usePricingReport();
  const status = report.value?.status;
  const [writing, setWriting] = useState(false);
  const [failure, setFailure] = useState('');
  useLayoutEffect(() => {
    setWriting(false);
    setFailure('');
  }, [report.access]);

  useLayoutEffect(() => {
    report.value?.observer.status(report.value.status);
  }, [report.value]);

  const run = async () => {
    const signal = report.signal();
    if (!signal || signal.aborted || writing) return;
    setFailure('');
    setWriting(true);
    try {
      await checkPricing(signal);
      if (!signal.aborted) report.refresh();
    } catch (err) {
      if (!signal.aborted) {
        const code = err instanceof ApiError ? err.code : undefined;
        if (code === 'offline') setFailure(t('pricing.error.offline'));
        else if (code === 'manifest_url_refused') setFailure(t('pricing.error.address'));
        else if (code === 'pricing_invalid') setFailure(t('error.pricing_invalid'));
        else setFailure(t('pricing.error.refresh'));
      }
    } finally {
      if (!signal.aborted) setWriting(false);
    }
  };
  return (
    <div className="pricing-actions">
      <button type="button" className="btn sm" disabled={writing || report.pending || status?.offline} onClick={() => void run()}>
        {t('pricing.refresh')}
      </button>
      {failure && (
        <div role="alert" className="callout error">
          {failure}
        </div>
      )}
    </div>
  );
}
