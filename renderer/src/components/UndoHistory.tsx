// The window's undo history (ui/undoHistory.ts) as Undo History… shows it:
// every Undo offered in this window, the newest first, with when it was
// done. One that can still be undone is undone by its row (a click, Enter)
// or its Undo button, which closes the list: what comes back takes the
// keyboard (a pane brought back is focused). The others are greyed, each
// saying why it cannot be undone: undone already, its time is over, or why
// undoing it failed. Below, the key that undoes the newest.
import { useEffect, useState } from 'react';
import { AlertTriangle, Check, Clock, Undo2 } from 'lucide-react';
import { closeDialog, type DialogRequest } from '@workspace/ui/dialogState';
import { t } from '../i18n';
import { keyHint } from '../commands/keymap';
import { IconButton, List, RowContent } from '@workspace/ui';
import { Dialog as Frame } from '@workspace/ui/Dialog';
import { since } from '@workspace/ui/time';
import { undoEntry, undoStateText, useUndoHistory, type UndoEntry } from '@workspace/ui/undoHistory';

const ICONS = { ready: Undo2, running: Undo2, undone: Check, expired: Clock, failed: AlertTriangle } as const;

export function UndoHistoryDialog({ req }: { req: Extract<DialogRequest, { kind: 'undoHistory' }> }) {
  const entries = useUndoHistory();
  // "2 minutes ago" moves on while it is open.
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(id);
  }, []);
  const close = () => {
    closeDialog(req);
    req.resolve(undefined);
  };
  const undo = (e: UndoEntry) => {
    if (e.state !== 'ready') return;
    close();
    void undoEntry(e.id);
  };
  const key = keyHint('app.undo');
  return (
    <Frame title={t('undo.history.title')} onCancel={close} className="undo-history-dialog" data-undo-history="">
      <div className="dialog-body undo-history">
        <List
          label={t('undo.history.label')}
          items={entries}
          getKey={(e) => String(e.id)}
          textValue={(e) => e.label}
          onAction={(_, e) => undo(e)}
          renderRow={(e) => {
            const Icon = ICONS[e.state];
            const why = undoStateText(e);
            return (
              <span className="undo-history-entry" data-undo-state={e.state}>
                <RowContent icon={<Icon />} title={e.label} meta={why ? `${since(e.at, now)} · ${why}` : since(e.at, now)} />
              </span>
            );
          }}
          rowActions={(e) =>
            e.state === 'ready' ? <IconButton icon={<Undo2 />} label={t('ui.undo')} onPress={() => undo(e)} data-undo-entry="" /> : null
          }
          empty={t('undo.history.empty')}
        />
        {key && <p className="undo-history-hint">{t('undo.history.hint', { key })}</p>}
      </div>
      <div className="dialog-actions">
        <button type="button" className="primary" onClick={close}>
          {t('undo.history.done')}
        </button>
      </div>
    </Frame>
  );
}
