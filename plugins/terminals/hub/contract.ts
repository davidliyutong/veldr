import type { Machine } from '../../../backend/plugin-api/machines.ts';
import { contribution, service } from '../../../backend/plugin-api/plugin.ts';
import { manifest } from '../manifest.gen.ts';

/** Summary of a visible (non-hidden, local-to-core) terminal on a machine. */
export interface TerminalSummary {
  readonly id: string;
  readonly nodeId: string;
  readonly workspaceId?: string;
  readonly title: string;
  readonly state: string;
  readonly cwd?: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly protected: boolean;
}

export interface TerminalSpawnOptions {
  readonly command?: string;
  readonly cwd?: string;
  readonly workspaceId: string;
  readonly label?: string;
  readonly signal?: AbortSignal;
}

/** Programmatic terminal operations owned by features/terminals. */
export interface TerminalControl {
  list(machine: string, signal?: AbortSignal): Promise<TerminalSummary[]>;
  /** Reads only the currently visible screen (strictly passes `lines: 0`). */
  readVisibleScreen(machine: string, terminalId: string, signal?: AbortSignal): Promise<{ text: string }>;
  /** Writes text or encoded key bytes into a visible terminal as a resumed viewer. */
  writeInput(machine: string, terminalId: string, data: string, signal?: AbortSignal): Promise<void>;
  /** Spawns a kept terminal tagged with workspace and optional pane name labels. */
  spawn(machine: string, opts: TerminalSpawnOptions): Promise<{ terminalId: string }>;
  /** Kills a visible terminal by address/target. */
  close(machine: string, terminalId: string, signal?: AbortSignal): Promise<void>;
}

export interface Shells {
  /** Every live terminal, sorted. */
  all(): string[];
  /** The pid of the terminal's shell (0 when it has none) and whether it
   * waits at its prompt: an interactive shell is its own process group, in
   * the foreground while it reads a command line. */
  shell(addr: string, signal?: AbortSignal): Promise<{ pid: number; idle: boolean }>;
  /** Types text into the terminal. */
  send(addr: string, text: string, signal?: AbortSignal): Promise<void>;
}

export interface Cores {
  paneEnv(machine: Machine, options?: { gpu?: string }): Record<string, string> | undefined;
  /** The shells of a machine's terminals, while its backend is connected. */
  shells(machine: string): Shells | undefined;
  /** Programmatic terminal operations enforcing hidden-terminal exclusion and
   * `lines: 0` screen reads. */
  readonly control: TerminalControl;
}
export interface Layouts {
  /** A document of a machine's terminal core (doc.get's answer): over its
   * backend's connection while that is ready (watched: onDocChange tells of
   * the document's changes from then on), else over a connection of its own
   * that ends with the read and starts no core. */
  readDoc(machine: string, name: string, signal: AbortSignal): Promise<{ doc: unknown; watched: boolean }>;
  /** Calls fn when a document of a machine's terminal core changed (its
   * name), or, without a name, when any may have: the backend's connection
   * came, went or missed events. Returns what stops it. */
  onDocChange(fn: (machine: string, name?: string) => void): () => void;
  /** Follows a machine for the hub until the function returned is called:
   * its terminals' agents are detected, and told on /ws, while no client
   * follows it; no terminal core is started for it. */
  observe(machine: string): () => void;
}

export interface LaunchEnvironment {
  pane?(machine: Machine, options?: { gpu?: string }): Record<string, string> | undefined;
  ready?(machine: Machine, ready: boolean): void;
  workspace?(
    machine: Machine,
    workspace: string,
    signal: AbortSignal,
  ): Promise<{ env: Record<string, string>; names: string[]; presets: string[] } | undefined>;
}

export const cores = service<Cores>()(manifest, 'cores');
export const layouts = service<Layouts>()(manifest, 'layouts');
export const launchEnv = contribution<LaunchEnvironment>()(manifest, 'launchEnv');

// The terminal core keeps one observer while any session detector is registered.
export const observation = contribution<true>()(manifest, 'observation');
