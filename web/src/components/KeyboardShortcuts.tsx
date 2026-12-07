// The keyboard shortcuts page of the settings, as VS Code's: every command
// with the keys in effect on this platform, grouped by section, where they
// come from (default or the user's) and conflicts. Double-clicking a row (or
// its menu's Change) records keys that replace its own; + records one more;
// × removes a key; reset returns to the defaults. A command held down
// (push-to-talk) also records a modifier held alone or tapped twice. The
// search matches commands, ids and key names, or the keys pressed while
// "record keys" is on. While a recorder or that search has the keyboard,
// keys are being recorded (keymap.ts recordKeys): push-to-talk leaves them
// to it.
// Changes replace the user's rules (PUT /api/keybindings), which the hub
// turns into the bindings of every platform. Only the rows in view of the
// settings' scrolling page are drawn (useTableWindow).

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { AlertTriangle, Keyboard, Plus, RotateCcw, X } from 'lucide-react';
import { hasMessage, t } from '../i18n';
import { bindingLabel, commandLabel, commandShown, recordKeys } from '../keymap';
import {
  altOnly,
  GESTURE_DOUBLE_MS,
  gestureOf,
  keyLabel,
  MAX_STROKES,
  modifierOfKey,
  strokeOf,
  tryNormalize,
  KeyError,
  normalizeKeys,
  type Modifier,
} from '../keys';
import { keysOf, resetRules, rulesFor, saveUserRules, useKeys, type Conflict } from '../keybindings';
import { openMenu, type MenuEntry } from '../contextMenu';
import { confirmDialog } from '../dialog';
import { copyWithFeedback, undoToast } from '../ui';
import { rowOffsets, visibleRows } from '../lib/windowed';

function sectionLabel(id: string): string {
  const k = `command.section.${id}`;
  return hasMessage(k) ? t(k) : id;
}

function problemLabel(code: string): string {
  const k = `keys.problem.${code}`;
  return hasMessage(k) ? t(k) : code;
}

/** Why a recorded sequence cannot be a binding, as shown; undefined when it can. */
export function recordError(seq: string): string | undefined {
  try {
    normalizeKeys(seq);
    return undefined;
  } catch (e) {
    const code = e instanceof KeyError ? e.code : 'key';
    const k = `keys.error.${code}`;
    return hasMessage(k) ? t(k) : code;
  }
}

/** The other commands a key also runs, by the conflicts the hub found. */
export function conflictsOf(conflicts: Conflict[], command: string, key: string): string[] {
  const out = new Set<string>();
  for (const c of conflicts) {
    const hit = c.key === key || (c.prefix && key.startsWith(c.key + ' ')) || (c.prefix && c.key.startsWith(key + ' '));
    if (hit && c.commands.includes(command)) for (const other of c.commands) if (other !== command) out.add(other);
  }
  return [...out];
}

/** Whether a command matches a search of words: its label, id or keys. */
export function commandMatches(label: string, id: string, keys: string[], q: string): boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const text = [label, id, ...keys.map((k) => bindingLabel(k)), ...keys].join(' ').toLowerCase();
  return words.every((w) => text.includes(w));
}

/** Which recording a row has open: replacing its keys or adding one. */
type Recording = { command: string; replace: boolean };

/** A row of the table: a section's heading or a command. */
type Entry = { key: string; section?: string; command?: string };

/** The rows of a table to draw: those in view of the page that scrolls it
 * (the settings' body) and a few around them, the others standing in as
 * space of their height (measured once drawn, else estimated), so a table
 * of any length scrolls as one of a few rows. All of them while all is
 * set (a row records keys) or before the page is measured (tests). */
export function useTableWindow(table: RefObject<HTMLElement | null>, entries: readonly Entry[], all: boolean) {
  const [view, setView] = useState({ top: 0, height: 0 });
  const measured = useRef(new Map<string, number>());
  const [, remeasured] = useState(0);
  useEffect(() => {
    const scroller = table.current?.closest<HTMLElement>('.settings-body');
    if (!scroller || !table.current) return;
    const update = () => {
      const top = table.current!.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      setView((v) => {
        const next = { top: scroller.scrollTop - top, height: scroller.clientHeight };
        return v.top === next.top && v.height === next.height ? v : next;
      });
    };
    update();
    scroller.addEventListener('scroll', update, { passive: true });
    const ro = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(update);
    ro?.observe(scroller);
    return () => {
      scroller.removeEventListener('scroll', update);
      ro?.disconnect();
    };
  }, [table]);
  const rem = typeof document === 'undefined' ? 13 : parseFloat(getComputedStyle(document.documentElement).fontSize) || 13;
  const heights = entries.map((e) => measured.current.get(e.key) ?? Math.round(e.section ? 2.4 * rem : 2.2 * rem + 4));
  const offsets = rowOffsets(heights);
  const [from, to] = all || view.height <= 0 ? [0, entries.length] : visibleRows(offsets, Math.max(0, view.top), view.height);
  // Rows drawn tell their heights, which place the others better.
  useLayoutEffect(() => {
    let changed = false;
    for (const el of table.current?.querySelectorAll<HTMLElement>('[data-entry]') ?? []) {
      const h = el.offsetHeight;
      if (h > 0 && measured.current.get(el.dataset.entry!) !== h) {
        measured.current.set(el.dataset.entry!, h);
        changed = true;
      }
    }
    if (changed) remeasured((n) => n + 1);
  });
  return { from, to, before: offsets[from], after: offsets[entries.length] - offsets[to] };
}

export function KeyboardShortcuts({ query, viewOnly, embedded }: { query: string; viewOnly: boolean; embedded?: boolean }) {
  const k = useKeys();
  const [error, setError] = useState<string>();
  const [recording, setRecording] = useState<Recording>();
  // Keys pressed in the record-keys search; it replaces the words.
  const [pressed, setPressed] = useState<string>();
  const [byKeys, setByKeys] = useState(false);
  const commands = useMemo(
    () =>
      k.commands.filter((c) => {
        if (!commandShown(c.id)) return false;
        const keys = keysOf(k.effective, c.id);
        if (byKeys) return !pressed || keys.some((key) => key === pressed || key.startsWith(pressed + ' '));
        return commandMatches(commandLabel(c.id), c.id, keys, query);
      }),
    [k.commands, k.effective, query, pressed, byKeys],
  );
  const sections = (k.sections.length ? k.sections : [...new Set(k.commands.map((c) => c.section))].map((id) => ({ id, order: 0 }))).filter(
    (s) => commands.some((c) => c.section === s.id),
  );
  const entries = useMemo<Entry[]>(
    () =>
      sections.flatMap((s) => [
        { key: `s:${s.id}`, section: s.id },
        ...commands.filter((c) => c.section === s.id).map((c) => ({ key: c.id, command: c.id })),
      ]),
    [sections.map((s) => s.id).join(), commands],
  );
  const table = useRef<HTMLDivElement>(null);
  const win = useTableWindow(table, entries, !!recording);
  const held = useMemo(() => new Set(k.commands.filter((c) => c.gestures).map((c) => c.id)), [k.commands]);
  if (embedded && commands.length === 0) return null;
  const save = async (rules: Parameters<typeof saveUserRules>[0]) => {
    setError(undefined);
    const err = await saveUserRules(rules);
    if (err) setError(err);
    return !err;
  };
  /** Takes keys away at once, with Undo that puts the rules back as they were. */
  const saveWithUndo = async (rules: Parameters<typeof saveUserRules>[0], done: string) => {
    const before = k.user;
    if (!(await save(rules))) return;
    undoToast(done, async () => {
      const err = await saveUserRules(before);
      if (err) throw new Error(err);
    });
  };
  /** Every rule of the user's, after a question naming how many are lost. */
  const resetAll = async () => {
    const ok = await confirmDialog({
      title: t('keys.resetAllTitle'),
      message: t('keys.resetAllConfirm', { n: k.user.length }),
      confirm: t('keys.resetAll'),
      danger: true,
    });
    if (ok) void saveWithUndo([], t('keys.resetAllDone'));
  };
  const changed = (id: string) => k.user.some((r) => r.command === id || r.command === `-${id}`);
  const menu = (id: string, keys: string[]): MenuEntry[] => [
    { label: t('keys.change'), disabled: viewOnly, run: () => setRecording({ command: id, replace: true }) },
    { label: t('keys.add'), disabled: viewOnly, run: () => setRecording({ command: id, replace: false }) },
    {
      label: t('keys.removeAll'),
      disabled: viewOnly || keys.length === 0,
      run: () => void saveWithUndo(rulesFor(k.user, k.defaults, id, []), t('keys.removedAll', { command: commandLabel(id) })),
    },
    {
      label: t('keys.reset'),
      disabled: viewOnly || !changed(id),
      run: () => void saveWithUndo(resetRules(k.user, id), t('keys.resetDone', { command: commandLabel(id) })),
    },
    'sep',
    { label: t('keys.copyId'), run: () => void copyWithFeedback(id) },
  ];

  return (
    <section className="settings-section">
      {embedded ? <h3>{t('settings.section.keyboard')}</h3> : <h2 className="settings-page-title">{t('settings.section.keyboard')}</h2>}
      {!embedded && (
        <div className="keys-toolbar">
          {!viewOnly && k.user.length > 0 && (
            <button type="button" className="sm" data-keys-reset-all="" onClick={() => void resetAll()}>
              {t('keys.resetAll')}
            </button>
          )}
          <span className="spacer" />
          <KeySearch
            active={byKeys}
            pressed={pressed}
            onToggle={() => {
              setByKeys(!byKeys);
              setPressed(undefined);
            }}
            onPress={setPressed}
          />
        </div>
      )}
      {k.problems.length > 0 && (
        <div className="settings-problems">
          <AlertTriangle />
          <div>
            <div>{t('keys.problems')}</div>
            {k.problems.map((p, i) => (
              <div key={i} className="muted small">
                {p.index >= 0 ? t('keys.problemAt', { n: p.index + 1 }) + ' · ' : ''}
                {problemLabel(p.code)}
                {p.detail ? ` · ${p.detail}` : ''}
              </div>
            ))}
          </div>
        </div>
      )}
      {error && <p className="error small">{error}</p>}
      <div className="keys-table" role="table" ref={table}>
        <div className="keys-row keys-head" role="row">
          <span role="columnheader">{t('keys.command')}</span>
          <span role="columnheader">{t('keys.keybinding')}</span>
          <span role="columnheader">{t('keys.source')}</span>
        </div>
        {win.before > 0 && <div aria-hidden style={{ height: win.before }} />}
        {entries.slice(win.from, win.to).map((e) => {
          if (e.section)
            return (
              <div key={e.key} className="keys-section" role="row" data-entry={e.key}>
                {sectionLabel(e.section)}
              </div>
            );
          const c = { id: e.command! };
          const keys = keysOf(k.effective, c.id);
          const user = changed(c.id);
          const rec = recording?.command === c.id ? recording : undefined;
          return (
            <div
              key={c.id}
              className={`keys-row ${user ? 'modified' : ''}`}
              role="row"
              data-command={c.id}
              data-entry={c.id}
              title={c.id}
              onDoubleClick={(e) =>
                !viewOnly && !(e.target as HTMLElement).closest('button') && setRecording({ command: c.id, replace: true })
              }
              onContextMenu={(e) => openMenu(e, menu(c.id, keys))}
            >
              <span className="ellipsis" role="cell">
                {commandLabel(c.id)}
              </span>
              <span className="keys-keys" role="cell">
                {rec?.replace ? null : keys.length === 0 && !rec ? <span className="muted small">—</span> : null}
                {!rec?.replace &&
                  keys.map((key) => {
                    const others = conflictsOf(k.conflicts, c.id, key);
                    return (
                      <span key={key} className={`key-chip ${others.length ? 'conflict' : ''}`}>
                        {others.length > 0 && (
                          <span title={t('keys.conflict', { commands: others.map(commandLabel).join(', ') })}>
                            <AlertTriangle />
                          </span>
                        )}
                        <kbd>{bindingLabel(key)}</kbd>
                        {!viewOnly && (
                          <button
                            className="icon key-remove"
                            title={t('keys.remove')}
                            onClick={() =>
                              void saveWithUndo(
                                rulesFor(
                                  k.user,
                                  k.defaults,
                                  c.id,
                                  keys.filter((x) => x !== key),
                                ),
                                t('keys.removedKey', { key: bindingLabel(key), command: commandLabel(c.id) }),
                              )
                            }
                          >
                            <X />
                          </button>
                        )}
                      </span>
                    );
                  })}
                {rec ? (
                  <Recorder
                    gestures={held.has(c.id)}
                    onDone={(seq) => {
                      setRecording(undefined);
                      if (!seq) return;
                      if (rec.replace) void save(rulesFor(k.user, k.defaults, c.id, [seq]));
                      else if (!keys.includes(seq)) void save(rulesFor(k.user, k.defaults, c.id, [...keys, seq]));
                    }}
                  />
                ) : (
                  !viewOnly && (
                    <button className="icon key-add" title={t('keys.add')} onClick={() => setRecording({ command: c.id, replace: false })}>
                      <Plus />
                    </button>
                  )
                )}
              </span>
              <span className="keys-source muted small" role="cell">
                {user ? t('keys.sourceUser') : keys.length ? t('keys.sourceDefault') : ''}
                {!viewOnly && user && (
                  <button
                    className="icon"
                    title={t('keys.reset')}
                    onClick={() => void saveWithUndo(resetRules(k.user, c.id), t('keys.resetDone', { command: commandLabel(c.id) }))}
                  >
                    <RotateCcw />
                  </button>
                )}
              </span>
            </div>
          );
        })}
        {win.after > 0 && <div aria-hidden style={{ height: win.after }} />}
        {commands.length === 0 && <p className="muted pad">{t('settings.noMatch')}</p>}
      </div>
      {!embedded && !viewOnly && <p className="muted small">{t('keys.hint')}</p>}
    </section>
  );
}

/** Searching by keys: while on, the keys pressed in the field are the
 * search. */
function KeySearch({
  active,
  pressed,
  onToggle,
  onPress,
}: {
  active: boolean;
  pressed?: string;
  onToggle(): void;
  onPress(seq: string | undefined): void;
}) {
  const field = useRef<HTMLSpanElement>(null);
  // Keys are recorded while the field has the keyboard.
  const recording = useRef<() => void>(undefined);
  const endRecording = () => {
    recording.current?.();
    recording.current = undefined;
  };
  useEffect(() => endRecording, []);
  useEffect(() => {
    if (active) field.current?.focus();
    else endRecording();
  }, [active]);
  return (
    <span className="key-search">
      <button className={`icon ${active ? 'on' : ''}`} aria-pressed={active} title={t('keys.searchByKeys')} onClick={onToggle}>
        <Keyboard />
      </button>
      {active && (
        <span
          ref={field}
          className="key-recorder"
          tabIndex={0}
          role="textbox"
          aria-label={t('keys.searchByKeys')}
          onFocus={() => {
            endRecording();
            recording.current = recordKeys();
          }}
          onBlur={endRecording}
          onKeyDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
            e.nativeEvent.stopImmediatePropagation();
            const plain = !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
            if (plain && e.key === 'Escape') return onToggle();
            if (plain && e.key === 'Backspace') return onPress(undefined);
            const stroke = strokeOf(e.nativeEvent);
            if (stroke) onPress(stroke);
          }}
        >
          {pressed ? keyLabel(pressed) : t('keys.pressToSearch')}
        </span>
      )}
    </span>
  );
}

/** The modifier a key press is when it is pressed alone, else undefined. */
function aloneModifier(e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }): Modifier | undefined {
  const mod = modifierOfKey(e.key);
  const others = [e.metaKey && 'cmd', e.ctrlKey && 'ctrl', e.altKey && 'alt', e.shiftKey && 'shift'].filter((m) => m && m !== mod);
  return others.length === 0 ? mod : undefined;
}

/** Records a key sequence: strokes as they are pressed, Enter to keep it,
 * Escape (or leaving the field) to cancel. With gestures, a modifier pressed
 * and let go alone records it held ("alt"), and once more soon after,
 * tapped twice ("alt alt"). Every key is cancelled, so in the desktop app
 * its menu (Cmd+Q included) does not act on it; while it is open keys are
 * being recorded (recordKeys), so push-to-talk neither takes a bound key
 * nor starts on a modifier held or tapped twice. */
export function Recorder({ onDone, gestures }: { onDone(seq?: string): void; gestures?: boolean }) {
  const [strokes, setStrokes] = useState<string[]>([]);
  const field = useRef<HTMLSpanElement>(null);
  const done = useRef(onDone);
  done.current = onDone;
  // The modifier down alone, and when the last one alone was let go.
  const lone = useRef<{ mod: Modifier; at: number } | undefined>(undefined);
  const lastTap = useRef<{ mod: Modifier; at: number } | undefined>(undefined);
  const seq = strokes.join(' ');
  const error = strokes.length ? recordError(seq) : undefined;
  // A stroke after a gesture starts again: a gesture goes with no other key.
  const add = (stroke: string) => setStrokes((s) => (s.length >= MAX_STROKES || gestureOf(s.join(' ')) ? [stroke] : [...s, stroke]));

  useEffect(() => {
    field.current?.focus();
  }, []);
  useEffect(() => recordKeys(), []);

  return (
    <span
      ref={field}
      className={`key-recorder ${error ? 'invalid' : ''}`}
      tabIndex={0}
      role="textbox"
      aria-label={t('keys.record')}
      onBlur={() => done.current()}
      onKeyUp={(e) => {
        if (!gestures) return;
        e.preventDefault();
        e.stopPropagation();
        const l = lone.current;
        lone.current = undefined;
        const mod = modifierOfKey(e.key);
        if (!l || l.mod !== mod) return;
        const tap = lastTap.current;
        const twice = seq === mod && tap?.mod === mod && l.at - tap.at <= GESTURE_DOUBLE_MS;
        lastTap.current = { mod, at: Date.now() };
        setStrokes(twice ? [mod, mod] : [mod]);
      }}
      onKeyDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
        e.nativeEvent.stopImmediatePropagation();
        if (gestures && !e.repeat) {
          const mod = aloneModifier(e);
          lone.current = mod ? { mod, at: Date.now() } : undefined;
          if (!mod) lastTap.current = undefined;
        }
        const plain = !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
        if (plain && e.key === 'Escape') return done.current();
        if (plain && e.key === 'Enter' && strokes.length) {
          if (!error) done.current(tryNormalize(seq));
          return;
        }
        if (plain && e.key === 'Backspace' && strokes.length) return setStrokes((s) => s.slice(0, -1));
        const stroke = strokeOf(e);
        if (stroke) add(stroke);
      }}
    >
      {strokes.length ? bindingLabel(seq) : t(gestures ? 'keys.pressGesture' : 'keys.press')}
      {error && <span className="error small"> · {error}</span>}
      {!error && strokes.length > 0 && altOnly(strokes[0]) && <span className="muted small"> · {t('keys.altOnly')}</span>}
    </span>
  );
}
