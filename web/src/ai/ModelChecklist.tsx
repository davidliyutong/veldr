// The models of a provider, each with a box that shows it wherever a
// model is chosen (the chat composer, the AI page's purposes). Whether
// models the provider lists later show too is a switch of its own (on: an
// empty list, every model); at least one model stays shown, and a change
// that would hide them all is refused on the spot, the boxes as saved. A
// filter once the list is long, Select All and Deselect All (of the
// filtered ones), Refresh, and a model added by hand for providers that do
// not list theirs.

import { useMemo, useRef, useState, type ReactNode } from 'react';
import { Plus, RefreshCw, X } from 'lucide-react';
import { locale, t } from '../i18n';
import { Spinner, Switch } from '../ui';
import { rangeOf } from '../ui/selection';
import type { ModelInfo } from './types';

/** Lists longer than this get a filter. */
const FILTER_AT = 6;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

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
  /** The models shown; empty shows every one. */
  visible: readonly string[];
  onChange(visible: string[]): void;
  /** Added by hand: they get a remove button. */
  manual?: readonly string[];
  onAddManual?(id: string): void;
  onRemoveManual?(id: string): void;
  disabled?: boolean;
  onRefresh?(): void;
  refreshing?: boolean;
  loading?: boolean;
  fetchedAt?: string;
  error?: string;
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
  const all = p.models;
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
  const ids = all.map((m) => m.id);
  const current = () => new Set(allShown ? ids : p.visible);

  // Saves the models shown; every one, with later ones too, only through
  // the switch (an explicit list otherwise, even when it names them all).
  const save = (next: Set<string>) => {
    setHint(undefined);
    if (next.size === 0) {
      setHint(t('aiProviders.models.keepOne'));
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

  // With Shift, a box takes the rows from the last one clicked with it,
  // among the rows shown (a provider lists hundreds of models).
  const anchor = useRef<string | undefined>(undefined);
  const shift = useRef(false);
  const toggle = (id: string) => {
    if (p.disabled) return;
    const cur = current();
    const on = !cur.has(id);
    const range =
      shift.current && anchor.current !== undefined
        ? rangeOf(
            filtered.map((m) => m.id),
            anchor.current,
            id,
          )
        : [id];
    for (const x of range) {
      if (on) cur.add(x);
      else cur.delete(x);
    }
    anchor.current = id;
    shift.current = false;
    save(cur);
  };
  const selectShown = () => {
    if (!q) return allShown ? undefined : save(new Set(ids));
    const cur = current();
    for (const m of filtered) cur.add(m.id);
    save(cur);
  };
  const deselectShown = () => {
    const cur = current();
    for (const m of filtered) cur.delete(m.id);
    save(cur);
  };
  const target = q ? filtered : all;
  const allTargetChecked = target.length > 0 && target.every((m) => checked(m.id));
  const anyTargetChecked = target.some((m) => checked(m.id));
  const addValid = MODEL_RE.test(adding.trim()) && !ids.includes(adding.trim());

  return (
    <div data-model-checklist="">
      <div className="model-checklist-head">
        <span className="setting-title">{t('aiProviders.models.title')}</span>
        <span className="spacer" />
        {p.tools}
        {p.onRefresh && (
          <button type="button" className="sm" disabled={p.disabled || p.refreshing} onClick={p.onRefresh}>
            {p.refreshing ? <Spinner /> : <RefreshCw aria-hidden />}
            {p.refreshing ? t('aiProviders.models.refreshing') : t('aiProviders.models.refresh')}
          </button>
        )}
      </div>
      <div className="setting-desc">{t('aiProviders.models.desc')}</div>
      {(p.fetchedAt || all.length > 0) && (
        <div className="model-checklist-meta muted small">
          {all.length > 0 && <span>{t('aiProviders.models.count', { shown: shownCount, total: all.length })}</span>}
          {p.fetchedAt && <span>{t('aiProviders.models.readAt', { when: formatTime(p.fetchedAt) })}</span>}
          {all.length > 0 && !p.disabled && (
            <span className="model-checklist-bulk">
              <button type="button" className="ghost sm" disabled={allTargetChecked} onClick={selectShown}>
                {t(q ? 'aiProviders.models.selectShown' : 'aiProviders.models.selectAll')}
              </button>
              <button type="button" className="ghost sm" disabled={!anyTargetChecked} onClick={deselectShown}>
                {t(q ? 'aiProviders.models.deselectShown' : 'aiProviders.models.deselectAll')}
              </button>
            </span>
          )}
        </div>
      )}
      {p.error && (
        <p className="error small" role="alert">
          {p.error}
        </p>
      )}
      {hint && (
        <p className="setting-note warning small" role="note">
          {hint}
        </p>
      )}
      {all.length > 0 && (
        <div className="model-checklist-follow">
          <span className="small">{t('aiProviders.models.followNew')}</span>
          <Switch
            checked={allShown}
            disabled={p.disabled}
            aria-label={t('aiProviders.models.followNew')}
            onChange={(on) => setFollowNew(on)}
          />
        </div>
      )}
      {all.length > FILTER_AT && (
        <input
          type="search"
          className="settings-input model-checklist-filter"
          value={filter}
          placeholder={t('aiProviders.models.filter')}
          aria-label={t('aiProviders.models.filter')}
          onChange={(e) => setFilter(e.target.value)}
        />
      )}
      {p.loading && all.length === 0 ? (
        <p className="muted small">{t('aiProviders.models.loading')}</p>
      ) : all.length === 0 ? (
        <p className="muted small">{p.empty ?? t('aiProviders.models.none')}</p>
      ) : filtered.length === 0 ? (
        <p className="muted small">{t('aiProviders.models.noMatch', { query: filter.trim() })}</p>
      ) : (
        <div className="model-checklist-list" role="group" aria-label={t('aiProviders.models.title')}>
          {filtered.map((m) => {
            const on = checked(m.id);
            const isManual = p.manual?.includes(m.id);
            return (
              <label
                key={m.id}
                className={['model-checklist-row', !on && 'unchecked'].filter(Boolean).join(' ')}
                data-model={m.id}
                onClickCapture={(e) => (shift.current = e.shiftKey)}
              >
                <input type="checkbox" checked={on} disabled={p.disabled} onChange={() => toggle(m.id)} />
                <span className="model-checklist-info">
                  <span className="ellipsis">{m.name ?? m.id}</span>
                  {m.name && m.name !== m.id && <code className="model-checklist-id">{m.id}</code>}
                  {m.description && <span className="muted small ellipsis">{m.description}</span>}
                </span>
                {p.extra?.(m)}
                {isManual && p.onRemoveManual && !p.disabled && (
                  <button
                    type="button"
                    className="icon sm ghost"
                    title={t('aiProviders.models.removeManual')}
                    aria-label={t('aiProviders.models.removeManual')}
                    onClick={(e) => {
                      e.preventDefault();
                      p.onRemoveManual?.(m.id);
                    }}
                  >
                    <X aria-hidden />
                  </button>
                )}
              </label>
            );
          })}
        </div>
      )}
      {p.onAddManual && !p.disabled && (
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
            placeholder={t('aiProviders.models.addPlaceholder')}
            aria-label={t('aiProviders.models.addPlaceholder')}
            onChange={(e) => setAdding(e.target.value)}
          />
          <button type="submit" className="sm" disabled={!addValid}>
            <Plus aria-hidden /> {t('aiProviders.models.add')}
          </button>
        </form>
      )}
    </div>
  );
}
