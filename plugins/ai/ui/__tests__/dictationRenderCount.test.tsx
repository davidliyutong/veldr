// @vitest-environment jsdom
//
// High-frequency dictation rms updates stay isolated inside DictationMeter
// via CSS transform without re-rendering DictationHud.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { DictationHud } from '../DictationHud';
import { useDictation } from '../dictation';
import * as float from '@host/float';

const ui = withTestRoot();

afterEach(async () => {
  await ui.unmount();
  vi.restoreAllMocks();
  useDictation.setState(useDictation.getInitialState(), true);
});

describe('DictationHud render isolation', () => {
  it('isolates dictation rms updates to DictationMeter using CSS transform without re-rendering DictationHud', async () => {
    useDictation.setState({ phase: 'listening', rms: 0.1, error: undefined });
    // This hook runs in the HUD body on every render, independently of the meter.
    const renders = vi.spyOn(float, 'useAnchoredFloat');
    await act(async () => {
      ui.draw(createElement(DictationHud));
    });
    expect(renders).toHaveBeenCalled();
    renders.mockClear();
    const bar = document.body.querySelector<HTMLElement>('.ai-dictation-meter-fill')!;
    const initial = bar.style.transform;
    for (const rms of [0.15, 0.2, 0.4]) {
      await act(async () => {
        useDictation.setState({ rms });
      });
    }
    expect(bar.style.transform).not.toBe(initial);
    expect(bar.style.transform).toMatch(/^scaleX\(1(?:\.0+)?\)$/);
    expect(renders).not.toHaveBeenCalled();
  });
});
