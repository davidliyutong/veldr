// Combined Model + Effort selector popover with Effort flyout submenu.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronRight } from 'lucide-react';
import { t } from '../../i18n';
import type { ConfigOption, ConfigValue } from '../../plugins/chat/protocol';
import { ConfigSelect, effortName, placeConfigMenu, placeSubmenu, type ConfigMenuPlace, type FullBlocked } from './ModeControls';

/** Combined Model + Effort selector styled after Claude Code's bottom-right
 * pill (`Opus 5.5 Medium`): clicking opens the model menu for this session,
 * with an Effort row that expands a flyout submenu on hover or click. Omits
 * "More models" and "Fast mode". */
export function ModelEffortSelect({
  model,
  effort,
  disabled,
  fullBlocked,
  onSet,
}: {
  model?: ConfigOption;
  effort?: ConfigOption;
  disabled: boolean;
  fullBlocked: FullBlocked;
  onSet: (id: string, value: string) => Promise<void>;
}) {
  // Standalone effort when the agent advertises effort without a model option.
  if (!model && effort) {
    return (
      <ConfigSelect
        option={effort}
        label={t('conversation.config.effort')}
        nameOf={effortName}
        disabled={disabled}
        fullBlocked={fullBlocked}
        onSet={onSet}
      />
    );
  }
  if (!model) return null;

  return <ModelEffortMenu model={model} effort={effort} disabled={disabled} onSet={onSet} />;
}

function ModelEffortMenu({
  model,
  effort,
  disabled,
  onSet,
}: {
  model: ConfigOption;
  effort?: ConfigOption;
  disabled: boolean;
  onSet: (id: string, value: string) => Promise<void>;
}) {
  const [askedModel, setAskedModel] = useState<string | undefined>(undefined);
  const [askedEffort, setAskedEffort] = useState<string | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [effortOpen, setEffortOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [effortActive, setEffortActive] = useState(0);
  const [place, setPlace] = useState<ConfigMenuPlace>();
  const [subPlace, setSubPlace] = useState<{ left: number; top: number; maxHeight: number }>();

  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const effortRowRef = useRef<HTMLButtonElement>(null);
  const subRef = useRef<HTMLDivElement>(null);
  const closeSubTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const popupId = useId();
  const subId = useId();

  const modelValue = askedModel ?? model.currentValue;
  const modelValues = model.options.some((o) => o.value === modelValue)
    ? model.options
    : [{ value: modelValue, name: modelValue }, ...model.options];
  const currentModel = modelValues.find((v) => v.value === modelValue);
  const currentModelLabel = currentModel ? currentModel.name : modelValue;

  const effortValue = effort ? (askedEffort ?? effort.currentValue) : undefined;
  const effortValues = useMemo(() => {
    if (!effort || effortValue === undefined) return [];
    return effort.options.some((o) => o.value === effortValue)
      ? effort.options
      : [{ value: effortValue, name: effortValue }, ...effort.options];
  }, [effort, effortValue]);
  const currentEffort = effortValues.find((v) => v.value === effortValue);
  const currentEffortLabel = currentEffort ? effortName(currentEffort) : effortValue;

  const hasEffort = !!(effort && effortValues.length > 0);
  const isDisabled = disabled || askedModel !== undefined || askedEffort !== undefined;
  const totalRows = modelValues.length + (hasEffort ? 1 : 0);
  const effortRowIdx = modelValues.length;

  const clearSubTimer = () => {
    if (closeSubTimer.current !== undefined) {
      clearTimeout(closeSubTimer.current);
      closeSubTimer.current = undefined;
    }
  };

  const closeAll = useCallback((returnFocus = false) => {
    clearSubTimer();
    setEffortOpen(false);
    setOpen(false);
    if (returnFocus) buttonRef.current?.focus({ preventScroll: true });
  }, []);

  // Custom outside-click dismiss that recognizes both the primary menu and the effort flyout.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (target && (menuRef.current?.contains(target) || subRef.current?.contains(target) || buttonRef.current?.contains(target))) return;
      closeAll(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeAll(true);
      }
    };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, closeAll]);

  useEffect(() => () => clearSubTimer(), []);

  useEffect(() => {
    if (isDisabled && open) closeAll(false);
  }, [isDisabled, open, closeAll]);

  const openMenu = (preferred?: 'first' | 'last') => {
    if (isDisabled) return;
    const curIdx = modelValues.findIndex((v) => v.value === modelValue);
    const init = preferred === 'last' ? Math.max(0, totalRows - 1) : preferred === 'first' ? 0 : curIdx >= 0 ? curIdx : 0;
    setActive(init);
    setEffortOpen(false);
    setOpen(true);
  };

  const openEffortSub = useCallback(
    (focusSub = false) => {
      if (!hasEffort) return;
      clearSubTimer();
      const idx = effortValues.findIndex((v) => v.value === effortValue);
      setEffortActive(idx >= 0 ? idx : 0);
      setEffortOpen(true);
      if (focusSub) queueMicrotask(() => subRef.current?.focus({ preventScroll: true }));
    },
    [hasEffort, effortValues, effortValue],
  );

  const scheduleCloseSub = () => {
    clearSubTimer();
    closeSubTimer.current = setTimeout(() => setEffortOpen(false), 140);
  };

  const updatePlace = useCallback(() => {
    const btn = buttonRef.current;
    if (!btn) return;
    const estimated = Math.min(Math.max(menuRef.current?.scrollHeight ?? 0, totalRows * 34 + 44), 360);
    setPlace(
      placeConfigMenu(btn.getBoundingClientRect(), estimated, { width: window.innerWidth, height: window.innerHeight }, 300, 220, 'right'),
    );
  }, [totalRows]);

  const updateSubPlace = useCallback(() => {
    const row = effortRowRef.current;
    const parent = menuRef.current;
    if (!row || !parent) return;
    const estimated = Math.min(Math.max(subRef.current?.scrollHeight ?? 0, effortValues.length * 36 + 64), 320);
    setSubPlace(
      placeSubmenu(row.getBoundingClientRect(), parent.getBoundingClientRect(), 240, estimated, {
        width: window.innerWidth,
        height: window.innerHeight,
      }),
    );
  }, [effortValues.length]);

  useLayoutEffect(() => {
    if (!open) {
      setPlace(undefined);
      setSubPlace(undefined);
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

  useLayoutEffect(() => {
    if (!open || !effortOpen) {
      setSubPlace(undefined);
      return;
    }
    updateSubPlace();
    window.addEventListener('resize', updateSubPlace);
    window.addEventListener('scroll', updateSubPlace, true);
    return () => {
      window.removeEventListener('resize', updateSubPlace);
      window.removeEventListener('scroll', updateSubPlace, true);
    };
  }, [open, effortOpen, updateSubPlace, place]);

  const chooseModel = (v: ConfigValue) => {
    closeAll(true);
    if (v.value === modelValue) return;
    setAskedModel(v.value);
    onSet(model.id, v.value).finally(() => setAskedModel(undefined));
  };

  const chooseEffort = (v: ConfigValue) => {
    if (!effort) return;
    closeAll(true);
    if (v.value === effortValue) return;
    setAskedEffort(v.value);
    onSet(effort.id, v.value).finally(() => setAskedEffort(undefined));
  };

  const onMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeAll(true);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = (active + 1) % totalRows;
      setActive(next);
      if (next !== effortRowIdx) setEffortOpen(false);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const next = (active - 1 + totalRows) % totalRows;
      setActive(next);
      if (next !== effortRowIdx) setEffortOpen(false);
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActive(0);
      setEffortOpen(false);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActive(Math.max(0, totalRows - 1));
    } else if (e.key === 'ArrowRight' && hasEffort && active === effortRowIdx) {
      e.preventDefault();
      openEffortSub(true);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (hasEffort && active === effortRowIdx) {
        openEffortSub(true);
      } else {
        const item = modelValues[active];
        if (item) chooseModel(item);
      }
    } else if (e.key === 'Tab') {
      closeAll(false);
    }
  };

  const onSubKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape' || e.key === 'ArrowLeft') {
      e.preventDefault();
      e.stopPropagation();
      setEffortOpen(false);
      menuRef.current?.focus({ preventScroll: true });
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setEffortActive((i) => (i + 1) % effortValues.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setEffortActive((i) => (i - 1 + effortValues.length) % effortValues.length);
    } else if (e.key === 'Home') {
      e.preventDefault();
      setEffortActive(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setEffortActive(Math.max(0, effortValues.length - 1));
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const item = effortValues[effortActive];
      if (item) chooseEffort(item);
    } else if (e.key === 'Tab') {
      closeAll(false);
    }
  };

  const triggerLabel = hasEffort ? t('conversation.config.modelEffort') : t('conversation.config.model');
  const triggerTitle = hasEffort ? `${currentModelLabel} · ${currentEffortLabel}` : currentModelLabel;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="conv-select conv-model-effort"
        data-config="model"
        data-value={modelValue}
        data-effort={hasEffort ? effortValue : undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? popupId : undefined}
        aria-label={triggerLabel}
        title={triggerTitle}
        disabled={isDisabled}
        onClick={() => (open ? closeAll(false) : openMenu())}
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
        <span className="conv-me-model ellipsis">{currentModelLabel}</span>
        {hasEffort && <span className="conv-me-effort">{currentEffortLabel}</span>}
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            id={popupId}
            className="conv-select-menu conv-me-menu"
            data-float=""
            role="listbox"
            tabIndex={-1}
            data-config="model"
            data-placement={place?.placement}
            aria-label={triggerLabel}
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
            <div className="conv-menu-section-head">{t('conversation.config.modelSession')}</div>
            {modelValues.map((v, i) => {
              const isSelected = v.value === modelValue;
              const isActive = i === active;
              return (
                <div
                  key={v.value}
                  id={`${popupId}-${i}`}
                  role="option"
                  data-value={v.value}
                  aria-selected={isSelected}
                  title={v.description}
                  className={['conv-select-option', isActive && 'active', isSelected && 'selected'].filter(Boolean).join(' ')}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => {
                    setActive(i);
                    scheduleCloseSub();
                  }}
                  onClick={() => chooseModel(v)}
                >
                  <span className="conv-select-option-text">
                    <span className="conv-select-option-label ellipsis">{v.name}</span>
                    {v.description && <span className="conv-select-option-desc ellipsis">{v.description}</span>}
                  </span>
                  {isSelected && <Check className="conv-select-option-check" aria-hidden />}
                </div>
              );
            })}
            {hasEffort && (
              <>
                <div className="conv-menu-sep" role="separator" />
                <button
                  ref={effortRowRef}
                  type="button"
                  id={`${popupId}-${effortRowIdx}`}
                  role="menuitem"
                  data-config="thought_level"
                  aria-haspopup="listbox"
                  aria-expanded={effortOpen}
                  aria-controls={effortOpen ? subId : undefined}
                  className={['conv-select-option', 'conv-me-effort-row', active === effortRowIdx && 'active'].filter(Boolean).join(' ')}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => {
                    setActive(effortRowIdx);
                    openEffortSub(false);
                  }}
                  onMouseLeave={scheduleCloseSub}
                  onClick={() => openEffortSub(true)}
                >
                  <span className="conv-select-option-label">{t('conversation.config.effort')}</span>
                  <span className="conv-me-effort-val">{currentEffortLabel}</span>
                  <ChevronRight className="conv-me-effort-arrow" aria-hidden />
                </button>
              </>
            )}
          </div>,
          document.body,
        )}
      {open &&
        effortOpen &&
        hasEffort &&
        createPortal(
          <div
            ref={subRef}
            id={subId}
            className="conv-select-menu conv-me-effort-sub"
            data-float=""
            role="listbox"
            tabIndex={-1}
            data-config="thought_level"
            aria-label={t('conversation.config.effort')}
            aria-activedescendant={effortActive >= 0 ? `${subId}-${effortActive}` : undefined}
            style={
              subPlace
                ? {
                    left: subPlace.left,
                    top: subPlace.top,
                    width: 240,
                    maxHeight: subPlace.maxHeight,
                  }
                : { visibility: 'hidden' }
            }
            onMouseEnter={clearSubTimer}
            onMouseLeave={scheduleCloseSub}
            onKeyDown={onSubKeyDown}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="conv-me-effort-hint">{t('conversation.config.effortHint')}</div>
            {effortValues.map((v, i) => {
              const isSelected = v.value === effortValue;
              const isActive = i === effortActive;
              return (
                <div
                  key={v.value}
                  id={`${subId}-${i}`}
                  role="option"
                  data-value={v.value}
                  aria-selected={isSelected}
                  title={v.description}
                  className={['conv-select-option', isActive && 'active', isSelected && 'selected'].filter(Boolean).join(' ')}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setEffortActive(i)}
                  onClick={() => chooseEffort(v)}
                >
                  <span className="conv-select-option-text">
                    <span className="conv-select-option-label ellipsis">{effortName(v)}</span>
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
