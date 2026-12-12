import type { ShellDiagnosticEntry } from '../contract';

/** Desktop shell bounded diagnostics port (works even while the hub is offline). */
export interface DiagnosticsPort {
  readonly available: boolean;
  readonly canClear: boolean;
  list(): Promise<ShellDiagnosticEntry[]>;
  clear(): Promise<boolean>;
  onEntry(fn: (entry: ShellDiagnosticEntry) => void): () => void;
}
