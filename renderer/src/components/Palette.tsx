import { inWindow, mainWindow, useWindow } from '@workspace/ui/window';
// The command palette (⌘K) and the workspaces' (workspace.switch): a field
// over the kit's list of options (ui/OptionList.tsx, the dropdowns' rows,
// matching and keys), listing what paletteItems.ts gives when it opens. A
// dialog of the overlay stack: Escape and Close Pane close it and the
// keyboard goes back where it was; it plays its exit, then leaves the page
// (Presence).
//
// Opened over several tabs, workspaces or machines selected together, the
// field starts with how many (Backspace on the empty field, or its ×, leaves
// them out) and the list holds the commands that act on them, which then
// run on them (paletteItems.ts targetedItems).
//
// A command that asks for a name (a branch, a tag, a stash's message) asks
// once the palette has closed, in the kit's quick input where the palette
// was: run without an anchor (RunOptions.anchor), it opens at the top of
// the window, centered, and takes the keyboard.
import { useEffect, useMemo, useRef, useState } from 'react';
import { History, X } from 'lucide-react';
import { useKeys } from '../commands/keybindings';
import { usePluginList } from '../plugin-host/catalog';
import { useHubPlugins } from '../core/hubPlugins';
import { useWindowUI } from '../state/store';
import { t } from '../i18n';
import { notePaletteRun, paletteItems, paletteTargets, targetedItems, type PaletteEntry, type PaletteMode } from '../commands/paletteItems';
import { useSize } from '../core/sizes';
import { escapeTop, useOverlay } from '@workspace/ui/overlay';
import { Presence } from '@workspace/ui/presence';
import { OptionList, optionId, optionMetrics } from '@workspace/ui/OptionList';
import { dropdownRows, rowForKey, rowKey, selectable, stepRow, type DropdownItem } from '@workspace/ui/options';
import { IconButton } from '@workspace/ui/IconButton';

// The matcher is the kit's lists' (lib/match.ts); the agents' starts are
// listed by paletteItems.ts.
export { matchScore } from '@workspace/ui/match';
export { agentStartItems } from '../commands/paletteItems';

function buildPaletteItems(
  window: Window,
  mode: PaletteMode,
  targets: ReturnType<typeof paletteTargets>,
  _plugins: unknown,
  _generation: unknown,
  _keys: unknown,
): PaletteEntry[] {
  return inWindow(window, () => (targets ? targetedItems(targets) : paletteItems(mode)));
}

export function Palette() {
  const mode = useWindowUI((s) => s.mode);
  return <Presence value={mode}>{(m) => <PaletteView mode={m} />}</Presence>;
}

function PaletteView({ mode }: { mode: PaletteMode }) {
  const window = useWindow();

  const close = () => useWindowUI.forWindow(window).setState({ mode: undefined });
  // The objects selected when it opened, which its commands act on.
  const [targets, setTargets] = useState(() => (mode === 'commands' && window === mainWindow() ? paletteTargets() : undefined));
  const [q, setQ] = useState('');
  // The keyboard's item, by its id; the first that can run while none is.
  const [activeId, setActiveId] = useState<string>();
  // Switched to the other palette while open: it starts afresh.
  const [shown, setShown] = useState(mode);
  if (shown !== mode) {
    setShown(mode);
    setQ('');
    setActiveId(undefined);
    setTargets(mode === 'commands' && window === mainWindow() ? paletteTargets() : undefined);
  }
  const inputRef = useRef<HTMLInputElement>(null);
  const reveal = useRef(false);
  // A dialog of the overlay stack: Escape and Close (Cmd+W) close it, and
  // the keyboard goes back where it was.
  const overlay = useOverlay<HTMLDivElement>({ layer: 'dialog', onClose: close });

  useEffect(() => {
    const id = setTimeout(() => inputRef.current?.focus(), 0);
    return () => clearTimeout(id);
  }, []);

  // A package can be replaced while the palette is open. Keep the original
  // targets, but rebuild command callbacks for their current owners.
  const plugins = usePluginList((s) => s.list);
  const generation = useHubPlugins((s) => s.document);
  const keys = useKeys();
  const items = useMemo<PaletteEntry[]>(
    () => buildPaletteItems(window, mode, targets, plugins, generation, keys),
    [mode, targets, window, plugins, generation, keys],
  );
  const byId = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);
  const rows = useMemo(
    () =>
      dropdownRows(
        items.map((i): DropdownItem => ({
          value: i.id,
          label: i.label,
          hint: i.hint,
          keywords: i.hint,
          icon: i.icon ?? (!q && i.recent ? <History className="palette-recent" aria-label={t('palette.recent')} /> : undefined),
          disabled: i.disabled,
          disabledReason: i.disabledReason,
        })),
        q,
      ),
    [items, q],
  );
  const found = activeId === undefined ? -1 : rows.findIndex((r) => rowKey(r) === activeId);
  const active = found >= 0 ? found : stepRow(rows, -1, 1);
  const move = (i: number) => {
    reveal.current = true;
    setActiveId(rowKey(rows[i]));
  };
  // Only the items in view are drawn, so every item is listed however many
  // there are: rows of one height, in a view of at most half the window.
  const rowPx = useSize('toolbar');
  const metrics = useMemo(() => optionMetrics(rows, rowPx), [rows, rowPx]);
  const viewHeight = Math.min(metrics.total, Math.round(window.innerHeight * 0.5));
  const page = Math.max(1, Math.floor(viewHeight / rowPx) - 1);

  const run = (i: number) => {
    const r = rows[i];
    if (!selectable(r) || r.kind !== 'item') return;
    const entry = byId.get(r.item.value);
    close();
    if (entry && mode === 'commands' && !targets) notePaletteRun(entry.id);
    inWindow(window, () => entry?.run());
  };

  const field = (
    <input
      ref={inputRef}
      value={q}
      role="combobox"
      aria-expanded
      aria-controls="palette-list"
      aria-autocomplete="list"
      aria-activedescendant={active >= 0 ? optionId('palette', active) : undefined}
      aria-label={t(
        targets ? 'palette.placeholderTargets' : mode === 'workspaces' ? 'palette.placeholderWorkspaces' : 'palette.placeholder',
      )}
      placeholder={t(
        targets ? 'palette.placeholderTargets' : mode === 'workspaces' ? 'palette.placeholderWorkspaces' : 'palette.placeholder',
      )}
      spellCheck={false}
      autoComplete="off"
      onChange={(e) => {
        setQ(e.target.value);
        setActiveId(undefined);
        reveal.current = true;
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        const to = rowForKey(e.key, rows, active, page);
        if (e.key === 'Escape') escapeTop();
        else if (e.key === 'Tab') {
          // Keep focus trapped in the palette's single search input.
        } else if (to !== undefined) move(to);
        else if (e.key === 'Enter') run(active);
        else if (e.key === 'Backspace' && !q && targets) {
          setTargets(undefined);
          setActiveId(undefined);
        } else return;
        e.preventDefault();
      }}
    />
  );

  return (
    <div ref={overlay.ref} className="palette-backdrop" data-float="" {...overlay.props} onMouseDown={close}>
      <div className="palette" data-overlay-box="" onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
        {targets ? (
          <div className="palette-head">
            <span className="palette-targets">
              {t('palette.targets', { n: targets.length })}
              <IconButton
                icon={X}
                label={t('palette.targetsDrop')}
                tabIndex={-1}
                onPress={() => {
                  setTargets(undefined);
                  setActiveId(undefined);
                  inputRef.current?.focus();
                }}
              />
            </span>
            {field}
          </div>
        ) : (
          field
        )}
        <OptionList
          id="palette"
          look="palette"
          rows={rows}
          metrics={metrics}
          height={rows.length ? viewHeight : undefined}
          active={active}
          reveal={reveal}
          selectsActive
          onActive={(i) => setActiveId(rowKey(rows[i]))}
          onPress={(i) => run(i)}
          label={t('palette.placeholder')}
          emptyText={t(targets ? 'palette.noTargetCommands' : 'palette.noMatch')}
        />
      </div>
    </div>
  );
}
