// Attention & notifications domain package: dismissed attention tombstones,
// visibility/seen tracking, OS & in-app notifications + badge counts, and sounds.
export {
  attentionFingerprint,
  attentionKey,
  clearDismissedForMachine,
  dismissAllAttention,
  dismissAttentionItem,
  isAttentionDismissed,
  restoreAttention,
  subscribeDismissed,
  useDismissedVersion,
  type DismissableAttentionItem,
} from './dismissedAttention';
export { followViewsSeen, noteViewSeen, pageFocused, paneFocused, paneOnScreen, terminalOnScreen } from './seen';
export {
  badgeCount,
  closeNotification,
  dispatchNotification,
  focusNotificationTarget,
  initNotifications,
  lookedAt,
  notificationPermission,
  notifyAgent,
  onPermissionChange,
  requestNotifyPermission,
  updateBadge,
  type NotificationTarget,
  type NotifyOptions,
} from './notify';
export { mutedAgents, playSound, soundFor, unlockAudio, type SoundContext, type SoundKind } from './sound';
