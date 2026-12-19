// @vitest-environment jsdom
import { expect, test } from 'vitest';

test('an editor window receives existing and new Monaco CSSOM rules until disposal', async () => {
  const { attachEditorWindow, createCSSRule, removeCSSRulesContainingSelector } = await import('monaco-editor/base/browser/domStylesheets');
  const frame = document.body.appendChild(document.createElement('iframe'));
  const target = frame.contentWindow!;
  const rules = () =>
    Array.from(target.document.styleSheets)
      .flatMap((s) => Array.from(s.cssRules, (r) => r.cssText))
      .join(' ');
  createCSSRule('.auxBefore', 'color: red');
  const handle = attachEditorWindow(target);
  try {
    expect(rules()).toContain('.auxBefore');
    createCSSRule('.auxAfter', 'color: blue');
    expect(rules()).toContain('.auxAfter');
    handle.dispose();
    expect(rules()).not.toContain('.aux');
  } finally {
    handle.dispose();
    removeCSSRulesContainingSelector('.aux');
    frame.remove();
  }
});
