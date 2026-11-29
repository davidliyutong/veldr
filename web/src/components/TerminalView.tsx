// One terminal of a machine on screen: a canvas the terminal emulator's
// renderer draws (vt/pane.ts), and what goes over it: find, a formula under
// the pointer, where dropped files go, the scrollbar, and the end of the
// program.

import { useEffect, useRef, useState } from 'react';
import { useStore } from '../state/store';
import { terms, useTerms } from '../state/terms';
import * as L from '../term/layout';
import { markTerminalDictationActive, notifyTerminalUserInput, registerTerminalDictationTarget } from '../term/aiHooks';
import { isLive } from '../term/protocol';
import { registerPane } from '../state/panes';
import { usePrefs, getPrefs } from '../prefs';
import { appearanceOf, useThemeKind } from '../appearance';
import { handleKey, shellKeyContext } from '../keymap';
import { uploadPasted } from '../transfers';
import { droppedItems, droppedPaths, filesAreOn } from '../drop';
import { draggedPathsText, takesPaths } from '../pathsDrag';
import { shortPath } from '../lib/machine';
import { TermPane, type ShownMath } from '../vt/pane';
import { openFind, useFind } from '../vt/find';
import { whenTermFont } from '../terminal/fonts';
import { playSound } from '../sound';
import { MathPopover } from './MathPopover';
import { FindBar } from './FindBar';
import { hasMessage, t } from '../i18n';

interface Props {
  m: string;
  terminal: string;
  /** The tab's focused terminal. */
  focused: boolean;
  /** A press in the terminal focuses it in the layout. */
  onActivate(): void;
  /** False for a terminal kept mounted while its tab is not shown
   * (keptPanes.ts): it takes its output and draws nothing. */
  shown?: boolean;
}

/** What dropping files on the terminal does: the explorer's rows and files
 * on the machine are pasted where they are, others uploaded first. */
function dropLabel(m: string, terminal: string, what: 'files' | 'paths'): string {
  if (what === 'paths' || filesAreOn(m)) return t('surface.dropHere');
  const st = useStore.getState().machines[m];
  const dir = terms.directory(m, terminal);
  const machine = st?.label ?? m;
  return dir ? t('surface.dropUploadInto', { machine, dir: shortPath(dir, st?.info?.home) }) : t('surface.dropUpload', { machine });
}

/** How a program's terminal ended, in words. */
function closedText(reason: string): string {
  const key = `term.closed.${reason}`;
  return hasMessage(key) ? t(key) : t('term.closed.other', { reason });
}

export function TerminalView({ m, terminal, focused, onActivate, shown = true }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const paneRef = useRef<TermPane>(undefined);
  const prefs = usePrefs((s) => s.prefs);
  // The "system" theme changes without the settings changing.
  const theme = useThemeKind();
  const [closed, setClosed] = useState<{ reason: string; code?: number }>();
  const [math, setMath] = useState<ShownMath>();
  const [title, setTitle] = useState('');
  const [drop, setDrop] = useState<'files' | 'paths'>();
  const [flash, setFlash] = useState(false);
  const [cell, setCell] = useState({ cw: 8, ch: 16 });
  const [bar, setBar] = useState<{ total: number; offset: number; len: number }>();
  const [renderer, setRenderer] = useState<string>();
  const findHere = useFind((s) => s.m === m && s.terminal === terminal);
  /** Ends a drag along the scrollbar, if one is under way. */
  const endScrollDrag = useRef<() => void>(undefined);
  const activate = useRef(onActivate);
  activate.current = onActivate;

  useEffect(() => {
    let flashTimer: number | undefined;
    const pane = new TermPane(
      hostRef.current!,
      canvasRef.current!,
      inputRef.current!,
      {
        m,
        address: terminal,
        connection: terms.connection,
        // Attached again when the connection is back, and when the machine
        // is: its streams end while the connection to the hub stays.
        onConnection: (fn) => {
          const offHub = terms.onConnection(fn);
          const offMachine = terms.onTerminals(m, () => fn(true));
          return () => {
            offHub();
            offMachine();
          };
        },
        // The terminal's program while it is live: a pane whose program
        // ended attaches again when the core starts another at its address.
        onProgram: (fn) => {
          const pidOf = (s: ReturnType<typeof useTerms.getState>) => {
            const r = s.machines[m]?.terminals[terminal];
            return r && isLive(r) && typeof r.pid === 'number' ? r.pid : undefined;
          };
          let pid = pidOf(useTerms.getState());
          fn(pid);
          return useTerms.subscribe((s) => {
            const now = pidOf(s);
            if (now === pid) return;
            pid = now;
            fn(now);
          });
        },
        viewOnly: () => useStore.getState().viewOnly,
        appKey: (ev) => handleKey(ev, shellKeyContext()),
        activate: () => activate.current(),
        linkContext: () => ({ m, pane: terminal, cwd: terms.directory(m, terminal), home: useStore.getState().machines[m]?.info?.home }),
        mathHover: () => getPrefs().mathHover,
        copyOnSelect: () => getPrefs().copyOnSelect,
        scrollback: () => getPrefs().scrollback,
        onPasteFiles: (files) => uploadPasted(m, files),
        onDropFiles: (items) => droppedPaths(m, droppedItems(items), terms.directory(m, terminal)),
        takesPaths: (dt) => takesPaths(dt, m),
        onDropPaths: (dt) => draggedPathsText(dt, m),
        onDropTarget: setDrop,
        setTitle,
        onMath: setMath,
        onFind: (text) => openFind(m, terminal, text),
        onClosed: (reason, code) => setClosed({ reason, code }),
        onReopen: () => setClosed(undefined),
        onBell: () => {
          const mode = getPrefs().bell;
          const layout = useTerms.getState().machines[m]?.layout;
          if (mode === 'sound' && !(layout && L.paneMuted(layout, terminal))) playSound('bell');
          if (mode !== 'visual') return;
          setFlash(true);
          window.clearTimeout(flashTimer);
          flashTimer = window.setTimeout(() => setFlash(false), 150);
        },
        onScroll: setBar,
        onCell: (cw, ch) => setCell({ cw, ch }),
        onRenderer: setRenderer,
        // A terminal that lost its agent with its core gets it back (restore.ts).
        onAttached: () => terms.resumeAgent(m, terminal, pane),
        remoteSize: () => {
          const r = useTerms.getState().machines[m]?.terminals[terminal];
          return r && typeof r.cols === 'number' && typeof r.rows === 'number' ? { cols: r.cols, rows: r.rows } : undefined;
        },
      },
      appearanceOf(getPrefs()),
    );
    paneRef.current = pane;
    const off = registerPane(m, terminal, {
      focus: () => pane.focus(),
      type: (text) => pane.type(text),
      paste: (text) => pane.paste(text),
      openFind: () => pane.openFind(),
      screenText: () => pane.screenText(),
    });
    return () => {
      off();
      window.clearTimeout(flashTimer);
      endScrollDrag.current?.();
      pane.dispose();
      paneRef.current = undefined;
    };
  }, [m, terminal]);

  useEffect(() => paneRef.current?.setShown(shown), [shown, m, terminal]);

  // A terminal that lost its agent with its core gets it back (restore.ts):
  // asked for while the pane is attached here, and in onAttached otherwise.
  // Also watches the live program and its foreground so a shell that ran
  // startup commands during attach resumes once it returns to its prompt.
  const resumeKey = useTerms((s) => {
    const mt = s.machines[m];
    const layout = mt?.layout;
    const leaf = layout && L.findLeaf(layout, terminal);
    if (!leaf || !L.isTerminalLeaf(leaf) || typeof leaf.resume !== 'string') return undefined;
    const r = mt?.terminals[terminal];
    if (!r || !isLive(r) || typeof r.pid !== 'number') return undefined;
    const fg = (r.foreground as { pid?: unknown } | null | undefined)?.pid;
    if (typeof fg === 'number' && fg !== r.pid) return undefined;
    return `${leaf.resume}\n${r.pid}`;
  });
  useEffect(() => {
    const pane = paneRef.current;
    if (resumeKey && pane?.attached) terms.resumeAgent(m, terminal, pane);
  }, [resumeKey, m, terminal]);

  // Appearance: colors, font and size, cursor, scrollback.
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    const a = appearanceOf(prefs);
    pane.setAppearance(a);
    return whenTermFont(a.fontWeight, () => pane.setAppearance(appearanceOf(getPrefs())));
  }, [prefs, theme]);

  // Register this terminal as a voice-dictation target ONLY while visible and
  // live (never let hidden keptPanes tabs or exited terminals hijack dictation
  // on OSC title updates).
  const focusedAtRef = useRef(0);
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const titleRef = useRef(title);
  titleRef.current = title;
  const closedLive = Boolean(closed);

  useEffect(() => {
    if (!shown || closedLive) return;
    const id = `${m}\0${terminal}`;
    if (focusedRef.current && focusedAtRef.current === 0) focusedAtRef.current = Date.now();
    const off = registerTerminalDictationTarget(
      {
        id,
        machine: m,
        terminal,
        get label() {
          return titleRef.current || terminal;
        },
        el: inputRef.current,
        focusedAt: focusedAtRef.current,
        bracketedPaste: () => paneRef.current?.bracketedPaste ?? false,
        insertText: (text) => {
          paneRef.current?.paste(text, { safeNewlines: true });
          paneRef.current?.focus();
        },
        sendBackspaces: (count) => {
          if (count <= 0) return;
          const bytes = new Uint8Array(Math.min(count, 4096));
          bytes.fill(0x7f);
          paneRef.current?.send(bytes);
          paneRef.current?.focus();
        },
        focus: () => paneRef.current?.focus(),
      },
      focusedRef.current,
    );
    const ta = inputRef.current;
    const onFocus = () => {
      focusedAtRef.current = Date.now();
      markTerminalDictationActive(id);
    };
    const onInputKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Alt' || ev.key === 'Shift' || ev.key === 'Control' || ev.key === 'Meta' || ev.key === 'Escape') return;
      notifyTerminalUserInput(id);
    };
    const onInputEv = () => notifyTerminalUserInput(id);
    ta?.addEventListener('focus', onFocus);
    ta?.addEventListener('keydown', onInputKey);
    ta?.addEventListener('paste', onInputEv);
    return () => {
      ta?.removeEventListener('focus', onFocus);
      ta?.removeEventListener('keydown', onInputKey);
      ta?.removeEventListener('paste', onInputEv);
      off();
    };
  }, [m, terminal, shown, closedLive]);

  // The focused terminal takes the keyboard unless something else on the
  // page has it (a field, a dialog, VS Code).
  useEffect(() => {
    if (!focused || !shown || closedLive) return;
    focusedAtRef.current = Date.now();
    markTerminalDictationActive(`${m}\0${terminal}`);
    const a = document.activeElement;
    if (!a || a === document.body || a.closest('.term-host')) paneRef.current?.focus();
  }, [focused, shown, closedLive, m, terminal]);

  const thumb =
    bar && bar.total > bar.len
      ? { top: `${(bar.offset / bar.total) * 100}%`, height: `${Math.max((bar.len / bar.total) * 100, 3)}%` }
      : undefined;

  return (
    <div className={`term-host ${flash ? 'bell' : ''}`} ref={hostRef} title={title} data-renderer={renderer}>
      <canvas ref={canvasRef} className="term-canvas" />
      <textarea
        ref={inputRef}
        className="term-input"
        aria-label={t('surface.input')}
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        tabIndex={0}
      />
      {thumb && (
        <div
          className="term-scrollbar"
          onMouseDown={(e) => {
            // Click or drag along the bar: the view follows the pointer.
            e.preventDefault();
            const track = e.currentTarget.getBoundingClientRect();
            const move = (y: number) => {
              if (!bar) return;
              const f = Math.min(Math.max((y - track.top) / track.height, 0), 1);
              paneRef.current?.scrollTo(Math.round(f * bar.total - bar.len / 2));
            };
            move(e.clientY);
            const onMove = (ev: MouseEvent) => move(ev.clientY);
            const onUp = () => {
              window.removeEventListener('mousemove', onMove);
              window.removeEventListener('mouseup', onUp);
              endScrollDrag.current = undefined;
            };
            endScrollDrag.current = onUp;
            window.addEventListener('mousemove', onMove);
            window.addEventListener('mouseup', onUp);
          }}
        >
          <div className="term-scrollbar-thumb" style={thumb} />
        </div>
      )}
      {math && <MathPopover math={math} cw={cell.cw} ch={cell.ch} />}
      {findHere && <FindBar m={m} terminal={terminal} />}
      {drop && (
        <div className="pane-drop">
          <span>{dropLabel(m, terminal, drop)}</span>
        </div>
      )}
      {closed && (
        <div className="term-ended soft">
          <span>{closed.code !== undefined ? t('term.exitedCode', { code: closed.code }) : closedText(closed.reason)}</span>
        </div>
      )}
    </div>
  );
}
