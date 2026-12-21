import { commandWindow } from '@workspace/ui/window';
import { defaultRedactor } from '@workspace/redaction';
import { paneHandle } from '@workspace/terminal/panes';
import type { CapturePlan, InspectionRect } from '@workspace/desktop-contract/contract/inspection';

export function needsMask(text: string) {
  return (
    /(?:^|\s)(?:[A-Z_][A-Z0-9_]*=|(?:api[_-]?key|secret|token|password)\s*[:=])/im.test(text) || defaultRedactor.redactText(text) !== text
  );
}

// Inspect visible content locally. Only clipped CSS rectangles go to
// the main process. Pixel-only content cannot be classified here.
export function capturePlan(): CapturePlan | undefined {
  const width = commandWindow().innerWidth,
    height = commandWindow().innerHeight;
  const masks: InspectionRect[] = [];
  const seen = new Set<Element>();
  let budget = 2_000_000;
  function inspect(el: Element, get: () => string | undefined) {
    if (seen.has(el)) return true;
    seen.add(el);
    if (seen.size > 20000) return false;
    const r = el.getBoundingClientRect();
    const x = Math.max(0, Math.floor(r.left)),
      y = Math.max(0, Math.floor(r.top));
    const right = Math.min(width, Math.ceil(r.right)),
      bottom = Math.min(height, Math.ceil(r.bottom));
    if (x >= right || y >= bottom) return true;
    const text = get();
    budget -= text?.length ?? 0;
    if (budget < 0) return false;
    if (text === undefined || needsMask(text)) masks.push({ x, y, width: right - x, height: bottom - y });
    return masks.length <= 128;
  }
  for (const el of commandWindow()?.document.querySelectorAll<HTMLElement>('.pane[data-pane]:has(.term-host)')) {
    if (!inspect(el, () => paneHandle(el.dataset.m!, el.dataset.pane!)?.screenText())) return;
  }
  for (const el of commandWindow()?.document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input,textarea')) {
    if (!inspect(el, () => (el.type === 'password' ? undefined : el.value))) return;
  }
  const walker = commandWindow()?.document.createTreeWalker(commandWindow()?.document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!el || !node.nodeValue?.trim() || el.matches('script,style,noscript')) continue;
    const block = el.closest('.view-line,pre,p,[contenteditable=true]') ?? el;
    if (!inspect(block, () => block.textContent ?? '')) return;
  }
  return { width, height, masks };
}
