// The control of pricing.prices (Settings › Model Pricing › Your prices): the
// kit's Table of a row per model, a column each for the model and its input,
// output, cache read and cache write prices in USD per million tokens, each
// cell a field with an example while empty, in place of the text the setting
// stores ("model input cached output [cache write]" a line each). A row is
// saved when it is complete and valid (on Enter or when the focus leaves it);
// a row that is not is marked and says why under the table, and is not saved.
// Cache read left empty costs the input price (no discount); cache write left
// empty costs the input price, as the built-in table's entries without one.
// Unpriced models reported by AI Usage via UnpricedModelsService are offered
// as rows to add. A row's menu (its "⋯", a right click, Delete) removes it at
// once with Undo; the table's empty space offers Add. A header sorts the rows
// as they are when it is pressed, and keeps that order while they are edited;
// new rows go last.
import { undoToast } from '@workspace/ui/toast';
import { disabledTriggerProps, Table, Tooltip, type MenuEntry, type SortDescriptor, type TableColumn } from '@workspace/ui';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { t, type MessageKey } from '@host/i18n';
import type { SettingControlProps } from '@host/contributions';
import { UnpricedModelsService, useService, useServiceValue } from '@host/services';
import { setSetting, useSettings } from '@host/settings';
import { captureWrite } from '@host/writeContext';
import { MAX_PRICES, PRICE_MODEL, priceFields, validRate } from '../shared/contract.ts';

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
    .map(priceFields)
    .filter((f) => f[0])
    .map(([model, input = '', cached = '', output = '', cacheWrite = '']) => ({ model, input, output, cached, cacheWrite }));
}

const isEmpty = (r: PriceRow) => !r.model.trim() && !r.input.trim() && !r.output.trim() && !r.cached.trim() && !r.cacheWrite.trim();

/** What is wrong with a row, given the models of the rows before it;
 * undefined when it can be saved. */
export function rowProblem(r: PriceRow, before: readonly PriceRow[]): MessageKey | undefined {
  const model = r.model.trim();
  if (!model) return 'pricing.prices.error.model';
  if (!PRICE_MODEL.test(model)) return 'pricing.prices.error.modelChars';
  if (before.some((b) => b.model.trim() === model)) return 'pricing.prices.error.twice';
  if (!r.input.trim() || !r.output.trim()) return 'pricing.prices.error.required';
  for (const v of [r.input, r.output, r.cached, r.cacheWrite]) if (v.trim() && !validRate(v.trim())) return 'pricing.prices.error.number';
  return undefined;
}

/** The setting's lines of rows that can all be saved (empty ones left
 * out); undefined while one cannot. */
export function serializePrices(rows: readonly PriceRow[]): string[] | undefined {
  const kept = rows.filter((r) => !isEmpty(r));
  if (kept.length > MAX_PRICES) return undefined;
  const out: string[] = [];
  for (let i = 0; i < kept.length; i++) {
    const r = kept[i]!;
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
  { key: 'model', label: 'pricing.prices.model', placeholder: 'pricing.prices.model.placeholder' },
  { key: 'input', label: 'pricing.prices.input', placeholder: 'pricing.prices.input.placeholder' },
  { key: 'output', label: 'pricing.prices.output', placeholder: 'pricing.prices.output.placeholder' },
  { key: 'cached', label: 'pricing.prices.cached', placeholder: 'pricing.prices.cached.placeholder' },
  { key: 'cacheWrite', label: 'pricing.prices.cacheWrite', placeholder: 'pricing.prices.cacheWrite.placeholder' },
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
    return v && validRate(v) ? Number(v) : Infinity;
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
    const gone: Array<{ index: number; row: PriceRow }> = [];
    const next: Line[] = [];
    for (let index = 0; index < drafts.length; index++) {
      const d = drafts[index]!;
      if (ids.includes(d.id)) gone.push({ index, row: d.row });
      else next.push(d);
    }
    const permitted = captureWrite();
    setDrafts(next);
    save(next.map((d) => d.row));
    const named = gone.map((g) => g.row.model.trim()).filter(Boolean);
    if (named.length)
      undoToast(t('pricing.prices.removed', { model: named.join(', ') }), async () => {
        if (!permitted()) throw new Error(t('pricing.prices.undoStale'));
        // Merge savable deleted rows into the latest saved setting value so Undo
        // still works cleanly after unmount without clobbering newer edits.
        const raw = useSettings.getState().values['pricing.prices']?.value;
        const latest = Array.isArray(raw) ? raw.map(String) : [];
        const merged = parsePrices(latest);
        let inserted = false;
        for (const { index, row } of gone) {
          if (rowProblem(row, []) !== undefined) continue;
          const model = row.model.trim();
          if (merged.some((r) => r.model.trim() === model)) continue;
          merged.splice(Math.min(index, merged.length), 0, row);
          inserted = true;
        }
        let out: string[] | undefined;
        if (inserted) {
          if (merged.length > MAX_PRICES) throw new Error(t('pricing.prices.full', { max: MAX_PRICES }));
          out = serializePrices(merged);
          if (!out) throw new Error(t('pricing.prices.full', { max: MAX_PRICES }));
        }
        if (out && out.join('\n') !== latest.join('\n')) {
          const error = await setSetting('pricing.prices', out);
          if (error) throw new Error(error);
        }
        setDrafts((ds) => {
          const restored = [...ds];
          let changed = false;
          for (const { index, row } of gone) {
            const model = row.model.trim();
            if (model && restored.some((d) => d.row.model.trim() === model)) continue;
            restored.splice(Math.min(index, restored.length), 0, { id: nextId.current++, row });
            changed = true;
          }
          return changed ? restored : ds;
        });
      });
  };

  // The models AI Usage found without a price, not in a row yet.
  const unpricedSvc = useService(UnpricedModelsService);
  const unpricedRaw = useServiceValue(unpricedSvc?.useUnpriced, (s) => s.models);
  const unpriced = useMemo(() => {
    const have = new Set(rows.map((r) => r.model.trim()));
    const all = new Set(unpricedRaw ?? []);
    return [...all].filter((m) => PRICE_MODEL.test(m) && !have.has(m)).sort();
  }, [unpricedRaw, drafts]);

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
  const rowName = (d: Line) => d.row.model.trim() || t('pricing.prices.row', { row: drafts.indexOf(d) + 1 });
  const fullReason = full ? { text: t('pricing.prices.full', { max: MAX_PRICES }) } : undefined;

  const columns: TableColumn<Line>[] = COLUMNS.map((c) => ({
    key: c.key,
    header: t(c.label),
    width: c.key === 'model' ? 'minmax(6rem, 2fr)' : 'minmax(3.5rem, 1fr)',
    sortable: true,
    cell: (d) => (
      <input
        className="settings-input pricing-input"
        data-column={c.key}
        data-price-row={d.id}
        value={d.row[c.key]}
        disabled={disabled}
        spellCheck={false}
        inputMode={c.key === 'model' ? undefined : 'decimal'}
        placeholder={t(c.placeholder)}
        aria-label={t('pricing.prices.cell', { column: t(c.label), row: drafts.indexOf(d) + 1 })}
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
    { label: t('pricing.prices.add'), icon: <Plus />, disabledReason: fullReason, run: () => add() },
    ...unpriced.slice(0, 12).map((m) => ({
      label: t('pricing.prices.addModel', { model: m }),
      disabledReason: fullReason,
      run: () => add(m),
    })),
  ];

  return (
    <div className="pricing-editor" ref={formRef} data-prices-editor="">
      {drafts.length > 0 && (
        <Table<Line>
          label={t('pricing.prices.table')}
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
                        ? t('pricing.prices.remove', { model: rowName(targets.items[0]!) })
                        : t('pricing.prices.remove', { model: targets.items.map(rowName).join(', ') }),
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
        <div className="pricing-problems" role="alert">
          {drafts.flatMap((d) => {
            const p = problems.get(d.id);
            return p
              ? [
                  <div key={d.id} className="error small" data-price-problem={d.id}>
                    <span className="pricing-problem-row">{rowName(d)}: </span>
                    <span data-problem="">{t(p)}</span>
                  </div>,
                ]
              : [];
          })}
        </div>
      )}
      {!disabled && (
        <div className="pricing-actions">
          <Tooltip disabledReason={fullReason}>
            <button type="button" className="sm" data-prices-add="" {...disabledTriggerProps(fullReason)} onClick={() => add()}>
              <Plus aria-hidden /> {t('pricing.prices.add')}
            </button>
          </Tooltip>
        </div>
      )}
      {!disabled && unpriced.length > 0 && (
        <div className="ui-flow pricing-unpriced small">
          <span className="muted">{t('pricing.prices.unpriced')}</span>
          {unpriced.slice(0, 12).map((m) => (
            <Tooltip key={m} content={t('pricing.prices.addModel', { model: m })} disabledReason={fullReason}>
              <button
                type="button"
                className="list-chip pricing-suggest"
                aria-label={t('pricing.prices.addModel', { model: m })}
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
      <div className="muted small pricing-hint">{t('pricing.prices.hint')}</div>
    </div>
  );
}
