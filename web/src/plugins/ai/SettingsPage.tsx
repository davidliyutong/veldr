// The AI assistant's page in Settings (PluginSettingsDef.layout), in three
// tabs so settings are not buried under numbers:
//   - Settings: a summary of each task's model linking to Settings › AI
//     Providers › Purposes (where they are chosen) and Local models, then
//     opt-in agent subscriptions, commit messages, translation's default
//     language, dictation (push-to-talk, habits) and inline completion;
//   - Statistics: one period for all of it, chosen at the top, then
//     dictation's and completion's numbers and the requests' cost;
//   - Cache: the cached review explanations.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Copy, FolderOpen, Trash2 } from 'lucide-react';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { t, type MessageKey } from '../../i18n';
import { useSettings, type SettingDef } from '../../settings';
import { useStore } from '../../state/store';
import { useProviders } from '../../ai/providers';
import { nameOf } from '../../ai/labels';
import { parsePurpose } from '../../ai/types';
import type { PluginSettingsLayoutProps } from '../api';
import { FileOpenerService, serviceRegistry } from '../platform';
import { usePluginOn } from '../registry';
import {
  aiApi,
  aiErrorText,
  formatBytes,
  formatTokensCount,
  formatUsdMicros,
  isolationLabel,
  reasonText,
  taskLabel,
  type AiCacheFile,
  type AiCacheSummary,
  type AiStatsResponse,
  type AiTaskKind,
  type AiUsageResponse,
  type CompleteTotals,
  type DictationHabit,
  type DictationHabitsResponse,
  type UsageRange,
  type UsageTotals,
} from './api';
import { PushToTalkSetting } from './PushToTalkSetting';
import { useAi } from './state';
import { confirmDialog } from '../../dialog';
import {
  copyWithFeedback,
  disabledTriggerProps,
  IconButton,
  List,
  RowContent,
  Select,
  Table,
  TabPanel,
  Tabs,
  Tooltip,
  Truncate,
  undoToast,
  type DisabledReason,
  type TableColumn,
} from '../../ui';
import { SettingItem } from '../../components/settings/SettingItem';
import { AGENT_KINDS, oneShotIsolation } from '../../conversation/kinds';

type Tab = 'settings' | 'stats' | 'cache';

const TASKS: readonly AiTaskKind[] = ['commit', 'review', 'explain', 'translate', 'polish', 'complete', 'speech'];
const RANGES: readonly UsageRange[] = ['7d', '30d', '90d', '365d', 'all'];

/** A row of numbers by provider and model (completions', requests'). */
type CompleteRow = AiStatsResponse['complete']['byModel'][number];
type ModelUsage = AiUsageResponse['byModel'][number];
const modelKey = (r: { provider: string; model: string }) => `${r.provider}\0${r.model}`;

/** The column naming a row's provider and model (the provider alone when
 * the row has no model), sorted by that name. */
function providerModelColumn<T extends { provider: string; model: string }>(name: (id: string) => string): TableColumn<T> {
  const label = (r: T) => (r.model ? `${name(r.provider)} · ${r.model}` : name(r.provider));
  return {
    key: 'model',
    header: t('ai.usage.col.providerModel'),
    width: 'minmax(10rem, 2fr)',
    compare: (a, b) => label(a).localeCompare(label(b)),
    cell: (r) => <Truncate text={label(r)} />,
  };
}

/** A column of a number, at the end of its cell, sorted by its value. */
function numberColumn<T>(key: string, header: string, text: (r: T) => string, value: (r: T) => number): TableColumn<T> {
  return {
    key,
    header,
    width: 'minmax(6rem, 1fr)',
    align: 'end',
    compare: (a, b) => value(a) - value(b),
    cell: (r) => <Truncate text={text(r)} />,
  };
}

/** A usage row's requests (with how many failed), tokens and cost. */
function usageColumns<T extends UsageTotals>(): TableColumn<T>[] {
  return [
    numberColumn(
      'requests',
      t('ai.usage.requests'),
      (r) => t('ai.usage.okError', { n: r.requests, ok: r.ok, error: r.error }),
      (r) => r.requests,
    ),
    numberColumn(
      'tokens',
      t('ai.usage.tokens'),
      (r) => formatTokensCount(r.inputTokens + r.outputTokens),
      (r) => r.inputTokens + r.outputTokens,
    ),
    numberColumn(
      'cost',
      t('ai.usage.cost'),
      (r) => formatUsdMicros(r.costUsdMicros),
      (r) => r.costUsdMicros,
    ),
  ];
}

const pct = (n: number, d: number) => (d > 0 ? `${Math.round((n / d) * 100)}%` : '—');
const ms = (v?: number) => (v === undefined ? '—' : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);
const minutes = (v: number) => (v >= 60_000 ? `${Math.round(v / 60_000)} min` : `${Math.round(v / 1000)} s`);

export function AiSettingsPage({ defs, rows, lead, footer, machine, viewOnly }: PluginSettingsLayoutProps) {
  const aiOn = usePluginOn('ai');
  const status = useAi((s) => s.status);
  const refreshStatus = useAi((s) => s.refreshStatus);
  const allowOptIn = useSettings((s) => Boolean(s.values['ai.allowOptInSubscriptions']?.value));
  const [range, setRange] = useState<UsageRange>('30d');
  const [tab, setTab] = useState<Tab>('settings');
  useEffect(() => {
    if (!machine && aiOn) {
      void refreshStatus();
      void useProviders.getState().load();
    }
  }, [machine, aiOn, allowOptIn, refreshStatus]);
  if (machine) {
    return (
      <>
        {lead}
        {rows(defs)}
      </>
    );
  }
  const group = (g: string) => defs.filter((d) => d.group === g).map((d): SettingDef => ({ ...d, group: undefined }));
  const subRows = group('aiSubscriptions');
  // The agents whose tasks need the opt-in switch, set on their own pages.
  const optInAgents = AGENT_KINDS.filter((k) => oneShotIsolation(k.id) === 'opt_in');
  const tabs: Tab[] = aiOn ? ['settings', 'stats', 'cache'] : ['settings'];
  return (
    <div className="ai-settings">
      {lead}
      {tabs.length > 1 && (
        <Tabs<Tab>
          idBase="ai-settings"
          tabs={tabs.map((x) => ({ value: x, label: t(`ai.settings.tab.${x}` as MessageKey) }))}
          value={tab}
          aria-label={t('ai.title')}
          onChange={setTab}
        />
      )}
      {tab === 'stats' && aiOn ? (
        <TabPanel idBase="ai-settings" value="stats">
          <div className="ai-stats-range" data-stats-range="">
            <span className="muted small">{t('ai.usage.range')}</span>
            <Select<UsageRange>
              items={RANGES.map((r) => ({ value: r, label: t(`ai.usage.range.${r}` as MessageKey) }))}
              value={range}
              aria-label={t('ai.usage.range')}
              onChange={setRange}
            />
          </div>
          <section className="ai-settings-block">
            <h4 className="settings-group">{t('settings.group.aiSpeech')}</h4>
            <SpeechStats range={range} />
          </section>
          <section className="ai-settings-block">
            <h4 className="settings-group">{t('settings.group.aiComplete')}</h4>
            <CompleteStats range={range} />
          </section>
          <Usage range={range} />
        </TabPanel>
      ) : tab === 'cache' && aiOn ? (
        <TabPanel idBase="ai-settings" value="cache">
          <ReviewCache viewOnly={viewOnly} />
        </TabPanel>
      ) : (
        <TabPanel idBase="ai-settings" value="settings">
          <TaskModelsSummary hasRuntime={aiOn && Boolean(status?.runtime)} />
          {subRows.length > 0 && optInAgents.length > 0 && (
            <p className="setting-desc">
              {t('ai.settings.optInMoved')}{' '}
              {optInAgents.map((k, i) => (
                <span key={k.id}>
                  {i > 0 && ', '}
                  <button
                    type="button"
                    className="link"
                    onClick={() => useStore.getState().openSettings({ page: 'aiproviders', row: `provider:${k.id}` })}
                  >
                    {k.title}
                  </button>
                </span>
              ))}
            </p>
          )}
          <section className="ai-settings-block">
            <h4 className="settings-group">{t('settings.group.aiCommit')}</h4>
            {rows(group('aiCommit'))}
          </section>
          <section className="ai-settings-block">
            <h4 className="settings-group">{t('settings.group.aiTranslate')}</h4>
            {rows(group('aiTranslate'))}
          </section>
          <section className="ai-settings-block">
            <h4 className="settings-group">{t('settings.group.aiSpeech')}</h4>
            <PushToTalkSetting viewOnly={viewOnly} />
            {rows(group('aiSpeech'))}
            {aiOn && <DictationHabits viewOnly={viewOnly} />}
          </section>
          <section className="ai-settings-block">
            <h4 className="settings-group">{t('settings.group.aiComplete')}</h4>
            <p className="setting-desc">{t('ai.complete.tuningDesc')}</p>
            {rows(group('aiComplete'))}
          </section>
          {footer}
        </TabPanel>
      )}
    </div>
  );
}

/** Read-only summary of each task's assigned model and backup, isolation
 * tier, and status (the backup in use, and why), linking directly to AI
 * Providers › Purposes (and Local models for runtime) so model pickers and
 * runtime controls exist in one canonical place. */
function TaskModelsSummary({ hasRuntime }: { hasRuntime: boolean }) {
  const values = useSettings((s) => s.values);
  const status = useAi((s) => s.status);
  const providers = useProviders((s) => s.providers);
  const providerName = (id: string) => {
    const p = providers.find((x) => x.id === id);
    return p ? nameOf(p) : id;
  };
  return (
    <section className="ai-settings-block" data-ai-models-summary="">
      <div className="ai-settings-head">
        <h4 className="settings-group">{t('settings.group.aiModels')}</h4>
        <div className="ai-settings-actions">
          <button
            type="button"
            className="sm"
            onClick={() => useStore.getState().openSettings({ page: 'aiproviders', row: 'purpose.ai.commit' })}
          >
            {t('aiProviders.models.openPurposes')}
          </button>
          {hasRuntime && (
            <button
              type="button"
              className="sm ghost"
              onClick={() => useStore.getState().openSettings({ page: 'aiproviders', row: 'provider:local' })}
            >
              {t('aiProviders.models.manageRuntime')}
            </button>
          )}
        </div>
      </div>
      <p className="setting-desc">{t('aiProviders.models.configureInPurposes')}</p>
      <div className="ai-task-table">
        {TASKS.map((task) => {
          const key = `purpose.ai.${task}`;
          const value = String(values[key]?.value ?? '');
          const parsed = parsePurpose(value);
          const info = status?.tasks[task];
          const backup = value ? parsePurpose(String(values[`${key}.fallback`]?.value ?? '')) : undefined;
          const why =
            value && info && !info.ready && info.reason
              ? reasonText(info.reason)
              : value && info?.fallbackFrom
                ? t('ai.fallback.inUse', { why: reasonText(info.fallbackFrom.reason) })
                : undefined;
          const isolation = value && info?.isolation ? info.isolation : undefined;
          const named = (p: { provider: string; model: string }) =>
            p.model ? `${providerName(p.provider)} · ${p.model}` : providerName(p.provider);
          const assigned = parsed ? named(parsed) : t('aiProviders.models.notConfigured');
          return (
            <SettingItem
              key={task}
              className="ai-task-row"
              data-key={key}
              title={taskLabel(task)}
              badges={
                isolation && (
                  <Tooltip content={t(`ai.isolation.${isolation}.desc` as MessageKey)}>
                    <span className="ai-isolation-badge small muted" data-isolation={isolation}>
                      {isolationLabel(isolation)}
                    </span>
                  </Tooltip>
                )
              }
              description={
                (why || backup) && (
                  <>
                    {backup && <span className="ai-task-backup">{t('ai.fallback.named', { source: named(backup) })}</span>}
                    {why && <span className="ai-task-why">{why}</span>}
                  </>
                )
              }
              control={
                <button
                  type="button"
                  className="link small ai-task-model"
                  onClick={() => useStore.getState().openSettings({ page: 'aiproviders', row: key })}
                >
                  {assigned}
                </button>
              }
            />
          );
        })}
      </div>
    </section>
  );
}

function useStats(range: UsageRange): AiStatsResponse | undefined {
  const [stats, setStats] = useState<AiStatsResponse>();
  useEffect(() => {
    const ac = new AbortController();
    void aiApi
      .stats(range, ac.signal)
      .then(setStats)
      .catch(() => {});
    return () => ac.abort();
  }, [range]);
  return stats;
}

function Kpi({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <Tooltip content={hint}>
      <div className="ai-kpi">
        <span className="muted small">{label}</span>
        <strong>{value}</strong>
      </div>
    </Tooltip>
  );
}

/** The latency buckets as bars (under 100 ms … 6.4 s and more). */
function LatencyBars({ buckets }: { buckets: readonly number[] }) {
  const max = Math.max(1, ...buckets);
  const labels = ['<0.1s', '<0.2s', '<0.4s', '<0.8s', '<1.6s', '<3.2s', '<6.4s', '≥6.4s'];
  return (
    <div className="ai-latency" role="img" aria-label={t('ai.stats.latency')}>
      {buckets.map((n, i) => (
        <Tooltip key={i} content={`${labels[i]}: ${n}`}>
          <div className="ai-latency-col">
            <div className="ai-latency-bar" style={{ height: `${Math.round((n / max) * 100)}%` }} />
            <span className="ai-latency-label small muted">{labels[i]}</span>
          </div>
        </Tooltip>
      ))}
    </div>
  );
}

/** What the numbers suggest changing, in plain words. */
function completeHints(c: CompleteTotals): string[] {
  const out: string[] = [];
  if (c.p50Ms !== undefined && c.p50Ms > 1500) out.push(t('ai.stats.hint.slow'));
  if (c.requests >= 20 && c.cancel / c.requests > 0.5) out.push(t('ai.stats.hint.cancelled'));
  if (c.timeout > 0 && c.requests > 0 && c.timeout / c.requests > 0.1) out.push(t('ai.stats.hint.timeouts'));
  if (c.shown >= 20 && c.accepted / c.shown < 0.1) out.push(t('ai.stats.hint.rarelyAccepted'));
  return out;
}

function CompleteStats({ range }: { range: UsageRange }) {
  const stats = useStats(range);
  const providers = useProviders((s) => s.providers);
  const c = stats?.complete.totals;
  if (!c || c.requests === 0) return <p className="muted small">{t('ai.stats.none')}</p>;
  const name = (id: string) => {
    const p = providers.find((x) => x.id === id);
    return p ? nameOf(p) : id;
  };
  return (
    <div className="ai-stats-card">
      <div className="ai-usage-kpis">
        <Kpi label={t('ai.stats.requests')} value={String(c.requests)} />
        <Kpi label={t('ai.stats.p50')} value={ms(c.p50Ms)} />
        <Kpi label={t('ai.stats.p90')} value={ms(c.p90Ms)} />
        <Kpi label={t('ai.stats.acceptRate')} value={pct(c.accepted + c.partial, c.shown)} hint={t('ai.stats.acceptRateHint')} />
        <Kpi label={t('ai.stats.cancelRate')} value={pct(c.cancel, c.requests)} hint={t('ai.stats.cancelRateHint')} />
      </div>
      <LatencyBars buckets={c.latency} />
      {stats.complete.byModel.length > 1 && (
        <Table<CompleteRow>
          label={t('ai.stats.byModel')}
          items={stats.complete.byModel}
          getKey={modelKey}
          textValue={(r) => `${name(r.provider)} · ${r.model}`}
          columns={[
            providerModelColumn(name),
            numberColumn(
              'requests',
              t('ai.stats.requests'),
              (r) => String(r.requests),
              (r) => r.requests,
            ),
            numberColumn(
              'p50',
              t('ai.stats.p50'),
              (r) => ms(r.p50Ms),
              (r) => r.p50Ms ?? -1,
            ),
            numberColumn(
              'accepted',
              t('ai.stats.acceptRate'),
              (r) => pct(r.accepted + r.partial, r.shown),
              (r) => (r.shown ? (r.accepted + r.partial) / r.shown : -1),
            ),
          ]}
        />
      )}
      {completeHints(c).map((h) => (
        <p key={h} className="small ai-stats-hint">
          {h}
        </p>
      ))}
    </div>
  );
}

function SpeechStats({ range }: { range: UsageRange }) {
  const stats = useStats(range);
  const s = stats?.speech;
  if (!s || s.sessions === 0) return <p className="muted small">{t('ai.stats.speechNone')}</p>;
  return (
    <div className="ai-stats-card">
      <div className="ai-usage-kpis">
        <Kpi label={t('ai.stats.sessions')} value={String(s.sessions)} />
        <Kpi label={t('ai.stats.audio')} value={minutes(s.audioMs)} />
        <Kpi label={t('ai.stats.chars')} value={formatTokensCount(s.chars)} />
        <Kpi label={t('ai.stats.finalP50')} value={ms(s.p50Ms)} hint={t('ai.stats.finalHint')} />
        <Kpi label={t('ai.stats.undoRate')} value={pct(s.undos, s.inserts)} />
      </div>
      <p className="small muted">
        {t('ai.stats.surfaces', {
          chat: s.bySurface.chat.inserts,
          terminal: s.bySurface.terminal.inserts,
          editor: s.bySurface.editor.inserts,
          polished: s.polished,
        })}
      </p>
    </div>
  );
}

/** A dictation's row: its id, else (a hub of an earlier release) what it
 * holds. */
const habitKey = (h: DictationHabit) => (h.id !== undefined ? String(h.id) : `${h.at}\0${h.raw}\0${h.final}`);

/** The user's last dictations polishing learns from: how many, each
 * (kept, heard) when shown in the kit's List, each forgotten alone (its
 * button, its menu, Delete), and Clear. */
function DictationHabits({ viewOnly }: { viewOnly: boolean }) {
  const habitsRev = useAi((s) => s.habitsRev);
  const [data, setData] = useState<DictationHabitsResponse>();
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const load = useCallback(async () => {
    try {
      setData(await aiApi.habits());
    } catch {
      // the plugin may be off
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load, habitsRev]);
  if (!Array.isArray(data?.habits)) return null;
  const n = data.habits.length;
  // One goes at once; Undo keeps it again, as just kept.
  const forget = (h: DictationHabit) => {
    if (h.id === undefined) return;
    setError(undefined);
    void aiApi.deleteHabit(h.id).then(
      () => {
        setData((d) => d && { ...d, habits: d.habits.filter((x) => x.id !== h.id) });
        undoToast(t('ai.speech.habits.forgotten'), () => aiApi.addHabit({ surface: h.surface, raw: h.raw, final: h.final }).then(load));
      },
      (e) => setError(aiErrorText(e)),
    );
  };
  const clearReason: DisabledReason | undefined = busy ? 'running' : undefined;
  return (
    <SettingItem
      className="ai-habits"
      title={t('ai.speech.habits.title')}
      description={t('ai.speech.habits.desc', { n: data.limit, days: data.days })}
      control={
        <div className="ai-habits-tools">
          <span className="small muted">{n > 0 ? t('ai.speech.habits.count', { n }) : t('ai.speech.habits.none')}</span>
          {n > 0 && (
            <button type="button" className="ghost sm" aria-expanded={shown} onClick={() => setShown((v) => !v)}>
              {shown ? <ChevronDown /> : <ChevronRight />} {t(shown ? 'ai.speech.habits.hide' : 'ai.speech.habits.show')}
            </button>
          )}
          {n > 0 && !viewOnly && (
            <Tooltip disabledReason={clearReason}>
              <button
                type="button"
                className="ghost sm"
                {...disabledTriggerProps(clearReason)}
                onClick={async () => {
                  if (
                    !(await confirmDialog({
                      title: t('ai.speech.habits.clearTitle'),
                      message: t('ai.speech.habits.clearMessage'),
                      confirm: t('ai.speech.habits.clear'),
                      danger: true,
                    }))
                  )
                    return;
                  setBusy(true);
                  setError(undefined);
                  void aiApi
                    .clearHabits()
                    .then(load, (e) => setError(aiErrorText(e)))
                    .finally(() => setBusy(false));
                }}
              >
                <Trash2 /> {t('ai.speech.habits.clear')}
              </button>
            </Tooltip>
          )}
        </div>
      }
      wide={
        shown &&
        n > 0 && (
          <List<DictationHabit>
            className="ai-habits-list"
            label={t('ai.speech.habits.title')}
            items={data.habits}
            getKey={habitKey}
            textValue={(h) => h.final}
            // Delete forgets the row (Undo keeps it again); its menu and
            // its button too. Hubs of earlier releases give no id to forget by.
            {...(viewOnly
              ? {}
              : {
                  onDelete: ({ items }: { items: DictationHabit[] }) => items.forEach(forget),
                  rowMenu: ({ items }: { items: DictationHabit[] }): MenuEntry[] =>
                    items.some((h) => h.id !== undefined)
                      ? [{ label: t('ai.speech.habits.forget'), icon: <Trash2 />, danger: true, run: () => items.forEach(forget) }]
                      : [],
                  rowActions: (h: DictationHabit) =>
                    h.id !== undefined && <IconButton icon={Trash2} label={t('ai.speech.habits.forget')} onPress={() => forget(h)} />,
                })}
            renderRow={(h) => (
              <RowContent
                title={<Truncate text={`${t('ai.speech.habits.kept')}: ${h.final}`} />}
                meta={<Truncate text={`${t('ai.speech.habits.heard')}: ${h.raw}`} />}
              />
            )}
          />
        )
      }
    >
      {error && (
        <div className="small error" role="alert">
          {error}
        </div>
      )}
    </SettingItem>
  );
}

/** A Clear button of the cache's rows; reason says why it cannot act. */
function ClearButton({ reason, onPress }: { reason: DisabledReason | undefined; onPress(): void }) {
  return (
    <Tooltip disabledReason={reason}>
      <button type="button" className="sm ghost" onClick={onPress} {...disabledTriggerProps(reason)}>
        {t('ai.cache.clear')}
      </button>
    </Tooltip>
  );
}

/** The cached review explanations: totals, then machine → repository →
 * file, each clearable. */
function ReviewCache({ viewOnly }: { viewOnly: boolean }) {
  const machines = useStore((s) => s.machines);
  const cacheRev = useAi((s) => s.cacheRev);
  const [cache, setCache] = useState<AiCacheSummary>();
  const [open, setOpen] = useState<Record<string, AiCacheFile[] | 'loading'>>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();
  const load = useCallback(async () => {
    try {
      setCache(await aiApi.cache());
    } catch {
      // the plugin may be off
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load, cacheRev]);
  const groups = useMemo(() => {
    const map = new Map<
      string,
      { machine: string; entries: number; bytes: number; repos: { repo: string; entries: number; bytes: number }[] }
    >();
    for (const s of cache?.scopes ?? []) {
      const g = map.get(s.machine) ?? { machine: s.machine, entries: 0, bytes: 0, repos: [] };
      g.entries += s.entries;
      g.bytes += s.bytes;
      g.repos.push({ repo: s.repo, entries: s.entries, bytes: s.bytes });
      map.set(s.machine, g);
    }
    return [...map.values()];
  }, [cache?.scopes]);
  const clear = async (req: Parameters<typeof aiApi.clearCache>[0]) => {
    if (viewOnly || busy) return;
    // More than one file's explanations: they are made again, at a cost.
    if (
      req.scope !== 'file' &&
      !(await confirmDialog({
        title: t('ai.cache.clearTitle'),
        message: t('ai.cache.clearMessage'),
        confirm: t('ai.cache.clearConfirm'),
        danger: true,
      }))
    )
      return;
    setBusy(true);
    setNotice(undefined);
    try {
      const r = await aiApi.clearCache(req);
      setNotice(t('ai.cache.cleared', { n: r.removed }));
      setOpen({});
      await load();
    } catch (e) {
      setNotice(aiErrorText(e));
    } finally {
      setBusy(false);
    }
  };
  const toggleRepo = async (m: string, repo: string) => {
    const k = `${m}\0${repo}`;
    if (open[k]) {
      setOpen(({ [k]: _, ...rest }) => rest);
      return;
    }
    setOpen((o) => ({ ...o, [k]: 'loading' }));
    try {
      const r = await aiApi.cacheFiles(m, repo);
      setOpen((o) => ({ ...o, [k]: r.files }));
    } catch {
      setOpen(({ [k]: _, ...rest }) => rest);
    }
  };
  // Why Clear cannot act: view only, clearing already, or (Clear All) nothing cached.
  const clearReason: DisabledReason | undefined = viewOnly ? 'viewOnly' : busy ? 'running' : undefined;
  const clearAllReason: DisabledReason | undefined = clearReason ?? (cache?.totalEntries ? undefined : { text: t('ai.cache.empty') });
  return (
    <section className="ai-settings-block">
      <div className="ai-settings-head">
        <h4 className="settings-group">{t('ai.cache.title')}</h4>
        <Tooltip disabledReason={clearAllReason}>
          <button type="button" className="sm" onClick={() => void clear({ scope: 'all' })} {...disabledTriggerProps(clearAllReason)}>
            <Trash2 aria-hidden /> {t('ai.cache.clearAll')}
          </button>
        </Tooltip>
      </div>
      <p className="setting-desc">
        {t('ai.cache.summary', {
          entries: cache?.totalEntries ?? 0,
          used: formatBytes(cache?.totalBytes ?? 0),
          max: formatBytes(cache?.maxBytes ?? 0),
          days: cache?.ttlDays ?? 30,
        })}
      </p>
      {notice && <p className="small">{notice}</p>}
      <div className="ai-cache-tree">
        {groups.map((g) => (
          <div key={g.machine} className="ai-cache-machine small">
            <div className="ai-cache-row ai-cache-machine-head">
              <strong className="ellipsis">{machines[g.machine]?.label ?? g.machine}</strong>
              <span className="spacer" />
              <span className="muted">{t('ai.cache.count', { n: g.entries, size: formatBytes(g.bytes) })}</span>
              <ClearButton reason={clearReason} onPress={() => void clear({ scope: 'machine', machine: g.machine })} />
            </div>
            {g.repos.map((r) => {
              const k = `${g.machine}\0${r.repo}`;
              const files = open[k];
              return (
                <div key={k} className="ai-cache-repo">
                  <div
                    className="ai-cache-row"
                    onContextMenu={(e) => {
                      const opener = serviceRegistry.peek(FileOpenerService);
                      const entries: MenuEntry[] = [
                        { label: t('ai.cache.copyPath'), icon: <Copy />, run: () => void copyWithFeedback(r.repo) },
                        ...(opener
                          ? [
                              {
                                label: t('ai.cache.reveal'),
                                icon: <FolderOpen />,
                                run: () => opener.openFolderInExplorer(g.machine, r.repo),
                              },
                            ]
                          : []),
                        'sep',
                        {
                          label: t('ai.cache.clear'),
                          icon: <Trash2 />,
                          danger: true,
                          disabled: viewOnly || busy,
                          run: () => void clear({ scope: 'repo', machine: g.machine, repo: r.repo }),
                        },
                      ];
                      openMenu(e, entries);
                    }}
                  >
                    <IconButton
                      icon={files ? ChevronDown : ChevronRight}
                      label={t(files ? 'ai.cache.hideFiles' : 'ai.cache.showFiles')}
                      expanded={!!files}
                      onPress={() => void toggleRepo(g.machine, r.repo)}
                    />
                    <Truncate className="ai-cache-path" text={r.repo} />
                    <span className="muted">{t('ai.cache.count', { n: r.entries, size: formatBytes(r.bytes) })}</span>
                    <ClearButton reason={clearReason} onPress={() => void clear({ scope: 'repo', machine: g.machine, repo: r.repo })} />
                  </div>
                  {files === 'loading' && <div className="muted small ai-cache-file">{t('ai.running')}</div>}
                  {Array.isArray(files) &&
                    files.map((f) => (
                      <div
                        key={f.path}
                        className="ai-cache-row ai-cache-file"
                        onContextMenu={(e) => {
                          const full = r.repo.endsWith('/') ? `${r.repo}${f.path}` : `${r.repo}/${f.path}`;
                          const opener = serviceRegistry.peek(FileOpenerService);
                          const entries: MenuEntry[] = [
                            { label: t('ai.cache.copyPath'), icon: <Copy />, run: () => void copyWithFeedback(full) },
                            ...(opener
                              ? [
                                  {
                                    label: t('ai.cache.openFile'),
                                    icon: <FolderOpen />,
                                    run: () => void opener.openEditor(g.machine, full),
                                  },
                                ]
                              : []),
                            'sep',
                            {
                              label: t('ai.cache.clear'),
                              icon: <Trash2 />,
                              danger: true,
                              disabled: viewOnly || busy,
                              run: () => void clear({ scope: 'file', machine: g.machine, repo: r.repo, path: f.path }),
                            },
                          ];
                          openMenu(e, entries);
                        }}
                      >
                        <Truncate className="ai-cache-path" text={f.path} />
                        <span className="muted">{t('ai.cache.count', { n: f.entries, size: formatBytes(f.bytes) })}</span>
                        <ClearButton
                          reason={clearReason}
                          onPress={() => void clear({ scope: 'file', machine: g.machine, repo: r.repo, path: f.path })}
                        />
                      </div>
                    ))}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </section>
  );
}

function Usage({ range }: { range: UsageRange }) {
  const providers = useProviders((s) => s.providers);
  const [usage, setUsage] = useState<AiUsageResponse>();
  useEffect(() => {
    const ac = new AbortController();
    void aiApi
      .usage(range, ac.signal)
      .then(setUsage)
      .catch(() => {});
    return () => ac.abort();
  }, [range]);
  const name = (id: string) => {
    const p = providers.find((x) => x.id === id);
    return p ? nameOf(p) : id;
  };
  return (
    <section className="ai-settings-block">
      <h4 className="settings-group">{t('ai.usage.title')}</h4>
      <div className="ai-usage-kpis">
        <Kpi label={t('ai.usage.requests')} value={String(usage?.totals.requests ?? 0)} />
        <Kpi label={t('ai.usage.tokens')} value={formatTokensCount((usage?.totals.inputTokens ?? 0) + (usage?.totals.outputTokens ?? 0))} />
        <Kpi label={t('ai.usage.cost')} value={formatUsdMicros(usage?.totals.costUsdMicros ?? 0)} hint={t('ai.usage.costHint')} />
        <Kpi label={t('ai.usage.cacheHits')} value={String(usage?.totals.cacheHits ?? 0)} />
      </div>
      {(usage?.byTask.length ?? 0) > 0 && (
        <Table<UsageTotals & { task: string }>
          label={t('ai.usage.byTask')}
          items={usage!.byTask}
          getKey={(r) => r.task}
          textValue={(r) => taskLabel(r.task)}
          columns={[
            {
              key: 'task',
              header: t('ai.usage.col.task'),
              width: 'minmax(8rem, 2fr)',
              compare: (a, b) => taskLabel(a.task).localeCompare(taskLabel(b.task)),
              cell: (r) => <Truncate text={taskLabel(r.task)} />,
            },
            ...usageColumns(),
          ]}
        />
      )}
      {(usage?.byModel.length ?? 0) > 0 && (
        <div data-usage-table="models">
          <Table<ModelUsage>
            label={t('ai.usage.byModel')}
            items={usage!.byModel}
            getKey={modelKey}
            textValue={(r) => (r.model ? `${name(r.provider)} · ${r.model}` : name(r.provider))}
            columns={[providerModelColumn(name), ...usageColumns()]}
          />
        </div>
      )}
    </section>
  );
}
