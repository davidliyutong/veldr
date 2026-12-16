// Multi-client session management: controller election, watcher codec
// negotiation, flow pacing, stale recovery and frame delivery.
import { Flow, after } from '../flow.ts';
import { QUEUE, layerEvent, windowEvent, type Client, type CursorImage, type Layer, type Msg, type Win } from './model.ts';

/** The client in control; null without clients. */
export function controllerOf(clients: readonly Client[]): Client | null {
  return clients.find((c) => c.control) ?? null;
}

/** Tells a new client its role, the windows, their layers, the pointer
 * and the helper's capabilities. */
export function announceClient(
  c: Client,
  state: {
    wins: ReadonlyMap<number, Win>;
    layers: ReadonlyMap<number, Layer>;
    cursor: CursorImage | null;
    helperCaps: number;
    capsEvent: () => object;
  },
): void {
  c.event({ ev: 'role', control: c.control });
  for (const m of state.wins.values()) c.event(windowEvent(m));
  for (const l of state.layers.values()) {
    const ev = layerEvent(state.wins, l);
    if (ev) c.event(ev);
  }
  if (state.cursor) c.event({ ev: 'cursor', cursor: state.cursor });
  if (state.helperCaps !== 0) c.event(state.capsEvent());
}

/** Updates whether window m is watched and the video codecs all its
 * watchers decode. */
export function watchersChanged(clients: readonly Client[], m: Win, stopVideo: (m: Win) => void, wakePump: () => void): void {
  let codecs: string[] = [];
  let watched = false;
  for (const c of clients) {
    if (c.paused.has(m.id)) continue;
    const cs = c.watched.get(m.id);
    if (!cs) continue;
    codecs = watched ? codecs.filter((k) => cs.includes(k)) : [...cs];
    watched = true;
  }
  m.watched = watched;
  m.codecs = codecs;
  if (!watched) stopVideo(m);
  wakePump();
}

/** The client whose acknowledgements pace window m: the controller while
 * it watches m, else the client attached longest that does. */
export function pacerOf(clients: readonly Client[], m: Win): Client | null {
  const c = controllerOf(clients);
  if (c?.watched.has(m.id) && !c.paused.has(m.id)) return c;
  return clients.find((x) => x.watched.has(m.id) && !x.paused.has(m.id)) ?? null;
}

/** Starts window m's flow anew when its pacer changed: what was on its
 * way and what was measured were about another client. */
export function repaceWindow(clients: readonly Client[], m: Win): void {
  const p = pacerOf(clients, m);
  if (p === m.pacer) return;
  m.pacer = p;
  m.acked = m.seq;
  m.flow = new Flow();
}

/** Sends window m in full to the clients whose frames were dropped, once
 * their queues have room. */
export function resendStale(clients: readonly Client[], m: Win, refresh: (m: Win) => void): void {
  let full = false;
  for (const c of clients) {
    if (c.paused.has(m.id) || !c.stale.has(m.id) || c.q.length > QUEUE / 2) continue;
    if (!full) {
      full = true;
      m.keyWanted = true;
      refresh(m);
    }
    c.stale.delete(m.id);
    c.from.set(m.id, (m.seq + 1) >>> 0);
  }
}

/** The clients a frame of window w with sequence seq goes to, and
 * whether each paces the window. */
export function frameTargets(
  wins: ReadonlyMap<number, Win>,
  clients: readonly Client[],
  w: number,
  seq: number,
): Array<{ c: Client; pace: boolean }> {
  const m = wins.get(w);
  if (!m) return [];
  const out = [];
  for (const c of clients) {
    if (c.paused.has(w) || !c.watched.has(w) || c.stale.has(w) || after(c.from.get(w) ?? 0, seq)) continue;
    out.push({ c, pace: c === m.pacer });
  }
  return out;
}

/** Queues a frame for its targets: the pacer waits for room, another
 * client that has none misses it and is sent the window again later. */
export async function deliverFrame(
  wins: ReadonlyMap<number, Win>,
  w: number,
  ts: Array<{ c: Client; pace: boolean }>,
  msgs: Msg[],
  wmEnded: () => boolean,
): Promise<void> {
  const owner = wins.get(w);
  const ended = () => wmEnded() || wins.get(w) !== owner;
  for (const t of ts) {
    for (const msg of msgs) {
      if (ended()) return;
      if (t.pace) {
        if (!(await t.c.put(msg, ended))) break;
        continue;
      }
      if (!t.c.offer(msg)) {
        t.c.stale.add(w);
        break;
      }
    }
  }
}
