// The keyboard shortcuts page of the settings, as VS Code's: every command
// with the keys in effect on this platform, its section, where they come
// from (default or the user's) and conflicts, in the kit's Table (sorted by
// a column's header; in the sections' order until one is chosen). A double
// click on a row, Enter on it or its menu's Change records keys that replace
// its own; + records one more; × removes a key; reset returns to the
// defaults. A command held down (push-to-talk) also records a modifier held
// alone or tapped twice. The search matches commands, ids and key names, or
// the keys pressed while "record keys" is on. While a recorder or that
// search has the keyboard, keys are being recorded (keymap.ts recordKeys):
// push-to-talk leaves them to it.
// Changes replace the user's rules (PUT /api/keybindings), which the hub
// turns into the bindings of every platform. Only the rows in view of the
// table are drawn (the Table's windowed rows, a row's height each), the row
// recording keys among them (it has the keyboard); the page fills the
// settings' body, where the table scrolls (settings.css keys-page), and in a
// search's results the table is a few rows high.

import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { AlertTriangle, Keyboard, Plus, RotateCcw, X } from 'lucide-react';
import { hasMessage, t } from '../i18n';
import { bindingLabel, commandLabel, commandShown, recordKeys } from '../commands/keymap';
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
} from '../commands/keys';
import { keysOf, resetRules, rulesFor, saveUserRules, useKeys, type Conflict } from '../commands/keybindings';
import type { MenuEntry } from '../contextMenu';
import { confirmDialog } from '../dialog';
import { useSize } from '../lib/sizes';
import { copyWithFeedback, IconButton, SEL_ID, Table, Tooltip, undoToast, type DisabledReason, type TableColumn } from '../ui';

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

/** A row of the table: a command, under its section. */
interface Row {
  id: string;
  section: string;
  /** Its section's place, then its own, in the order the hub lists them. */
  rank: number;
}

export function KeyboardShortcuts({ query, viewOnly, embedded }: { query: string; viewOnly: boolean; embedded?: boolean }) {
  const k = useKeys();
  const [error, setError] = useState<string>();
  const [recording, setRecording] = useState<Recording>();
  // Keys pressed in the record-keys search; it replaces the words.
  const [pressed, setPressed] = useState<string>();
  const [byKeys, setByKeys] = useState(false);
  const rowHeight = useSize('row');
  // A plain click on a row opens nothing (Enter on it records): set while one is handled.
  const clicking = useRef(false);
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
  const sections = useMemo(
    () => (k.sections.length ? k.sections : [...new Set(k.commands.map((c) => c.section))].map((id) => ({ id, order: 0 }))),
    [k.sections, k.commands],
  );
  const rows = useMemo<Row[]>(
    () =>
      sections.flatMap((s, si) =>
        commands.filter((c) => c.section === s.id).map((c, ci) => ({ id: c.id, section: s.id, rank: si * 1e6 + ci })),
      ),
    [sections, commands],
  );
  const held = useMemo(() => new Set(k.commands.filter((c) => c.gestures).map((c) => c.id)), [k.commands]);
  if (embedded && commands.length === 0) return null;
  const reason: DisabledReason | undefined = viewOnly ? 'viewOnly' : undefined;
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
  const record = (command: string, replace: boolean) => !viewOnly && setRecording({ command, replace });
  const menu = (id: string, keys: string[]): MenuEntry[] => [
    { label: t('keys.change'), disabled: viewOnly, disabledReason: reason, run: () => record(id, true) },
    { label: t('keys.add'), icon: <Plus />, disabled: viewOnly, disabledReason: reason, run: () => record(id, false) },
    {
      label: t('keys.removeAll'),
      disabled: viewOnly || keys.length === 0,
      disabledReason: reason ?? (keys.length === 0 ? { text: t('keys.noKeys') } : undefined),
      run: () => void saveWithUndo(rulesFor(k.user, k.defaults, id, []), t('keys.removedAll', { command: commandLabel(id) })),
    },
    {
      label: t('keys.reset'),
      icon: <RotateCcw />,
      disabled: viewOnly || !changed(id),
      disabledReason: reason ?? (!changed(id) ? { text: t('keys.notChanged') } : undefined),
      run: () => void saveWithUndo(resetRules(k.user, id), t('keys.resetDone', { command: commandLabel(id) })),
    },
    'sep',
    { label: t('keys.copyId'), run: () => void copyWithFeedback(id) },
  ];

  const keysCell = (id: string) => {
    const keys = keysOf(k.effective, id);
    const rec = recording?.command === id ? recording : undefined;
    return (
      <span className="keys-keys">
        {!rec && keys.length === 0 && <span className="muted small">—</span>}
        {!rec?.replace &&
          keys.map((key) => {
            const others = conflictsOf(k.conflicts, id, key);
            return (
              <span key={key} className={`key-chip ${others.length ? 'conflict' : ''}`} data-key-chip={key}>
                {others.length > 0 && (
                  <Tooltip content={t('keys.conflict', { commands: others.map((c) => commandLabel(c)).join(', ') })}>
                    <span
                      className="key-conflict"
                      data-conflict=""
                      role="img"
                      aria-label={t('keys.conflict', { commands: others.map((c) => commandLabel(c)).join(', ') })}
                    >
                      <AlertTriangle aria-hidden />
                    </span>
                  </Tooltip>
                )}
                <kbd>{bindingLabel(key)}</kbd>
                {!viewOnly && (
                  <IconButton
                    icon={X}
                    label={t('keys.remove')}
                    data-key-remove=""
                    onPress={() =>
                      void saveWithUndo(
                        rulesFor(
                          k.user,
                          k.defaults,
                          id,
                          keys.filter((x) => x !== key),
                        ),
                        t('keys.removedKey', { key: bindingLabel(key), command: commandLabel(id) }),
                      )
                    }
                  />
                )}
              </span>
            );
          })}
        {rec ? (
          <Recorder
            gestures={held.has(id)}
            onDone={(seq) => {
              setRecording(undefined);
              if (!seq) return;
              if (rec.replace) void save(rulesFor(k.user, k.defaults, id, [seq]));
              else if (!keys.includes(seq)) void save(rulesFor(k.user, k.defaults, id, [...keys, seq]));
            }}
          />
        ) : (
          !viewOnly && <IconButton icon={Plus} label={t('keys.add')} data-key-add="" onPress={() => record(id, false)} />
        )}
      </span>
    );
  };

  const columns: TableColumn<Row>[] = [
    {
      key: 'command',
      header: t('keys.command'),
      width: 'minmax(0, 1.3fr)',
      compare: (a, b) => commandLabel(a.id).localeCompare(commandLabel(b.id)),
      cell: (r) => (
        <Tooltip content={r.id}>
          <span className="keys-command ellipsis" data-modified={changed(r.id) || undefined}>
            {commandLabel(r.id)}
          </span>
        </Tooltip>
      ),
    },
    {
      key: 'keys',
      header: t('keys.keybinding'),
      width: 'minmax(0, 1.3fr)',
      compare: (a, b) => {
        const first = (id: string) => keysOf(k.effective, id)[0];
        const x = first(a.id);
        const y = first(b.id);
        // Commands without keys last.
        return x === undefined ? (y === undefined ? 0 : 1) : y === undefined ? -1 : bindingLabel(x).localeCompare(bindingLabel(y));
      },
      cell: (r) => keysCell(r.id),
    },
    {
      key: 'section',
      header: t('keys.section'),
      width: 'minmax(0, 0.8fr)',
      compare: (a, b) => a.rank - b.rank,
      cell: (r) => <span className="muted small ellipsis">{sectionLabel(r.section)}</span>,
    },
    {
      key: 'source',
      header: t('keys.source'),
      width: '7.5rem',
      compare: (a, b) => Number(changed(b.id)) - Number(changed(a.id)) || a.rank - b.rank,
      cell: (r) => {
        const user = changed(r.id);
        return (
          <span className="keys-source muted small">
            <span className="ellipsis">
              {user ? t('keys.sourceUser') : keysOf(k.effective, r.id).length ? t('keys.sourceDefault') : ''}
            </span>
            {!viewOnly && user && (
              <IconButton
                icon={RotateCcw}
                label={t('keys.reset')}
                data-key-reset=""
                onPress={() => void saveWithUndo(resetRules(k.user, r.id), t('keys.resetDone', { command: commandLabel(r.id) }))}
              />
            )}
          </span>
        );
      },
    },
  ];

  /** A double click on a row records keys in place of its own. */
  const onDoubleClick = (e: MouseEvent<HTMLDivElement>) => {
    const target = e.target as Element;
    if (target.closest('button, [role="textbox"]')) return;
    const id = target.closest(`[role="row"][${SEL_ID}]`)?.getAttribute(SEL_ID);
    if (id) record(id, true);
  };

  return (
    <section className={`settings-section ${embedded ? '' : 'keys-page'}`} data-keys-page={embedded ? 'embedded' : 'page'}>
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
      <div
        className="keys-table"
        data-embedded={embedded || undefined}
        onDoubleClick={onDoubleClick}
        onClickCapture={() => {
          // Over once the click's handlers ran, even one that stops it.
          clicking.current = true;
          queueMicrotask(() => (clicking.current = false));
        }}
      >
        <Table<Row>
          label={t('settings.section.keyboard')}
          items={rows}
          getKey={(r) => r.id}
          textValue={(r) => commandLabel(r.id)}
          columns={columns}
          windowed={{ rowHeight, initialHeight: embedded ? 320 : 800 }}
          // Enter records keys in place of the row's own; a click only selects.
          onAction={(id) => {
            if (!clicking.current) record(id, true);
          }}
          rowMenu={({ keys: [id] }) => (id ? menu(id, keysOf(k.effective, id)) : [])}
          blankMenu={
            embedded || viewOnly
              ? undefined
              : () => [
                  {
                    label: t('keys.resetAll'),
                    icon: <RotateCcw />,
                    disabled: k.user.length === 0,
                    disabledReason: k.user.length === 0 ? { text: t('keys.noneChanged') } : undefined,
                    run: () => void resetAll(),
                  },
                ]
          }
          empty={t('settings.noMatch')}
        />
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
      <IconButton icon={Keyboard} label={t('keys.searchByKeys')} pressed={active} data-key-search="" onPress={onToggle} />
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
