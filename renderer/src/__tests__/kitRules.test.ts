// Exercise the kit rules on small fixtures. scripts/check.sh scans the repository.
import { describe, expect, it } from 'vitest';

// Node's file system and the rules' script, without their types in the
// browser project; the tests run in the web UI's directory.
const fsModule = 'node:fs';
const fs = (await import(/* @vite-ignore */ fsModule)) as {
  realpathSync(p: string): string;
  mkdtempSync(prefix: string): string;
  mkdirSync(p: string, options: { recursive: true }): void;
  writeFileSync(p: string, text: string): void;
  rmSync(p: string, options: { recursive: true; force: true }): void;
};
const osModule = 'node:os';
const { tmpdir } = (await import(/* @vite-ignore */ osModule)) as { tmpdir(): string };
const rules = (await import(/* @vite-ignore */ fs.realpathSync('scripts/kitRules.mjs'))) as {
  ariaImports(text: string, file: string): Array<{ line: number; spec: string }>;
  nativeTitles(text: string, file: string): Array<{ line: number; tag: string }>;
  domTitleAssignments(text: string, file: string): Array<{ line: number; kind: string }>;
  iconButtons(text: string, file: string): Array<{ line: number }>;
  flexWraps(text: string, file?: string): Array<{ line: number; property: string }>;
  FLOW: { file: string; selector: string };
  menuRoles(text: string, file: string): Array<{ line: number }>;
  reconcile(key: string, found: Map<string, number>, entries: { key: string }[]): string[];
  isTest(file: string): boolean;
  scan(root: string): { aria: Array<{ file: string; line: number; spec: string }>; menus: Map<string, number> };
};

describe('React Aria only in the kit', () => {
  it('finds every way of importing it', () => {
    const text = [
      "import { useTooltip } from 'react-aria';",
      'import {',
      '  useListState,',
      "} from 'react-stately';",
      "import type { Key } from '@react-types/shared';",
      "const m = await import('@react-aria/focus');",
      "export * from '@react-stately/data';",
      "type T = import('react-aria').Placement;",
      "import { Button } from 'react-aria-components';",
      "import { useState } from 'react';",
      "import x from './react-aria';",
    ].join('\n');
    expect(rules.ariaImports(text, 'renderer/src/components/Thing.ts')).toEqual([
      { line: 1, spec: 'react-aria' },
      // The statement's line.
      { line: 2, spec: 'react-stately' },
      { line: 6, spec: '@react-aria/focus' },
      { line: 7, spec: '@react-stately/data' },
      { line: 8, spec: 'react-aria' },
      { line: 9, spec: 'react-aria-components' },
    ]);
  });

  it('leaves tests free', () => {
    expect(rules.isTest('renderer/src/__tests__/components/tooltip.test.tsx')).toBe(true);
    expect(rules.isTest('plugins/git/ui/__tests__/helpers.ts')).toBe(true);
    expect(rules.isTest('mobile/src/ui/Thing.test.ts')).toBe(true);
    expect(rules.isTest('packages/ui/src/ui/Tooltip.tsx')).toBe(false);
  });
});

describe('no native title', () => {
  it('counts title attributes of DOM elements only, however the tag is written', () => {
    const text = [
      'export const A = () => (',
      '  <div',
      '    className="a"',
      '    title={on ? \'yes\' : <b title="inner" />}',
      '  >',
      '    <svg><title>An icon</title><rect title="r" /></svg>',
      '    <Card title="a component prop" />',
      '    <ui.Row title="a member" />',
      '    <i data-title="not one" aria-label="x" />',
      '    {items.map((x) => <span key={x} title={x}>{x < 2 ? 1 : 2}</span>)}',
      '  </div>',
      ');',
      'const f = <T,>(xs: Array<T>) => xs.length < 3;',
    ].join('\n');
    expect(rules.nativeTitles(text, 'renderer/src/components/A.tsx')).toEqual([
      { line: 4, tag: 'div' },
      { line: 4, tag: 'b' },
      { line: 6, tag: 'rect' },
      { line: 10, tag: 'span' },
    ]);
  });

  it('rejects imperative DOM .title = and setAttribute("title", ...) while allowing document.title and plain data objects', () => {
    const text = [
      'function f(el: HTMLElement, ev: MouseEvent) {',
      '  const hostRef = useRef<HTMLDivElement>(null);',
      "  const dataRef = useRef<{ title: string }>({ title: '' });",
      '  const host = hostRef.current!;',
      "  host.title = 'hover link';",
      "  hostRef.current!.title = 'direct ref';",
      "  ev.currentTarget.title = 'event target';",
      "  el.title = 'typed param';",
      "  document.createElement('div').title = 'created';",
      "  el.setAttribute('title', 'attr');",
      "  document.title = 'Window Title';",
      "  window.document.title = 'Also Window';",
      "  dataRef.current.title = 'data ref ok';",
      '  const out: { title?: string } = {};',
      "  out.title = 'plain object ok';",
      '}',
    ].join('\n');
    expect(rules.domTitleAssignments(text, 'renderer/src/components/A.tsx')).toEqual([
      { line: 5, kind: 'property' },
      { line: 6, kind: 'property' },
      { line: 7, kind: 'property' },
      { line: 8, kind: 'property' },
      { line: 9, kind: 'property' },
      { line: 10, kind: 'setAttribute' },
    ]);
  });
});

describe('no hand-written icon button', () => {
  it('counts buttons whose class list has the class icon, however it is written', () => {
    const text = [
      'export const A = () => (',
      '  <div className="icon">',
      '    <button className="icon" />',
      '    <button type="button" className="icon sm" aria-label="x" />',
      '    <button className="ghost sm icon" />',
      "    <button className={`icon ${on ? 'on' : ''}`} />",
      "    <button className={danger ? 'icon sm danger' : 'icon sm'} />",
      "    <button className={['icon', extra].filter(Boolean).join(' ')} />",
      "    <button className={on && 'icon'} />",
      '    <button',
      '      type="button"',
      "      className={cx('icon', active)}",
      '    />',
      '    <button className="icons iconic picon" />',
      '    <button className={`${kind}icon x`} />',
      '    <button className={`x icon${suffix}`} />',
      "    <button className={kind === 'icon' ? 'a' : 'b'} />",
      '    <button data-icon className="sm" />',
      '    <IconButton className="icon" />',
      '    <span className="icon" />',
      '  </div>',
      ');',
    ].join('\n');
    expect(rules.iconButtons(text, 'renderer/src/components/A.tsx').map((b) => b.line)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
  });
});

describe('no wrapping row', () => {
  it('counts the declarations that wrap, however they are written, comments aside', () => {
    const text = [
      '.a { display: flex; flex-wrap: wrap; }',
      '.b {',
      '  flex-wrap:wrap-reverse;',
      '  flex-wrap: nowrap;',
      '}',
      '/* .c { flex-wrap: wrap; } */',
      '.d { flex-flow: row wrap; }',
      '.e { flex-flow: column nowrap; }',
      '.f { flex-flow: wrap !important; }',
      '.g { --flex-wrap: wrap; content: "flex-wrap"; }',
      '@media (max-width: 10px) { .h { flex-wrap: wrap } }',
    ].join('\n');
    expect(rules.flexWraps(text)).toEqual([
      { line: 1, property: 'flex-wrap' },
      { line: 3, property: 'flex-wrap' },
      { line: 7, property: 'flex-flow' },
      { line: 9, property: 'flex-flow' },
      { line: 11, property: 'flex-wrap' },
    ]);
  });

  it('leaves the kit’s class for content that flows alone, in the kit’s stylesheet only', () => {
    const text = [
      '.ui-flow {',
      '  display: flex;',
      '  flex-wrap: wrap;',
      '}',
      '@media (max-width: 10px) { .ui-flow { flex-wrap: wrap-reverse; } }',
      '.ui-flow,',
      '.chips { flex-wrap: wrap; }',
      '.bar .ui-flow { flex-flow: row wrap; }',
      '.x { gap: 4px; } .y { flex-wrap: wrap; }',
    ].join('\n');
    expect(rules.FLOW).toEqual({ file: 'packages/ui/src/ui/ui.css', selector: '.ui-flow' });
    expect(rules.flexWraps(text, 'packages/ui/src/ui/ui.css')).toEqual([
      { line: 7, property: 'flex-wrap' },
      { line: 8, property: 'flex-flow' },
      { line: 9, property: 'flex-wrap' },
    ]);
    // Anywhere else the class is no exception: it is defined once, in the kit.
    expect(rules.flexWraps(text, 'plugins/x/ui/x.css')).toHaveLength(5);
  });
});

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
    expect(rules.menuRoles(text, 'plugins/x/ui/A.tsx')).toEqual([{ line: 2 }, { line: 3 }, { line: 4 }]);
  });

  it('exempts the kit directory alone from the menu and React Aria rules', () => {
    const root = fs.mkdtempSync(`${tmpdir()}/kit-rules-`);
    try {
      const sibling = 'packages/ui/src/Menu.tsx';
      fs.mkdirSync(`${root}/packages/ui/src/ui`, { recursive: true });
      for (const file of [sibling, 'packages/ui/src/ui/Menu.tsx'])
        fs.writeFileSync(`${root}/${file}`, `import { useMenu } from 'react-aria';\nexport const menu = <div role="menu" />;`);
      const report = rules.scan(root);
      expect([...report.menus]).toEqual([[sibling, 1]]);
      expect(report.aria).toEqual([{ file: sibling, line: 1, spec: 'react-aria' }]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('shrinking kit exceptions', () => {
  it.each([
    ['titles', 'native-title', 'native title attribute', 'native title', 'Tooltip.tsx'],
    ['menus', 'role-menu', 'role="menu" drawn by hand', 'role="menu"', 'Menu.tsx'],
    ['wraps', 'flex-wrap', 'flex-wrap: wrap rule', 'flex-wrap: wrap', 'ActionBar.tsx'],
    ['iconButtons', 'icon-buttons', 'hand-written icon button', 'hand-written icon button', 'IconButton.tsx'],
  ])('checks stale, malformed, excess and new %s together', (key, ledger, label, none, control) => {
    const entries = ['same#2', 'increased#2', 'reduced#2', 'gone#1', 'bad'].map((key) => ({ key }));
    const found = new Map([
      ['same', 2],
      ['increased', 3],
      ['reduced', 1],
      ['new', 1],
    ]);
    const problems = rules.reconcile(key, found, entries);
    expect(problems).toEqual([
      'spec/allowlists/' + ledger + ".json: 'bad' is not <path>#<count>",
      expect.stringContaining('increased: 3 ' + label + 's, 2 allowed: '),
      expect.stringContaining('new: 1 ' + label + '(s): '),
      'reduced: 1 ' + label + '(s) left: lower its allowlist entry to reduced#1',
      'gone: no ' + none + ' left: remove its allowlist entry',
    ]);
    expect(problems[2]).toContain(control);
  });
});

describe('auxiliary window boundaries', () => {
  it('distinguishes the owning document from globals and rejects cross-realm checks and embedded frames', async () => {
    const { windowIssues } = (await import(/* @vite-ignore */ fs.realpathSync('scripts/windowRules.mjs'))) as {
      windowIssues(text: string, file: string): Array<{ line: number }>;
    };
    const source = [
      'function view(window:Window) { const document=window.document; return document.body; }',
      'function outside() { return document.body; }',
      'window.addEventListener("focus", callback);',
      'globalThis.document.body;',
      'const {window:w}=self;',
      'el instanceof HTMLInputElement;',
      'el instanceof owner.Node;',
      'const frame=<iframe/>;',
      'const obj=<object/>;',
      'doc.createElement("embed");',
      'React.createElement("frame");',
      'doc.createElementNS(namespace,"iframe");',
      'value instanceof File;',
      'event.data instanceof owner.Blob;',
      'error instanceof DOMException;',
      'const button=<Button/>; error instanceof Error;',
    ].join('\n');
    expect(windowIssues(source, 'example.tsx').map((x) => x.line)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  });
});
