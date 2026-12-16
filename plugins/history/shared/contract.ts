export const HistoryGeneration = { Current: 'current', Previous: 'previous' } as const;

export type Generation = (typeof HistoryGeneration)[keyof typeof HistoryGeneration];
export const intervalSeconds = { min: 10, max: 600, default: 30 } as const;

/** Hard limits of the snapshots; the machine clamps what the hub asks for. */
export const HistoryLimits = {
  minLines: 100,
  maxLines: 10000,
  minTerminals: 1,
  maxTerminals: 128,
  minTotalBytes: 1 << 20,
  maxTotalBytes: 512 << 20,
  minDays: 1,
  maxDays: 30,
  /** One generation of one terminal. */
  maxBytes: 2 << 20,
  /** HistoryCaptureResult.errors. */
  maxErrors: 32,
} as const;

export interface HistorySnapshot {
  pid: number;
  /** Milliseconds since the epoch. */
  at: number;
  lines: number;
  bytes: number;
  cols: number;
  rows: number;
}

/** One terminal's snapshots: the current generation's fields (at 0 when it
 * has only a previous one), and the previous one when there is one. */
export interface HistoryEntry extends HistorySnapshot {
  terminal: string;
  /** The terminal core itself restored the screen of the program before. */
  restored?: boolean;
  previous?: HistorySnapshot;
}

export interface HistoryList {
  terminals: HistoryEntry[];
  restoreScreen: boolean;
}
