// Hub-internal programmatic API over a machine's terminals (used by host
// bridges such as Agent Collaboration, docs/features/47-agent-collab.md), so
// callers outside features/terminals never touch hc.Conn, Backend, hiddenRecord,
// or layout tree parsing directly.
//
// Invariants enforced here:
//   - Hidden terminals (agentproto.hidden) and other-machine terminals
//     (otherMachine) are always excluded from list, readVisibleScreen,
//     writeInput, and close.
//   - readVisibleScreen ALWAYS passes `lines: 0` to `terminal.read` so
//     background reads never scroll programs on the alternate screen
//     (AGENTS.md).
import { LAYOUT_DOCUMENT, layoutTerminalWorkspaces } from '../../../backend/shared/lib/layout.ts';
import { HCError, type Conn } from '../../../backend/shared/proto/hc/index.ts';
import { Fail } from '../../../backend/kernel/fail.ts';
import type { Backend } from './backend.ts';
import { hiddenRecord, isObject, otherMachine, type Rec } from './records.ts';
import { shells } from './shells.ts';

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

/** Reads the machine's layout document over conn and maps each placed terminal
 * address to its workspace id; returns an empty map when unavailable. */
async function placedTerminals(conn: Conn | null | undefined, signal?: AbortSignal): Promise<Map<string, string>> {
  if (!conn) return new Map();
  try {
    const doc = await conn.call<unknown>('doc.get', { name: LAYOUT_DOCUMENT }, { signal });
    return layoutTerminalWorkspaces(doc);
  } catch {
    return new Map();
  }
}

export function createTerminalControl(getBackend: (machine: string) => Backend | undefined): TerminalControl {
  const requireConn = (machine: string): { b: Backend; conn: Conn } => {
    const b = getBackend(machine);
    const conn = b?.connection();
    if (!b || !conn) throw new Fail('terminals_unavailable', 503, 'terminal core is not connected');
    return { b, conn };
  };

  /** Resolves terminalId on machine, refusing hidden terminals and terminals
   * belonging to another machine on the terminal core. */
  const resolveVisible = async (
    machine: string,
    terminalId: string,
    signal?: AbortSignal,
  ): Promise<{ conn: Conn; rec: Rec & { address: string } }> => {
    const { b, conn } = requireConn(machine);
    const local = b.localTarget(terminalId);
    if (local === null || b.isHidden(local)) throw new Fail('not_found', 404, 'terminal not found');
    const rec = await conn.call<unknown>('terminal.get', { terminal: local }, { signal });
    if (
      !isObject(rec) ||
      typeof rec.address !== 'string' ||
      !rec.address ||
      otherMachine(rec.address) ||
      hiddenRecord(rec) ||
      b.isHidden(rec.address)
    ) {
      throw new Fail('not_found', 404, 'terminal not found');
    }
    return { conn, rec: rec as Rec & { address: string } };
  };

  return {
    async list(machine, signal) {
      const b = getBackend(machine);
      if (!b) return [];
      const placed = await placedTerminals(b.connection(), signal);
      const out: TerminalSummary[] = [];
      for (const addr of b.live()) {
        if (otherMachine(addr) || b.isHidden(addr)) continue;
        const rec = b.record(addr);
        if (!rec || hiddenRecord(rec) || (typeof rec.address === 'string' && otherMachine(rec.address))) continue;
        const labels = isObject(rec.labels) ? rec.labels : {};
        out.push({
          id: addr,
          nodeId: machine,
          // Where the user sees it; a terminal run_in_pane ran that no page
          // placed yet falls back to its workspace label.
          workspaceId: placed.get(addr) ?? (typeof labels.workspace === 'string' ? labels.workspace : undefined),
          title: typeof rec.title === 'string' ? rec.title : typeof rec.name === 'string' ? rec.name : addr,
          state: typeof rec.state === 'string' ? rec.state : 'live',
          cwd: typeof rec.cwd === 'string' ? rec.cwd : undefined,
          cols: typeof rec.cols === 'number' ? rec.cols : undefined,
          rows: typeof rec.rows === 'number' ? rec.rows : undefined,
          protected: labels.protected === '1' || labels.protected === 'true',
        });
      }
      return out;
    },

    async readVisibleScreen(machine, terminalId, signal) {
      const { conn, rec } = await resolveVisible(machine, terminalId, signal);
      // Strictly enforce lines: 0 per AGENTS.md so background reads never
      // scroll alternate-screen programs.
      const res = await conn.call<{ text?: string }>('terminal.read', { terminal: rec.address, lines: 0 }, { signal });
      return { text: typeof res?.text === 'string' ? res.text : '' };
    },

    async writeInput(machine, terminalId, data, signal) {
      const { b } = requireConn(machine);
      const local = b.localTarget(terminalId);
      if (local === null || b.isHidden(local)) throw new Fail('not_found', 404, 'terminal not found');
      try {
        await shells(b).send(terminalId, data, signal);
      } catch (e) {
        if (e instanceof Fail) throw e;
        if (e instanceof HCError) {
          if (e.kind === 'not_found') throw new Fail('not_found', 404, 'terminal not found');
          if (e.kind === 'unavailable') throw new Fail('terminals_unavailable', 503, 'terminal core is not connected');
        }
        if (e instanceof Error && e.message === 'the terminal core is not connected') {
          throw new Fail('terminals_unavailable', 503, 'terminal core is not connected');
        }
        throw e;
      }
    },

    async spawn(machine, opts) {
      const { conn } = requireConn(machine);
      const labels: Record<string, string> = { workspace: opts.workspaceId };
      // The pane's name, as the user names one (its tab's title).
      if (opts.label) labels.name = opts.label;
      const res = await conn.call<Record<string, unknown>>(
        'terminal.run',
        {
          ...(opts.command ? { argv: ['/bin/sh', '-c', opts.command] } : {}),
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          keep: true,
          labels,
        },
        { signal: opts.signal },
      );
      const id =
        typeof res?.address === 'string'
          ? res.address
          : isObject(res?.terminal) && typeof res.terminal.address === 'string'
            ? res.terminal.address
            : '';
      if (!id) throw new Fail('spawn_failed', 502, 'terminal core returned no terminal address');
      return { terminalId: id };
    },

    async close(machine, terminalId, signal) {
      const { conn, rec } = await resolveVisible(machine, terminalId, signal);
      await conn.call('terminal.kill', { terminal: rec.address }, { signal });
    },
  };
}
