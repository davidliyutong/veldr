// Used by the offline page, the Chromium checks and the isolated Electron chat.
// Functions passed to Playwright must run with only the page's globals.
export function sampleCommand(scene = 'command') {
  return scene === 'wide'
    ? 'cat ' + '目录/'.repeat(20) + '文档.tex'
    : scene === 'multiline'
      ? 'echo first\necho second'
      : 'echo ' + 'x'.repeat(4096);
}

export async function stableLayout() {
  await document.fonts.ready;
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

export function scrollCommand(el) {
  const end = el.scrollHeight - el.clientHeight;
  el.scrollTop = end;
  return { end, actual: el.scrollTop, overflow: getComputedStyle(el).overflowY };
}

// Runs in a fresh browser context. Inspect a trigger's visible bounds, not
// the size of its expandable code or the page's total scroll distance.
export function geometry(el, kind) {
  if (kind === 'control') {
    const copy = el.cloneNode(true);
    copy.removeAttribute('id');
    copy.style.cssText = 'position:fixed;left:-20px;top:0;height:1px;max-height:1px;padding:0;overflow:hidden';
    copy.textContent = 'x'.repeat(4096);
    document.body.append(copy);
    try {
      return geometry(copy, 'hint');
    } finally {
      copy.remove();
    }
  }
  const r = el.getBoundingClientRect();
  const rect = [r.left, r.top, r.right, r.bottom];
  const allowed = [0, 0, innerWidth, innerHeight];
  for (let p = el.parentElement; p; p = p.parentElement) {
    const style = getComputedStyle(p);
    const bounds = p.getBoundingClientRect();
    for (const [i, overflow] of [style.overflowX, style.overflowY].entries()) {
      if (overflow === 'visible') continue;
      allowed[i] = Math.max(allowed[i], i === 0 ? bounds.left : bounds.top);
      allowed[i + 2] = Math.min(allowed[i + 2], i === 0 ? bounds.right : bounds.bottom);
    }
  }
  const failures = [];
  if (r.width <= 0 || r.height <= 0 || getComputedStyle(el).visibility === 'hidden') failures.push('hidden');
  if (rect.some((x, i) => (i < 2 ? x < allowed[i] - 1 : x > allowed[i] + 1))) failures.push('clipped');
  if (kind === 'hint' && (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1)) failures.push('overflow');
  if (kind === 'tool-row' && el.scrollWidth > el.clientWidth + 1) failures.push('overflow');
  if (kind === 'hint' && el.textContent && !failures.length) {
    const range = document.createRange();
    range.selectNodeContents(el);
    const escaped = [...range.getClientRects()].some(
      (t) => t.width > 0 && (t.left < r.left - 1 || t.right > r.right + 1 || t.top < r.top - 1 || t.bottom > r.bottom + 1),
    );
    if (escaped) failures.push('text clipped');
  }
  if (kind === 'action') {
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!el.contains(hit)) failures.push('covered by ' + (hit?.className || hit?.tagName || 'nothing'));
  }
  return { kind, rect, allowed, client: [el.clientWidth, el.clientHeight], scroll: [el.scrollWidth, el.scrollHeight], failures };
}
