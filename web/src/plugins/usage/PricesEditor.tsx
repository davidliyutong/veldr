// The control of usage.prices (Settings › AI usage › Your prices): the
// kit's Table of a row per model, a column each for the model and its
// input, output, cache read and cache write prices in USD per million
// tokens, each cell a field with an example while empty, in place of the
// text the setting stores ("model input cached output [cache write]" a
// line each, backend/features/usage/settings.ts parsePrices). A row is
// saved when it is complete and valid (on Enter or when the focus leaves
// it); a row that is not is marked and says why under the table, and is
// not saved. Cache read left empty costs the input price (no discount);
// cache write left empty costs the input price, as the built-in table's
// entries without one. The models the spend found without a price are
// offered as rows to add. A row's menu (its "⋯", a right click, Delete)
// removes it at once with Undo; the table's empty space offers Add.
// A header sorts the rows as they are when it is pressed, and keeps that
// order while they are edited (a row does not jump while its name is
// typed); new rows go last.
import { undoToast } from '../../ui/toast';
import { disabledTriggerProps, Table, Tooltip, type MenuEntry, type SortDescriptor, type TableColumn } from '../../ui';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { t, type MessageKey } from '../../i18n';
import type { SettingControlProps } from '../api';
import { useUsage } from './state';

/** At most this many prices (MAX_OWN_PRICES of backend/features/usage/machine/pricing.ts). */
export const MAX_PRICES = 50;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}$/;

export interface PriceRow {
  model: string;
  input: string;
  output: string;
  cached: string;
  cacheWrite: string;
}

const EMPTY: PriceRow = { model: '', input: '', output: '', cached: '', cacheWrite: '' };

/** The rows of the setting's lines; a line that is none is kept as its
 * model so that it shows. */
export function parsePrices(lines: readonly string[]): PriceRow[] {
  return lines
    .map((l) => l.trim().split(/\s+/))
    .filter((f) => f[0])
    .map(([model, input = '', cached = '', output = '', cacheWrite = '']) => ({ model, input, output, cached, cacheWrite }));
}

const isEmpty = (r: PriceRow) => !r.model.trim() && !r.input.trim() && !r.output.trim() && !r.cached.trim() && !r.cacheWrite.trim();

const price = (v: string): boolean => {
  if (!/^\d+(\.\d+)?$|^\.\d+$/.test(v.trim())) return false;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 10000;
};

/** What is wrong with a row, given the models of the rows before it;
 * undefined when it can be saved. */
export function rowProblem(r: PriceRow, before: readonly PriceRow[]): MessageKey | undefined {
  const model = r.model.trim();
  if (!model) return 'usage.prices.error.model';
  if (!MODEL.test(model)) return 'usage.prices.error.modelChars';
  if (before.some((b) => b.model.trim() === model)) return 'usage.prices.error.twice';
  if (!r.input.trim() || !r.output.trim()) return 'usage.prices.error.required';
  for (const v of [r.input, r.output, r.cached, r.cacheWrite]) if (v.trim() && !price(v)) return 'usage.prices.error.number';
  return undefined;
}

/** The setting's lines of rows that can all be saved (empty ones left
 * out); undefined while one cannot. */
export function serializePrices(rows: readonly PriceRow[]): string[] | undefined {
  const kept = rows.filter((r) => !isEmpty(r));
  if (kept.length > MAX_PRICES) return undefined;
  const out: string[] = [];
  for (let i = 0; i < kept.length; i++) {
    const r = kept[i];
    if (rowProblem(r, kept.slice(0, i))) return undefined;
    const input = r.input.trim();
    // Cache read left empty: no discount.
    const fields = [r.model.trim(), input, r.cached.trim() || input, r.output.trim()];
    if (r.cacheWrite.trim()) fields.push(r.cacheWrite.trim());
    out.push(fields.join(' '));
  }
  return out;
}

const COLUMNS: { key: keyof PriceRow; label: MessageKey; placeholder: MessageKey }[] = [
  { key: 'model', label: 'usage.prices.model', placeholder: 'usage.prices.model.placeholder' },
  { key: 'input', label: 'usage.prices.input', placeholder: 'usage.prices.input.placeholder' },
  { key: 'output', label: 'usage.prices.output', placeholder: 'usage.prices.output.placeholder' },
  { key: 'cached', label: 'usage.prices.cached', placeholder: 'usage.prices.cached.placeholder' },
  { key: 'cacheWrite', label: 'usage.prices.cacheWrite', placeholder: 'usage.prices.cacheWrite.placeholder' },
];

/** A row of the table: its fields, and an id that stays with it while
 * rows are added, removed and sorted. */
interface Line {
  id: number;
  row: PriceRow;
}

/** How a column's values compare when its header sorts: prices as
 * numbers (an empty or unreadable one last), models as text. */
function compareBy(key: keyof PriceRow): (a: PriceRow, b: PriceRow) => number {
  if (key === 'model') return (a, b) => a.model.trim().localeCompare(b.model.trim());
  const n = (r: PriceRow) => {
    const v = r[key].trim();
    return v && price(v) ? Number(v) : Infinity;
  };
  return (a, b) => n(a) - n(b);
}

export function PricesEditor({ value, disabled, onChange }: SettingControlProps) {
  const lines = useMemo(() => (Array.isArray(value) ? value.map(String) : []), [value]);
  const nextId = useRef(0);
  const withIds = (rs: PriceRow[]): Line[] => rs.map((row) => ({ id: nextId.current++, row }));
  const [drafts, setDrafts] = useState<Line[]>(() => withIds(parsePrices(lines)));
  const [tried, setTried] = useState(false);
  // The column sorted by and the rows' order it gave when it was chosen.
  const [sort, setSort] = useState<SortDescriptor | null>(null);
  const [order, setOrder] = useState<number[]>([]);
  const formRef = useRef<HTMLDivElement>(null);
  // The field of a row added to focus once it is drawn.
  const focusNew = useRef<{ id: number; column: keyof PriceRow } | undefined>(undefined);
  // The setting changed (saved here, reset, or from another page).
  const key = lines.join('\n');
  useEffect(() => {
    setDrafts(withIds(parsePrices(lines)));
    setTried(false);
    setSort(null);
    setOrder([]);
  }, [key]);
  useEffect(() => {
    const want = focusNew.current;
    if (!want) return;
    focusNew.current = undefined;
    formRef.current?.querySelector<HTMLInputElement>(`input[data-price-row="${want.id}"][data-column="${want.column}"]`)?.focus();
  });

  const rows = drafts.map((d) => d.row);
  const save = (next: PriceRow[]) => {
    const out = serializePrices(next);
    setTried(true);
    if (out && out.join('\n') !== key) onChange(out);
  };
  const set = (id: number, k: keyof PriceRow, v: string) =>
    setDrafts((ds) => ds.map((d) => (d.id === id ? { ...d, row: { ...d.row, [k]: v } } : d)));
  const full = drafts.length >= MAX_PRICES;
  const add = (model = '') => {
    if (full) return;
    const id = nextId.current++;
    focusNew.current = { id, column: model ? 'input' : 'model' };
    setTried(false);
    setDrafts((ds) => [...ds, { id, row: { ...EMPTY, model } }]);
  };
  // At once, with Undo that puts the rows back where they were.
  const remove = (ids: readonly number[]) => {
    const before = drafts;
    const gone = drafts.filter((d) => ids.includes(d.id));
    const next = drafts.filter((d) => !ids.includes(d.id));
    setDrafts(next);
    save(next.map((d) => d.row));
    const named = gone.map((d) => d.row.model.trim()).filter(Boolean);
    if (named.length)
      undoToast(t('usage.prices.removed', { model: named.join(', ') }), () => {
        setDrafts(before);
        save(before.map((d) => d.row));
      });
  };

  // The models the spend found without a price, not in a row yet.
  const cost = useUsage((s) => s.cost);
  const unpriced = useMemo(() => {
    const have = new Set(rows.map((r) => r.model.trim()));
    const all = new Set(Object.values(cost?.machines ?? {}).flatMap((m) => m.unpriced ?? []));
    return [...all].filter((m) => MODEL.test(m) && !have.has(m)).sort();
  }, [cost, drafts]);

  // The rows in the order shown: as sorted when the header was pressed,
  // rows added since then last.
  const shown = useMemo(() => {
    if (!sort) return drafts;
    const byId = new Map(drafts.map((d) => [d.id, d] as const));
    const kept = order.flatMap((id) => byId.get(id) ?? []);
    const placed = new Set(order);
    return [...kept, ...drafts.filter((d) => !placed.has(d.id))];
  }, [drafts, sort, order]);
  const sortBy = (next: SortDescriptor) => {
    const compare = compareBy(next.column as keyof PriceRow);
    const sign = next.direction === 'descending' ? -1 : 1;
    setSort(next);
    setOrder(
      drafts
        .map((d, i) => [d, i] as const)
        .sort((a, b) => sign * compare(a[0].row, b[0].row) || a[1] - b[1])
        .map(([d]) => d.id),
    );
  };

  // What is wrong with each row, once a save was tried, by its id.
  const problems = new Map<number, MessageKey>();
  if (tried)
    drafts.forEach((d, i) => {
      const p = isEmpty(d.row) ? undefined : rowProblem(d.row, rows.slice(0, i));
      if (p) problems.set(d.id, p);
    });
  const rowName = (d: Line) => d.row.model.trim() || t('usage.prices.row', { row: drafts.indexOf(d) + 1 });
  const fullReason = full ? { text: t('usage.prices.full', { max: MAX_PRICES }) } : undefined;

  const columns: TableColumn<Line>[] = COLUMNS.map((c) => ({
    key: c.key,
    header: t(c.label),
    width: c.key === 'model' ? 'minmax(6rem, 2fr)' : 'minmax(3.5rem, 1fr)',
    sortable: true,
    cell: (d) => (
      <input
        className="settings-input prices-input"
        data-column={c.key}
        data-price-row={d.id}
        value={d.row[c.key]}
        disabled={disabled}
        spellCheck={false}
        inputMode={c.key === 'model' ? undefined : 'decimal'}
        placeholder={t(c.placeholder)}
        aria-label={t('usage.prices.cell', { column: t(c.label), row: drafts.indexOf(d) + 1 })}
        aria-invalid={problems.has(d.id) ? true : undefined}
        onChange={(e) => set(d.id, c.key, e.target.value)}
        onBlur={(e) => {
          // Saved once the focus leaves the row.
          const row = e.currentTarget.closest('[role="row"]');
          if (!row?.contains(e.relatedTarget as Node | null)) save(rows);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') save(rows);
          if (e.key === 'Escape') {
            e.stopPropagation();
            e.nativeEvent.stopImmediatePropagation();
            setDrafts(withIds(parsePrices(lines)));
            setTried(false);
          }
        }}
      />
    ),
  }));

  const addItems = (): MenuEntry[] => [
    { label: t('usage.prices.add'), icon: <Plus />, disabledReason: fullReason, run: () => add() },
    ...unpriced.slice(0, 12).map((m) => ({
      label: t('usage.prices.addModel', { model: m }),
      disabledReason: fullReason,
      run: () => add(m),
    })),
  ];

  return (
    <div className="prices-editor" ref={formRef} data-prices-editor="">
      {drafts.length > 0 && (
        <Table<Line>
          label={t('usage.prices.table')}
          items={shown}
          getKey={(d) => String(d.id)}
          textValue={(d) => d.row.model}
          columns={columns}
          sort={sort}
          onSortChange={sortBy}
          rowMenu={
            disabled
              ? undefined
              : (targets) => [
                  {
                    label:
                      targets.items.length === 1
                        ? t('usage.prices.remove', { model: rowName(targets.items[0]!) })
                        : t('usage.prices.remove', { model: targets.items.map(rowName).join(', ') }),
                    icon: <Trash2 />,
                    run: () => remove(targets.items.map((d) => d.id)),
                  },
                ]
          }
          onDelete={disabled ? undefined : (targets) => remove(targets.items.map((d) => d.id))}
          blankMenu={disabled ? undefined : addItems}
        />
      )}
      {problems.size > 0 && (
        <div className="prices-problems" role="alert">
          {drafts.flatMap((d) => {
            const p = problems.get(d.id);
            return p
              ? [
                  <div key={d.id} className="error small" data-price-problem={d.id}>
                    <span className="prices-problem-row">{rowName(d)}: </span>
                    <span data-problem="">{t(p)}</span>
                  </div>,
                ]
              : [];
          })}
        </div>
      )}
      {!disabled && (
        <div className="prices-actions">
          <Tooltip disabledReason={fullReason}>
            <button type="button" className="sm" data-prices-add="" {...disabledTriggerProps(fullReason)} onClick={() => add()}>
              <Plus aria-hidden /> {t('usage.prices.add')}
            </button>
          </Tooltip>
        </div>
      )}
      {!disabled && unpriced.length > 0 && (
        <div className="ui-flow prices-unpriced small">
          <span className="muted">{t('usage.prices.unpriced')}</span>
          {unpriced.slice(0, 12).map((m) => (
            <Tooltip key={m} content={t('usage.prices.addModel', { model: m })} disabledReason={fullReason}>
              <button
                type="button"
                className="list-chip prices-suggest"
                aria-label={t('usage.prices.addModel', { model: m })}
                {...disabledTriggerProps(fullReason)}
                onClick={() => add(m)}
              >
                <Plus aria-hidden />
                <span className="ellipsis">{m}</span>
              </button>
            </Tooltip>
          ))}
        </div>
      )}
      <div className="muted small prices-hint">{t('usage.prices.hint')}</div>
    </div>
  );
}
