/** Public /ws events handled or emitted by the transfers plugin. */
export const WS_EVENTS = [
  { type: 'download.watch', direction: 'in', owner: 'backend' },
  { type: 'download.cancel', direction: 'in', owner: 'backend' },
  { type: 'download', direction: 'out', owner: 'backend' },
] as const;
