// The settings' list of providers, one look for every page that has one
// (AI › Providers, AI Usage's providers): a row each with its mark, name
// and summary, a switch, and a chevron that opens its own page; the page
// of one under a Back button and its name. Adding (a menu of kinds) and
// removing (the page's own action) are for the lists that have them. A
// row's menu (open, turn on or off, the list's own) opens with a right
// click, Shift+F10 or the menu key, and a long press on touch screens.

import { createElement, type MouseEvent, type ReactNode } from 'react';
import { ArrowLeft, ChevronRight, ExternalLink, Plus, Power, PowerOff } from 'lucide-react';
import { openMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { t } from '../i18n';
import { ProviderLogo } from '@workspace/session-views/components/AgentIcon';
import { Switch, useContextMenuTrigger, type DisabledReason } from '@workspace/ui';

export interface ProviderRow {
  id: string;
  /** The heading it is listed under (rows of a group are adjacent). */
  group?: string;
  /** The mark (components/AgentIcon.tsx ProviderLogo's provider). */
  logo: string;
  name: string;
  summary?: string;
  /** A muted second line (why it cannot be used now). */
  note?: string;
  /** A state a feature knows of it, beside its name (a badge). */
  status?: ReactNode;
  on: boolean;
  /** The switch cannot be changed (a flag, a viewer). */
  locked?: boolean;
  /** Why it cannot (its hint), when locked. */
  lockedReason?: DisabledReason;
  /** One of its settings differs from its default (the settings' bar). */
  modified?: boolean;
  /** No switch (an entry that is always on). */
  noSwitch?: boolean;
}

export function ProviderRows({
  rows,
  onOpen,
  onToggle,
  toggleLabel,
  onAdd,
  addLabel,
  menu,
  className = '',
}: {
  rows: readonly ProviderRow[];
  onOpen(id: string): void;
  onToggle?(id: string, on: boolean): void;
  toggleLabel(row: ProviderRow): string;
  /** What a row's menu offers beyond opening and turning it on or off
   * (removing it). */
  menu?(row: ProviderRow): MenuEntry[];
  /** Opens the menu of what can be added (at the button). */
  onAdd?(e: MouseEvent<HTMLButtonElement>): void;
  addLabel?: string;
  className?: string;
}) {
  // A row's menu: what its click and its switch do, then the list's own.
  const rowMenu = (r: ProviderRow): MenuEntry[] => {
    const out: MenuEntry[] = [{ label: t('ui.row.open'), icon: createElement(ExternalLink), run: () => onOpen(r.id) }];
    if (!r.noSwitch && !r.locked && onToggle)
      out.push({
        label: t(r.on ? 'ui.row.turnOff' : 'ui.row.turnOn'),
        icon: createElement(r.on ? PowerOff : Power),
        run: () => onToggle(r.id, !r.on),
      });
    const more = menu?.(r) ?? [];
    return more.length ? [...out, 'sep', ...more] : out;
  };
  return (
    <div className={`provider-rows ${className}`}>
      {rows.map((r, i) => [
        r.group && r.group !== rows[i - 1]?.group && (
          <h4 key={`group:${r.group}`} className="settings-group">
            {r.group}
          </h4>
        ),
        <ProviderRowView key={r.id} row={r} onOpen={onOpen} onToggle={onToggle} toggleLabel={toggleLabel(r)} menu={() => rowMenu(r)} />,
      ])}
      {onAdd && (
        <button type="button" className="btn sm provider-rows-add" onClick={onAdd}>
          <Plus aria-hidden /> {addLabel}
        </button>
      )}
    </div>
  );
}

function ProviderRowView({
  row: r,
  onOpen,
  onToggle,
  toggleLabel,
  menu,
}: {
  row: ProviderRow;
  onOpen(id: string): void;
  onToggle?(id: string, on: boolean): void;
  toggleLabel: string;
  menu(): MenuEntry[];
}) {
  const trigger = useContextMenuTrigger<HTMLDivElement>((at) => openMenu(at, menu()));
  const locked = r.locked || !onToggle;
  return (
    <div
      {...trigger}
      className={['setting provider-row', !r.on && 'off', r.modified && 'modified'].filter(Boolean).join(' ')}
      data-provider={r.id}
      onClick={() => onOpen(r.id)}
    >
      <button
        type="button"
        className="provider-row-open"
        onClick={(e) => {
          e.stopPropagation();
          onOpen(r.id);
        }}
      >
        <ProviderLogo provider={r.logo} />
        <span className="provider-row-text">
          <span className="setting-title ellipsis">{r.name}</span>
          {r.note && <span className="provider-row-note muted small ellipsis">{r.note}</span>}
        </span>
        {r.status}
        {r.summary && <span className="provider-row-summary muted ellipsis">{r.summary}</span>}
      </button>
      {!r.noSwitch && (
        <div className="provider-row-switch" onClick={(e) => e.stopPropagation()}>
          <Switch
            checked={r.on}
            aria-label={toggleLabel}
            disabled={locked && r.lockedReason === undefined}
            disabledReason={locked ? r.lockedReason : undefined}
            onChange={(on) => onToggle?.(r.id, on)}
          />
        </div>
      )}
      <ChevronRight className="provider-row-chevron" aria-hidden />
    </div>
  );
}

/** The head of one provider's page: Back, its mark and name, and its actions. */
export function ProviderPageHead({
  logo,
  name,
  onBack,
  backLabel,
  actions,
}: {
  logo: string;
  name: string;
  onBack(): void;
  /** Where Back goes, when not the list. */
  backLabel?: string;
  actions?: ReactNode;
}) {
  return (
    <>
      <button type="button" className="sm provider-page-back" data-action="back" onClick={onBack}>
        <ArrowLeft aria-hidden /> {backLabel ?? t('aiProviders.back')}
      </button>
      <div className="provider-page-head">
        <h4 className="provider-page-title">
          <ProviderLogo provider={logo} />
          <span className="ellipsis">{name}</span>
        </h4>
        {actions && <div className="provider-page-actions">{actions}</div>}
      </div>
    </>
  );
}
