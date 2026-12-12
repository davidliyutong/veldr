// A row's dialog (added or edited): one field per column, beside its name
// and type, with NULL as the kit's switch for the columns that may hold it
// (on, the field is set aside and the column saved as NULL).
import { useRef, type FormEvent, type ReactNode } from 'react';
import { t } from '../../i18n';
import { Engine, type DbColumn, type DbEngine } from './api';
import { changedFrom, DbDialog, SaveActions } from './Dialog';
import { EditorMode, type RowEditorState, type RowField } from './model';
import { KeyIcon } from './parts';
import { Switch, Truncate } from '../../ui';

/** A MongoDB document's id, which stays as it is once the document exists. */
const MONGO_ID = '_id';

export function RowEditorDialog({
  editor,
  columns,
  engine,
  saving,
  notice,
  onField,
  onSubmit,
  onClose,
}: {
  editor: RowEditorState;
  columns: readonly DbColumn[];
  engine: DbEngine;
  saving: boolean;
  /** Shown above the fields: the conflict of the last save. */
  notice?: ReactNode;
  onField(column: string, field: RowField): void;
  onSubmit(e: FormEvent<HTMLFormElement>): void;
  onClose(): void;
}) {
  const title = t(editor.mode === EditorMode.Insert ? 'databases.rows.add' : 'databases.rows.edit');
  const fixed = (c: DbColumn) => editor.mode === EditorMode.Edit && engine === Engine.MongoDB && c.name === MONGO_ID;
  const firstFree = columns.find((c) => !(editor.fields[c.name]?.isNull ?? false) && !fixed(c))?.name;
  const start = useRef(editor.fields);
  return (
    <DbDialog
      title={title}
      className="db-row-dialog"
      formClassName="db-row-editor"
      dirty={changedFrom(start.current, editor.fields)}
      onClose={onClose}
      onSubmit={onSubmit}
    >
      {notice}
      <div className="dialog-body db-row-fields">
        {columns.map((c) => {
          const field = editor.fields[c.name] ?? { text: '', isNull: false };
          const id = `db-field-${c.name}`;
          return (
            <div key={c.name} className="db-row-field">
              <label htmlFor={id} className="db-row-label">
                <span className="db-row-name">
                  {c.primaryKey && <KeyIcon labelled />}
                  <span className="ellipsis">{c.name}</span>
                </span>
                <Truncate text={c.type} className="db-row-type" />
              </label>
              <div className="db-row-input">
                <input
                  id={id}
                  className="input"
                  spellCheck={false}
                  autoFocus={c.name === firstFree}
                  disabled={field.isNull || fixed(c)}
                  placeholder={field.isNull ? t('databases.rows.null') : ''}
                  value={field.text}
                  onChange={(e) => onField(c.name, { text: e.target.value, isNull: false })}
                />
                {c.nullable && (
                  <label className="db-null">
                    <Switch
                      checked={field.isNull}
                      aria-label={t('databases.rows.setNullNamed', { column: c.name })}
                      disabledReason={fixed(c) ? { text: t('databases.rows.idFixed') } : undefined}
                      onChange={(isNull) => onField(c.name, { text: field.text, isNull })}
                    />
                    <span aria-hidden>{t('databases.rows.null')}</span>
                  </label>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <SaveActions saving={saving} onClose={onClose} />
    </DbDialog>
  );
}
