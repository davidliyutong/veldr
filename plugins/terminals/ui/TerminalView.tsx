// One terminal of a machine on screen: a canvas the terminal emulator's
// renderer draws (vt/pane.ts), and what goes over it: find, a formula under
// the pointer, what a drop does (the kit's drop target: files and folders
// as paths, objectDrops.ts), the scrollbar, and the end of the program.

import { memo, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type RefObject } from 'react';
import { useStore } from '@host/windowState';
import { terms, useTerms } from '@host/terminals';
import * as L from '@host/layout';
import { registerTerminalDictationTarget } from '@host/terminalHooks';
import { NoticeBar } from '@workspace/ui/NoticeBar';
import { isLive, programStart } from '@workspace/terminal/protocol';
import { keyboardLeftBehind } from '@host/panes';
import { registerPane } from '@workspace/terminal/panes';
import { usePrefs, getPrefs } from '@host/preferences';
import { appearanceOf, terminalAppearanceKey, useThemeKind } from '@host/appearance';
import { handleKey, shellKeyContext } from '@host/keymap';
import { uploadPasted } from '@host/transfers';
import { terminalDropText, terminalDropVerdict } from '@host/objectDrops';
import { TermPane, type ShownMath } from '@workspace/terminal/vt/pane';
import type { Cells } from '@workspace/terminal/vt/renderer';
import { openFind, useFind } from '@workspace/terminal/vt/find';
import { whenTermFont } from '@workspace/terminal/fonts';
import { playSound } from '@host/sound';
import { MathPopover } from './MathPopover';
import { FindBar } from '@host/findBar';
import { TerminalOverlays } from '@host/registry';
import { hasMessage, t } from '@host/i18n';
import { errorText } from '@host/http';
import { ErrorState } from '@workspace/ui/States';
import { ControlledTooltip } from '@workspace/ui/Tooltip';
import { takePastedObjects, useDropTarget, type DropTargetOptions } from '@workspace/ui/DropTarget';
import { isRegionKey } from '@workspace/ui/useRegion';
import { keepPaneZoom, keptPaneZoom, stepFont, usePaneZoom, zoomedFont } from '@host/zoom';

import type { TerminalViewProps as Props } from '@host/terminalView';

/** The app's keys in a terminal, before Ghostty encodes the rest: F6 is the
 * window's regions' (ui/useRegion.ts) in any combination, and never the
 * program's, also where React Aria's manager left it (no region to go to);
 * the others are the key bindings'. True: the key is not the program's. */
export function terminalKey(ev: KeyboardEvent): boolean {
  return isRegionKey(ev) || handleKey(ev, shellKeyContext());
}

/** The settings' look of terminals, its font zoomed by steps of 1 px (a
 * pinch's, zoom.ts). */
function zoomedLook(steps: number) {
  const a = appearanceOf(getPrefs());
  return steps ? { ...a, fontSize: zoomedFont(a.fontSize, steps) } : a;
}

/** How a program's terminal ended, in words. */
function closedText(reason: string): string {
  const key = `term.closed.${reason}`;
  return hasMessage(key) ? t(key) : t('term.closed.other', { reason });
}

type LinkTipSetter = (title: string, cells?: readonly Cells[]) => void;

interface LinkAnchorBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

function linkBoxOf(cells: readonly Cells[] | undefined, cw: number, ch: number): LinkAnchorBox | null {
  if (!cells?.length) return null;
  const minFrom = Math.min(...cells.map((c) => c.from));
  const maxTo = Math.max(...cells.map((c) => c.to));
  const minY = Math.min(...cells.map((c) => c.y));
  const maxY = Math.max(...cells.map((c) => c.y));
  return {
    left: minFrom * cw,
    top: minY * ch,
    width: Math.max(cw, (maxTo - minFrom) * cw),
    height: (maxY - minY + 1) * ch,
  };
}

function sameLinkBox(a: LinkAnchorBox | null, b: LinkAnchorBox | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;
}

/** Isolated link-hover tooltip so hovering terminal links never re-renders
 * TerminalView itself. Retains the last anchor box geometry while fading out
 * so the bubble never jumps to `.term-host` on exit, and keys the bubble by
 * anchor rect so sliding directly across adjacent links repositions it. */
const TerminalLinkTooltip = memo(function TerminalLinkTooltip({
  hostRef,
  cellRef,
  setterRef,
}: {
  hostRef: RefObject<HTMLDivElement | null>;
  cellRef: RefObject<{ cw: number; ch: number }>;
  setterRef: MutableRefObject<LinkTipSetter | undefined>;
}) {
  const linkAnchorRef = useRef<HTMLSpanElement>(null);
  const [hoverLink, setHoverLink] = useState<{
    title: string;
    box: LinkAnchorBox | null;
  }>({ title: '', box: null });
  useLayoutEffect(() => {
    setterRef.current = (nextTitle, cells) => {
      const { cw, ch } = cellRef.current;
      const nextBox = nextTitle ? linkBoxOf(cells, cw, ch) : null;
      setHoverLink((prev) => {
        if (!nextTitle) return prev.title ? { title: '', box: prev.box } : prev;
        if (prev.title === nextTitle && sameLinkBox(prev.box, nextBox)) return prev;
        return { title: nextTitle, box: nextBox };
      });
    };
    return () => {
      setterRef.current = undefined;
    };
  }, [cellRef, setterRef]);
  const { box } = hoverLink;
  const anchorKey = box ? `${box.left},${box.top},${box.width},${box.height}` : 'host';
  return (
    <>
      {box && (
        <span
          ref={linkAnchorRef}
          className="term-link-anchor"
          aria-hidden="true"
          style={{
            position: 'absolute',
            pointerEvents: 'none',
            left: box.left,
            top: box.top,
            width: box.width,
            height: box.height,
          }}
        />
      )}
      <ControlledTooltip content={hoverLink.title} anchorRef={box ? linkAnchorRef : hostRef} anchorKey={anchorKey} placement="top" />
    </>
  );
});

export const TerminalView = memo(function TerminalView(props: Props) {
  return (
    <>
      <RecoveryNotice m={props.m} terminal={props.terminal} />
      <TerminalSurface {...props} />
    </>
  );
});

// The built-in core replaces a shell at the original address. A page
// restoring a missing terminal instead records its former address.
function RecoveryNotice({ m, terminal }: Pick<Props, 'm' | 'terminal'>) {
  const [dismissed, dismiss] = useState<string>();
  const restored = useTerms((s) => {
    const machine = s.machines[m];
    const r = machine?.terminals[terminal];
    if (!r || !isLive(r)) return;
    if (r.restored_shell !== true) {
      const leaf = machine.layout && L.findLeaf(machine.layout, terminal);
      if (!leaf || !L.isTerminalLeaf(leaf) || !leaf.before || leaf.before === terminal) return;
    }
    return JSON.stringify([m, terminal, r.pid, programStart(r)]);
  });
  if (!restored || restored === dismissed) return null;
  return <NoticeBar data-terminal-recovery="" text={t('terminals.recoveredShell')} onDismiss={() => dismiss(restored)} />;
}

const TerminalSurface = memo(function TerminalSurface({ m, terminal, focused, onActivate, shown = true }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scrollbarRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<{ total: number; offset: number; len: number }>(undefined);
  const paneRef = useRef<TermPane>(undefined);
  // Subscribe ONLY to visual appearance settings so unrelated pref changes
  // never re-render terminals, flush the glyph atlas, or redraw screens.
  const theme = useThemeKind();
  const appearanceKey = usePrefs((s) => terminalAppearanceKey(s.prefs, theme));
  const [closed, setClosed] = useState<{ reason: string; code?: number }>();
  const [attachError, setAttachError] = useState<string>();
  const [math, setMath] = useState<ShownMath>();
  const [flash, setFlash] = useState(false);
  const [cell, setCell] = useState({ cw: 8, ch: 16 });
  const cellRef = useRef({ cw: 8, ch: 16 });
  const findHere = useFind((s) => s.m === m && s.terminal === terminal);
  /** Ends a drag along the scrollbar, if one is under way. */
  const endScrollDrag = useRef<() => void>(undefined);
  const activate = useRef(onActivate);
  activate.current = onActivate;
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const titleRef = useRef('');
  const linkTipRef = useRef<LinkTipSetter | undefined>(undefined);
  // The pane's own zoom (a pinch, zoom.ts): steps of 1 px from the font
  // setting, kept while the pane is open, also when this view unmounts.
  const [fontSteps, setFontSteps] = useState(() => keptPaneZoom(m, terminal) ?? 0);
  const fontStepsRef = useRef(fontSteps);
  fontStepsRef.current = fontSteps;
  usePaneZoom(hostRef, {
    step: (dir) => setFontSteps((s) => stepFont(getPrefs().termFontSize, s, dir)),
    zoomed: () => fontStepsRef.current !== 0,
    reset: () => setFontSteps(0),
  });
  useEffect(() => keepPaneZoom(m, terminal, fontSteps || undefined), [m, terminal, fontSteps]);
  useEffect(
    () => () => {
      // Closed: its zoom goes with it.
      const layout = terms.layout(m);
      if (!layout || !L.findLeaf(layout, terminal)) keepPaneZoom(m, terminal, undefined);
    },
    [m, terminal],
  );

  useEffect(() => {
    let flashTimer: number | undefined;
    const host = hostRef.current!;
    const pane = new TermPane(
      host,
      null,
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
          let pid: number | undefined;
          let started: number | undefined;
          const update = (s: ReturnType<typeof useTerms.getState>, initial = false) => {
            const r = s.machines[m]?.terminals[terminal];
            const now = r && isLive(r) && typeof r.pid === 'number' ? r.pid : undefined;
            const at = now === undefined ? undefined : programStart(r);
            if (!initial && pid === now && started === at) return;
            pid = now;
            started = at;
            fn(pid, started);
          };
          update(useTerms.getState(), true);
          return useTerms.subscribe((s) => update(s));
        },
        appKey: terminalKey,
        activate: () => activate.current(),
        linkContext: () => ({ m, pane: terminal, cwd: terms.directory(m, terminal), home: useStore.getState().machines[m]?.info?.home }),
        mathHover: () => getPrefs().mathHover,
        copyOnSelect: () => getPrefs().copyOnSelect,
        scrollback: () => getPrefs().scrollback,
        onPasteFiles: (files) => uploadPasted(m, files),
        // Files cut (⌘X) paste as their drop does.
        onPasteData: (dt) => {
          let text: Promise<string | undefined> | undefined;
          const taken = takePastedObjects(
            { ...dropRef.current, onDrop: (d) => (text = terminalDropText(m, terminal, d)) },
            { clipboardData: dt, preventDefault: () => {} },
          );
          return taken ? (text ?? Promise.resolve(undefined)) : undefined;
        },
        setTitle: (nextTitle, cells) => {
          titleRef.current = nextTitle;
          linkTipRef.current?.(nextTitle, cells);
        },
        onMath: setMath,
        onFind: (text) => openFind(m, terminal, text),
        onClosed: (reason, code) => {
          setAttachError(undefined);
          setClosed({ reason, code });
        },
        onReopen: () => {
          setAttachError(undefined);
          setClosed(undefined);
        },
        onBell: () => {
          const mode = getPrefs().bell;
          const layout = useTerms.getState().machines[m]?.layout;
          if (mode === 'sound' && !(layout && L.paneMuted(layout, terminal))) playSound('bell');
          if (mode !== 'visual') return;
          setFlash(true);
          window.clearTimeout(flashTimer);
          flashTimer = window.setTimeout(() => setFlash(false), 150);
        },
        // Imperatively update the scrollbar DOM so scrollback growth never triggers React re-renders.
        onScroll: (bar) => {
          barRef.current = bar;
          const track = scrollbarRef.current;
          const thumbEl = thumbRef.current;
          if (!track || !thumbEl) return;
          if (bar.total > bar.len) {
            track.style.display = '';
            thumbEl.style.top = `${(bar.offset / bar.total) * 100}%`;
            thumbEl.style.height = `${Math.max((bar.len / bar.total) * 100, 3)}%`;
          } else {
            track.style.display = 'none';
          }
        },
        onCell: (cw, ch) => {
          cellRef.current = { cw, ch };
          setCell((prev) => (prev.cw === cw && prev.ch === ch ? prev : { cw, ch }));
        },
        onRenderer: (kind) => {
          host.dataset.renderer = kind;
        },
        // A terminal that lost its agent with its core gets it back (restore.ts).
        onAttached: () => {
          setAttachError(undefined);
          terms.resumeAgent(m, terminal, pane);
        },
        onAttachFailed: (err) => setAttachError(errorText(err)),
        remoteSize: () => {
          const r = useTerms.getState().machines[m]?.terminals[terminal];
          return r && typeof r.cols === 'number' && typeof r.rows === 'number' ? { cols: r.cols, rows: r.rows } : undefined;
        },
      },
      zoomedLook(fontStepsRef.current),
    );
    paneRef.current = pane;
    if (!shownRef.current) pane.setShown(false);
    // Sync non-visual terminal prefs imperatively (zero re-render, zero atlas flush).
    let prevScrollback = getPrefs().scrollback;
    let prevOptionIsMeta = getPrefs().optionIsMeta;
    const offNonVisualPrefs = usePrefs.subscribe((s) => {
      const p = s.prefs;
      if (p.scrollback !== prevScrollback) {
        prevScrollback = p.scrollback;
        pane.setScrollback?.(p.scrollback);
      }
      if (p.optionIsMeta !== prevOptionIsMeta) {
        prevOptionIsMeta = p.optionIsMeta;
        pane.setOptionIsMeta?.(p.optionIsMeta);
      }
    });
    const off = registerPane(m, terminal, {
      focus: () => pane.focus(),
      type: (text) => pane.type(text),
      paste: (text) => pane.paste(text),
      send: (bytes) => pane.send(bytes),
      canSend: () => pane.canSend(),
      openFind: () => pane.openFind(),
      screenText: () => pane.screenText(),
    });
    return () => {
      offNonVisualPrefs();
      off();
      window.clearTimeout(flashTimer);
      endScrollDrag.current?.();
      pane.dispose();
      paneRef.current = undefined;
    };
  }, [m, terminal]);

  useLayoutEffect(() => paneRef.current?.setShown(shown), [shown, m, terminal]);

  // Files and folders dropped (the explorer's rows, a folder's preview,
  // the computer's files) go in as paths; the pane takes the keyboard.
  const dropOptions: DropTargetOptions = {
    kinds: ['file', 'dir'],
    files: true,
    describe: (offer) => terminalDropVerdict(m, terminal, offer),
    onDrop: (d) => {
      activate.current();
      paneRef.current?.focus();
      void terminalDropText(m, terminal, d).then((text) => text && paneRef.current?.paste(text));
    },
  };
  const dropRef = useRef(dropOptions);
  dropRef.current = dropOptions;
  const drop = useDropTarget<HTMLDivElement>(dropOptions);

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
    return JSON.stringify([leaf.resume, r.pid, programStart(r)]);
  });
  useEffect(() => {
    const pane = paneRef.current;
    if (resumeKey && pane?.attached) terms.resumeAgent(m, terminal, pane);
  }, [resumeKey, m, terminal]);

  // Appearance: colors, font and size (with the pane's own zoom), cursor,
  // window opacity. A new size fits the terminal's columns and rows again.
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    const a = zoomedLook(fontSteps);
    pane.setAppearance(a);
    return whenTermFont(a.fontWeight, () => pane.setAppearance(zoomedLook(fontSteps), { forceMetrics: true }));
  }, [appearanceKey, m, terminal, fontSteps]);

  // Register this terminal as a voice-dictation target ONLY while visible and
  // live (never let hidden keptPanes tabs or exited terminals hijack dictation
  // on OSC title updates).
  const registration = useRef<ReturnType<typeof registerTerminalDictationTarget>>(undefined);
  const focusedAtRef = useRef(0);
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const closedLive = Boolean(closed);

  useLayoutEffect(() => {
    if (!shown || closedLive) return;
    const id = `${m}\0${terminal}`;
    if (focusedRef.current && focusedAtRef.current === 0) focusedAtRef.current = Date.now();
    const handle = registerTerminalDictationTarget({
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
    });
    registration.current = handle;
    const ta = inputRef.current;
    const onFocus = () => {
      focusedAtRef.current = Date.now();
      handle.activate();
    };
    const onInputKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Alt' || ev.key === 'Shift' || ev.key === 'Control' || ev.key === 'Meta' || ev.key === 'Escape') return;
      handle.input();
    };
    const onInputEv = () => handle.input();
    ta?.addEventListener('focus', onFocus);
    ta?.addEventListener('keydown', onInputKey);
    ta?.addEventListener('paste', onInputEv);
    return () => {
      registration.current = undefined;
      ta?.removeEventListener('focus', onFocus);
      ta?.removeEventListener('keydown', onInputKey);
      ta?.removeEventListener('paste', onInputEv);
      handle();
    };
  }, [m, terminal, shown, closedLive]);

  // The focused terminal takes the keyboard unless something else on the
  // page has it (a field, a dialog, VS Code): not what was left in a pane
  // no longer on screen (another tab's editor or chat, kept hidden). Its
  // focus marks the agent's finished turn seen (feature 25), so a tab,
  // workspace or machine switched to shows it read without a click; the
  // focus event, and so the seen, waits for the window to have the focus.
  useEffect(() => {
    if (!focused || !shown || closedLive) return;
    focusedAtRef.current = Date.now();
    registration.current?.activate();
    const a = document.activeElement;
    if (keyboardLeftBehind(a) || a?.closest('.term-host')) paneRef.current?.focus();
  }, [focused, shown, closedLive, m, terminal]);

  return (
    <div className={`term-host ${flash ? 'bell' : ''}`} ref={hostRef} {...drop.props}>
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
      <div
        ref={scrollbarRef}
        className="term-scrollbar"
        style={{ display: 'none' }}
        onMouseDown={(e) => {
          // Click or drag along the bar: the view follows the pointer.
          e.preventDefault();
          const track = e.currentTarget.getBoundingClientRect();
          const move = (y: number) => {
            const bar = barRef.current;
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
        <div ref={thumbRef} className="term-scrollbar-thumb" />
      </div>
      <MathPopover math={math} cw={cell.cw} ch={cell.ch} host={hostRef} onClosed={() => paneRef.current?.hideMath()} />
      <TerminalLinkTooltip hostRef={hostRef} cellRef={cellRef} setterRef={linkTipRef} />
      {findHere && <FindBar m={m} terminal={terminal} />}
      <TerminalOverlays m={m} terminal={terminal} focused={focused} shown={shown} />
      {drop.overlay}
      {closed && (
        <div className="term-ended soft">
          <span>{closed.code !== undefined ? t('term.exitedCode', { code: closed.code }) : closedText(closed.reason)}</span>
        </div>
      )}
      {attachError && !closed && (
        <div className="term-ended soft" data-term-overlay="">
          <ErrorState
            onRetry={() => {
              setAttachError(undefined);
              paneRef.current?.retryAttach();
            }}
          >
            {t('terminals.attachFailed', { error: attachError })}
          </ErrorState>
        </div>
      )}
    </div>
  );
});
