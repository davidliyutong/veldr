// @vitest-environment jsdom
//
// Quick Look preview document view kind (previewDocView): legacy v1 storage
// hydration and tampered-entry rejection.

import { describe, expect, it } from 'vitest';
import { createDocViewStateStore } from '@host/docViewState';
import { viewScrollStorageKey } from '@host/viewScroll';
import { memoryStorage } from '@test/storage';
import legacyVector from '../../../../spec/vectors/docViewState/v1-legacy.json';
import { previewDocView } from '../PreviewPane';

describe('previewDocView', () => {
  it('hydrates preview entries from the legacy v1 storage vector and rejects tampered ones', () => {
    const backing = memoryStorage();
    backing.data.set(viewScrollStorageKey(legacyVector.namespace), JSON.stringify(legacyVector.envelope));
    const store = createDocViewStateStore({ namespace: legacyVector.namespace, storage: backing, debounceMs: 0, attachLifecycle: false });

    for (const [key, value] of legacyVector.envelope.entries) {
      if (typeof key !== 'string') throw new Error('Invalid fixture key');
      const [m, path] = key.split('\0');
      const expectedKind = typeof value === 'object' && value !== null && 'kind' in value ? value.kind : undefined;
      const valid = !path.startsWith('/tampered/');
      expect(store.get({ m, path }, previewDocView), key).toEqual(valid && expectedKind === 'preview' ? value : undefined);
    }
  });
});
