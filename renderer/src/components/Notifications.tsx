import { useSyncExternalStore } from 'react';
import { RequestCard } from '@workspace/ui/RequestCard';
import { copyWithFeedback } from '@workspace/ui/toast';
import { allUnsaved, onUnsavedChange, unsavedVersion } from '../state/panes';
import { t } from '../i18n';
// The window's notification area (ui/notifications.tsx) showing the
// store's toasts, whose clocks stop while the pointer or the keyboard is in
// it (state/store.ts pauseToasts). Each window's root mounts one: the main
// window, a detached tab's, a program window's page.
//
// Every toast that leaves goes to the window's notification history
// (ui/notifyHistory.ts) with how it left: the store's clock marks one
// whose time ran out, the area one the user dismissed or acted on; any
// other was taken away by the app.
import { markToastLeaving, toastLeft } from '@workspace/ui/notifyHistory';
import { NotificationRegion, RequestStack } from '@workspace/ui/notifications';
import { pauseToasts, resumeToasts, useStore } from '../state/store';

/** Takes a toast away (its dismiss button, its action once run). */
export function dismissToast(id: number) {
  useStore.setState((s) => (s.toasts.some((x) => x.id === id) ? { toasts: s.toasts.filter((x) => x.id !== id) } : s));
}

const hold = (held: boolean) => (held ? pauseToasts() : resumeToasts());

const dismissedByUser = (id: number) => {
  markToastLeaving(id, 'dismissed');
  dismissToast(id);
};
const actedOn = (id: number) => markToastLeaving(id, 'acted');

/** When each toast of the store was shown. */
const shownAt = new Map<number, number>();

/** Keeps the store's toasts in the history as they leave. */
export function followToastHistory(): () => void {
  for (const x of useStore.getState().toasts) shownAt.set(x.id, Date.now());
  return useStore.subscribe((s, prev) => {
    if (s.toasts === prev.toasts) return;
    const now = new Set(s.toasts.map((x) => x.id));
    for (const x of prev.toasts) {
      if (now.has(x.id)) continue;
      toastLeft(x, shownAt.get(x.id));
      shownAt.delete(x.id);
    }
    for (const x of s.toasts) if (!shownAt.has(x.id)) shownAt.set(x.id, Date.now());
  });
}

function unavailableDrafts(_version: number, _machines: unknown) {
  return allUnsaved().filter((d) => d.guard.unavailable?.());
}

export function UnavailableDrafts() {
  const version = useSyncExternalStore(onUnsavedChange, unsavedVersion);
  const machines = useStore((s) => s.machines);
  const drafts = unavailableDrafts(version, machines);
  if (!drafts.length) return null;
  return (
    <RequestStack label={t('unsaved.title')}>
      {drafts.map(({ guard }) => (
        <RequestCard
          key={guard.resource}
          title={guard.name}
          tone="warning"
          deny={{ label: t('unsaved.removeDraft'), onPress: () => guard.discard?.() }}
          allow={{ label: t('unsaved.copy'), onPress: () => void copyWithFeedback(guard.content?.() ?? '') }}
        >
          {t('unsaved.unavailable')}
        </RequestCard>
      ))}
    </RequestStack>
  );
}

let following: (() => void) | undefined;

/** corner: the window has no status bar, and so no history to keep. */
export function Notifications({ corner }: { corner?: boolean }) {
  if (!corner) following ??= followToastHistory();
  const toasts = useStore((s) => s.toasts);
  return <NotificationRegion toasts={toasts} onDismiss={dismissedByUser} onAction={actedOn} onHold={hold} corner={corner} />;
}
