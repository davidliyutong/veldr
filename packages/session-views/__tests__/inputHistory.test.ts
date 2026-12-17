// The input history of the fields that send the user's text to an agent
// (conversation/inputHistory.ts): which keys it takes and which it leaves
// to the field, the draft it brings back, the entries it offers (the
// conversation's prompts, then what the page sent that they lack), and its
// bounds; and the check of a terminal's screen for a selection list or
// dialog (terminalPreview/screenMenu.ts).
import { afterEach, describe, expect, it } from 'vitest';
import {
  AT_DRAFT,
  MAX_ENTRIES,
  MAX_ENTRY_CHARS,
  MAX_FIELDS,
  clearInputHistory,
  historyDirection,
  historyStep,
  inputHistory,
  recordInput,
  type FieldState,
  type HistoryWalk,
} from '@workspace/conversation/inputHistory';
import { screenShowsMenu } from '@workspace/session-views/terminalPreview/screenMenu';

afterEach(() => clearInputHistory());

const at = (value: string, caret = value.length): FieldState => ({ value, start: caret, end: caret });
const plain = { shiftKey: false, altKey: false, ctrlKey: false, metaKey: false };

describe('the keys', () => {
  it('are ArrowUp and ArrowDown alone, outside an IME composition', () => {
    expect(historyDirection({ key: 'ArrowUp', ...plain })).toBe('up');
    expect(historyDirection({ key: 'ArrowDown', ...plain })).toBe('down');
    expect(historyDirection({ key: 'ArrowLeft', ...plain })).toBeUndefined();
    for (const mod of ['shiftKey', 'altKey', 'ctrlKey', 'metaKey'] as const)
      expect(historyDirection({ key: 'ArrowUp', ...plain, [mod]: true })).toBeUndefined();
    expect(historyDirection({ key: 'ArrowUp', ...plain, isComposing: true })).toBeUndefined();
    expect(historyDirection({ key: 'ArrowUp', ...plain, keyCode: 229 })).toBeUndefined();
  });
});

describe('a walk through the history', () => {
  const entries = ['one', 'two\nlines', 'three'];

  it('recalls from an empty field, newest first, and comes back to it', () => {
    let walk: HistoryWalk = AT_DRAFT;
    const up = historyStep(entries, walk, 'up', at(''))!;
    expect([up.text, up.caret]).toEqual(['three', 0]);
    walk = up.walk;
    const up2 = historyStep(entries, walk, 'up', at('three', 0))!;
    expect([up2.text, up2.caret]).toEqual(['two\nlines', 0]);
    walk = up2.walk;
    const up3 = historyStep(entries, walk, 'up', at('two\nlines', 0))!;
    expect(up3.text).toBe('one');
    // Nothing older: the key is the field's.
    expect(historyStep(entries, up3.walk, 'up', at('one', 0))).toBeUndefined();
    const down = historyStep(entries, up3.walk, 'down', at('one', 3))!;
    expect([down.text, down.caret]).toEqual(['two\nlines', 9]);
    const down2 = historyStep(entries, down.walk, 'down', at('two\nlines'))!;
    expect(down2.text).toBe('three');
    const back = historyStep(entries, down2.walk, 'down', at('three'))!;
    expect([back.text, back.caret, back.walk.index]).toEqual(['', 0, -1]);
    // At the draft, ArrowDown is the field's.
    expect(historyStep(entries, back.walk, 'down', at(''))).toBeUndefined();
  });

  it('stays at the entry it shows while the conversation gains prompts', () => {
    const before = ['one', 'two', 'three'];
    const up = historyStep(before, AT_DRAFT, 'up', at(''))!;
    expect(up.text).toBe('three');
    // The agent's log grows meanwhile: the next ArrowUp goes on from "three".
    const after = [...before, 'four'];
    const up2 = historyStep(after, up.walk, 'up', at('three', 0))!;
    expect(up2.text).toBe('two');
    const down = historyStep(after, up2.walk, 'down', at('two'))!;
    expect(down.text).toBe('three');
    expect(historyStep(after, down.walk, 'down', at('three'))!.text).toBe('four');
  });

  it('leaves the caret to the field within a draft and within a recalled entry’s lines', () => {
    // A draft with the caret after its start: the browser moves the caret.
    expect(historyStep(entries, AT_DRAFT, 'up', at('draft'))).toBeUndefined();
    expect(historyStep(entries, AT_DRAFT, 'up', at('a\nb', 2))).toBeUndefined();
    // At its start: recalled, the draft kept.
    const up = historyStep(entries, AT_DRAFT, 'up', at('draft', 0))!;
    expect(up.text).toBe('three');
    const down = historyStep(entries, up.walk, 'down', at('three'))!;
    expect([down.text, down.caret]).toEqual(['draft', 5]);
    // A recalled entry of two lines: ArrowUp from the second, ArrowDown from
    // the first move the caret.
    const two = historyStep(entries, up.walk, 'up', at('three', 0))!;
    expect(historyStep(entries, two.walk, 'up', at('two\nlines', 5))).toBeUndefined();
    expect(historyStep(entries, two.walk, 'down', at('two\nlines', 1))).toBeUndefined();
    // A selection is the field's.
    expect(historyStep(entries, AT_DRAFT, 'up', { value: '', start: 0, end: 0 })).toBeDefined();
    expect(historyStep(entries, AT_DRAFT, 'up', { value: 'ab', start: 0, end: 2 })).toBeUndefined();
  });

  it('takes an edited entry as the draft', () => {
    const up = historyStep(entries, AT_DRAFT, 'up', at(''))!;
    // The user changed "three": ArrowDown no longer walks, ArrowUp from its
    // start keeps the edit as the draft.
    expect(historyStep(entries, up.walk, 'down', at('three!'))).toBeUndefined();
    const again = historyStep(entries, up.walk, 'up', at('three!', 0))!;
    expect(again.text).toBe('three');
    expect(historyStep(entries, again.walk, 'down', at('three'))!.text).toBe('three!');
  });
});

describe('the entries', () => {
  it('are the conversation’s prompts, then what the page sent that they lack, each once where it came last', () => {
    recordInput('f', 'sent first');
    recordInput('f', 'b');
    recordInput('f', 'not in the log yet  ');
    // The conversation has "b" (sent from here) after "a" and "c" typed in
    // the terminal: its order wins.
    expect(inputHistory('f', ['a', 'b', 'c', 'a'])).toEqual(['b', 'c', 'a', 'sent first', 'not in the log yet']);
    expect(inputHistory('g', ['x', '  ', ''])).toEqual(['x']);
    expect(inputHistory(undefined, ['x'])).toEqual(['x']);
  });

  it('have a text sent again as the newest until the conversation has it once more', () => {
    const log = ['a', 'b'];
    recordInput('f', 'a', log);
    expect(inputHistory('f', log)).toEqual(['b', 'a']);
    // The conversation has it now, in its own place.
    expect(inputHistory('f', [...log, 'a'])).toEqual(['b', 'a']);
    expect(inputHistory('f', [...log, 'a', 'c'])).toEqual(['b', 'a', 'c']);
  });

  it('are bounded: entries, an entry’s length, the fields held', () => {
    for (let i = 0; i < MAX_ENTRIES + 10; i++) recordInput('f', `p${i}`);
    const list = inputHistory('f');
    expect(list).toHaveLength(MAX_ENTRIES);
    expect(list.at(-1)).toBe(`p${MAX_ENTRIES + 9}`);
    recordInput('f', 'x'.repeat(MAX_ENTRY_CHARS + 1));
    expect(inputHistory('f').at(-1)).toBe(`p${MAX_ENTRIES + 9}`);
    for (let i = 0; i < MAX_FIELDS; i++) recordInput(`k${i}`, 'v');
    // The field used least recently went.
    expect(inputHistory('f')).toEqual([]);
    expect(inputHistory(`k${MAX_FIELDS - 1}`)).toEqual(['v']);
  });
});

describe('a selection list or dialog on a terminal’s screen', () => {
  // Codex 0.172's question near a rate limit, its texts as the program has them.
  const codexRateLimit = [
    '• Done: the tests pass.',
    '',
    '  Approaching rate limits',
    '  Switch to gpt-5.1-codex-mini for lower credit usage?',
    '',
    '› 1. Switch to gpt-5.1-codex-mini  Uses fewer credits for upcoming turns',
    '  2. Keep current model',
    '  3. Keep current model (never show again)  Hide future rate limit reminders about switching models',
    '',
    '  Press enter to confirm or esc to go back',
    '',
    '',
  ].join('\n');

  it('is found by the footer of its last rows', () => {
    expect(screenShowsMenu(codexRateLimit)).toBe(true);
    expect(screenShowsMenu('  Select model\n❯ Opus\n  Sonnet\n\n  Enter to confirm · Esc to cancel')).toBe(true);
    expect(screenShowsMenu('? Pick one\n● a\n○ b\n(Use Enter to select)')).toBe(true);
  });

  it('is not an agent’s prompt, nor text further up', () => {
    expect(screenShowsMenu('')).toBe(false);
    expect(screenShowsMenu('› Explain this\n\n  ⏎ send   ⌃J newline   ⌃C quit')).toBe(false);
    expect(screenShowsMenu('──────\n❯ \n──────\n  ? for shortcuts')).toBe(false);
    // Output that quotes such a footer, with the prompt below it.
    expect(screenShowsMenu('Press enter to confirm or esc to go back\nmore\nlines\nhere\n› \n  ? for shortcuts')).toBe(false);
    expect(screenShowsMenu('re-enter to confirmation')).toBe(false);
  });
});
