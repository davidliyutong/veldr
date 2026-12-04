// X11 window and layer tree tracking: applies geometry, lifecycle and
// damage updates reported by the GUI helper.
import { isEmpty, union } from '../flow.ts';
import type { HelperMessage, Out } from '../helper.ts';
import { Layer, Win, layerEvent, windowEvent, type Client, type Vid } from './model.ts';

export interface TreeContext {
  readonly wins: Map<number, Win>;
  readonly layers: Map<number, Layer>;
  readonly getClients: () => readonly Client[];
  readonly getRetired: () => Vid[];
  emit(ev: object): void;
  wakePump(): void;
}

export function emitLayer(ctx: TreeContext, l: Layer): void {
  const ev = layerEvent(ctx.wins, l);
  if (ev) ctx.emit(ev);
}

export function applyWindow(ctx: TreeContext, m: Extract<HelperMessage, { t: typeof Out.Window }>): void {
  let w = ctx.wins.get(m.id);
  if (!w) {
    w = new Win(m.id, m.w, m.h);
    w.dirty = w.all();
    ctx.wins.set(m.id, w);
  } else if (m.w !== w.w || m.h !== w.h) {
    w.w = m.w;
    w.h = m.h;
    w.dirty = w.all();
  }
  w.title = m.title;
  w.terminal = m.terminal;
  w.pid = m.pid;
  w.transient = m.transient;
  ctx.emit(windowEvent(w));
  if (w.watched) ctx.wakePump();
}

export function applyWindowGone(ctx: TreeContext, m: Extract<HelperMessage, { t: typeof Out.Gone }>): void {
  const w = ctx.wins.get(m.id);
  if (!w) return;
  ctx.wins.delete(m.id);
  const retired = ctx.getRetired();
  if (w.vid) {
    retired.push(w.vid);
    w.vid = null;
  }
  for (const id of w.layers) {
    const l = ctx.layers.get(id);
    if (l) l.owner = 0;
  }
  for (const c of ctx.getClients()) {
    c.watched.delete(m.id);
    c.stale.delete(m.id);
    c.from.delete(m.id);
  }
  ctx.emit({ ev: 'gone', id: m.id });
  if (retired.length) ctx.wakePump();
}

export function applyLayer(ctx: TreeContext, m: Extract<HelperMessage, { t: typeof Out.Layer }>): void {
  let l = ctx.layers.get(m.id);
  if (!l) {
    l = new Layer(m.id, m.owner, m.x, m.y, m.w, m.h);
    l.dirty = l.all();
    ctx.layers.set(m.id, l);
    const owner = ctx.wins.get(m.owner);
    if (owner && !owner.layers.includes(m.id)) owner.layers.push(m.id);
  } else {
    const resized = m.w !== l.w || m.h !== l.h;
    Object.assign(l, { x: m.x, y: m.y, w: m.w, h: m.h });
    if (resized) l.dirty = l.all();
  }
  emitLayer(ctx, l);
  if (ctx.wins.get(l.owner)?.watched) ctx.wakePump();
}

export function applyLayerGone(ctx: TreeContext, m: Extract<HelperMessage, { t: typeof Out.LayerGone }>): void {
  const l = ctx.layers.get(m.id);
  if (!l) return;
  ctx.layers.delete(m.id);
  const owner = ctx.wins.get(l.owner);
  if (owner) {
    owner.layers = owner.layers.filter((x) => x !== m.id);
    ctx.emit({ ev: 'layer_gone', layer: { id: m.id, window: l.owner, x: 0, y: 0, w: 0, h: 0 }, id: m.id });
  }
}

export function applyDamage(ctx: TreeContext, m: Extract<HelperMessage, { t: typeof Out.Damage }>, now: number): void {
  for (const d of m.rects) {
    const w = ctx.wins.get(d.drawable) ?? ctx.layers.get(d.drawable);
    if (!w) continue;
    w.dirty = union(w.dirty, { x: d.x, y: d.y, w: d.w, h: d.h });
    w.changed = now;
    const window = w instanceof Layer ? ctx.wins.get(w.owner) : w;
    if (window instanceof Win && window.watched) ctx.wakePump();
  }
}

/** Marks a window and its layers for sending in full. */
export function refreshWindow(ctx: TreeContext, m: Win): void {
  m.dirty = m.all();
  for (const id of m.layers) {
    const l = ctx.layers.get(id);
    if (l) {
      l.dirty = l.all();
      emitLayer(ctx, l);
    }
  }
  if (m.watched) ctx.wakePump();
}

/** Whether a window or one of its layers has changes not sent yet. */
export function windowHasChanges(layers: ReadonlyMap<number, Layer>, m: Win): boolean {
  if (!isEmpty(m.dirty)) return true;
  return m.layers.some((id) => {
    const l = layers.get(id);
    return !!l && !isEmpty(l.dirty);
  });
}
