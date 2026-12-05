// Permission mode / config option selector, `+` attachment/preview menu, and popover placement helpers.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Eye, ImagePlus, Paperclip, Pencil, Plus } from 'lucide-react';
import { useDismiss } from '../../components/useDismiss';
import { t } from '../../i18n';
import { formatBytes } from '../attach';
import { MAX_IMAGE } from '../model';
import type { ConfigOption, ConfigValue } from '../../plugins/chat/protocol';

/** A mode's name in the UI's one vocabulary of permission modes (the
 * settings use the same words) when it is one of the host's. */
export function modeName(v: ConfigValue): string {
  switch (v.value) {
    case 'default':
    case 'acceptEdits':
    case 'plan':
    case 'auto':
    case 'full':
      return t(`vocab.chat.mode.${v.value}`);
    case 'accept-edits':
    case 'accept_edits':
      return t('vocab.chat.mode.acceptEdits');
    case 'bypassPermissions':
    case 'full-access':
    case 'full_access':
      return t('vocab.chat.mode.full');
    default:
      return v.name;
  }
}

/** An effort level's display name: clarifies ambiguous provider labels such
 * as Antigravity's "Extra" for value "xhigh" while keeping clear names intact. */
export function effortName(v: ConfigValue): string {
  if (v.value === 'xhigh' && (!v.name || v.name.toLowerCase() === 'extra' || v.name === 'xhigh')) return 'XHigh';
  return v.name;
}

/** Why the values that give an agent full access (ConfigValue.full) are
 * not offered: the machine's settings do not allow it, or the view is
 * read-only. */
export type FullBlocked = 'off' | 'viewOnly' | undefined;

export interface ConfigMenuPlace {
  placement: 'top' | 'bottom';
  left: number;
  minWidth: number;
  maxWidth: number;
  maxHeight: number;
  top?: number;
  bottom?: number;
}

/** Places a popover below or above its trigger button, preferring upward
 * placement when near the bottom of the viewport. */
export function placeConfigMenu(
  anchor: { left: number; top: number; right: number; bottom: number },
  wanted: number,
  view: { width: number; height: number },
  maxWidthLimit = 340,
  minWidthFloor = 160,
  align: 'left' | 'right' = 'left',
): ConfigMenuPlace {
  const margin = 8;
  const gap = 6;
  const availW = Math.max(0, view.width - 2 * margin);
  const minWidth = Math.min(Math.max(anchor.right - anchor.left, minWidthFloor), availW);
  const maxWidth = Math.min(maxWidthLimit, Math.max(minWidth, availW));
  const rawLeft = align === 'right' ? anchor.right - minWidth : anchor.left;
  const left = Math.max(margin, Math.min(rawLeft, view.width - minWidth - margin));
  const below = view.height - anchor.bottom - margin - gap;
  const above = anchor.top - margin - gap;
  if (wanted <= below || (below >= above && below >= 120)) {
    return {
      placement: 'bottom',
      left,
      minWidth,
      maxWidth,
      top: anchor.bottom + gap,
      maxHeight: Math.max(80, below),
    };
  }
  return {
    placement: 'top',
    left,
    minWidth,
    maxWidth,
    bottom: view.height - anchor.top + gap,
    maxHeight: Math.max(80, above),
  };
}

/** Places a flyout submenu beside its parent menu row (right when room allows,
 * otherwise left), clamped to the viewport. */
export function placeSubmenu(
  rowRect: { left: number; top: number; right: number; bottom: number },
  parentRect: { left: number; right: number },
  width: number,
  estimatedHeight: number,
  view: { width: number; height: number },
): { left: number; top: number; maxHeight: number } {
  const margin = 8;
  const gap = 6;
  const rightSpace = view.width - parentRect.right - margin - gap;
  const left =
    rightSpace >= width || rightSpace >= parentRect.left - margin - gap
      ? Math.min(parentRect.right + gap, Math.max(margin, view.width - width - margin))
      : Math.max(margin, parentRect.left - gap - width);
  const maxHeight = Math.max(100, view.height - 2 * margin);
  const clampedH = Math.min(estimatedHeight, maxHeight);
  const top = Math.max(margin, Math.min(rowRect.top - 6, view.height - clampedH - margin));
  return { left, top, maxHeight };
}

export function ConfigSelect({
  option,
  label,
  nameOf,
  disabled,
  fullBlocked,
  onSet,
  align = 'right',
}: {
  option: ConfigOption;
  label: string;
  nameOf?: (v: ConfigValue) => string;
  disabled: boolean;
  fullBlocked: FullBlocked;
  onSet: (id: string, value: string) => Promise<void>;
  align?: 'left' | 'right';
}) {
  /** The value asked for until the host took it. */
  const [asked, setAsked] = useState<string | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [place, setPlace] = useState<ConfigMenuPlace>();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const popupId = useId();

  const value = asked ?? option.currentValue;
  const values = option.options.some((o) => o.value === value) ? option.options : [{ value, name: value }, ...option.options];
  const blocked = (v: ConfigValue) => !!fullBlocked && v.full === true;
  const labelOf = (v: ConfigValue) => {
    const name = nameOf ? nameOf(v) : v.name;
    return blocked(v) ? t(fullBlocked === 'viewOnly' ? 'conversation.config.fullViewOnly' : 'conversation.config.fullOff', { name }) : name;
  };
  const current = values.find((v) => v.value === value);
  const currentLabel = current ? labelOf(current) : value;
  const isDisabled = disabled || asked !== undefined;

  let title = option.description ? `${label}: ${option.description}` : label;
  if (fullBlocked === 'off' && values.some(blocked)) title += `\n${t('conversation.config.fullOffHint')}`;

  const close = useCallback((returnFocus = false) => {
    setOpen(false);
    if (returnFocus) buttonRef.current?.focus({ preventScroll: true });
  }, []);

  useDismiss(open, menuRef, () => close(false), buttonRef);

  const enabledIndexes = useMemo(
    () => values.map((v, i) => (!blocked(v) ? i : -1)).filter((i) => i >= 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [values, fullBlocked],
  );

  const openMenu = (preferred?: 'first' | 'last') => {
    if (isDisabled) return;
    const curIdx = values.findIndex((v) => v.value === value && !blocked(v));
    const init =
      preferred === 'last'
        ? (enabledIndexes[enabledIndexes.length - 1] ?? 0)
        : preferred === 'first'
          ? (enabledIndexes[0] ?? 0)
          : curIdx >= 0
            ? curIdx
            : (enabledIndexes[0] ?? 0);
    setActive(init);
    setOpen(true);
  };

  useEffect(() => {
    if (isDisabled && open) setOpen(false);
  }, [isDisabled, open]);

  const updatePlace = useCallback(() => {
    const btn = buttonRef.current;
    if (!btn) return;
    const estimated = Math.min(Math.max(menuRef.current?.scrollHeight ?? 0, values.length * 32 + 12), 320);
    setPlace(
      placeConfigMenu(btn.getBoundingClientRect(), estimated, { width: window.innerWidth, height: window.innerHeight }, 300, 180, align),
    );
  }, [values.length, align]);

  useLayoutEffect(() => {
    if (!open) {
      setPlace(undefined);
      return;
    }
    updatePlace();
    menuRef.current?.focus({ preventScroll: true });
    window.addEventListener('resize', updatePlace);
    window.addEventListener('scroll', updatePlace, true);
    return () => {
      window.removeEventListener('resize', updatePlace);
      window.removeEventListener('scroll', updatePlace, true);
    };
  }, [open, updatePlace]);

  const choose = (v: ConfigValue) => {
    if (blocked(v)) return;
    close(true);
    if (v.value === value) return;
    setAsked(v.value);
    onSet(option.id, v.value).finally(() => setAsked(undefined));
  };

  const stepActive = (delta: number) => {
    if (!enabledIndexes.length) return;
    const pos = enabledIndexes.indexOf(active);
    const next = pos < 0 ? 0 : (pos + delta + enabledIndexes.length) % enabledIndexes.length;
    setActive(enabledIndexes[next]);
  };

  const onMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      stepActive(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      stepActive(-1);
    } else if (e.key === 'Home') {
      e.preventDefault();
      if (enabledIndexes.length) setActive(enabledIndexes[0]);
    } else if (e.key === 'End') {
      e.preventDefault();
      if (enabledIndexes.length) setActive(enabledIndexes[enabledIndexes.length - 1]);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const item = values[active];
      if (item && !blocked(item)) choose(item);
    } else if (e.key === 'Tab') {
      close(false);
    }
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="conv-select"
        data-config={option.category}
        data-value={value}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? popupId : undefined}
        aria-label={label}
        title={title}
        disabled={isDisabled}
        onClick={() => (open ? close(false) : openMenu())}
        onKeyDown={(e) => {
          if (open) return;
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            openMenu();
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            openMenu('last');
          }
        }}
      >
        <span className="conv-select-label ellipsis">{currentLabel}</span>
        <ChevronDown className="conv-select-chevron" aria-hidden />
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            id={popupId}
            className="conv-select-menu"
            data-float=""
            role="listbox"
            tabIndex={-1}
            data-config={option.category}
            data-placement={place?.placement}
            aria-label={label}
            aria-activedescendant={active >= 0 ? `${popupId}-${active}` : undefined}
            style={
              place
                ? {
                    left: place.left,
                    minWidth: place.minWidth,
                    maxWidth: place.maxWidth,
                    maxHeight: place.maxHeight,
                    ...(place.top !== undefined ? { top: place.top } : { bottom: place.bottom }),
                  }
                : { visibility: 'hidden' }
            }
            onKeyDown={onMenuKeyDown}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            {values.map((v, i) => {
              const isBlocked = blocked(v);
              const isSelected = v.value === value;
              const isActive = i === active && !isBlocked;
              return (
                <div
                  key={v.value}
                  id={`${popupId}-${i}`}
                  role="option"
                  data-value={v.value}
                  data-full={isBlocked ? fullBlocked : undefined}
                  aria-selected={isSelected}
                  aria-disabled={isBlocked || undefined}
                  title={v.description}
                  className={['conv-select-option', isActive && 'active', isSelected && 'selected', isBlocked && 'disabled']
                    .filter(Boolean)
                    .join(' ')}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => !isBlocked && setActive(i)}
                  onClick={() => choose(v)}
                >
                  <span className="conv-select-option-text">
                    <span className="conv-select-option-label ellipsis">{labelOf(v)}</span>
                    {v.description && <span className="conv-select-option-desc ellipsis">{v.description}</span>}
                  </span>
                  {isSelected && <Check className="conv-select-option-check" aria-hidden />}
                </div>
              );
            })}
          </div>,
          document.body,
        )}
    </>
  );
}

/** `+` button inside the left of the composer input bar: opens a compact menu
 * combining workspace file picker, image picker, and Markdown preview toggle. */
export function PlusMenu({
  buttonRef,
  canBrowseFiles,
  canImages,
  preview,
  modLabel,
  disabled,
  onPickFiles,
  onPickImages,
  onTogglePreview,
}: {
  buttonRef: RefObject<HTMLButtonElement | null>;
  canBrowseFiles: boolean;
  canImages: boolean;
  preview: boolean;
  modLabel: string;
  disabled: boolean;
  onPickFiles(): void;
  onPickImages(): void;
  onTogglePreview(): void;
}) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<ConfigMenuPlace>();
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const close = useCallback(
    (returnFocus = false) => {
      setOpen(false);
      if (returnFocus) buttonRef.current?.focus({ preventScroll: true });
    },
    [buttonRef],
  );

  useDismiss(open, menuRef, () => close(false), buttonRef);

  useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open]);

  const updatePlace = useCallback(() => {
    const btn = buttonRef.current;
    if (!btn) return;
    setPlace(placeConfigMenu(btn.getBoundingClientRect(), 140, { width: window.innerWidth, height: window.innerHeight }, 260, 210, 'left'));
  }, [buttonRef]);

  useLayoutEffect(() => {
    if (!open) {
      setPlace(undefined);
      return;
    }
    updatePlace();
    window.addEventListener('resize', updatePlace);
    window.addEventListener('scroll', updatePlace, true);
    return () => {
      window.removeEventListener('resize', updatePlace);
      window.removeEventListener('scroll', updatePlace, true);
    };
  }, [open, updatePlace]);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="conv-plus-btn"
        aria-label={t('conversation.attach.menu')}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        title={t('conversation.attach.menu')}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        <Plus aria-hidden />
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            id={menuId}
            className="conv-select-menu conv-plus-menu"
            data-float=""
            role="menu"
            data-placement={place?.placement}
            style={
              place
                ? {
                    left: place.left,
                    minWidth: place.minWidth,
                    maxWidth: place.maxWidth,
                    ...(place.top !== undefined ? { top: place.top } : { bottom: place.bottom }),
                  }
                : { visibility: 'hidden' }
            }
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                close(true);
              }
            }}
          >
            {canBrowseFiles && (
              <button
                type="button"
                role="menuitem"
                className="conv-plus-item"
                data-action="attach-files"
                title={t('conversation.attach.pickFilesHint')}
                onClick={() => {
                  close(false);
                  onPickFiles();
                }}
              >
                <Paperclip aria-hidden />
                <span>{t('conversation.attach.filesItem')}</span>
              </button>
            )}
            {canImages && (
              <button
                type="button"
                role="menuitem"
                className="conv-plus-item"
                data-action="attach-images"
                title={t('conversation.attach.pickHint', { max: formatBytes(MAX_IMAGE) })}
                onClick={() => {
                  close(false);
                  onPickImages();
                }}
              >
                <ImagePlus aria-hidden />
                <span>{t('conversation.attach.imagesItem')}</span>
              </button>
            )}
            {(canBrowseFiles || canImages) && <div className="conv-menu-sep" role="separator" />}
            <button
              type="button"
              role="menuitem"
              className="conv-plus-item conv-preview-toggle"
              aria-pressed={preview}
              title={t(preview ? 'conversation.markdown.editHint' : 'conversation.markdown.previewHint', { key: `${modLabel}+Shift+P` })}
              onClick={() => {
                close(false);
                onTogglePreview();
              }}
            >
              {preview ? <Pencil aria-hidden /> : <Eye aria-hidden />}
              <span>{preview ? t('conversation.markdown.edit') : t('conversation.markdown.preview')}</span>
              <span className="conv-plus-shortcut">{`${modLabel}⇧P`}</span>
            </button>
          </div>,
          document.body,
        )}
    </>
  );
}
