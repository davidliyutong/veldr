import { useWindow } from '@workspace/ui/window';
// The virtual keyboard of a program window (its toolbar's Keyboard): a US
// layout of physical keys (KeyboardEvent.code, as the display's keymap
// takes them), for keys this computer's keyboard lacks or keeps (Insert,
// Print Screen, the right-hand modifiers, the function keys on a Mac) and
// for touch screens. A key is held while pressed. A modifier latches: it
// stays down (a click in the window is Ctrl+click) until the next key is
// released or it is pressed again. Caps Lock is a state, as for the
// physical keyboard (session.ts): each key press carries it.

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { t, type MessageKey } from '@host/i18n';
import type { GuiSession } from './session';

interface Key {
  code: string;
  /** Its legend; name instead, in the user's language. */
  label: string;
  name?: MessageKey;
  /** The label with Shift (and Caps Lock, for letters). */
  shifted?: string;
  /** Width in key units. */
  w?: number;
  /** An empty place of this width. */
  gap?: boolean;
}

const MODIFIERS = new Set(['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight']);
const CAPS = 'CapsLock';

const chars = (codes: string, labels: string, shifted: string): Key[] =>
  codes.split(' ').map((code, i) => ({ code, label: labels[i], shifted: shifted[i] }));
const letters = (s: string): Key[] => [...s].map((c) => ({ code: `Key${c}`, label: c.toLowerCase(), shifted: c }));
const gap = (w: number): Key => ({ code: '', label: '', w, gap: true });

/** The main block's rows, then the navigation block's. */
const MAIN: Key[][] = [
  [
    { code: 'Escape', label: '', name: 'gui.key.esc' },
    gap(1),
    ...['F1', 'F2', 'F3', 'F4'].map((code) => ({ code, label: code })),
    gap(0.5),
    ...['F5', 'F6', 'F7', 'F8'].map((code) => ({ code, label: code })),
    gap(0.5),
    ...['F9', 'F10', 'F11', 'F12'].map((code) => ({ code, label: code })),
  ],
  [
    ...chars(
      'Backquote Digit1 Digit2 Digit3 Digit4 Digit5 Digit6 Digit7 Digit8 Digit9 Digit0 Minus Equal',
      '`1234567890-=',
      '~!@#$%^&*()_+',
    ),
    { code: 'Backspace', label: '⌫', w: 2 },
  ],
  [
    { code: 'Tab', label: '', name: 'gui.key.tab', w: 1.5 },
    ...letters('QWERTYUIOP'),
    ...chars('BracketLeft BracketRight Backslash', '[]\\', '{}|'),
  ].map((k) => (k.code === 'Backslash' ? { ...k, w: 1.5 } : k)),
  [
    { code: CAPS, label: '', name: 'gui.keycap.caps', w: 1.75 },
    ...letters('ASDFGHJKL'),
    ...chars('Semicolon Quote', ";'", ':"'),
    { code: 'Enter', label: '', name: 'gui.key.enter', w: 2.25 },
  ],
  [
    { code: 'ShiftLeft', label: '', name: 'gui.key.shift', w: 2.25 },
    ...letters('ZXCVBNM'),
    ...chars('Comma Period Slash', ',./', '<>?'),
    { code: 'ShiftRight', label: '', name: 'gui.key.shift', w: 2.75 },
  ],
  [
    { code: 'ControlLeft', label: '', name: 'gui.key.ctrl', w: 1.25 },
    { code: 'MetaLeft', label: '', name: 'gui.key.super', w: 1.25 },
    { code: 'AltLeft', label: '', name: 'gui.key.alt', w: 1.25 },
    { code: 'Space', label: '', w: 6.25 },
    { code: 'AltRight', label: '', name: 'gui.key.alt', w: 1.25 },
    { code: 'MetaRight', label: '', name: 'gui.key.super', w: 1.25 },
    { code: 'ContextMenu', label: '', name: 'gui.key.menu', w: 1.25 },
    { code: 'ControlRight', label: '', name: 'gui.key.ctrl', w: 1.25 },
  ],
];
const NAV: Key[][] = [
  [
    { code: 'PrintScreen', label: '', name: 'gui.keycap.printScreen' },
    { code: 'ScrollLock', label: '', name: 'gui.keycap.scrollLock' },
    { code: 'Pause', label: '', name: 'gui.key.pause' },
  ],
  [
    { code: 'Insert', label: '', name: 'gui.keycap.insert' },
    { code: 'Home', label: '', name: 'gui.key.home' },
    { code: 'PageUp', label: '', name: 'gui.keycap.pageUp' },
  ],
  [
    { code: 'Delete', label: '', name: 'gui.keycap.delete' },
    { code: 'End', label: '', name: 'gui.key.end' },
    { code: 'PageDown', label: '', name: 'gui.keycap.pageDown' },
  ],
  [gap(3)],
  [gap(1), { code: 'ArrowUp', label: '↑' }, gap(1)],
  [
    { code: 'ArrowLeft', label: '←' },
    { code: 'ArrowDown', label: '↓' },
    { code: 'ArrowRight', label: '→' },
  ],
];

export function GuiKeyboard({ session, enabled, onHeight }: { session?: GuiSession; enabled: boolean; onHeight(px: number): void }) {
  const window = useWindow();

  // What the program holds, as refs (a press and its release may come
  // before a render), and as state to draw.
  const [latched, setLatchedState] = useState<string[]>([]);
  const [caps, setCaps] = useState(false);
  // The keys pressed, each by the pointer (finger) that holds it.
  const [down, setDownState] = useState<ReadonlyMap<number, string>>(new Map());
  const latchedRef = useRef<string[]>([]);
  const downRef = useRef<Map<number, string>>(new Map());
  const ref = useRef<HTMLDivElement>(null);
  const setLatched = (v: string[]) => {
    latchedRef.current = v;
    setLatchedState(v);
  };
  const setDown = (pointer: number, code: string | undefined) => {
    const next = new Map(downRef.current);
    if (code === undefined) next.delete(pointer);
    else next.set(pointer, code);
    downRef.current = next;
    setDownState(next);
  };

  // Its height, which the window grows by while it is shown.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    onHeight(el.offsetHeight);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => onHeight(el.offsetHeight));
    ro.observe(el);
    return () => {
      ro.disconnect();
      onHeight(0);
    };
  }, [onHeight]);

  // Leaving the window releases every key in the program (the session's
  // blur), so the latched modifiers are up; as when control is lost.
  useEffect(() => {
    const up = () => {
      latchedRef.current = [];
      downRef.current = new Map();
      setLatchedState([]);
      setDownState(new Map());
    };
    window.addEventListener('blur', up);
    return () => window.removeEventListener('blur', up);
  }, []);
  useEffect(() => {
    if (enabled) return;
    latchedRef.current = [];
    setLatchedState([]);
  }, [enabled]);
  // Hidden with keys held or modifiers latched: they go up.
  useEffect(
    () => () => {
      for (const code of downRef.current.values()) session?.pressKey(code, false);
      for (const code of latchedRef.current) session?.pressKey(code, false);
    },
    [session],
  );

  const shift = latched.includes('ShiftLeft') || latched.includes('ShiftRight');

  const press = (k: Key, pointer: number) => {
    if (!session || !enabled || downRef.current.has(pointer)) return;
    if (k.code === CAPS) return setCaps(!caps);
    const held = latchedRef.current;
    if (MODIFIERS.has(k.code)) {
      const on = !held.includes(k.code);
      if (session.pressKey(k.code, on)) setLatched(on ? [...held, k.code] : held.filter((c) => c !== k.code));
      return;
    }
    if (session.pressKey(k.code, true, caps)) setDown(pointer, k.code);
  };
  // A pointer lets its key go; the latched modifiers go up with the last
  // key held.
  const release = (pointer: number) => {
    const code = downRef.current.get(pointer);
    if (code === undefined) return;
    setDown(pointer, undefined);
    session?.pressKey(code, false);
    if (downRef.current.size > 0) return;
    for (const m of [...latchedRef.current].reverse()) session?.pressKey(m, false);
    setLatched([]);
  };

  const keyEl = (k: Key, i: number) => {
    const width = { '--w': k.w ?? 1 } as CSSProperties;
    if (k.gap) return <span key={`g${i}`} className="gui-kbd-gap" style={width} />;
    const on = latched.includes(k.code) || (k.code === CAPS && caps) || [...down.values()].includes(k.code);
    const upper = k.shifted !== undefined && (k.code.startsWith('Key') ? shift !== caps : shift);
    const label = k.name ? t(k.name) : upper ? k.shifted! : k.label;
    return (
      <button
        key={k.code}
        type="button"
        tabIndex={-1}
        className="gui-kbd-key"
        data-code={k.code}
        aria-pressed={MODIFIERS.has(k.code) || k.code === CAPS ? on : undefined}
        aria-label={k.code === 'Space' ? t('gui.key.space') : label || k.code}
        disabled={!enabled}
        style={width}
        onPointerDown={(e) => {
          e.preventDefault();
          e.currentTarget.setPointerCapture?.(e.pointerId);
          press(k, e.pointerId);
        }}
        onPointerUp={(e) => release(e.pointerId)}
        onPointerCancel={(e) => release(e.pointerId)}
        onContextMenu={(e) => e.preventDefault()}
      >
        {label}
      </button>
    );
  };

  return (
    <div className="gui-kbd" ref={ref} role="group" aria-label={t('gui.keyboard')}>
      <div className="gui-kbd-block" data-block="main">
        {MAIN.map((row, r) => (
          <div key={r} className={`gui-kbd-row${r === 0 ? ' gui-kbd-fn' : ''}`}>
            {row.map(keyEl)}
          </div>
        ))}
      </div>
      <div className="gui-kbd-block" data-block="nav">
        {NAV.map((row, r) => (
          <div key={r} className={`gui-kbd-row${r === 0 ? ' gui-kbd-fn' : ''}`}>
            {row.map(keyEl)}
          </div>
        ))}
      </div>
    </div>
  );
}
