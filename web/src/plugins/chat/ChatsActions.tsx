// The Chats panel's header actions (PanelDef.actions): a new chat on the
// machine shown (a menu of the agents it offers), and the chat hosts' and
// trusted folders' settings. Light: drawn with the panel's header before
// the panel's own chunk loads.
import type { MouseEvent } from 'react';
import { Plus, Settings } from 'lucide-react';
import { openMenu } from '../../contextMenu';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import { kindsMenu } from './ops';

export function ChatsActions() {
  const m = useStore((s) => s.machineId);
  const ready = useStore((s) => (m ? s.machines[m]?.status === 'ready' : false));
  const viewOnly = useStore((s) => s.viewOnly);
  const newMenu = (e: MouseEvent) => {
    if (!m) return;
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    // No agent to offer still answers the click: it says so (an empty menu
    // would do nothing at all).
    const label = useStore.getState().machines[m]?.label || m;
    openMenu(
      { clientX: r.left, clientY: r.bottom, type: 'click', preventDefault() {}, stopPropagation() {} },
      kindsMenu(m),
      t('chat.noAgents', { machine: label }),
    );
  };
  return (
    <>
      {m && !viewOnly && ready && (
        <button type="button" className="icon" aria-label={t('chat.new')} title={t('chat.new')} aria-haspopup="menu" onClick={newMenu}>
          <Plus />
        </button>
      )}
      <button
        type="button"
        className="icon"
        aria-label={t('chat.manage.open')}
        title={t('chat.manage.open')}
        // The machine shown: its chat host and trusted folders are in its scope.
        onClick={() => useStore.getState().openSettings({ page: 'chat', ...(m ? { machine: m } : {}) })}
      >
        <Settings />
      </button>
    </>
  );
}
