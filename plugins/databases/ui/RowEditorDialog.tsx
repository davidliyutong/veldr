// A row's dialog (added or edited): one field per column, beside its name
// and type, with NULL as the kit's switch for the columns that may hold it
// (on, the field is set aside and the column saved as NULL).
import { useRef, type FormEvent, type ReactNode } from 'react';
import { locale, t } from '@host/i18n';
import { Engine, valueToInput, type DbColumn, type DbEngine } from './api';
import { DbDialog, SaveActions } from './Dialog';
import { EditorMode, type RowEditorState, type RowField } from './model';
import { KeyIcon } from './parts';
import { Badge, Switch, Truncate } from '@workspace/ui';

/** A MongoDB document's id, which stays as it is once the document exists. */
const MONGO_ID = '_id';

function isEditorDirty(start: Record<string, RowField>, now: Record<string, RowField>): boolean {
  for (const key of Object.keys(now)) {
    const cur = now[key];
    if (!cur || cur.truncated) continue;
    if (cur.loaded) {
      const baseNull = cur.loadedValue === null || cur.loadedValue === undefined;
      const baseText = valueToInput(cur.loadedValue);
      if (cur.isNull !== baseNull || (!cur.isNull && cur.text !== baseText)) return true;
      continue;
    }
    const init = start[key];
    if (!init || cur.isNull !== init.isNull || cur.text !== init.text) return true;
  }
  return false;
}

export function RowEditorDialog({
  editor,
  columns,
  engine,
  saving,
  notice,
  onField,
  onLoadFull,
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
  /** Fetches the full value of a truncated cell so it becomes editable. */
  onLoadFull?(column: string): void;
  onSubmit(e: FormEvent<HTMLFormElement>): void;
  onClose(): void;
}) {
  const title = t(editor.mode === EditorMode.Insert ? 'databases.rows.add' : 'databases.rows.edit');
  const fixed = (c: DbColumn) => editor.mode === EditorMode.Edit && engine === Engine.MongoDB && c.name === MONGO_ID;
  const firstFree = columns.find((c) => {
    const f = editor.fields[c.name];
    return !(f?.isNull ?? false) && !f?.truncated && !fixed(c);
  })?.name;
  const start = useRef(editor.fields);
  return (
    <DbDialog
      title={title}
      className="db-row-dialog"
      formClassName="db-row-editor"
      dirty={isEditorDirty(start.current, editor.fields)}
      onClose={onClose}
      onSubmit={onSubmit}
    >
      {notice}
      <div className="dialog-body db-row-fields">
        {columns.map((c) => {
          const field = editor.fields[c.name] ?? { text: '', isNull: false };
          const id = `db-field-${c.name}`;
          const isTruncated = !!field.truncated;
          const truncBytes = field.truncated?.byteLength.toLocaleString(locale);
          return (
            <div key={c.name} className="db-row-field">
              <label htmlFor={id} className="db-row-label">
                <span className="db-row-name">
                  {c.primaryKey && <KeyIcon labelled />}
                  <span className="ellipsis">{c.name}</span>
                </span>
                <Truncate text={c.type} className="db-row-type" />
              </label>
              <div className="db-row-field-col">
                <div className="db-row-input">
                  <input
                    id={id}
                    className="input"
                    spellCheck={false}
                    autoFocus={c.name === firstFree}
                    disabled={field.isNull || fixed(c)}
                    readOnly={isTruncated}
                    aria-readonly={isTruncated || undefined}
                    placeholder={field.isNull ? t('databases.rows.null') : ''}
                    value={field.text}
                    onChange={(e) => {
                      if (isTruncated) return;
                      onField(c.name, { ...field, text: e.target.value, isNull: false });
                    }}
                  />
                  {c.nullable && (
                    <label className="db-null">
                      <Switch
                        checked={field.isNull}
                        aria-label={t('databases.rows.setNullNamed', { column: c.name })}
                        disabledReason={
                          fixed(c)
                            ? { text: t('databases.rows.idFixed') }
                            : isTruncated
                              ? { text: t('databases.rows.truncatedReadOnly', { n: truncBytes ?? '' }) }
                              : undefined
                        }
                        onChange={(isNull) => {
                          if (isTruncated) return;
                          onField(c.name, { ...field, text: field.text, isNull });
                        }}
                      />
                      <span aria-hidden>{t('databases.rows.null')}</span>
                    </label>
                  )}
                </div>
                {field.truncated && (
                  <div className="db-row-truncated">
                    <Badge className="db-badge">{t('databases.rows.truncated', { n: truncBytes ?? '' })}</Badge>
                    {onLoadFull && (
                      <button type="button" className="sm db-load-full" disabled={field.loadingFull} onClick={() => onLoadFull(c.name)}>
                        {field.loadingFull ? t('databases.rows.loadingFullValue') : t('databases.rows.loadFullValue')}
                      </button>
                    )}
                  </div>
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
