// Per-machine probe diagnostics card shown in a provider detail tab.
import { AlertTriangle } from 'lucide-react';
import { t } from '../../../i18n';
import type { MachineProbeDiagnostic } from '../model';
import { issueReason } from './shared';

/** Concise per-machine probe diagnostics shown in a provider tab so users can
 * tell immediately why a machine did not report (e.g. not_running, no_ports,
 * no_answer, auth_failed, http_error, offline). */
export function ProviderDiagnostics({ items, labelOf }: { items: MachineProbeDiagnostic[]; labelOf: (m: string) => string }) {
  return (
    <section className="usage-card usage-diagnostics" data-diagnostics>
      <div className="usage-heading">{t('usage.diagnostics.title')}</div>
      <div className="usage-diagnostics-list">
        {items.map((d) => {
          const severity = d.status === 'error' || d.status === 'unauth' ? 'error' : 'warning';
          return (
            <div key={`${d.machine}|${d.status}|${d.code ?? ''}`} className={`usage-diag-row ${severity}`} data-machine={d.machine}>
              <AlertTriangle />
              <div className="usage-diag-body">
                <div className="usage-diag-head">
                  <b className="ellipsis">{labelOf(d.machine)}</b>
                  <span className={`tag usage-diag-code ${severity}`}>{d.code ?? d.status}</span>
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
