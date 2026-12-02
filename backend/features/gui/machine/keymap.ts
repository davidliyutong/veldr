// Dynamic Unicode KeySym keycode pool for remote X11 IME/Unicode text input
// (docs/features/14-gui-windows.md): maps Unicode scalar values to X11
// KeySyms (0x01000000 | codepoint for U+0100..U+10FFFF) and allocates
// transient X11 keycodes from a pool of unused keycodes with O(1) LRU
// recycling so remapping (In.KeySymMap -> XChangeKeyboardMapping) happens
// only on cache misses. Also provides a US-layout ASCII physical keycode
// fallback for older GUI helper binaries without UnicodeKeymap or Clipboard
// support.

/** Max UTF-8 bytes of one IME text commit sent to a remote window. */
export const MAX_IME_TEXT_BYTES = 16 << 10;

/** X11 evdev+8 keycodes used for synthetic paste (Ctrl+V), ASCII Shift and
 * the display's Caps Lock (each press and release toggles its Lock). */
export const X11_CTRL_L_KEYCODE = 29 + 8; // 37
export const X11_SHIFT_L_KEYCODE = 42 + 8; // 50
export const X11_KEY_V_KEYCODE = 47 + 8; // 55
export const X11_CAPS_LOCK_KEYCODE = 58 + 8; // 66

/** Standard X11 KeySyms for control whitespace characters. */
export const XK_BACKSPACE = 0xff08;
export const XK_TAB = 0xff09;
export const XK_RETURN = 0xff0d;

/** Default transient keycode range when the helper advertises UnicodeKeymap
 * without an explicit free-keycode list: 48 unused evdev+8 slots well above
 * standard physical keyboard keycodes (9..135). */
export const DEFAULT_TRANSIENT_KEYCODES: readonly number[] = Array.from({ length: 48 }, (_, i) => 200 + i);

/** Converts a Unicode scalar code point to its X11 KeySym, or undefined for
 * unsupported control/surrogate values. */
export function unicodeToKeysym(cp: number): number | undefined {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) return undefined;
  if (cp >= 0xd800 && cp <= 0xdfff) return undefined; // UTF-16 surrogates
  if (cp === 0x0a || cp === 0x0d) return XK_RETURN;
  if (cp === 0x09) return XK_TAB;
  if (cp === 0x08) return XK_BACKSPACE;
  if (cp >= 0x20 && cp <= 0x7e) return cp; // Printable ASCII
  if (cp >= 0xa0 && cp <= 0xff) return cp; // Latin-1 printable
  if (cp >= 0x0100) return (0x01000000 | cp) >>> 0; // X11 Unicode KeySym
  return undefined;
}

/** Converts a UTF-8 string into X11 KeySyms, normalizing CRLF to LF and
 * preserving supplementary-plane characters (CJK Extension B, emoji). */
export function textToKeysyms(text: string): number[] {
  const normalized = text.replace(/\r\n/g, '\n');
  const out: number[] = [];
  for (const ch of normalized) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    const ks = unicodeToKeysym(cp);
    if (ks !== undefined) out.push(ks);
  }
  return out;
}

export interface KeycodeAllocation {
  keycode: number;
  /** True when the caller must send In.KeySymMap(keycode, keysym) before
   * synthesizing the XTEST key press/release. */
  remap: boolean;
}

export interface KeycodePoolStats {
  capacity: number;
  used: number;
  hits: number;
  misses: number;
  evictions: number;
}

function sanitizeKeycodes(codes?: readonly number[]): number[] {
  const src = codes && codes.length > 0 ? codes : DEFAULT_TRANSIENT_KEYCODES;
  const out: number[] = [];
  const seen = new Set<number>();
  for (const raw of src) {
    const k = raw | 0;
    if (k < 8 || k > 255 || seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out.length > 0 ? out : [...DEFAULT_TRANSIENT_KEYCODES];
}

/** O(1) LRU transient X11 keycode pool for dynamic Unicode KeySym injection. */
export class UnicodeKeycodePool {
  private pool: number[];
  private free: number[];
  /** Insertion-ordered map: oldest (LRU) entry first, newest (MRU) last. */
  private readonly mapped = new Map<number, number>();
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(freeKeycodes?: readonly number[]) {
    this.pool = sanitizeKeycodes(freeKeycodes);
    this.free = [...this.pool];
  }

  get capacity(): number {
    return this.pool.length;
  }

  /** Allocates (or reuses) a transient X11 keycode for keysym. */
  allocate(keysym: number): KeycodeAllocation {
    const ks = keysym >>> 0;
    const existing = this.mapped.get(ks);
    if (existing !== undefined) {
      // Refresh MRU position.
      this.mapped.delete(ks);
      this.mapped.set(ks, existing);
      this.hits++;
      return { keycode: existing, remap: false };
    }

    this.misses++;
    let kc = this.free.shift();
    if (kc === undefined) {
      // Pool is full: evict the least-recently-used keysym and recycle its keycode.
      const oldest = this.mapped.entries().next().value;
      if (!oldest) throw new Error('gui: empty unicode keycode pool');
      this.mapped.delete(oldest[0]);
      kc = oldest[1];
      this.evictions++;
    }
    this.mapped.set(ks, kc);
    return { keycode: kc, remap: true };
  }

  /** Invalidates all cached mappings (e.g. after X11 MappingNotify or helper
   * restart) and optionally updates the pool's available keycodes. */
  reset(freeKeycodes?: readonly number[]): void {
    if (freeKeycodes !== undefined) {
      this.pool = sanitizeKeycodes(freeKeycodes);
    }
    this.free = [...this.pool];
    this.mapped.clear();
  }

  stats(): KeycodePoolStats {
    return {
      capacity: this.pool.length,
      used: this.mapped.size,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
    };
  }
}

/** Physical US-layout evdev+8 keycodes for printable ASCII and whitespace,
 * used strictly as a best-effort fallback when connected to an older GUI
 * helper binary that supports neither UnicodeKeymap nor Clipboard. */
const ASCII_US_MAP: Readonly<Record<string, readonly [number, boolean]>> = {
  '\n': [28 + 8, false],
  '\t': [15 + 8, false],
  ' ': [57 + 8, false],
  '1': [2 + 8, false],
  '!': [2 + 8, true],
  '2': [3 + 8, false],
  '@': [3 + 8, true],
  '3': [4 + 8, false],
  '#': [4 + 8, true],
  '4': [5 + 8, false],
  $: [5 + 8, true],
  '5': [6 + 8, false],
  '%': [6 + 8, true],
  '6': [7 + 8, false],
  '^': [7 + 8, true],
  '7': [8 + 8, false],
  '&': [8 + 8, true],
  '8': [9 + 8, false],
  '*': [9 + 8, true],
  '9': [10 + 8, false],
  '(': [10 + 8, true],
  '0': [11 + 8, false],
  ')': [11 + 8, true],
  '-': [12 + 8, false],
  _: [12 + 8, true],
  '=': [13 + 8, false],
  '+': [13 + 8, true],
  '[': [26 + 8, false],
  '{': [26 + 8, true],
  ']': [27 + 8, false],
  '}': [27 + 8, true],
  '\\': [43 + 8, false],
  '|': [43 + 8, true],
  ';': [39 + 8, false],
  ':': [39 + 8, true],
  "'": [40 + 8, false],
  '"': [40 + 8, true],
  '`': [41 + 8, false],
  '~': [41 + 8, true],
  ',': [51 + 8, false],
  '<': [51 + 8, true],
  '.': [52 + 8, false],
  '>': [52 + 8, true],
  '/': [53 + 8, false],
  '?': [53 + 8, true],
  q: [16 + 8, false],
  w: [17 + 8, false],
  e: [18 + 8, false],
  r: [19 + 8, false],
  t: [20 + 8, false],
  y: [21 + 8, false],
  u: [22 + 8, false],
  i: [23 + 8, false],
  o: [24 + 8, false],
  p: [25 + 8, false],
  a: [30 + 8, false],
  s: [31 + 8, false],
  d: [32 + 8, false],
  f: [33 + 8, false],
  g: [34 + 8, false],
  h: [35 + 8, false],
  j: [36 + 8, false],
  k: [37 + 8, false],
  l: [38 + 8, false],
  z: [44 + 8, false],
  x: [45 + 8, false],
  c: [46 + 8, false],
  v: [47 + 8, false],
  b: [48 + 8, false],
  n: [49 + 8, false],
  m: [50 + 8, false],
};

export interface PhysicalKeystroke {
  keycode: number;
  shift: boolean;
}

/** Translates ASCII characters in text to physical US-layout keystrokes;
 * non-ASCII characters are skipped safely. */
export function asciiKeystrokes(text: string): PhysicalKeystroke[] {
  const normalized = text.replace(/\r\n/g, '\n');
  const out: PhysicalKeystroke[] = [];
  for (const ch of normalized) {
    const direct = ASCII_US_MAP[ch];
    if (direct) {
      out.push({ keycode: direct[0], shift: direct[1] });
      continue;
    }
    const lower = ch.toLowerCase();
    if (lower !== ch) {
      const base = ASCII_US_MAP[lower];
      if (base) out.push({ keycode: base[0], shift: true });
    }
  }
  return out;
}
