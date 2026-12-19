// Lexical bindings distinguish a component's own window from an ambient
// global. Electron's blank child also inherits the opener's origin.
import browserBindings from '@babel/helper-globals/data/browser-upper.json' with { type: 'json' };
import { parseSync, traverse } from '@babel/core';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, isTest, sources } from './kitRules.mjs';

const embedded = /^(iframe|frame|object|embed)$/i;
const dom = new Set(browserBindings);
const nameOf = (node) => node?.name ?? node?.value;
const globalObject = (p, node) => ['globalThis', 'self'].includes(node?.name) && !p.scope.hasBinding(node.name, true);
const ambient = (name) => name === 'document' || name === 'window';

export function windowIssues(text, file) {
  const issues = [];
  if (!/\b(window|document|instanceof|iframe|frame|embed|object)\b/i.test(text)) return issues;
  const ast = parseSync(text, {
    configFile: false,
    babelrc: false,
    parserOpts: { plugins: file.endsWith('x') ? ['typescript', 'jsx'] : ['typescript'] },
  });
  const report = (p, why) => issues.push({ line: p.node.loc.start.line, why });
  const global = (p, name) => {
    if (ambient(name)) report(p, 'resolve ' + name + ' from the owning window');
  };
  traverse(ast, {
    ReferencedIdentifier(p) {
      const { name } = p.node;
      if (p.parent.type === 'TSMethodSignature' && p.parent.key === p.node && !p.parent.computed) return;
      if (ambient(name) && !p.scope.hasBinding(name, true)) global(p, name);
    },
    'MemberExpression|OptionalMemberExpression'(p) {
      const { object, property } = p.node;
      if (globalObject(p, object)) global(p, nameOf(property));
    },
    VariableDeclarator(p) {
      const { id, init } = p.node;
      if (id.type === 'ObjectPattern' && globalObject(p, init)) for (const prop of id.properties) global(p, nameOf(prop.key));
    },
    BinaryExpression(p) {
      const { operator, right } = p.node;
      if (operator === 'instanceof' && dom.has(nameOf(right) ?? nameOf(right.property))) report(p, 'DOM constructors are realm-specific');
    },
    JSXOpeningElement(p) {
      const tag = p.node.name.name;
      if (typeof tag === 'string' && /^[a-z]/.test(tag) && embedded.test(tag)) report(p, 'use a native guest view');
    },
    'CallExpression|OptionalCallExpression'(p) {
      const { callee, arguments: args } = p.node;
      const method = nameOf(callee) ?? nameOf(callee.property);
      const tag = method === 'createElement' ? args[0] : method === 'createElementNS' ? args[1] : undefined;
      if (embedded.test(tag?.value)) report(p, 'use a native guest view');
    },
  });
  return issues;
}

if (process.argv.includes('--check')) {
  const roots = [
    'renderer/src',
    'packages/ui/src',
    'packages/session-views/src',
    'packages/terminal/src',
    'packages/input/src',
    'packages/conversation/src',
    'packages/client-core/src',
    ...readdirSync(join(ROOT, 'plugins')).map((p) => 'plugins/' + p + '/ui'),
  ];
  for (const root of roots)
    for (const file of sources(ROOT, root)) {
      if (
        file === 'packages/client-core/src/window.ts' ||
        file === 'renderer/src/pages/playground.tsx' ||
        file.startsWith('renderer/src/playground/') ||
        isTest(file)
      )
        continue;
      for (const { line, why } of windowIssues(readFileSync(join(ROOT, file), 'utf8'), file)) {
        console.error(file + ':' + line + ' ' + why);
        process.exitCode = 1;
      }
    }
}
