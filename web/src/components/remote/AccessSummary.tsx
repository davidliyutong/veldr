// "Your access": the caller's user, device class and level on the hub and
// on each machine, which every caller of Settings › Remote Access sees.
import { useMemo } from 'react';
import { useAccess } from '../../access';
import { t, type MessageKey } from '../../i18n';
import { useStore } from '../../state/store';
import { levelLabel } from './labels';

export function AccessSummary() {
  const caps = useAccess((s) => s.capabilities);
  const machines = useStore((s) => s.machines);
  const order = useStore((s) => s.order);
  const machineRows = useMemo(() => {
    const ids = new Set<string>([...order, ...Object.keys(caps?.machines ?? {})]);
    return [...ids].map((id) => ({ id, label: machines[id]?.label ?? id, cap: caps?.machines[id] }));
  }, [order, machines, caps]);

  return (
    <section className="access-summary" aria-label={t('access.summary.title')}>
      <div className="access-summary-head">
        <strong>{t('access.summary.title')}</strong>
        <div className="access-summary-meta">
          <span>
            {t('access.summary.user')}: <span className="remote-mono">{caps?.user ?? t('access.summary.anonymous')}</span>
          </span>
          <span className="access-badge">{t(`access.deviceClass.${caps?.deviceClass ?? 'desktop'}` as MessageKey)}</span>
          <span className={`access-badge ${caps?.level ? `level-${caps.level}` : ''}`}>{levelLabel(caps?.level ?? null)}</span>
        </div>
      </div>
      {machineRows.length > 0 && (
        <div className="access-caps-grid">
          {machineRows.map((row) => (
            <div key={row.id} className="access-cap-row" data-machine-cap={row.id}>
              <span>
                {row.label} <span className="muted remote-mono">({row.id})</span>
              </span>
              <div className="access-tags-list">
                {(row.cap?.tags ?? []).map((tag) => (
                  <span key={tag} className="access-badge tag">
                    {tag}
                  </span>
                ))}
                <span className={`access-badge ${row.cap?.level ? `level-${row.cap.level}` : ''}`}>
                  {levelLabel(row.cap?.level ?? caps?.level ?? null)}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
