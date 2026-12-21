import { isDomNode, useWindow } from '@workspace/ui/window';
// The toolbar of a program window's browser window: Send Keys (a menu of
// key combinations, combos.ts, and any combination typed in it), the
// virtual keyboard (GuiKeyboard.tsx), the IME's input mode, and Collapse,
// which closes this browser window while the program and its window go
// on, unsent, until the app shows it again (its pane's header, the status
// bar). It stays out of the program window's way: hidden behind a handle
// at the top edge, shown while the pointer is at that edge or on it, while
// it has the keyboard focus or a menu open, or always once pinned. Its
// buttons are the kit's icon buttons, each saying in its hint what it does
// or why it cannot (a connection that only views).

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronsDownUp, Command, Keyboard, Pin, PinOff } from 'lucide-react';
import { storage } from '@workspace/client-core/brand';
import { t } from '@host/i18n';
import { IconButton, pick, type DisabledReason } from '@workspace/ui';
import { comboCodes, comboLabel, parseCombo, PRESETS, recentCombos, rememberCombo, type ComboGroup } from './combos';
import type { GuiSession } from './session';

const PINNED_KEY = 'gui.toolbarPinned';
/** The pointer this close to the top edge shows the toolbar. */
const EDGE_PX = 6;
/** Hidden this long after the pointer left it. */
const HIDE_MS = 700;
/** Shown this long when the window first shows, so that it is found. */
const INTRO_MS = 2500;

/** A kept combination's text as the user reads it. */
const label = (combo: string) => {
  const c = parseCombo(combo);
  return c ? comboLabel(c) : combo;
};

const GROUP: Record<ComboGroup, 'gui.keys.system' | 'gui.keys.function' | 'gui.keys.editing'> = {
  system: 'gui.keys.system',
  function: 'gui.keys.function',
  editing: 'gui.keys.editing',
};

export interface GuiToolbarProps {
  session?: GuiSession;
  /** Input reaches the program: this connection controls the windows. */
  input: boolean;
  keyboard: boolean;
  onKeyboard(on: boolean): void;
  /** The IME's input mode toggle, where it applies. */
  ime?: ReactNode;
}

export function GuiToolbar({ session, input, keyboard, onKeyboard, ime }: GuiToolbarProps) {
  const window = useWindow();

  const [pinned, setPinned] = useState(() => storage.get(PINNED_KEY) === '1');
  const [hover, setHover] = useState(false);
  const [menu, setMenu] = useState(false);
  const [focus, setFocus] = useState(false);
  const [intro, setIntro] = useState(true);
  const hideTimer = useRef<number>(undefined);
  const el = useRef<HTMLDivElement>(null);
  const shown = pinned || hover || menu || focus || intro;

  useEffect(() => {
    const timer = window.setTimeout(() => setIntro(false), INTRO_MS);
    return () => window.clearTimeout(timer);
  }, []);

  // The pointer at the top edge shows it; anywhere else but on it, it goes
  // after HIDE_MS (the pointer may have reached the edge beside it).
  useEffect(() => {
    const move = (e: PointerEvent) => {
      if (e.clientY <= EDGE_PX) {
        window.clearTimeout(hideTimer.current);
        hideTimer.current = undefined;
        setHover(true);
        return;
      }
      if ((isDomNode(e.target) && el.current?.contains(e.target)) || hideTimer.current !== undefined) return;
      hideTimer.current = window.setTimeout(() => {
        hideTimer.current = undefined;
        setHover(false);
      }, HIDE_MS);
    };
    window.addEventListener('pointermove', move);
    return () => window.removeEventListener('pointermove', move);
  }, []);
  useEffect(() => () => window.clearTimeout(hideTimer.current), []);

  const leave = () => {
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      hideTimer.current = undefined;
      setHover(false);
    }, HIDE_MS);
  };
  const enter = () => {
    window.clearTimeout(hideTimer.current);
    hideTimer.current = undefined;
    setHover(true);
  };

  const sendKeys = async (anchor: HTMLElement) => {
    setMenu(true);
    const recent = recentCombos();
    const choice = await pick(anchor, {
      items: [
        ...recent.map((combo) => ({ value: combo, label: label(combo), keywords: combo, group: t('gui.keys.recent') })),
        ...PRESETS.map(({ group, combo }) => ({ value: combo, label: label(combo), keywords: combo, group: t(GROUP[group]) })),
      ],
      keepOrder: true,
      label: t('gui.keys'),
      placeholder: t('gui.keys.placeholder'),
      emptyText: t('gui.keys.none'),
      create: (q) => {
        const c = parseCombo(q);
        return c ? t('gui.keys.send', { combo: comboLabel(c) }) : undefined;
      },
    });
    setMenu(false);
    if (!choice) return session?.focus();
    const typed = typeof choice === 'object';
    const combo = parseCombo(typed ? choice.create : choice);
    if (!combo) return;
    if (session?.sendCombo(comboCodes(combo)) && typed) rememberCombo(combo);
  };

  // The app's other windows hear of it once this window goes (the session's
  // collapsed event, GuiWindowPage.tsx).
  const collapse = () => session?.collapse();

  /** Why input cannot reach the program: another connection controls it. */
  const viewing: DisabledReason = { text: t('gui.toolbar.viewOnly') };

  const togglePin = () => {
    storage.set(PINNED_KEY, pinned ? '0' : '1');
    setPinned(!pinned);
  };

  return (
    <div
      ref={el}
      className="gui-toolbar"
      data-shown={shown ? '' : undefined}
      onPointerEnter={enter}
      onPointerLeave={leave}
      onFocus={() => setFocus(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocus(false);
      }}
    >
      <div className="gui-toolbar-bar" role="toolbar" aria-label={t('gui.toolbar')}>
        <IconButton
          icon={Command}
          label={t('gui.keys')}
          hasPopup="listbox"
          expanded={menu}
          disabledReason={input ? undefined : viewing}
          onPress={(e) => void sendKeys(e.currentTarget)}
        />
        <IconButton
          icon={Keyboard}
          label={t('gui.keyboard')}
          pressed={keyboard}
          disabledReason={input || keyboard ? undefined : viewing}
          onPress={() => onKeyboard(!keyboard)}
        />
        {ime}
        <span className="gui-toolbar-sep" />
        <IconButton
          icon={pinned ? PinOff : Pin}
          label={t(pinned ? 'gui.toolbar.unpin' : 'gui.toolbar.pin')}
          pressed={pinned}
          onPress={togglePin}
        />
        <IconButton
          icon={ChevronsDownUp}
          label={t('gui.collapse')}
          tooltip={t('gui.collapse.desc')}
          disabledReason={session ? undefined : { text: t('gui.status.connecting') }}
          onPress={collapse}
        />
      </div>
      <button type="button" className="gui-toolbar-handle" tabIndex={-1} aria-hidden="true" onClick={enter} />
    </div>
  );
}
