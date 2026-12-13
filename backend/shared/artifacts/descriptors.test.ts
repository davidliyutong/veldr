import { describe, expect, test } from 'bun:test';
import { DEPENDENCY_DESCRIPTORS, DEPENDENCY_DESCRIPTOR_MAP, MANAGED_DEP_IDS } from './index.ts';

describe('DEPENDENCY_DESCRIPTORS', () => {
  test('registers one descriptor per MANAGED_DEP_IDS entry with bundled, schema, validateCompat, and doctor', () => {
    expect(DEPENDENCY_DESCRIPTORS.map((d) => d.id)).toEqual([...MANAGED_DEP_IDS]);
    for (const id of MANAGED_DEP_IDS) {
      const desc = DEPENDENCY_DESCRIPTOR_MAP[id];
      expect(desc.id).toBe(id);
      expect(desc.bundled()).toBeDefined();
      expect(typeof desc.schema.safeParse).toBe('function');
      expect(typeof desc.validateCompat).toBe('function');
      expect(typeof desc.doctor).toBe('function');

      const doc = desc.doctor({ manifestActive: false, machineSdks: [] });
      expect(doc.id).toBe(id);
      expect(doc.source).toBe('compiled');
      expect(doc.status).toBe('ok');
      expect(doc.compiledVersion.length).toBeGreaterThan(0);
    }
  });

  test('validateCompat rejects invalid inputs consistently across all descriptors', () => {
    const meta = { pinnedAt: '2026-01-01T00:00:00Z', pinnedBy: 'admin' };
    expect(() => DEPENDENCY_DESCRIPTOR_MAP['claude-agent-sdk'].validateCompat({ version: 'not-semver' }, meta)).toThrow();
    expect(() => DEPENDENCY_DESCRIPTOR_MAP['subscription-gates'].validateCompat({}, meta)).toThrow();
    expect(() => DEPENDENCY_DESCRIPTOR_MAP['code-server'].validateCompat({ version: 'bad' }, meta)).toThrow();
    expect(() => DEPENDENCY_DESCRIPTOR_MAP['ai-runtime'].validateCompat({ version: 'bad' }, meta)).toThrow();
    expect(() => DEPENDENCY_DESCRIPTOR_MAP['model-catalog'].validateCompat({ version: '../bad' }, meta)).toThrow();
  });
});
