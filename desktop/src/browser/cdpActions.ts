// Structured CDP 1.3 command/domain action handlers (navigate, snapshot, click,
// type, press_key, scroll, wait_for_selector, screenshot).
import {
  MAX_EXTRACTED_ELEMENTS,
  MAX_EXTRACTED_LABEL_CHARS,
  MAX_EXTRACTED_TITLE_CHARS,
  sanitizeExtractedText,
  sanitizeExtractedUrl,
} from '../browserExtractor';
import { safeWebUrl } from '../policy';
import {
  abortableSleep,
  buildCheckSelectorScript,
  buildLocateElementScript,
  CDP_SNAPSHOT_SCRIPT,
  decodedBase64Bytes,
  MODIFIER_BITS,
  resolveKeyDef,
} from './cdpScripts';
import {
  CdpOpError,
  MAX_SCREENSHOT_BYTES,
  MAX_SCROLL_DELTA,
  MAX_SELECTOR_LEN,
  MAX_SNAPSHOT_TEXT_BYTES,
  MAX_TYPE_BYTES,
  MAX_CDP_WAIT_TIMEOUT_MS,
  type ActiveCdpOp,
  type CdpActionName,
  type SyntheticInputKind,
} from './cdpTypes';

export interface CdpActionContext {
  readonly origin: string;
  readonly now: () => number;
  readonly waitPollIntervalMs: number;
  readonly snapshotRefs: Map<string, Map<string, string>>;
  readonly sendCdp: <T = Record<string, unknown>>(op: ActiveCdpOp, method: string, params?: Record<string, unknown>) => Promise<T>;
  readonly evalIsolated: <T>(op: ActiveCdpOp, expression: string) => Promise<T>;
  readonly expectSynthetic: (op: ActiveCdpOp, kind: SyntheticInputKind, count?: number) => void;
  readonly clearSynthetic: (op: ActiveCdpOp, kind: SyntheticInputKind) => void;
}

function resolveSelectorParam(ctx: CdpActionContext, viewId: string, params: Record<string, unknown>): string | undefined {
  const ref = typeof params.ref === 'string' && params.ref.trim() ? params.ref.trim() : undefined;
  if (ref) {
    const mapped = ctx.snapshotRefs.get(viewId)?.get(ref);
    if (!mapped) throw new CdpOpError('invalid_params', `unknown snapshot ref: ${ref}`);
    return mapped;
  }
  const sel = typeof params.selector === 'string' && params.selector.trim() ? params.selector.trim() : undefined;
  if (sel !== undefined) {
    if (sel.length > MAX_SELECTOR_LEN || /[\x00-\x1f\x7f]/.test(sel)) {
      throw new CdpOpError('invalid_params', 'invalid CSS selector');
    }
    return sel;
  }
  return undefined;
}

export async function runCdpAction(
  ctx: CdpActionContext,
  op: ActiveCdpOp,
  action: CdpActionName,
  params: Record<string, unknown>,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  switch (action) {
    case 'navigate':
      return actionNavigate(ctx, op, params);
    case 'snapshot':
      return actionSnapshot(ctx, op, params);
    case 'click':
      return actionClick(ctx, op, params);
    case 'type':
      return actionType(ctx, op, params);
    case 'press_key':
      return actionPressKey(ctx, op, params);
    case 'scroll':
      return actionScroll(ctx, op, params);
    case 'wait_for_selector':
      return actionWaitForSelector(ctx, op, params, timeoutMs);
    case 'screenshot':
      return actionScreenshot(ctx, op, params);
  }
}

async function actionNavigate(ctx: CdpActionContext, op: ActiveCdpOp, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const url = typeof params.url === 'string' ? params.url : '';
  if (!safeWebUrl(url, ctx.origin)) {
    throw new CdpOpError('invalid_url', 'navigate requires a safe external http(s) URL');
  }
  ctx.snapshotRefs.delete(op.viewId);
  await ctx.sendCdp(op, 'Page.enable');
  const nav = await ctx.sendCdp<{ frameId?: string; errorText?: string }>(op, 'Page.navigate', { url });
  if (nav.errorText) {
    throw new CdpOpError('action_failed', `navigation failed: ${nav.errorText}`);
  }
  const liveUrl = op.wc.getURL() || url;
  if (!safeWebUrl(liveUrl, ctx.origin)) {
    op.wc.stop();
    throw new CdpOpError('invalid_url', 'navigation redirected to an unsafe or Hub origin');
  }
  const cleanUrl = sanitizeExtractedUrl(liveUrl, ctx.origin) || sanitizeExtractedUrl(url, ctx.origin);
  const title = sanitizeExtractedText(op.wc.getTitle(), MAX_EXTRACTED_TITLE_CHARS).text;
  return {
    url: cleanUrl,
    title,
    ...(nav.frameId ? { frameId: nav.frameId } : {}),
  };
}

async function actionSnapshot(ctx: CdpActionContext, op: ActiveCdpOp, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const maxElements =
    typeof params.maxElements === 'number' && Number.isInteger(params.maxElements) && params.maxElements > 0
      ? Math.min(MAX_EXTRACTED_ELEMENTS, params.maxElements)
      : MAX_EXTRACTED_ELEMENTS;
  const raw = (await ctx.evalIsolated<Record<string, unknown>>(op, CDP_SNAPSHOT_SCRIPT)) ?? {};

  // Optionally inspect AXTree if supported, strictly stripping any `value` fields.
  let axNodeCount = 0;
  try {
    const ax = await ctx.sendCdp<{ nodes?: Array<Record<string, unknown>> }>(op, 'Accessibility.getFullAXTree', { depth: 4 });
    if (Array.isArray(ax.nodes)) {
      axNodeCount = ax.nodes.length;
    }
  } catch {
    // Accessibility domain optional when unsupported
  }

  const rawUrl = typeof raw.url === 'string' && raw.url ? raw.url : op.wc.getURL();
  const url = sanitizeExtractedUrl(rawUrl, ctx.origin);
  if (!url) throw new CdpOpError('invalid_url', 'refused snapshot of unsafe or Hub-origin view');
  const title = sanitizeExtractedText(typeof raw.title === 'string' ? raw.title : op.wc.getTitle(), MAX_EXTRACTED_TITLE_CHARS).text;
  const { text, truncated } = sanitizeExtractedText(typeof raw.text === 'string' ? raw.text : '', MAX_SNAPSHOT_TEXT_BYTES);

  const refMap = new Map<string, string>();
  const elements: Array<Record<string, unknown>> = [];
  if (Array.isArray(raw.elements)) {
    for (const item of raw.elements) {
      if (elements.length >= maxElements) break;
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const tag =
        typeof rec.tag === 'string'
          ? rec.tag
              .toLowerCase()
              .replace(/[^a-z0-9-]/g, '')
              .slice(0, 32)
          : '';
      const type =
        typeof rec.type === 'string'
          ? rec.type
              .toLowerCase()
              .replace(/[^a-z0-9-]/g, '')
              .slice(0, 32)
          : undefined;
      if (!tag || (tag === 'input' && (type === 'password' || type === 'hidden'))) continue;
      const ref = typeof rec.ref === 'string' && /^e\d{1,4}$/.test(rec.ref) ? rec.ref : `e${elements.length + 1}`;
      const selector = typeof rec.selector === 'string' ? rec.selector.slice(0, MAX_SELECTOR_LEN) : undefined;
      if (selector) refMap.set(ref, selector);
      const role =
        typeof rec.role === 'string'
          ? rec.role
              .toLowerCase()
              .replace(/[^a-z0-9-]/g, '')
              .slice(0, 64)
          : undefined;
      const name =
        typeof rec.name === 'string'
          ? sanitizeExtractedText(rec.name, MAX_EXTRACTED_LABEL_CHARS).text.slice(0, MAX_EXTRACTED_LABEL_CHARS)
          : undefined;
      elements.push({
        ref,
        tag,
        ...(role ? { role } : {}),
        ...(type ? { type } : {}),
        ...(name ? { name } : {}),
        ...(selector ? { selector } : {}),
        ...(typeof rec.x === 'number' && typeof rec.y === 'number' ? { x: Math.round(rec.x), y: Math.round(rec.y) } : {}),
        ...(rec.disabled === true ? { disabled: true } : {}),
      });
    }
  }
  ctx.snapshotRefs.set(op.viewId, refMap);

  return {
    url,
    title,
    text,
    truncated,
    elements,
    ...(axNodeCount > 0 ? { axNodeCount } : {}),
  };
}

async function actionClick(ctx: CdpActionContext, op: ActiveCdpOp, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const selector = resolveSelectorParam(ctx, op.viewId, params);
  const button = params.button === 'right' || params.button === 'middle' ? params.button : 'left';
  const clickCount =
    typeof params.clickCount === 'number' && Number.isInteger(params.clickCount) && params.clickCount >= 1 && params.clickCount <= 3
      ? params.clickCount
      : 1;

  let x: number;
  let y: number;
  if (selector) {
    const loc = await ctx.evalIsolated<{ ok?: boolean; error?: string; x?: number; y?: number }>(
      op,
      buildLocateElementScript(selector, false),
    );
    if (!loc?.ok || typeof loc.x !== 'number' || typeof loc.y !== 'number') {
      throw new CdpOpError('action_failed', loc?.error || `element not found for selector: ${selector}`);
    }
    x = loc.x;
    y = loc.y;
  } else if (typeof params.x === 'number' && typeof params.y === 'number' && Number.isFinite(params.x) && Number.isFinite(params.y)) {
    if (params.x < 0 || params.y < 0 || params.x > 100_000 || params.y > 100_000) {
      throw new CdpOpError('invalid_params', 'click coordinates out of bounds');
    }
    x = Math.round(params.x);
    y = Math.round(params.y);
  } else {
    throw new CdpOpError('invalid_params', 'click requires selector, ref, or finite (x, y) coordinates');
  }

  await ctx.sendCdp(op, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
  ctx.expectSynthetic(op, 'mouseDown', 1);
  try {
    await ctx.sendCdp(op, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount });
  } finally {
    ctx.clearSynthetic(op, 'mouseDown');
  }
  ctx.expectSynthetic(op, 'mouseUp', 1);
  try {
    await ctx.sendCdp(op, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount });
  } finally {
    ctx.clearSynthetic(op, 'mouseUp');
  }

  return { clicked: true, x, y, button, clickCount, ...(selector ? { selector } : {}) };
}

async function actionType(ctx: CdpActionContext, op: ActiveCdpOp, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const text = typeof params.text === 'string' ? params.text : '';
  if (!text) throw new CdpOpError('invalid_params', 'type requires non-empty text');
  if (Buffer.byteLength(text, 'utf8') > MAX_TYPE_BYTES) {
    throw new CdpOpError('invalid_params', `text exceeds ${MAX_TYPE_BYTES} bytes`);
  }
  const clear = params.clear === true;
  const selector = resolveSelectorParam(ctx, op.viewId, params);
  if (selector) {
    const loc = await ctx.evalIsolated<{ ok?: boolean; error?: string; x?: number; y?: number }>(
      op,
      buildLocateElementScript(selector, true, clear),
    );
    if (!loc?.ok) {
      throw new CdpOpError('action_failed', loc?.error || `element not found for selector: ${selector}`);
    }
    if (clear) {
      op.expectedSyntheticKey = 'Backspace';
      ctx.expectSynthetic(op, 'keyDown', 1);
      try {
        await ctx.sendCdp(op, 'Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'Backspace',
          code: 'Backspace',
          windowsVirtualKeyCode: 8,
          nativeVirtualKeyCode: 8,
        });
      } finally {
        op.expectedSyntheticKey = undefined;
        ctx.clearSynthetic(op, 'keyDown');
      }
      await ctx.sendCdp(op, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
        nativeVirtualKeyCode: 8,
      });
    }
  }

  // Only expect synthetic char events during insertText; any real Escape/keyDown triggers takeover!
  ctx.expectSynthetic(op, 'char', text.length);
  try {
    await ctx.sendCdp(op, 'Input.insertText', { text });
  } finally {
    ctx.clearSynthetic(op, 'char');
  }
  return { typed: true, length: text.length, ...(selector ? { selector } : {}) };
}

async function actionPressKey(ctx: CdpActionContext, op: ActiveCdpOp, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const rawKey = typeof params.key === 'string' ? params.key : '';
  const keyDef = resolveKeyDef(rawKey);
  if (!keyDef) throw new CdpOpError('invalid_params', `unsupported key: ${rawKey}`);

  let modifiersMask = 0;
  const modifiers: string[] = [];
  if (Array.isArray(params.modifiers)) {
    for (const m of params.modifiers) {
      if (typeof m !== 'string' || !(m in MODIFIER_BITS)) {
        throw new CdpOpError('invalid_params', `unsupported modifier: ${String(m)}`);
      }
      modifiersMask |= MODIFIER_BITS[m]!;
      modifiers.push(m);
    }
  }

  op.expectedSyntheticKey = keyDef.key;
  ctx.expectSynthetic(op, 'keyDown', 1);
  if (keyDef.text) ctx.expectSynthetic(op, 'char', 1);
  try {
    await ctx.sendCdp(op, 'Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: keyDef.key,
      code: keyDef.code,
      windowsVirtualKeyCode: keyDef.keyCode,
      nativeVirtualKeyCode: keyDef.keyCode,
      modifiers: modifiersMask,
      ...(keyDef.text && modifiersMask === 0 ? { text: keyDef.text } : {}),
    });
  } finally {
    op.expectedSyntheticKey = undefined;
    ctx.clearSynthetic(op, 'keyDown');
    ctx.clearSynthetic(op, 'char');
  }
  await ctx.sendCdp(op, 'Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: keyDef.key,
    code: keyDef.code,
    windowsVirtualKeyCode: keyDef.keyCode,
    nativeVirtualKeyCode: keyDef.keyCode,
    modifiers: modifiersMask,
  });

  return { pressed: true, key: keyDef.key, modifiers };
}

async function actionScroll(ctx: CdpActionContext, op: ActiveCdpOp, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const deltaX = typeof params.deltaX === 'number' ? params.deltaX : 0;
  const deltaY = typeof params.deltaY === 'number' ? params.deltaY : 300;
  if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY) || Math.abs(deltaX) > MAX_SCROLL_DELTA || Math.abs(deltaY) > MAX_SCROLL_DELTA) {
    throw new CdpOpError('invalid_params', `scroll deltas must be finite within [-${MAX_SCROLL_DELTA}, ${MAX_SCROLL_DELTA}]`);
  }
  let x = typeof params.x === 'number' && Number.isFinite(params.x) && params.x >= 0 ? Math.round(params.x) : 100;
  let y = typeof params.y === 'number' && Number.isFinite(params.y) && params.y >= 0 ? Math.round(params.y) : 100;
  const selector = resolveSelectorParam(ctx, op.viewId, params);
  if (selector) {
    const loc = await ctx.evalIsolated<{ ok?: boolean; error?: string; x?: number; y?: number }>(
      op,
      buildLocateElementScript(selector, false),
    );
    if (!loc?.ok || typeof loc.x !== 'number' || typeof loc.y !== 'number') {
      throw new CdpOpError('action_failed', loc?.error || `element not found for selector: ${selector}`);
    }
    x = loc.x;
    y = loc.y;
  }

  ctx.expectSynthetic(op, 'mouseWheel', 1);
  try {
    await ctx.sendCdp(op, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX: Math.round(deltaX),
      deltaY: Math.round(deltaY),
    });
  } finally {
    ctx.clearSynthetic(op, 'mouseWheel');
  }
  return { scrolled: true, x, y, deltaX: Math.round(deltaX), deltaY: Math.round(deltaY) };
}

async function actionWaitForSelector(
  ctx: CdpActionContext,
  op: ActiveCdpOp,
  params: Record<string, unknown>,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const selector = resolveSelectorParam(ctx, op.viewId, params);
  if (!selector) throw new CdpOpError('invalid_params', 'wait_for_selector requires a non-empty selector');
  const requireVisible = params.visible !== false;
  const started = ctx.now();
  const deadline = started + Math.min(MAX_CDP_WAIT_TIMEOUT_MS, Math.max(50, timeoutMs));
  const script = buildCheckSelectorScript(selector, requireVisible);

  for (;;) {
    if (op.abortController.signal.aborted) throw op.abortController.signal.reason;
    const check = await ctx.evalIsolated<{ found?: boolean }>(op, script);
    if (check?.found) {
      return { found: true, selector, elapsedMs: Math.max(0, ctx.now() - started) };
    }
    const remaining = deadline - ctx.now();
    if (remaining <= 0) {
      return { found: false, selector, elapsedMs: Math.max(0, ctx.now() - started) };
    }
    await abortableSleep(Math.min(ctx.waitPollIntervalMs, remaining), op.abortController.signal);
  }
}

async function actionScreenshot(ctx: CdpActionContext, op: ActiveCdpOp, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const format = params.format === 'jpeg' ? 'jpeg' : 'png';
  const quality =
    format === 'jpeg' && typeof params.quality === 'number' && Number.isFinite(params.quality)
      ? Math.min(100, Math.max(1, Math.round(params.quality)))
      : format === 'jpeg'
        ? 80
        : undefined;
  const fullPage = params.fullPage === true;
  const maxBytes =
    typeof params.maxBytes === 'number' && Number.isInteger(params.maxBytes) && params.maxBytes > 0
      ? Math.min(MAX_SCREENSHOT_BYTES, params.maxBytes)
      : MAX_SCREENSHOT_BYTES;

  const res = await ctx.sendCdp<{ data?: string }>(op, 'Page.captureScreenshot', {
    format,
    ...(quality !== undefined ? { quality } : {}),
    ...(fullPage ? { captureBeyondViewport: true } : {}),
  });
  const dataBase64 = typeof res.data === 'string' ? res.data : '';
  if (!dataBase64) throw new CdpOpError('action_failed', 'empty screenshot returned by CDP');
  const byteLength = decodedBase64Bytes(dataBase64);
  if (byteLength > maxBytes) {
    throw new CdpOpError('screenshot_too_large', `screenshot size ${byteLength} exceeds max ${maxBytes} bytes`);
  }
  return { format, dataBase64, byteLength };
}
