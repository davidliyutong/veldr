// The listening ports of the machines as the browser panes last read them:
// the Ports popover's (probed for their protocols), the list of the origin
// a pane shows (BrowserPane.tsx), and the check of a pane whose page was
// refused, which share one read per machine.
import { create } from 'zustand';
import { browserApi, isRemote, parseAddress, type ListeningPort } from './api';

interface Read {
  ports: ListeningPort[];
  /** When it was read (Date.now()). */
  at: number;
}

export const useListening = create<Record<string, Read>>(() => ({}));

/** How long a read serves the origin's list before the pointer reads again. */
export const LISTENING_FRESH_MS = 30_000;

/** The ports of machine m a pane may show: on this computer, not the hub's
 * own listeners (its forwards, its address), which are no page. */
function shownPorts(m: string, list: readonly ListeningPort[]): ListeningPort[] {
  return isRemote(m) ? [...list] : list.filter((p) => parseAddress(String(p.port)).kind === 'page');
}

/** Reads machine m's listening ports (probe: with their protocols) and
 * keeps them; a read without probing keeps the protocols an earlier probe
 * found. */
export async function readListening(m: string, o: { probe?: boolean; signal?: AbortSignal } = {}): Promise<ListeningPort[]> {
  const read = shownPorts(m, await browserApi.listening(m, o.signal, !!o.probe));
  const before = new Map((useListening.getState()[m]?.ports ?? []).map((p) => [p.port, p]));
  const ports = o.probe ? read : read.map((p) => (p.protocol ? p : { ...p, protocol: before.get(p.port)?.protocol }));
  useListening.setState({ [m]: { ports, at: Date.now() } });
  return ports;
}

/** Whether machine m's ports were read lately. */
export const listeningFresh = (m: string): boolean => Date.now() - (useListening.getState()[m]?.at ?? 0) < LISTENING_FRESH_MS;

/** Forgets every read (tests). */
export function resetListening() {
  useListening.setState({}, true);
}
