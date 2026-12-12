// @vitest-environment jsdom
// The tokens' sizes in pixels for code that lays out by number: they scale
// with the UI font size and take the density's rows.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import tokens from '../../../spec/tokens.json';
import { sizePx, useSize } from '../lib/sizes';
import { optionRowPx, rowPx } from '../ui/rowSize';
import { useSettings } from '../settings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('sizes', () => {
  it('take the density’s rows', () => {
    expect(sizePx('row', tokens.font.root)).toBe(24);
    expect(sizePx('row', tokens.font.root, 'compact')).toBe(24);
    expect(sizePx('row', tokens.font.root, 'comfortable')).toBe(30);
    expect(sizePx('row', 2 * tokens.font.root, 'comfortable')).toBe(60);
    // A density changes only the sizes it names.
    expect(sizePx('toolbar', tokens.font.root, 'comfortable')).toBe(tokens.size.toolbar);
  });

  it('follow the density and the UI font size settings', async () => {
    const seen: number[] = [];
    const Probe = () => {
      seen.push(useSize('row'));
      return null;
    };
    const set = (key: string, value: string | number) =>
      useSettings.setState((s) => ({ values: { ...s.values, [key]: { value, source: 'global' as const } } }));
    const root = createRoot(document.createElement('div'));
    try {
      await act(async () => root.render(createElement(Probe)));
      expect(seen.at(-1)).toBe(24);
      await act(async () => set('appearance.density', 'comfortable'));
      expect(seen.at(-1)).toBe(30);
      await act(async () => set('appearance.uiFontSize', 26));
      expect(seen.at(-1)).toBe(60);
      await act(async () => set('appearance.density', 'compact'));
      expect(seen.at(-1)).toBe(48);
    } finally {
      await act(async () => root.unmount());
      useSettings.setState({ values: {} });
    }
  });
});

describe('the kit’s row height, read from the page', () => {
  it('follows the root font size and the density, whichever client set them', () => {
    const root = document.documentElement;
    try {
      root.style.fontSize = '13px';
      expect(rowPx()).toBe(tokens.size.row);
      // The Mobile PWA's root is its touch root (16 px).
      root.style.fontSize = '16px';
      expect(rowPx()).toBe(Math.round((tokens.size.row * 16) / tokens.font.root));
      root.style.fontSize = '13px';
      root.dataset.density = 'comfortable';
      expect(rowPx()).toBe(tokens.density.comfortable.row);
    } finally {
      delete root.dataset.density;
      root.style.fontSize = '13px';
    }
  });

  it('reads --h-row when a client overrides it for touch, without double-scaling option rows', () => {
    const root = document.documentElement;
    try {
      // Cloud Portal under @media (pointer: coarse): root 16 px, --h-row: var(--ds-touch-row) (2.75rem = 44 px).
      root.style.fontSize = `${tokens.touch.root}px`;
      root.style.setProperty('--ds-touch-row', '2.75rem');
      root.style.setProperty('--h-row', 'var(--ds-touch-row)');
      expect(rowPx()).toBe(tokens.touch.size.row);
      expect(optionRowPx(true)).toBe(tokens.touch.size.row);

      // Direct px value on --h-row.
      root.style.setProperty('--h-row', '44px');
      expect(rowPx()).toBe(44);

      // Desktop touch without --h-row override still lifts option rows to finger height.
      root.style.removeProperty('--h-row');
      root.style.removeProperty('--ds-touch-row');
      root.style.fontSize = `${tokens.font.root}px`;
      expect(rowPx()).toBe(tokens.size.row);
      expect(optionRowPx(false)).toBe(tokens.size.row);
      expect(optionRowPx(true)).toBe(Math.round((tokens.touch.size.row * tokens.font.root) / tokens.touch.root));
    } finally {
      root.style.removeProperty('--h-row');
      root.style.removeProperty('--ds-touch-row');
      root.style.fontSize = '13px';
    }
  });
});
