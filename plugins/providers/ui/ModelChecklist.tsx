// The models of a provider, each checked when it is shown wherever a model
// is chosen (the chat composer, the AI page's purposes): the kit's List in
// its selection mode, always on (a checklist, as a preset's workspaces), so
// the keys and the selection bar (Select All with its name, the count) are
// every list's (docs/features/52-ui-components.md#selection). Every change
// is saved at once. Whether models the provider lists later show too is a
// switch of its own (on: an empty list, every model); at least one model
// stays shown, and a change that would hide them all is refused on the
// spot, the boxes as saved. A filter once the list is long (Select All then
// takes the models it shows, and the others keep their boxes), Refresh, and
// a model added by hand for providers that do not list theirs.
//
// Shift+click takes the rows from the last one clicked and sets them as
// the row clicked turns, keeping the others: here a change is saved, and a
// range that replaced the selection would hide every other model.

import { useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { Plus, RefreshCw, X } from 'lucide-react';
import { locale, t } from '@host/i18n';
import { disabledReasonText, disabledTriggerProps, IconButton, List, Spinner, Switch, Tooltip, type DisabledReason } from '@workspace/ui';
import { rangeOf, type Selection } from '@workspace/ui/selection';
import type { SelectionStore } from '@workspace/ui/useSelection';
import { modelsFetchedAt, type ModelsState } from '@host/owned/providers';
import { MODEL_ID_RE, type ModelInfo } from '../shared/contract.ts';

/** Lists longer than this get a filter. */
const FILTER_AT = 6;

/** The selection mode of a checklist: always on, no Done (the page's
 * changes are saved as they are made), Escape left to the page. */
const CHECKING = { on: true, fixed: true, set: () => {} } as const;

function formatTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return d.toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch {
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }
}

export interface ModelChecklistProps {
  models: readonly ModelInfo[];
  /** The catalog's discovery state (loading, refreshing, timestamp, error). */
  catalog?: ModelsState;
  /** The models shown; empty shows every one. */
  visible: readonly string[];
  onChange(visible: string[]): void;
  /** Added by hand: they get a remove button. */
  manual?: readonly string[];
  onAddManual?(id: string): void;
  onRemoveManual?(id: string): void;
  disabledReason?: DisabledReason;
  onRefresh?(): void;
  /** Beside Refresh (the machine an agent's list is read on). */
  tools?: ReactNode;
  /** Shown when there are no models. */
  empty?: string;
  /** Per model, what to show after it (an install state). */
  extra?(m: ModelInfo): ReactNode;
}

export function ModelChecklist(p: ModelChecklistProps) {
  const [filter, setFilter] = useState('');
  const [hint, setHint] = useState<string>();
  const [adding, setAdding] = useState('');
  const reason: DisabledReason | undefined = p.disabledReason;
  const all = p.models;
  const ids = useMemo(() => all.map((m) => m.id), [all]);
  const visibleSet = useMemo(() => new Set(p.visible), [p.visible]);
  const allShown = p.visible.length === 0;
  const checked = (id: string) => allShown || visibleSet.has(id);
  const shownCount = allShown ? all.length : all.filter((m) => visibleSet.has(m.id)).length;
  const q = filter.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      q
        ? all.filter((m) => m.id.toLowerCase().includes(q) || m.name?.toLowerCase().includes(q) || m.description?.toLowerCase().includes(q))
        : all,
    [all, q],
  );
  const current = () => new Set(allShown ? ids : p.visible);

  // Saves the models shown; every one, with later ones too, only through
  // the switch (an explicit list otherwise, even when it names them all).
  const save = (next: Set<string>) => {
    setHint(undefined);
    if (reason !== undefined) {
      setHint(disabledReasonText(reason));
      return;
    }
    if (next.size === 0) {
      setHint(t('providers.models.keepOne'));
      return;
    }
    const ordered = ids.filter((x) => next.has(x));
    for (const x of next) if (!ordered.includes(x)) ordered.push(x);
    p.onChange(ordered);
  };
  const setFollowNew = (on: boolean) => {
    setHint(undefined);
    p.onChange(on ? [] : ids);
  };

  // The list's selection is the models shown among those the filter lets
  // through; a change keeps the boxes of the others. The keyboard's place
  // stays the list's.
  const [cursor, setCursor] = useState<{ cursor?: string; anchor?: string }>({});
  const filteredIds = useMemo(() => filtered.map((m) => m.id), [filtered]);
  const store: SelectionStore = useMemo(
    () => ({
      value: { selection: filteredIds.filter((id) => allShown || visibleSet.has(id)), ...cursor },
      set: (s: Selection) => {
        setCursor({ cursor: s.cursor, anchor: s.anchor });
        const want = new Set(s.selection);
        const cur = current();
        let changed = false;
        for (const id of filteredIds) {
          if (want.has(id) === cur.has(id)) continue;
          changed = true;
          if (want.has(id)) cur.add(id);
          else cur.delete(id);
        }
        if (changed) save(cur);
      },
    }),
    // current() and save() read the props of this render.
    [filteredIds, allShown, visibleSet, cursor, reason, ids, p.onChange],
  );

  // Shift+click: the rows from the last one clicked, on or off as the row
  // clicked turns, the others as they are (see the header). Taken before
  // the list's own click, which then does nothing (a handled click).
  const anchor = useRef<string | undefined>(undefined);
  anchor.current = cursor.anchor;
  const onClickCapture = (e: MouseEvent<HTMLDivElement>) => {
    if (!e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target as Element;
    if (target.closest('button, input, a')) return;
    const id = target.closest('[role="row"][data-sel-id]')?.getAttribute('data-sel-id');
    if (id === null || id === undefined) return;
    e.preventDefault();
    const cur = current();
    const on = !cur.has(id);
    const range = anchor.current !== undefined ? rangeOf(filteredIds, anchor.current, id) : [id];
    for (const x of range) {
      if (on) cur.add(x);
      else cur.delete(x);
    }
    setCursor({ cursor: id, anchor: id });
    save(cur);
  };

  const loading = p.catalog?.status === 'loading';
  const refreshing = p.catalog?.status === 'refreshing';
  const fetchedAt = modelsFetchedAt(p.catalog);
  const error = p.catalog?.status === 'error' ? p.catalog.error : undefined;

  const addValid = MODEL_ID_RE.test(adding.trim()) && !ids.includes(adding.trim());
  const refreshReason: DisabledReason | undefined = reason ?? (refreshing ? 'running' : undefined);

  return (
    <div className="model-checklist" data-model-checklist="">
      <div className="model-checklist-head">
        <span className="setting-title">{t('providers.models.title')}</span>
        <span className="spacer" />
        {p.tools}
        {p.onRefresh && (
          <Tooltip disabledReason={refreshReason}>
            <button type="button" className="sm" onClick={p.onRefresh} {...disabledTriggerProps(refreshReason)}>
              {refreshing ? <Spinner /> : <RefreshCw aria-hidden />}
              {refreshing ? t('providers.models.refreshing') : t('providers.models.refresh')}
            </button>
          </Tooltip>
        )}
      </div>
      <div className="setting-desc">{t('providers.models.desc')}</div>
      {(fetchedAt || all.length > 0) && (
        <div className="model-checklist-meta muted small">
          {all.length > 0 && <span className="ellipsis">{t('providers.models.count', { shown: shownCount, total: all.length })}</span>}
          {fetchedAt && <span className="ellipsis">{t('providers.models.readAt', { when: formatTime(fetchedAt) })}</span>}
        </div>
      )}
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
      {hint && (
        <p className="setting-note warning small" role="note">
          {hint}
        </p>
      )}
      {all.length > 0 && (
        <div className="model-checklist-follow">
          <span className="small">{t('providers.models.followNew')}</span>
          <Switch
            checked={allShown}
            disabled={reason !== undefined}
            title={reason !== undefined ? disabledReasonText(reason) : undefined}
            aria-label={t('providers.models.followNew')}
            onChange={(on) => setFollowNew(on)}
          />
        </div>
      )}
      {all.length > FILTER_AT && (
        <input
          type="search"
          className="settings-input model-checklist-filter"
          value={filter}
          placeholder={t('providers.models.filter')}
          aria-label={t('providers.models.filter')}
          onChange={(e) => setFilter(e.target.value)}
        />
      )}
      {loading && all.length === 0 ? (
        <p className="muted small">{t('providers.models.loading')}</p>
      ) : all.length === 0 ? (
        <p className="muted small">{p.empty ?? t('providers.models.none')}</p>
      ) : filtered.length === 0 ? (
        <p className="muted small">{t('providers.models.noMatch', { query: filter.trim() })}</p>
      ) : (
        <div className="model-checklist-list" onClickCapture={onClickCapture}>
          <List<ModelInfo>
            label={t('providers.models.title')}
            items={filtered}
            getKey={(m) => m.id}
            textValue={(m) => m.name ?? m.id}
            multiple
            selection={store}
            selectionMode={CHECKING}
            renderRow={(m) => (
              <span className={['model-checklist-info', !checked(m.id) && 'unchecked'].filter(Boolean).join(' ')} data-model={m.id}>
                <span className="ellipsis">{m.name ?? m.id}</span>
                {m.name && m.name !== m.id && <code className="model-checklist-id ellipsis">{m.id}</code>}
                {m.description && <span className="muted small ellipsis model-checklist-description">{m.description}</span>}
                {p.extra?.(m)}
              </span>
            )}
            rowActions={(m) =>
              p.manual?.includes(m.id) && p.onRemoveManual && reason === undefined ? (
                <IconButton
                  icon={X}
                  label={t('providers.models.removeManual')}
                  onPress={() => p.onRemoveManual?.(m.id)}
                  data-remove-model=""
                />
              ) : null
            }
          />
        </div>
      )}
      {p.onAddManual && reason === undefined && (
        <form
          className="model-checklist-add"
          onSubmit={(e) => {
            e.preventDefault();
            if (!addValid) return;
            p.onAddManual?.(adding.trim());
            setAdding('');
          }}
        >
          <input
            className="settings-input"
            value={adding}
            placeholder={t('providers.models.addPlaceholder')}
            aria-label={t('providers.models.addPlaceholder')}
            onChange={(e) => setAdding(e.target.value)}
          />
          <button type="submit" className="sm" disabled={!addValid}>
            <Plus aria-hidden /> {t('providers.models.add')}
          </button>
        </form>
      )}
    </div>
  );
}
