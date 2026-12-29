#!/usr/bin/env bun
// Content-hashes source inputs and explicit metadata strings for scripts/e2e.sh
// incremental build stages ($OUT/.stamps/<stage>.sha256).
//
//   bun scripts/e2e-stamp.ts [--key K=V]... [--] <path...>
//
// Walks files and directories (ignoring node_modules, dist, .git, .vite, target),
// hashing each file's relative path, mode bit (+x), and bytes in sorted order.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const IGNORE = new Set(['node_modules', 'dist', '.git', '.vite', 'target', '.toolchains', 'zig-pkg', 'zig-out', '.zig-cache']);

const root = resolve(import.meta.dir, '..');
const keys: string[] = [];
const inputs: string[] = [];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a === '--') {
    inputs.push(...argv.slice(i + 1));
    break;
  }
  if (a === '--key' && i + 1 < argv.length) {
    keys.push(argv[++i]!);
    continue;
  }
  inputs.push(a);
}

const files: string[] = [];
const seen = new Set<string>();

function walk(abs: string) {
  if (!existsSync(abs)) return;
  const st = lstatSync(abs);
  if (st.isDirectory()) {
    for (const entry of readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (IGNORE.has(entry.name)) continue;
      walk(join(abs, entry.name));
    }
    return;
  }
  if (seen.has(abs)) return;
  seen.add(abs);
  files.push(abs);
}

for (const input of inputs) {
  walk(resolve(root, input));
}
files.sort();

const h = createHash('sha256');
for (const k of keys.sort()) {
  h.update('K:');
  h.update(k);
  h.update('\0');
}
for (const abs of files) {
  const st = lstatSync(abs);
  const rel = relative(root, abs).replaceAll('\\', '/');
  if (st.isSymbolicLink()) {
    h.update(`L:${rel}->${readlinkSync(abs)}\0`);
  } else if (st.isFile()) {
    const exec = (st.mode & 0o111) !== 0 ? 'x' : '-';
    h.update(`F:${rel}:${exec}:${st.size}\0`);
    h.update(readFileSync(abs));
    h.update('\0');
  }
}
process.stdout.write(h.digest('hex') + '\n');
