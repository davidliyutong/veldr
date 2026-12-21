// Pure leaf registry for plugins whose native embedded views (e.g. isolated
// Electron WebContentsViews) take keyboard focus and need a distinct desktop
// menu KeyContext plus pre-command layout pane synchronization.

export type NativeKeyContext = 'vscode';

export interface NativeFocusProvider {
  /** Active native key context if this plugin's native view currently holds keyboard focus. */
  keyContext(): NativeKeyContext | undefined;
  /** Optional pre-command hook ensuring the layout's focused pane matches the focused native view. */
  syncFocusedPane?(): void;
}

export interface ActiveNativeFocus {
  context: NativeKeyContext;
  syncFocusedPane?: () => void;
}

const providers = new Map<NativeFocusProvider, symbol>();

/** Registers a native focus provider; returns a disposer that removes it. */
export function registerNativeFocusProvider(provider: NativeFocusProvider): () => void {
  const owner = Symbol();
  providers.set(provider, owner);
  return () => {
    if (providers.get(provider) === owner) providers.delete(provider);
  };
}

/** Returns the first active native key context reported by a registered provider, if any. */
export function activeNativeFocus(): ActiveNativeFocus | undefined {
  for (const [p, owner] of [...providers]) {
    const current = () => providers.get(p) === owner;
    if (!current()) continue;
    const context = p.keyContext();
    if (context && current()) {
      return {
        context,
        ...(p.syncFocusedPane
          ? {
              syncFocusedPane: () => {
                if (current()) p.syncFocusedPane!();
              },
            }
          : {}),
      };
    }
  }
  return undefined;
}
