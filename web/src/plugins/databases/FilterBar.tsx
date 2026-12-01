// The rows' filters: a column, an operator and a value make one, shown
// after the fields as a chip that removes it; the database applies them
// all (AND), each value bound as a parameter.
import { useState } from 'react';
import { ListFilter, X } from 'lucide-react';
import { t } from '../../i18n';
import { FILTER_OPS, FilterOp, needsValue, parseCellInput, valueToInput, type DbColumn, type DbEngine, type RowFilter } from './api';

export function FilterBar({
  columns,
  engine,
  filters,
  onAdd,
  onRemove,
  onClear,
}: {
  columns: readonly DbColumn[];
  engine: DbEngine;
  filters: readonly RowFilter[];
  onAdd(f: RowFilter): void;
  onRemove(index: number): void;
  onClear(): void;
}) {
  const [picked, setColumn] = useState('');
  const [op, setOp] = useState<FilterOp>(FilterOp.Eq);
  const [value, setValue] = useState('');
  // The column picked while the table has it, else its first.
  const column = columns.some((c) => c.name === picked) ? picked : (columns[0]?.name ?? '');
  const add = (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!column) return;
    const type = columns.find((c) => c.name === column)?.type ?? 'text';
    onAdd({ column, op, ...(needsValue(op) ? { value: parseCellInput(value, type, false, engine) } : {}) });
    setValue('');
  };
  return (
    <form className="db-filter-bar" aria-label={t('databases.filter.label')} onSubmit={add}>
      <ListFilter className="db-filter-icon" aria-hidden />
      <select
        className="db-filter-column"
        aria-label={t('databases.filter.column')}
        value={column}
        onChange={(e) => setColumn(e.target.value)}
      >
        {columns.map((c) => (
          <option key={c.name} value={c.name}>
            {c.name}
          </option>
        ))}
      </select>
      <select className="db-filter-op" aria-label={t('databases.filter.op')} value={op} onChange={(e) => setOp(e.target.value as FilterOp)}>
        {FILTER_OPS.map((o) => (
          <option key={o} value={o}>
            {t(`databases.filter.op.${o}`)}
          </option>
        ))}
      </select>
      {needsValue(op) && (
        <input
          className="input db-filter-value"
          spellCheck={false}
          aria-label={t('databases.filter.value')}
          placeholder={t('databases.filter.value')}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
      )}
      <button type="submit" className="sm" disabled={!column}>
        {t('databases.filter.add')}
      </button>
      {filters.map((f, i) => (
        <span key={`${f.column}:${f.op}:${i}`} className="db-chip">
          <span className="db-chip-column">{f.column}</span>
          <span className="db-chip-op">{t(`databases.filter.op.${f.op}`)}</span>
          {needsValue(f.op) && <span className="db-chip-value">{valueToInput(f.value)}</span>}
          <button
            type="button"
            className="icon sm"
            title={t('databases.filter.remove')}
            aria-label={t('databases.filter.remove')}
            onClick={() => onRemove(i)}
          >
            <X />
          </button>
        </span>
      ))}
      {filters.length > 0 && (
        <button type="button" className="ghost sm" onClick={onClear}>
          {t('databases.filter.clear')}
        </button>
      )}
    </form>
  );
}
