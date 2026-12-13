// The UI kit's rules (web/scripts/kitRules.mjs, also run by scripts/check.sh):
// what each catches, on small fixtures, and the repository keeping them:
// React Aria imported by web/src/ui alone, no native `title` on a DOM
// element beyond the shrink-only spec/allowlists/native-title.json, no
// hand-written icon button beyond spec/allowlists/icon-buttons.json, and no
// wrapping row beyond spec/allowlists/flex-wrap.json but the kit's class for
// content that flows (ui-flow).
import { describe, expect, it } from 'vitest';

// Node's file system and the rules' script, without their types in the
// browser project; the tests run in the web UI's directory.
const fsModule = 'node:fs';
const fs = (await import(/* @vite-ignore */ fsModule)) as { realpathSync(p: string): string };
const rules = (await import(/* @vite-ignore */ fs.realpathSync('scripts/kitRules.mjs'))) as {
  ariaImports(text: string, file: string): Array<{ line: number; spec: string }>;
  nativeTitles(text: string, file: string): Array<{ line: number; tag: string }>;
  domTitleAssignments(text: string, file: string): Array<{ line: number; kind: string }>;
  reconcileTitles(titles: Map<string, number>, entries: Array<{ key: string }>): string[];
  iconButtons(text: string, file: string): Array<{ line: number }>;
  reconcileIconButtons(buttons: Map<string, number>, entries: Array<{ key: string }>): string[];
  flexWraps(text: string, file?: string): Array<{ line: number; property: string }>;
  FLOW: { file: string; selector: string };
  reconcileWraps(wraps: Map<string, number>, entries: Array<{ key: string }>): string[];
  isTest(file: string): boolean;
  check(): string[];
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
    expect(rules.ariaImports(text, 'web/src/components/Thing.ts')).toEqual([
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
    expect(rules.isTest('web/src/__tests__/tooltip.test.tsx')).toBe(true);
    expect(rules.isTest('web/src/plugins/git/__tests__/helpers.ts')).toBe(true);
    expect(rules.isTest('mobile/src/ui/Thing.test.ts')).toBe(true);
    expect(rules.isTest('web/src/ui/Tooltip.tsx')).toBe(false);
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
    expect(rules.nativeTitles(text, 'web/src/components/A.tsx')).toEqual([
      { line: 4, tag: 'div' },
      { line: 4, tag: 'b' },
      { line: 6, tag: 'rect' },
      { line: 10, tag: 'span' },
    ]);
  });

  it('lets a listed file keep what it has, never more, and makes the list shrink', () => {
    const entries = [{ key: 'web/src/a.tsx#2' }, { key: 'web/src/b.tsx#3' }, { key: 'web/src/gone.tsx#1' }, { key: 'web/src/bad.tsx' }];
    const found = new Map([
      ['web/src/a.tsx', 2],
      ['web/src/b.tsx', 1],
      ['web/src/c.tsx', 1],
    ]);
    expect(rules.reconcileTitles(found, entries)).toEqual([
      "spec/allowlists/native-title.json: 'web/src/bad.tsx' is not <path>#<count>",
      'web/src/b.tsx: 1 native title attribute(s) left: lower its allowlist entry to web/src/b.tsx#1',
      'web/src/c.tsx: 1 native title attribute(s): use the kit Tooltip (web/src/ui/Tooltip.tsx)',
      'web/src/gone.tsx: no native title left: remove its allowlist entry',
    ]);
    expect(rules.reconcileTitles(new Map([['web/src/a.tsx', 3]]), [{ key: 'web/src/a.tsx#2' }])).toEqual([
      'web/src/a.tsx: 3 native title attributes, 2 allowed: use the kit Tooltip (web/src/ui/Tooltip.tsx)',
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
    expect(rules.domTitleAssignments(text, 'web/src/components/A.tsx')).toEqual([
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
    expect(rules.iconButtons(text, 'web/src/components/A.tsx').map((b) => b.line)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('lets a listed file keep what it has, never more, and makes the list shrink', () => {
    const entries = [{ key: 'web/src/a.tsx#2' }, { key: 'web/src/b.tsx#3' }, { key: 'web/src/gone.tsx#1' }];
    const found = new Map([
      ['web/src/a.tsx', 3],
      ['web/src/b.tsx', 1],
      ['mobile/src/c.tsx', 1],
    ]);
    expect(rules.reconcileIconButtons(found, entries)).toEqual([
      'mobile/src/c.tsx: 1 hand-written icon button(s): use the kit IconButton (web/src/ui/IconButton.tsx)',
      'web/src/a.tsx: 3 hand-written icon buttons, 2 allowed: use the kit IconButton (web/src/ui/IconButton.tsx)',
      'web/src/b.tsx: 1 hand-written icon button(s) left: lower its allowlist entry to web/src/b.tsx#1',
      'web/src/gone.tsx: no hand-written icon button left: remove its allowlist entry',
    ]);
    expect(rules.reconcileIconButtons(new Map(), [{ key: 'web/src/bad.tsx' }])).toEqual([
      "spec/allowlists/icon-buttons.json: 'web/src/bad.tsx' is not <path>#<count>",
    ]);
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
    expect(rules.FLOW).toEqual({ file: 'web/src/ui/ui.css', selector: '.ui-flow' });
    expect(rules.flexWraps(text, 'web/src/ui/ui.css')).toEqual([
      { line: 7, property: 'flex-wrap' },
      { line: 8, property: 'flex-flow' },
      { line: 9, property: 'flex-wrap' },
    ]);
    // Anywhere else the class is no exception: it is defined once, in the kit.
    expect(rules.flexWraps(text, 'web/src/plugins/x/x.css')).toHaveLength(5);
  });

  it('lets a listed stylesheet keep what it has, never more, and makes the list shrink', () => {
    const entries = [{ key: 'web/src/a.css#2' }, { key: 'web/src/b.css#3' }, { key: 'web/src/gone.css#1' }];
    const found = new Map([
      ['web/src/a.css', 3],
      ['web/src/b.css', 1],
      ['web/src/c.css', 1],
    ]);
    const use =
      'keep the row one line: the kit ActionBar (web/src/ui/ActionBar.tsx) folds what does not fit; content that flows (chips, swatches) takes the kit class ui-flow';
    expect(rules.reconcileWraps(found, entries)).toEqual([
      `web/src/a.css: 3 flex-wrap: wrap rules, 2 allowed: ${use}`,
      'web/src/b.css: 1 flex-wrap: wrap rule(s) left: lower its allowlist entry to web/src/b.css#1',
      `web/src/c.css: 1 flex-wrap: wrap rule(s): ${use}`,
      'web/src/gone.css: no flex-wrap: wrap left: remove its allowlist entry',
    ]);
    expect(rules.reconcileWraps(new Map(), [{ key: 'web/src/bad.css' }])).toEqual([
      "spec/allowlists/flex-wrap.json: 'web/src/bad.css' is not <path>#<count>",
    ]);
  });
});

describe('the repository', () => {
  it('keeps every rule', () => {
    expect(rules.check()).toEqual([]);
  });
});
