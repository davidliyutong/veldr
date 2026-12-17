// @vitest-environment jsdom
//
// High-frequency dictation rms updates stay isolated inside DictationMeter
// via CSS transform without re-rendering DictationHud.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { DictationHud } from '../DictationHud';
import { useDictation } from '../dictation';
import * as dictationTargets from '../targets';

const ui = withTestRoot();

afterEach(async () => {
  await ui.unmount();
  vi.restoreAllMocks();
});

describe('DictationHud render isolation', () => {
  it('isolates dictation rms updates to DictationMeter using CSS transform without re-rendering DictationHud', async () => {
    useDictation.setState({ phase: 'listening', rms: 0.1, error: undefined });
    const hudBodySpy = vi.spyOn(dictationTargets, 'dictationTargetSpot');
    await act(async () => {
      ui.draw(createElement(DictationHud));
    });
    const watchSpy = vi.spyOn(dictationTargets, 'dictationTargetWatch');
    hudBodySpy.mockClear();
    watchSpy.mockClear();

    for (let i = 1; i <= 10; i++) {
      await act(async () => {
        useDictation.setState({ rms: i * 0.08 });
      });
    }
    // DictationHud itself did not re-render; only DictationMeter updated the bar's scaleX transform.
    expect(watchSpy).not.toHaveBeenCalled();
    const bar = document.body.querySelector<HTMLElement>('.ai-dictation-meter-fill');
    expect(bar).not.toBeNull();
    expect(bar?.style.transform).toMatch(/^scaleX\(/);
    await act(async () => {
      useDictation.setState({ phase: 'idle', rms: 0 });
    });
  });
});
