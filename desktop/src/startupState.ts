// Lightweight cold-start cache persisted in `<userData>/startup-state.json`
// so the main BrowserWindow starts on frame 0 with the user's theme, material,
// zoom, UI font size, language, bounds, and maximized state before the hub
// finishes starting and pushes live settings.
import { lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import tokens from '../../spec/tokens.json';
import { readRegularSync } from '../../backend/shared/host/regular';
import { write } from '../../backend/shared/host/userfile';
import { clampWindowBounds, type Rect } from './detached';
import { DEFAULT_MATERIAL } from './material';

export const STARTUP_STATE_FILE = 'startup-state.json';
export const STARTUP_BOUNDS_DEBOUNCE_MS = 300;
export const MAIN_MIN_WIDTH = 800;
export const MAIN_MIN_HEIGHT = 500;
export const MAIN_DEFAULT_WIDTH = 1440;
export const MAIN_DEFAULT_HEIGHT = 900;

const MAX_STARTUP_STATE_BYTES = 16 * 1024;
const MAX_COORD = 100_000;
const MAX_DIMENSION = 16_384;
const MATERIAL_RE = /^[a-zA-Z0-9]{1,32}$/;
const LANGUAGE_RE = /^[A-Za-z0-9_-]{1,32}$/;

export type StartupTheme = 'system' | 'light' | 'dark';

export interface StartupBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface StartupSettings {
  theme: StartupTheme;
  material: string;
  zoom: number;
  uiFontSize: number;
  language: string;
}

export interface StartupState extends StartupSettings {
  bounds?: StartupBounds;
  maximized?: boolean;
}

export interface StartupStateStore {
  /** Latest known snapshot in memory. */
  current(): StartupState;
  /** Updates cached shell settings; flushes immediately to disk when changed or not yet persisted. */
  updateSettings(next: StartupSettings): void;
  /** Updates main window geometry; schedules a debounced atomic write (~300ms) when changed. */
  noteWindow(bounds: StartupBounds | undefined, maximized: boolean | undefined): void;
  /** Flushes pending or newly supplied geometry to disk immediately (close / before-quit). */
  flush(bounds?: StartupBounds, maximized?: boolean): void;
  /** Cancels any pending debounce timer without writing. */
  dispose(): void;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function sanitizeBounds(v: unknown): StartupBounds | undefined {
  if (!isPlainObject(v)) return undefined;
  const { x, y, width, height } = v;
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return undefined;
  }
  if (Math.abs(x) > MAX_COORD || Math.abs(y) > MAX_COORD || width <= 0 || height <= 0 || width > MAX_DIMENSION || height > MAX_DIMENSION) {
    return undefined;
  }
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
}

/** Validates and normalizes parsed startup-state JSON; returns undefined when
 * the top-level value is not an object. */
export function parseStartupState(raw: unknown): StartupState | undefined {
  if (!isPlainObject(raw)) return undefined;
  const theme: StartupTheme = raw.theme === 'light' || raw.theme === 'dark' || raw.theme === 'system' ? raw.theme : 'system';
  const material = typeof raw.material === 'string' && MATERIAL_RE.test(raw.material) ? raw.material : DEFAULT_MATERIAL;
  const zoom = typeof raw.zoom === 'number' && Number.isFinite(raw.zoom) && raw.zoom >= 0.25 && raw.zoom <= 5 ? raw.zoom : 1;
  const uiFontSize =
    typeof raw.uiFontSize === 'number' && Number.isFinite(raw.uiFontSize) && raw.uiFontSize >= 11 && raw.uiFontSize <= 20
      ? raw.uiFontSize
      : tokens.font.root;
  const language = typeof raw.language === 'string' && LANGUAGE_RE.test(raw.language) ? raw.language : 'auto';
  const bounds = sanitizeBounds(raw.bounds);
  const maximized = typeof raw.maximized === 'boolean' ? raw.maximized : undefined;
  return {
    theme,
    material,
    zoom,
    uiFontSize,
    language,
    ...(bounds !== undefined ? { bounds } : {}),
    ...(maximized !== undefined ? { maximized } : {}),
  };
}

/** Clamps saved main-window bounds into a display's workArea (via existing
 * clampWindowBounds) so a disconnected monitor or smaller screen never hides
 * the window or shrinks it below its minimum when the display fits it. */
export function resolveStartupBounds(bounds: StartupBounds, workArea: Rect): StartupBounds {
  return clampWindowBounds(
    {
      x: bounds.x,
      y: bounds.y,
      width: Math.max(MAIN_MIN_WIDTH, bounds.width),
      height: Math.max(MAIN_MIN_HEIGHT, bounds.height),
    },
    workArea,
  );
}

/** Refuses if the immediate parent directory is a symlink or non-directory.
 * Checking only dirname(file) preserves OS root symlinks like macOS /tmp -> /private/tmp. */
function hasSafeParentDir(file: string): boolean {
  const st = lstatSync(dirname(file), { throwIfNoEntry: false });
  return st === undefined || (!st.isSymbolicLink() && st.isDirectory());
}

/** Synchronously reads and validates `<userData>/startup-state.json`.
 * Returns undefined on missing, malformed, oversized, or non-regular files. */
export function readStartupState(file: string): StartupState | undefined {
  try {
    if (!hasSafeParentDir(file)) return undefined;
    const bytes = readRegularSync(file, MAX_STARTUP_STATE_BYTES, { noFollow: true });
    if (!bytes) return undefined;
    const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return parseStartupState(raw);
  } catch {
    return undefined;
  }
}

/** Atomically writes `startup-state.json` via temp file + rename (0600 off
 * Windows, refusing symlinks). Best-effort: returns false on I/O failure. */
export function writeStartupState(file: string, state: StartupState): boolean {
  try {
    if (!hasSafeParentDir(file)) return false;
    const sanitized = parseStartupState(state);
    if (!sanitized) return false;
    const payload = JSON.stringify(sanitized) + '\n';
    write(file, payload, { preserveDirectoryMode: true, private: true, lock: false });
    return true;
  } catch {
    return false;
  }
}

function sameBounds(a: StartupBounds | undefined, b: StartupBounds | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function sameState(a: StartupState, b: StartupState): boolean {
  return (
    a.theme === b.theme &&
    a.material === b.material &&
    a.zoom === b.zoom &&
    a.uiFontSize === b.uiFontSize &&
    a.language === b.language &&
    a.maximized === b.maximized &&
    sameBounds(a.bounds, b.bounds)
  );
}

export interface StartupStateStoreOptions {
  /** Whether `initial` was already read cleanly from disk (avoids redundant writes when unchanged). */
  persisted?: boolean;
  /** Debounce interval for window resize/move/maximize updates (default 300ms). */
  debounceMs?: number;
  /** Injectable writer (defaults to writeStartupState). */
  write?: (file: string, state: StartupState) => boolean;
  /** Injectable timer factory for deterministic unit tests. */
  setTimer?: (fn: () => void, ms: number) => () => void;
}

function defaultSetTimer(fn: () => void, ms: number): () => void {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** Manages in-memory startup state and debounced/immediate atomic persistence. */
export function createStartupStateStore(file: string, initial: StartupState, opts: StartupStateStoreOptions = {}): StartupStateStore {
  const debounceMs = opts.debounceMs ?? STARTUP_BOUNDS_DEBOUNCE_MS;
  const persist = opts.write ?? writeStartupState;
  const setTimer = opts.setTimer ?? defaultSetTimer;

  let current: StartupState = { ...initial, ...(initial.bounds ? { bounds: { ...initial.bounds } } : {}) };
  let lastSaved: StartupState | undefined = opts.persisted
    ? { ...current, ...(current.bounds ? { bounds: { ...current.bounds } } : {}) }
    : undefined;
  let cancelTimer: (() => void) | undefined;

  const cancel = () => {
    cancelTimer?.();
    cancelTimer = undefined;
  };

  const commit = () => {
    cancel();
    if (lastSaved && sameState(current, lastSaved)) return;
    if (persist(file, current)) {
      lastSaved = { ...current, ...(current.bounds ? { bounds: { ...current.bounds } } : {}) };
    }
  };

  const applyGeometry = (bounds: StartupBounds | undefined, maximized: boolean | undefined): boolean => {
    const nextBounds = bounds !== undefined ? sanitizeBounds(bounds) : current.bounds;
    const nextMaximized = maximized !== undefined ? maximized : current.maximized;
    const next: StartupState = {
      ...current,
      ...(nextBounds !== undefined ? { bounds: nextBounds } : {}),
      ...(nextMaximized !== undefined ? { maximized: nextMaximized } : {}),
    };
    if (sameState(current, next)) return false;
    current = next;
    return true;
  };

  return {
    current: () => ({ ...current, ...(current.bounds ? { bounds: { ...current.bounds } } : {}) }),
    updateSettings(next) {
      const merged: StartupState = {
        ...current,
        theme: next.theme,
        material: next.material,
        zoom: next.zoom,
        uiFontSize: next.uiFontSize,
        language: next.language,
      };
      if (sameState(current, merged) && lastSaved) return;
      current = merged;
      commit();
    },
    noteWindow(bounds, maximized) {
      if (!applyGeometry(bounds, maximized) && lastSaved) return;
      cancel();
      cancelTimer = setTimer(() => {
        cancelTimer = undefined;
        commit();
      }, debounceMs);
    },
    flush(bounds, maximized) {
      if (bounds !== undefined || maximized !== undefined) applyGeometry(bounds, maximized);
      commit();
    },
    dispose() {
      cancel();
    },
  };
}
