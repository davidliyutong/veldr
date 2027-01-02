import { useState } from 'react';
import { useAccess } from '@host/access';
import { MachineScope } from '@host/machineScope';
import { PathInput } from '@host/pathInput';
import { t } from '@host/i18n';
import { useWorkbenchTarget } from '@host/panelScope';
import { useWork } from '@host/workOwner';
import { EmptyState, ErrorState, LoadingState, usePanelHeader } from '@workspace/ui';
import { BarChart } from '@workspace/ui/Chart';
import { cancelScan, scanKey, scanVisibility, scanWork, startScan, type Row, type Summary } from './work';
import './statistics.css';

export type { Summary };

export default function StatisticsPanel() {
  const scope = useWorkbenchTarget('statistics');
  const user = useAccess((s) => s.user);
  usePanelHeader({ scope: <MachineScope scope={scope} /> });
  if (!scope.m) return <EmptyState>{t('statistics.select')}</EmptyState>;
  return <Target key={JSON.stringify([scope.m, user])} m={scope.m} initial={scope.cwd ?? ''} />;
}

export function Target({ m, initial }: { m: string; initial: string }) {
  // Late workspace hydration must never replace an explicitly entered folder.
  const [manual, setDir] = useState<string>();
  const dir = manual ?? initial;
  return (
    <div className="statistics-panel">
      <PathInput
        m={m}
        className="statistics-path"
        inputClassName="statistics-input"
        type="text"
        aria-label={t('statistics.scope')}
        value={dir}
        onChange={setDir}
      />
      {manual !== undefined && (
        <button className="btn sm" onClick={() => setDir(undefined)}>
          {t('statistics.follow')}
        </button>
      )}
      <div className="muted">{t('statistics.disk')}</div>
      {dir.startsWith('/') ? <Scan m={m} dir={dir} /> : <EmptyState>{t('statistics.select')}</EmptyState>}
    </div>
  );
}

export function Scan({ m, dir }: { m: string; dir: string }) {
  const state = useWork(scanWork, scanKey(m, dir), {
    visibility: scanVisibility,
  });
  if (state?.kind === 'running') {
    return (
      <>
        <button type="button" className="btn" onClick={() => cancelScan(m, dir)}>
          {t('statistics.cancel')}
        </button>
        <LoadingState>{t('statistics.scanning')}</LoadingState>
      </>
    );
  }
  return (
    <>
      <button type="button" className="btn" onClick={() => void startScan(m, dir)}>
        {t('statistics.scan')}
      </button>
      {state?.kind === 'cancelled' && <div role="status">{t('statistics.cancelled')}</div>}
      {state?.kind === 'failed' && <ErrorState>{state.error}</ErrorState>}
      {state?.kind === 'done' && <Results result={state.value} />}
    </>
  );
}

function Counts({ row }: { row: Row }) {
  return (
    <>
      <strong>{t('statistics.totals', { files: row.files, lines: row.lines })}</strong>
      <div className="muted">
        {t('statistics.breakdown', {
          code: row.code,
          comments: row.comments,
          blank: row.blank,
        })}
      </div>
    </>
  );
}

export function Results({ result }: { result: Summary }) {
  const { languages, skipped, status } = result;
  const [selected, select] = useState<number>();
  const sum = languages.reduce(
    (acc, row) => {
      for (const k of ['files', 'lines', 'code', 'comments', 'blank'] as const) acc[k] += row[k];
      return acc;
    },
    { id: '', files: 0, lines: 0, code: 0, comments: 0, blank: 0 },
  );
  const label = (row: Row) => (row.id === 'unknown' ? t('statistics.unknown') : row.id);
  const reasons = (Object.keys(skipped) as (keyof typeof skipped)[]).filter((k) => skipped[k] > 0);
  return (
    <>
      <div role="status" className={status === 'complete' ? 'muted' : 'statistics-partial'}>
        {t(`statistics.${status}`)}
      </div>
      {languages.length > 0 ? (
        <>
          <div>
            <Counts row={sum} />
          </div>
          {sum.lines > 0 && (
            <BarChart
              label={t('statistics.title')}
              className="statistics-chart"
              active={selected}
              select={select}
              max={languages[0].lines}
              labels={languages.map((r) => label(r) + ' · ' + t('statistics.totals', { files: r.files, lines: r.lines }))}
              layers={[
                {
                  key: 'lines',
                  color: 'var(--accent)',
                  values: languages.map((r) => r.lines),
                },
              ]}
            />
          )}
          <ol className="statistics-rows">
            {languages.map((row, i) => (
              <li key={row.id} aria-current={i === selected} onMouseEnter={() => select(i)} onMouseLeave={() => select(undefined)}>
                <div>{label(row)}</div>
                <Counts row={row} />
              </li>
            ))}
          </ol>
        </>
      ) : (
        status === 'complete' && <EmptyState>{t('statistics.empty')}</EmptyState>
      )}
      {reasons.length > 0 && (
        <details>
          <summary>{t('statistics.skipped')}</summary>
          {reasons.map((key) => (
            <div key={key}>
              {t(`statistics.${key}`)} · {skipped[key]}
            </div>
          ))}
        </details>
      )}
    </>
  );
}
