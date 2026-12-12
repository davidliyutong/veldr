// The keys over the phone's keyboard (terminal/keybar.ts): a fixed first
// row (Esc, Tab, the modifiers held on screen, the arrows, closing the
// keyboard) and a second one of pages swiped through, with their indicator.
// A key keeps the terminal's keyboard open (a press does not take the
// focus); a modifier shows whether it is held once or locked; an arrow held
// repeats. A key drawn as an icon that a hold does not repeat (paste, close
// the keyboard) says its name in the kit's hint (a long press).
import { useEffect, useRef, useState, useSyncExternalStore, type PointerEvent, type ReactNode } from 'react';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ClipboardPaste, KeyboardOff } from 'lucide-react';
import { Tooltip } from '../../../web/src/ui/Tooltip.tsx';
import { APP_SLUG } from '../brand.ts';
import { t } from '../i18n/index.ts';
import { FIXED_ROW, PAGES, type BarIcon, type BarKey, type BarSendKey } from '../terminal/keybar.ts';
import { holdToRepeat, type StickyModifiers } from '../terminal/keys.ts';

const ICONS: Readonly<Record<BarIcon, ReactNode>> = {
  left: <ArrowLeft />,
  down: <ArrowDown />,
  up: <ArrowUp />,
  right: <ArrowRight />,
  hideKeyboard: <KeyboardOff />,
  paste: <ClipboardPaste />,
};

export interface KeyBarProps {
  readonly mods: StickyModifiers;
  /** Sends a key (repeat: a held key's repeat). */
  readonly onKey: (key: BarSendKey, repeat: boolean) => void;
  readonly onAction: (action: 'paste' | 'hideKeyboard') => void;
  readonly disabled?: boolean;
}

/** A press on a key does not take the keyboard's focus from the terminal. */
const keepFocus = (e: { preventDefault(): void }) => e.preventDefault();

function Key({ k, mods, onKey, onAction, disabled }: { readonly k: BarKey } & KeyBarProps) {
  const state = useSyncExternalStore(
    (fn) => mods.subscribe(fn),
    () => (k.kind === 'modifier' ? mods.get(k.mod) : 'off'),
  );
  const release = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => release.current?.(), []);
  const name = t(k.aria);
  const content = k.icon ? ICONS[k.icon] : k.label;
  // Characters and control keys in the terminal's font; names in the page's.
  const mono = !!k.label && ([...k.label].length === 1 || k.label.startsWith('^'));
  const common = {
    type: 'button' as const,
    className: mono ? 'm-key mono' : 'm-key',
    'data-key': k.id,
    disabled,
    onMouseDown: keepFocus,
  };
  if (k.kind === 'modifier') {
    return (
      <button
        {...common}
        aria-label={state === 'locked' ? t('terminal.key.locked', { key: name }) : name}
        aria-pressed={state !== 'off'}
        data-state={state}
        onPointerDown={keepFocus}
        onClick={() => mods.tap(k.mod)}
      >
        {content}
      </button>
    );
  }
  if (k.kind === 'action') {
    return (
      <Tooltip content={name}>
        <button {...common} aria-label={name} onPointerDown={keepFocus} onClick={() => onAction(k.action)}>
          {content}
        </button>
      </Tooltip>
    );
  }
  if (k.repeat) {
    const stop = () => {
      release.current?.();
      release.current = undefined;
    };
    return (
      <button
        {...common}
        aria-label={name}
        onPointerDown={(e: PointerEvent<HTMLButtonElement>) => {
          keepFocus(e);
          if (disabled) return;
          stop();
          release.current = holdToRepeat((repeat) => onKey(k, repeat));
        }}
        onPointerUp={stop}
        onPointerCancel={stop}
        onPointerLeave={stop}
        // A key pressed from a keyboard or an assistive technology.
        onClick={(e) => e.detail === 0 && onKey(k, false)}
      >
        {content}
      </button>
    );
  }
  return (
    <button {...common} aria-label={name} onPointerDown={keepFocus} onClick={() => onKey(k, false)}>
      {content}
    </button>
  );
}

/** Where the second row's last shown page index is kept on this phone (localStorage). */
export const KEYBAR_PAGE_KEY = `${APP_SLUG}.mobile.keybarPage`;

function readKeyBarPage(): number {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(KEYBAR_PAGE_KEY);
    if (raw === null) return 0;
    const n = Number.parseInt(raw, 10);
    return Number.isInteger(n) && n >= 0 && n < PAGES.length ? n : 0;
  } catch {
    return 0;
  }
}

function writeKeyBarPage(page: number): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(KEYBAR_PAGE_KEY, String(page));
  } catch {
    // private window without storage
  }
}

export function KeyBar(props: KeyBarProps) {
  const pagesRef = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState<number>(() => readKeyBarPage());
  useEffect(() => {
    const el = pagesRef.current;
    if (!el || page === 0) return;
    const target = el.children[page] as HTMLElement | undefined;
    if (target) el.scrollLeft = target.offsetLeft;
    // Restore persisted page position on mount only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The page shown: the last one starting before the middle of the row (a
  // page wider than the screen scrolls through before the next).
  const onScroll = () => {
    const el = pagesRef.current;
    if (!el) return;
    const mid = el.scrollLeft + el.clientWidth / 2;
    let shown = 0;
    [...el.children].forEach((c, i) => {
      if ((c as HTMLElement).offsetLeft <= mid) shown = i;
    });
    setPage(shown);
    writeKeyBarPage(shown);
  };
  return (
    <div className="m-keybar" role="toolbar" aria-label={t('terminal.keys')}>
      <div className="m-keybar-row">
        {FIXED_ROW.map((k) => (
          <Key key={k.id} k={k} {...props} />
        ))}
      </div>
      <div className="m-keybar-pages" ref={pagesRef} onScroll={onScroll}>
        {PAGES.map((p, i) => (
          <div
            key={p.id}
            className="m-keybar-page"
            role="group"
            aria-label={t('terminal.keys.page', { name: t(p.label), n: i + 1, total: PAGES.length })}
            data-page={p.id}
          >
            {p.keys.map((k) => (
              <Key key={k.id} k={k} {...props} />
            ))}
          </div>
        ))}
      </div>
      <div className="m-keybar-dots" aria-hidden>
        {PAGES.map((p, i) => (
          <span key={p.id} className={i === page ? 'on' : undefined} />
        ))}
      </div>
    </div>
  );
}
