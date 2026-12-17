// @vitest-environment jsdom
//
// In-document find (useDocumentFind) across plain text and rendered DOM modes:
// verifies shared Unicode whole-word boundaries, astral surrogate safety in DOM
// highlighting, multi-line line anchors, and standalone regex validation.

import { afterEach, describe, expect, it } from 'vitest';
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { resetFindTargets } from '../../workbench/findTarget';
import { useDocumentFind } from '../../editor/useDocumentFind';

let root: Root | undefined;
const hosts: HTMLElement[] = [];

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  while (hosts.length) hosts.pop()!.remove();
  resetFindTargets();
});

function mountHost() {
  const el = document.createElement('div');
  document.body.append(el);
  hosts.push(el);
  return el;
}

describe('useDocumentFind', () => {
  it('matches CJK punctuation, combining marks, regex + wholeWord, and multi-line anchors in plain mode', () => {
    const sample = '「文件」、其他文件、文件。\ncafe\u0301 cafe\nfoobar foo';
    let latest!: ReturnType<typeof useDocumentFind>;
    function PlainHarness() {
      const scope = useRef<HTMLDivElement>(null);
      latest = useDocumentFind({ m: 'm', pane: 'p', path: '/doc.txt', shown: true, text: sample, scope, focus: scope, plain: scope });
      return <div ref={scope}>{sample}</div>;
    }
    root = createRoot(mountHost());
    act(() => root!.render(<PlainHarness />));

    act(() => latest.open('文件'));
    act(() => latest.bar!.onToggleWholeWord());
    expect(latest.plainMatches.map(({ start, end }) => sample.slice(start, end))).toEqual(['文件', '文件']);

    act(() => latest.bar!.onQueryChange('cafe'));
    expect(latest.plainMatches.map(({ start, end }) => [start, end])).toEqual([[20, 24]]);

    act(() => latest.bar!.onToggleRegex());
    act(() => latest.bar!.onQueryChange('foo|foobar'));
    expect(latest.plainMatches.map(({ start, end }) => sample.slice(start, end))).toEqual(['foobar', 'foo']);

    act(() => latest.bar!.onQueryChange('a)(b'));
    expect(latest.bar!.invalid).toBe(true);
    expect(latest.plainMatches).toEqual([]);

    act(() => latest.bar!.onToggleWholeWord());
    act(() => latest.bar!.onQueryChange('^foobar'));
    expect(latest.bar!.invalid).toBe(false);
    expect(latest.plainMatches.map(({ start, end }) => sample.slice(start, end))).toEqual(['foobar']);
  });

  it('highlights rendered DOM text nodes with intact astral code points and Unicode whole-word boundaries', () => {
    const el = mountHost();
    let latest!: ReturnType<typeof useDocumentFind>;
    function RenderedHarness() {
      const scope = useRef<HTMLDivElement>(null);
      latest = useDocumentFind({
        m: 'm',
        pane: 'p',
        path: '/doc.md',
        shown: true,
        text: 'rendered',
        scope,
        focus: scope,
        rendered: scope,
      });
      return (
        <div ref={scope}>
          <p>「文件」、其他文件、文件。</p>
          <p>😀</p>
        </div>
      );
    }
    root = createRoot(el);
    act(() => root!.render(<RenderedHarness />));

    act(() => latest.open('文件'));
    act(() => latest.bar!.onToggleWholeWord());
    const cjkMarks = [...el.querySelectorAll('mark.preview-find-mark')].map((m) => m.textContent);
    expect(cjkMarks).toEqual(['文件', '文件']);
    expect(latest.bar!.total).toBe(2);

    // Without wholeWord, `.` in regex mode still matches astral emoji as one mark (never split UTF-16 surrogates).
    act(() => latest.bar!.onToggleWholeWord());
    act(() => latest.bar!.onToggleRegex());
    act(() => latest.bar!.onQueryChange('😀|.'));
    const emojiParagraph = el.querySelectorAll('p')[1]!;
    const emojiMarks = [...emojiParagraph.querySelectorAll('mark.preview-find-mark')].map((m) => m.textContent);
    expect(emojiMarks).toEqual(['😀']);
  });
});
