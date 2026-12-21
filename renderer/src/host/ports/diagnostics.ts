import type { ShellDiagnosticEntry } from '@workspace/desktop-contract';

/** Desktop shell bounded diagnostics port (works even while the hub is offline). */
export interface DiagnosticsPort {
  readonly available: boolean;
  readonly canClear: boolean;
  list(): Promise<ShellDiagnosticEntry[]>;
  clear(): Promise<boolean>;
  onCleared?(fn: (through: number) => void): () => void;
  onEntry(fn: (entry: ShellDiagnosticEntry) => void): () => void;
}
