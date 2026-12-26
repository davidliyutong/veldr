// The database viewer's sidebar: the saved connections (or the SQLite
// file the pane opened) above the tables, views and collections of the
// one chosen, each with its columns. Both lists are the app's trees
// (components/tree): rows chosen with a press or the keyboard (↑ ↓ Home
// End, ← → to fold and unfold, Enter), their tools shown while pointed at,
// what a row is about in full in its hint. It stays at the pane's left,
// hidden and shown again from the pane's header.
import { useId, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { Copy, CopyPlus, Pencil, PlugZap, Plus, RefreshCw, Search, Trash2, Unplug } from 'lucide-react';
import { restoreBooleanMap } from '@workspace/ui/persistentState';
import { openMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { Section, TreeRow, navigationKey, type NavRow } from '@host/tree';
import { useFindTarget } from '@host/findTarget';
import { t } from '@host/i18n';
import { Engine, ObjectKind, type DbColumn, type DbConnectionSummary, type DbObject, type DbSchemaResult } from './api';
import { groupObjects, matchRanges, objectKey, qualifiedName, sameObject, type ObjectRef } from './model';
import { EngineIcon, ErrorNote, KeyIcon, KindIcon } from './parts';
import { Badge, copyWithFeedback, IconButton, Tooltip, usePersistentState } from '@workspace/ui';
import { IconButtonSize } from '@workspace/ui/IconButton';

/** A tree's keyboard: the row it is on (the cursor), moved by the keys
 * the app's trees answer; Enter or Space opens it. */
function useTreeKeys(
  rows: readonly NavRow[],
  start: string | undefined,
  open: (id: string) => void,
  fold?: (id: string, unfold: boolean) => void,
) {
  const ref = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState<string>();
  const shown = cursor !== undefined && rows.some((r) => r.id === cursor) ? cursor : undefined;
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // A row's buttons keep their own keys.
    if (e.target !== e.currentTarget) return;
    if ((e.key === 'Enter' || e.key === ' ') && shown !== undefined) {
      e.preventDefault();
      open(shown);
      return;
    }
    const nav = navigationKey(e, rows, shown ?? start);
    if (!nav) return;
    e.preventDefault();
    if (nav.kind === 'move') {
      setCursor(nav.to);
      const el = [...(ref.current?.querySelectorAll<HTMLElement>('[data-id]') ?? [])].find((x) => x.dataset.id === nav.to);
      el?.scrollIntoView?.({ block: 'nearest' });
    } else if (nav.kind === 'expand' || nav.kind === 'collapse') fold?.(nav.id, nav.kind === 'expand');
  };
  const onFocus = (e: FocusEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget && shown === undefined) setCursor(start ?? rows[0]?.id);
  };
  return { ref, cursor: shown, setCursor, onKeyDown, onFocus };
}

/** One of the sidebar's trees, answering its keys (useTreeKeys). */
function Tree({ keys, label, children }: { keys: ReturnType<typeof useTreeKeys>; label: string; children: ReactNode }) {
  return (
    <div
      ref={keys.ref}
      className="tree db-tree"
      role="tree"
      tabIndex={0}
      aria-label={label}
      onKeyDown={keys.onKeyDown}
      onFocus={keys.onFocus}
    >
      {children}
    </div>
  );
}

/** Why a list of the sidebar could not be read. */
const SideError = ({ text }: { text: string }) => <ErrorNote className="db-side-error" text={text} />;

/** What a list of the sidebar says in its place (being read, empty). */
const SideNote = ({ children }: { children: ReactNode }) => <div className="db-side-note">{children}</div>;

export interface NavigatorProps {
  hidden: boolean;
  /** False while the parent kept-alive DatabasePane is hidden in another tab. */
  paneShown?: boolean;
  /** The SQLite file the pane opened, or '' for saved connections. */
  sqlitePath: string;
  sqliteAllowWrite: boolean;
  connections: readonly DbConnectionSummary[];
  /** Why the saved connections could not be read. */
  connectionsError: string | null;
  selectedConnId: string;
  testingConnId: string | null;
  onSelectConnection(id: string): void;
  onNewConnection(): void;
  onEditConnection(c: DbConnectionSummary): void;
  onDeleteConnection(c: DbConnectionSummary): void;
  onTestConnection(id: string): void;
  /** A new connection's dialog with c's settings (its password typed again). */
  onDuplicateConnection(c: DbConnectionSummary): void;
  /** Ends the hub's session with c's database. */
  onDisconnectConnection(c: DbConnectionSummary): void;
  schema: DbSchemaResult | null;
  schemaLoading: boolean;
  schemaError: string | null;
  selectedObj: ObjectRef | null;
  onSelectObject(o: ObjectRef): void;
  onRefresh(): void;
}

export function Navigator(p: NavigatorProps) {
  const source = p.sqlitePath !== '' || p.selectedConnId !== '';
  const sideRef = useRef<HTMLElement>(null);
  return (
    <aside className="db-side" ref={sideRef} hidden={p.hidden}>
      {p.sqlitePath ? <SqliteSource path={p.sqlitePath} allowWrite={p.sqliteAllowWrite} /> : <Connections {...p} />}
      {source && <Objects {...p} sideRef={sideRef} />}
    </aside>
  );
}

function SqliteSource({ path, allowWrite }: { path: string; allowWrite: boolean }) {
  const name = path.replace(/\/+$/, '').split('/').pop() || path;
  return (
    <div className="db-source">
      <div className="db-side-head">
        <span className="ellipsis">{t('databases.sqlite.file')}</span>
        <Badge tone={allowWrite ? 'warning' : 'neutral'}>
          {allowWrite ? t('databases.sqlite.editable') : t('databases.sqlite.readOnly')}
        </Badge>
      </div>
      <Tooltip content={path} placement="bottom">
        <div className="db-source-file">
          <EngineIcon engine={Engine.SQLite} />
          <div className="db-source-text">
            <span className="ellipsis">{name}</span>
            <span className="db-source-path ellipsis">{path}</span>
          </div>
        </div>
      </Tooltip>
    </div>
  );
}

function connectionTitle(c: DbConnectionSummary): string {
  const who = c.username ? `${c.username}@` : '';
  const db = c.database ? `/${c.database}` : '';
  return [c.name, t(`databases.engine.${c.engine}`), `${who}${c.host}:${c.port}${db}`, c.readOnly ? t('databases.field.readOnly') : '']
    .filter(Boolean)
    .join(' · ');
}

/** A saved connection's menu: what its row's buttons do, and more. */
function connectionMenu(p: NavigatorProps, c: DbConnectionSummary): MenuEntry[] {
  return [
    { label: t('databases.open'), run: () => p.onSelectConnection(c.id) },
    'sep',
    {
      label: t('databases.test'),
      icon: <PlugZap />,
      disabled: p.testingConnId === c.id,
      run: () => p.onTestConnection(c.id),
    },
    {
      label: t('databases.disconnect'),
      icon: <Unplug />,
      run: () => p.onDisconnectConnection(c),
    },
    'sep',
    {
      label: t('databases.edit'),
      icon: <Pencil />,
      run: () => p.onEditConnection(c),
    },
    {
      label: t('databases.duplicate'),
      icon: <CopyPlus />,
      run: () => p.onDuplicateConnection(c),
    },
    {
      label: t('databases.copyName'),
      icon: <Copy />,
      run: () => void copyWithFeedback(c.name),
    },
    {
      label: t('databases.copyAddress'),
      run: () => void copyWithFeedback(`${c.host}:${c.port}`),
    },
    'sep',
    {
      label: t('databases.delete'),
      icon: <Trash2 />,
      danger: true,
      run: () => p.onDeleteConnection(c),
    },
  ];
}

function Connections(p: NavigatorProps) {
  const rows = useMemo<NavRow[]>(() => p.connections.map((c) => ({ id: c.id, label: c.name })), [p.connections]);
  const keys = useTreeKeys(rows, p.selectedConnId || undefined, p.onSelectConnection);
  const add = <IconButton icon={Plus} label={t('databases.newConnection')} onPress={p.onNewConnection} />;
  return (
    <Section
      id="databases.connections"
      className="db-conns"
      title={t('databases.connections')}
      count={p.connections.length || undefined}
      actions={add || undefined}
    >
      {p.connectionsError && <SideError text={p.connectionsError} />}
      {p.connections.length === 0 ? (
        <div className="db-side-empty">
          <span>{t('databases.noConnections')}</span>
          <button type="button" className="sm" onClick={p.onNewConnection}>
            <Plus />
            {t('databases.newConnection')}
          </button>
        </div>
      ) : (
        <Tree keys={keys} label={t('databases.connections')}>
          {p.connections.map((c) => (
            <Tooltip key={c.id} content={connectionTitle(c)} placement="bottom">
              <TreeRow
                depth={0}
                data-id={c.id}
                className="db-conn-row"
                selected={c.id === p.selectedConnId}
                cursor={c.id === keys.cursor}
                icon={<EngineIcon engine={c.engine} />}
                label={c.name}
                description={`${c.host}:${c.port}`}
                onClick={() => {
                  keys.setCursor(c.id);
                  p.onSelectConnection(c.id);
                }}
                onContextMenu={(e) => openMenu(e, connectionMenu(p, c))}
                actions={
                  <IconButtonSize.Provider value="sm">
                    <IconButton
                      icon={PlugZap}
                      label={t('databases.testNamed', { name: c.name })}
                      disabledReason={p.testingConnId === c.id ? 'running' : undefined}
                      onPress={() => p.onTestConnection(c.id)}
                    />
                    <IconButton icon={Pencil} label={t('databases.editNamed', { name: c.name })} onPress={() => p.onEditConnection(c)} />
                    <IconButton
                      icon={Trash2}
                      danger
                      label={t('databases.deleteNamed', { name: c.name })}
                      onPress={() => p.onDeleteConnection(c)}
                    />
                  </IconButtonSize.Provider>
                }
              />
            </Tooltip>
          ))}
        </Tree>
      )}
    </Section>
  );
}

const COLUMN = '\u0000';

function columnTitle(c: DbColumn): string {
  return [
    `${c.name}: ${c.type}`,
    c.primaryKey ? t('databases.primaryKey') : '',
    c.nullable ? '' : t('databases.column.notNull'),
    c.defaultValue != null ? t('databases.column.default', { value: c.defaultValue }) : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

function Objects(p: NavigatorProps & { sideRef: RefObject<HTMLElement | null> }) {
  // The filter and the tables opened, per source (a connection, a SQLite
  // file), kept in this window while it stays open.
  const kept = { backing: 'session', scope: p.sqlitePath || p.selectedConnId } as const;
  const [query, setQuery] = usePersistentState('databases.nav.filter', '', kept);
  const [expanded, setExpanded] = usePersistentState('databases.nav.expanded', {}, { ...kept, restore: restoreBooleanMap });
  const searchRef = useRef<HTMLInputElement>(null);
  const targetKey = `db-nav:${useId()}`;

  useFindTarget(
    targetKey,
    p.sideRef,
    {
      open(seed?: string) {
        if (seed) setQuery(seed);
        searchRef.current?.focus({ preventScroll: true });
        searchRef.current?.select();
      },
      close() {
        if (query) setQuery('');
      },
    },
    !p.hidden && p.paneShown !== false,
  );
  const objects = p.schema?.objects ?? [];
  const groups = useMemo(() => groupObjects(objects, query), [objects, query]);
  const byKey = useMemo(() => new Map(objects.map((o) => [objectKey(o), o])), [objects]);
  const rows = useMemo<NavRow[]>(
    () =>
      groups.flatMap((g) =>
        g.objects.flatMap((o) => {
          const key = objectKey(o);
          const cols = o.columns?.length ? o.columns : undefined;
          const row: NavRow = { id: key, label: o.name, ...(cols ? { expanded: !!expanded[key] } : {}) };
          return cols && expanded[key] ? [row, ...cols.map((c) => ({ id: key + COLUMN + c.name, parent: key, label: c.name }))] : [row];
        }),
      ),
    [groups, expanded],
  );
  const select = (o: DbObject) => p.onSelectObject({ ...(o.schema ? { schema: o.schema } : {}), name: o.name });
  const keys = useTreeKeys(
    rows,
    p.selectedObj ? objectKey(p.selectedObj) : undefined,
    (id) => {
      const o = byKey.get(id.split(COLUMN)[0]!);
      if (o) select(o);
    },
    (id, unfold) => setExpanded((prev) => ({ ...prev, [id]: unfold })),
  );
  return (
    <Section
      id="databases.objects"
      className="db-objects"
      title={t('databases.tables')}
      count={p.schema ? objects.length : undefined}
      actions={<IconButton icon={RefreshCw} label={t('databases.refresh')} onPress={p.onRefresh} />}
    >
      <label className="db-search">
        <Search />
        <input
          ref={searchRef}
          type="search"
          spellCheck={false}
          placeholder={t('databases.filterObjects')}
          aria-label={t('databases.filterObjects')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && query) {
              e.stopPropagation();
              setQuery('');
            }
          }}
        />
      </label>
      {p.schemaError && <SideError text={p.schemaError} />}
      {p.schemaLoading && !p.schema && <SideNote>{t('databases.rows.loading')}</SideNote>}
      {!p.schemaLoading && !p.schemaError && p.schema && groups.length === 0 && <SideNote>{t('databases.noObjects')}</SideNote>}
      {groups.length > 0 && (
        <Tree keys={keys} label={t('databases.tables')}>
          {groups.map((g) => (
            <div key={g.schema ?? ''} role={g.schema !== undefined ? 'group' : 'none'} aria-label={g.schema}>
              {g.schema !== undefined && (
                <div className="db-group" aria-hidden>
                  {g.schema}
                </div>
              )}
              {g.objects.map((o) => {
                const key = objectKey(o);
                const cols = o.columns?.length ? o.columns : undefined;
                const open = !!expanded[key];
                return (
                  <div key={key} role="none">
                    <Tooltip content={qualifiedName(o)} placement="bottom">
                      <TreeRow
                        depth={0}
                        data-id={key}
                        className="db-obj-row"
                        expanded={cols ? open : undefined}
                        onToggle={() => setExpanded((prev) => ({ ...prev, [key]: !prev[key] }))}
                        selected={sameObject(p.selectedObj, o)}
                        cursor={keys.cursor === key}
                        icon={<KindIcon kind={o.kind} />}
                        label={o.name}
                        highlight={matchRanges(o.name, query)}
                        description={o.kind === ObjectKind.View ? t('databases.badge.view') : undefined}
                        onClick={() => {
                          keys.setCursor(key);
                          select(o);
                        }}
                      />
                    </Tooltip>
                    {open &&
                      cols?.map((c) => {
                        const id = key + COLUMN + c.name;
                        return (
                          <Tooltip key={c.name} content={columnTitle(c)} placement="bottom">
                            <TreeRow
                              depth={1}
                              data-id={id}
                              data-column=""
                              cursor={keys.cursor === id}
                              icon={c.primaryKey ? <KeyIcon /> : <span className="db-col-icon" />}
                              label={c.name}
                              description={c.type}
                              onClick={() => keys.setCursor(id)}
                            />
                          </Tooltip>
                        );
                      })}
                  </div>
                );
              })}
            </div>
          ))}
        </Tree>
      )}
    </Section>
  );
}
