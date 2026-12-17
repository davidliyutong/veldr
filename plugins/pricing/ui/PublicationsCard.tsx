// @state pricing-report | Panel and identity | pricing event or access change | load the current pricing status | abort when the view or identity changes | Hub signed price status
// @state-input window-access | Identity changes retire both reads and pending decisions
// Signed price table status, online check, offline .json + .sig verification,
// confirmation-gated activation, and restore to bundled prices (/api/p/pricing).
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { confirmDialog } from '@workspace/ui/dialogState';
import { Card, since, Tooltip } from '@workspace/ui';
import { useAccess } from '@host/access';
import { ApiError, errorText } from '@host/http';
import { hasMessage, locale, t, type MessageKey } from '@host/i18n';
import { readOwner } from '@host/listReader';
import { pricingEvidence } from '@host/pricingEvidence';
import { onReconnect } from '@host/reconnect';
import { applyPricing, checkPricing, onPricingChanged, pricingStatus, stagePricing } from './api';

type PricingMessageKey = Extract<MessageKey, `pricing.${string}`>;

function pt(key: PricingMessageKey, vars?: Record<string, string | number>): string {
  return t(key, vars);
}

function pricingErrorText(e: unknown): string {
  if (e instanceof ApiError) {
    const k = `pricing.error.${e.code}` as PricingMessageKey;
    if (hasMessage(k)) return pt(k);
  }
  return errorText(e);
}

/** A time (ISO) as how long ago it was, the exact time in its tooltip;
 * nothing for a time that cannot be read. */
function When({ iso }: { iso: string }) {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const when = since(ms);
  return (
    <Tooltip content={new Date(ms).toLocaleString(locale)}>
      <time dateTime={iso}>{when}</time>
    </Tooltip>
  );
}

async function readPrices(signal: AbortSignal) {
  const observer = pricingEvidence.capture();
  const status = await pricingStatus(signal);
  return { observer, status };
}

function usePricingReport() {
  const access = useAccess();
  const lifetime = useRef<AbortSignal | undefined>(undefined);
  const [value, setValue] = useState<Awaited<ReturnType<typeof readPrices>>>();
  const [error, setError] = useState<unknown>();
  const [pending, setPending] = useState(true);
  const [reader] = useState(() =>
    readOwner<void, Awaited<ReturnType<typeof readPrices>>>(
      (_, signal) => readPrices(signal),
      (result) => {
        setValue(() => result);
        setError(undefined);
        setPending(false);
      },
      (reason) => {
        setError(() => reason);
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
    setError(undefined);
    setPending(true);
    // Stop reads and mutations synchronously, before React commits the
    // new identity. An old confirmation cannot acquire the new signal.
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
  return { value, error, pending, refresh, signal, access };
}

export function PublicationsCard() {
  const report = usePricingReport();
  const status = report.value?.status;
  const [writing, setWriting] = useState(false);
  const [failure, setFailure] = useState('');
  const [files, setFiles] = useState<File[]>([]);

  useLayoutEffect(() => {
    setWriting(false);
    setFailure('');
    setFiles([]);
  }, [report.access]);

  const busy = writing || report.pending;
  const error =
    failure || (report.error && !(report.error instanceof ApiError && report.error.status === 404) ? pricingErrorText(report.error) : '');

  useLayoutEffect(() => {
    report.value?.observer.status(report.value.status);
  }, [report.value]);

  const run = async (task?: (signal: AbortSignal) => Promise<unknown>) => {
    const signal = report.signal();
    if (!signal || signal.aborted || writing) return;
    setFailure('');
    if (!task) {
      report.refresh();
      return;
    }

    setWriting(true);
    try {
      await task(signal);
      if (!signal.aborted) report.refresh();
    } catch (err) {
      if (!signal.aborted) setFailure(pricingErrorText(err));
    } finally {
      if (!signal.aborted) setWriting(false);
    }
  };

  const stage = async (signal: AbortSignal) => {
    const doc = files.find((f) => /\.json$/i.test(f.name));
    const sig = files.find((f) => /\.sig$/i.test(f.name));
    if (files.length !== 2 || !doc || !sig || doc.size > 512 << 10 || sig.size > 1024) throw new Error(pt('pricing.publications.files'));
    const decode = async (file: File) => new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
    const [raw, signature] = await Promise.all([decode(doc), decode(sig)]);
    signal.throwIfAborted();
    return stagePricing(raw, signature, signal);
  };

  const apply = async (revision: string) => {
    const ctl = report.signal();
    if (!ctl || ctl.aborted || busy) return;
    const name = revision === 'bundled' ? pt('pricing.publications.bundled') : '#' + status?.available?.sequence;
    if (
      (await confirmDialog({
        title: pt('pricing.publications.confirm'),
        message: pt('pricing.publications.message', { name }),
        confirm: pt('pricing.publications.apply'),
      })) &&
      !ctl.aborted
    )
      await run((signal) => applyPricing(revision, signal));
  };

  if (!status && !error) return null;
  const next = status?.available;
  return (
    <Card className="pricing-card" data-pricing-publications="">
      <div className="pricing-card-head">
        <h4 className="settings-group">{pt('pricing.publications.title')}</h4>
        <button type="button" className="btn sm" disabled={busy} onClick={() => void run()}>
          {pt('pricing.publications.refresh')}
        </button>
      </div>
      {error && (
        <div role="alert" className="callout error">
          {error}
        </div>
      )}
      {status && (
        <>
          <dl className="perf-facts">
            <dt>{pt('pricing.publications.active')}</dt>
            <dd>
              {status.active ? '#' + status.active.sequence : pt('pricing.publications.bundled')} ·{' '}
              <span className="mono">{status.version.slice(0, 12)}</span>
            </dd>
            {status.attemptedAt && (
              <>
                <dt>{pt('pricing.publications.attempt')}</dt>
                <dd>
                  <When iso={status.attemptedAt} />
                </dd>
              </>
            )}
            {status.checkedAt && (
              <>
                <dt>{pt('pricing.publications.success')}</dt>
                <dd>
                  <When iso={status.checkedAt} />
                </dd>
              </>
            )}
            {next && (
              <>
                <dt>{pt('pricing.publications.available')}</dt>
                <dd>
                  #{next.sequence} · {next.signer} · <span className="mono">{next.version.slice(0, 12)}</span>
                </dd>
                <dt>{pt('pricing.publications.verified')}</dt>
                <dd>
                  <When iso={next.verifiedAt} />
                </dd>
                <dt>{pt('pricing.publications.expires')}</dt>
                <dd>
                  <When iso={next.expiresAt} />
                </dd>
              </>
            )}
          </dl>
          {status.automatic && status.configured && !status.offline && (
            <div className="setting-desc">{pt('pricing.publications.scheduled')}</div>
          )}
          {status.failure && !error && <div className="callout error">{pricingErrorText(new ApiError(status.failure))}</div>}
          {status.configured && !status.offline && (
            <div className="pricing-card-actions ui-flow">
              <button type="button" className="btn sm" disabled={busy} onClick={() => void run(checkPricing)}>
                {pt('pricing.publications.check')}
              </button>
            </div>
          )}
          {status.unavailable?.active && <div className="callout warning">{pt('pricing.publications.lostSelection')}</div>}
          {status.unavailable?.available && <div className="callout warning">{pt('pricing.publications.lostCandidate')}</div>}
          {status.stale && <div className="callout warning">{pt('pricing.publications.stale')}</div>}
          <div className="setting-desc">{pt('pricing.publications.files')}</div>
          <input
            type="file"
            multiple
            accept=".json,.sig"
            aria-label={pt('pricing.publications.files')}
            disabled={busy}
            onChange={(e) => setFiles(Array.from(e.currentTarget.files ?? []))}
          />
          <div className="pricing-card-actions ui-flow">
            <button type="button" className="btn sm" disabled={busy || !files.length} onClick={() => void run(stage)}>
              {pt('pricing.publications.verify')}
            </button>
            {next && next.revision !== status.active?.revision && (
              <button type="button" className="btn sm" disabled={busy} onClick={() => void apply(next.revision)}>
                {pt('pricing.publications.apply')}
              </button>
            )}
            {(status.active || status.unavailable?.active) && (
              <button type="button" className="btn sm" disabled={busy} onClick={() => void apply('bundled')}>
                {pt('pricing.publications.reset')}
              </button>
            )}
          </div>
        </>
      )}
    </Card>
  );
}
