// The vault panel's access log: who asked for what and how it ended,
// filtered by machine and outcome (dropdowns in the header's third row:
// machines and outcomes grow), by day. A name shows its variable, the
// machine its settings, a terminal still running its pane; an entry's
// menu copies it or filters by its machine.
import type { ReactNode } from 'react';
import { History } from 'lucide-react';
import { actions } from '../../actions';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { useStore } from '../../state/store';
import { terms, useTerms } from '../../state/terms';
import { isLive } from '../../term/protocol';
import { hasMessage, t } from '../../i18n';
import { copyWithFeedback } from '../../ui/toast';
import { processText, useVault, type VaultAccess } from './api';
import { showVariable } from './focus';
import { Badge, Dropdown, EmptyState, Tooltip, usePanelHeader, usePersistentState, type Tone } from '../../ui';

type Outcome = 'ok' | 'asked' | 'refused' | 'info';

/** Outcomes: values let out (by the list, to an exempt app, or by a page:
 * a reveal, an export), approved by the user, refused, listed. */
const OUTCOME: Record<string, Outcome> = {
  allowed: 'ok',
  exempted: 'ok',
  injected: 'ok',
  revealed: 'ok',
  exported: 'ok',
  approved: 'asked',
  approved_always: 'asked',
  listed: 'info',
};

/** The tone an outcome's badge is drawn in. */
const OUTCOME_TONE: Record<Outcome, Tone> = { ok: 'success', asked: 'accent', refused: 'danger', info: 'neutral' };

function resultText(result: string): string {
  const key = `vault.result.${result}`;
  return hasMessage(key) ? t(key) : result;
}

function toolText(tool: string): string {
  const key = `vault.tool.${tool}`;
  return hasMessage(key) ? t(key) : tool;
}

/** The machine filter's value of a page's records (machine ''). */
const PAGE = '\0page';

/** Who asked: the machine, the client and terminal it reported and the
 * directory; a page's address. */
function whoText(a: VaultAccess, label: (m: string) => string): string {
  if (!a.m) return [t('vault.log.page'), a.remote].filter(Boolean).join(' · ');
  return [
    label(a.m),
    a.client || t('vault.request.unknownClient'),
    a.terminal && t('vault.request.terminal', { terminal: a.terminal }),
    a.cwd,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Whether a's terminal still runs, so that it can be shown. */
const liveTerminal = (a: VaultAccess) => {
  const r = a.m && a.terminal ? terms.terminal(a.m, a.terminal) : undefined;
  return !!r && isLive(r);
};

/** whoText with links: the machine to its settings, a terminal that still
 * runs to its pane. */
function Who({ a, label }: { a: VaultAccess; label: (m: string) => string }) {
  // Drawn again as terminals end.
  const live = useTerms(() => liveTerminal(a));
  if (!a.m) return <>{whoText(a, label)}</>;
  const m = a.m;
  const parts: ReactNode[] = [
    <button key="m" type="button" className="link" onClick={() => useStore.getState().openSettings({ machine: m })}>
      {label(m)}
    </button>,
    a.client || t('vault.request.unknownClient'),
  ];
  if (a.terminal) {
    const text = t('vault.request.terminal', { terminal: a.terminal });
    parts.push(
      live ? (
        <button key="t" type="button" className="link" onClick={() => void actions.showTerminal(m, a.terminal!)}>
          {text}
        </button>
      ) : (
        text
      ),
    );
  }
  if (a.cwd) parts.push(a.cwd);
  return (
    <>
      {parts.map((p, i) => (
        <span key={i}>
          {i > 0 && ' · '}
          {p}
        </span>
      ))}
    </>
  );
}

/** How many accesses the list draws; the rest are said to be there. */
const MAX_SHOWN = 300;

/** The accesses kept in the vault's access log, by day, filtered by
 * machine (or pages) and outcome. */
export function AccessLog() {
  const log = useVault((s) => s.log);
  const session = useVault((s) => s.session);
  const machines = useStore((s) => s.machines);
  // Its filters are kept for the next visit.
  const [kept, setMachine] = usePersistentState('vault.log.machine', '');
  const [outcome, setOutcome] = usePersistentState('vault.log.outcome', '');
  const ids = [...new Set(log.map((a) => a.m || PAGE))];
  // A machine kept whose accesses are no longer in the log filters nothing.
  const machine = kept && log.length && !ids.includes(kept) ? '' : kept;
  const shown = log.filter(
    (a) => (!machine || (machine === PAGE ? !a.m : a.m === machine)) && (!outcome || (OUTCOME[a.result] ?? 'refused') === outcome),
  );
  const days = new Map<string, VaultAccess[]>();
  for (const a of shown.slice(0, MAX_SHOWN)) {
    const d = new Date(a.time).toLocaleDateString();
    days.set(d, [...(days.get(d) ?? []), a]);
  }
  const label = (m: string) => machines[m]?.label ?? m;
  /** An entry's menu: copy it or its names, filter by its machine, show
   * its terminal while it runs. */
  const entryMenu = (a: VaultAccess): MenuEntry[] => {
    const names = a.names ?? [];
    const out: MenuEntry[] = [];
    if (names.length) out.push({ label: t('vault.log.copyNames'), run: () => void copyWithFeedback(names.join(' ')) });
    out.push({
      label: t('vault.log.copyEntry'),
      run: () =>
        void copyWithFeedback(
          [new Date(a.time).toLocaleString(), resultText(a.result), toolText(a.tool), names.join(' '), whoText(a, label)]
            .filter(Boolean)
            .join(' · '),
        ),
    });
    out.push('sep', { label: t('vault.log.onlyMachine'), run: () => setMachine(a.m || PAGE) });
    if (liveTerminal(a)) out.push({ label: t('vault.log.showTerminal'), run: () => void actions.showTerminal(a.m!, a.terminal!) });
    return out;
  };
  usePanelHeader({
    scope: (
      <>
        <Dropdown
          className="vault-log-filter"
          aria-label={t('vault.log.machine')}
          label={t('vault.log.machine')}
          keepOrder
          items={[
            { value: '', label: t('vault.log.allMachines') },
            ...ids.map((m) => ({ value: m, label: m === PAGE ? t('vault.log.page') : label(m) })),
          ]}
          value={machine}
          onChange={setMachine}
        />
        <Dropdown
          className="vault-log-filter"
          aria-label={t('vault.log.outcome')}
          label={t('vault.log.outcome')}
          keepOrder
          items={[
            { value: '', label: t('vault.log.allOutcomes') },
            ...(['ok', 'asked', 'refused', 'info'] as const).map((o) => ({ value: o, label: t(`vault.outcome.${o}`) })),
          ]}
          value={outcome}
          onChange={setOutcome}
        />
      </>
    ),
  });
  return (
    <>
      {!shown.length ? (
        <EmptyState icon={<History />}>
          {log.length ? t('vault.noMatch') : session ? t('vault.log.empty') : t('vault.log.needsSession')}
        </EmptyState>
      ) : (
        <div className="vault-log">
          {[...days].map(([day, list]) => (
            <section key={day}>
              <h4 className="section-head">{day}</h4>
              <ul>
                {list.map((a, i) => (
                  <li
                    key={a.id ?? i}
                    className="vault-entry"
                    data-result={a.result}
                    data-outcome={OUTCOME[a.result] ?? 'refused'}
                    onContextMenu={(e) => openMenu(e, entryMenu(a))}
                  >
                    <span className="vault-entry-time mono">{new Date(a.time).toLocaleTimeString()}</span>
                    <span className="vault-entry-body">
                      <span className="vault-entry-line">
                        <Badge tone={OUTCOME_TONE[OUTCOME[a.result] ?? 'refused']}>{resultText(a.result)}</Badge>
                        <span className="vault-entry-tool">{toolText(a.tool)}</span>
                        {(a.count ?? 1) > 1 && <span className="muted">{t('vault.log.count', { count: a.count ?? 1 })}</span>}
                      </span>
                      {(a.names ?? []).length > 0 && (
                        <span className="ui-flow vault-entry-names">
                          {a.names!.map((n) => (
                            // A name shows its variable.
                            <Tooltip key={n} content={t('vault.log.showVariable')}>
                              <button type="button" className="link" onClick={() => showVariable(n)}>
                                <code>{n}</code>
                              </button>
                            </Tooltip>
                          ))}
                        </span>
                      )}
                      <Tooltip content={a.userAgent}>
                        <span className="vault-entry-who muted ellipsis">
                          <Who a={a} label={label} />
                        </span>
                      </Tooltip>
                      {(a.process ?? []).length > 0 && (
                        <Tooltip content={t('vault.log.process')}>
                          <span className="vault-entry-who muted ellipsis" data-process="">
                            {processText(a.process)}
                          </span>
                        </Tooltip>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {shown.length > MAX_SHOWN && (
            <p className="muted small" data-log-cut="">
              {t('vault.log.cut', { shown: MAX_SHOWN, total: shown.length })}
            </p>
          )}
        </div>
      )}
    </>
  );
}
