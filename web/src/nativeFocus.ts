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

const providers = new Set<NativeFocusProvider>();

/** Registers a native focus provider; returns a disposer that removes it. */
export function registerNativeFocusProvider(provider: NativeFocusProvider): () => void {
  providers.add(provider);
  return () => {
    providers.delete(provider);
  };
}

/** Returns the first active native key context reported by a registered provider, if any. */
export function activeNativeFocus(): ActiveNativeFocus | undefined {
  for (const p of providers) {
    const context = p.keyContext();
    if (context) {
      return {
        context,
        ...(p.syncFocusedPane ? { syncFocusedPane: () => p.syncFocusedPane!() } : {}),
      };
    }
  }
  return undefined;
}
