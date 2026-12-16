// Codes of client-side request failures, separated from lib/api.ts so
// pure wire-protocol mirrors stay free of i18n/DOM dependencies.

/** Codes of failures the app makes itself, besides the hub's. */
export const ClientCode = {
  /** The request did not reach the hub (fetch failed). */
  Network: 'network',
  HubOutdated: 'hub_outdated',
  /** The connection broke while the request was under way. */
  Disconnected: 'disconnected',
  /** The user cancelled it. */
  Cancelled: 'cancelled',
} as const;
