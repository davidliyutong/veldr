#!/usr/bin/env node
// Fails when the web UI's production modules import each other in a cycle.
//
// An edge is an import that exists at run time (scripts/imports.mjs) of a
// path resolved inside the renderer, a plugin UI or a shared package. Tests
// (__tests__) are not production modules. The strongly connected components
// with more than one module (or a module importing itself) are the cycles;
// each is printed with one import path through it.
//
// Usage: node scripts/cycles.mjs [src directory]
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeSource, resolveModule, sources } from './imports.mjs';

const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'src'));

const files = sources(root);
const known = new Set(files);
const graph = new Map();
for (const file of files) {
  const targets = new Set();
  for (const { spec } of analyzeSource(readFileSync(file, 'utf8'), file).imports) {
    const target = resolveModule(file, spec);
    if (target && known.has(target)) targets.add(target);
  }
  graph.set(file, [...targets].sort());
}

// Tarjan's strongly connected components, without recursion.
function components() {
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const out = [];
  let next = 0;
  for (const start of files) {
    if (index.has(start)) continue;
    const work = [[start, 0]];
    while (work.length) {
      const frame = work[work.length - 1];
      const [node, edge] = frame;
      if (edge === 0) {
        index.set(node, next);
        low.set(node, next);
        next++;
        stack.push(node);
        onStack.add(node);
      }
      const targets = graph.get(node);
      if (edge < targets.length) {
        frame[1]++;
        const target = targets[edge];
        if (!index.has(target)) work.push([target, 0]);
        else if (onStack.has(target)) low.set(node, Math.min(low.get(node), index.get(target)));
        continue;
      }
      work.pop();
      if (work.length) {
        const parent = work[work.length - 1][0];
        low.set(parent, Math.min(low.get(parent), low.get(node)));
      }
      if (low.get(node) === index.get(node)) {
        const members = [];
        for (let top; (top = stack.pop()) !== undefined;) {
          onStack.delete(top);
          members.push(top);
          if (top === node) break;
        }
        if (members.length > 1 || targets.includes(node)) out.push(members.sort());
      }
    }
  }
  return out.sort((a, b) => a[0].localeCompare(b[0]));
}

// One shortest import path from a component's first module back to itself.
function loop(members) {
  const inside = new Set(members);
  const start = members[0];
  const from = new Map();
  const queue = [start];
  while (queue.length) {
    const node = queue.shift();
    for (const target of graph.get(node)) {
      if (!inside.has(target)) continue;
      if (target === start) {
        const path = [start];
        for (let at = node; at !== start; at = from.get(at)) path.push(at);
        path.push(start);
        return path.reverse();
      }
      if (!from.has(target)) {
        from.set(target, node);
        queue.push(target);
      }
    }
  }
  return [start];
}

const name = (file) => relative(root, file).split(sep).join('/');
const cycles = components();
if (cycles.length === 0) {
  console.log(`no import cycles in ${files.length} modules`);
  process.exit(0);
}
console.error(`${cycles.length} import cycle${cycles.length === 1 ? '' : 's'} in ${name(root) || 'src'}:`);
for (const members of cycles) {
  console.error(`\n  ${members.length} module${members.length === 1 ? '' : 's'}: ${members.map(name).join(', ')}`);
  console.error(`    ${loop(members).map(name).join(' -> ')}`);
}
process.exit(1);
