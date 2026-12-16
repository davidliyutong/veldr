// The keys over the phone's keyboard (terminal/keybar.ts): a fixed first
// row (Esc, Tab, the modifiers held on screen, the arrows, closing the
// keyboard) and a second one of pages swiped through, with their indicator.
// A key keeps the terminal's keyboard open (a press does not take the
// focus); a modifier shows whether it is held once or locked; an arrow held
// repeats. A key drawn as an icon that a hold does not repeat (paste, close
// the keyboard) says its name in the kit's hint (a long press).
import { localPreferences } from '@workspace/client-core/preferences';
import { useLayoutEffect, useRef, useState, useSyncExternalStore, type PointerEvent, type ReactNode } from 'react';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ClipboardPaste, KeyboardOff } from 'lucide-react';
import { Tooltip } from '@workspace/ui/Tooltip';
import { APP_SLUG } from '../brand.ts';
import { t } from '../i18n/index.ts';
import { FIXED_ROW, PAGES, type BarIcon, type BarKey, type BarModifierKey, type BarSendKey } from '../terminal/keybar.ts';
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

function buttonProps(k: BarKey, disabled?: boolean) {
  // Characters and control keys in the terminal's font, names in the page's.
  const mono = !!k.label && ([...k.label].length === 1 || k.label.startsWith('^'));
  return {
    type: 'button' as const,
    className: mono ? 'm-key mono' : 'm-key',
    'data-key': k.id,
    'aria-label': t(k.aria),
    disabled,
    onMouseDown: keepFocus,
    onPointerDown: keepFocus,
    children: k.icon ? ICONS[k.icon] : k.label,
  };
}

function Modifier({ k, mods, disabled }: { k: BarModifierKey } & Pick<KeyBarProps, 'mods' | 'disabled'>) {
  const state = useSyncExternalStore(mods.subscribe, () => mods.get(k.mod));
  const props = buttonProps(k, disabled);
  const name = props['aria-label'];
  return (
    <button
      {...props}
      aria-label={state === 'locked' ? t('terminal.key.locked', { key: name }) : name}
      aria-pressed={state !== 'off'}
      data-state={state}
      onClick={() => mods.tap(k.mod)}
    />
  );
}

function RepeatingKey({ k, onKey, disabled }: { k: BarSendKey } & Pick<KeyBarProps, 'onKey' | 'disabled'>) {
  const held = useRef<{ pointer: number; release: () => void } | undefined>(undefined);
  const stop = (e?: PointerEvent<HTMLButtonElement>) => {
    if (e && e.pointerId !== held.current?.pointer) return;
    held.current?.release();
    held.current = undefined;
  };
  useLayoutEffect(() => () => stop(), [disabled, onKey]);
  const press = (e: PointerEvent<HTMLButtonElement>) => {
    keepFocus(e);
    if (disabled || held.current || e.button !== 0) return;
    const release = holdToRepeat((repeat) => onKey(k, repeat));
    const blur = () => stop();
    window.addEventListener('blur', blur);
    held.current = {
      pointer: e.pointerId,
      release: () => {
        window.removeEventListener('blur', blur);
        release();
      },
    };
  };
  return (
    <button
      {...buttonProps(k, disabled)}
      onPointerDown={press}
      onPointerUp={stop}
      onPointerCancel={stop}
      onPointerLeave={stop}
      onLostPointerCapture={stop}
      onClick={(e) => e.detail === 0 && onKey(k, false)}
    />
  );
}

function Key({ k, mods, onKey, onAction, disabled }: { readonly k: BarKey } & KeyBarProps) {
  if (k.kind === 'modifier') return <Modifier k={k} mods={mods} disabled={disabled} />;
  if (k.kind === 'key' && k.repeat) return <RepeatingKey k={k} onKey={onKey} disabled={disabled} />;
  const props = buttonProps(k, disabled);
  const button = <button {...props} onClick={() => (k.kind === 'action' ? onAction(k.action) : onKey(k, false))} />;
  return k.kind === 'action' ? <Tooltip content={props['aria-label']}>{button}</Tooltip> : button;
}

// @state mobile-keybar-page | Mobile origin and key bar | mount or changed page list | restore an available page | reset invalid indices to the first page | User's last scroll position
// @state-input browser-preferences | Only the page index persists, never keys or held modifiers
export const KEYBAR_PAGE_KEY = `${APP_SLUG}.mobile.keybarPage`;

function readKeyBarPage(): number {
  const page = localPreferences.read(KEYBAR_PAGE_KEY);
  return typeof page === 'number' && Number.isInteger(page) && page >= 0 && page < PAGES.length ? page : 0;
}

export function KeyBar(props: KeyBarProps) {
  const pagesRef = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState(readKeyBarPage);
  useLayoutEffect(() => {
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
    if (shown === page) return;
    setPage(shown);
    localPreferences.write(KEYBAR_PAGE_KEY, shown);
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
