// Shared /ws reconnection bus: decouples feature stores that resync after a
// socket drop from the transport module itself (so tests mocking `lib/conn`
// never break module-level `onReconnect` registrations).

const reconnectListeners = new Set<() => void>();

/** Subscribes to /ws reconnections (fires after any disconnect -> connect cycle). */
export function onReconnect(fn: () => void): () => void {
  reconnectListeners.add(fn);
  return () => {
    reconnectListeners.delete(fn);
  };
}

/** Notifies subscribers that /ws reconnected so cached feature stores can resynchronize. */
export function emitReconnect(): void {
  const failed = () => console.warn('Reconnect listener failed');
  for (const fn of [...reconnectListeners]) {
    if (!reconnectListeners.has(fn)) continue;
    try {
      void Promise.resolve(fn()).catch(failed);
    } catch {
      failed();
    }
  }
}
