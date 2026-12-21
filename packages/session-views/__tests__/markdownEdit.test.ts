import { describe, expect, it } from 'vitest';
import {
  continueMarkdownLine,
  handleMarkdownKey,
  indentMarkdownLines,
  insertMarkdownLink,
  wrapMarkdownSelection,
} from '@workspace/session-views/conversation/markdownEdit';

const edit = (text: string, selectionStart: number, selectionEnd = selectionStart) => ({ text, selectionStart, selectionEnd });

describe('continueMarkdownLine', () => {
  it('continues unordered lists and clears empty markers', () => {
    expect(continueMarkdownLine('- hello', 7, 7)).toEqual(edit('- hello\n- ', 10));
    expect(continueMarkdownLine('  * nested', 10, 10)).toEqual(edit('  * nested\n  * ', 15));
    expect(continueMarkdownLine('- ', 2, 2)).toEqual(edit('', 0));
    expect(continueMarkdownLine('first\n  + ', 10, 10)).toEqual(edit('first\n', 6));
  });

  it('continues task lists unchecked and clears empty task items', () => {
    expect(continueMarkdownLine('- [x] done', 10, 10)).toEqual(edit('- [x] done\n- [ ] ', 17));
    expect(continueMarkdownLine('  - [ ] ', 8, 8)).toEqual(edit('', 0));
  });

  it('increments ordered lists and clears empty items', () => {
    expect(continueMarkdownLine('1. first', 8, 8)).toEqual(edit('1. first\n2. ', 12));
    expect(continueMarkdownLine('  9) ninth', 10, 10)).toEqual(edit('  9) ninth\n  10) ', 17));
    expect(continueMarkdownLine('2. ', 3, 3)).toEqual(edit('', 0));
  });

  it('continues blockquotes and clears empty quotes', () => {
    expect(continueMarkdownLine('> note', 6, 6)).toEqual(edit('> note\n> ', 9));
    expect(continueMarkdownLine('>> ', 3, 3)).toEqual(edit('', 0));
  });

  it('auto-closes unclosed code fences without duplicating already-closed fences', () => {
    expect(continueMarkdownLine('```ts', 5, 5)).toEqual(edit('```ts\n\n```', 6));
    expect(continueMarkdownLine('  ~~~', 5, 5)).toEqual(edit('  ~~~\n  \n  ~~~', 8));
    // Already paired: do not insert another closing fence.
    expect(continueMarkdownLine('```ts\ncode\n```', 5, 5)).toBeUndefined();
  });

  it('returns undefined for ordinary lines and handles leading newline at pos 0', () => {
    expect(continueMarkdownLine('plain text', 10, 10)).toBeUndefined();
    // pos 0 on text starting with '\n': line 0 is empty, must not misread line 1.
    expect(continueMarkdownLine('\n- item', 0, 0)).toBeUndefined();
    expect(indentMarkdownLines('\n- item', 0, 7, false)).toEqual(edit('  \n  - item', 2, 11));
  });
});

describe('indentMarkdownLines', () => {
  it('indents and outdents single list lines while ignoring plain single lines', () => {
    expect(indentMarkdownLines('hello', 5, 5, false)).toBeUndefined();
    expect(indentMarkdownLines('- item', 6, 6, false)).toEqual(edit('  - item', 8));
    expect(indentMarkdownLines('  - item', 8, 8, true)).toEqual(edit('- item', 6));
    expect(indentMarkdownLines('- item', 6, 6, true)).toBeUndefined();
  });

  it('indents and outdents multi-line selections preserving range', () => {
    const src = 'one\ntwo\nthree';
    const indented = indentMarkdownLines(src, 0, src.length, false)!;
    expect(indented).toEqual(edit('  one\n  two\n  three', 2, 19));
    const outdented = indentMarkdownLines(indented.text, indented.selectionStart, indented.selectionEnd, true)!;
    expect(outdented).toEqual(edit('one\ntwo\nthree', 0, 13));
  });
});

describe('wrapMarkdownSelection & insertMarkdownLink', () => {
  it('wraps selected text and toggles off when already wrapped', () => {
    const wrapped = wrapMarkdownSelection('hello world', 6, 11, '**', '**', true)!;
    expect(wrapped).toEqual(edit('hello **world**', 8, 13));
    const unwrapped = wrapMarkdownSelection(wrapped.text, wrapped.selectionStart, wrapped.selectionEnd, '**', '**', true)!;
    expect(unwrapped).toEqual(edit('hello world', 6, 11));
  });

  it('inserts empty paired delimiters only when allowEmpty is true', () => {
    expect(wrapMarkdownSelection('hi', 2, 2, '`', '`', false)).toBeUndefined();
    expect(wrapMarkdownSelection('hi', 2, 2, '`', '`', true)).toEqual(edit('hi``', 3));
  });

  it('creates links selecting url for non-empty text or label when empty', () => {
    expect(insertMarkdownLink('see docs', 4, 8)).toEqual(edit('see [docs](url)', 11, 14));
    expect(insertMarkdownLink('see ', 4, 4)).toEqual(edit('see [text](url)', 5, 9));
  });
});

describe('handleMarkdownKey', () => {
  it('handles formatting shortcuts, paired wraps, Tab indentation and Shift+Enter continuation', () => {
    expect(handleMarkdownKey('code', 0, 4, { key: 'b', ctrlKey: true })).toEqual(edit('**code**', 2, 6));
    expect(handleMarkdownKey('code', 0, 4, { key: 'i', metaKey: true })).toEqual(edit('*code*', 1, 5));
    expect(handleMarkdownKey('code', 0, 4, { key: 'e', metaKey: true })).toEqual(edit('`code`', 1, 5));
    expect(handleMarkdownKey('code', 0, 4, { key: 'k', ctrlKey: true })).toEqual(edit('[code](url)', 7, 10));
    expect(handleMarkdownKey('foo', 0, 3, { key: '`' })).toEqual(edit('`foo`', 1, 4));
    expect(handleMarkdownKey('foo', 0, 3, { key: '(' })).toEqual(edit('(foo)', 1, 4));
    expect(handleMarkdownKey('- item', 6, 6, { key: 'Enter', shiftKey: true })).toEqual(edit('- item\n- ', 9));
    expect(handleMarkdownKey('- item', 6, 6, { key: 'Tab' })).toEqual(edit('  - item', 8));
  });
});
