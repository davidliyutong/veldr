// Per-machine probe diagnostics card shown in a provider detail tab.
import { AlertTriangle, Info } from 'lucide-react';
import { t } from '../../../i18n';
import { StatusBadge, toneOf, type Status } from '../../../ui';
import type { MachineProbeDiagnostic } from '../model';
import { issueReason } from './shared';

/** What a machine's answer means to the user: a source that is not there
 * (an app not open, a machine off) is expected; a sign-in to renew asks for
 * the user; the rest failed. */
function diagnosticStatus(d: MachineProbeDiagnostic): Status {
  if (d.code === 'not_running' || d.status === 'missing') return 'unavailable';
  if (d.code === 'offline' || d.status === 'offline') return 'offline';
  if (d.status === 'unauth' || d.status === 'stale') return 'attention';
  return 'error';
}

/** Concise per-machine probe diagnostics shown in a provider tab so users can
 * tell immediately why a machine did not report (e.g. not_running, no_ports,
 * no_answer, auth_failed, http_error, offline). */
export function ProviderDiagnostics({ items, labelOf }: { items: MachineProbeDiagnostic[]; labelOf: (m: string) => string }) {
  return (
    <section className="usage-card usage-diagnostics" data-diagnostics>
      <div className="usage-heading">{t('usage.diagnostics.title')}</div>
      <div className="usage-diagnostics-list">
        {items.map((d) => {
          const status = diagnosticStatus(d);
          const tone = toneOf(status);
          return (
            <div key={`${d.machine}|${d.status}|${d.code ?? ''}`} className={`usage-diag-row tone-${tone}`} data-machine={d.machine}>
              {tone === 'neutral' ? <Info /> : <AlertTriangle />}
              <div className="usage-diag-body">
                <div className="usage-diag-head">
                  <b className="ellipsis">{labelOf(d.machine)}</b>
                  <StatusBadge status={status} title={d.code ?? d.status}>
                    {t(`usage.diagnostic.${status}` as 'usage.diagnostic.error')}
                  </StatusBadge>
                </div>
                <div className="usage-diag-reason muted">{issueReason(d)}</div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
