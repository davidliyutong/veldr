// The actions whose outcome is unknown (the session ended before the Hub
// answered): never sent again by themselves, so that an approval or a
// command is not carried out twice. Each opens its chat or terminal, to
// check what came of it; it is sent again only when the user confirms it
// (its row busy until the Hub answers, then what came of it), or put aside,
// with an Undo while the page shows; putting all aside is held. A row held
// starts selecting (it has no sheet): those checked are put aside together.
import { useMemo, useState } from 'react';
import { CircleHelp } from 'lucide-react';
import { Dialog } from '../../../web/src/ui/Dialog.tsx';
import { HoldButton } from '../../../web/src/ui/HoldButton.tsx';
import { EmptyState } from '../../../web/src/ui/States.tsx';
import { ListRow } from '../../../web/src/ui/ListRow.tsx';
import { Spinner } from '../../../web/src/ui/Spinner.tsx';
import { useApp } from '../app/context.ts';
import { useListSelection, startSelecting } from '../app/selectMode.ts';
import { navigateBack } from '../app/navigation.ts';
import { t } from '../i18n/index.ts';
import { terminalDisplayName } from '../model/workspaces.ts';
import { MobileActionUncertainError } from '../ops/index.ts';
import { useMobileStore, type MobileAppState } from '../state/mobileStore.ts';
import type { UncertainActionRecord } from '../storage/idb.ts';
import { AppBar, BackButton } from './AppBar.tsx';
import { errorText } from './errorText.ts';
import { Group, Note, Page, Rows } from './Page.tsx';
import { useNow } from './HomePage.tsx';
import { useLongPress } from './longPress.ts';
import { pickProps, Time, type RowPick } from './rows.tsx';
import { CheckMark, GuardedAction, SelectingBar, SelectingFoot } from './Selecting.tsx';
import './notices.css';

/** Where an action went, in words: its chat's or terminal's title on its
 * machine, as the phone knows them; nothing for one it does not (never the
 * chat's, terminal's or request's id). */
export function actionPlace(
  item: UncertainActionRecord,
  s: Pick<MobileAppState, 'machines' | 'chatStates' | 'terminalRecords'>,
): string | undefined {
  const m = typeof item.payload.machineId === 'string' ? item.payload.machineId : '';
  const chat = typeof item.payload.chatId === 'string' ? item.payload.chatId : '';
  const terminal = typeof item.payload.terminal === 'string' ? item.payload.terminal : '';
  const rec = terminal ? s.terminalRecords[m]?.[terminal] : undefined;
  const title = chat ? s.chatStates[m]?.[chat]?.title?.trim() : rec ? terminalDisplayName(rec) : undefined;
  if (!title) return undefined;
  const machine = s.machines.length > 1 ? s.machines.find((x) => x.id === m)?.label : undefined;
  return machine ? `${title} · ${machine}` : title;
}

/** Where an action went: its chat or terminal, to open; null for none. */
function actionTarget(item: UncertainActionRecord): { machineId: string; chatId?: string; terminal?: string } | null {
  const machineId = typeof item.payload.machineId === 'string' ? item.payload.machineId : '';
  const chatId = typeof item.payload.chatId === 'string' ? item.payload.chatId : '';
  const terminal = typeof item.payload.terminal === 'string' ? item.payload.terminal : '';
  if (!machineId || (!chatId && !terminal)) return null;
  return chatId ? { machineId, chatId } : { machineId, terminal };
}

/** An action sent again from here, and what came of it. */
interface Resent {
  readonly id: string;
  readonly what: string;
  readonly state: 'sending' | 'sent' | 'refused' | 'unknown';
  readonly error?: string;
}

const what = (item: UncertainActionRecord): string => item.summary || t(`uncertain.kind.${item.kind}`);

/** An action of unknown outcome: what it was, when and where it went;
 * opening its place, sent again or put aside; held, it starts selecting. */
function UncertainRow({
  item,
  place,
  now,
  connected,
  pick,
  onOpen,
  onResend,
  onPutAside,
}: {
  readonly item: UncertainActionRecord;
  readonly place: string | undefined;
  readonly now: number;
  readonly connected: boolean;
  readonly pick: RowPick | undefined;
  readonly onOpen: (() => void) | undefined;
  readonly onResend: () => void;
  readonly onPutAside: () => void;
}) {
  // The tap that ends the hold toggles nothing (useLongPress swallows it),
  // also once the row turned into a check mark.
  const hold = useLongPress(pick ? pick.onToggle : () => startSelecting('uncertain', item.id));
  return (
    <ListRow
      {...hold}
      {...pickProps(pick)}
      className={pick ? 'm-uncertain' : 'm-row-wrap m-uncertain'}
      icon={
        pick ? (
          <span className="m-lead">
            <CheckMark picked={pick.picked} />
            <CircleHelp />
          </span>
        ) : (
          <CircleHelp />
        )
      }
      title={what(item)}
      badge={<Time at={item.sentAt} now={now} />}
      meta={[t(`uncertain.kind.${item.kind}`), place].filter(Boolean).join(' · ')}
      onOpen={pick ? () => {} : onOpen}
      actions={
        pick ? undefined : (
          <>
            <button type="button" disabled={!connected} onClick={onResend}>
              {t('uncertain.retryExplicit')}
            </button>
            <button type="button" onClick={onPutAside}>
              {t('uncertain.dismiss')}
            </button>
          </>
        )
      }
      data-row={`uncertain:${item.id}`}
    />
  );
}

export function UncertainPage() {
  const { hub } = useApp();
  const now = useNow();
  const items = useMobileStore((s) => s.uncertainActions);
  const connected = useMobileStore((s) => s.connectionStatus === 'connected');
  const machines = useMobileStore((s) => s.machines);
  const chatStates = useMobileStore((s) => s.chatStates);
  const terminalRecords = useMobileStore((s) => s.terminalRecords);
  const [resend, setResend] = useState<UncertainActionRecord | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [resent, setResent] = useState<readonly Resent[]>([]);
  const [error, setError] = useState<string | null>(null);
  // What was put aside last, with its Undo, while the page shows.
  const [aside, setAside] = useState<{ readonly text: string; readonly undo: () => void } | null>(null);
  const ids = useMemo(() => items.map((i) => i.id), [items]);
  const selection = useListSelection('uncertain', ids);
  const selecting = selection.active;

  const putAside = (list: readonly UncertainActionRecord[]) => {
    const ops = hub.opsRef.current;
    if (!ops || list.length === 0) return;
    const undo = ops.putAsideUncertainActions(list.map((i) => i.id));
    setAside({
      text: list.length === 1 ? t('uncertain.putAside', { what: what(list[0]!) }) : t('uncertain.putAsideAll', { count: list.length }),
      undo,
    });
  };

  const update = (id: string, patch: Partial<Resent>) => setResent((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));

  const sendAgain = (item: UncertainActionRecord) => {
    setError(null);
    setAside(null);
    let promise: Promise<{ readonly ok: boolean; readonly error?: string }>;
    try {
      promise = hub.opsRef.current!.explicitlyResendUncertainAction(item.id).promise;
    } catch (err) {
      setError(errorText(err));
      return;
    }
    setResent((rs) => [...rs.filter((r) => r.id !== item.id), { id: item.id, what: what(item), state: 'sending' }]);
    void promise.then(
      (reply) => update(item.id, reply.ok ? { state: 'sent' } : { state: 'refused', error: errorText(reply.error ?? 'failed') }),
      // Unknown again: it is listed again above; any other failure is said.
      (err: unknown) =>
        update(item.id, err instanceof MobileActionUncertainError ? { state: 'unknown' } : { state: 'refused', error: errorText(err) }),
    );
  };

  const resentMeta = (r: Resent): string =>
    r.state === 'sending'
      ? t('uncertain.sending')
      : r.state === 'sent'
        ? t('uncertain.sent')
        : r.state === 'unknown'
          ? t('uncertain.unknownAgain')
          : t('uncertain.refused', { reason: r.error ?? '' });

  return (
    <Page
      layer
      label={t('uncertain.title')}
      bar={
        selecting ? (
          <SelectingBar selection={selection} total={ids.length} />
        ) : (
          <AppBar leading={<BackButton onBack={navigateBack} />} title={t('uncertain.title')} />
        )
      }
      foot={
        selecting ? (
          <SelectingFoot count={selection.keys.length}>
            <GuardedAction
              id="putAside"
              label={t('select.putAside', { count: selection.keys.length })}
              guard="none"
              run={() => {
                const picked = new Set(selection.keys);
                selection.stop();
                putAside(items.filter((i) => picked.has(i.id)));
              }}
            />
          </SelectingFoot>
        ) : undefined
      }
    >
      <p className="m-note">{t('uncertain.bannerBody')}</p>
      {aside && (
        <div className="m-notice" role="status" data-notice="put-aside">
          <span className="m-notice-text">{aside.text}</span>
          <button
            type="button"
            className="sm"
            onClick={() => {
              aside.undo();
              setAside(null);
            }}
          >
            {t('uncertain.undo')}
          </button>
        </div>
      )}
      {items.length > 0 ? (
        <Group
          title={t('uncertain.bannerTitle', { count: items.length })}
          actions={
            items.length > 1 && !selecting ? (
              <HoldButton
                className="sm"
                hint={t('uncertain.holdDismissAll', { count: items.length })}
                onConfirm={() => putAside(items)}
                onFallback={() => setConfirmAll(true)}
                data-action="dismiss-all"
              >
                {t('uncertain.dismissAll')}
              </HoldButton>
            ) : undefined
          }
        >
          <Rows label={t('uncertain.title')} multiselectable={selecting}>
            {items.map((item) => {
              const target = actionTarget(item);
              return (
                <UncertainRow
                  key={item.id}
                  item={item}
                  place={actionPlace(item, { machines, chatStates, terminalRecords })}
                  now={now}
                  connected={connected}
                  pick={selecting ? { picked: selection.picked.has(item.id), onToggle: () => selection.toggle(item.id) } : undefined}
                  onOpen={
                    target
                      ? () =>
                          target.chatId
                            ? hub.openChatSession(target.machineId, target.chatId)
                            : hub.openTerminalSession(target.machineId, target.terminal!)
                      : undefined
                  }
                  onResend={() => setResend(item)}
                  onPutAside={() => putAside([item])}
                />
              );
            })}
          </Rows>
          {error && <Note tone="error">{error}</Note>}
        </Group>
      ) : (
        <EmptyState>{t('uncertain.none')}</EmptyState>
      )}
      {resent.length > 0 && (
        <Group title={t('uncertain.resentTitle')}>
          <Rows label={t('uncertain.resentTitle')}>
            {resent.map((r) => (
              <ListRow
                key={r.id}
                className="m-row-wrap m-row-plain"
                icon={r.state === 'sending' ? <Spinner /> : <CircleHelp />}
                title={r.what}
                meta={resentMeta(r)}
                data-row={`resent:${r.id}`}
                data-state={r.state}
              />
            ))}
          </Rows>
        </Group>
      )}
      {resend && (
        <Dialog title={t('uncertain.confirmTitle')} onCancel={() => setResend(null)}>
          <div className="dialog-body">{t('uncertain.confirmBody', { what: what(resend) })}</div>
          <div className="dialog-actions">
            <button type="button" autoFocus onClick={() => setResend(null)}>
              {t('dialog.cancel')}
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => {
                const item = resend;
                setResend(null);
                sendAgain(item);
              }}
            >
              {t('uncertain.retryExplicit')}
            </button>
          </div>
        </Dialog>
      )}
      {confirmAll && (
        <Dialog title={t('uncertain.dismissAllTitle', { count: items.length })} onCancel={() => setConfirmAll(false)}>
          <div className="dialog-body">{t('uncertain.dismissAllBody')}</div>
          <div className="dialog-actions">
            <button type="button" autoFocus onClick={() => setConfirmAll(false)}>
              {t('dialog.cancel')}
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => {
                setConfirmAll(false);
                putAside(items);
              }}
            >
              {t('uncertain.dismissAll')}
            </button>
          </div>
        </Dialog>
      )}
    </Page>
  );
}
