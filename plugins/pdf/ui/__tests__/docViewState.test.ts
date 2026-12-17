// @vitest-environment jsdom
//
// PDF document view kind (pdfDocView, isValidPdfScaleValue): validation,
// default-origin eviction, and legacy v1 storage hydration.

import { describe, expect, it } from 'vitest';
import { createDocViewStateStore } from '@host/docViewState';
import { viewScrollStorageKey } from '@host/viewScroll';
import { memoryStorage } from '@test/storage';
import legacyVector from '../../../../spec/vectors/docViewState/v1-legacy.json';
import { isValidPdfScaleValue, pdfDocView } from '../viewState';

function openViewStore(namespace: string, storage = memoryStorage()) {
  return createDocViewStateStore({ namespace, storage, debounceMs: 0, attachLifecycle: false });
}

describe('pdfDocView', () => {
  it('validates scale values, page bounds, and scroll ratios', () => {
    expect(isValidPdfScaleValue('auto')).toBe(true);
    expect(isValidPdfScaleValue('page-width')).toBe(true);
    expect(isValidPdfScaleValue('1.25')).toBe(true);
    expect(isValidPdfScaleValue('')).toBe(false);
    expect(isValidPdfScaleValue('javascript:alert(1)')).toBe(false);
    expect(isValidPdfScaleValue('999')).toBe(false);

    expect(pdfDocView.valid({ kind: 'pdf', page: 0, scaleValue: 'auto', scrollTopRatio: 0, scrollLeftRatio: 0 }, false)).toBe(false);
    expect(pdfDocView.valid({ kind: 'pdf', page: 2, scaleValue: 'auto', scrollTopRatio: 1.5, scrollLeftRatio: 0 }, false)).toBe(false);
  });

  it('evicts default page-1 auto origin while keeping non-default zoom', () => {
    const store = openViewStore('pdf-origin');
    store.set({ m: 'm', path: '/p.pdf' }, { kind: 'pdf', page: 4, scaleValue: 'page-width', scrollTopRatio: 0.5, scrollLeftRatio: 0 });
    expect(store.tier2Size).toBe(1);
    store.set({ m: 'm', path: '/p.pdf' }, { kind: 'pdf', page: 1, scaleValue: 'auto', scrollTopRatio: 0, scrollLeftRatio: 0 });
    expect(store.tier2Size).toBe(0);

    // Page 1 with non-default zoom stays saved.
    store.set({ m: 'm', path: '/p.pdf' }, { kind: 'pdf', page: 1, scaleValue: 'page-width', scrollTopRatio: 0, scrollLeftRatio: 0 });
    expect(store.tier2Size).toBe(1);
  });

  it('hydrates pdf entries from the legacy v1 storage vector and rejects tampered ones', () => {
    const backing = memoryStorage();
    backing.data.set(viewScrollStorageKey(legacyVector.namespace), JSON.stringify(legacyVector.envelope));
    const store = openViewStore(legacyVector.namespace, backing);

    for (const [key, value] of legacyVector.envelope.entries) {
      if (typeof key !== 'string') throw new Error('Invalid fixture key');
      const [m, path] = key.split('\0');
      const expectedKind = typeof value === 'object' && value !== null && 'kind' in value ? value.kind : undefined;
      const valid = !path.startsWith('/tampered/');
      expect(store.get({ m, path }, pdfDocView), key).toEqual(valid && expectedKind === 'pdf' ? value : undefined);
    }
  });
});
