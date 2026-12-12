// What a pane's content says in its pane's header
// (docs/features/52-ui-components.md#panes): a pane has one header row, its
// state, title and source, then the content's actions, then the pane's own
// (split, maximize, "⋯", close). A pane's body holds what its actions act on
// (an editor's text, a PDF's page), its header is drawn apart from it
// (components/PaneHeader.tsx): the pane gives its body a store
// (PaneHeaderSlot), the body says there what goes in the header
// (usePaneHeader, or PaneHeaderActions), the header draws it.
//
// - status: what the content is beside the title (unsaved, read only, not
//   saved to the machine yet); actions: the content's ActionBar items, each
//   with its priority against the pane's own (split 20, maximize 30, move
//   40): what does not fit folds into the header's "⋯", the lowest first.
// - Several parts of a body may each say theirs (an editor's file actions
//   and the PDF it shows): they are drawn by order, then in the order they
//   first spoke.
// - A body under no header (a test, a place that shows two PDFs side by side
//   and gives them none) draws them itself with PaneHeaderActions: one line
//   of its own, the same items.
import {
  createContext,
  Fragment,
  useContext,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from 'react';
import { ActionBar, type ActionBarItem } from './ActionBar';

/** What one part of a pane's content says in the header. */
export interface PaneHeaderConfig {
  /** Beside the title: the content's state. */
  status?: ReactNode;
  /** The content's actions, before the pane's own. */
  actions?: readonly ActionBarItem[];
  /** Where it goes among the parts of the same content (lower first, 0 by
   * default). */
  order?: number;
}

/** What the header draws: every part's, in order. */
export interface PaneHeaderContent {
  status: readonly ReactNode[];
  actions: readonly ActionBarItem[];
}

export interface PaneHeaderStore {
  get(): PaneHeaderContent;
  /** One part's (its owner's) config; undefined takes it away. */
  set(owner: object, config: PaneHeaderConfig | undefined): void;
  subscribe(fn: () => void): () => void;
}

const NONE: PaneHeaderContent = { status: [], actions: [] };

export function createPaneHeaderStore(): PaneHeaderStore {
  const parts = new Map<object, { config: PaneHeaderConfig; seq: number }>();
  const listeners = new Set<() => void>();
  let seq = 0;
  let merged = NONE;
  const merge = () => {
    const list = [...parts.values()].sort((a, b) => (a.config.order ?? 0) - (b.config.order ?? 0) || a.seq - b.seq);
    merged = list.length
      ? {
          status: list.flatMap((p) =>
            p.config.status === undefined || p.config.status === null || p.config.status === false ? [] : [p.config.status],
          ),
          actions: list.flatMap((p) => p.config.actions ?? []),
        }
      : NONE;
    for (const l of [...listeners]) l();
  };
  return {
    get: () => merged,
    set(owner, config) {
      if (config) parts.set(owner, { config, seq: parts.get(owner)?.seq ?? seq++ });
      else if (!parts.delete(owner)) return;
      merge();
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
  };
}

/** The store of the header a pane's body is under; null under none. */
export const PaneHeaderSlot = createContext<PaneHeaderStore | null>(null);

/** Says config in the header of the pane the caller is in, each render;
 * true while there is one. */
export function usePaneHeader(config: PaneHeaderConfig): boolean {
  const store = useContext(PaneHeaderSlot);
  const owner = useRef<object>({}).current;
  useLayoutEffect(() => {
    store?.set(owner, config);
  });
  useLayoutEffect(() => () => store?.set(owner, undefined), [store, owner]);
  return !!store;
}

/** What the bodies under a store say of their header. */
export function usePaneHeaderContent(store: PaneHeaderStore | null | undefined): PaneHeaderContent {
  return useSyncExternalStore(
    (fn) => store?.subscribe(fn) ?? (() => {}),
    () => store?.get() ?? NONE,
    () => store?.get() ?? NONE,
  );
}

/** The content's status, beside a title. */
export function PaneHeaderStatus({ status }: { status: readonly ReactNode[] }): ReactElement | null {
  if (!status.length) return null;
  return (
    <>
      {status.map((s, i) => (
        <Fragment key={i}>{s}</Fragment>
      ))}
    </>
  );
}

/** Says config in the pane's header; under none, draws it on a line of its
 * own here (its status, then its actions at the end, as the header would). */
export function PaneHeaderActions({
  config,
  label,
  className,
}: {
  config: PaneHeaderConfig;
  /** The toolbar's accessible name, when it is drawn here. */
  label: string;
  className?: string;
}): ReactElement | null {
  if (usePaneHeader(config)) return null;
  return (
    <div className={['ui-pane-bar', className].filter(Boolean).join(' ')} data-pane-bar="">
      {config.status !== undefined && config.status !== null && config.status !== false && (
        <span className="ui-pane-bar-status">{config.status}</span>
      )}
      <ActionBar items={config.actions ?? []} label={label} />
    </div>
  );
}

// The stores of the panes' bodies, by a key the pane's header knows them by
// (its machine and pane): the body and the header are drawn apart.
const stores = new Map<string, PaneHeaderStore>();
const registry = new Set<() => void>();

/** A pane's body gives its header its store; returns its removal. */
export function registerPaneHeader(key: string, store: PaneHeaderStore): () => void {
  stores.set(key, store);
  for (const l of [...registry]) l();
  return () => {
    if (stores.get(key) !== store) return;
    stores.delete(key);
    for (const l of [...registry]) l();
  };
}

/** The store of the pane key's body, null while it has none. */
export function usePaneHeaderStore(key: string | undefined): PaneHeaderStore | null {
  return useSyncExternalStore(
    (fn) => {
      registry.add(fn);
      return () => void registry.delete(fn);
    },
    () => (key ? (stores.get(key) ?? null) : null),
    () => (key ? (stores.get(key) ?? null) : null),
  );
}
