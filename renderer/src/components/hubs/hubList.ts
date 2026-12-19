// @state paired-hubs | Desktop window and paired hub id | pairing edits and connection events | reread the shell list after overlapping changes | release the snapshot with the last view | Desktop pairing manifest and live connections
// @state-input hub-partitions | An incomplete manifest leaves readable entries available for display only
// One paired-hub catalog per window. An unversioned status can update an
// existing row, but a list already in flight might predate that event.
import { useSyncExternalStore } from 'react';
import type { HubListSnapshot, HubStatusEvent } from '@workspace/desktop-contract';
import { host, type HostPorts } from '../../host';
import { readOwner } from '../../lib/listReader';

function applyHubStatusEvent(snap: HubListSnapshot, ev: HubStatusEvent): HubListSnapshot {
  const activeHubId = ev.activeHubId ?? snap.activeHubId;
  const hubs = snap.hubs.map((h) =>
    h.id === ev.hubId
      ? {
          ...h,
          state: ev.state,
          transport: ev.transport,
          build: ev.build ?? h.build,
          apiVersion: ev.apiVersion ?? h.apiVersion,
          caps: ev.caps ?? h.caps,
          error: ev.error,
          errorCode: ev.errorCode,
          stderr: ev.stderr,
        }
      : h,
  );
  return { ...snap, activeHubId, hubs };
}

const listeners = new Set<() => void>();
let snapshot: HubListSnapshot | null = null;
let stop: (() => void) | undefined;

function publish(next: HubListSnapshot) {
  snapshot = next;
  for (const notify of listeners) notify();
}

const reader = readOwner(
  (hubs: HostPorts['hubs']) => hubs.list(),
  publish,
  () => {},
);
async function refresh() {
  // A transient IPC failure leaves the last known list on screen.
  if (listeners.size) await reader.load('hubs', host().hubs, 'refresh').catch(() => {});
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) {
    let live = true;
    const off = host().hubs.onStatus((event) => {
      if (!live) return;
      const known = snapshot?.hubs.some((hub) => hub.id === event.hubId);
      if (snapshot && known && !snapshot.catalogError) publish(applyHubStatusEvent(snapshot, event));
      if (!known || reader.current('hubs')) void refresh();
    });
    stop = () => {
      live = false;
      reader.reset();
      snapshot = null;
      off();
    };
    void refresh();
  }
  return () => {
    if (listeners.delete(notify) && !listeners.size) {
      const release = stop;
      stop = undefined;
      release?.();
    }
  };
}

const inactive = () => () => {};
export function useHubList(active: boolean) {
  const value = useSyncExternalStore(active ? subscribe : inactive, () => (active ? snapshot : null));
  return { snapshot: value, refresh };
}
