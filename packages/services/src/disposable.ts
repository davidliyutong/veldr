// VS Code-inspired disposable primitives for deterministic plugin resource
// cleanup: idempotent disposal, safe error isolation across disposers, and
// immediate auto-disposal of resources registered after a store is disposed.

/** A resource that releases its subscriptions, listeners, or registrations. */
export interface Disposable {
  dispose(): void;
}

/** Wraps a cleanup callback as an idempotent Disposable. */
export function toDisposable(fn: () => void): Disposable {
  let disposed = false;
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      fn();
    },
  };
}

/** Combines multiple disposables into a single idempotent Disposable with
 * error isolation across each disposer. */
export function combineDisposables(...items: Disposable[]): Disposable {
  let disposed = false;
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      for (let i = items.length - 1; i >= 0; i--) {
        try {
          items[i]!.dispose();
        } catch (err) {
          console.warn('combineDisposables: dispose failed', err);
        }
      }
    },
  };
}

/** Owns a set of Disposables released together on clear() or dispose().
 * Disposers run in reverse registration order with full error isolation.
 * Items added after dispose() are disposed immediately instead of leaking. */
export class DisposableStore implements Disposable {
  readonly #items = new Set<Disposable>();
  #disposed = false;
  readonly #capacity: number;
  constructor(capacity = Infinity) {
    this.#capacity = capacity;
  }

  get isDisposed(): boolean {
    return this.#disposed;
  }

  get size(): number {
    return this.#items.size;
  }

  /** Tracks a disposable and returns it; auto-disposes immediately if this
   * store has already been disposed. */
  add<T extends Disposable>(disposable: T): T {
    if ((disposable as unknown) === this) {
      throw new Error('DisposableStore: cannot add store to itself');
    }
    if (this.#disposed) {
      try {
        disposable.dispose();
      } catch (err) {
        console.warn('DisposableStore: dispose failed on already-disposed store', err);
      }
      return disposable;
    }
    if (this.#items.size >= this.#capacity && !this.#items.has(disposable)) {
      disposable.dispose();
      throw new Error('DisposableStore: capacity exceeded');
    }
    this.#items.add(disposable);
    return disposable;
  }

  /** Convenience helper registering a cleanup function via toDisposable(). */
  addFn(fn: () => void): Disposable {
    const owned = toDisposable(() => {
      this.delete(owned);
      fn();
    });
    return this.add(owned);
  }

  /** Stops tracking disposable without calling dispose() on it. */
  delete(disposable: Disposable): boolean {
    return this.#items.delete(disposable);
  }

  /** Disposes every currently tracked item without marking the store disposed. */
  clear(): void {
    if (this.#items.size === 0) return;
    const snapshot = [...this.#items];
    this.#items.clear();
    for (let i = snapshot.length - 1; i >= 0; i--) {
      try {
        snapshot[i]!.dispose();
      } catch (err) {
        console.warn('DisposableStore: dispose failed', err);
      }
    }
  }

  /** Idempotently marks the store disposed and releases all tracked items. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.clear();
  }
}

export interface AsyncDisposable {
  dispose(): Promise<void>;
}
