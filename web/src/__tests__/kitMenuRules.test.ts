// The kit's rule on menus (web/scripts/kitRules.mjs, also run by
// scripts/check.sh; kitRules.test.ts has the others and the repository
// keeping them all): a role="menu" outside the kit, which is a menu drawn
// by hand, counted against the shrink-only spec/allowlists/role-menu.json.
import { describe, expect, it } from 'vitest';

const fsModule = 'node:fs';
const fs = (await import(/* @vite-ignore */ fsModule)) as { realpathSync(p: string): string; readFileSync(p: string, enc: 'utf8'): string };
const rules = (await import(/* @vite-ignore */ fs.realpathSync('scripts/kitRules.mjs'))) as {
  menuRoles(text: string, file: string): Array<{ line: number }>;
  reconcileMenus(menus: Map<string, number>, entries: Array<{ key: string }>): string[];
  scan(): { menus: Map<string, number> };
};

describe('no menu drawn by hand', () => {
  it('counts role="menu" on elements and components, however its value is written', () => {
    const text = [
      'export const A = () => (',
      '  <div role="menu">',
      "    <Popover role={'menu'} open />",
      '    <ul role={`menu`} />',
      '    <li role="menuitem" />',
      '    <div role="listbox" />',
      '    <div role={kind} data-role="menu" />',
      '  </div>',
      ');',
    ].join('\n');
    expect(rules.menuRoles(text, 'web/src/plugins/x/A.tsx')).toEqual([{ line: 2 }, { line: 3 }, { line: 4 }]);
  });

  it('lets a listed file keep what it has, never more, and makes the list shrink', () => {
    const entries = [{ key: 'web/src/plugins/a/A.tsx#2' }, { key: 'web/src/plugins/b/B.tsx#1' }, { key: 'web/src/plugins/c/C.tsx#1' }];
    const found = new Map([
      ['web/src/plugins/a/A.tsx', 2],
      ['web/src/plugins/b/B.tsx', 2],
      ['web/src/plugins/d/D.tsx', 1],
    ]);
    const problems = rules.reconcileMenus(found, entries);
    expect(problems).toHaveLength(3);
    expect(problems[0]).toMatch(/^web\/src\/plugins\/b\/B\.tsx: 2 .* 1 allowed/);
    expect(problems[1]).toMatch(/^web\/src\/plugins\/d\/D\.tsx: 1 /);
    expect(problems[1]).toContain('ui/Menu.tsx');
    expect(problems[2]).toMatch(/^web\/src\/plugins\/c\/C\.tsx: no role="menu" left/);
    expect(rules.reconcileMenus(new Map([['web/src/plugins/a/A.tsx', 1]]), [{ key: 'web/src/plugins/a/A.tsx#2' }])).toEqual([
      'web/src/plugins/a/A.tsx: 1 role="menu" drawn by hand(s) left: lower its allowlist entry to web/src/plugins/a/A.tsx#1',
    ]);
  });

  it('starts from the menus drawn by hand there were, and counts none in the kit', () => {
    const { menus } = rules.scan();
    expect([...menus.keys()].some((f) => f.startsWith('web/src/ui/'))).toBe(false);
    const listed = JSON.parse(fs.readFileSync(fs.realpathSync('../spec/allowlists/role-menu.json'), 'utf8')) as {
      entries: Array<{ key: string }>;
    };
    // Only ever lowered: 4 in 3 files when the rule came.
    const total = listed.entries.reduce((n, e) => n + Number(e.key.split('#')[1]), 0);
    expect(total).toBeLessThanOrEqual(4);
  });
});
